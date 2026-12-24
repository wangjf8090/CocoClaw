import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import web_retest


def _spec(
    sid, result="passed", status="expected", expected="passed", extra_results=None, errors=None
):
    results = [{"status": result, "errors": errors or []}]
    if extra_results:
        results.extend(extra_results)
    return {
        "id": sid,
        "title": sid,
        "tests": [{"expectedStatus": expected, "status": status, "results": results}],
    }


def _report(specs, *, expected=None, unexpected=0, skipped=0, flaky=0, errors=None, nested=False):
    n_pass = sum(
        1
        for s in specs
        if s["tests"][0]["status"] == "expected" and s["tests"][0]["expectedStatus"] == "passed"
    )
    suite = {"title": "file", "specs": [] if nested else specs, "suites": []}
    if nested:
        suite["suites"] = [{"title": "child", "specs": specs, "suites": []}]
    return {
        "suites": [suite],
        "errors": [] if errors is None else errors,
        "stats": {
            "expected": n_pass if expected is None else expected,
            "unexpected": unexpected,
            "skipped": skipped,
            "flaky": flaky,
        },
    }


class TestRunBrowser(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.workspace = root / "ws"
        self.folder = root / "out"
        self.workspace.mkdir()
        self.folder.mkdir()
        self.config = {"checkTimeoutSeconds": 9, "toolPath": "/usr/bin"}
        self.prefix = ["pnpm", "exec", "playwright"]
        self.calls = []

    def tearDown(self):
        self.tmp.cleanup()

    def _cmd(self, reports, codes):
        seq = list(zip(reports, codes))

        def fake(argv, cwd, log, env, timeout, lock_fd=None):
            self.calls.append(
                {
                    "argv": list(argv),
                    "cwd": cwd,
                    "log": Path(log),
                    "env": dict(env),
                    "timeout": timeout,
                }
            )
            Path(log).write_text("log\n")
            body, code = seq.pop(0)
            Path(env["PLAYWRIGHT_JSON_OUTPUT_FILE"]).write_text(json.dumps(body))
            return {"command": argv, "exitCode": code, "seconds": 0.1, "log": str(log)}

        return fake

    def _run(self, reports, codes, on_retry=lambda info: None):
        with patch("web_retest.command", side_effect=self._cmd(reports, codes)):
            return web_retest.run_browser(
                self.config, self.prefix, self.workspace, self.folder, on_retry
            )

    def test_first_pass(self):
        specs = [_spec("a"), _spec("b")]
        result = self._run([_report(specs, nested=True)], [0])
        self.assertEqual(result, dict(total=2, failed=0, passed=0, ids=[]))
        self.assertEqual(len(self.calls), 1)
        call = self.calls[0]
        self.assertEqual(
            call["argv"],
            [*self.prefix, "test", "--workers=1", "--retries=0", "--reporter=list,json"],
        )
        self.assertEqual(call["cwd"], self.workspace)
        self.assertEqual(call["timeout"], 9)
        self.assertTrue(Path(call["env"]["PLAYWRIGHT_JSON_OUTPUT_FILE"]).is_absolute())
        self.assertEqual(Path(call["env"]["PLAYWRIGHT_JSON_OUTPUT_FILE"]).parent, self.folder)
        self.assertTrue(call["log"].exists())

    def test_retry_once_then_pass(self):
        seen = []
        first = _report([_spec("ok"), _spec("bad", "failed", "unexpected")], unexpected=1)
        second = _report([_spec("bad")])
        result = self._run([first, second], [1, 0], on_retry=seen.append)
        self.assertEqual(result, dict(total=2, failed=1, passed=1, ids=["bad"]))
        self.assertEqual(seen, [dict(total=2, failed=1, ids=["bad"])])
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.calls[1]["argv"][-1], "--last-failed")
        self.assertNotIn("--last-failed", self.calls[0]["argv"])

    def test_on_retry_error_stops(self):
        first = _report([_spec("bad", "failed", "unexpected")], unexpected=1)

        def boom(_info):
            raise ValueError("stop")

        with self.assertRaises(ValueError):
            self._run([first, _report([_spec("bad")])], [1, 0], on_retry=boom)
        self.assertEqual(len(self.calls), 1)

    def test_zero_cases(self):
        with self.assertRaises(RuntimeError):
            self._run([_report([])], [0])
        self.assertEqual(len(self.calls), 1)

    def test_skip_flaky_dup_stats_errors_exit(self):
        cases = [
            ([_report([_spec("s", "skipped", "skipped", "skipped")], skipped=1, expected=0)], [0]),
            (
                [
                    _report(
                        [
                            _spec(
                                "f",
                                "passed",
                                "flaky",
                                extra_results=[{"status": "passed", "errors": []}],
                            )
                        ],
                        flaky=1,
                        expected=0,
                    )
                ],
                [0],
            ),
            ([_report([_spec("d"), _spec("d")])], [0]),
            ([_report([_spec("a")], expected=9)], [0]),
            ([_report([_spec("a")], errors=[{"message": "boom"}])], [0]),
            ([_report([_spec("a")])], [2]),
            ([_report([_spec("a")])], [1]),
            ([_report([_spec("bad", "failed", "unexpected")], unexpected=1)], [0]),
        ]
        for reports, codes in cases:
            self.calls.clear()
            with self.subTest(codes=codes, stats=reports[0]["stats"]):
                with self.assertRaises(RuntimeError):
                    self._run(reports, codes)
                self.assertEqual(len(self.calls), 1)

    def test_retry_must_match_failed_ids(self):
        first = _report([_spec("bad", "timedOut", "unexpected"), _spec("ok")], unexpected=1)
        extras = [
            _report([_spec("bad"), _spec("ok")]),
            _report([_spec("ok")]),
            _report([_spec("bad", extra_results=[{"status": "passed", "errors": []}])]),
            _report([_spec("bad", "failed", "unexpected")], unexpected=1),
        ]
        codes = [0, 0, 0, 1]
        for report, code in zip(extras, codes):
            self.calls.clear()
            with self.subTest(code=code, ids=[s["id"] for s in report["suites"][0]["specs"]]):
                with self.assertRaises(RuntimeError):
                    self._run([first, report], [1, code])
                self.assertEqual(len(self.calls), 2)

    def test_reject_symlink_and_stale(self):
        target = self.folder / "real.json"
        target.write_text("{}")

        def symlink_cmd(argv, cwd, log, env, timeout, lock_fd=None):
            self.calls.append(argv)
            Path(log).write_text("log\n")
            os.symlink(target, env["PLAYWRIGHT_JSON_OUTPUT_FILE"])
            return {"exitCode": 0, "command": argv, "seconds": 0, "log": str(log)}

        with patch("web_retest.command", side_effect=symlink_cmd):
            with self.assertRaises(RuntimeError):
                web_retest.run_browser(
                    self.config, self.prefix, self.workspace, self.folder, lambda *_: None
                )

        def stale_cmd(argv, cwd, log, env, timeout, lock_fd=None):
            path = Path(env["PLAYWRIGHT_JSON_OUTPUT_FILE"])
            path.write_text(json.dumps(_report([_spec("a")])))
            os.utime(path, (1, 1))
            Path(log).write_text("log\n")
            return {"exitCode": 0, "command": argv, "seconds": 0, "log": str(log)}

        with patch("web_retest.command", side_effect=stale_cmd):
            with self.assertRaises(RuntimeError):
                web_retest.run_browser(
                    self.config, self.prefix, self.workspace, self.folder, lambda *_: None
                )

    def test_retry_fail_keeps_log(self):
        first = _report([_spec("bad", "failed", "unexpected")], unexpected=1)
        with self.assertRaises(RuntimeError):
            self._run(
                [first, _report([_spec("bad", "failed", "unexpected")], unexpected=1)], [1, 1]
            )
        logs = list(self.folder.glob("pw-*.log"))
        reports = list(self.folder.glob("pw-*.json"))
        self.assertEqual(len(logs), 2)
        self.assertEqual(len(reports), 2)


if __name__ == "__main__":
    unittest.main()
