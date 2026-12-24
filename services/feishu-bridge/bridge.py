"""Run a single outbound Feishu connector for one trusted project."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil

from dev_bot import doctor, run, secure_read_json
from worker import canonical_json, read_env

HERE = Path(__file__).resolve().parent
HARNESS = HERE.parents[1] / 'packages' / 'harness'


def init(home, private=False):
    home.mkdir(mode=0o700, parents=True, exist_ok=True)
    template = 'config.private.example.json' if private else 'config.example.json'
    files = {
        'config.json': (HERE / template).read_text(),
        'credentials.env': 'FEISHU_APP_ID=\nFEISHU_APP_SECRET=\n',
        'binding.json': '{"ownerOpenId":"","chatId":"","botOpenId":""}\n',
    }
    for name, content in files.items():
        path = home / name
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            continue
        with os.fdopen(fd, 'w') as stream:
            stream.write(content)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def argv(value):
    return isinstance(value, list) and value and all(isinstance(x, str) and x for x in value)


def load_config(home):
    c = secure_read_json(home / 'config.json')
    identity = secure_read_json(home / 'binding.json')
    creds = read_env(home / 'credentials.env')
    from local_board import require_local_config
    require_local_config(c)
    private = c.get('privateOnly',False)
    require(type(private) is bool, 'privateOnly 必须是布尔值')
    if private:
        from private_inbox import require_private_config
        require_private_config(dict(c,identity=identity))
        require(not c.get('recordProfiles'), '私人任务只使用 default')
    board = c['feishuBinding']
    require(creds.get('FEISHU_APP_SECRET'), '请填写应用凭据')
    ids = [creds.get('FEISHU_APP_ID'), c['workspaceId'], board['tableId'], board['baseId']]
    ids.extend(identity.get(key) for key in ('ownerOpenId', 'botOpenId'))
    ids.append('private-owner' if private else identity.get('chatId'))
    require(all(isinstance(v, str) and re.fullmatch(r'[a-zA-Z0-9_-]+', v) for v in ids),
            '请检查应用、用户、机器人、群、项目和表格 ID')
    require(identity['ownerOpenId'] != identity['botOpenId'], '机器人和用户不能相同')
    require(re.fullmatch(r'https://[a-z0-9-]+\.feishu\.cn', c['baseOrigin']), '请填写飞书租户地址')
    require(c['workspace'] and c['expectedBranch'], '请指定工程和目标分支')
    workspace = Path(c['workspace']).expanduser().resolve(strict=True)
    require(not home.resolve().is_relative_to(workspace), '配置和运行目录必须位于目标工程外')
    if c.get('localDevWorktree'):
        require(private and c['expectedBranch']=='dev', '本地合入只允许私人模式与 dev')
        target=Path(c['localDevWorktree']).expanduser().resolve(strict=True)
        require(target.is_dir() and not home.resolve().is_relative_to(target),'独立私有目录必须位于目标仓库之外')
        c['localDevWorktree']=str(target)
    for key in ('dispatchEnabled', 'historyRecovery', 'groupCompletionCard'):
        require(type(c[key]) is bool, key + ' 必须使用布尔值')
    for key in ('agentTimeoutSeconds', 'checkTimeoutSeconds', 'maxRepairRounds'):
        require(type(c[key]) is int and (0 <= c[key] <= 3 if key == 'maxRepairRounds' else 1 <= c[key] <= 86400),
                key + ' 超出范围')
    require('default' in c['profiles'], '缺少 default 配置')
    for profile in c['profiles'].values():
        require(argv(profile['allowedPaths']) and profile['checks'] and
                all(argv(cmd) for cmd in profile.get('prepare', []) + profile['checks']), '检查命令或范围缺失')
        if 'playwright' in profile:
            require(private and argv(profile['playwright']), 'playwright 仅用于私人模式，需填写固定 argv 前缀')
        if 'visualCheck' in profile:
            require(argv(profile['visualCheck']) and argv(profile['evidenceGlobs']), '缺少截图指令或文件匹配规则')
    agent = c['agent']
    require(set(agent) == {'executable', 'args'} and argv(agent['args']), '请配置开发工具和参数，不要内嵌凭据')
    binary = shutil.which(os.path.expanduser(agent['executable']))
    require(binary or not c['dispatchEnabled'], '未找到开发工具')
    if binary:
        agent['executable'] = str(Path(binary).absolute())
    cli = [HARNESS / 'node_modules/.bin/tsx', HARNESS / 'src/coding/cli.ts']
    require(all(p.is_file() for p in cli) and shutil.which('node'), '请先安装 Node 和仓库依赖')
    if private:
        ids.extend(['private/v1', c.get('localDevWorktree') or 'review-only'])
    namespace = hashlib.sha256(canonical_json(ids + [str(workspace), c['expectedBranch']]).encode()).hexdigest()[:24]
    state = home / 'state' / namespace
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    c.update(workspace=str(workspace), stateDir=str(state), identity=identity, credentials=creds,
             bindingFile=str(home / 'binding.json'), executorId='bridge-' + namespace,
             toolPath=os.environ['PATH'], cococlawCommand=list(map(str, cli)))
    c.setdefault('cococlawSkills', [{'logicalPath': 'delivery/SKILL.md', 'sourcePath': str(HERE / 'GUIDE.md')}])
    require(c['cococlawSkills'] and all(Path(s['sourcePath']).is_file() for s in c['cococlawSkills']),
            '请检查 Skill 文件')
    return c


@contextmanager
def single_instance(home):
    with (home / 'bridge.lock').open('a') as fd:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('该目录已有运行中的连接器') from None
        yield


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['init', 'doctor', 'run'])
    parser.add_argument('--home', type=Path, default=Path.home() / '.config/cococlaw/feishu')
    parser.add_argument('--private', action='store_true',help='初始化独立的私人看板配置')
    args = parser.parse_args()
    if args.private and args.action != 'init':
        parser.error('--private 只适用于 init')
    home = args.home.expanduser().resolve()
    if args.action == 'init':
        if args.private and (home/'config.json').exists() and secure_read_json(home/'config.json').get('privateOnly') is not True:
            raise ValueError('已有群模式配置，请用 --home 指定单独目录')
        init(home, args.private)
        print('配置目录', home)
        return
    config = load_config(home)
    if args.action == 'doctor':
        doctor(config)
        return
    with single_instance(home):
        if config['dispatchEnabled']:
            doctor(config)
        run(config)


if __name__ == '__main__':
    try:
        main()
    except (KeyError, ValueError, RuntimeError, OSError) as exc:
        raise SystemExit(str(exc)) from None
