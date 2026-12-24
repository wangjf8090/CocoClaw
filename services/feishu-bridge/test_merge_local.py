from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

import merge_local
from unittest.mock import patch as mock_patch


def merge_approved(repo, *args):
    return merge_local.merge_approved(repo, *args, reports=repo.parent / "unused")


def _git(repo: Path, *args: str, input: bytes | None = None) -> bytes:
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        input=input,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
        shell=False,
    )
    if proc.returncode != 0:
        raise AssertionError(proc.stderr.decode("utf-8", "replace"))
    return proc.stdout


def _rev(repo: Path, name: str = "HEAD") -> str:
    return _git(repo, "rev-parse", name).decode("ascii").strip()


class MergeLocalTest(unittest.TestCase):
    def setUp(self) -> None:
        review = mock_patch.object(merge_local, "_review")
        self.review = review.start()
        self.addCleanup(review.stop)
        self._tmp = tempfile.TemporaryDirectory(prefix="merge-local-test-")
        self.repo = Path(self._tmp.name)
        _git(self.repo, "init")
        _git(self.repo, "symbolic-ref", "HEAD", "refs/heads/dev")
        _git(self.repo, "config", "user.email", "dev@example.test")
        _git(self.repo, "config", "user.name", "dev")
        src = self.repo / "server" / "src"
        src.mkdir(parents=True)
        (src / "app.ts").write_text("one\n", encoding="utf-8")
        _git(self.repo, "add", "server/src/app.ts")
        _git(self.repo, "commit", "-m", "base")
        self.base = _rev(self.repo)
        _git(self.repo, "update-ref", "refs/remotes/origin/dev", self.base)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _patch(self, rel: str, old: str, new: str) -> bytes:
        path = self.repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        existed = path.exists()
        if existed:
            path.write_text(old, encoding="utf-8")
        path.write_text(new, encoding="utf-8")
        _git(self.repo, "add", "--", rel)
        patch = _git(self.repo, "diff", "--cached", "--", rel)
        _git(self.repo, "reset", "--hard", "HEAD")
        if not existed and path.exists():
            path.unlink()
        return patch

    def test_pass(self) -> None:
        patch = self._patch("server/src/app.ts", "one\n", "two\n")
        commit = merge_approved(self.repo, self.base, patch, ["server/src/app.ts"], "task-1")
        self.assertEqual(_rev(self.repo), commit)
        self.assertEqual((self.repo / "server/src/app.ts").read_text(encoding="utf-8"), "two\n")
        self.assertEqual(_git(self.repo, "status", "--porcelain"), b"")

    def test_pass_fast_forward_from_ancestor(self) -> None:
        (self.repo / "server/src/app.ts").write_text("mid\n", encoding="utf-8")
        _git(self.repo, "add", "server/src/app.ts")
        _git(self.repo, "commit", "-m", "ahead-base")
        new_base = _rev(self.repo)
        _git(self.repo, "update-ref", "refs/remotes/origin/dev", new_base)
        patch = self._patch("server/src/app.ts", "mid\n", "two\n")
        _git(self.repo, "reset", "--hard", self.base)
        commit = merge_approved(self.repo, new_base, patch, ["server/src/app.ts"], "task-ff")
        self.assertEqual(_rev(self.repo), commit)
        self.assertEqual((self.repo / "server/src/app.ts").read_text(encoding="utf-8"), "two\n")

    def test_non_dev(self) -> None:
        _git(self.repo, "checkout", "-b", "other")
        patch = self._patch("server/src/app.ts", "one\n", "two\n")
        with self.assertRaises(RuntimeError):
            merge_approved(self.repo, self.base, patch, ["server/src/app.ts"], "task-1")
        self.assertEqual(_rev(self.repo), self.base)

    def test_dirty(self) -> None:
        (self.repo / "server/src/app.ts").write_text("dirty\n", encoding="utf-8")
        patch = b"placeholder\n"
        with self.assertRaises(RuntimeError):
            merge_approved(self.repo, self.base, patch, ["server/src/app.ts"], "task-1")
        self.assertEqual(_rev(self.repo), self.base)

    def test_dirty_index(self) -> None:
        (self.repo / "server/src/app.ts").write_text("staged\n", encoding="utf-8")
        _git(self.repo, "add", "server/src/app.ts")
        (self.repo / "server/src/app.ts").write_text("one\n", encoding="utf-8")
        with self.assertRaises(RuntimeError):
            merge_approved(self.repo, self.base, b"placeholder\n", ["server/src/app.ts"], "task-1")
        self.assertEqual(
            _git(self.repo, "diff", "--cached", "--name-only").decode("utf-8").strip(),
            "server/src/app.ts",
        )

    def test_consecutive_local_merges_without_push(self):
        path = "server/src/app.ts"
        first = merge_approved(self.repo, self.base, self._patch(path, "one\n", "two\n"), [path], "first")
        second = merge_approved(self.repo, first, self._patch(path, "two\n", "three\n"), [path], "next")
        self.assertEqual(_rev(self.repo), second)
        self.assertEqual(_rev(self.repo,"HEAD^"), first)
        self.assertEqual(_rev(self.repo,"refs/remotes/origin/dev"),self.base)
        self.assertEqual((self.repo / path).read_text(),"three\n")
        self.assertEqual(self.review.call_count,2)

    def test_remote_ref_removed_after_merge(self) -> None:
        patch = self._patch("server/src/app.ts", "one\n", "two\n")
        real_git = merge_local._git

        def wrapped(repo, args, env=None, input=None):
            out = real_git(repo, args, env=env, input=input)
            if args[:2] == ["merge", "--ff-only"]:
                _git(self.repo, "update-ref", "-d", "refs/remotes/origin/dev")
            return out

        with mock_patch.object(merge_local, "_git", side_effect=wrapped):
            commit = merge_approved(self.repo, self.base, patch, ["server/src/app.ts"], "task-remote-gone")
        self.assertEqual(commit, _rev(self.repo))

    def test_diverged_tracking_ref(self):
        path = "server/src/app.ts"
        tree = _rev(self.repo,"HEAD^{tree}")
        divergent = _git(self.repo, "commit-tree", tree, "-m", "unrelated").decode().strip()
        _git(self.repo, "update-ref", "refs/remotes/origin/dev", divergent)
        with self.assertRaises(RuntimeError):
            merge_approved(self.repo, self.base, self._patch(path,"one\n","two\n"),[path],"diverged")
        self.assertEqual(_rev(self.repo), self.base)
        self.review.assert_not_called()

    def test_stale_remote(self) -> None:
        (self.repo / "server/src/app.ts").write_text("next\n", encoding="utf-8")
        _git(self.repo, "add", "server/src/app.ts")
        _git(self.repo, "commit", "-m", "next")
        _git(self.repo, "update-ref", "refs/remotes/origin/dev", _rev(self.repo))
        _git(self.repo, "reset", "--hard", self.base)
        patch = self._patch("server/src/app.ts", "one\n", "two\n")
        with self.assertRaises(RuntimeError):
            merge_approved(self.repo, self.base, patch, ["server/src/app.ts"], "task-1")

    def test_stale_local_ahead(self) -> None:
        (self.repo / "server/src/app.ts").write_text("ahead\n", encoding="utf-8")
        _git(self.repo, "add", "server/src/app.ts")
        _git(self.repo, "commit", "-m", "ahead")
        ahead = _rev(self.repo)
        patch = self._patch("server/src/app.ts", "ahead\n", "two\n")
        with self.assertRaises(RuntimeError):
            merge_approved(self.repo, self.base, patch, ["server/src/app.ts"], "task-1")
        self.assertEqual(_rev(self.repo), ahead)

    def test_illegal_path(self) -> None:
        patch = self._patch("README.md", "", "nope\n")
        with self.assertRaises(RuntimeError):
            merge_approved(self.repo, self.base, patch, ["README.md"], "task-1")
        self.assertEqual(_rev(self.repo), self.base)
        self.assertFalse((self.repo / "README.md").exists())

    def test_path_mismatch(self) -> None:
        patch = self._patch("server/src/app.ts", "one\n", "two\n")
        with self.assertRaises(RuntimeError):
            merge_approved(self.repo, self.base, patch, ["server/src/other.ts"], "task-1")
        self.assertEqual(_rev(self.repo), self.base)

    def test_delete_rejected(self) -> None:
        patch = (
            b"diff --git a/server/src/app.ts b/server/src/app.ts\n"
            b"deleted file mode 100644\n"
            b"index 0000000..0000000\n"
            b"--- a/server/src/app.ts\n"
            b"+++ /dev/null\n"
            b"@@ -1 +0,0 @@\n"
            b"-one\n"
        )
        with self.assertRaises(RuntimeError):
            merge_approved(self.repo, self.base, patch, ["server/src/app.ts"], "task-1")
        self.assertEqual(_rev(self.repo), self.base)

    def test_executable_rejected(self) -> None:
        patch = (
            b"diff --git a/server/src/app.ts b/server/src/app.ts\n"
            b"old mode 100644\n"
            b"new mode 100755\n"
        )
        with self.assertRaises(RuntimeError):
            merge_approved(self.repo, self.base, patch, ["server/src/app.ts"], "task-1")
        self.assertEqual(_rev(self.repo), self.base)

    def test_hidden_path_rejected(self) -> None:
        with self.assertRaises(RuntimeError):
            merge_approved(
                self.repo,
                self.base,
                b"placeholder\n",
                ["server/src/.secret.ts"],
                "task-1",
            )


if __name__ == "__main__":
    unittest.main()


class ReviewHookTest(unittest.TestCase):
    def test_precommit_rejection_keeps_dev(self):
        case = MergeLocalTest()
        case.setUp()
        self.addCleanup(case.doCleanups)
        self.addCleanup(case.tearDown)
        patch = case._patch("server/src/app.ts", "one\n", "two\n")
        hook = case.repo / ".git/hooks/pre-commit"
        hook.write_text("#!/bin/sh\nexit 1\n")
        hook.chmod(0o700)
        with self.assertRaises(RuntimeError):
            merge_approved(case.repo, case.base, patch, ["server/src/app.ts"], "task-2")
        self.assertEqual(_rev(case.repo), case.base)
