#!/usr/bin/env python3
"""Run MyMate developer-sandbox commands on the registered dev server.

The server address comes from the resource registry (`mymate_dev`). The hub
connects as its own personal dev account (default `nocagent`, override with
MYMATE_DEV_SSH_USER) and runs the allowlisted `mymate-dev` helper there.

    python3 scripts/mymate_dev.py --action status
    python3 scripts/mymate_dev.py --action logs --service app --lines 80
    python3 scripts/mymate_dev.py --action test --filter OutageApiTest
    python3 scripts/mymate_dev.py --action check

Only the MyMate dev sandbox is reachable here; production MyMate is a separate
resource (`mymate`) and is never touched by this helper.
"""
from __future__ import annotations

import argparse
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
import ssh_common  # noqa: E402

ACTIONS = (
    "status", "start", "stop", "restart", "logs", "migrate", "seed", "login",
    "test", "lint", "check", "sync", "url", "reset",
)
SERVICE_RE = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
FILTER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._,:@/+-]{0,127}$")
REMOTE_COMMAND_TIMEOUT = 880


def fail(message: str, code: int = 1) -> int:
    print(f"mymate_dev: {message}", file=sys.stderr)
    return code


def resolve_host() -> str:
    resources = ROOT / "scripts" / "resources.py"
    proc = subprocess.run(
        [sys.executable, str(resources), "get", "mymate_dev", "--field", "host"],
        capture_output=True, text=True, cwd=str(ROOT),
    )
    if proc.returncode == 3:
        raise RuntimeError(
            "resource mymate_dev is not registered; ask the operator to run "
            "`python3 scripts/resources.py set mymate_dev https://<dev-host>`"
        )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().splitlines()
        tail = detail[-1][:300] if detail else f"exit {proc.returncode}"
        raise RuntimeError(f"could not resolve mymate_dev: {tail}")
    host = proc.stdout.strip().splitlines()[-1].strip() if proc.stdout.strip() else ""
    if not host:
        raise RuntimeError("resource mymate_dev resolved to an empty host")
    return host


def remote_command(args: argparse.Namespace) -> str:
    action = args.action
    if action not in ACTIONS:
        raise ValueError(f"unknown action {action!r}")
    if args.service and not SERVICE_RE.match(args.service):
        raise ValueError("service must be lowercase letters, digits or hyphens")
    if args.filter and not FILTER_RE.match(args.filter):
        raise ValueError("filter has characters that are not allowed")
    if args.lines is not None and not 1 <= args.lines <= 1000:
        raise ValueError("lines must be 1..1000")

    argv = ["mymate-dev", action]
    if action == "logs":
        if args.lines is not None:
            argv += ["-n", str(args.lines)]
        if args.service:
            argv.append(args.service)
    elif action == "stop":
        if args.service:
            argv.append(args.service)
    elif action == "test":
        if args.filter:
            argv += ["--filter", args.filter]
    elif action == "reset":
        argv.append("--yes")
    elif args.service:
        raise ValueError(f"service is only used with logs or stop, not {action}")
    elif args.lines is not None:
        raise ValueError(f"lines is only used with logs, not {action}")
    elif args.filter:
        raise ValueError(f"filter is only used with test, not {action}")
    return " ".join(shlex.quote(part) for part in argv)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--action", required=True, choices=ACTIONS)
    parser.add_argument("--service", help="service name for logs/stop")
    parser.add_argument("--lines", type=int, help="log lines for logs (1..1000)")
    parser.add_argument("--filter", help="phpunit --filter value for test")
    args = parser.parse_args(argv)

    try:
        remote = remote_command(args)
        host = resolve_host()
        user = (os.environ.get("MYMATE_DEV_SSH_USER") or "nocagent").strip()
        ssh_common.check_target(user, host)
    except (ValueError, RuntimeError, ssh_common.SshConfigError) as exc:
        return fail(str(exc))

    known_hosts = ssh_common.known_hosts_file()
    ssh_opts = [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=8",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", f"UserKnownHostsFile={known_hosts}",
        "-o", "LogLevel=ERROR",
    ]
    ssh_argv = ["ssh", *ssh_opts, f"{user}@{host}", remote]
    try:
        proc = subprocess.run(ssh_argv, text=True, timeout=REMOTE_COMMAND_TIMEOUT)
    except subprocess.TimeoutExpired:
        return fail("remote command timed out")
    except OSError as exc:
        return fail(f"could not run ssh: {exc}")
    return proc.returncode


if __name__ == "__main__":
    sys.exit(main())
