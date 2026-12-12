"""Tests for scripts/self_update.py. Local git repositories only: no network, no service, no tokens."""
import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS))
import self_update  # noqa: E402

# commit.gpgsign=false: on a machine that signs commits by default every test commit would be
# signed, so the "unsigned commit is refused" test would see a valid signature and fail. These
# tests check the refusal path, so they must create unsigned commits wherever they run.
PERSON = ["-c", "user.email=" + "tech" + "@" + "example.com", "-c", "user.name=tech",
          "-c", "commit.gpgsign=false"]


def git(cwd, *args):
    return subprocess.run(["git", *PERSON, *args], cwd=str(cwd), capture_output=True, text=True)


class SelfUpdateTest(unittest.TestCase):
    """A bare origin, an upstream clone that plays the person pushing, and the client checkout."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="self-update-test-"))
        self.addCleanup(shutil.rmtree, str(self.tmp), True)
        self.origin = self.tmp / "origin.git"
        git(self.tmp, "init", "--bare", "-q", "-b", "master", str(self.origin))
        self.upstream = self.tmp / "upstream"
        git(self.tmp, "clone", "-q", str(self.origin), "upstream")
        self.write(self.upstream, "README.md", "start\n")
        self.commit(self.upstream, "first")
        git(self.upstream, "push", "-q", "origin", "master")
        self.client = self.tmp / "client"
        git(self.tmp, "clone", "-q", str(self.origin), "client")
        self.env = {}
        self.use(self.client)
        patcher = mock.patch.object(self_update.envfile, "get",
                                    side_effect=lambda name, default="": self.env.get(name, default))
        patcher.start()
        self.addCleanup(patcher.stop)

    # -- helpers ------------------------------------------------------------
    def use(self, path: Path) -> None:
        """Point the script at a checkout for this test."""
        patcher = mock.patch.object(self_update, "ROOT", path)
        patcher.start()
        self.addCleanup(patcher.stop)

    def write(self, root: Path, name: str, text: str) -> None:
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")

    def commit(self, root: Path, message: str) -> None:
        git(root, "add", "-A")
        self.assertEqual(git(root, "commit", "-q", "-m", message).returncode, 0)

    def publish(self, name: str, text: str = "one\n") -> None:
        self.write(self.upstream, name, text)
        self.commit(self.upstream, "change " + name)
        self.assertEqual(git(self.upstream, "push", "-q", "origin", "master").returncode, 0)

    def head(self, root: Path = None) -> str:
        return git(root or self.client, "rev-parse", "HEAD").stdout.strip()

    def cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = self_update.main(list(argv))
        return code, out.getvalue() + err.getvalue()

    def field(self, text: str, name: str) -> str:
        for line in text.splitlines():
            if line.startswith(name + ":"):
                return line.split(":", 1)[1].strip()
        return ""

    # -- finding an update --------------------------------------------------
    def test_up_to_date(self):
        code, text = self.cli("--force")
        self.assertEqual(code, 0, text)
        self.assertEqual(self.field(text, "status"), "up_to_date")

    def test_reports_the_update_and_needs_a_restart(self):
        self.publish("server/index.js", "// served\n")
        code, text = self.cli("--force")
        self.assertEqual(code, 0, text)
        self.assertEqual(self.field(text, "status"), "update_available")
        self.assertEqual(self.field(text, "commits"), "1")
        self.assertEqual(self.field(text, "restart_required"), "yes")

    def test_change_outside_the_service_needs_no_restart(self):
        self.publish("docs/notes.md", "note\n")
        code, text = self.cli("--apply")
        self.assertEqual(code, 0, text)
        self.assertEqual(self.field(text, "status"), "updated")
        self.assertNotIn("restart_required", text)

    def test_apply_fast_forwards_the_checkout(self):
        self.publish("server/index.js", "// served\n")
        before = self.head()
        code, text = self.cli("--apply")
        self.assertEqual(code, 0, text)
        self.assertEqual(self.field(text, "status"), "updated")
        self.assertNotEqual(self.head(), before)
        self.assertEqual(self.head(), git(self.upstream, "rev-parse", "HEAD").stdout.strip())
        self.assertTrue((self.client / "server" / "index.js").is_file())
        state = json.loads((self.client / ".git" / self_update.STATE_NAME).read_text(encoding="utf-8"))
        self.assertEqual(state["previous"], before)
        self.assertEqual(state["current"], self.head())

    def test_json_is_machine_readable(self):
        self.publish("docs/notes.md", "note\n")
        code, text = self.cli("--force", "--json")
        self.assertEqual(code, 0, text)
        data = json.loads(text)
        self.assertEqual(data["status"], "update_available")
        self.assertEqual(data["commits"], 1)

    # -- the gates ----------------------------------------------------------
    def test_dirty_tracked_file_blocks_and_changes_nothing(self):
        self.write(self.client, "README.md", "my own edit\n")
        self.publish("docs/notes.md", "note\n")
        before = self.head()
        code, text = self.cli("--apply")
        self.assertEqual(code, 3, text)
        self.assertEqual(self.field(text, "status"), "blocked")
        self.assertEqual(self.field(text, "reason"), "dirty")
        self.assertIn("README.md", text)
        self.assertEqual(self.head(), before)
        self.assertEqual((self.client / "README.md").read_text(encoding="utf-8"), "my own edit\n")

    def test_untracked_files_do_not_block(self):
        self.write(self.client, "scratch.txt", "a tech's own note\n")
        self.publish("docs/notes.md", "note\n")
        code, text = self.cli("--apply")
        self.assertEqual(code, 0, text)
        self.assertEqual(self.field(text, "status"), "updated")
        self.assertEqual((self.client / "scratch.txt").read_text(encoding="utf-8"), "a tech's own note\n")

    def test_local_commits_block_as_diverged(self):
        self.write(self.client, "mine.md", "mine\n")
        self.commit(self.client, "local work")
        self.publish("docs/notes.md", "note\n")
        code, text = self.cli("--apply")
        self.assertEqual(code, 3, text)
        self.assertEqual(self.field(text, "reason"), "diverged")
        self.assertTrue((self.client / "mine.md").is_file())

    def test_a_linked_worktree_is_blocked(self):
        target = self.tmp / "open-work"
        git(self.client, "worktree", "add", "-q", "-b", "wip", str(target))
        self.use(target)
        code, text = self.cli("--force")
        self.assertEqual(code, 3, text)
        self.assertEqual(self.field(text, "reason"), "worktree")

    def test_unsigned_commit_is_refused_when_a_signature_is_required(self):
        self.publish("docs/notes.md", "note\n")
        mark = git(self.upstream, "log", "--format=%G?", "-1").stdout.strip()
        self.assertNotEqual(mark, "G", "the published commit is signed: this test needs an unsigned one")
        code, text = self.cli("--apply", "--require-signature")
        self.assertEqual(code, 3, text)
        self.assertEqual(self.field(text, "reason"), "unsigned")

    def test_a_second_run_is_refused_while_the_lock_is_held(self):
        import fcntl
        handle = open(self.client / ".git" / self_update.LOCK_NAME, "a+")
        self.addCleanup(handle.close)
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.publish("docs/notes.md", "note\n")
        code, text = self.cli("--apply")
        self.assertEqual(code, 3, text)
        self.assertEqual(self.field(text, "reason"), "busy")

    # -- surrounding behaviour ---------------------------------------------
    def test_unreachable_remote_is_not_an_error(self):
        git(self.client, "remote", "add", "gone", str(self.tmp / "no-such-remote.git"))
        self.env["NOC_UPDATE_REMOTE"] = "gone"
        code, text = self.cli("--force")
        self.assertEqual(code, 0, text)
        self.assertEqual(self.field(text, "status"), "unreachable")

    def test_off_by_setting(self):
        self.env["NOC_SELF_UPDATE"] = "off"
        code, text = self.cli("--force")
        self.assertEqual(code, 0, text)
        self.assertEqual(self.field(text, "status"), "disabled")

    def test_throttle_skips_the_second_check_until_forced(self):
        self.assertEqual(self.cli("--force")[0], 0)
        code, text = self.cli()
        self.assertEqual(code, 0, text)
        self.assertEqual(self.field(text, "status"), "throttled")
        code, text = self.cli("--force")
        self.assertEqual(self.field(text, "status"), "up_to_date")

    def test_a_broken_tree_is_reported_after_the_update(self):
        self.publish("scripts/broken.py", "def broken(:\n")
        code, text = self.cli("--apply")
        self.assertEqual(code, 5, text)
        self.assertEqual(self.field(text, "status"), "updated")
        self.assertIn("do not compile", text)


if __name__ == "__main__":
    unittest.main()
