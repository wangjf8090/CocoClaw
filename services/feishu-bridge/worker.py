"""Feishu record adapter and local CLI boundary."""
import hashlib
import json
import os
import re
from pathlib import Path
import signal
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

FIELDS = ('任务名称', '状态', '需求说明', '验收条件', '执行结果', '阻塞', '负责人', '负责角色')
INPUTS = ('任务名称', '任务ID', '输入版本', '技术配置', '需求说明', '验收条件', 'UI链接')

def dump(path, value):
    path = Path(path)
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    tmp.replace(path)


def text(value):
    if isinstance(value, list):
        return ''.join(str(x.get('text', '')) if isinstance(x, dict) else str(x) for x in value)
    return str(value or '')


def input_version(value):
    """Bitable may serialize numeric fields as strings; only accept positive integers."""
    if isinstance(value, bool):
        return None
    if isinstance(value, str):
        if len(value) > 40 or not re.fullmatch(r'[0-9]+(?:\.0+)?', value):
            return None
        value = int(value.split('.')[0])
    if not isinstance(value, (int, float)) or not 1 <= value <= 9007199254740991 or int(value) != value:
        return None
    return int(value)


def fingerprint(fields):
    normalized = {k: fields.get(k) for k in INPUTS}
    normalized['输入版本'] = input_version(fields.get('输入版本'))
    for key in ('任务名称', '任务ID', '技术配置', '需求说明', '验收条件'):
        normalized[key] = text(fields.get(key))
    raw = json.dumps(normalized, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def canonical_json(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def read_env(path):
    path = Path(path).expanduser()
    if path.stat().st_mode & 0o077:
        raise RuntimeError('凭据文件必须仅当前用户可读写，请设置权限为 600')
    values = {}
    for line in path.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith('#'):
            k, sep, v = line.partition('=')
            if not sep or not k.startswith('FEISHU_'):
                raise RuntimeError('凭据文件格式错误：仅支持 FEISHU_名称=值')
            values[k] = v.strip().strip('\"\'')
    return values


class Feishu:
    def __init__(self, env, binding=None):
        binding = binding or {}
        self.env, self.token, self.expires = env, '', 0
        self.base = binding.get('baseId', env.get('FEISHU_BASE_TOKEN', ''))
        self.table = binding.get('tableId', env.get('FEISHU_TABLE_ID', ''))
        self.field_map = binding.get('fieldMap', {})
        if not isinstance(self.field_map, dict) or any(
                not isinstance(k, str) or not isinstance(v, str) or not v.strip()
                for k, v in self.field_map.items()):
            raise RuntimeError('飞书字段映射格式无效')
        targets = [self.field_map.get(name, name) for name in {'阻塞'} | set(FIELDS) | set(INPUTS) | set(self.field_map)]
        if len(targets) != len(set(targets)):
            raise RuntimeError('飞书字段映射目标重复，拒绝覆盖字段')
        self.origin = 'https://open.feishu.cn/open-apis'
        if not self.table or not all(env.get(k) for k in ('FEISHU_APP_ID', 'FEISHU_APP_SECRET')):
            raise RuntimeError('尚未配置飞书 App ID / App Secret / 表格 ID；请填写本机凭据文件')

    def request(self, method, path, body=None, auth=True):
        if auth and time.time() >= self.expires:
            result = self.request('POST', '/auth/v3/tenant_access_token/internal',
                                  {'app_id': self.env['FEISHU_APP_ID'], 'app_secret': self.env['FEISHU_APP_SECRET']}, False)
            self.token = result['tenant_access_token']
            self.expires = time.time() + max(1, result['expire'] - 120)
        headers = {'Content-Type': 'application/json'}
        if auth:
            headers['Authorization'] = 'Bearer ' + self.token
        req = urllib.request.Request(self.origin + path, data=None if body is None else json.dumps(body).encode(),
                                     headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as response:
                result = json.load(response)
        except urllib.error.HTTPError as exc:
            if exc.code == 401:
                self.expires = 0
            raise RuntimeError(f'飞书 HTTP {exc.code}；请核对应用权限、文档授权或服务状态') from None
        except (OSError, ValueError):
            raise RuntimeError('飞书请求未完成；网络错误或响应异常') from None
        if result.get('code', 0) != 0:
            # Do not log response bodies, headers or credentials.
            raise RuntimeError(f"飞书 API code={result.get('code')}；检查权限/字段/资源授权")
        return result

    def resolve(self):
        if not self.base:
            wiki = self.env.get('FEISHU_WIKI_TOKEN', '')
            if not wiki:
                raise RuntimeError('需要 FEISHU_BASE_TOKEN 或 FEISHU_WIKI_TOKEN')
            node = self.request('GET', '/wiki/v2/spaces/get_node?token=' + urllib.parse.quote(wiki))['data']['node']
            if node['obj_type'] != 'bitable':
                raise RuntimeError('Wiki 节点不是多维表格')
            self.base = node['obj_token']
        return f'/bitable/v1/apps/{self.base}/tables/{self.table}'

    def items(self, suffix):
        root = self.resolve() + suffix
        token = ''
        while True:
            query = urllib.parse.urlencode({'page_size': 100, **({'page_token': token} if token else {})})
            data = self.request('GET', root + '?' + query)['data']
            yield from data.get('items', [])
            if not data.get('has_more'):
                break
            new = data.get('page_token')
            if not new or new == token:
                raise RuntimeError('飞书分页异常，停止以免重复处理')
            token = new

    def records(self):
        return [self.normalize_record(row) for row in self.items('/records')]

    def normalize_record(self, row):
        fields = dict(row['fields'])
        for canonical, actual in self.field_map.items():
            fields.pop(canonical, None)
            if actual in row['fields']:
                fields[canonical] = row['fields'][actual]
        return {**row, 'fields': fields}

    def get(self, record):
        return self.normalize_record(self.request('GET', self.resolve() + '/records/' + record)['data']['record'])

    def put(self, record, fields):
        mapped = {self.field_map.get(k, k): v for k, v in fields.items()}
        if len(mapped) != len(fields):
            raise RuntimeError('飞书回写字段冲突')
        return self.request('PUT', self.resolve() + '/records/' + record, {'fields': mapped})


def clean_env(config):
    # Allowlist rather than inheriting secrets from the launch shell.
    keys = ('HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM')
    env = {k: os.environ[k] for k in keys if k in os.environ}
    env.update(PATH=config['toolPath'], CI='true', NO_COLOR='1')
    return env


def command(argv, cwd, log, env, timeout, lock_fd=None):
    started = time.monotonic()
    with open(log, 'wb') as output:
        process = subprocess.Popen(argv, cwd=cwd, env=env, stdout=output, stderr=subprocess.STDOUT,
                                   stdin=subprocess.DEVNULL, start_new_session=True,
                                   pass_fds=() if lock_fd is None else (lock_fd,))
        try:
            code = process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            code = 124
        finally:
            # Kill descendants too, including after an interrupted worker or an exited CLI parent.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
    return {'command': argv, 'exitCode': code, 'seconds': round(time.monotonic() - started, 2), 'log': str(log)}


class CocoClawExecutor:
    """Trusted Feishu task adapter for the local CocoClaw coding controller."""

    def __init__(self, config, lock_fd=None):
        self.config, self.lock_fd = config, lock_fd

    def execute(self, task, run_dir):
        cfg = self.config
        profile_cfg = cfg['profiles'][task['profile']]
        workspace = Path(cfg['workspace']).resolve()
        skills = cfg['cococlawSkills']
        entries = []
        for skill in skills:
            source = Path(skill['sourcePath']).resolve()
            if not source.is_file():
                return {'ok': False, 'reason': 'CocoClaw Skill 文件不存在：' + skill['logicalPath']}
            entries.append({'logicalPath': skill['logicalPath'],
                            'contentHash': hashlib.sha256(source.read_bytes()).hexdigest()})
        skill_hash = hashlib.sha256(canonical_json(sorted(entries, key=lambda x: x['logicalPath'])).encode()).hexdigest()
        try:
            head = subprocess.check_output(['git', '-C', str(workspace), 'rev-parse', 'HEAD'], text=True).strip()
        except subprocess.CalledProcessError:
            return {'ok': False, 'reason': '无法确定本地项目候选基线'}
        checks = [{'id': f'check-{i}', 'argv': argv, 'timeoutMs': cfg['checkTimeoutSeconds'] * 1000}
                  for i, argv in enumerate(profile_cfg['checks'])]
        preparations = [{'id': f'prepare-{i}', 'argv': argv, 'timeoutMs': cfg['checkTimeoutSeconds'] * 1000}
                        for i, argv in enumerate(profile_cfg.get('prepare', []))]
        profile = {
            'schemaVersion': 1,
            'profileId': task['profile'],
            'workspaceId': cfg['workspaceId'],
            'workspaceRoot': str(workspace),
            'skillBundleHash': skill_hash,
            'skillResources': skills,
            'agent': dict(cfg['agent'], timeoutMs=cfg['agentTimeoutSeconds'] * 1000),
            'allowedPaths': profile_cfg['allowedPaths'],
            'prepare': preparations,
            'checks': checks,
            'maxRepairRounds': cfg['maxRepairRounds'],
        }
        acceptance = [line.strip(' -') for line in text(task['input'].get('验收条件')).splitlines() if line.strip(' -')]
        coding_task = {
            'schemaVersion': 1,
            'runId': task['runId'],
            'taskId': task['taskId'],
            'inputVersion': task['inputVersion'],
            'source': task['source'],
            'workspaceId': profile['workspaceId'],
            'profileId': profile['profileId'],
            'candidateBaseHash': head,
            'skillBundleHash': skill_hash,
            'requirement': text(task['input'].get('需求说明')),
            'acceptance': acceptance or [text(task['input'].get('验收条件'))],
            'allowedPaths': profile['allowedPaths'],
            'checkIds': [item['id'] for item in checks],
            'approvalRequired': False,
            'timeBudgetMs': (cfg['agentTimeoutSeconds'] * (cfg['maxRepairRounds'] + 1)
                             + cfg['checkTimeoutSeconds'] * max(1, len(checks) + len(preparations)) * (cfg["maxRepairRounds"] + 1)) * 1000,
            'maxRepairRounds': cfg['maxRepairRounds'],
        }
        profile_file, task_file = Path(run_dir) / 'cococlaw-profile.json', Path(run_dir) / 'cococlaw-task.json'
        dump(profile_file, profile)
        dump(task_file, coding_task)
        argv = list(cfg['cococlawCommand']) + ['start', '--task', str(task_file), '--profile', str(profile_file)]
        env = clean_env(cfg)
        env['COCOCLAW_CODING_ROOT'] = str(Path(run_dir) / 'cococlaw-state')
        output = Path(run_dir) / 'cococlaw-cli.log'
        result = command(argv, workspace, output, env, max(60, coding_task['timeBudgetMs'] // 1000 + 30), self.lock_fd)
        if result['exitCode']:
            return {'ok': False, 'reason': 'CocoClaw CLI 未正常结束', 'attempts': [result]}
        try:
            record = json.loads(output.read_text())
        except (ValueError, OSError):
            return {'ok': False, 'reason': 'CocoClaw CLI 返回结果无法解析', 'attempts': [result]}
        return self.map_record(task, run_dir, record)

    def recover(self, task, run_dir):
        """Retrieve the persisted result; never start the coding agent again."""
        if not (Path(run_dir) / 'cococlaw-task.json').exists():
            return {'ok': False, 'reason': '执行器在创建 CocoClaw 任务前中断，需人工核对后重新派单'}
        env = clean_env(self.config)
        env['COCOCLAW_CODING_ROOT'] = str(Path(run_dir) / 'cococlaw-state')
        output = Path(run_dir) / 'cococlaw-recovery.log'
        argv = list(self.config['cococlawCommand']) + ['status', '--run-id', task['runId']]
        result = command(argv, self.config['workspace'], output, env, 60, self.lock_fd)
        if result['exitCode']:
            raise RuntimeError('CocoClaw 状态查询失败，保留执行记录等待下次恢复')
        try:
            record = json.loads(output.read_text())
        except (ValueError, OSError):
            raise RuntimeError('CocoClaw 状态无法解析，保留执行记录等待下次恢复') from None
        mapped = self.map_record(task, run_dir, record)
        if record.get('status') in ('running', 'checking'):
            return None
        return mapped

    def map_record(self, task, run_dir, record):
        if record.get('runId') != task['runId']:
            raise RuntimeError('CocoClaw 返回了不同运行的结果，拒绝回写')
        candidate = record.get('candidate') or {}
        mapped_checks = [
            {'command': item.get('argv', []), 'exitCode': item.get('exitCode'), 'seconds': round(item.get('durationMs', 0) / 1000, 2),
             'log': item.get('logPath', '')}
            for item in candidate.get('checks', [])
        ]
        return {
            'ok': record.get('status') == 'awaiting_review',
            'reason': record.get('reason') or record.get('phase') or 'CocoClaw 未返回原因',
            'checks': mapped_checks,
            'changed': candidate.get('changedFiles', []),
            'attempts': candidate.get('attempts', []),
            'workspace': str(Path(run_dir) / 'cococlaw-state' / 'runs' / task['runId'] / 'workspace'),
            'cococlawRunId': record.get('runId'),
            'cococlawStatus': record.get('status'),
        }
