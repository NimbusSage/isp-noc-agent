#!/usr/bin/env python3
"""Tell the agent how a decision turned out, in one line (stdlib only).

    python3 scripts/feedback.py <ticket_id> --kind analysis --outcome incorrect --note "Tower was fine; CPE reboot fixed it"
    python3 scripts/feedback.py <ticket_id> --kind duplicate --outcome correct
    python3 scripts/feedback.py <ticket_id> --kind bounce --outcome incorrect --note "CS sent it straight back"

Every note is appended to `logs/decisions/<YYYY-MM>.jsonl` with `kind: "feedback"`, so it sits
next to the decision it is about and `metrics_rollup.py` reads it without a second format. The
`operator` is the handle from `scripts/team.py` (or `batch`), so "who disagreed" is recorded too.

Why it matters: the evals and the thresholds (duplicate, tower confidence, correlated) are only
tuned from real outcomes. A note here is the cheapest way to make next month's run better than
this month's; it changes nothing by itself.

Exit codes: 0 recorded, 2 usage or unreadable state, 3 no operator identity (a note with no
author is not worth much, but --operator overrides it).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))
import decision_log  # noqa: E402
import team  # noqa: E402

KINDS = ("analysis", "duplicate", "category", "bounce", "tower", "notification", "other")
OUTCOMES = ("correct", "incorrect", "partial", "unclear")


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("ticket_id")
    ap.add_argument("--kind", choices=KINDS, required=True, help="which decision this is about")
    ap.add_argument("--outcome", choices=OUTCOMES, default="unclear")
    ap.add_argument("--note", default="", help="what actually happened (one or two sentences)")
    ap.add_argument("--operator", default="", help="record this handle instead of the current operator")
    ap.add_argument("--json", action="store_true", help="print the record that was written")
    args = ap.parse_args(argv)

    if not args.ticket_id.strip():
        print("error: ticket id is required", file=sys.stderr)
        return 2

    operator = (args.operator or "").strip().lower()
    if not operator:
        op = team.current()
        if not op.handle:
            print("error: no operator identity (run  python3 scripts/team.py me <your-handle>, "
                  "or pass --operator)", file=sys.stderr)
            return 3
        operator = op.handle

    payload = {
        "feedback_kind": args.kind,
        "outcome": args.outcome,
        "note": " ".join(args.note.split())[:500],
    }
    # decision_log stamps `operator` from the environment and never lets a payload key
    # overwrite it (that is deliberate: the envelope fields are the trustworthy ones).
    # `--operator` therefore scopes the env for this one append and restores it after.
    previous = os.environ.get("NOC_OPERATOR")
    os.environ["NOC_OPERATOR"] = operator
    try:
        record = decision_log.append_decision(payload, kind="feedback", ticket_id=args.ticket_id.strip())
    except Exception as e:  # noqa: BLE001 - the log is the whole point; report any failure plainly
        print("error: could not write the decision log: %s" % e, file=sys.stderr)
        return 2
    finally:
        if previous is None:
            os.environ.pop("NOC_OPERATOR", None)
        else:
            os.environ["NOC_OPERATOR"] = previous

    if args.json:
        print(json.dumps(record, indent=2))
    else:
        print("recorded feedback for %s: %s %s" % (args.ticket_id, args.kind, args.outcome))
        if payload["note"]:
            print("  " + payload["note"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
