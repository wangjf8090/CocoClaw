"""Private DV only. A failed web run gets one exact-ID retry, never a new coding job."""

from __future__ import annotations
from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import secrets
import subprocess
import time


from local_board import owner_hash, PrivateBoardApi
from worker import canonical_json, dump, fingerprint

WAIT = '待确认合并'
BLOCK = '阻塞'
RETEST = '复测中'
MERGING = '本地合并中'
DONE = '已合入本地dev'
TTL = 24 * 3600


def require(ok):
    if not ok:
        raise RuntimeError('私人卡、候选或验收记录不匹配，已停止')


def enabled(bot):
    return (
        bot.config.get('privateOnly') is True
        and bot.config.get('privateTaskStore') == 'local'
        and isinstance(bot.api, PrivateBoardApi)
    )


def git(w, *args):
    return subprocess.check_output(
        ['git', '-C', str(w), *args], timeout=30, stderr=subprocess.DEVNULL
    )


def file_bytes(path, limit=2_000_000):
    require(
        path.is_file()
        and path.resolve() == path
        and path.stat().st_nlink == 1
        and path.stat().st_size <= limit
    )
    return path.read_bytes()


def allowed(path, pattern):
    # Same star, double-star and question-mark semantics as coding/protocol.ts.
    expr = (
        re.escape(pattern.removeprefix('./'))
        .replace(r'\*\*', '.*')
        .replace(r'\*', '[^/]*')
        .replace(r'\?', '[^/]')
    )
    return re.fullmatch(expr, path) is not None


def candidate(bot, j, result):
    run = j['run_id']
    require(enabled(bot) and re.fullmatch(r'devbot-[a-f0-9]{32}', run))
    folder = Path(bot.config['stateDir']).resolve() / run
    r = folder / 'cococlaw-state' / 'runs' / run
    w = r / 'workspace'
    meta = json.loads(file_bytes(r / 'run.json', 10_000_000))
    task = json.loads(file_bytes(folder / 'task.json'))
    prof = bot.config['profiles']['default']
    require(
        task['profile'] == 'default'
        and task['taskId'] == j['task_id']
        and task['inputVersion'] == j['input_version']
        and task['runId'] == run
        and task['source'] == dict(baseId='local', tableId='local', recordId=j['record_id'])
        and meta['runId'] == result['cococlawRunId'] == run
        and meta['status'] == 'awaiting_review'
        and result['workspace'] == str(w)
        and w.resolve() == w
        and prof['checks']
        and [x['command'] for x in result['checks']] == prof['checks']
        and all(x['exitCode'] == 0 for x in result['checks'])
        and task['allowedPaths'] == prof['allowedPaths']
    )
    if prof.get('visualCheck'):
        require(
            prof['visualCheck'] == result['visualCheck']['command']
            and result['visualCheck']['exitCode'] == 0
        )
    base = meta['task']['candidateBaseHash']
    data = file_bytes(r / 'candidate.patch')
    paths = sorted(result['changed'])
    expected = hashlib.sha256(
        canonical_json(dict(inputHash=meta['task']['inputHash'], patch=data.decode())).encode()
    ).hexdigest()
    require(expected == meta['candidate']['candidateHash'])
    require(
        data
        and re.fullmatch('[0-9a-f]{40}', base)
        and paths
        and git(bot.config['workspace'], 'rev-parse', 'HEAD').decode().strip() == base
        and git(w, 'diff', '--binary', '--no-renames', '--no-ext-diff', 'HEAD', '--', '.') == data
        and not git(w, 'ls-files', '--others', '--exclude-standard')
        and sorted(
            git(w, 'diff', '--name-only', '--no-renames', '-z', 'HEAD').decode().split('\0')[:-1]
        )
        == paths
        and sorted(meta['candidate']['changedFiles']) == paths
    )
    for path in paths:
        require(any(allowed(path, pattern) for pattern in prof['allowedPaths']))
    baseline = None
    if bot.config.get('localDevWorktree'):
        from merge_local import preflight

        refs, tree = preflight(Path(bot.config['localDevWorktree']), base, data, paths)
        baseline = [*refs, tree]
    return (
        w,
        base,
        data,
        dict(
            baseline=baseline,
            profile=hashlib.sha256(canonical_json(prof).encode()).hexdigest(),
            base=base,
            sha256=hashlib.sha256(data).hexdigest(),
            paths=paths,
        ),
    )


def transition(bot, j, phase, result, summary):
    # One SQLite transaction for the run + private card. No Feishu Base adapter.
    require(enabled(bot))
    board = bot.api.board
    ident = owner_hash(board.owner())
    with closing(bot.store.connect()) as db, db:
        db.execute('ATTACH DATABASE ? AS dv', (str(board.path),))
        db.execute('BEGIN IMMEDIATE')
        row = db.execute(
            'SELECT * FROM dv.tasks WHERE record_id=? AND owner_hash=? AND task_id=?',
            (j['record_id'], ident, j['task_id']),
        ).fetchone()
        require(row is not None)
        fields = board._row(row)['fields']
        expected = {'开发中', '验证中'} if j['phase'] == 'running' else {j['phase']}
        require(
            fields['状态'] in expected
            and fields['执行ID'] == j['run_id']
            and fields['执行器'] == bot.config['executorId']
            and fingerprint(fields) == j['fingerprint']
            and fields['输入版本'] == j['input_version']
        )
        now = time.time()
        require(
            db.execute(
                'UPDATE jobs SET phase=?,result=?,updated_at=? WHERE run_id=? AND phase=? AND updated_at=?',
                (
                    phase,
                    json.dumps(result, ensure_ascii=False),
                    now,
                    j['run_id'],
                    j['phase'],
                    j['updated_at'],
                ),
            ).rowcount
            == 1
        )
        raw = json.loads(row['fields'])
        raw.update(
            状态=phase,
            看板状态=phase,
            阻塞=phase == BLOCK,
            执行结果='Run ' + j['run_id'] + '\n' + summary,
        )
        db.execute(
            'UPDATE dv.tasks SET fields=?,updated=? WHERE record_id=?',
            (json.dumps(raw, ensure_ascii=False), now, j['record_id']),
        )
    return bot.store.latest_job(j['task_id'])


def complete(bot, task_id, run, result):
    """Only after the CLI and any required screenshot checks have passed."""
    require(enabled(bot) and result['ok'])
    j = bot.store.latest_job(task_id)
    require(j and j['run_id'] == run and j['phase'] == 'running')
    folder = Path(bot.config['stateDir']).resolve() / run
    profile = bot.config['profiles']['default']
    state = BLOCK
    note = '候选或测试证据未通过检查。'

    def retry(info):
        nonlocal j, note
        result['browser'] = info
        note = f"浏览器首轮共 {info['total']} 条，失败 {info['failed']} 条。"
        j = transition(bot, j, RETEST, result, note + ' 正在逐条复测。')

    try:
        w, base, _, pin = candidate(bot, j, result)
        note = '项目检查通过。'
        if profile.get('playwright'):
            from web_retest import run_browser

            note = '浏览器验收未通过。'
            info = run_browser(bot.config, profile['playwright'], w, folder, retry)
            result['browser'] = info
            note = f"浏览器首轮通过 {info['total']-info['failed']}/{info['total']}。"
            if info['failed']:
                note += f" 原失败用例复测 {info['passed']}/{info['failed']} 通过。"
            require(candidate(bot, j, result)[3] == pin)
        if bot.config.get('localDevWorktree'):
            code = secrets.token_hex(6).upper()
            result['approval'] = dict(pin=pin, code=code, expires=time.time() + TTL)
            state = WAIT
            note += f"\n确认后将从 {base[:8]} 合入本地 dev，不推送。24 小时内回复\n确认合并 {task_id} {code}"
        else:
            state = '待审查'
            note += ' 未启用合并，候选保存在本机。'
    except Exception as exc:
        result['reviewError'] = type(exc).__name__
        note += ' 验收或本地基线检查阻塞，未授权合并。'
    result.update(ok=state != BLOCK, reason=state)
    files = '、'.join(result.get('changed', []))
    summary = '修改文件 ' + files[:650] + '\n' + note
    dump(folder / 'result.json', result)
    transition(bot, j, state, result, summary)
    try:
        bot.deliver(
            'open_id', run + '-private-review', 'CocoClaw｜' + state, task_id + '\n' + summary
        )
    except Exception:
        print('private result delivery unavailable', flush=True)


def approve(bot, tid, code):
    from merge_local import merge_approved

    require(
        enabled(bot)
        and bot.config.get('localDevWorktree')
        and bot.config['dispatchEnabled'] is True
    )
    j = bot.store.latest_job(tid)
    require(j and j['phase'] == WAIT)
    result = json.loads(j['result'])
    gate = result['approval']
    require(
        result['ok']
        and time.time() < gate['expires']
        and secrets.compare_digest(gate['code'], code)
    )
    _, base, data, pin = candidate(bot, j, result)
    require(gate['pin'] == pin)
    reports = Path(bot.config['stateDir']) / j['run_id'] / 'reviews'
    result.pop('approval')
    j = transition(bot, j, MERGING, result, '确认已收到，正在执行 Coco Review。')
    try:
        commit = merge_approved(
            Path(bot.config['localDevWorktree']), base, data, pin['paths'], tid, reports=reports
        )
    except Exception:
        message = '审查或本地合并未确认完成。请检查审查报告和本地 dev，不会自动重试。'
        result.update(ok=False, reason=BLOCK)
        transition(bot, j, BLOCK, result, message)
        return message
    result.update(mergeCommit=commit, reason=DONE)
    message = 'Coco Review 通过，已合入本地 dev ' + commit[:10] + '，没有推送。'
    transition(bot, j, DONE, result, message)
    return message
