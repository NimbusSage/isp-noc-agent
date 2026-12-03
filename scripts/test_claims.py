"""Tests for scripts/claims.py (temporary state; never touches a real ticket)."""
import contextlib
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import claims  # noqa: E402


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.state = self.root / "state"
        self.roster = self.root / "team.json"
        self.roster.write_text(json.dumps({
            "version": 1,
            "members": {
                "ada": {"name": "Ada Lead", "role": "lead", "active": True},
                "tom": {"name": "Tom Tech", "role": "tech", "active": True},
            },
            "pools": {},
        }))
        self.set_env()

    def set_env(self, **extra):
        env = {k: v for k, v in os.environ.items()
               if k not in ("NOC_OPERATOR", "NOC_UNATTENDED", "NOC_BROKER_URL", "NOC_BROKER_TOKEN")}
        env.update({"NOC_STATE_DIR": str(self.state), "NOC_TEAM_FILE": str(self.roster),
                    "NOC_USER_CONFIG": str(self.root / "user.json"), "NOC_DOTENV": str(self.root / "absent.env"),
                    "NOC_OPERATOR": "ada"})
        env.update(extra)
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = claims.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def as_(self, handle):
        return mock.patch.dict(os.environ, {"NOC_OPERATOR": handle})


class Local(Base):
    def test_one_holder_per_ticket(self):
        code, out, _ = self.run_cli("claim", "12345", "--note", "analysing")
        self.assertEqual(code, 0)
        self.assertIn("claimed 12345", out)

        with self.as_("tom"):
            code, out, _ = self.run_cli("claim", "12345")
            self.assertEqual(code, 1)
            self.assertIn("held by ada", out)
            code, out, _ = self.run_cli("check", "12345")
            self.assertEqual(code, 1)
            self.assertIn("held by ada", out)
            code, _, _ = self.run_cli("release", "12345")
            self.assertEqual(code, 1)

        code, out, _ = self.run_cli("check", "12345")
        self.assertEqual(code, 0)
        self.assertIn("yours", out)
        code, out, _ = self.run_cli("release", "12345")
        self.assertEqual(code, 0)
        code, out, _ = self.run_cli("check", "12345")
        self.assertEqual(code, 0, "a released ticket is free")
        self.assertIn("free", out)

    def test_claiming_your_own_ticket_renews_it(self):
        self.assertEqual(self.run_cli("claim", "777")[0], 0)
        data = json.loads((self.state / "claims.json").read_text())
        first = data["claims"]["777"]["expires_at"]
        with mock.patch.object(claims, "_now", return_value=datetime.now(timezone.utc) + timedelta(minutes=30)):
            self.assertEqual(self.run_cli("claim", "777")[0], 0)
        data = json.loads((self.state / "claims.json").read_text())
        self.assertGreater(data["claims"]["777"]["expires_at"], first)
        self.assertEqual(data["claims"]["777"]["holder"], "ada")

    def test_expired_claim_is_free_and_swept(self):
        self.assertEqual(self.run_cli("claim", "42")[0], 0)
        data = json.loads((self.state / "claims.json").read_text())
        data["claims"]["42"]["expires_at"] = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
        (self.state / "claims.json").write_text(json.dumps(data))
        code, out, _ = self.run_cli("check", "42")
        self.assertEqual(code, 0)
        self.assertIn("free", out)
        self.assertEqual(self.run_cli("sweep")[0], 0)
        self.assertEqual(json.loads((self.state / "claims.json").read_text())["claims"], {})

    def test_batch_run_claims_as_its_job(self):
        with self.as_("batch:batch-2026-11-23"):
            self.assertEqual(self.run_cli("claim", "900")[0], 0)
        claim = json.loads((self.state / "claims.json").read_text())["claims"]["900"]
        self.assertEqual(claim["holder"], "batch:batch-2026-11-23")
        self.assertEqual(claim["kind"], "batch")
        self.assertEqual(claim["job"], "batch-2026-11-23")

    def test_a_lead_may_force_release(self):
        with self.as_("tom"):
            self.assertEqual(self.run_cli("claim", "5")[0], 0)
        self.assertEqual(self.run_cli("release", "5")[0], 1)
        code, _, err = self.run_cli("release", "5", "--force")
        self.assertEqual(code, 0, err)
        self.assertNotIn("5", json.loads((self.state / "claims.json").read_text())["claims"])

    def test_a_non_lead_may_not_force_release(self):
        with self.as_("tom"):
            self.assertEqual(self.run_cli("claim", "6")[0], 0)
        with self.as_("tom"):
            code, _, err = self.run_cli("release", "6", "--force")
        self.assertEqual(code, 1)
        self.assertIn("not allowed", err)

    def test_usage_and_identity_fail_closed(self):
        self.assertEqual(self.run_cli("claim", "has spaces")[0], 2)
        self.assertEqual(self.run_cli("claim", "1", "--ttl-minutes", "1")[0], 2)
        os.environ.pop("NOC_OPERATOR")
        self.assertEqual(self.run_cli("claim", "3")[0], 3)
        self.state.mkdir(parents=True, exist_ok=True)
        (self.state / "claims.json").write_text("{nope")
        self.assertEqual(self.run_cli("list")[0], 2)

    def test_argument_errors_exit_2(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
            self.run_cli("claim")
        self.assertEqual(raised.exception.code, 2)

    def test_list_shows_holders_without_secrets(self):
        self.run_cli("claim", "11", "--note", "btest running")
        with self.as_("tom"):
            self.run_cli("claim", "12")
        code, out, _ = self.run_cli("list")
        self.assertEqual(code, 0)
        self.assertIn("11", out)
        self.assertIn("ada", out)
        self.assertIn("btest running", out)
        code, out, _ = self.run_cli("list", "--json")
        payload = json.loads(out)
        self.assertEqual({c["ticket_id"] for c in payload["claims"]}, {"11", "12"})
        self.assertNotIn("sha256", out)


class StubHub(BaseHTTPRequestHandler):
    status = 409
    body = {"error": "claimed", "holder": "tom", "expires_at": "2030-01-01T00:00:00+00:00"}
    seen = []

    def do_POST(self):  # noqa: N802
        StubHub.seen.append((self.path, self.headers.get("Authorization"), self.rfile.read(int(self.headers.get("content-length") or 0))))
        payload = json.dumps(StubHub.body).encode()
        self.send_response(StubHub.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):  # noqa: N802
        payload = json.dumps({"claims": [{"ticket_id": "1", "holder": "tom"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):  # keep the test output clean
        pass


class Remote(Base):
    def setUp(self):
        super().setUp()
        StubHub.status = 409
        StubHub.seen = []
        self.server = HTTPServer(("127.0.0.1", 0), StubHub)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.set_env(NOC_BROKER_URL="http://127.0.0.1:%d" % self.server.server_port,
                     NOC_BROKER_TOKEN="noc_0123456789ab_" + "x" * 43)

    def test_a_conflict_from_the_hub_reports_the_holder(self):
        code, out, _ = self.run_cli("claim", "12345")
        self.assertEqual(code, 1)
        self.assertIn("held by tom", out)
        path, auth, body = StubHub.seen[0]
        self.assertEqual(path, "/api/v1/claims")
        self.assertEqual(auth, "Bearer noc_0123456789ab_" + "x" * 43)
        self.assertEqual(json.loads(body)["ticket_id"], "12345")
        self.assertFalse((self.state / "claims.json").exists(), "a remote claim never writes local state")

    def test_the_hub_list_is_used_and_requires_a_token(self):
        code, out, _ = self.run_cli("list", "--json")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["claims"][0]["holder"], "tom")
        os.environ.pop("NOC_BROKER_TOKEN")
        code, _, err = self.run_cli("list", "--json")
        self.assertEqual(code, 3)
        self.assertIn("NOC_BROKER_TOKEN", err)

    def test_an_unreachable_hub_is_exit_4(self):
        self.set_env(NOC_BROKER_URL="http://127.0.0.1:1", NOC_BROKER_TOKEN="noc_0123456789ab_" + "x" * 43)
        code, _, err = self.run_cli("claim", "1")
        self.assertEqual(code, 4)
        self.assertIn("cannot reach the hub", err)

    def test_local_flag_ignores_the_hub(self):
        code, _, _ = self.run_cli("--local", "claim", "1")
        self.assertEqual(code, 0)
        self.assertTrue((self.state / "claims.json").exists())
        self.assertEqual(StubHub.seen, [])


if __name__ == "__main__":
    unittest.main()
