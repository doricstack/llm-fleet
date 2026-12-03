"""The statusline preview, run as `make statusline-demo` runs it: a real script, a real
configuration file and a real Node render, in a temporary directory of its own."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "statusline-demo.py"


@unittest.skipIf(shutil.which("node") is None, "no Node on PATH to draw the lines")
class StatuslineDemoCase(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="statusline-demo-"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.config = self.root / "config.json"
        self.config.write_bytes(json.dumps({"stateDir": str(self.root)}).encode("utf-8"))

    def demo(self, *argv: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--config", str(self.config),
             "--scratch", str(self.root), *argv],
            capture_output=True, text=True, timeout=120, cwd=str(self.root))

    def test_the_sample_is_drawn_through_node_and_named_as_a_sample(self) -> None:
        result = self.demo("--width", "100")
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.rstrip("\n").split("\n")
        self.assertTrue(lines[0].startswith("# statusline preview, built-in samples"), lines[0])
        self.assertTrue(lines[0].endswith("width 100"), lines[0])
        self.assertIn("Opus 4.6 (1M context)", lines[1])
        self.assertTrue(any(line.startswith("CTX:") for line in lines[1:]), lines)
        self.assertTrue(any(line.startswith("COST:") for line in lines[1:]), lines)

    def test_the_request_names_the_sample_project_and_the_width(self) -> None:
        result = self.demo("--width", "80", "--json")
        self.assertEqual(result.returncode, 0, result.stderr)
        request = json.loads(result.stdout)
        self.assertEqual(request["width"], 80)
        self.assertEqual(request["project"], "llm-fleet-private")
        self.assertEqual(request["branch"], "task/statusline-core")
        self.assertIn("host", request)
        self.assertTrue((self.root / "statusline-sample.jsonl").is_file())

    def test_a_recorded_payload_is_named_as_recorded(self) -> None:
        transcript = self.root / "session.jsonl"
        transcript.write_bytes(b"")
        payload = self.root / "payload.json"
        payload.write_bytes(json.dumps({
            "session_id": "recorded", "cwd": str(self.root),
            "transcript_path": str(transcript),
            "model": {"id": "claude-opus-4-6", "display_name": "Recorded Model"},
        }).encode("utf-8"))
        result = self.demo("--payload", str(payload), "--width", "100")
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.rstrip("\n").split("\n")
        self.assertIn("a payload recorded from a real session", lines[0])
        self.assertNotIn("built-in samples", lines[0])
        self.assertIn("Recorded Model", "\n".join(lines[1:]))

    def test_recorded_haiku_uses_the_cached_rate_for_each_request(self) -> None:
        records = self.root / "records"
        records.mkdir()
        rates = {"input": 2, "write5m": 2.5, "write1h": 4, "cacheRead": 0.5, "output": 10}
        card = {"checkedAt": 1, "rates": rates}
        (records / "rate-cards.json").write_bytes(json.dumps({
            "cards": {"haiku-5-5-over-100000": card}
        }).encode("utf-8"))
        transcript = self.root / "session.jsonl"
        requests = ({"type": "assistant", "message": {"usage": {
            "input_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": count}}}
            for count in (100_000, 100_001))
        transcript.write_bytes("\n".join(json.dumps(request) for request in requests).encode("utf-8"))
        payload = self.root / "payload.json"
        payload.write_bytes(json.dumps({"model": {"id": "claude-haiku-5-5"},
                                       "transcript_path": str(transcript)}).encode("utf-8"))
        result = self.demo("--payload", str(payload), "--json")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["transcript"]["savedUsd"], 0.159)

    def test_the_preview_applies_the_configured_name_limit(self) -> None:
        self.config.write_bytes(b'{"limits":{"nameCharacters":12}}')
        payload = self.root / "payload.json"
        payload.write_bytes(b'{"session_name":"token=abc12345","worktree":{"branch":"abcdefghijklmnop"}}')
        result = self.demo("--payload", str(payload), "--json")
        self.assertEqual(result.returncode, 0, result.stderr)
        host = json.loads(result.stdout)["host"]
        self.assertEqual(host["session"]["name"], "[masked]")
        self.assertEqual(host["worktree"]["branch"], "abcdefghijkl")

    def test_a_refused_configuration_exits_two_and_names_the_key(self) -> None:
        self.config.write_bytes(b'{"notASetting": 1}\n')
        result = self.demo()
        self.assertEqual(result.returncode, 2)
        self.assertIn("The configuration was refused:", result.stderr)
        self.assertIn("notASetting", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_a_project_from_the_recorded_working_directory_is_masked_then_cut(self) -> None:
        self.config.write_bytes(b'{"limits":{"nameCharacters":12}}')
        project = self.root / "password\u200bsample9pass"
        project.mkdir()
        transcript = self.root / "empty.jsonl"
        transcript.write_bytes(b"")
        payload = self.root / "payload.json"
        payload.write_bytes(json.dumps({"cwd": str(project), "transcript_path": str(transcript)})
                            .encode("utf-8"))
        result = self.demo("--payload", str(payload), "--width", "120")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("password[mas", result.stdout)
        self.assertNotIn("password[mask", result.stdout)
        self.assertNotIn("sample9pass", result.stdout)

    def test_a_missing_payload_file_fails_without_drawing(self) -> None:
        result = self.demo("--payload", str(self.root / "absent.json"))
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("# statusline preview", result.stdout)
        self.assertIn("absent.json", result.stderr)


if __name__ == "__main__":
    unittest.main()
