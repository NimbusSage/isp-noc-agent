#!/usr/bin/env python3
"""Who is working, and what they may do: the team roster and the current operator (stdlib only).

    python3 scripts/team.py whoami               # the current operator and role; exit 3 when not resolved
    python3 scripts/team.py can comment          # exit 0 when the current operator may, 1 when not
    python3 scripts/team.py list                 # the roster
    python3 scripts/team.py me <handle>          # remember your handle on this machine
    python3 scripts/team.py add <handle> --name "Full Name" [--role viewer|tech|lead] [--email a@b.c]
    python3 scripts/team.py set-role <handle> <viewer|tech|lead>
    python3 scripts/team.py set-pane <handle> <read|write|admin|default>   # hub agent-pane access
    python3 scripts/team.py set-email <handle> <email>   # "" removes the link
    python3 scripts/team.py disable <handle>     # and: enable <handle>
    python3 scripts/team.py check                # validate the roster
    python3 scripts/team.py members [--json]     # the roster, including linked emails
    python3 scripts/team.py resolve --email a@b.c  # which handle that address is (the hub's sign-in)
    python3 scripts/team.py token issue <handle> [--label laptop] [--ttl-days 30] [--json]
    python3 scripts/team.py token list [--json]
    python3 scripts/team.py token revoke <id>
    python3 scripts/team.py token verify         # token on stdin, prints {handle, role, name}

The roster is site-pack/team.json (non-secret; it travels with the site pack, see scripts/pack.py):

    {"version": 1,
     "members": {"<handle>": {"name": "...", "role": "viewer|tech|lead", "active": true,
                           "email": "name@example.com",
                           "pane": {"scope": "read|write|admin"}}},
     "pools": {"<deviceType>": {"scope": "shared|personal"}},
     "approved_models": ["<provider>/<model>"]}

`email` is the work address the hub's Google sign-in matches on: a lead sets it, the person never
links their own account. It grants nothing by itself; the role stays the only permission.

`pane` is that person's agent-pane access on the central hub, set per member and absent by default:
`read` holds the organization's read credentials, `write` also holds the device-write flags, and
`admin` also gets a writable checkout for repo/site-pack work. Defaults follow the role (viewer and
tech read, lead admin); a stored scope may lower a lead's pane, a tech may be granted `write`, and
`admin` is refused to anyone who is not a lead. This is the pane's own delegated authority; the
person's role still governs the commands they run themselves.

Roles: viewer reads and analyses. tech also posts Sonar comments, tracker rows and calendar entries
as themselves. lead also changes devices and settings. Batch runs (the webhook server) are
`batch` and are governed by the gates in AGENTS.md, not by this file.

The operator is NOC_OPERATOR (environment, then .env), else the "operator" key of ~/.config/nocagent/user.json. With no
roster file (a single-person install) nothing is restricted. With a roster, an unknown or missing
operator can only read. On a person's own machine this is a guard against mistakes and against an
agent doing more than the person asked, not a security boundary: whoever controls the machine
controls the files. The credential broker on the central box enforces roles server-side.

Broker tokens (the hub's `mcp-server/http.js`) live in `<state dir>/tokens.json`, mode 0600, as
SHA-256 hashes: a stolen file yields no usable token. A token carries only the handle, so a role
change (set-role, disable) takes effect on that person's next call. The plaintext is printed once,
by `token issue`, and never stored. `token verify` reads the token from stdin so it never appears
in `ps` or in a log.

Changing the roster refuses to run when NOC_UNATTENDED=1 (batch agents). Exit codes: 0 ok, 1 not
allowed or a check failed, 2 usage or invalid value, 3 operator or member not found, 4 refused (unattended).
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))
import envfile  # noqa: E402
import noc_config  # noqa: E402
import statefile  # noqa: E402

ROLES = ("viewer", "tech", "lead")
SCOPES = ("shared", "personal")
PANE_SCOPES = ("read", "write", "admin")
# What a pane gets when the member has no `pane.scope` of their own. A lead's pane is the hub's own
# operator context; a tech's pane reads and analyses, and a lead grants more per person when needed.
PANE_DEFAULT = {"viewer": "read", "tech": "read", "lead": "admin"}
CAPABILITIES: Dict[str, Tuple[str, ...]] = {
    "read": ("viewer", "tech", "lead"),
    "comment": ("tech", "lead"),
    "device_write": ("lead",),
    "admin": ("lead",),
}
HANDLE_RE = re.compile(r"^[a-z][a-z0-9._-]{1,30}$")
EMAIL_RE = re.compile(r"^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$")
RESERVED = ("batch",)


def norm(handle: str) -> str:
    """Handles are case-insensitive and stored in lowercase, so EthanL and ethanl are the same person."""
    return (handle or "").strip().lower()


def norm_email(value: str) -> str:
    """The hub compares sign-in addresses exactly, so they are stored lowercase and trimmed."""
    return (value or "").strip().lower()


def email_problem(email: str) -> Optional[str]:
    """None when the address can be stored, else what is wrong with it."""
    if not email:
        return "email is empty"
    if len(email) > 254:
        return "email is longer than 254 characters"
    if not EMAIL_RE.match(email):
        return "email must look like name@example.com"
    return None


class TeamError(Exception):
    """Invalid input; maps to exit code 2."""


# --- files --------------------------------------------------------------------

def roster_path() -> Path:
    override = os.environ.get("NOC_TEAM_FILE", "").strip()
    if override:
        return Path(override)
    pack = os.environ.get("NOC_SITE_PACK_DIR", "").strip()
    return (Path(pack) if pack else noc_config.profile_path().parent) / "team.json"


def user_config_path() -> Path:
    override = os.environ.get("NOC_USER_CONFIG", "").strip()
    return Path(override) if override else Path.home() / ".config" / "nocagent" / "user.json"


TOKEN_ID_RE = re.compile(r"^[0-9a-f]{12}$")
TOKEN_RE = re.compile(r"^noc_([0-9a-f]{12})_([A-Za-z0-9_-]{20,128})$")
TOKEN_TTL_DAYS = 30


def tokens_file() -> Path:
    """<state dir>/tokens.json; the broker reads the same path, so the two never diverge."""
    return noc_config.state_dir() / "tokens.json"


def load_roster(path: Optional[Path] = None) -> Tuple[Optional[dict], Optional[str]]:
    """(roster, None); (None, None) when there is no roster file; (None, problem) when it is unreadable."""
    path = path or roster_path()
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None, None
    except OSError as e:
        return None, "%s: %s" % (path, e.strerror or e)
    try:
        data = json.loads(text)
    except ValueError as e:
        return None, "%s is not valid JSON: %s" % (path, e)
    if not isinstance(data, dict) or not isinstance(data.get("members", {}), dict):
        return None, "%s must be an object with a \"members\" object" % path
    return data, None


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        shutil.copy2(str(path), str(path) + ".bak")
    statefile.atomic_write_text(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n", mode=0o600)


# --- identity -----------------------------------------------------------------

@dataclass
class Operator:
    handle: str = ""
    role: str = ""           # viewer|tech|lead, or batch / unmanaged / unknown / disabled
    name: str = ""
    source: str = ""         # where the handle came from
    problem: str = ""

    @property
    def known(self) -> bool:
        return self.role in ROLES or self.role in ("batch", "unmanaged")


def configured_handle() -> Tuple[str, str]:
    """(handle, source): NOC_OPERATOR, else ~/.config/nocagent/user.json, else ("", "")."""
    env = norm(envfile.get("NOC_OPERATOR"))
    if env:
        return env, "NOC_OPERATOR"
    path = user_config_path()
    try:
        value = json.loads(path.read_text(encoding="utf-8")).get("operator", "")
    except (OSError, ValueError, AttributeError):
        value = ""
    if isinstance(value, str) and value.strip():
        return norm(value), str(path)
    return "", ""


def current(roster_file: Optional[Path] = None) -> Operator:
    handle, source = configured_handle()
    if handle == "batch" or handle.startswith("batch:"):
        return Operator(handle=handle, role="batch", name="batch run", source=source)
    roster, problem = load_roster(roster_file)
    if problem:
        return Operator(handle=handle, role="unknown", source=source, problem=problem)
    if roster is None:
        return Operator(handle=handle, role="unmanaged", source=source)
    if not handle:
        return Operator(role="unknown", problem="no operator set: run  python3 scripts/team.py me <your-handle>")
    member = roster.get("members", {}).get(handle)
    if not isinstance(member, dict):
        return Operator(handle=handle, role="unknown", source=source,
                        problem="%s is not in the roster (%s)" % (handle, roster_path()))
    if member.get("active") is False:
        return Operator(handle=handle, role="disabled", name=str(member.get("name", "")), source=source,
                        problem="%s is disabled" % handle)
    role = member.get("role")
    if role not in ROLES:
        return Operator(handle=handle, role="unknown", source=source, problem="%s has an invalid role" % handle)
    return Operator(handle=handle, role=role, name=str(member.get("name", "")), source=source)


def allowed(capability: str, op: Optional[Operator] = None) -> bool:
    """May the current operator do this? Everything is allowed without a roster and for batch runs."""
    if capability not in CAPABILITIES:
        raise TeamError("unknown capability %r; known: %s" % (capability, ", ".join(CAPABILITIES)))
    op = op or current()
    if op.role in ("batch", "unmanaged"):
        return True
    if op.role in ROLES:
        return op.role in CAPABILITIES[capability]
    return capability == "read" and op.role == "unknown"


def require(capability: str) -> Optional[str]:
    """None when allowed, else the sentence to show the person."""
    op = current()
    if allowed(capability, op):
        return None
    who = "%s (%s)" % (op.handle, op.role) if op.handle else "this session"
    why = op.problem or "the %s role may not %s" % (op.role, capability.replace("_", " "))
    return "%s is not allowed to %s: %s. Ask a lead." % (who, capability.replace("_", " "), why)


def model_status(model: str, roster: Optional[dict] = None) -> str:
    """approved | unlisted | no-list for a model id, against the roster's approved_models."""
    if roster is None:
        roster = load_roster()[0]
    listed = [m for m in (roster or {}).get("approved_models", []) if isinstance(m, str)]
    if not listed:
        return "no-list"
    return "approved" if model.strip().lower() in {m.strip().lower() for m in listed} else "unlisted"


# --- validation ---------------------------------------------------------------

def problems(roster: dict) -> Tuple[List[str], List[str]]:
    """(failures, warnings) for a roster."""
    bad: List[str] = []
    warn: List[str] = []
    members = roster.get("members", {})
    for handle, m in members.items():
        if not HANDLE_RE.match(handle) or handle in RESERVED:
            bad.append("handle %r: lowercase letters, digits, . _ - (2-31 characters, starts with a letter), not reserved" % handle)
        if not isinstance(m, dict):
            bad.append("%s: entry must be an object" % handle)
            continue
        if m.get("role") not in ROLES:
            bad.append("%s: role must be one of %s" % (handle, ", ".join(ROLES)))
        if not isinstance(m.get("name"), str) or not m["name"].strip():
            bad.append("%s: name is required" % handle)
        if "active" in m and not isinstance(m["active"], bool):
            bad.append("%s: active must be true or false" % handle)
        pane = m.get("pane")
        if pane is not None:
            if not isinstance(pane, dict):
                bad.append("%s: pane must be an object" % handle)
            else:
                scope = pane.get("scope")
                if scope not in PANE_SCOPES:
                    bad.append("%s: pane.scope must be one of %s" % (handle, ", ".join(PANE_SCOPES)))
                elif scope == "admin" and m.get("role") != "lead":
                    bad.append("%s: only a lead may have pane.scope admin" % handle)
                elif scope == "write" and m.get("role") not in ("tech", "lead"):
                    bad.append("%s: pane.scope write needs the tech or lead role" % handle)
        if "email" in m and m["email"] not in (None, ""):
            email = norm_email(str(m["email"]))
            problem = email_problem(email)
            if problem:
                bad.append("%s: %s" % (handle, problem))
            if email != m["email"]:
                warn.append("%s: email is not lowercase; the hub matches it exactly" % handle)
    seen: Dict[str, List[str]] = {}
    for handle, m in members.items():
        if isinstance(m, dict) and m.get("email"):
            seen.setdefault(norm_email(str(m["email"])), []).append(handle)
    for email, handles in seen.items():
        if len(handles) > 1:
            bad.append("email %s is linked to more than one member: %s" % (email, ", ".join(sorted(handles))))
    if not any(isinstance(m, dict) and m.get("role") == "lead" and m.get("active", True) is not False
               for m in members.values()):
        warn.append("no active lead: nobody can change the roster or use device writes")
    pools = roster.get("pools", {})
    if not isinstance(pools, dict):
        bad.append("pools must be an object")
    else:
        for dtype, p in pools.items():
            if not isinstance(p, dict) or p.get("scope") not in SCOPES:
                bad.append("pools.%s.scope must be one of %s" % (dtype, ", ".join(SCOPES)))
    models = roster.get("approved_models", [])
    if not isinstance(models, list) or not all(isinstance(x, str) and x.strip() for x in models):
        bad.append("approved_models must be a list of model ids")
    return bad, warn


# --- commands -----------------------------------------------------------------

def _refuse_if_unattended(action: str) -> Optional[int]:
    if os.environ.get("NOC_UNATTENDED", "").strip() == "1":
        print("refused: %s changes who may do what, so it only runs when the operator asks "
              "(NOC_UNATTENDED=1 here). Return needs_human and tell the operator." % action, file=sys.stderr)
        return 4
    return None


def _load_for_edit() -> dict:
    roster, problem = load_roster()
    if problem:
        raise TeamError(problem)
    return roster if roster is not None else {"version": 1, "members": {}, "pools": {}, "approved_models": []}


def _active_leads(roster: dict) -> List[str]:
    return [h for h, m in roster.get("members", {}).items()
            if isinstance(m, dict) and m.get("role") == "lead" and m.get("active", True) is not False]


def _need_admin(roster: dict) -> Optional[int]:
    """Only a lead changes the roster; the very first lead can be added by anyone."""
    if not _active_leads(roster):
        return None
    msg = require("admin")
    if msg:
        print("refused: " + msg, file=sys.stderr)
        return 1
    return None


def cmd_whoami(args: argparse.Namespace) -> int:
    op = current()
    if getattr(args, "json", False):
        print(json.dumps({"handle": op.handle, "role": op.role, "name": op.name,
                          "source": op.source, "problem": op.problem}))
        return 0 if op.known else 3
    print("handle: %s\nrole:   %s\nname:   %s\nfrom:   %s" % (op.handle or "-", op.role, op.name or "-", op.source or "-"))
    if op.problem:
        print("problem: " + op.problem, file=sys.stderr)
    return 0 if op.known else 3


def cmd_can(args: argparse.Namespace) -> int:
    try:
        ok = allowed(args.capability)
    except TeamError as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    if not ok:
        print(require(args.capability), file=sys.stderr)
    return 0 if ok else 1


def cmd_list(_args: argparse.Namespace) -> int:
    roster, problem = load_roster()
    if problem:
        print("error: " + problem, file=sys.stderr)
        return 2
    if roster is None:
        print("no roster (%s): single-person install, nothing is restricted" % roster_path())
        return 0
    me = configured_handle()[0]
    members = roster.get("members", {})
    for handle in sorted(members):
        m = members[handle] if isinstance(members[handle], dict) else {}
        scope, _explicit = pane_scope(m)
        flags = ("" if m.get("active", True) is not False else " disabled") + (" (you)" if handle == me else "")
        print("%-16s %-7s %-5s %s%s" % (handle, m.get("role", "?"), scope, m.get("name", ""), flags))
    return 0


def cmd_me(args: argparse.Namespace) -> int:
    args.handle = norm(args.handle)
    refused = _refuse_if_unattended("team.py me")
    if refused:
        return refused
    roster, problem = load_roster()
    if problem:
        print("error: " + problem, file=sys.stderr)
        return 2
    if roster is not None and not isinstance(roster.get("members", {}).get(args.handle), dict):
        print("error: %s is not in the roster; ask a lead to add you" % args.handle, file=sys.stderr)
        return 3
    path = user_config_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    except (OSError, ValueError):
        data = {}
    data = data if isinstance(data, dict) else {}
    data["operator"] = args.handle
    path.parent.mkdir(parents=True, exist_ok=True)
    statefile.atomic_write_text(path, json.dumps(data, indent=2) + "\n", mode=0o600)
    print("saved: %s is your handle on this machine (%s). NOC_OPERATOR overrides it." % (args.handle, path))
    return 0


def cmd_add(args: argparse.Namespace) -> int:
    args.handle = norm(args.handle)
    refused = _refuse_if_unattended("team.py add")
    if refused:
        return refused
    try:
        roster = _load_for_edit()
        if not HANDLE_RE.match(args.handle) or args.handle in RESERVED:
            raise TeamError("handle: lowercase letters, digits, . _ - (2-31 characters, starts with a letter), not 'batch'")
        if not args.name.strip():
            raise TeamError("--name is required")
        if args.handle in roster["members"]:
            raise TeamError("%s is already in the roster" % args.handle)
        if not _active_leads(roster) and args.role != "lead":
            raise TeamError("the first member must be a lead (--role lead); nobody could change the roster otherwise")
        denied = _need_admin(roster)
        if denied:
            return denied
        entry: Dict[str, Any] = {"name": args.name.strip(), "role": args.role, "active": True}
        for key in ("chat", "calendar"):
            if getattr(args, key):
                entry[key] = getattr(args, key)
        if getattr(args, "email", ""):
            email = norm_email(args.email)
            problem = email_problem(email)
            if problem:
                raise TeamError(problem)
            _refuse_duplicate_email(roster, email, args.handle)
            entry["email"] = email
        roster["members"][args.handle] = entry
        _write_json(roster_path(), roster)
    except TeamError as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    print("added %s as %s in %s" % (args.handle, args.role, roster_path()))
    return 0


def _change(args: argparse.Namespace, action: str, mutate) -> int:
    args.handle = norm(args.handle)
    refused = _refuse_if_unattended("team.py " + action)
    if refused:
        return refused
    try:
        roster = _load_for_edit()
        member = roster["members"].get(args.handle)
        if not isinstance(member, dict):
            print("error: %s is not in the roster" % args.handle, file=sys.stderr)
            return 3
        denied = _need_admin(roster)
        if denied:
            return denied
        before = _active_leads(roster)
        mutate(member)
        after = _active_leads(roster)
        if before and not after:
            raise TeamError("that would leave no active lead; promote someone else first")
        _write_json(roster_path(), roster)
    except TeamError as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    print("%s: %s" % (action, args.handle))
    return 0


def _refuse_duplicate_email(roster: dict, email: str, handle: str) -> None:
    """One address signs in as one person, so a link already held by someone else is an error."""
    for other, member in roster.get("members", {}).items():
        if other == handle or not isinstance(member, dict):
            continue
        if norm_email(str(member.get("email") or "")) == email:
            raise TeamError("%s already signs in as %s" % (email, other))


def pane_scope(member: dict) -> Tuple[str, bool]:
    """(stored-or-default scope, whether it was stored): what that member's pane may hold."""
    pane = member.get("pane") if isinstance(member, dict) else None
    stored = pane.get("scope") if isinstance(pane, dict) else None
    if stored in PANE_SCOPES:
        return stored, True
    return PANE_DEFAULT.get(str((member or {}).get("role", "")), "read"), False


def _clamp_pane(member: dict) -> None:
    """A role change can lower what a pane may hold; drop a scope the new role cannot carry."""
    scope, explicit = pane_scope(member)
    if not explicit:
        return
    role = member.get("role")
    allowed = (scope == "read" or (scope == "write" and role in ("tech", "lead"))
               or (scope == "admin" and role == "lead"))
    if not allowed:
        member.pop("pane", None)


def cmd_set_role(args: argparse.Namespace) -> int:
    def mutate(member: dict) -> None:
        member["role"] = args.role
        _clamp_pane(member)
    return _change(args, "set-role " + args.role, mutate)


def cmd_set_pane(args: argparse.Namespace) -> int:
    """Read/write/admin, or `default` to follow the role again (a lead does this)."""
    wanted = args.scope

    def mutate(member: dict) -> None:
        if wanted == "default":
            member.pop("pane", None)
            return
        role = member.get("role")
        if wanted == "admin" and role != "lead":
            raise TeamError("only a lead may have pane scope admin")
        if wanted == "write" and role not in ("tech", "lead"):
            raise TeamError("pane scope write needs the tech or lead role")
        member["pane"] = {"scope": wanted}

    return _change(args, "set-pane " + wanted, mutate)


def cmd_set_email(args: argparse.Namespace) -> int:
    email = norm_email(args.email)
    if email:
        problem = email_problem(email)
        if problem:
            print("error: " + problem, file=sys.stderr)
            return 2
        try:
            roster = _load_for_edit()
            _refuse_duplicate_email(roster, email, norm(args.handle))
        except TeamError as e:
            print("error: %s" % e, file=sys.stderr)
            return 2

    def mutate(member: dict) -> None:
        if email:
            member["email"] = email
        else:
            member.pop("email", None)

    return _change(args, "set-email %s" % (email or "(none)"), mutate)


def cmd_members(args: argparse.Namespace) -> int:
    """The roster as data: read-only, and emails are included because a lead links them here."""
    roster, problem = load_roster()
    if problem:
        print("error: " + problem, file=sys.stderr)
        return 2
    members = (roster or {}).get("members", {})
    rows = []
    for handle in sorted(members):
        m = members[handle] if isinstance(members[handle], dict) else {}
        scope, explicit = pane_scope(m)
        rows.append({
            "handle": handle,
            "name": str(m.get("name", "")),
            "role": str(m.get("role", "")),
            "active": m.get("active", True) is not False,
            "email": norm_email(str(m.get("email") or "")),
            "pane_scope": scope,
            "pane_explicit": explicit,
        })
    if getattr(args, "json", False):
        print(json.dumps({"members": rows, "roster": roster is not None}))
        return 0
    if not rows:
        print("no members (%s)" % roster_path())
        return 0
    for row in rows:
        flags = "" if row["active"] else " disabled"
        mail = " " + row["email"] if row["email"] else " (no email)"
        print("%-16s %-7s %-5s %s%s%s" % (row["handle"], row["role"], row["pane_scope"],
                                          row["name"], mail, flags))
    return 0


def cmd_resolve(args: argparse.Namespace) -> int:
    """Address -> {handle, role, name} for the hub's sign-in; 0 found, 3 not on the roster."""
    email = norm_email(args.email)
    problem = email_problem(email)
    if problem:
        print("error: " + problem, file=sys.stderr)
        return 2
    roster, load_problem = load_roster()
    if load_problem:
        print("error: " + load_problem, file=sys.stderr)
        return 2
    members = (roster or {}).get("members", {})
    for handle, member in members.items():
        if not isinstance(member, dict):
            continue
        if norm_email(str(member.get("email") or "")) != email:
            continue
        role = str(member.get("role", ""))
        if member.get("active") is False:
            role = "disabled"
        elif role not in ROLES:
            role = "unknown"
        print(json.dumps({"handle": handle, "role": role, "name": str(member.get("name", "")),
                          "email": email}))
        return 0
    print("error: %s is not linked to any member; ask a lead to run team.py set-email" % email,
          file=sys.stderr)
    return 3


def cmd_disable(args: argparse.Namespace) -> int:
    return _change(args, "disable", lambda m: m.__setitem__("active", False))


def cmd_enable(args: argparse.Namespace) -> int:
    return _change(args, "enable", lambda m: m.__setitem__("active", True))


def cmd_check(_args: argparse.Namespace) -> int:
    roster, problem = load_roster()
    if problem:
        print("FAIL " + problem)
        return 1
    if roster is None:
        print("no roster (%s): single-person install, nothing to check" % roster_path())
        return 0
    bad, warn = problems(roster)
    for b in bad:
        print("FAIL " + b)
    for w in warn:
        print("WARN " + w)
    if not bad and not warn:
        n = len(roster.get("members", {}))
        print("ok: %d member(s), %d pool rule(s), %d approved model(s)" % (
            n, len(roster.get("pools", {}) or {}), len(roster.get("approved_models", []) or [])))
    return 1 if bad else 0


# --- broker tokens -------------------------------------------------------------

def _load_tokens() -> dict:
    path = tokens_file()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"version": 1, "tokens": []}
    except (OSError, ValueError) as e:
        raise TeamError("%s is not a readable token file: %s" % (path, e))
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("tokens"), list):
        raise TeamError('%s must be {"version": 1, "tokens": [...]}' % path)
    return data


def _save_tokens(data: dict) -> None:
    path = tokens_file()
    with statefile.locked(path):
        statefile.atomic_write_text(path, json.dumps(data, indent=2) + "\n", mode=0o600)


def _iso_now() -> datetime:
    return datetime.now(timezone.utc)


def _parse_iso(value: Any) -> Optional[datetime]:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _token_state(record: dict, now: datetime) -> str:
    if record.get("revoked_at"):
        return "revoked"
    expires = _parse_iso(record.get("expires_at"))
    if expires is None:
        return "invalid"
    return "expired" if expires <= now else "active"


def _handle_role(handle: str) -> Tuple[str, str]:
    """(role, name) for a handle from the roster; 'unmanaged' with no roster, 'unknown' when absent."""
    roster, problem = load_roster()
    if problem:
        raise TeamError(problem)
    if roster is None:
        return "unmanaged", ""
    member = roster.get("members", {}).get(handle)
    if not isinstance(member, dict):
        return "unknown", ""
    if member.get("active") is False:
        return "disabled", str(member.get("name", ""))
    role = member.get("role")
    return (role if role in ROLES else "unknown"), str(member.get("name", ""))


def _cmd_token_verify() -> int:
    """Token on stdin (never argv): prints {handle, role, name}; 0 ok, 1 not a valid token, 2 unusable file."""
    token = sys.stdin.read().strip()
    if not token:
        print("error: no token on stdin", file=sys.stderr)
        return 2
    if not TOKEN_RE.match(token):
        print("error: not a broker token", file=sys.stderr)
        return 1
    try:
        data = _load_tokens()
    except TeamError as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    now = _iso_now()
    token_id = TOKEN_RE.match(token).group(1)  # type: ignore[union-attr]
    record = next((t for t in data["tokens"] if isinstance(t, dict) and t.get("id") == token_id), None)
    if record is None:
        print("error: unknown token", file=sys.stderr)
        return 1
    state = _token_state(record, now)
    if state != "active":
        print("error: %s token" % state, file=sys.stderr)
        return 1
    digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
    if not hmac.compare_digest(digest, str(record.get("sha256", ""))):
        print("error: unknown token", file=sys.stderr)
        return 1
    handle = norm(record.get("handle", ""))
    try:
        role, name = _handle_role(handle)
    except TeamError as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    print(json.dumps({"handle": handle, "role": role, "name": name}))
    return 0


def cmd_token(args: argparse.Namespace) -> int:
    if args.token_action == "verify":
        return _cmd_token_verify()

    refused = _refuse_if_unattended("team.py token")
    if refused:
        return refused
    try:
        data = _load_tokens()
        roster, problem = load_roster()
        if problem:
            raise TeamError(problem)
        denied = _need_admin(roster if roster is not None else {"members": {}})
        if denied:
            return denied
        now = _iso_now()

        if args.token_action == "issue":
            handle = norm(args.handle)
            if roster is not None:
                member = roster.get("members", {}).get(handle)
                if not isinstance(member, dict):
                    print("error: %s is not in the roster; add them first" % handle, file=sys.stderr)
                    return 3
                if member.get("active") is False:
                    print("error: %s is disabled" % handle, file=sys.stderr)
                    return 3
            ttl = args.ttl_days if args.ttl_days is not None else int(os.environ.get("NOC_BROKER_TOKEN_TTL_DAYS") or TOKEN_TTL_DAYS)
            if not 1 <= ttl <= 365:
                raise TeamError("--ttl-days must be between 1 and 365")
            token_id = secrets.token_hex(6)
            token = "noc_%s_%s" % (token_id, secrets.token_urlsafe(32))
            expires = now + timedelta(days=ttl)
            data["tokens"].append({
                "id": token_id,
                "handle": handle,
                "sha256": hashlib.sha256(token.encode("utf-8")).hexdigest(),
                "created_at": now.replace(microsecond=0).isoformat(),
                "expires_at": expires.replace(microsecond=0).isoformat(),
                "label": (args.label or "").strip(),
                "revoked_at": None,
            })
            _save_tokens(data)
            if getattr(args, "json", False):
                # The hub hands this straight to a lead's browser and logs only the id, never the token.
                print(json.dumps({"id": token_id, "handle": handle, "token": token, "label": (args.label or "").strip(),
                                  "expires_at": expires.replace(microsecond=0).isoformat()}))
                return 0
            print("issued a broker token for %s (expires %s, id %s)" % (handle, expires.date().isoformat(), token_id))
            print("")
            print("  %s" % token)
            print("")
            print("This is the only time it is printed; %s stores only its SHA-256." % tokens_file())
            print("On that person's machine, put it in the environment, never in a tracked file:")
            print("  NOC_BROKER_TOKEN=<the token above>")
            return 0

        if args.token_action == "list":
            records = [t for t in data["tokens"] if isinstance(t, dict)]
            if getattr(args, "json", False):
                print(json.dumps({"tokens": [{
                    "id": str(r.get("id", "")), "handle": str(r.get("handle", "")),
                    "state": _token_state(r, now), "expires_at": str(r.get("expires_at", "")),
                    "created_at": str(r.get("created_at", "")), "label": str(r.get("label") or ""),
                    "revoked_at": r.get("revoked_at"),
                } for r in sorted(records, key=lambda r: str(r.get("created_at", "")))]}))
                return 0
            if not records:
                print("no broker tokens (%s)" % tokens_file())
                print("issue one with: python3 scripts/team.py token issue <handle>")
                return 0
            for record in sorted(records, key=lambda r: str(r.get("created_at", ""))):
                expires = _parse_iso(record.get("expires_at"))
                print("%-12s %-16s %-8s expires %-10s %s%s" % (
                    record.get("id", "?"), record.get("handle", "?"), _token_state(record, now),
                    expires.date().isoformat() if expires else "-",
                    record.get("label") or "", "" if not record.get("revoked_at") else "  (revoked %s)" % str(record.get("revoked_at"))[:10]))
            return 0

        if args.token_action == "revoke":
            if not TOKEN_ID_RE.match(args.id):
                raise TeamError("a token id is 12 lowercase hex characters (see: python3 scripts/team.py token list)")
            record = next((t for t in data["tokens"] if isinstance(t, dict) and t.get("id") == args.id), None)
            if record is None:
                print("error: no token with id %s" % args.id, file=sys.stderr)
                return 3
            if record.get("revoked_at"):
                print("already revoked: %s" % args.id)
                return 0
            record["revoked_at"] = now.replace(microsecond=0).isoformat()
            _save_tokens(data)
            print("revoked %s (%s); it stops working on the next call" % (args.id, record.get("handle", "?")))
            return 0

        raise TeamError("unknown token action")
    except TeamError as e:
        print("error: %s" % e, file=sys.stderr)
        return 2


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("whoami", help="the current operator and role")
    p.add_argument("--json", action="store_true", help="print one JSON object")
    p.set_defaults(fn=cmd_whoami)
    p = sub.add_parser("can", help="exit 0 when the current operator may do this")
    p.add_argument("capability", choices=sorted(CAPABILITIES))
    p.set_defaults(fn=cmd_can)
    sub.add_parser("list", help="show the roster").set_defaults(fn=cmd_list)
    p = sub.add_parser("me", help="remember your handle on this machine")
    p.add_argument("handle")
    p.set_defaults(fn=cmd_me)
    p = sub.add_parser("add", help="add a member (a lead does this)")
    p.add_argument("handle")
    p.add_argument("--name", required=True)
    p.add_argument("--role", choices=ROLES, default="viewer")
    p.add_argument("--chat", default="", help="chat handle, for mentions")
    p.add_argument("--calendar", default="", help="calendar name, for dispatch")
    p.add_argument("--email", default="", help="work address the hub's Google sign-in matches")
    p.set_defaults(fn=cmd_add)
    p = sub.add_parser("set-role", help="change a member's role (a lead does this)")
    p.add_argument("handle")
    p.add_argument("role", choices=ROLES)
    p.set_defaults(fn=cmd_set_role)
    p = sub.add_parser("set-pane", help="change a member's hub agent-pane access (a lead does this)")
    p.add_argument("handle")
    p.add_argument("scope", choices=PANE_SCOPES + ("default",),
                   help="read, write, admin, or default to follow the role")
    p.set_defaults(fn=cmd_set_pane)
    p = sub.add_parser("set-email", help="link a work address to a member (a lead does this)")
    p.add_argument("handle")
    p.add_argument("email", help="the address, or \"\" to remove the link")
    p.set_defaults(fn=cmd_set_email)
    p = sub.add_parser("members", help="the roster as data, with linked emails")
    p.add_argument("--json", action="store_true", help="print one JSON object")
    p.set_defaults(fn=cmd_members)
    p = sub.add_parser("resolve", help="which member an address signs in as")
    p.add_argument("--email", required=True)
    p.set_defaults(fn=cmd_resolve)
    for name, fn in (("disable", cmd_disable), ("enable", cmd_enable)):
        p = sub.add_parser(name, help=name + " a member (a lead does this)")
        p.add_argument("handle")
        p.set_defaults(fn=fn)
    sub.add_parser("check", help="validate the roster").set_defaults(fn=cmd_check)
    p = sub.add_parser("token", help="broker tokens: issue, list, revoke, verify")
    tok = p.add_subparsers(dest="token_action", required=True)
    q = tok.add_parser("issue", help="issue a token for a member (printed once)")
    q.add_argument("handle")
    q.add_argument("--label", default="", help="which machine it is for")
    q.add_argument("--ttl-days", type=int, default=None, help="expiry in days (default 30, or NOC_BROKER_TOKEN_TTL_DAYS)")
    q.add_argument("--json", action="store_true", help="print one JSON object (the token is included once)")
    q.set_defaults(fn=cmd_token)
    q = tok.add_parser("list", help="issued tokens (hashes are never shown)")
    q.add_argument("--json", action="store_true", help="print one JSON object")
    q.set_defaults(fn=cmd_token)
    q = tok.add_parser("revoke", help="revoke a token by id")
    q.add_argument("id")
    q.set_defaults(fn=cmd_token)
    tok.add_parser("verify", help="verify a token read from stdin").set_defaults(fn=cmd_token)
    args = ap.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
