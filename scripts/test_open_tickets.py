"""Tests for scripts/open_tickets.py: the query shape, the queue statuses, pagination and failure."""
import contextlib
import io
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import open_tickets  # noqa: E402


def ticket(i, status="OPEN"):
    return {"id": i, "subject": "TWR-%03d slow" % i, "status": status,
            "priority": "MEDIUM", "created_at": "2026-12-05T00:00:00Z"}


class Fetch(unittest.TestCase):
    def test_only_open_statuses_are_kept(self):
        rows = open_tickets.normalize([
            ticket(1, "OPEN"), ticket(2, "PENDING_INTERNAL"), ticket(3, "CLOSED"),
            ticket(4, "PENDING_EXTERNAL"), {"id": 5}, "junk",
        ])
        self.assertEqual([r["id"] for r in rows], ["1", "2"])

    def test_it_scopes_the_query_to_the_noc_group_and_the_two_queue_statuses(self):
        text = open_tickets.query()
        self.assertIn("ticket_group_id", text)
        self.assertIn("PENDING_INTERNAL", text)
        self.assertIn('"OPEN"', text)
        self.assertIn("$page", text)

    def test_a_page_is_followed_until_the_total_is_reached(self):
        calls = []

        def execute(query, variables, timeout=20.0):
            calls.append(variables)
            if variables["page"] == 1:
                return {"tickets": {"entities": [ticket(i) for i in range(1, 201)],
                                    "page_info": {"total_count": 201}}}
            return {"tickets": {"entities": [ticket(201)], "page_info": {"total_count": 201}}}

        out = open_tickets.fetch(41, execute=execute)
        self.assertEqual(out["scanned"], 201)
        self.assertEqual(out["total"], 201)
        self.assertEqual([c["page"] for c in calls], [1, 2])
        self.assertEqual(calls[0]["gid"], 41)

    def test_a_queue_larger_than_the_scan_is_an_error_not_a_short_list(self):
        def execute(query, variables, timeout=20.0):
            base = (variables["page"] - 1) * 200
            return {"tickets": {"entities": [ticket(base + i) for i in range(1, 201)],
                                "page_info": {"total_count": 1001}}}

        with self.assertRaises(Exception):
            open_tickets.fetch(41, execute=execute)

    def test_a_bad_shape_is_an_error_not_an_empty_queue(self):
        def execute(query, variables, timeout=20.0):
            return {"tickets": {"page_info": {"total_count": 0}}}

        with self.assertRaises(Exception):
            open_tickets.fetch(41, execute=execute)

    def test_main_reports_a_missing_token_without_printing_anything_secret(self):
        out = io.StringIO()
        with mock.patch.object(open_tickets.gql_client, "get_token", return_value=""), \
                contextlib.redirect_stdout(out):
            code = open_tickets.main([])
        self.assertEqual(code, 2)
        body = json.loads(out.getvalue())
        self.assertFalse(body["ok"])
        self.assertIn("SONAR_TOKEN", body["error"])


if __name__ == "__main__":
    unittest.main()
