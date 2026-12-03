"""Tests for scripts/feedback.py (writes into a temporary decision log)."""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import decision_log  # noqa: E402
import feedback  # noqa: E402


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.decisions = self.root / "decisions"
        self.decisions.mkdir()
        self.roster = self.root / "team.json"
        self.roster.write_text(json.dumps({
            "version": 1,
            "members": {"tom": {"name": "Tom Tech", "role": "tech", "active": True}},
            "pools": {},
        }))
        env = {k: v for k, v in os.environ.items() if k not in ("NOC_OPERATOR", "NOC_UNATTENDED")}
        env.update({"NOC_TEAM_FILE": str(self.roster), "NOC_STATE_DIR": str(self.root / "state"),
                    "NOC_USER_CONFIG": str(self.root / "user.json"), "NOC_DOTENV": str(self.root / "absent.env"),
                    "NOC_OPERATOR": "tom"})
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)
        patcher = mock.patch.object(decision_log, "DECISIONS_DIR", self.decisions)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = feedback.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def records(self):
        rows = []
        for path in sorted(self.decisions.glob("*.jsonl")):
            for line in path.read_text().splitlines():
                if line.strip():
                    rows.append(json.loads(line))
        return rows


class Feedback(Base):
    def test_records_one_line_beside_the_decision_it_is_about(self):
        code, out, _ = self.run_cli("12345", "--kind", "analysis", "--outcome", "incorrect",
                                    "--note", "Tower was fine; a CPE reboot fixed it")
        self.assertEqual(code, 0)
        self.assertIn("recorded feedback for 12345", out)
        rows = self.records()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["kind"], "feedback")
        self.assertEqual(rows[0]["ticket_id"], "12345")
        self.assertEqual(rows[0]["feedback_kind"], "analysis")
        self.assertEqual(rows[0]["outcome"], "incorrect")
        self.assertEqual(rows[0]["operator"], "tom")
        self.assertIn("CPE reboot", rows[0]["note"])
        self.assertIn("ts", rows[0])

    def test_note_is_collapsed_and_capped(self):
        self.assertEqual(self.run_cli("1", "--kind", "other", "--note", "a\nb\tc" + "x" * 800)[0], 0)
        note = self.records()[0]["note"]
        self.assertNotIn("\n", note)
        self.assertEqual(len(note), 500)

    def test_records_the_operator_it_is_told(self):
        self.assertEqual(self.run_cli("2", "--kind", "bounce", "--operator", "ada")[0], 0)
        self.assertEqual(self.records()[0]["operator"], "ada")

    def test_no_identity_is_refused_and_json_prints_the_record(self):
        os.environ.pop("NOC_OPERATOR")
        code, _, err = self.run_cli("3", "--kind", "analysis")
        self.assertEqual(code, 3)
        self.assertIn("no operator identity", err)
        self.assertEqual(self.records(), [])

        os.environ["NOC_OPERATOR"] = "tom"
        code, out, _ = self.run_cli("3", "--kind", "analysis", "--json")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["ticket_id"], "3")

    def test_a_ticket_is_required(self):
        self.assertEqual(self.run_cli("   ", "--kind", "analysis")[0], 2)

    def test_an_unwritable_log_is_reported_not_raised(self):
        with mock.patch.object(decision_log, "append_decision", side_effect=OSError("disk is full")):
            code, _, err = self.run_cli("4", "--kind", "analysis")
        self.assertEqual(code, 2)
        self.assertIn("could not write the decision log", err)


if __name__ == "__main__":
    unittest.main()
