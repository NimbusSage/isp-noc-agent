#!/usr/bin/env python3
"""self_update.py - move this checkout forward to the upstream commit, or stop and say why.

Every agent run may call this once. It answers one question in one line: is this checkout
behind the branch the team pushes to, and if so, is fast-forwarding it safe right now?

    python3 scripts/self_update.py                  # check (throttled; offline is not an error)
    python3 scripts/self_update.py --apply           # fast-forward to the upstream commit
    python3 scripts/self_update.py --apply --restart-unit noc-agent
    python3 scripts/self_update.py --json            # for a timer or the hub
    python3 scripts/self_update.py --force           # ignore the throttle, check now

Why a fast-forward and nothing else: a live checkout is what the service runs, so the only
update that cannot lose work is one that adds commits on top of HEAD. A merge commit, a
rebase or a reset can each drop someone's uncommitted work, so they are refused here.

Gates. Any one of them stops the run with exit 3, `needs_human` in the JSON, and no change:

  dirty      a tracked file has uncommitted changes (untracked files are fine: .env,
             site-pack/ and the credential store are ignored by git on purpose)
  detached   HEAD is not on a branch
  mid-op     a merge, rebase, cherry-pick, revert or bisect is in progress
  worktree   this is a linked worktree, not the main checkout (someone is working in it)
  diverged   local commits exist that the remote does not have (the histories really split)
  unsigned   --require-signature is set and the incoming commit has no valid signature
  busy       another update holds the lock

Offline, no permission to the remote, or a remote that no longer exists is NOT a block: the
run reports `unreachable` and exit 0, because a tech with no network still has tickets to do.

The result names what to restart: a change under server/ needs `systemctl restart noc-agent`,
a change under mcp-server/ needs a rebuild (`npm run build` in mcp-server/), and a change to a
package.json needs an install. This script never installs or restarts anything by itself.

Settings come from the environment, then `.env`: NOC_SELF_UPDATE (`off` disables it entirely),
NOC_UPDATE_REMOTE (default origin), NOC_UPDATE_BRANCH (default: the upstream of HEAD, else
master), NOC_SELF_UPDATE_INTERVAL_MIN (default 10, the throttle for a plain check).

State (last check time, previous and current commit) is one small JSON file inside the git
directory, so it is never committed and never travels with a clone.

Exit codes: 0 up to date / updated / throttled / offline / disabled, 2 usage, 3 blocked
(the user must decide), 4 a git command failed, 5 the new tree failed its own sanity check.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import envfile  # noqa: E402  (sibling module; path inserted above)

STATE_NAME = "nocagent-self-update.json"
LOCK_NAME = "nocagent-self-update.lock"
INTERVAL_MIN = 10
RESTART_DIRS = ("server/",)
REBUILD_DIRS = ("mcp-server/",)
IN_PROGRESS = ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG")
IN_PROGRESS_DIRS = ("rebase-merge", "rebase-apply")


class Blocked(Exception):
    """Something only a person can settle. The message never contains a secret or a URL."""

    def __init__(self, reason: str, detail: str = "", hint: str = ""):
        super().__init__(detail or reason)
        self.reason, self.detail, self.hint = reason, detail, hint


def git(*args, timeout: int = 120) -> subprocess.CompletedProcess:
    """Run git in this checkout. Output is captured: no prompts, no pager, no terminal colors."""
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_ASKPASS="/bin/true", GIT_PAGER="cat")
    try:
        return subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True,
                              timeout=timeout, env=env, stdin=subprocess.DEVNULL)
    except FileNotFoundError:
        raise Blocked("no-git", "git is not installed on this machine", "install git, then run this again")
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(args, 124, "", "timeout")


def out(*args) -> str:
    return git(*args).stdout.strip()


def setting(name: str, default: str = "") -> str:
    """Environment of record for `name`: the real environment first, then `.env` (envfile)."""
    return (envfile.get(name, default) or "").strip()


def git_dir() -> Path:
    r = git("rev-parse", "--git-dir")
    if r.returncode != 0:
        raise Blocked("not-a-repo", f"{ROOT} is not a git checkout",
                      "clone the repository again, or run this from the checkout that holds it")
    path = Path(r.stdout.strip())
    return path if path.is_absolute() else ROOT / path


# ------------------------------------------------------------------------------- state and lock

def state_path() -> Path:
    return git_dir() / STATE_NAME


def read_state() -> dict:
    try:
        data = json.loads(state_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def write_state(**fields) -> None:
    state = read_state()
    state.update(fields)
    try:
        path = state_path()
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass          # the record is a convenience; losing it must never fail an update


class lock:
    """One update at a time per checkout. flock, so a crashed run never leaves a stale lock."""

    def __init__(self) -> None:
        self.path = git_dir() / LOCK_NAME
        self.handle = None

    def __enter__(self):
        try:
            import fcntl
        except ImportError:            # not POSIX: carry on unlocked rather than refuse
            return self
        self.handle = open(self.path, "a+")
        try:
            fcntl.flock(self.handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self.handle.close()
            self.handle = None
            raise Blocked("busy", "another run is updating this checkout right now",
                          "wait for that run to finish (a few seconds), then run this again")
        return self

    def __exit__(self, *_exc):
        if self.handle is not None:
            try:
                self.handle.close()
            finally:
                self.handle = None
        return False


# --------------------------------------------------------------------------------------- gates

def preconditions() -> dict:
    """Facts about the checkout, or a Blocked reason. Reads only; never writes."""
    gdir = git_dir()
    common = git("rev-parse", "--git-common-dir")
    common_path = Path(common.stdout.strip() or ".")
    if not common_path.is_absolute():
        common_path = ROOT / common_path
    if common_path.resolve() != gdir.resolve():
        raise Blocked("worktree", "this is a linked worktree, not the checkout the agents use",
                      "run the update in the main checkout; a worktree holds someone's open work")
    for marker in IN_PROGRESS:
        if (gdir / marker).exists():
            raise Blocked("mid-op", "a merge, cherry-pick, revert or bisect is in progress here",
                          "finish or undo that operation first (`git status` shows what it is)")
    for marker in IN_PROGRESS_DIRS:
        if (gdir / marker).is_dir():
            raise Blocked("mid-op", "a rebase is in progress here",
                          "finish or undo the rebase first (`git rebase --abort` if it is abandoned)")
    branch = git("symbolic-ref", "--quiet", "--short", "HEAD")
    if branch.returncode != 0 or not branch.stdout.strip():
        raise Blocked("detached", "HEAD is not on a branch",
                      "check out the branch the team updates from (usually master), then run this again")
    dirty = [line for line in git("status", "--porcelain", "--untracked-files=no").stdout.splitlines() if line.strip()]
    if dirty:
        shown = ", ".join(line.split(maxsplit=1)[-1] for line in dirty[:5])
        more = "" if len(dirty) <= 5 else f" (and {len(dirty) - 5} more)"
        raise Blocked("dirty", f"{len(dirty)} tracked file(s) changed and not committed: {shown}{more}",
                      "commit or undo those changes, or ask the user to; the update is refused so no work is lost")
    untracked = [line for line in git("status", "--porcelain", "--untracked-files=normal").stdout.splitlines()
                 if line.startswith("??")]
    return {"branch": branch.stdout.strip(), "head": out("rev-parse", "HEAD"), "untracked": len(untracked)}


def target_of(remote_name: str) -> tuple:
    """(remote, branch) to follow: explicit settings first, then the branch's own upstream."""
    upstream_remote, upstream_branch = "", ""
    up = git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
    if up.returncode == 0 and "/" in up.stdout.strip():
        upstream_remote, _, upstream_branch = up.stdout.strip().partition("/")
    remote = setting("NOC_UPDATE_REMOTE") or upstream_remote or remote_name
    branch = setting("NOC_UPDATE_BRANCH") or upstream_branch or "master"
    return remote, branch


# ------------------------------------------------------------------------------------- actions

class Offline(Exception):
    """The remote could not be read. Not a block: the checkout is still usable as it is."""


def fetch(remote_name: str, branch: str) -> str:
    """Fetch one branch. A plain fetch (no --depth): a shallow one breaks the ancestry test."""
    r = git("fetch", "--quiet", "--prune", remote_name, branch, timeout=90)
    if r.returncode != 0:
        raise Offline()
    target = out("rev-parse", "FETCH_HEAD")
    if not target:
        raise Offline()
    return target


def inspect(remote_name: str, branch: str, require_signature: bool) -> dict:
    """Fetch and compare. Returns the comparison, or raises Blocked / Offline."""
    target = fetch(remote_name, branch)
    head = out("rev-parse", "HEAD")
    if target == head:
        return {"state": "up_to_date", "head": head, "target": target, "behind": 0, "changed": []}
    if git("merge-base", "--is-ancestor", "HEAD", target).returncode != 0:
        ahead = out("rev-list", "--count", f"{target}..HEAD")
        raise Blocked("diverged", f"this checkout has {ahead} commit(s) the remote does not have",
                      "decide whether those commits belong upstream or should be dropped, then update by hand; "
                      "a fast-forward cannot settle a split history")
    if require_signature and git("verify-commit", target).returncode != 0:
        raise Blocked("unsigned", f"the incoming commit {target[:12]} has no valid signature",
                      "check who pushed it before installing it, or run without --require-signature")
    changed = [line for line in out("diff", "--name-only", "HEAD", target).splitlines() if line]
    behind = int(out("rev-list", "--count", f"HEAD..{target}") or 0)
    return {"state": "update_available", "head": head, "target": target, "behind": behind, "changed": changed}


def needs(changed: list) -> dict:
    return {"restart_required": any(p.startswith(RESTART_DIRS) for p in changed),
            "rebuild_required": any(p.startswith(REBUILD_DIRS) for p in changed),
            "deps_changed": any(Path(p).name in ("package.json", "package-lock.json") for p in changed)}


def apply_git(target: str) -> None:
    """The whole mutation: one fast-forward merge, after the gates were re-checked under the lock."""
    preconditions()
    if git("merge-base", "--is-ancestor", "HEAD", target).returncode != 0:
        raise Blocked("moved", "the checkout moved while this run was checking it",
                      "run the check again; nothing was changed")
    r = git("merge", "--ff-only", "--quiet", target, timeout=120)
    if r.returncode != 0:
        last = (r.stdout + r.stderr).strip().splitlines()
        raise GitFailed(last[-1] if last else "git merge --ff-only failed",
                        "nothing was merged; the checkout is unchanged")


class GitFailed(Exception):
    def __init__(self, detail: str, hint: str = ""):
        super().__init__(detail)
        self.detail, self.hint = detail, hint


def sanity() -> list:
    """Cheap post-update proof that the tree the agents will read is loadable. Never fatal to the merge."""
    problems = []
    scripts = ROOT / "scripts"
    if scripts.is_dir():
        r = subprocess.run([sys.executable, "-c",
                            "import compileall,sys;sys.exit(0 if compileall.compile_dir(sys.argv[1],quiet=2) else 1)",
                            str(scripts)], capture_output=True, text=True, timeout=120)
        if r.returncode != 0:
            problems.append("scripts/ do not compile")
    entry = ROOT / "server" / "index.js"
    node = shutil.which("node")
    if entry.is_file() and node:
        r = subprocess.run([node, "--check", str(entry)], capture_output=True, text=True, timeout=120)
        if r.returncode != 0:
            problems.append("server/index.js has a syntax error")
    return problems


# ---------------------------------------------------------------------------------------- main

def summary(result: dict, as_json: bool) -> str:
    if as_json:
        return json.dumps(result, indent=2, sort_keys=True)
    lines = [f"status: {result['status']}"]
    for key in ("branch", "from", "to", "commits", "changed", "restart_required", "rebuild_required",
                "deps_changed", "reason", "detail", "next", "post_check", "previous", "checked"):
        value = result.get(key)
        if value in (None, "", [], False):
            continue
        if isinstance(value, bool):
            value = "yes"
        if isinstance(value, list):
            shown = ", ".join(value[:5]) + ("" if len(value) <= 5 else f" (+{len(value) - 5} more)")
            value = f"{len(value)} file(s): {shown}"
        lines.append(f"{key}: {value}")
    return "\n".join(lines)


def run(args) -> tuple:
    """(result dict, exit code)."""
    mode = setting("NOC_SELF_UPDATE").lower()
    if mode in ("off", "0", "false", "no"):
        return {"status": "disabled"}, 0
    remote_name = setting("NOC_UPDATE_REMOTE") or "origin"
    try:
        interval = max(0, int(setting("NOC_SELF_UPDATE_INTERVAL_MIN") or INTERVAL_MIN))
    except ValueError:
        interval = INTERVAL_MIN
    state = read_state()
    if not args.apply and not args.force and interval:
        last = state.get("last_check", 0)
        if isinstance(last, (int, float)) and time.time() - last < interval * 60:
            return {"status": "throttled", "checked": f"{(time.time() - last) / 60:.0f} min ago",
                    "branch": state.get("branch", "")}, 0
    try:
        facts = preconditions()
        remote_name, branch = target_of(remote_name)
        with lock() if args.apply else no_lock():
            found = inspect(remote_name, branch, args.require_signature)
            write_state(last_check=int(time.time()), branch=branch, head=found["head"])
            if found["state"] == "up_to_date":
                return {"status": "up_to_date", "branch": branch, "from": found["head"][:12]}, 0
            todo = needs(found["changed"])
            result = {"status": "update_available", "branch": branch, "from": found["head"][:12],
                      "to": found["target"][:12], "commits": found["behind"],
                      "changed": found["changed"], **todo}
            if not args.apply:
                result["next"] = "run this again with --apply to fast-forward"
                return result, 0
            apply_git(found["target"])
            write_state(previous=found["head"], current=found["target"], applied_at=int(time.time()))
            result.update(status="updated", post_check=sanity())
            if args.restart_unit:
                r = subprocess.run(["systemctl", "restart", args.restart_unit], capture_output=True, text=True)
                result["restarted"] = args.restart_unit if r.returncode == 0 else "failed"
            if result["post_check"]:
                result["next"] = ("the checkout is at the new commit but the tree looks broken: "
                                  f"the previous commit was {found['head'][:12]}; ask the operator before using it")
                return result, 5
            return result, 0
    except Blocked as exc:
        result = {"status": "blocked", "reason": exc.reason, "detail": exc.detail, "needs_human": True}
        if exc.hint:
            result["next"] = exc.hint
        return result, 3
    except Offline:
        return {"status": "unreachable", "detail": "the remote could not be read (offline, no permission, or gone)"}, 0
    except GitFailed as exc:
        result = {"status": "failed", "detail": exc.detail}
        if exc.hint:
            result["next"] = exc.hint
        return result, 4


class no_lock:
    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="self_update.py",
                                description="Fast-forward this checkout to the upstream commit, or say why it cannot.")
    p.add_argument("--apply", action="store_true", help="fast-forward to the upstream commit (default: only report)")
    p.add_argument("--json", action="store_true", help="machine-readable result")
    p.add_argument("--force", action="store_true", help="ignore the check throttle and contact the remote now")
    p.add_argument("--require-signature", action="store_true",
                   help="refuse an incoming commit that git cannot verify (unsigned or unknown key)")
    p.add_argument("--restart-unit", metavar="UNIT", help="systemd unit to restart after a successful update")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    result, code = run(args)
    print(summary(result, args.json))
    return code


if __name__ == "__main__":
    sys.exit(main())
