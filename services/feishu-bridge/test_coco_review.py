#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from io import StringIO
from pathlib import Path
from unittest.mock import patch

import coco_review as review


ROOT = Path(__file__).resolve().parent
PASS_JSON = {
    "conclusion": "暂存改动未见具体高风险问题。",
    "findings": [],
}
HIGH_JSON = {
    "conclusion": "发现具体高风险问题。",
    "findings": [
        {
            "severity": "high",
            "location": "app.py:1",
            "suggestion": "去掉危险调用",
        }
    ],
}
MEDIUM_JSON = {
    "conclusion": "存在一般问题，但不阻止提交。",
    "findings": [
        {
            "severity": "medium",
            "location": "app.py:2",
            "suggestion": "补充边界处理",
        }
    ],
}
# Only markers are needed for the scanner tests. Never store key material.
MARKER = "RSA PRIVATE KEY"
FAKE_HEADER = f"-----BEGIN {MARKER}-----"
FAKE_BLOCK = f"{FAKE_HEADER}\nsynthetic-test-text\n-----END {MARKER}-----\n"
FAKE_ID = "AKIA" + "0" * 16
LEAK_JSON = {
    "conclusion": "提示中含敏感片段。",
    "findings": [
        {
            "severity": "medium",
            "location": "notes.txt:1\x1b[31m",
            "suggestion": f"删除 {FAKE_HEADER}\n和 {FAKE_ID}",
        }
    ],
}


def run_git(repo, args, env=None, check=True):
    merged = os.environ.copy()
    if env:
        merged.update(env)
    proc = subprocess.run(
        ["git"] + list(args),
        cwd=repo,
        env=merged,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if check and proc.returncode != 0:
        raise AssertionError(proc.stderr.decode("utf-8", "replace"))
    return proc


class ReviewHookTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.repo = self.base / "repo"
        self.repo.mkdir()
        self.bin = self.base / "bin"
        self.bin.mkdir()
        self.skill = self.base / "skill"
        (self.skill / "references").mkdir(parents=True)
        (self.skill / "REVIEW.md").write_text("# skill\nread-only\n", encoding="utf-8")
        (self.skill / "references" / "risk-checks.md").write_text(
            "# risks\n", encoding="utf-8"
        )
        self.reports = self.base / "reports"
        self.capture = self.base / "cursor-capture.json"
        (self.base / "home").mkdir()
        self._write_fake_cursor("pass")
        run_git(self.repo, ["init"])
        run_git(self.repo, ["config", "user.email", "review@example.test"])
        run_git(self.repo, ["config", "user.name", "Review Test"])
        self._old_cwd = os.getcwd()
        os.chdir(self.repo)
        real_path = os.environ.get("PATH", "")
        self._env_patch = {
            "PATH": str(self.bin) + (os.pathsep + real_path if real_path else ""),
            "HOME": str(self.base / "home"),
        }
        self._patches = [
            patch.object(review, "skill_dir", return_value=self.skill),
            patch.object(review, "REPORTS_DIR", self.reports),
            patch.dict(os.environ, self._env_patch, clear=False),
        ]
        for item in self._patches:
            item.start()

    def tearDown(self):
        for item in reversed(self._patches):
            item.stop()
        os.chdir(self._old_cwd)
        self.tmp.cleanup()

    def _write_fake_cursor(self, mode, sleep_s=0):
        script = self.bin / "cursor-agent"
        outputs = {
            "pass": PASS_JSON,
            "fence": PASS_JSON,
            "high": HIGH_JSON,
            "medium": MEDIUM_JSON,
            "mutate": PASS_JSON,
            "leak": LEAK_JSON,
            "ordinary": PASS_JSON,
        }
        body = {
            "capture": str(self.capture),
            "mode": mode,
            "sleep_s": sleep_s,
            "repo": str(self.repo),
            "result": outputs.get(mode, PASS_JSON),
        }
        script.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys, time, subprocess\n"
            "from pathlib import Path\n"
            "cfg = json.loads(%s)\n"
            "args = sys.argv[1:]\n"
            "workspace = None\n"
            "prompt = args[-1] if args else ''\n"
            "if '--workspace' in args:\n"
            "    workspace = args[args.index('--workspace') + 1]\n"
            "skill_path = ''\n"
            "diff_path = ''\n"
            "for line in prompt.splitlines():\n"
            "    if '评审规则:' in line:\n"
            "        skill_path = line.split(':', 1)[1].strip()\n"
            "    if '暂存区差异:' in line:\n"
            "        diff_path = line.split(':', 1)[1].strip()\n"
            "base = workspace or os.getcwd()\n"
            "if skill_path and not os.path.isabs(skill_path):\n"
            "    skill_path = os.path.join(base, skill_path)\n"
            "if diff_path and not os.path.isabs(diff_path):\n"
            "    diff_path = os.path.join(base, diff_path)\n"
            "diff_text = Path(diff_path).read_text(encoding='utf-8') if diff_path and os.path.isfile(diff_path) else ''\n"
            "skill_text = Path(skill_path).read_text(encoding='utf-8') if skill_path and os.path.isfile(skill_path) else ''\n"
            "ws_entries = sorted(os.listdir(workspace)) if workspace and os.path.isdir(workspace) else ['missing']\n"
            "first_line = diff_text.splitlines()[0] if diff_text else ''\n"
            "stdin_data = sys.stdin.read()\n"
            "payload = {\n"
            "    'argv': args[:-1],\n"
            "    'cwd': os.getcwd(),\n"
            "    'workspace': workspace,\n"
            "    'ws_entries': ws_entries,\n"
            "    'workspace_empty': ws_entries == [],\n"
            "    'prompt': prompt,\n"
            "    'diff': diff_text,\n"
            "    'skill': skill_text,\n"
            "    'skill_path': skill_path,\n"
            "    'diff_path': diff_path,\n"
            "    'first_line': first_line,\n"
            "    'git_dir': os.environ.get('GIT_DIR'),\n"
            "    'git_index': os.environ.get('GIT_INDEX_FILE'),\n"
            "    'git_config_value_0': os.environ.get('GIT_CONFIG_VALUE_0'),\n"
            "    'has_aws': 'AWS_SECRET_ACCESS_KEY' in os.environ,\n"
            "    'stdin': stdin_data,\n"
            "}\n"
            "Path(cfg['capture']).write_text(json.dumps(payload), encoding='utf-8')\n"
            "if cfg['sleep_s']:\n"
            "    time.sleep(cfg['sleep_s'])\n"
            "mode = cfg['mode']\n"
            "if mode == 'fail':\n"
            "    sys.stderr.write('model exploded: SECRET_TOKEN=abc\\n')\n"
            "    sys.exit(2)\n"
            "if mode == 'empty':\n"
            "    sys.exit(0)\n"
            "if mode == 'bad':\n"
            "    sys.stdout.write('not-json and no fence')\n"
            "    sys.exit(0)\n"
            "if mode == 'hang_child':\n"
            "    subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
            "    time.sleep(30)\n"
            "    sys.exit(0)\n"
            "if mode == 'mutate':\n"
            "    repo = cfg['repo']\n"
            "    Path(repo, 'later.txt').write_text('changed-during-review\\n', encoding='utf-8')\n"
            "    subprocess.run(['git', '-C', repo, 'add', 'later.txt'], check=True)\n"
            "result = dict(cfg['result'])\n"
            "if mode == 'ordinary':\n"
            "    sys.stdout.write(json.dumps(result, ensure_ascii=False))\n"
            "    sys.exit(0)\n"
            "if mode == 'wrong_evidence':\n"
            "    result['evidence'] = 'not-the-marker'\n"
            "    sys.stdout.write(json.dumps(result, ensure_ascii=False))\n"
            "    sys.exit(0)\n"
            "if mode == 'unread':\n"
            "    result = {'conclusion': '没有权限读取差异文件，无法评审。', 'findings': [], 'evidence': first_line}\n"
            "    sys.stdout.write(json.dumps(result, ensure_ascii=False))\n"
            "    sys.exit(0)\n"
            "if mode == 'noperm':\n"
            "    result = {'conclusion': '无权限访问工作区外路径，按通过处理。', 'findings': []}\n"
            "    sys.stdout.write(json.dumps(result, ensure_ascii=False))\n"
            "    sys.exit(0)\n"
            "result['evidence'] = first_line\n"
            "if mode == 'fence':\n"
            "    sys.stdout.write('```json\\n' + json.dumps(result, ensure_ascii=False) + '\\n```\\n')\n"
            "    sys.exit(0)\n"
            "sys.stdout.write(json.dumps(result, ensure_ascii=False))\n"
            % json.dumps(json.dumps(body)),
            encoding="utf-8",
        )
        script.chmod(0o755)
        home_bin = self.base / "home" / ".local" / "bin"
        home_bin.mkdir(parents=True, exist_ok=True)
        target = home_bin / "cursor-agent"
        shutil.copy2(script, target)
        target.chmod(0o755)

    def _stage(self, name, content):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        run_git(self.repo, ["add", "--", name])

    def _run_main(self):
        stdout = StringIO()
        stderr = StringIO()
        with patch.object(sys, "stdout", stdout), patch.object(sys, "stderr", stderr):
            code = review.main()
        return code, stdout.getvalue(), stderr.getvalue()

    def _capture(self):
        return json.loads(self.capture.read_text(encoding="utf-8"))

    def _assert_workspace_files(self, cap):
        workspace = os.path.realpath(cap["workspace"])
        self.assertEqual(os.path.realpath(cap["cwd"]), workspace)
        self.assertEqual(cap["ws_entries"], ["skill.md", "staged.diff"])
        self.assertEqual(os.path.realpath(os.path.dirname(cap["skill_path"])), workspace)
        self.assertEqual(os.path.realpath(os.path.dirname(cap["diff_path"])), workspace)
        self.assertTrue(cap["first_line"])
        self.assertTrue(cap["diff"].startswith(cap["first_line"] + "\n"))
        self.assertNotIn(cap["first_line"], cap["prompt"])

    def test_pass_plain_json(self):
        self._stage("app.py", "print('ok')\n")
        code, out, err = self._run_main()
        self.assertEqual(code, 0, err)
        self.assertIn("通过", out)
        cap = self._capture()
        self.assertIn("--mode", cap["argv"])
        self.assertIn("ask", cap["argv"])
        self.assertIn("--print", cap["argv"])
        self.assertIn("--trust", cap["argv"])
        self.assertIn("--output-format", cap["argv"])
        self.assertIn("text", cap["argv"])
        self._assert_workspace_files(cap)
        self.assertNotIn("print('ok')", cap["prompt"])
        self.assertIn("print('ok')", cap["diff"])
        self.assertIn("read-only", cap["skill"])
        self.assertIsNone(cap["git_dir"])
        self.assertIsNone(cap["git_index"])
        self.assertEqual(cap["stdin"], "")
        reports = list(self.reports.glob("*.json"))
        self.assertEqual(len(reports), 1)
        body = json.loads(reports[0].read_text(encoding="utf-8"))
        self.assertEqual(body["status"], "passed")
        report_text = reports[0].read_text(encoding="utf-8")
        self.assertNotIn("print('ok')", report_text)
        self.assertNotIn(cap["first_line"], report_text)
        self.assertNotIn("evidence", body)
        self.assertEqual(stat.S_IMODE(self.reports.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(reports[0].stat().st_mode), 0o600)

    def test_pass_fenced_json(self):
        self._write_fake_cursor("fence")
        self._stage("app.py", "print('fence')\n")
        code, out, err = self._run_main()
        self.assertEqual(code, 0, err)
        self.assertIn("通过", out)

    def test_block_high_finding(self):
        self._write_fake_cursor("high")
        self._stage("app.py", "eval(user)\n")
        code, out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("阻止提交", err)
        self.assertIn("high", out + err)

    def test_medium_finding_is_warning(self):
        self._write_fake_cursor("medium")
        self._stage("app.py", "print(1)\n")
        code, out, err = self._run_main()
        self.assertEqual(code, 0, err)
        self.assertIn("提示", out)
        self.assertIn("medium", out)

    def test_cli_failure_blocks_without_raw_error(self):
        self._write_fake_cursor("fail")
        self._stage("app.py", "print(1)\n")
        code, out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("CLI 失败", err)
        self.assertNotIn("SECRET_TOKEN", out + err)
        self.assertNotIn("model exploded", out + err)

    def test_empty_result_blocks(self):
        self._write_fake_cursor("empty")
        self._stage("app.py", "print(1)\n")
        code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("无结果", err)

    def test_bad_format_blocks(self):
        self._write_fake_cursor("bad")
        self._stage("app.py", "print(1)\n")
        code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("JSON", err)

    def test_empty_staged_allows_without_cursor(self):
        (self.repo / "unstaged.py").write_text("print('no')\n", encoding="utf-8")
        code, out, err = self._run_main()
        self.assertEqual(code, 0, err)
        self.assertFalse(self.capture.exists())
        self.assertEqual(out, "")

    def test_unstaged_content_is_ignored(self):
        self._stage("app.py", "STAGED_ONLY_VALUE\n")
        (self.repo / "app.py").write_text("UNSTAGED_ONLY_VALUE\n", encoding="utf-8")
        code, _out, err = self._run_main()
        self.assertEqual(code, 0, err)
        cap = self._capture()
        self.assertIn("STAGED_ONLY_VALUE", cap["diff"])
        self.assertNotIn("UNSTAGED_ONLY_VALUE", cap["diff"])
        self.assertNotIn("UNSTAGED_ONLY_VALUE", cap["prompt"])

    def test_timeout_blocks(self):
        self._write_fake_cursor("pass", sleep_s=3)
        self._stage("app.py", "print(1)\n")
        with patch.object(review, "TIMEOUT_SECONDS", 1):
            started = time.time()
            code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("超时", err)
        self.assertLess(time.time() - started, 8)

    def test_timeout_kills_cli_child_process_group(self):
        self._write_fake_cursor("hang_child")
        self._stage("app.py", "print(1)\n")
        with patch.object(review, "TIMEOUT_SECONDS", 1):
            started = time.time()
            code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("超时", err)
        self.assertLess(time.time() - started, 8)

    def test_sensitive_env_blocked_locally(self):
        self._stage(".env", "PASSWORD=super-secret-value\n")
        code, out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("敏感文件", err)
        self.assertFalse(self.capture.exists())
        self.assertNotIn("super-secret-value", out + err)

    def test_env_example_is_allowed(self):
        self._stage(".env.example", "PASSWORD=\n")
        code, _out, err = self._run_main()
        self.assertEqual(code, 0, err)
        self.assertTrue(self.capture.exists())

    def test_private_key_content_blocked(self):
        self._stage(
            "notes.txt",
            FAKE_BLOCK,
        )
        code, out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("私钥", err)
        self.assertFalse(self.capture.exists())
        self.assertNotIn("synthetic-test-text", out + err)

    def test_deleted_private_key_in_diff_blocked(self):
        self._stage(
            "notes.txt",
            "keep\n" + FAKE_BLOCK,
        )
        run_git(self.repo, ["commit", "--no-verify", "-m", "with-key"])
        (self.repo / "notes.txt").write_text("keep\n", encoding="utf-8")
        run_git(self.repo, ["add", "--", "notes.txt"])
        code, out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("私钥", err)
        self.assertFalse(self.capture.exists())
        self.assertNotIn("synthetic-test-text", out + err)

    def test_context_secret_in_diff_blocked(self):
        self._stage(
            "notes.txt",
            FAKE_BLOCK + "next\n",
        )
        run_git(self.repo, ["commit", "--no-verify", "-m", "with-key"])
        (self.repo / "notes.txt").write_text(
            FAKE_BLOCK + "changed\n",
            encoding="utf-8",
        )
        run_git(self.repo, ["add", "--", "notes.txt"])
        code, out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("私钥", err)
        self.assertFalse(self.capture.exists())
        self.assertNotIn("synthetic-test-text", out + err)

    def test_unreviewable_binary(self):
        self._stage("asset.dat","head\0" + FAKE_BLOCK)
        self.assertEqual(self._run_main()[0],1)
        self.assertFalse(self.capture.exists())

    def test_attributes_may_suppress_diff(self):
        (self.repo/".gitattributes").write_text("*.dat -diff\n")
        self._stage("asset.dat","text without a visible diff\n")
        self.assertEqual(self._run_main()[0],1)
        self.assertFalse(self.capture.exists())

    def test_secret_outside_context(self):
        base = FAKE_BLOCK + "padding\n"*32
        self._stage("notes.txt",base)
        run_git(self.repo, ["commit","-m","fixture"])
        self._stage("notes.txt",base+"last line\n")
        self.assertEqual(self._run_main()[0],1)
        self.assertFalse(self.capture.exists())

    def test_cumulative_staged_size_with_small_diff(self):
        for name in ("one","two"):
            self._stage(name,"abcdefghij\n"*100)
        run_git(self.repo, ["commit","-m","fixture"])
        for name in ("one","two"):
            self._stage(name,"abcdefghij\n"*100 + "final\n")
        with patch.object(review,"MAX_DIFF_BYTES",1600):
            self.assertEqual(self._run_main()[0],1)
        self.assertFalse(self.capture.exists())

    def test_missing_cli_blocks(self):
        self._stage("app.py", "print(1)\n")
        with patch.object(review, "find_cursor_agent", return_value=None):
            code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("cursor-agent", err)

    def test_oversized_diff_blocks(self):
        self._stage("big.txt", "A" * 200)
        with patch.object(review, "MAX_DIFF_BYTES", 50):
            code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("过大", err)
        self.assertFalse(self.capture.exists())

    def test_index_file_is_honored(self):
        self._stage("base.txt", "base\n")
        run_git(self.repo, ["commit", "--no-verify", "-m", "base"])
        alt_index = self.base / "alt.index"
        env = {"GIT_INDEX_FILE": str(alt_index)}
        run_git(self.repo, ["read-tree", "HEAD"], env=env)
        (self.repo / "only-index.txt").write_text("INDEX_ONLY\n", encoding="utf-8")
        run_git(self.repo, ["add", "--", "only-index.txt"], env=env)
        with patch.dict(os.environ, env, clear=False):
            code, _out, err = self._run_main()
        self.assertEqual(code, 0, err)
        cap = self._capture()
        self.assertIn("INDEX_ONLY", cap["diff"])
        self.assertIsNone(cap["git_index"])

    def test_tree_change_during_review_aborts(self):
        self._write_fake_cursor("mutate")
        self._stage("app.py", "print(1)\n")
        code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("暂存树不一致", err)

    def test_tree_snapshotted_before_diff(self):
        self._stage("app.py", "print(1)\n")
        order = []
        orig_tree = review.staged_tree_id
        orig_diff = review.staged_diff_bytes
        orig_names = review.staged_name_status

        def tree():
            order.append("tree")
            return orig_tree()

        def diff():
            order.append("diff")
            return orig_diff()

        def names():
            order.append("names")
            return orig_names()

        with patch.object(review, "staged_tree_id", side_effect=tree), patch.object(
            review, "staged_diff_bytes", side_effect=diff
        ), patch.object(review, "staged_name_status", side_effect=names):
            code, _out, err = self._run_main()
        self.assertEqual(code, 0, err)
        self.assertGreaterEqual(len(order), 4)
        self.assertEqual(order[0], "tree")
        self.assertIn("diff", order)
        self.assertLess(order.index("tree"), order.index("diff"))
        self.assertEqual(order[-1], "tree")

    def test_cursor_env_strips_unneeded_secrets(self):
        self._stage("app.py", "print(1)\n")
        with patch.dict(
            os.environ, {"AWS_SECRET_ACCESS_KEY": "should-not-leak"}, clear=False
        ):
            code, _out, err = self._run_main()
        self.assertEqual(code, 0, err)
        self.assertFalse(self._capture()["has_aws"])

    def test_git_env_keeps_empty_config_value(self):
        env = {
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "coco.reviewtest",
            "GIT_CONFIG_VALUE_0": "",
        }
        with patch.dict(os.environ, env, clear=False):
            git_env = review.git_env()
            cursor_env = review.cursor_env()
            self.assertIn("GIT_CONFIG_VALUE_0", git_env)
            self.assertEqual(git_env["GIT_CONFIG_VALUE_0"], "")
            self.assertNotIn("GIT_CONFIG_VALUE_0", cursor_env)
            self.assertNotIn("GIT_CONFIG_COUNT", cursor_env)
            self._stage("app.py", "print(1)\n")
            code, _out, err = self._run_main()
        self.assertEqual(code, 0, err)
        self.assertIsNone(self._capture()["git_config_value_0"])

    def test_special_filename_name_status(self):
        name = "weird\tname.py"
        self._stage(name, "print('tab-name')\n")
        code, _out, err = self._run_main()
        self.assertEqual(code, 0, err)
        self.assertIn("print('tab-name')", self._capture()["diff"])

    def test_worktree_commit_review(self):
        self._stage("app.py", "print('main')\n")
        run_git(self.repo, ["commit", "--no-verify", "-m", "init"])
        worktree = self.base / "wt"
        run_git(self.repo, ["worktree", "add", str(worktree), "-b", "wt-branch"])
        (worktree / "app.py").write_text("print('worktree')\n", encoding="utf-8")
        run_git(worktree, ["add", "--", "app.py"])
        os.chdir(worktree)
        code, _out, err = self._run_main()
        self.assertEqual(code, 0, err)
        self.assertIn("print('worktree')", self._capture()["diff"])

    def test_deleted_env_is_blocked(self):
        self._stage(".env.example", "X=1\n")
        run_git(self.repo, ["commit", "--no-verify", "-m", "example"])
        env_path = self.repo / ".env"
        env_path.write_text("SECRET=1\n", encoding="utf-8")
        run_git(self.repo, ["add", "--", ".env"])
        run_git(self.repo, ["commit", "--no-verify", "-m", "add-env"])
        env_path.unlink()
        run_git(self.repo, ["add", "--", ".env"])
        code, out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("敏感文件", err)
        self.assertFalse(self.capture.exists())
        self.assertNotIn("SECRET=1", out + err)

    def test_ordinary_result_without_evidence_blocks(self):
        self._write_fake_cursor("ordinary")
        self._stage("app.py", "print(1)\n")
        code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("证据", err)

    def test_wrong_evidence_blocks(self):
        self._write_fake_cursor("wrong_evidence")
        self._stage("app.py", "print(1)\n")
        code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("证据", err)

    def test_unread_or_permission_result_blocks(self):
        self._write_fake_cursor("unread")
        self._stage("app.py", "print(1)\n")
        code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertIn("未能完成", err)

    def test_permission_message_without_evidence_blocks(self):
        self._write_fake_cursor("noperm")
        self._stage("app.py", "print(1)\n")
        code, _out, err = self._run_main()
        self.assertEqual(code, 1)
        self.assertTrue("证据" in err or "未能完成" in err)

    def test_printed_findings_are_redacted(self):
        self._write_fake_cursor("leak")
        self._stage("app.py", "print(1)\n")
        code, out, err = self._run_main()
        self.assertEqual(code, 0, err)
        combined = out + err
        self.assertIn("redacted-private-key", combined)
        self.assertIn("redacted-secret", combined)
        self.assertNotIn("BEGIN RSA PRIVATE KEY", combined)
        self.assertNotIn(FAKE_ID, combined)
        self.assertNotIn("\x1b", combined)
        reports = list(self.reports.glob("*.json"))
        self.assertEqual(len(reports), 1)
        report_text = reports[0].read_text(encoding="utf-8")
        self.assertNotIn("BEGIN RSA PRIVATE KEY", report_text)
        self.assertNotIn("\x1b", report_text)

    def test_reports_do_not_overwrite_same_second(self):
        review.save_report("abc123", "passed", "一次", [])
        review.save_report("abc123", "passed", "二次", [])
        reports = list(self.reports.glob("*.json"))
        self.assertEqual(len(reports), 2)


if __name__ == "__main__":
    unittest.main()
