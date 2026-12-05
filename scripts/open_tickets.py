#!/usr/bin/env python3
"""open_tickets.py - the tickets still waiting in this organization's NOC group.

The console's inbox is built from the decision log, so it remembers every ticket the agent has ever
escalated. That is history, not a queue: once a ticket leaves the NOC group (bounced to CS Level 2,
closed, or reassigned) there is nothing to claim. This script asks Sonar for the group's current OPEN
and PENDING_INTERNAL tickets so the page can hide the handled ones.

Read-only: one GraphQL query through scripts/gql_client.py (token from the environment or .env, never
argv), the NOC group id from NOC_GROUP_ID or site-pack/profile.json, and a bounded number of pages.
It returns ticket ids and status only: the page needs the membership test, not the ticket text.
Failure is reported as JSON on stdout with exit 2; it never prints a token or a ticket body.

    python3 scripts/open_tickets.py            # {"ok": true, "tickets": [...], ...}
    python3 scripts/open_tickets.py --pretty   # the same, formatted for a human
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gql_client  # noqa: E402
import noc_config  # noqa: E402

OPEN_STATUSES = ("OPEN", "PENDING_INTERNAL")
PER_PAGE = 200
MAX_PAGES = 5


def query() -> str:
    scalar = gql_client.id_scalar()
    return (
        f"query OpenNocTickets($gid: {scalar}!, $page: Int!) {{"
        " tickets(search: { integer_fields: ["
        "   { attribute: \"ticket_group_id\", operator: EQ, search_value: $gid }"
        " ], string_fields: ["
        "   { attribute: \"status\", search_value: \"OPEN\", match: true },"
        "   { attribute: \"status\", search_value: \"PENDING_INTERNAL\", match: true }"
        " ] }, paginator: { page: $page, records_per_page: " + str(PER_PAGE) + " }) {"
        "   entities { id status }"
        "   page_info { total_count }"
        " }"
        "}"
    )


def group_id() -> int:
    gid = noc_config.resolve_id(["NOC_GROUP_ID"], ["sonar", "groups", "noc"])
    if gid is None:
        raise noc_config.ConfigError("the NOC group id is not configured (NOC_GROUP_ID or site-pack/profile.json)")
    return int(gid)


def normalize(entities: List[dict]) -> List[Dict[str, Any]]:
    rows = []
    for row in entities:
        if not isinstance(row, dict):
            continue
        status = str(row.get("status") or "").upper()
        if status not in OPEN_STATUSES:
            continue  # belt and braces: the filter above is the queue, this is the guarantee
        ticket_id = row.get("id")
        if ticket_id is None:
            continue
        rows.append({"id": str(ticket_id), "status": status})
    return rows


def fetch(
    gid: int,
    *,
    execute: Callable[..., Dict[str, Any]] = gql_client.execute,
    max_pages: int = MAX_PAGES,
    timeout: float = 20.0,
) -> Dict[str, Any]:
    """Read up to max_pages of open NOC tickets. Raise GraphQLError/ConfigError on a failed read."""
    tickets: List[Dict[str, Any]] = []
    total: Optional[int] = None
    for page in range(1, max_pages + 1):
        data = execute(query(), {"gid": gid, "page": page}, timeout=timeout)
        conn = gql_client.dig(data, "tickets")
        entities = conn.get("entities") if isinstance(conn, dict) else None
        if not isinstance(entities, list):
            raise gql_client.GraphQLError("shape", "tickets.entities is not a list")
        tickets.extend(normalize(entities))
        page_info = conn.get("page_info") if isinstance(conn, dict) else None
        count = page_info.get("total_count") if isinstance(page_info, dict) else None
        if isinstance(count, int):
            total = count
        if len(entities) < PER_PAGE or (total is not None and page * PER_PAGE >= total):
            break
    if total is not None and len(tickets) < total:
        # Hiding a ticket because we stopped reading would hide work. Refuse the filter instead; the
        # page then shows every outcome and says the queue was not checked.
        raise gql_client.GraphQLError(
            "incomplete",
            f"the NOC queue reports {total} open tickets but only {len(tickets)} were read",
        )
    return {
        "ok": True,
        "checked_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "group": {"id": gid, "statuses": list(OPEN_STATUSES)},
        "total": total if total is not None else len(tickets),
        "scanned": len(tickets),
        "tickets": tickets,
    }


def main(argv: Optional[list] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--pretty", action="store_true", help="indent the JSON")
    ap.add_argument("--timeout", type=float, default=20.0, help="per-request timeout in seconds (default 20)")
    args = ap.parse_args(argv)
    try:
        if not gql_client.get_token():
            raise noc_config.ConfigError("SONAR_TOKEN is not set (environment or .env)")
        result = fetch(group_id(), timeout=args.timeout)
    except (noc_config.ConfigError, gql_client.GraphQLError) as exc:
        print(json.dumps({"ok": False, "error": str(getattr(exc, "message", exc))[:240]}))
        return 2
    print(json.dumps(result, indent=2 if args.pretty else None))
    return 0


if __name__ == "__main__":
    sys.exit(main())
