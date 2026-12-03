#!/usr/bin/env python3
"""One holder per ticket, across machines: claim a ticket before working it (stdlib only).

    python3 scripts/claims.py claim <ticket_id> [--note "why"] [--ttl-minutes 120]
    python3 scripts/claims.py check <ticket_id>
    python3 scripts/claims.py release <ticket_id> [--force]
    python3 scripts/claims.py list [--json]
    python3 scripts/claims.py sweep

A claim says "I am working ticket <id>" and stops a second agent (or a colleague) from
re-analyzing it or bouncing it at the same time. It never changes the ticket, and it is not
a lock on Sonar: the ticket's own status is still the truth for the outside world.

Where the record lives:

* `NOC_BROKER_URL` set  -> the central hub (`/api/v1/claims`), so every machine sees one list.
  Authentication is the caller's broker token (`NOC_BROKER_TOKEN`), never a password here.
* otherwise             -> `<state dir>/claims.json` on this machine (single-box install).

Batch runs claim as `batch:<job>` (NOC_OPERATOR), everyone else as their handle. Anybody may
read a claim; only the holder may release it (a lead may force-release). An expired claim is
ignored and swept, so a crashed run does not hold a ticket forever.

Exit codes: 0 free / claimed by you, 1 held by someone else (or not yours to release),
2 usage or unreadable state, 3 no operator identity, 4 the hub could not be reached.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent))
import noc_config  # noqa: E402
import statefile  # noqa: E402
import team  # noqa: E402

TICKET_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
DEFAULT_TTL_MINUTES = 120


class ClaimError(Exception):
    """Usage or state problem; maps to exit code 2."""


class HubUnreachable(ClaimError):
    """The hub did not answer; maps to exit code 4 (retry, or use --local)."""


def state_path() -> Path:
    return noc_config.state_dir() / "claims.json"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat()


def _parse_iso(value: Any) -> Optional[datetime]:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _ttl_minutes(explicit: Optional[int]) -> int:
    if explicit is not None:
        value = explicit
    else:
        raw = os.environ.get("CLAIM_TTL_MINUTES", "").strip()
        value = int(raw) if raw.isdigit() else DEFAULT_TTL_MINUTES
    if not 5 <= value <= 1440:
        raise ClaimError("--ttl-minutes must be between 5 and 1440")
    return value


def load_claims() -> Dict[str, Any]:
    path = state_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"version": 1, "claims": {}}
    except (OSError, ValueError) as e:
        raise ClaimError("%s is not a readable claims file: %s" % (path, e))
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("claims"), dict):
        raise ClaimError('%s must be {"version": 1, "claims": {...}}' % path)
    return data


def _save(data: Dict[str, Any]) -> None:
    """Caller already holds statefile.locked()."""
    statefile.atomic_write_text(state_path(), json.dumps(data, indent=2) + "\n", mode=0o600)


def sweep(data: Dict[str, Any], now: Optional[datetime] = None) -> List[str]:
    now = now or _now()
    claims = data.get("claims", {})
    expired = [tid for tid, claim in claims.items()
               if (_parse_iso(claim.get("expires_at")) or now) <= now]
    for tid in expired:
        claims.pop(tid, None)
    return expired


def _record(ticket_id: str, actor: str, note: str, ttl: int, now: datetime) -> Dict[str, Any]:
    kind = "batch" if actor == "batch" or actor.startswith("batch:") else "person"
    return {
        "ticket_id": ticket_id,
        "holder": actor,
        "kind": kind,
        "job": actor.split(":", 1)[1] if kind == "batch" and ":" in actor else "",
        "note": note[:200],
        "claimed_at": _iso(now),
        "expires_at": _iso(now + timedelta(minutes=ttl)),
    }


def _actor(args: argparse.Namespace) -> str:
    explicit = (getattr(args, "as_handle", "") or "").strip().lower()
    if explicit:
        return explicit
    op = team.current()
    if op.handle:
        return op.handle
    raise _NoActor("no operator identity: run  python3 scripts/team.py me <your-handle>")


class _NoActor(Exception):
    pass


# --- remote (the hub) ---------------------------------------------------------

def _remote_config() -> Tuple[str, str]:
    base = os.environ.get("NOC_BROKER_URL", "").strip().rstrip("/")
    token = os.environ.get("NOC_BROKER_TOKEN", "").strip()
    if not token:
        raise _NoActor("NOC_BROKER_URL is set but NOC_BROKER_TOKEN is not; ask a lead for a token")
    return base, token


def _http(method: str, path: str, body: Optional[dict] = None) -> Tuple[int, Dict[str, Any]]:
    base, token = _remote_config()
    url = base + path
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("Authorization", "Bearer " + token)
    if data is not None:
        request.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            raw = response.read().decode("utf-8")
            return response.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            payload = json.loads(raw) if raw.strip() else {}
        except ValueError:
            payload = {"error": "invalid response"}
        return e.code, payload
    except (urllib.error.URLError, OSError) as e:
        raise HubUnreachable("cannot reach the hub at NOC_BROKER_URL: %s" % getattr(e, "reason", e))


def _quote(ticket_id: str) -> str:
    return urllib.parse.quote(ticket_id, safe="")


def _say(args: argparse.Namespace, payload: Dict[str, Any], text: str, stream=None) -> None:
    """One line of JSON for a machine consumer, readable prose for a person."""
    if getattr(args, "json", False):
        print(json.dumps(payload))
    else:
        print(text, file=stream or sys.stdout)


# --- commands ----------------------------------------------------------------

def cmd_claim(args: argparse.Namespace) -> int:
    ticket_id = args.ticket_id.strip()
    if not TICKET_RE.match(ticket_id):
        raise ClaimError("ticket id: letters, digits, . _ : - (no spaces)")
    ttl = _ttl_minutes(args.ttl_minutes)
    note = (args.note or "").strip()
    try:
        actor = _actor(args)
    except _NoActor as e:
        print("error: %s" % e, file=sys.stderr)
        return 3

    if not args.local and os.environ.get("NOC_BROKER_URL", "").strip():
        status, payload = _http("POST", "/api/v1/claims",
                                {"ticket_id": ticket_id, "note": note, "ttl_minutes": ttl})
        if status == 200:
            claim = payload.get("claim", {})
            _say(args, {"ok": True, "claim": claim},
                 "claimed %s until %s" % (ticket_id, claim.get("expires_at", "?")))
            return 0
        if status == 409:
            _say(args, {"ok": False, "holder": payload.get("holder"), "expires_at": payload.get("expires_at")},
                 "held by %s until %s" % (payload.get("holder", "someone else"), payload.get("expires_at", "?")))
            return 1
        raise ClaimError("hub refused the claim: HTTP %s %s" % (status, payload.get("error", "")))

    path = state_path()
    with statefile.locked(path):
        data = load_claims()
        sweep(data)
        now = _now()
        existing = data["claims"].get(ticket_id)
        if isinstance(existing, dict) and existing.get("holder") != actor:
            _say(args, {"ok": False, "holder": existing.get("holder"), "expires_at": existing.get("expires_at")},
                 "held by %s until %s" % (existing.get("holder", "someone else"), existing.get("expires_at", "?")))
            return 1
        record = _record(ticket_id, actor, note, ttl, now)
        if isinstance(existing, dict):
            record["claimed_at"] = existing.get("claimed_at", record["claimed_at"])
        data["claims"][ticket_id] = record
        _save(data)
    _say(args, {"ok": True, "claim": record}, "claimed %s until %s" % (ticket_id, record["expires_at"]))
    return 0


def cmd_check(args: argparse.Namespace) -> int:
    ticket_id = args.ticket_id.strip()
    if not TICKET_RE.match(ticket_id):
        raise ClaimError("ticket id: letters, digits, . _ : - (no spaces)")
    try:
        actor = _actor(args)
    except _NoActor:
        actor = ""

    if not args.local and os.environ.get("NOC_BROKER_URL", "").strip():
        status, payload = _http("GET", "/api/v1/claims/" + _quote(ticket_id))
        if status == 404:
            print("free: nobody has claimed %s" % ticket_id)
            return 0
        if status != 200:
            raise ClaimError("hub refused the check: HTTP %s" % status)
        claim = payload.get("claim", payload)
        if claim.get("holder") == actor:
            _say(args, {"ticket_id": ticket_id, "claim": claim},
                 "yours: %s until %s" % (ticket_id, claim.get("expires_at", "?")))
            return 0
        _say(args, {"ticket_id": ticket_id, "claim": claim},
             "held by %s until %s" % (claim.get("holder", "someone else"), claim.get("expires_at", "?")))
        return 1

    data = load_claims()
    now = _now()
    claim = data["claims"].get(ticket_id)
    expires = _parse_iso((claim or {}).get("expires_at"))
    if not isinstance(claim, dict) or (expires and expires <= now):
        _say(args, {"ticket_id": ticket_id, "claim": None}, "free: nobody has claimed %s" % ticket_id)
        return 0
    if claim.get("holder") == actor:
        _say(args, {"ticket_id": ticket_id, "claim": claim},
             "yours: %s until %s" % (ticket_id, claim.get("expires_at")))
        return 0
    _say(args, {"ticket_id": ticket_id, "claim": claim},
         "held by %s until %s" % (claim.get("holder", "someone else"), claim.get("expires_at")))
    return 1


def cmd_release(args: argparse.Namespace) -> int:
    ticket_id = args.ticket_id.strip()
    try:
        actor = _actor(args)
    except _NoActor as e:
        print("error: %s" % e, file=sys.stderr)
        return 3
    if args.force:
        denial = team.require("admin")
        if denial:
            print("refused: " + denial, file=sys.stderr)
            return 1

    if not args.local and os.environ.get("NOC_BROKER_URL", "").strip():
        status, payload = _http("DELETE", "/api/v1/claims/" + _quote(ticket_id))
        if status == 200:
            _say(args, {"ok": True, "ticket_id": ticket_id}, "released %s" % ticket_id)
            return 0
        if status == 404:
            _say(args, {"ok": True, "ticket_id": ticket_id, "released": False}, "not claimed: %s" % ticket_id)
            return 0
        if status == 409:
            _say(args, {"ok": False, "holder": payload.get("holder")},
                 "held by %s; only the holder (or a lead) may release it" % payload.get("holder", "someone else"))
            return 1
        raise ClaimError("hub refused the release: HTTP %s" % status)

    path = state_path()
    with statefile.locked(path):
        data = load_claims()
        sweep(data)
        claim = data["claims"].get(ticket_id)
        if not isinstance(claim, dict):
            _say(args, {"ok": True, "ticket_id": ticket_id, "released": False}, "not claimed: %s" % ticket_id)
            return 0
        if claim.get("holder") != actor and not args.force:
            _say(args, {"ok": False, "holder": claim.get("holder")},
                 "held by %s; only the holder (or a lead with --force) may release it" % claim.get("holder"))
            return 1
        data["claims"].pop(ticket_id, None)
        _save(data)
    _say(args, {"ok": True, "ticket_id": ticket_id}, "released %s" % ticket_id)
    return 0


def cmd_list(args: argparse.Namespace) -> int:
    if not args.local and os.environ.get("NOC_BROKER_URL", "").strip():
        status, payload = _http("GET", "/api/v1/claims")
        if status != 200:
            raise ClaimError("hub refused the list: HTTP %s" % status)
        claims = payload.get("claims", [])
    else:
        path = state_path()
        with statefile.locked(path):
            data = load_claims()
            if sweep(data):
                _save(data)
            claims = list(data["claims"].values())

    if args.json:
        print(json.dumps({"claims": claims}, indent=2))
        return 0
    if not claims:
        print("no active claims")
        return 0
    for claim in sorted(claims, key=lambda c: str(c.get("ticket_id", ""))):
        print("%-14s %-18s %-22s %s" % (claim.get("ticket_id", "?"), claim.get("holder", "?"),
                                        claim.get("expires_at", "?"), claim.get("note", "") or ""))
    return 0


def cmd_sweep(args: argparse.Namespace) -> int:
    path = state_path()
    with statefile.locked(path):
        data = load_claims()
        expired = sweep(data)
        if expired:
            _save(data)
    print("removed %d expired claim(s)%s" % (len(expired), (": " + ", ".join(expired)) if expired else ""))
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--local", action="store_true", help="use this machine's claims file even when NOC_BROKER_URL is set")
    ap.add_argument("--as", dest="as_handle", default="", help=argparse.SUPPRESS)  # set by the hub after token check
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("claim", help="claim a ticket (renews if it is already yours)")
    p.add_argument("ticket_id")
    p.add_argument("--note", default="", help="what you are doing (shown to the next person)")
    p.add_argument("--ttl-minutes", type=int, default=None)
    p.add_argument("--json", action="store_true", help="print one JSON object")
    p.set_defaults(fn=cmd_claim)

    p = sub.add_parser("check", help="who holds a ticket (exit 1 when it is not you)")
    p.add_argument("ticket_id")
    p.add_argument("--json", action="store_true", help="print one JSON object")
    p.set_defaults(fn=cmd_check)

    p = sub.add_parser("release", help="release a claim you hold")
    p.add_argument("ticket_id")
    p.add_argument("--force", action="store_true", help="a lead releases anybody's claim")
    p.add_argument("--json", action="store_true", help="print one JSON object")
    p.set_defaults(fn=cmd_release)

    p = sub.add_parser("list", help="active claims")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_list)

    sub.add_parser("sweep", help="drop expired claims").set_defaults(fn=cmd_sweep)

    args = ap.parse_args(argv)
    try:
        return args.fn(args)
    except _NoActor as e:
        print("error: %s" % e, file=sys.stderr)
        return 3
    except HubUnreachable as e:
        print("error: %s" % e, file=sys.stderr)
        return 4
    except ClaimError as e:
        print("error: %s" % e, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
