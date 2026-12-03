#!/usr/bin/env python3
"""Shift handoff in one command: what is claimed, what just happened, what is queued (stdlib only).

    python3 scripts/handoff.py draft [--hours 12] [--json]
    python3 scripts/handoff.py note "Tower 12 backhaul btest fails after 40% -- watched, no ticket yet"
    python3 scripts/handoff.py show [--date YYYY-MM-DD]

`draft` prints a Markdown summary drawn from things the hub already knows: active claims
(`scripts/claims.py`), the decision log for the last N hours (`logs/decisions/`), and the peak
queue (`logs/pending_peak_checks.json`). It posts nothing. Paste it into the team channel or
keep it as the handoff note; `note` appends your own line to `logs/handoff/<date>.md`, and
`show` prints that file.

The point is that the next person does not have to read the ticket queue to learn what the last
person was in the middle of, and does not touch a ticket somebody else is working.

Exit codes: 0 ok, 2 usage or unreadable state, 3 no operator identity (only for `note`).
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))
import claims as claims_mod  # noqa: E402
import decision_log  # noqa: E402
import noc_config  # noqa: E402
import statefile  # noqa: E402
import team  # noqa: E402


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _handoff_dir() -> Path:
    return noc_config.state_dir() / "handoff"


def _notes_path(day: str) -> Path:
    return _handoff_dir() / ("%s.md" % day)


def _active_claims() -> List[Dict[str, Any]]:
    try:
        data = claims_mod.load_claims()
    except claims_mod.ClaimError:
        return []
    claims_mod.sweep(data)
    return list(data.get("claims", {}).values())


def _recent_decisions(hours: int) -> List[Dict[str, Any]]:
    since = (_now() - timedelta(hours=max(1, min(hours, 168)))).replace(microsecond=0).isoformat()
    try:
        rows = decision_log.query(since)
    except Exception:  # noqa: BLE001 - a handoff draft must still print when the log is odd
        return []
    return [row for row in rows if isinstance(row, dict)]


def _peak_queue() -> List[Dict[str, Any]]:
    path = noc_config.state_dir() / "pending_peak_checks.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    items = data.get("items", data) if isinstance(data, dict) else data
    return [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []


def _draft(hours: int) -> Dict[str, Any]:
    claims = _active_claims()
    decisions = _recent_decisions(hours)
    peaks = _peak_queue()

    statuses = Counter(str(row.get("status")) for row in decisions if row.get("kind") == "batch_result" and row.get("status"))
    interesting = [
        row for row in decisions
        if row.get("kind") in ("bounce", "feedback")
        or (row.get("kind") == "batch_result" and row.get("status") in ("needs_human", "pbs_failure"))
    ]
    return {
        "generated_at": _now().replace(microsecond=0).isoformat(),
        "hours": hours,
        "claims": claims,
        "statuses": dict(statuses),
        "decisions": interesting[-20:],
        "peak_queue": peaks,
        "counts": {"claims": len(claims), "decisions": len(decisions), "queued_peak": len(peaks)},
    }


def _render(draft: Dict[str, Any]) -> str:
    lines: List[str] = []
    lines.append("## Shift handoff - %s (last %dh)" % (draft["generated_at"][:16].replace("T", " "), draft["hours"]))
    lines.append("")

    lines.append("### In progress")
    if not draft["claims"]:
        lines.append("- nothing claimed right now")
    else:
        for claim in sorted(draft["claims"], key=lambda c: str(c.get("ticket_id", ""))):
            note = (" - " + claim["note"]) if claim.get("note") else ""
            lines.append("- ticket %s: %s until %s%s" % (claim.get("ticket_id", "?"), claim.get("holder", "?"),
                                                        str(claim.get("expires_at", "?"))[11:16], note))
    lines.append("")

    lines.append("### Ticket outcomes")
    if not draft["statuses"]:
        lines.append("- no settled tickets in this window")
    else:
        lines.append("- " + ", ".join("%s: %d" % (k, v) for k, v in sorted(draft["statuses"].items())))
    lines.append("")

    if draft["decisions"]:
        lines.append("### Worth reading")
        for row in draft["decisions"]:
            what = row.get("kind")
            detail = row.get("escalation_reason") or row.get("outcome") or row.get("status") or ""
            note = row.get("note") or ""
            lines.append("- %s %s %s%s" % (str(row.get("ts", ""))[11:16], what, detail,
                                           (" - " + note) if note else ""))
        lines.append("")

    if draft["peak_queue"]:
        lines.append("### Queued for the peak window")
        for item in draft["peak_queue"]:
            lines.append("- ticket %s (%s)" % (item.get("ticket_id", "?"), item.get("tower_site", "?")))
        lines.append("")

    lines.append("_Nothing was posted by this draft. Claims are advisory: the ticket's own status is the truth._")
    return "\n".join(lines)


def cmd_draft(args: argparse.Namespace) -> int:
    draft = _draft(args.hours)
    if args.json:
        print(json.dumps(draft, indent=2))
    else:
        print(_render(draft))
    return 0


def cmd_note(args: argparse.Namespace) -> int:
    text = " ".join((args.text or "").split())
    if not text:
        print("error: a handoff note needs text", file=sys.stderr)
        return 2
    op = team.current()
    if not op.handle:
        print("error: no operator identity (run  python3 scripts/team.py me <your-handle>)", file=sys.stderr)
        return 3
    now = _now()
    day = now.date().isoformat()
    path = _notes_path(day)
    line = "- %s %s: %s" % (now.strftime("%H:%M"), op.handle, text[:400])
    if not path.exists():
        statefile.atomic_write_text(path, "# Handoff notes - %s\n\n" % day)
    statefile.append_line(path, line)
    print("noted in %s" % path)
    return 0


def cmd_show(args: argparse.Namespace) -> int:
    day = args.date or _now().date().isoformat()
    path = _notes_path(day)
    try:
        print(path.read_text(encoding="utf-8").rstrip())
    except FileNotFoundError:
        print("no handoff notes for %s (%s)" % (day, path))
        return 0
    except OSError as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("draft", help="print a handoff draft from claims, decisions and the peak queue")
    p.add_argument("--hours", type=int, default=12)
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_draft)

    p = sub.add_parser("note", help="append your own line to today's handoff notes")
    p.add_argument("text")
    p.set_defaults(fn=cmd_note)

    p = sub.add_parser("show", help="print handoff notes for a day")
    p.add_argument("--date", default="")
    p.set_defaults(fn=cmd_show)

    args = ap.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
