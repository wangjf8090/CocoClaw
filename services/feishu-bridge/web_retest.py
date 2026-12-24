"""Playwright 首轮核对与失败项精准串行复测。"""

import json
import os
import stat
import time
import uuid
from pathlib import Path

from worker import command, clean_env

_MAX_REPORT = 8 * 1024 * 1024
_MAX_ID = 4096
_FAIL = frozenset(("failed", "timedOut"))


def run_browser(config, prefix, workspace, folder, on_retry):
    workspace, folder = Path(workspace), Path(folder)
    if not workspace.is_absolute() or not folder.is_absolute() or not folder.is_dir():
        raise RuntimeError("workspace 与 folder 必须是绝对路径，且 folder 已存在")
    if (
        not isinstance(prefix, (list, tuple))
        or not prefix
        or not all(isinstance(x, str) and x for x in prefix)
    ):
        raise RuntimeError("prefix 必须是非空本地 argv 列表")
    if not callable(on_retry):
        raise RuntimeError("on_retry 必须可调用")
    timeout = config["checkTimeoutSeconds"]
    first = _run(
        config,
        [*prefix, "test", "--workers=1", "--retries=0", "--reporter=list,json"],
        workspace,
        folder,
        timeout,
    )
    cases, errors, stats = _load(first["report"], first["started"])
    total, failed_ids = _judge_first(first["exitCode"], cases, errors, stats)
    if not failed_ids:
        return dict(total=total, failed=0, passed=0, ids=[])
    on_retry(dict(total=total, failed=len(failed_ids), ids=list(failed_ids)))
    second = _run(
        config,
        [*prefix, "test", "--workers=1", "--retries=0", "--reporter=list,json", "--last-failed"],
        workspace,
        folder,
        timeout,
    )
    retry_cases, retry_errors, retry_stats = _load(second["report"], second["started"])
    _judge_retry(second["exitCode"], retry_cases, retry_errors, retry_stats, failed_ids)
    return dict(total=total, failed=len(failed_ids), passed=len(failed_ids), ids=list(failed_ids))


def _run(config, argv, workspace, folder, timeout):
    report, log = _fresh(folder, ".json"), _fresh(folder, ".log")
    env = clean_env(config)
    env["PLAYWRIGHT_JSON_OUTPUT_FILE"] = str(report)
    started = time.time()
    result = command(list(argv), workspace, log, env, timeout)
    return {"exitCode": result.get("exitCode"), "report": report, "started": started}


def _fresh(folder, suffix):
    for _ in range(32):
        path = folder / f"pw-{uuid.uuid4().hex}{suffix}"
        if not os.path.lexists(path):
            return path
    raise RuntimeError("无法在 folder 下创建唯一文件")


def _load(path, started):
    try:
        info = path.lstat()
    except OSError:
        raise RuntimeError("未生成 Playwright 报告") from None
    if not stat.S_ISREG(info.st_mode):
        raise RuntimeError("拒绝链接或非常规报告文件")
    if info.st_size <= 0 or info.st_size > _MAX_REPORT:
        raise RuntimeError("报告大小无效")
    if info.st_mtime + 2 < started:
        raise RuntimeError("拒绝旧报告")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        raise RuntimeError("无法读取报告") from None
    try:
        opened = os.fstat(fd)
        if (
            not stat.S_ISREG(opened.st_mode)
            or opened.st_ino != info.st_ino
            or opened.st_dev != info.st_dev
        ):
            raise RuntimeError("拒绝链接或非常规报告文件")
        raw = b""
        while len(raw) <= _MAX_REPORT:
            chunk = os.read(fd, min(65536, _MAX_REPORT + 1 - len(raw)))
            if not chunk:
                break
            raw += chunk
    finally:
        os.close(fd)
    if not raw or len(raw) > _MAX_REPORT:
        raise RuntimeError("报告大小无效")
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeError, ValueError):
        raise RuntimeError("报告不是有效 JSON") from None
    if not isinstance(data, dict):
        raise RuntimeError("报告结构无效")
    errors = data.get("errors", None)
    stats = data.get("stats")
    if not isinstance(errors, list) or not isinstance(stats, dict):
        raise RuntimeError("报告缺少 errors 或 stats")
    cases = list(_walk(data.get("suites")))
    return cases, errors, stats


def _walk(suites):
    if not isinstance(suites, list):
        raise RuntimeError("报告缺少 suites")
    for suite in suites:
        if not isinstance(suite, dict):
            raise RuntimeError("suite 结构无效")
        specs = suite.get("specs") or []
        nested = suite.get("suites") or []
        if not isinstance(specs, list) or not isinstance(nested, list):
            raise RuntimeError("suite 子级无效")
        for spec in specs:
            yield _spec(spec)
        yield from _walk(nested)


def _spec(spec):
    if not isinstance(spec, dict):
        raise RuntimeError("spec 结构无效")
    sid = spec.get("id")
    if not isinstance(sid, str) or not sid or "\x00" in sid or len(sid) > _MAX_ID:
        raise RuntimeError("spec.id 无效")
    tests = spec.get("tests")
    if not isinstance(tests, list) or len(tests) != 1:
        raise RuntimeError("用例未跑全或存在项目重复 ID")
    test = tests[0]
    if not isinstance(test, dict):
        raise RuntimeError("test 结构无效")
    expected = test.get("expectedStatus")
    status = test.get("status")
    results = test.get("results")
    if expected not in ("passed", "failed", "timedOut", "skipped", "interrupted"):
        raise RuntimeError("expectedStatus 无效")
    if status not in ("expected", "unexpected", "flaky", "skipped"):
        raise RuntimeError("test.status 无效")
    if not isinstance(results, list):
        raise RuntimeError("results 无效")
    return {"id": sid, "expected": expected, "status": status, "results": results}


def _result_status(results):
    if len(results) != 1 or not isinstance(results[0], dict):
        return None
    value = results[0].get("status")
    return value if isinstance(value, str) else None


def _passed(case):
    return (
        case["expected"] == "passed"
        and case["status"] == "expected"
        and _result_status(case["results"]) == "passed"
        and not _result_errors(case["results"])
    )


def _failed(case):
    return (
        case["expected"] == "passed"
        and case["status"] == "unexpected"
        and _result_status(case["results"]) in _FAIL
    )


def _result_errors(results):
    errors = results[0].get("errors") if results and isinstance(results[0], dict) else None
    return bool(errors)


def _counts(cases):
    tallies = {"expected": 0, "unexpected": 0, "flaky": 0, "skipped": 0}
    seen = set()
    for case in cases:
        if case["id"] in seen:
            raise RuntimeError("存在重复 spec.id")
        seen.add(case["id"])
        tallies[case["status"]] += 1
    return tallies, seen


def _stats_ok(stats, tallies, total):
    keys = ("expected", "unexpected", "flaky", "skipped")
    try:
        values = {k: int(stats[k]) for k in keys}
    except (KeyError, TypeError, ValueError):
        return False
    return (
        all(values[k] == tallies[k] for k in keys)
        and sum(values.values()) == total
        and all(isinstance(stats[k], int) and not isinstance(stats[k], bool) for k in keys)
    )


def _judge_first(code, cases, errors, stats):
    if errors:
        raise RuntimeError("报告含 errors")
    if not cases:
        raise RuntimeError("零用例不能放行")
    tallies, _ = _counts(cases)
    total = len(cases)
    if not _stats_ok(stats, tallies, total):
        raise RuntimeError("stats 与实际用例不符")
    if (
        tallies["skipped"]
        or tallies["flaky"]
        or any(c["status"] == "skipped" or c["expected"] == "skipped" for c in cases)
    ):
        raise RuntimeError("跳过或 flaky 不能放行")
    if any(c["status"] == "flaky" or len(c["results"]) != 1 for c in cases):
        raise RuntimeError("用例未跑全或结果次数异常")
    if any(not (_passed(c) or _failed(c)) for c in cases):
        raise RuntimeError("存在无法判定的用例结果")
    failed_ids = [c["id"] for c in cases if _failed(c)]
    if code == 0:
        if failed_ids or tallies["unexpected"]:
            raise RuntimeError("退出码与失败项不符")
        return total, []
    if code == 1:
        if not failed_ids or tallies["expected"] + tallies["unexpected"] != total:
            raise RuntimeError("退出码 1 但没有真实失败项")
        return total, failed_ids
    raise RuntimeError("异常退出码")


def _judge_retry(code, cases, errors, stats, failed_ids):
    if code != 0:
        raise RuntimeError("复测未通过")
    if errors:
        raise RuntimeError("复测报告含 errors")
    tallies, seen = _counts(cases)
    if seen != set(failed_ids) or len(cases) != len(failed_ids):
        raise RuntimeError("复测用例必须仅且全部为原失败 ID")
    if not _stats_ok(stats, tallies, len(cases)):
        raise RuntimeError("复测 stats 不符")
    if (
        tallies["skipped"]
        or tallies["flaky"]
        or tallies["unexpected"]
        or tallies["expected"] != len(failed_ids)
    ):
        raise RuntimeError("复测存在未通过项")
    if any(not _passed(c) or len(c["results"]) != 1 for c in cases):
        raise RuntimeError("复测必须每个原失败 ID 各通过一次")
