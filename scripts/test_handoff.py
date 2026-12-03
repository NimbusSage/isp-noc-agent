"""Tests for scripts/handoff.py (temporary state; nothing is posted)."""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import decision_log  # noqa: E402
import handoff  # noqa: E402


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.state = self.root / "state"
        self.state.mkdir()
        self.decisions = self.state / "decisions"
        self.decisions.mkdir()
        self.roster = self.root / "team.json"
        self.roster.write_text(json.dumps({
            "version": 1,
            "members": {"ada": {"name": "Ada Lead", "role": "lead", "active": True},
                        "tom": {"name": "Tom Tech", "role": "tech", "active": True}},
            "pools": {},
        }))
        env = {k: v for k, v in os.environ.items() if k not in ("NOC_OPERATOR", "NOC_UNATTENDED")}
        env.update({"NOC_TEAM_FILE": str(self.roster), "NOC_STATE_DIR": str(self.state),
                    "NOC_USER_CONFIG": str(self.root / "user.json"), "NOC_DOTENV": str(self.root / "absent.env"),
                    "NOC_OPERATOR": "ada"})
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = mock.patch.object(decision_log, "DECISIONS_DIR", self.decisions)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = handoff.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def write_claim(self, ticket, holder, minutes=60):
        expires = datetime.now(timezone.utc).timestamp() + minutes * 60
        (self.state / "claims.json").write_text(json.dumps({"version": 1, "claims": {ticket: {
            "ticket_id": ticket, "holder": holder, "kind": "person", "job": "", "note": "btest running",
            "claimed_at": datetime.now(timezone.utc).isoformat(),
            "expires_at": datetime.fromtimestamp(expires, timezone.utc).isoformat(),
        }}}))

    def write_decisions(self, rows):
        month = datetime.now(timezone.utc).strftime("%Y-%m")
        (self.decisions / ("%s.jsonl" % month)).write_text("\n".join(json.dumps(r) for r in rows) + "\n")


class Draft(Base):
    def test_draft_summarises_claims_outcomes_and_the_peak_queue(self):
        self.write_claim("12345", "tom")
        self.write_decisions([
            {"ts": datetime.now(timezone.utc).isoformat(), "kind": "batch_result", "ticket_id": "1", "status": "categorized"},
            {"ts": datetime.now(timezone.utc).isoformat(), "kind": "batch_result", "ticket_id": "2", "status": "needs_human"},
            {"ts": datetime.now(timezone.utc).isoformat(), "kind": "feedback", "ticket_id": "3", "outcome": "incorrect", "note": "wrong tower"},
        ])
        (self.state / "pending_peak_checks.json").write_text(json.dumps(
            {"items": [{"ticket_id": "900", "tower_site": "Tower A"}]}))

        code, out, _ = self.run_cli("draft")
        self.assertEqual(code, 0)
        self.assertIn("## Shift handoff", out)
        self.assertIn("ticket 12345: tom", out)
        self.assertIn("categorized: 1, needs_human: 1", out)
        self.assertIn("wrong tower", out)
        self.assertIn("ticket 900 (Tower A)", out)
        self.assertIn("Nothing was posted", out)

    def test_draft_is_empty_but_valid_with_no_state(self):
        code, out, _ = self.run_cli("draft")
        self.assertEqual(code, 0)
        self.assertIn("nothing claimed right now", out)
        self.assertIn("no settled tickets", out)

    def test_draft_json_has_the_pieces(self):
        self.write_claim("1", "tom")
        code, out, _ = self.run_cli("draft", "--json")
        self.assertEqual(code, 0)
        payload = json.loads(out)
        self.assertEqual(payload["counts"]["claims"], 1)
        self.assertEqual(payload["claims"][0]["holder"], "tom")
        self.assertEqual(payload["hours"], 12)

    def test_an_expired_claim_is_not_in_the_draft(self):
        self.write_claim("1", "tom", minutes=-1)
        code, out, _ = self.run_cli("draft")
        self.assertEqual(code, 0)
        self.assertIn("nothing claimed right now", out)


class Notes(Base):
    def test_note_then_show(self):
        code, out, _ = self.run_cli("note", "tower 12 btest fails after 40%")
        self.assertEqual(code, 0)
        self.assertIn("noted in", out)
        code, out, _ = self.run_cli("show")
        self.assertEqual(code, 0)
        self.assertIn("# Handoff notes", out)
        self.assertIn("ada: tower 12 btest fails after 40%", out)

    def test_show_without_notes_says_so(self):
        code, out, _ = self.run_cli("show", "--date", "2000-01-01")
        self.assertEqual(code, 0)
        self.assertIn("no handoff notes for 2000-01-01", out)

    def test_note_needs_text_and_an_identity(self):
        self.assertEqual(self.run_cli("note", "   ")[0], 2)
        os.environ.pop("NOC_OPERATOR")
        self.assertEqual(self.run_cli("note", "x")[0], 3)


if __name__ == "__main__":
    unittest.main()
