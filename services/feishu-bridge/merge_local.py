"""Controlled local merge of an approved patch onto a trusted dev worktree."""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
import sys
import json
from pathlib import Path

_BASE_RE = re.compile(r"^[0-9a-f]{40}$")


def preflight(repo: Path, base: str, patch: bytes, paths: list[str]) -> tuple[tuple[str,str], str]:
    """Validate the exact target tree before issuing or consuming a merge approval."""
    if not _BASE_RE.fullmatch(base) or not paths or not patch:
        raise RuntimeError("invalid candidate")
    wanted = _normalize_paths(paths)
    baseline = _precheck(repo, base)

    with tempfile.TemporaryDirectory(prefix="merge-local-") as tmp:
        index = str(Path(tmp) / "index")
        env = _index_env(index)
        _git(repo, ["read-tree", base], env=env)
        _git(repo, ["apply", "--cached", "--check", "-"], env=env, input=bytes(patch))
        _git(repo, ["apply", "--cached", "-"], env=env, input=bytes(patch))
        tree = _git(repo, ["write-tree"], env=env).decode("ascii").strip()
        _verify_tree(repo, base, tree, wanted)
    return baseline, tree


def merge_approved(
    repo: Path, base: str, patch: bytes, paths: list[str], task_id: str, *, reports: Path
) -> str:
    repo = Path(repo)
    if not isinstance(base, str) or not _BASE_RE.fullmatch(base):
        raise RuntimeError("invalid base")
    if not isinstance(patch, (bytes, bytearray)) or not patch:
        raise RuntimeError("invalid patch")
    if not isinstance(paths, list) or not paths:
        raise RuntimeError("invalid paths")
    if not isinstance(task_id, str) or not task_id or "\n" in task_id or "\0" in task_id:
        raise RuntimeError("invalid task_id")
    if not repo.is_dir():
        raise RuntimeError("invalid repo")

    baseline, tree = preflight(repo, base, patch, paths)
    with tempfile.TemporaryDirectory(prefix="merge-local-") as tmp:
        # Use a real commit in a disposable detached worktree so Coco Review
        # and any other installed hooks run before the dev ref can advance.
        scratch = Path(tmp) / "review"
        _git(repo, ["worktree", "add", "--detach", str(scratch), base])
        try:
            _git(scratch, ["apply", "--index", "-"], input=bytes(patch))
            if _git(scratch, ["write-tree"]).decode().strip() != tree:
                raise RuntimeError("index differs")
            _review(scratch, tree, reports)
            _git(scratch, ["commit", "-m", f"controlled merge {task_id}"])
            commit = _rev(scratch, "HEAD")
            if (
                _git(scratch, ["rev-parse", "HEAD^{tree}"]).decode().strip() != tree
                or _rev(scratch, "HEAD^") != base
            ):
                raise RuntimeError("commit differs")
        finally:
            _git(repo, ["worktree", "remove", "--force", str(scratch)])

    if _precheck(repo, base) != baseline:
        raise RuntimeError("branch changed during review")
    _git(repo, ["merge", "--ff-only", commit])
    if _rev(repo, "HEAD") != commit or _branch(repo) != "dev":
        raise RuntimeError("merge verification failed")
    # Later remote tracking ref updates do not invalidate a successful local merge.
    return commit


def _normalize_paths(paths: list[str]) -> frozenset[str]:
    out: set[str] = set()
    for path in paths:
        if not isinstance(path, str) or not _allowed(path):
            raise RuntimeError("illegal path")
        if path in out:
            raise RuntimeError("duplicate path")
        out.add(path)
    return frozenset(out)


def _allowed(path: str) -> bool:
    if not path or path.startswith("/") or "\\" in path or "\0" in path:
        return False
    parts = path.split("/")
    if any(p in {"", ".", ".."} or p.startswith(".") for p in parts):
        return False
    return len(parts) > 1 and not any(ord(c) < 32 for c in path)


def _review(repo: Path, tree: str, reports: Path):
    reports.mkdir(mode=0o700, exist_ok=False)
    script = Path(__file__).resolve().with_name("coco_review.py")
    proc = subprocess.run(
        [sys.executable, "-I", str(script)],
        cwd=repo,
        env=dict(_plain_env(), COCO_REVIEW_REPORTS=str(reports)),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=240,
    )
    files = list(reports.glob("*.json"))
    if proc.returncode or len(files) != 1:
        raise RuntimeError("Coco Review failed")
    report = json.loads(files[0].read_text())
    if report.get("status") != "passed" or report.get("tree") != tree:
        raise RuntimeError("Coco Review report mismatch")


def _precheck(repo: Path, base: str) -> tuple[str, str]:
    if _branch(repo) != "dev":
        raise RuntimeError("not on dev")
    if _git(repo, ["status", "--porcelain", "--untracked-files=all"]).strip():
        raise RuntimeError("worktree dirty")
    remote = _rev(repo, "refs/remotes/origin/dev")
    head = _rev(repo, "HEAD")
    # Use a tested local tip (including unpushed merges) or fast-forward
    # from a clean ancestor to the exact tested origin/dev snapshot.
    local_tip = head == base and _is_ancestor(repo, remote, head)
    synced_tip = remote == base and _is_ancestor(repo, head, remote)
    if not (local_tip or synced_tip):
        raise RuntimeError("stale or diverged base")
    if _rev(repo, "refs/heads/dev") != head:
        raise RuntimeError("head mismatch")
    return head, remote


def _verify_tree(repo: Path, base: str, tree: str, wanted: frozenset[str]) -> None:
    raw = _git(repo, ["diff-tree", "-r", "-z", "--no-renames", "--raw", base, tree])
    rows = _parse_raw_z(raw)
    got: set[str] = set()
    for oldmode, newmode, status, path in rows:
        if status not in {"A", "M"}:
            raise RuntimeError("unsupported change")
        if newmode != "100644":
            raise RuntimeError("unsupported file mode")
        if oldmode not in {"000000", "100644"}:
            raise RuntimeError("unsupported file mode")
        if not _allowed(path):
            raise RuntimeError("illegal path")
        got.add(path)
    if got != set(wanted):
        raise RuntimeError("path mismatch")


def _parse_raw_z(data: bytes) -> list[tuple[str, str, str, str]]:
    if not data:
        return []
    items = data.split(b"\0")
    if items[-1] == b"":
        items.pop()
    if len(items) % 2:
        raise RuntimeError("unexpected diff")
    rows: list[tuple[str, str, str, str]] = []
    for i in range(0, len(items), 2):
        try:
            meta = items[i].decode("ascii")
            path = items[i + 1].decode("utf-8")
        except UnicodeDecodeError as exc:
            raise RuntimeError("unexpected diff") from exc
        fields = meta[1:].split(" ") if meta.startswith(":") else []
        if len(fields) != 5:
            raise RuntimeError("unexpected diff")
        oldmode, newmode, _old, _new, status = fields
        rows.append((oldmode, newmode, status, path))
    return rows


def _plain_env() -> dict[str, str]:
    env = os.environ.copy()
    for k in ("GIT_INDEX_FILE", "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"):
        env.pop(k, None)
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


def _index_env(index: str) -> dict[str, str]:
    env = _plain_env()
    env["GIT_INDEX_FILE"] = index
    return env


def _branch(repo: Path) -> str:
    try:
        return _git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]).decode("ascii").strip()
    except RuntimeError:
        return ""


def _rev(repo: Path, name: str) -> str:
    value = _git(repo, ["rev-parse", "--verify", f"{name}^{{commit}}"]).decode("ascii").strip()
    if not _BASE_RE.fullmatch(value):
        raise RuntimeError("invalid revision")
    return value


def _is_ancestor(repo: Path, maybe_anc: str, desc: str) -> bool:
    proc = _run(repo, ["merge-base", "--is-ancestor", maybe_anc, desc])
    if proc.returncode == 0:
        return True
    if proc.returncode == 1:
        return False
    raise RuntimeError("git failed")


def _git(
    repo: Path,
    args: list[str],
    env: dict[str, str] | None = None,
    input: bytes | None = None,
) -> bytes:
    proc = _run(repo, args, env=env, input=input)
    if proc.returncode != 0:
        raise RuntimeError("git failed")
    return proc.stdout


def _run(
    repo: Path,
    args: list[str],
    env: dict[str, str] | None = None,
    input: bytes | None = None,
) -> subprocess.CompletedProcess[bytes]:
    try:
        return subprocess.run(
            ["git", "-C", str(repo), *args],
            input=input,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=_plain_env() if env is None else env,
            check=False,
            shell=False,
        )
    except OSError as exc:
        raise RuntimeError("git failed") from exc
