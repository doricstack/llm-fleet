"""Tests for plugins/llm-fleet/readers/context.py (CC + OC + AGY realtime context & warnings)."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

PLUGIN_ROOT = Path(__file__).resolve().parents[1] / "plugins" / "llm-fleet"
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

from readers.context import (
    build_actionable_warnings,
    read_context,
    read_opencode_context,
    summarize_context,
)


class ContextReaderTests(unittest.TestCase):
    def test_summarize_context_maps_zones_and_clears_drift_on_reread(self) -> None:
        events = [
            {"category": "system", "name": "System prompt", "bytes": 20000, "turn": 0, "startup": True, "guidance": False},
            {"category": "rules", "name": "global.md", "bytes": 10000, "turn": 0, "startup": True, "guidance": False},
            {"category": "rules", "name": "parallel-worker.md", "path": "/tmp/rules/parallel-worker.md", "bytes": 8000, "turn": 3, "startup": False, "guidance": True, "item_key": "rules:/tmp/rules/parallel-worker.md"},
            {"category": "skills", "name": "claude-plugin-development", "path": "/tmp/skills/claude-plugin-development/SKILL.md", "bytes": 6000, "turn": 5, "startup": False, "guidance": True, "item_key": "skills:claude-plugin-development"},
            {"category": "chat", "name": "Tool outputs", "bytes": 90000, "turn": 12, "startup": False, "guidance": False},
            {"category": "chat", "name": "Recent turn", "bytes": 26000, "turn": 20, "startup": False, "guidance": False},
        ]
        res = summarize_context(
            events,
            harness="claude",
            session_id="ses-1",
            active_tokens=200_000,
            window_size=1_000_000,
            turns=20,
            compactions=0,
            skill_index_count=105,
        )
        self.assertEqual(res["state"], "ready")
        self.assertTrue(res["tokens_exact"])
        self.assertEqual(res["active_tokens"], 200_000)
        self.assertEqual(res["used_percent"], 20)
        self.assertGreaterEqual(res["rot_score"], 50)
        self.assertEqual(len(res["drifted"]), 2)
        self.assertEqual(res["zones"]["valley"]["drifted_rules"], 1)
        self.assertEqual(res["zones"]["valley"]["drifted_skills"], 1)

        # Re-reading both drifted items in Recency clears Valley drift and drops Rot to 0.
        refreshed = list(events) + [
            {"category": "rules", "name": "parallel-worker.md", "path": "/tmp/rules/parallel-worker.md", "bytes": 8000, "turn": 21, "startup": False, "guidance": True, "item_key": "rules:/tmp/rules/parallel-worker.md"},
            {"category": "skills", "name": "claude-plugin-development", "path": "/tmp/skills/claude-plugin-development/SKILL.md", "bytes": 6000, "turn": 21, "startup": False, "guidance": True, "item_key": "skills:claude-plugin-development"},
        ]
        res2 = summarize_context(
            refreshed,
            harness="claude",
            session_id="ses-1",
            active_tokens=210_000,
            window_size=1_000_000,
            turns=21,
            compactions=0,
            skill_index_count=105,
        )
        self.assertEqual(res2["drifted"], [])
        self.assertEqual(res2["rot_score"], 0)
        self.assertEqual(res2["rot_level"], "ok")

    def test_claude_jsonl_compaction_boundary_resets_active_context(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            transcript = root / "ses.jsonl"
            records = [
                # Pre-compaction noise that must be ignored after compact_boundary.
                {"type": "user", "message": {"content": "old " * 2000}},
                {"type": "system", "subtype": "compact_boundary"},
                {"type": "attachment", "attachment": {"type": "prompt_snapshot", "systemPrompt": "S" * 4000}},
                {"type": "attachment", "attachment": {"type": "instructions", "files": [{"path": "/tmp/AGENTS.md", "content": "A" * 2000}]}},
                {"type": "attachment", "attachment": {"type": "skill_listing", "skills": ["s1", "s2", "s3"]}},
                {"type": "attachment", "attachment": {"type": "hook_success", "hookName": "SessionStart:startup", "output": "ok"}},
                {"type": "assistant", "message": {"usage": {"input_tokens": 1000, "cache_read_input_tokens": 49000, "cache_creation_input_tokens": 0}, "content": [{"type": "tool_use", "id": "tu1", "name": "Read", "input": {"file_path": "/tmp/rules/parallel-worker.md"}}]}},
                {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "tu1", "content": "R" * 4000}]}},
                {"type": "user", "message": {"content": "U" * 16000}},
                {"type": "assistant", "message": {"usage": {"input_tokens": 2000, "cache_read_input_tokens": 98000, "cache_creation_input_tokens": 0}, "content": [{"type": "text", "text": "T" * 8000}]}},
            ]
            transcript.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")
            payload = root / "statusline.json"
            payload.write_text(json.dumps({
                "session_id": "ses",
                "transcript_path": str(transcript),
                "context_window": {
                    "context_window_size": 1_000_000,
                    "current_usage": {"input_tokens": 2000, "cache_read_input_tokens": 98000, "cache_creation_input_tokens": 0},
                },
            }), encoding="utf-8")

            cfg = {"sources": {"statusline": {"payload": str(payload)}, "context": {"enabled": True}}}
            res = read_context(cfg, home=root)
            self.assertEqual(res["state"], "ready")
            self.assertEqual(res["harness"], "claude")
            self.assertEqual(res["compactions"], 1)
            self.assertEqual(res["active_tokens"], 100_000)
            self.assertEqual(res["window_size"], 1_000_000)
            self.assertEqual(res["used_percent"], 10)
            by_id = {c["id"]: c for c in res["categories"]}
            self.assertEqual(by_id["skills"]["count_label"], "3")
            self.assertTrue(any(i["name"] == "parallel-worker.md" for i in by_id["rules"]["items"]))

    def test_opencode_sqlite_and_agy_transcript(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rule_file = root / "global.md"
            rule_file.write_text("Rule body " * 200, encoding="utf-8")
            oc_cfg = root / "opencode.jsonc"
            oc_cfg.write_text(json.dumps({
                "instructions": [str(rule_file)],
                "mcp": {"servers": {"mcp-broker": {"command": ["broker"]}}},
                "plugin": ["shared-guards"],
            }), encoding="utf-8")

            db_path = root / "opencode.db"
            con = sqlite3.connect(db_path)
            con.execute("CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, time_updated INT)")
            con.execute("CREATE TABLE session_message (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("CREATE TABLE session_part (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("INSERT INTO session_v2 VALUES ('s1', NULL, ?, 100)", (str(root),))
            con.execute("INSERT INTO session_message VALUES ('m1', 's1', ?, 10)", (json.dumps({"role": "user"}),))
            con.execute("INSERT INTO session_message VALUES ('m2', 's1', ?, 20)", (json.dumps({"role": "assistant", "tokens": {"input": 5000, "cache": {"read": 145000, "write": 0}}}),))
            con.execute("INSERT INTO session_part VALUES ('p1', 's1', ?, 12)", (json.dumps({"type": "tool", "tool": "read_file", "state": {"input": {"Path": "/tmp/skills/test-skill/SKILL.md"}, "output": "X" * 5000}}),))
            con.execute("INSERT INTO session_part VALUES ('p2', 's1', ?, 18)", (json.dumps({"type": "text", "text": "Y" * 20000}),))
            con.commit()
            con.close()

            res = read_opencode_context(
                opencode_db=db_path,
                opencode_config=oc_cfg,
                session_id="s1",
                cwd=root,
                window_size=1_000_000,
                home=root,
            )
            self.assertEqual(res["state"], "ready")
            self.assertEqual(res["harness"], "opencode")
            self.assertEqual(res["active_tokens"], 150_000)
            by_id = {c["id"]: c for c in res["categories"]}
            self.assertTrue(any(i["name"] == "test-skill" for i in by_id["skills"]["items"]))

            # AGY native transcript with [COMPACT:DONE] reset.
            agy_log = root / "transcript.jsonl"
            agy_rows = [
                {"type": "USER_INPUT", "text": "old " * 500},
                {"type": "USER_INPUT", "text": "[COMPACT:DONE] compacted"},
                {"type": "SYSTEM_MESSAGE", "text": "<context-autoload>LOAD SKILL</context-autoload>" + "Z" * 2000},
                {"type": "GENERIC", "Path": "/tmp/rules/branch-audit.md", "out": "R" * 4000},
                {"type": "PLANNER_RESPONSE", "text": "A" * 16000},
            ]
            agy_log.write_text("\n".join(json.dumps(r) for r in agy_rows) + "\n", encoding="utf-8")
            agy_res = read_opencode_context(
                opencode_config=oc_cfg,
                agy_transcript=agy_log,
                session_id="agy-1",
                cwd=root,
                active_tokens=180_000,
                window_size=1_000_000,
                home=root,
            )
            self.assertEqual(agy_res["harness"], "antigravity")
            self.assertEqual(agy_res["compactions"], 1)
            agy_cats = {c["id"]: c for c in agy_res["categories"]}
            self.assertTrue(any(i["name"] == "branch-audit.md" for i in agy_cats["rules"]["items"]))

    def test_build_actionable_warnings_filters_builtin_skill_noise(self) -> None:
        context = {
            "state": "ready",
            "rot_score": 45,
            "used_percent": 82,
            "drifted": [
                {"category": "rules", "name": "parallel-worker.md", "path": "~/rules/parallel-worker.md", "pos_pct": 33, "turn": 4, "tokens": 5000},
            ],
        }
        skills = {
            "items": [
                {"name": "imagegen", "scope": "builtin", "verdict": "flagged", "issue": "HIGH: prompt"},
                {"name": "my-skill", "scope": "own", "verdict": "flagged", "target": "~/skills/my-skill", "issue": "HIGH: shell injection"},
            ]
        }
        errors = [{"source": "prs", "reason": "gh auth expired"}]
        alerts = build_actionable_warnings(errors=errors, context=context, skills=skills)
        ids = [a["id"] for a in alerts]
        self.assertIn("context:drift", ids)
        self.assertIn("context:compact", ids)
        self.assertIn("skill:my-skill", ids)
        self.assertNotIn("skill:imagegen", ids)
        self.assertTrue(any(wid.startswith("source:prs:") for wid in ids))

    def test_explicit_session_id_never_substitutes_other_session_and_ignores_error_reread(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proj = root / ".claude" / "projects" / "demo"
            proj.mkdir(parents=True)
            other = proj / "other-ses.jsonl"
            other.write_text(json.dumps({"type": "user", "message": {"content": "hello"}}) + "\n", encoding="utf-8")
            payload = root / "statusline.json"
            payload.write_text(json.dumps({
                "session_id": "other-ses",
                "transcript_path": str(other),
                "context_window": {"context_window_size": 1_000_000, "current_usage": {"input_tokens": 50000}},
            }), encoding="utf-8")
            cfg = {"sources": {"statusline": {"payload": str(payload)}, "context": {"enabled": True}}}
            # Requesting a different session_id must NOT fall back to other-ses
            miss = read_context(cfg, home=root, session_id="missing-ses")
            self.assertEqual(miss["state"], "unavailable")
            self.assertIsNone(miss["active_tokens"])

            # Failed tool_result (is_error=True) must NOT move a Valley rule into Recency
            own = proj / "own-ses.jsonl"
            rows = [
                {"type": "attachment", "attachment": {"type": "prompt_snapshot", "systemPrompt": "S" * 10000}},
                {"type": "assistant", "message": {"usage": {"input_tokens": 100000}, "content": [{"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "/tmp/rules/core.md"}}]}},
                {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "R" * 6000}]}},
                {"type": "user", "message": {"content": "chat " * 8000}},
                {"type": "assistant", "message": {"usage": {"input_tokens": 120000}, "content": [{"type": "tool_use", "id": "t2", "name": "Read", "input": {"file_path": "/tmp/rules/core.md"}}]}},
                {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t2", "is_error": True, "content": "permission denied"}]}},
            ]
            own.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
            res = read_context(cfg, home=root, session_id="own-ses")
            self.assertEqual(res["state"], "ready")
            self.assertTrue(any(d["name"] == "core.md" for d in res["drifted"]))

    def test_invalid_session_id_placeholder_payload_write_tool_and_discovery_error(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            proj = home / ".claude" / "projects" / "demo"
            proj.mkdir(parents=True)
            ownses = proj / "ownses.jsonl"
            ownses.write_text(json.dumps({"type": "user", "message": {"content": "hello"}}) + "\n", encoding="utf-8")
            cfg = {"providers": [{"kind": "claude", "home": str(home / ".claude")}]}

            # Invalid session_id with slash must never rewrite to ownses.jsonl.
            bad = read_context(cfg, home=home, session_id="own/ses")
            self.assertEqual(bad["state"], "unavailable")

            # Per-session {session} payload resolves window_size and enforces transcript stem ownership.
            good_jsonl = proj / "ses-ok.jsonl"
            lines = [
                {"type": "attachment", "attachment": {"type": "instructions", "filePath": str(home / "AGENTS.md"), "content": "x" * 2000}},
                {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "r1", "name": "Read", "input": {"file_path": str(home / "rules/guard.md")}}]}},
                {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "r1", "content": "rule " * 400}]}},
                *[{"type": "user", "message": {"content": f"turn {i} " + ("z" * 1600)}} for i in range(6)],
                {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "w1", "name": "Write", "input": {"file_path": str(home / "rules/guard.md")}}]}},
                {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "w1", "content": "wrote file"}]}},
            ]
            good_jsonl.write_text("\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8")
            payload_dir = home / ".claude" / "payloads"
            payload_dir.mkdir(parents=True)
            (payload_dir / "ses-ok.json").write_text(json.dumps({
                "session_id": "ses-ok",
                "transcript_path": str(good_jsonl),
                "context_window": {"context_window_size": 250_000},
            }), encoding="utf-8")
            cfg_ph = {
                "providers": [{"kind": "claude", "home": str(home / ".claude")}],
                "sources": {"statusline": {"payload": str(payload_dir / "{session}.json")}},
            }
            res = read_context(cfg_ph, home=home, session_id="ses-ok")
            self.assertEqual(res["state"], "ready")
            self.assertEqual(res["window_size"], 250_000)
            # A Write tool targeting guard.md must not clear Valley drift.
            self.assertTrue(any(d["name"] == "guard.md" for d in res["drifted"]))

            # Mismatched transcript_path stem in payload must be ignored.
            (payload_dir / "ses-mismatch.json").write_text(json.dumps({
                "session_id": "ses-mismatch",
                "transcript_path": str(ownses),
            }), encoding="utf-8")
            mm = read_context(cfg_ph, home=home, session_id="ses-mismatch")
            self.assertEqual(mm["state"], "unavailable")

            # ID-less statusline payload must not open arbitrary transcript_path.
            (payload_dir / "idless.json").write_text(json.dumps({
                "transcript_path": str(ownses),
            }), encoding="utf-8")
            idless_cfg = {
                "providers": [{"kind": "claude", "home": str(home / "empty-home")}],
                "sources": {"statusline": {"payload": str(payload_dir / "idless.json")}},
            }
            idless_res = read_context(idless_cfg, home=home)
            self.assertEqual(idless_res["state"], "empty")

            # Unreadable projects directory surfaces state=failed on POSIX hosts.
            if os.name == "posix" and os.geteuid() != 0:
                unreadable_home = home / "locked"
                locked_projects = unreadable_home / ".claude" / "projects"
                locked_projects.mkdir(parents=True)
                locked_projects.chmod(0o000)
                try:
                    failed = read_context({"providers": [{"kind": "claude", "home": str(unreadable_home / ".claude")}]}, home=home, session_id="ses-x")
                    self.assertEqual(failed["state"], "failed")
                    self.assertTrue(failed["errors"])
                finally:
                    locked_projects.chmod(0o700)


if __name__ == "__main__":
    unittest.main()
