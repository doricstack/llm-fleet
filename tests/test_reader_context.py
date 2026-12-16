"""Tests for plugins/llm-fleet/readers/context.py (CC + OC + AGY + Codex realtime context, session age & warnings)."""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

PLUGIN_ROOT = Path(__file__).resolve().parents[1] / "plugins" / "llm-fleet"
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

from readers.context import (
    SESSION_AGE_CRIT_BYTES,
    SESSION_AGE_CRIT_COMPACTIONS,
    SESSION_AGE_CRIT_TURNS,
    SESSION_AGE_WARN_BYTES,
    SESSION_AGE_WARN_COMPACTIONS,
    SESSION_AGE_WARN_TURNS,
    TINY_CTX_GUARD,
    _PARSE_CACHE,
    _format_transcript_size,
    _parse_epoch_seconds,
    build_actionable_warnings,
    cap_primacy,
    classify_session_age,
    compute_valley,
    compute_zone_and_q,
    distance_to_next_zone,
    primacy_fallback,
    read_codex_context,
    read_context,
    read_opencode_context,
    recency_buffer,
    summarize_context,
)
from readers import context as context_mod
from readers.snapshot import read_snapshot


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

        # Re-reading both drifted items in Recency clears Valley drift and drops Rot
        # from drift-dominated (65) down to canonical recall-based rot (100 - recall_pct).
        # At 210k/1M the session is in DRIFT (valley 110k, 52% of active ctx), so it must
        # NOT display misleading ROT 0%.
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
        self.assertEqual(res2["rot_zone"], "DRIFT")
        self.assertEqual(res2["rot_score"], 100 - res2["recall_pct"])
        self.assertLess(res2["rot_score"], res["rot_score"])
        self.assertEqual(res2["rot_level"], "warning")

        # In a SAFE window (120k/1M -> valley 20k, 16%), clearing drift returns rot_level=ok.
        res_safe = summarize_context(
            refreshed,
            harness="claude",
            session_id="ses-1",
            active_tokens=120_000,
            window_size=1_000_000,
            turns=8,
            compactions=0,
            skill_index_count=105,
        )
        self.assertEqual(res_safe["drifted"], [])
        self.assertEqual(res_safe["rot_zone"], "SAFE")
        self.assertEqual(res_safe["rot_level"], "ok")
        self.assertGreaterEqual(res_safe["recall_pct"], 85)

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
            res = read_context(cfg, home=root, session_id="ses")
            self.assertEqual(res["state"], "ready")
            self.assertIsNone(res["warm"])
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

    def test_canonical_rot_engine_matches_statusline_core_math(self) -> None:
        # Pure helper parity with statusline_core dynamic-percentage math.
        self.assertEqual(recency_buffer(1_000_000), 50_000)
        self.assertEqual(recency_buffer(200_000), 10_000)
        self.assertEqual(primacy_fallback(1_000_000), 50_000)
        self.assertEqual(cap_primacy(500_000, 1_000_000, 1_000_000), 150_000)
        self.assertEqual(cap_primacy(50_000, 10_000, 1_000_000), 7_000)
        self.assertEqual(compute_valley(790_000, 56_700, 1_000_000), 683_300)
        self.assertEqual(compute_zone_and_q(0, 500, 1_000_000), ("SAFE", 99))
        # Boundary at TINY_CTX_GUARD (1000) stays SAFE even with high valley ratio.
        self.assertEqual(compute_zone_and_q(900, TINY_CTX_GUARD, 1_000_000), ("SAFE", 99))
        self.assertEqual(compute_zone_and_q(900, TINY_CTX_GUARD + 1, 1_000_000)[0], "CRIT")
        # Exact percentage threshold boundaries (40%, 60%, 80%) flip into the higher zone.
        self.assertEqual(compute_zone_and_q(40_000, 100_000, 1_000_000)[0], "DRIFT")
        self.assertEqual(compute_zone_and_q(60_000, 100_000, 1_000_000)[0], "DECAY")
        self.assertEqual(compute_zone_and_q(80_000, 100_000, 1_000_000)[0], "CRIT")

        base_ev = [{"category": "chat", "name": "Chat", "bytes": 4000, "turn": 1, "startup": False, "guidance": False}]

        # SAFE: 150k / 1M -> primacy 50k, recency 50k, valley 50k (33% < 40%, 50k < 100k).
        safe = summarize_context(base_ev, harness="claude", session_id="s-safe", active_tokens=150_000, window_size=1_000_000, turns=10)
        self.assertEqual(safe["rot_zone"], "SAFE")
        self.assertEqual(safe["primacy_tokens"], 50_000)
        self.assertEqual(safe["recency_tokens"], 50_000)
        self.assertEqual(safe["valley_tokens"], 50_000)
        self.assertEqual(safe["next_zone"], "DRIFT")
        self.assertEqual(safe["next_delta"], 10_000)
        self.assertEqual(safe["valley_growth"], 5_000)
        self.assertEqual(safe["turns_to_next"], 2)
        self.assertEqual(safe["rot_level"], "ok")

        # DRIFT: 220k / 1M -> valley 120k (54% of 220k) -> DRIFT, warning, non-zero rot_score.
        drift = summarize_context(base_ev, harness="claude", session_id="s-drift", active_tokens=220_000, window_size=1_000_000, turns=12)
        self.assertEqual(drift["rot_zone"], "DRIFT")
        self.assertTrue(70 <= drift["recall_pct"] <= 84)
        self.assertEqual(drift["rot_score"], 100 - drift["recall_pct"])
        self.assertEqual(drift["rot_level"], "warning")
        self.assertEqual(drift["next_zone"], "DECAY")

        # DECAY: 450k / 1M -> valley 350k -> DECAY, error.
        decay = summarize_context(base_ev, harness="claude", session_id="s-decay", active_tokens=450_000, window_size=1_000_000, turns=20)
        self.assertEqual(decay["rot_zone"], "DECAY")
        self.assertTrue(50 <= decay["recall_pct"] <= 69)
        self.assertEqual(decay["rot_level"], "error")
        self.assertEqual(decay["next_zone"], "CRIT")

        # CRIT: 750k / 1M -> valley 650k >= 600k -> CRIT, error, next_zone=None.
        crit = summarize_context(base_ev, harness="claude", session_id="s-crit", active_tokens=750_000, window_size=1_000_000, turns=30)
        self.assertEqual(crit["rot_zone"], "CRIT")
        self.assertTrue(20 <= crit["recall_pct"] <= 49)
        self.assertEqual(crit["rot_level"], "error")
        self.assertIsNone(crit["next_zone"])
        self.assertIsNone(crit["next_delta"])
        self.assertIsNone(crit["turns_to_next"])

        # Measured primacy_tokens is capped by cap_primacy (15% of max_ctx).
        capped = summarize_context(base_ev, harness="claude", session_id="s-cap", active_tokens=500_000, window_size=1_000_000, turns=10, primacy_tokens=400_000)
        self.assertEqual(capped["primacy_tokens"], 150_000)
        self.assertEqual(capped["valley_tokens"], 300_000)
        self.assertEqual(distance_to_next_zone(650_000, 750_000, 1_000_000), (None, None))

    def test_agy_live_tokens_override_stale_db_tokens_and_preserve_cache_warmth(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "opencode.db"
            con = sqlite3.connect(db_path)
            con.execute("CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, time_updated INT)")
            con.execute("CREATE TABLE session_message (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("CREATE TABLE session_part (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("INSERT INTO session_v2 VALUES ('agy-live', NULL, ?, 1790000000000)", (str(root),))
            con.execute(
                "INSERT INTO session_message VALUES ('m1', 'agy-live', ?, 1790000000000)",
                (json.dumps({"role": "assistant", "tokens": {"input": 20_000, "cache": {"read": 80_000, "write": 0}}}),),
            )
            con.commit()
            con.close()

            agy_log = root / "transcript.jsonl"
            now_epoch = 1_790_000_500.0
            agy_rows = [
                {"type": "USER_INPUT", "text": "hello"},
                {
                    "type": "PLANNER_RESPONSE",
                    "input_tokens": 10_000,
                    "cache_read_tokens": 240_000,
                    "created_at": now_epoch - 60.0,
                    "text": "working",
                },
            ]
            agy_log.write_text("\n".join(json.dumps(r) for r in agy_rows) + "\n", encoding="utf-8")

            # Live AGY transcript.jsonl (250k, 96% cache hit, warm) must override stale 100k db_tokens & caller active_tokens.
            res = read_opencode_context(
                opencode_db=db_path,
                agy_transcript=agy_log,
                session_id="agy-live",
                cwd=root,
                active_tokens=100_000,
                window_size=1_000_000,
                home=root,
                now=now_epoch,
            )
            self.assertEqual(res["harness"], "antigravity")
            self.assertEqual(res["active_tokens"], 250_000)
            self.assertEqual(res["cache_hit_pct"], 96)
            self.assertTrue(res["warm"])
            # 250k / 1M -> primacy 50k, recency 50k, valley 150k (60% of 250k) -> DECAY boundary.
            self.assertEqual(res["rot_zone"], "DECAY")

            # When latest AGY timestamp is older than 300s, warm becomes False.
            cold = read_opencode_context(
                opencode_db=db_path,
                agy_transcript=agy_log,
                session_id="agy-live",
                cwd=root,
                window_size=1_000_000,
                home=root,
                now=now_epoch + 400.0,
            )
            self.assertFalse(cold["warm"])

            # When AGY transcript has no usage tokens, fall back to opencode.db db_tokens.
            agy_empty_usage = root / "transcript-no-usage.jsonl"
            agy_empty_usage.write_text(json.dumps({"type": "USER_INPUT", "text": "hi"}) + "\n", encoding="utf-8")
            fallback = read_opencode_context(
                opencode_db=db_path,
                agy_transcript=agy_empty_usage,
                session_id="agy-live",
                cwd=root,
                window_size=1_000_000,
                home=root,
                now=1_790_000_050.0,
            )
            self.assertEqual(fallback["active_tokens"], 100_000)
            self.assertEqual(fallback["cache_hit_pct"], 80)
            self.assertTrue(fallback["warm"])

    def test_opencode_post_compaction_turns_cache_warm_and_just_compacted(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "opencode.db"
            base_ms = 1_790_000_000_000
            con = sqlite3.connect(db_path)
            con.execute("CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, time_updated INT)")
            con.execute("CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, data TEXT, time_created INT, time_updated INT)")
            con.execute("CREATE TABLE session_part (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("INSERT INTO session_v2 VALUES ('oc-c1', NULL, ?, ?)", (str(root), base_ms + 30_000))
            # Pre-compaction turns and usage (220k).
            con.execute("INSERT INTO session_message VALUES ('m1', 'oc-c1', 'user', ?, ?, ?)", (json.dumps({"role": "user"}), base_ms + 1_000, base_ms + 1_000))
            con.execute("INSERT INTO session_message VALUES ('m2', 'oc-c1', 'user', ?, ?, ?)", (json.dumps({"role": "user"}), base_ms + 2_000, base_ms + 2_000))
            con.execute(
                "INSERT INTO session_message VALUES ('m3', 'oc-c1', 'assistant', ?, ?, ?)",
                (json.dumps({"role": "assistant", "tokens": {"input": 20_000, "cache": {"read": 200_000, "write": 0}}}), base_ms + 3_000, base_ms + 3_000),
            )
            # Completed compaction boundary.
            con.execute(
                "INSERT INTO session_message VALUES ('m4', 'oc-c1', 'compaction', ?, ?, ?)",
                (json.dumps({"type": "compaction", "status": "completed"}), base_ms + 10_000, base_ms + 10_000),
            )
            con.commit()

            # Immediately after compaction (no post-compaction assistant usage yet).
            just_after = read_opencode_context(
                opencode_db=db_path,
                session_id="oc-c1",
                cwd=root,
                window_size=1_000_000,
                home=root,
                now=(base_ms + 15_000) / 1000.0,
            )
            self.assertEqual(just_after["compactions"], 1)
            self.assertEqual(just_after["turns"], 0)
            self.assertTrue(just_after["just_compacted"])
            self.assertEqual(just_after["pre_compact_tokens"], 220_000)

            # After a post-compaction user turn + assistant usage.
            con.execute("INSERT INTO session_message VALUES ('m5', 'oc-c1', 'user', ?, ?, ?)", (json.dumps({"role": "user"}), base_ms + 20_000, base_ms + 20_000))
            con.execute(
                "INSERT INTO session_message VALUES ('m6', 'oc-c1', 'assistant', ?, ?, ?)",
                (json.dumps({"role": "assistant", "tokens": {"input": 10_000, "cache": {"read": 90_000, "write": 0}}}), base_ms + 25_000, base_ms + 25_000),
            )
            con.commit()
            con.close()

            after_turn = read_opencode_context(
                opencode_db=db_path,
                session_id="oc-c1",
                cwd=root,
                window_size=1_000_000,
                home=root,
                now=(base_ms + 40_000) / 1000.0,
            )
            self.assertEqual(after_turn["compactions"], 1)
            self.assertEqual(after_turn["turns"], 1)
            self.assertFalse(after_turn["just_compacted"])
            self.assertEqual(after_turn["pre_compact_tokens"], 0)
            self.assertEqual(after_turn["active_tokens"], 100_000)
            self.assertEqual(after_turn["cache_hit_pct"], 90)
            self.assertTrue(after_turn["warm"])

            # Cold cache when >300s have elapsed since latest usage.
            cold_turn = read_opencode_context(
                opencode_db=db_path,
                session_id="oc-c1",
                cwd=root,
                window_size=1_000_000,
                home=root,
                now=(base_ms + 400_000) / 1000.0,
            )
            self.assertFalse(cold_turn["warm"])

    def test_strict_session_isolation_opencode_and_claude(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "opencode.db"
            con = sqlite3.connect(db_path)
            con.execute("CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, time_updated INT)")
            con.execute("CREATE TABLE session_message (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("CREATE TABLE session_part (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("INSERT INTO session_v2 VALUES ('other-ses', NULL, ?, 100)", (str(root),))
            con.execute("INSERT INTO session_message VALUES ('m1', 'other-ses', ?, 10)", (json.dumps({"role": "user"}),))
            con.commit()
            con.close()

            for bad_sid in ("", "   ", "{session}", "placeholder", "unknown", "none"):
                res = read_opencode_context(opencode_db=db_path, session_id=bad_sid, cwd=root, home=root)
                self.assertEqual(res["state"], "empty", f"bad_sid={bad_sid!r}")
                self.assertEqual(res["session_id"], "")

            # Claude read_context with no statusline payload and empty/placeholder session_id
            # must NOT steal another project's JSONL unless allow_latest_fallback=True.
            proj = root / ".claude" / "projects" / "other-proj"
            proj.mkdir(parents=True)
            other_jsonl = proj / "other-cc.jsonl"
            other_jsonl.write_text(json.dumps({"type": "user", "message": {"content": "secret"}}) + "\n", encoding="utf-8")
            cfg = {"providers": [{"kind": "claude", "home": str(root / ".claude")}]}

            iso_empty = read_context(cfg, home=root, session_id="")
            self.assertEqual(iso_empty["state"], "empty")
            self.assertEqual(iso_empty["session_id"], "")

            iso_ph = read_context(cfg, home=root, session_id="{session}")
            self.assertEqual(iso_ph["state"], "empty")
            self.assertEqual(iso_ph["session_id"], "")

            opt_in = read_context(cfg, home=root, session_id="", allow_latest_fallback=True)
            self.assertEqual(opt_in["state"], "ready")
            self.assertEqual(opt_in["session_id"], "other-cc")

    def test_actionable_warnings_emits_compact_for_decay_and_crit(self) -> None:
        for zone, recall in (("DECAY", 61), ("CRIT", 35)):
            ctx = {
                "state": "ready",
                "rot_zone": zone,
                "recall_pct": recall,
                "rot_score": 100 - recall,
                "used_percent": 48,
                "drifted": [],
            }
            alerts = build_actionable_warnings(context=ctx)
            compact = [a for a in alerts if a["id"] == "context:compact"]
            self.assertEqual(len(compact), 1, f"zone={zone}")
            self.assertEqual(compact[0]["level"], "error")
            self.assertIn(zone, compact[0]["title"])

    def test_parse_epoch_seconds_handles_overflow_and_naive_iso_as_utc(self) -> None:
        # Huge integers and overflowing numeric strings must never raise OverflowError.
        self.assertIsNone(_parse_epoch_seconds(10 ** 400))
        self.assertIsNone(_parse_epoch_seconds(-(10 ** 400)))
        self.assertIsNone(_parse_epoch_seconds("1e400"))
        self.assertIsNone(_parse_epoch_seconds(float("inf")))
        self.assertIsNone(_parse_epoch_seconds(float("nan")))

        # Naive ISO timestamps must always be interpreted as UTC, independent of host local TZ.
        expected_utc = datetime(2026, 12, 15, 20, 0, 0, tzinfo=timezone.utc).timestamp()
        self.assertEqual(_parse_epoch_seconds("2026-12-15T20:00:00"), expected_utc)
        self.assertEqual(_parse_epoch_seconds("2026-12-15T20:00:00Z"), expected_utc)

        # An overflowing integer timestamp inside a JSONL record must not crash read_context.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proj = root / ".claude" / "projects" / "demo"
            proj.mkdir(parents=True)
            jsonl = proj / "ses-bigts.jsonl"
            records = [
                {
                    "type": "assistant",
                    "timestamp": 10 ** 400,
                    "message": {
                        "usage": {"input_tokens": 5000, "cache_read_input_tokens": 95000, "cache_creation_input_tokens": 0},
                        "content": [{"type": "text", "text": "hello"}],
                    },
                },
            ]
            jsonl.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")
            cfg = {"providers": [{"kind": "claude", "home": str(root / ".claude")}]}
            res = read_context(cfg, home=root, session_id="ses-bigts")
            self.assertEqual(res["state"], "ready")
            self.assertEqual(res["active_tokens"], 100_000)
            self.assertIsNone(res["warm"])

    def test_empty_unavailable_disabled_failed_honesty_contract(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg_disabled = {"sources": {"context": {"enabled": False}}}
            disabled = read_context(cfg_disabled, home=root, session_id="ses-1")
            self.assertEqual(disabled["state"], "disabled")
            self.assertIsNone(disabled["rot_zone"])
            self.assertIsNone(disabled["recall_pct"])
            self.assertIsNone(disabled["warm"])

            cfg_empty = {"providers": [{"kind": "claude", "home": str(root / ".claude")}]}
            empty = read_context(cfg_empty, home=root, session_id="")
            self.assertEqual(empty["state"], "empty")
            self.assertIsNone(empty["rot_zone"])
            self.assertIsNone(empty["recall_pct"])
            self.assertIsNone(empty["warm"])

            unavail = read_context(cfg_empty, home=root, session_id="missing-ses")
            self.assertEqual(unavail["state"], "unavailable")
            self.assertIsNone(unavail["rot_zone"])
            self.assertIsNone(unavail["recall_pct"])
            self.assertIsNone(unavail["warm"])

            # Failed opencode DB read also emits None for rot_zone, recall_pct, warm.
            bad_db = root / "corrupt.db"
            bad_db.write_text("not a sqlite database", encoding="utf-8")
            failed = read_opencode_context(opencode_db=bad_db, session_id="oc-fail", home=root)
            self.assertEqual(failed["state"], "failed")
            self.assertIsNone(failed["rot_zone"])
            self.assertIsNone(failed["recall_pct"])
            self.assertIsNone(failed["warm"])

            # summarize_context without an observed warm boolean emits warm=None.
            ev = [{"category": "chat", "name": "Chat", "bytes": 4000, "turn": 1, "startup": False, "guidance": False}]
            ready = summarize_context(ev, harness="claude", session_id="s-nowarm", active_tokens=50_000, window_size=1_000_000, turns=2)
            self.assertEqual(ready["state"], "ready")
            self.assertIsNone(ready["warm"])

    def test_strict_isolation_blocks_shared_statusline_payload_when_session_empty(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proj = root / ".claude" / "projects" / "other-proj"
            proj.mkdir(parents=True)
            other_jsonl = proj / "other-ses.jsonl"
            other_jsonl.write_text(
                json.dumps({"type": "user", "message": {"content": "private context"}}) + "\n",
                encoding="utf-8",
            )
            shared_payload = root / ".claude" / "statusline-last-stdin.json"
            shared_payload.write_text(
                json.dumps({
                    "session_id": "other-ses",
                    "transcript_path": str(other_jsonl),
                    "context_window": {
                        "context_window_size": 1_000_000,
                        "current_usage": {"input_tokens": 40_000, "cache_read_input_tokens": 60_000},
                    },
                }),
                encoding="utf-8",
            )
            cfg = {
                "providers": [{"kind": "claude", "home": str(root / ".claude")}],
                "sources": {"statusline": {"payload": str(shared_payload)}, "context": {"enabled": True}},
            }

            # Strict isolation (default allow_latest_fallback=False): empty session_id must NOT adopt
            # a shared cross-session statusline payload.
            isolated = read_context(cfg, home=root, session_id="")
            self.assertEqual(isolated["state"], "empty")
            self.assertEqual(isolated["session_id"], "")
            self.assertIsNone(isolated["active_tokens"])
            self.assertIsNone(isolated["rot_zone"])
            self.assertIsNone(isolated["recall_pct"])
            self.assertIsNone(isolated["warm"])

            # Explicit matching session_id adopts its own payload cleanly.
            matched = read_context(cfg, home=root, session_id="other-ses")
            self.assertEqual(matched["state"], "ready")
            self.assertEqual(matched["session_id"], "other-ses")
            self.assertEqual(matched["active_tokens"], 100_000)

            # Opt-in allow_latest_fallback=True still allows adopting a valid shared payload.
            opted = read_context(cfg, home=root, session_id="", allow_latest_fallback=True)
            self.assertEqual(opted["state"], "ready")
            self.assertEqual(opted["session_id"], "other-ses")

    def test_agy_caller_active_tokens_fallback_does_not_mix_db_cache_metrics(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "opencode.db"
            con = sqlite3.connect(db_path)
            con.execute("CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, time_updated INT)")
            con.execute("CREATE TABLE session_message (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("CREATE TABLE session_part (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("INSERT INTO session_v2 VALUES ('agy-mix', NULL, ?, 1790000000000)", (str(root),))
            con.execute(
                "INSERT INTO session_message VALUES ('m1', 'agy-mix', ?, 1790000000000)",
                (json.dumps({"role": "assistant", "tokens": {"input": 10_000, "cache": {"read": 90_000, "write": 0}}}),),
            )
            con.commit()
            con.close()

            # AGY transcript with no usage tokens + caller-supplied active_tokens must NOT pull
            # cache_hit_pct (90%) or latest_usage_ts (warm=True) from the separate opencode.db reading.
            agy_no_usage = root / "transcript.jsonl"
            agy_no_usage.write_text(json.dumps({"type": "USER_INPUT", "text": "hello"}) + "\n", encoding="utf-8")
            res = read_opencode_context(
                opencode_db=db_path,
                agy_transcript=agy_no_usage,
                session_id="agy-mix",
                cwd=root,
                active_tokens=180_000,
                window_size=1_000_000,
                home=root,
                now=1_790_000_050.0,
            )
            self.assertEqual(res["harness"], "antigravity")
            self.assertEqual(res["active_tokens"], 180_000)
            self.assertIsNone(res["cache_hit_pct"])
            self.assertIsNone(res["warm"])

            # AGY transcript with no usage, no caller active_tokens, and missing opencode_db must not raise UnboundLocalError.
            res_nodb = read_opencode_context(
                opencode_db=root / "missing.db",
                agy_transcript=agy_no_usage,
                session_id="agy-mix",
                cwd=root,
                window_size=1_000_000,
                home=root,
                now=1_790_000_050.0,
            )
            self.assertEqual(res_nodb["harness"], "antigravity")
            self.assertIsNone(res_nodb["warm"])
            self.assertIsNone(res_nodb["cache_hit_pct"])

    def test_opencode_skill_tool_uses_real_skill_name_and_directory_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skill_dir = root / ".claude" / "skills" / "launchd-jobs"
            skill_dir.mkdir(parents=True)
            skill_md = skill_dir / "SKILL.md"
            skill_md.write_text("# Launchd Jobs\n", encoding="utf-8")

            db_path = root / "opencode.db"
            con = sqlite3.connect(db_path)
            con.execute("CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, time_updated INT)")
            con.execute("CREATE TABLE session_message (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("CREATE TABLE session_part (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            con.execute("INSERT INTO session_v2 VALUES ('oc-skill', NULL, ?, 1790000000000)", (str(root),))
            con.execute(
                "INSERT INTO session_message VALUES ('m1', 'oc-skill', ?, 1790000000000)",
                (json.dumps({"role": "assistant", "tokens": {"input": 40_000, "cache": {"read": 10_000, "write": 0}}}),),
            )
            con.execute(
                "INSERT INTO session_part VALUES ('p1', 'oc-skill', ?, 1790000000100)",
                (json.dumps({
                    "type": "tool",
                    "tool": None,
                    "name": "skill",
                    "state": {
                        "input": {"id": "fallback-id", "skill": "fallback-skill"},
                        "metadata": {"name": "launchd-jobs", "directory": str(skill_dir)},
                    },
                }),),
            )
            missing_dir = root / ".claude" / "skills" / "no-md-skill"
            missing_dir.mkdir(parents=True)
            con.execute(
                "INSERT INTO session_part VALUES ('p2', 'oc-skill', ?, 1790000000200)",
                (json.dumps({
                    "type": "tool",
                    "tool": "skill",
                    "state": {
                        "input": {"skillName": "named-skill"},
                        "metadata": {"directory": str(missing_dir)},
                    },
                }),),
            )
            con.commit()
            con.close()

            res = read_opencode_context(
                opencode_db=db_path,
                session_id="oc-skill",
                cwd=root,
                window_size=1_000_000,
                home=root,
                now=1_790_000_050.0,
            )
            sk_cat = next(c for c in res["categories"] if c["id"] == "skills")
            names = [it["name"] for it in sk_cat["items"]]
            self.assertIn("launchd-jobs", names)
            self.assertIn("named-skill", names)
            self.assertNotIn("skill", names)
            launchd_item = next(it for it in sk_cat["items"] if it["name"] == "launchd-jobs")
            self.assertEqual(launchd_item["path"].replace("\\", "/"), "~/.claude/skills/launchd-jobs/SKILL.md")
            nomd_item = next(it for it in sk_cat["items"] if it["name"] == "named-skill")
            self.assertEqual(nomd_item["path"].replace("\\", "/"), "~/.claude/skills/no-md-skill")

    def test_classify_session_age_exact_boundaries_and_formatting(self) -> None:
        # Exact threshold constants.
        self.assertEqual(SESSION_AGE_WARN_COMPACTIONS, 8)
        self.assertEqual(SESSION_AGE_CRIT_COMPACTIONS, 12)
        self.assertEqual(SESSION_AGE_WARN_TURNS, 100)
        self.assertEqual(SESSION_AGE_CRIT_TURNS, 150)
        self.assertEqual(SESSION_AGE_WARN_BYTES, 25 * 1024 * 1024)
        self.assertEqual(SESSION_AGE_CRIT_BYTES, 50 * 1024 * 1024)

        # Compaction boundaries: 7 ok, 8 warn, 11 warn, 12 critical.
        self.assertEqual(classify_session_age(7, 99, SESSION_AGE_WARN_BYTES - 1), ("ok", ""))
        sev8, reason8 = classify_session_age(8, 0, 0)
        self.assertEqual(sev8, "warn")
        self.assertEqual(reason8, "8 compactions - consider /handoff + new session")
        sev11, reason11 = classify_session_age(11, 145, 36 * 1024 * 1024)
        self.assertEqual(sev11, "warn")
        self.assertEqual(reason11, "11 compactions \u00b7 145 turns \u00b7 36 MB - consider /handoff + new session")
        sev12, reason12 = classify_session_age(12, 0, 0)
        self.assertEqual(sev12, "critical")
        self.assertEqual(reason12, "12 compactions - recommend /handoff + new session")

        # Turn boundaries: 99 ok, 100 warn, 149 warn, 150 critical.
        self.assertEqual(classify_session_age(0, 99, 0), ("ok", ""))
        sev100, reason100 = classify_session_age(0, 100, 0)
        self.assertEqual(sev100, "warn")
        self.assertEqual(reason100, "100 turns - consider /handoff + new session")
        sev149, _ = classify_session_age(0, 149, 0)
        self.assertEqual(sev149, "warn")
        sev150, reason150 = classify_session_age(0, 150, 0)
        self.assertEqual(sev150, "critical")
        self.assertEqual(reason150, "150 turns - recommend /handoff + new session")

        # Byte boundaries: 25MB-1 ok, 25MB warn, 50MB-1 warn, 50MB critical.
        self.assertEqual(classify_session_age(0, 0, SESSION_AGE_WARN_BYTES - 1), ("ok", ""))
        sev25, reason25 = classify_session_age(0, 0, SESSION_AGE_WARN_BYTES)
        self.assertEqual(sev25, "warn")
        self.assertEqual(reason25, "25 MB - consider /handoff + new session")
        sev49, _ = classify_session_age(0, 0, SESSION_AGE_CRIT_BYTES - 1)
        self.assertEqual(sev49, "warn")
        sev50, reason50 = classify_session_age(0, 0, SESSION_AGE_CRIT_BYTES)
        self.assertEqual(sev50, "critical")
        self.assertEqual(reason50, "50 MB - recommend /handoff + new session")

        # Singular formatting, negative clamping, and sub-10MB / KB / B formatting.
        sev_s, reason_s = classify_session_age(1, 1, SESSION_AGE_WARN_BYTES)
        self.assertEqual(sev_s, "warn")
        self.assertEqual(reason_s, "1 compaction \u00b7 1 turn \u00b7 25 MB - consider /handoff + new session")
        self.assertEqual(classify_session_age(-5, -10, -1), ("ok", ""))
        self.assertEqual(_format_transcript_size(512), "512 B")
        self.assertEqual(_format_transcript_size(2048), "2 KB")
        self.assertEqual(_format_transcript_size(int(1.5 * 1024 * 1024)), "1.5 MB")
        self.assertEqual(_format_transcript_size(10 * 1024 * 1024), "10 MB")

    def test_summarize_context_clamps_total_turns_and_exposes_age_fields(self) -> None:
        events = [{"category": "chat", "name": "User messages", "bytes": 1000, "turn": 5}]
        res = summarize_context(
            events,
            harness="claude",
            session_id="ses-age",
            active_tokens=80_000,
            window_size=1_000_000,
            turns=10,
            total_turns=4,
            compactions=9,
            transcript_bytes=30 * 1024 * 1024,
        )
        self.assertEqual(res["turns"], 10)
        self.assertEqual(res["total_turns"], 10)
        self.assertEqual(res["compactions"], 9)
        self.assertEqual(res["transcript_bytes"], 30 * 1024 * 1024)
        self.assertEqual(res["session_age_severity"], "warn")
        self.assertEqual(res["session_age_reason"], "9 compactions \u00b7 10 turns \u00b7 30 MB - consider /handoff + new session")

        # Default total_turns mirrors turns; empty result carries safe defaults.
        res_default = summarize_context(events, harness="claude", turns=7, total_turns=None)
        self.assertEqual(res_default["total_turns"], 7)
        self.assertEqual(res_default["transcript_bytes"], 0)
        self.assertEqual(res_default["session_age_severity"], "ok")
        self.assertEqual(res_default["session_age_reason"], "")

        empty_res = summarize_context([], harness="claude", active_tokens=None)
        self.assertEqual(empty_res["state"], "empty")
        self.assertEqual(empty_res["total_turns"], 0)
        self.assertEqual(empty_res["transcript_bytes"], 0)
        self.assertEqual(empty_res["session_age_severity"], "ok")
        self.assertEqual(empty_res["session_age_reason"], "")

    def test_claude_jsonl_total_turns_truncation_and_snapshot_exposure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            transcript = root / "ses-long.jsonl"
            records: list[dict[str, object]] = []
            # 8 compactions across 12 pre-last-compact user turns + 3 post-compact turns (15 total).
            for c_idx in range(8):
                if c_idx % 2 == 0:
                    records.append({"type": "user", "message": {"content": f"pre string turn {c_idx} " + ("x" * 120)}})
                else:
                    records.append({
                        "type": "user",
                        "message": {
                            "content": [
                                {"type": "tool_result", "tool_use_id": f"t{c_idx}", "content": "tool out"},
                                {"type": "text", "text": "<system-reminder>hook noise</system-reminder>"},
                                {"type": "text", "text": f"pre list turn {c_idx}"},
                            ]
                        },
                    })
                # Tool-result-only user record must NOT count as a user turn.
                records.append({
                    "type": "user",
                    "message": {"content": [{"type": "tool_result", "tool_use_id": f"tr{c_idx}", "content": "ok"}]},
                })
                records.append({
                    "type": "assistant",
                    "message": {"usage": {"input_tokens": 1000, "cache_read_input_tokens": 9000, "cache_creation_input_tokens": 0}, "content": [{"type": "text", "text": "reply " + ("y" * 80)}]},
                })
                if c_idx < 4:
                    records.append({"type": "user", "message": {"content": f"extra turn {c_idx}"}})
                sub = "microcompact_boundary" if c_idx % 2 else "compact_boundary"
                records.append({"type": "system", "subtype": sub})

            # Post-compaction: 3 real user turns (2 string + 1 list text), 1 tool-result-only,
            # and a mid-session hook_success attachment that lands in the truncated tail.
            records.append({"type": "user", "message": {"content": "post turn 1 " + ("p" * 160)}})
            records.append({"type": "user", "message": {"content": [{"type": "text", "text": "post turn 2 " + ("q" * 120)}]}})
            records.append({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "tp", "content": "res"}]}})
            records.append({"type": "attachment", "attachment": {"type": "hook_success", "hookName": "SessionStart:mid", "detail": "d" * 40}})
            records.append({"type": "user", "message": {"content": "post turn 3"}})
            records.append({
                "type": "assistant",
                "message": {"usage": {"input_tokens": 2000, "cache_read_input_tokens": 48000, "cache_creation_input_tokens": 0}, "content": [{"type": "text", "text": "final reply"}]},
            })
            # Include a malformed JSON line early in the file to verify prefix resilience.
            raw_lines = ["{not valid json"] + [json.dumps(r) for r in records]
            transcript.write_bytes(("\n".join(raw_lines) + "\n").encode("utf-8"))
            expected_size = transcript.stat().st_size

            payload = root / "statusline.json"
            payload.write_text(json.dumps({
                "session_id": "ses-long",
                "transcript_path": str(transcript),
                "context_window": {"context_window_size": 1_000_000},
            }), encoding="utf-8")
            cfg = {"sources": {"statusline": {"payload": str(payload)}, "context": {"enabled": True}}}

            _PARSE_CACHE.clear()
            full_res = read_context(cfg, home=root, session_id="ses-long")
            self.assertEqual(full_res["state"], "ready")
            self.assertEqual(full_res["turns"], 3)
            self.assertEqual(full_res["total_turns"], 15)
            self.assertEqual(full_res["compactions"], 8)
            self.assertEqual(full_res["transcript_bytes"], expected_size)
            self.assertEqual(full_res["session_age_severity"], "warn")
            self.assertIn("8 compactions", full_res["session_age_reason"])
            self.assertIn("15 turns", full_res["session_age_reason"])

            # Force tail truncation tight enough that the last compaction AND >=1 post-compact
            # turn genuinely sit in the prefix (last_compact_idx < 0, prefix_post_turns > 0).
            trunc_window = 420
            tail_bytes, prefix_end, tail_st = context_mod._read_tail_window(transcript, trunc_window)
            self.assertGreater(prefix_end, 0)
            self.assertEqual(tail_st.st_size, expected_size)
            self.assertNotIn(b"compact_boundary", tail_bytes)
            self.assertIn(b"SessionStart:mid", tail_bytes)

            orig_max = context_mod.MAX_TRANSCRIPT_BYTES
            try:
                context_mod.MAX_TRANSCRIPT_BYTES = trunc_window
                trunc_res = read_context(cfg, home=root, session_id="ses-long")
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()

            self.assertEqual(trunc_res["turns"], full_res["turns"])
            self.assertEqual(trunc_res["total_turns"], full_res["total_turns"])
            self.assertEqual(trunc_res["compactions"], full_res["compactions"])
            self.assertEqual(trunc_res["transcript_bytes"], expected_size)
            self.assertEqual(trunc_res["session_age_severity"], "warn")
            # Mid-session hook in truncated tail must keep non-zero turn (not misclassified as startup turn 0).
            hooks_cat = next(c for c in trunc_res["categories"] if c["id"] == "hooks")
            hook_item = next(it for it in hooks_cat["items"] if it["name"] == "SessionStart:mid")
            self.assertEqual(hook_item["turn"], 2)

            # Verify read_snapshot exposes all 4 new fields on snapshot["context"].
            snap = read_snapshot(cfg, home=root, only=["context"], session_id="ses-long")
            ctx_snap = snap["context"]
            self.assertEqual(ctx_snap["turns"], 3)
            self.assertEqual(ctx_snap["total_turns"], 15)
            self.assertEqual(ctx_snap["compactions"], 8)
            self.assertEqual(ctx_snap["transcript_bytes"], expected_size)
            self.assertEqual(ctx_snap["session_age_severity"], "warn")
            self.assertIn("consider /handoff + new session", ctx_snap["session_age_reason"])

    def test_opencode_sqlite_total_turns_payload_bytes_and_session_age(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "opencode.db"
            con = sqlite3.connect(db_path)
            con.execute("CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, data TEXT, time_created INT, time_updated INT)")
            con.execute("CREATE TABLE session_part (id TEXT, session_id TEXT, data TEXT, time_created INT)")

            expected_msg_bytes = 0
            expected_part_bytes = 0
            ts = 1_790_000_000_000
            # 12 completed compactions with 1 pre-compaction user turn each + 1 failed compaction ignored.
            for idx in range(12):
                u_data = json.dumps({"role": "user", "text": f"pre-{idx}"})
                expected_msg_bytes += len(u_data.encode("utf-8"))
                con.execute("INSERT INTO session_message VALUES (?, 'oc-age', 'user', ?, ?, ?)", (f"u{idx}", u_data, ts, ts))
                ts += 100
                p_data = json.dumps({"type": "text", "text": "P" * 300})
                expected_part_bytes += len(p_data.encode("utf-8"))
                con.execute("INSERT INTO session_part VALUES (?, 'oc-age', ?, ?)", (f"p{idx}", p_data, ts))
                ts += 100
                c_data = json.dumps({"type": "compaction", "status": "completed"})
                expected_msg_bytes += len(c_data.encode("utf-8"))
                con.execute("INSERT INTO session_message VALUES (?, 'oc-age', 'compaction', ?, ?, ?)", (f"c{idx}", c_data, ts, ts))
                ts += 100
            # Failed compaction must not increment compactions or reset post-compaction turns.
            fail_c = json.dumps({"type": "compaction", "status": "failed"})
            expected_msg_bytes += len(fail_c.encode("utf-8"))
            con.execute("INSERT INTO session_message VALUES ('cfail', 'oc-age', 'compaction', ?, ?, ?)", (fail_c, ts, ts))
            ts += 100

            # 2 post-compaction user turns + assistant usage.
            for p_idx in range(2):
                u_post = json.dumps({"role": "user", "text": f"post-{p_idx}"})
                expected_msg_bytes += len(u_post.encode("utf-8"))
                con.execute("INSERT INTO session_message VALUES (?, 'oc-age', 'user', ?, ?, ?)", (f"up{p_idx}", u_post, ts, ts))
                ts += 100
            a_post = json.dumps({"role": "assistant", "tokens": {"input": 5000, "cache": {"read": 45000, "write": 0}}})
            expected_msg_bytes += len(a_post.encode("utf-8"))
            con.execute("INSERT INTO session_message VALUES ('ap', 'oc-age', 'assistant', ?, ?, ?)", (a_post, ts, ts))
            p_post = json.dumps({"type": "text", "text": "Q" * 500})
            expected_part_bytes += len(p_post.encode("utf-8"))
            con.execute("INSERT INTO session_part VALUES ('pp', 'oc-age', ?, ?)", (p_post, ts))
            # SQL NULL payloads in session_message and session_part must be skipped cleanly (no TypeError).
            con.execute("INSERT INTO session_message VALUES ('mnull', 'oc-age', 'user', NULL, ?, ?)", (ts + 10, ts + 10))
            con.execute("INSERT INTO session_part VALUES ('pnull', 'oc-age', NULL, ?)", (ts + 10,))
            con.commit()
            con.close()

            res = read_opencode_context(
                opencode_db=db_path,
                session_id="oc-age",
                cwd=root,
                window_size=1_000_000,
                home=root,
                now=1_790_000_050.0,
            )
            self.assertEqual(res["harness"], "opencode")
            self.assertEqual(res["turns"], 2)
            self.assertEqual(res["total_turns"], 14)
            self.assertEqual(res["compactions"], 12)
            self.assertEqual(res["transcript_bytes"], expected_msg_bytes + expected_part_bytes)
            self.assertEqual(res["session_age_severity"], "critical")
            self.assertIn("12 compactions", res["session_age_reason"])
            self.assertIn("14 turns", res["session_age_reason"])
            self.assertIn("recommend /handoff + new session", res["session_age_reason"])

            # include_parts=False skips session_part byte-sum query completely.
            no_parts = context_mod._read_opencode_db_session(
                db_path,
                "oc-age",
                home_dir=root,
                include_parts=False,
            )
            self.assertEqual(no_parts["transcript_bytes"], expected_msg_bytes)
            self.assertEqual(no_parts["events"], [])

            # DB without session_part still reports message payload bytes accurately.
            db_nopart = root / "opencode_nopart.db"
            con2 = sqlite3.connect(db_nopart)
            con2.execute("CREATE TABLE session_message (id TEXT, session_id TEXT, data TEXT, time_created INT)")
            m1 = json.dumps({"role": "user"})
            m2 = json.dumps({"role": "assistant", "tokens": {"input": 1000, "cache": {"read": 4000, "write": 0}}})
            con2.execute("INSERT INTO session_message VALUES ('m1', 'oc-np', ?, 10)", (m1,))
            con2.execute("INSERT INTO session_message VALUES ('m2', 'oc-np', ?, 20)", (m2,))
            con2.commit()
            con2.close()
            res_np = read_opencode_context(opencode_db=db_nopart, session_id="oc-np", cwd=root, home=root)
            self.assertEqual(res_np["turns"], 1)
            self.assertEqual(res_np["total_turns"], 1)
            self.assertEqual(res_np["transcript_bytes"], len(m1.encode("utf-8")) + len(m2.encode("utf-8")))
            self.assertEqual(res_np["session_age_severity"], "ok")
            self.assertEqual(res_np["session_age_reason"], "")

    def test_agy_transcript_total_turns_truncation_and_session_age(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            agy_log = root / "agy_transcript.jsonl"
            rows: list[dict[str, object]] = []
            # 8 compactions (mix of USER_INPUT [COMPACT:DONE] and CHECKPOINT <CONTEXT_SUMMARY>),
            # 2 real user turns before each compaction = 16 pre-compact turns, plus 2 post-compact = 18 total.
            for idx in range(8):
                rows.append({"type": "USER_INPUT", "text": f"agy pre a {idx} " + ("a" * 80)})
                rows.append({"type": "USER_INPUT", "text": f"agy pre b {idx}"})
                rows.append({"type": "PLANNER_RESPONSE", "input_tokens": 10000, "cache_read_tokens": 40000})
                if idx % 2 == 0:
                    rows.append({"type": "USER_INPUT", "text": "[COMPACT:DONE] compacted"})
                else:
                    rows.append({"type": "CHECKPOINT", "text": "<CONTEXT_SUMMARY>summary</CONTEXT_SUMMARY>"})
            rows.append({"type": "USER_INPUT", "text": "agy post 1 " + ("p" * 160)})
            rows.append({"type": "USER_INPUT", "text": "agy post 2"})
            rows.append({"type": "PLANNER_RESPONSE", "input_tokens": 5000, "cache_read_tokens": 35000, "created_at": 1_790_000_040})
            agy_log.write_bytes(("\n".join(json.dumps(r) for r in rows) + "\n").encode("utf-8"))
            expected_size = agy_log.stat().st_size

            _PARSE_CACHE.clear()
            full_res = read_opencode_context(
                agy_transcript=agy_log,
                session_id="agy-age",
                cwd=root,
                window_size=1_000_000,
                home=root,
                now=1_790_000_050.0,
            )
            self.assertEqual(full_res["harness"], "antigravity")
            self.assertEqual(full_res["turns"], 2)
            self.assertEqual(full_res["total_turns"], 18)
            self.assertEqual(full_res["compactions"], 8)
            self.assertEqual(full_res["transcript_bytes"], expected_size)
            self.assertEqual(full_res["session_age_severity"], "warn")
            self.assertIn("8 compactions", full_res["session_age_reason"])
            self.assertIn("18 turns", full_res["session_age_reason"])

            # Second identical poll reuses the exact L1 _PARSE_CACHE entry for this real file.
            agy_st = agy_log.stat()
            agy_cache_key = (
                "antigravity",
                str(agy_log),
                agy_st.st_ino,
                agy_st.st_mtime_ns,
                agy_st.st_size,
                context_mod.MAX_TRANSCRIPT_BYTES,
            )
            self.assertIn(agy_cache_key, _PARSE_CACHE)
            first_cached_obj_id = id(_PARSE_CACHE[agy_cache_key])
            cached_res = read_opencode_context(
                agy_transcript=agy_log,
                session_id="agy-age",
                cwd=root,
                window_size=1_000_000,
                home=root,
                now=1_790_000_050.0,
            )
            self.assertEqual(id(_PARSE_CACHE[agy_cache_key]), first_cached_obj_id)
            self.assertEqual(cached_res["total_turns"], 18)

            # Truncated tail tight enough that last compaction AND agy post 1 sit in the prefix
            # (last_compact < 0, prefix_post_turns == 1).
            trunc_window = 220
            tail_bytes, prefix_end, _ = context_mod._read_tail_window(agy_log, trunc_window)
            self.assertGreater(prefix_end, 0)
            self.assertNotIn(b"CONTEXT_SUMMARY", tail_bytes)
            self.assertNotIn(b"COMPACT:DONE", tail_bytes)
            self.assertNotIn(b"agy post 1", tail_bytes)
            self.assertIn(b"agy post 2", tail_bytes)

            orig_max = context_mod.MAX_TRANSCRIPT_BYTES
            try:
                context_mod.MAX_TRANSCRIPT_BYTES = trunc_window
                trunc_res = read_opencode_context(
                    agy_transcript=agy_log,
                    session_id="agy-age",
                    cwd=root,
                    window_size=1_000_000,
                    home=root,
                    now=1_790_000_050.0,
                )
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()
            self.assertEqual(trunc_res["turns"], 2)
            self.assertEqual(trunc_res["total_turns"], 18)
            self.assertEqual(trunc_res["compactions"], 8)
            self.assertEqual(trunc_res["transcript_bytes"], expected_size)
            self.assertEqual(trunc_res["session_age_severity"], "warn")
            # Tail user turn event must carry accurate turn=2 (initialized from prefix_post_turns=1).
            chat_cat = next(c for c in trunc_res["categories"] if c["id"] == "chat")
            user_item = next(it for it in chat_cat["items"] if it["name"] == "User messages")
            self.assertEqual(user_item["turn"], 2)

    def test_codex_jsonl_total_turns_compactions_truncation_and_age(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Empty / unavailable paths.
            self.assertEqual(read_codex_context(transcript_path=None, home=root)["state"], "empty")
            self.assertEqual(read_codex_context(transcript_path=root / "missing.jsonl", session_id="cx-1", home=root)["state"], "unavailable")

            rollout = root / "rollout-2026-12-16-cx-age.jsonl"
            records: list[dict[str, object]] = [
                {"type": "session_meta", "payload": {"id": "cx-age", "context_window": 400_000, "base_instructions": "S" * 500}},
                {"type": "response_item", "payload": {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "dev rules"}]}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context><cwd>/repo</cwd></environment_context>"}]}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "# AGENTS.md instructions for /repo"}]}},
            ]
            # 12 paired compactions (compacted + event_msg/context_compacted) with 1 paired user turn before each.
            for idx in range(12):
                records.append({"type": "event_msg", "payload": {"type": "user_message", "message": f"cx pre {idx} " + ("u" * 60)}})
                records.append({"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": f"cx pre {idx}"}]}})
                records.append({"type": "token_usage_record", "payload": {"usage": {"input_tokens": 120_000, "cached_input_tokens": 90_000}}})
                records.append({"type": "compacted", "payload": {"pre_tokens": 135_000}})
                records.append({"type": "event_msg", "payload": {"type": "context_compacted"}})

            # 3 paired post-compaction turns + assistant/reasoning/tool output + token_count usage.
            records.append({"type": "response_item", "payload": {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "post dev"}]}})
            records.append({"type": "event_msg", "payload": {"type": "user_message", "message": "post 1 " + ("p" * 180)}})
            records.append({"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "post 1"}]}})
            records.append({"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ans 1"}]}})
            records.append({"type": "response_item", "payload": {"type": "function_call_output", "output": "tool output"}})
            records.append({"type": "response_item", "payload": {"type": "reasoning", "summary": "thinking"}})
            records.append({"type": "event_msg", "payload": {"type": "user_message", "message": "post 2"}})
            records.append({"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "post 2"}]}})
            records.append({"type": "event_msg", "payload": {"type": "user_message", "message": "post 3"}})
            records.append({"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "post 3"}]}})
            records.append({
                "type": "event_msg",
                "timestamp": "2026-12-16T15:00:00Z",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "model_context_window": 400_000,
                        "last_token_usage": {"input_tokens": 80_000, "cached_input_tokens": 60_000},
                    },
                },
            })
            rollout.write_bytes(("\n".join(json.dumps(r) for r in records) + "\n").encode("utf-8"))
            expected_size = rollout.stat().st_size

            _PARSE_CACHE.clear()
            now_ts = datetime(2026, 12, 16, 15, 1, 0, tzinfo=timezone.utc).timestamp()
            full_res = read_codex_context(transcript_path=rollout, home=root, now=now_ts)
            self.assertEqual(full_res["state"], "ready")
            self.assertEqual(full_res["harness"], "codex")
            self.assertEqual(full_res["session_id"], "cx-age")
            self.assertEqual(full_res["turns"], 3)
            self.assertEqual(full_res["total_turns"], 15)
            self.assertEqual(full_res["compactions"], 12)
            self.assertEqual(full_res["transcript_bytes"], expected_size)
            self.assertEqual(full_res["active_tokens"], 80_000)
            self.assertEqual(full_res["window_size"], 400_000)
            self.assertEqual(full_res["cache_hit_pct"], 75)
            self.assertTrue(full_res["warm"])
            self.assertEqual(full_res["session_age_severity"], "critical")
            self.assertIn("12 compactions", full_res["session_age_reason"])
            self.assertIn("15 turns", full_res["session_age_reason"])
            self.assertIn("recommend /handoff + new session", full_res["session_age_reason"])

            # Second identical poll reuses the exact L1 _PARSE_CACHE entry for this real rollout.
            cx_st = rollout.stat()
            cx_cache_key = (
                "codex",
                str(rollout),
                cx_st.st_ino,
                cx_st.st_mtime_ns,
                cx_st.st_size,
                context_mod.MAX_TRANSCRIPT_BYTES,
            )
            self.assertIn(cx_cache_key, _PARSE_CACHE)
            first_cx_obj_id = id(_PARSE_CACHE[cx_cache_key])
            cached_cx = read_codex_context(transcript_path=rollout, home=root, now=now_ts)
            self.assertEqual(id(_PARSE_CACHE[cx_cache_key]), first_cx_obj_id)
            self.assertEqual(cached_cx["total_turns"], 15)

            # Truncated tail tight enough that last compaction AND post 1 sit in prefix;
            # line-1 session_meta must still populate session_id and window_size.
            trunc_window = 650
            tail_bytes, prefix_end, _ = context_mod._read_tail_window(rollout, trunc_window)
            self.assertGreater(prefix_end, 0)
            self.assertNotIn(b"context_compacted", tail_bytes)
            self.assertNotIn(b"post 1", tail_bytes)
            self.assertIn(b"post 3", tail_bytes)

            orig_max = context_mod.MAX_TRANSCRIPT_BYTES
            try:
                context_mod.MAX_TRANSCRIPT_BYTES = trunc_window
                trunc_res = read_codex_context(transcript_path=rollout, home=root, now=now_ts)
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()
            self.assertEqual(trunc_res["session_id"], "cx-age")
            self.assertEqual(trunc_res["window_size"], 400_000)
            self.assertEqual(trunc_res["turns"], 3)
            self.assertEqual(trunc_res["total_turns"], 15)
            self.assertEqual(trunc_res["compactions"], 12)
            self.assertEqual(trunc_res["transcript_bytes"], expected_size)
            self.assertEqual(trunc_res["session_age_severity"], "critical")
            chat_cat = next(c for c in trunc_res["categories"] if c["id"] == "chat")
            user_item = next(it for it in chat_cat["items"] if it["name"] == "User messages")
            self.assertEqual(user_item["turn"], 3)

            # Truncated Codex rollout with NO token_count in tail still recovers window_size from line-1 session_meta.
            meta_only = root / "rollout-meta-only.jsonl"
            meta_rows = [
                {"type": "session_meta", "payload": {"id": "cx-meta-only", "context_window": 256_000}},
                {"type": "event_msg", "payload": {"type": "user_message", "message": "turn 1 " + ("m" * 240)}},
                {"type": "event_msg", "payload": {"type": "user_message", "message": "turn 2"}},
                {"type": "token_usage_record", "payload": {"usage": {"input_tokens": 50_000, "cached_input_tokens": 25_000}}},
            ]
            meta_only.write_bytes(("\n".join(json.dumps(r) for r in meta_rows) + "\n").encode("utf-8"))
            try:
                context_mod.MAX_TRANSCRIPT_BYTES = 220
                meta_res = read_codex_context(transcript_path=meta_only, home=root)
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()
            self.assertEqual(meta_res["session_id"], "cx-meta-only")
            self.assertEqual(meta_res["window_size"], 256_000)
            self.assertEqual(meta_res["turns"], 2)
            self.assertEqual(meta_res["total_turns"], 2)

            # Non-file directory passed to _parse_codex_jsonl fails cleanly on all platforms.
            dir_parsed = context_mod._parse_codex_jsonl(root, home=root)
            self.assertIn("cannot read transcript", str(dir_parsed.get("error") or ""))

            # Just-compacted Codex rollout (fallback response_item-only mode) sets just_compacted + pre_compact_tokens.
            just_rollout = root / "rollout-just.jsonl"
            just_rows = [
                {"type": "session_meta", "payload": {"id": "cx-just", "base_instructions": "base"}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "old"}]}},
                {"type": "token_usage_record", "payload": {"usage": {"input_tokens": 190_000, "cached_input_tokens": 100_000}}},
                {"type": "compacted", "payload": {}},
                {"type": "response_item", "payload": {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "post"}]}},
            ]
            just_rollout.write_bytes(("\n".join(json.dumps(r) for r in just_rows) + "\n").encode("utf-8"))
            just_res = read_codex_context(transcript_path=just_rollout, window_size=400_000, home=root)
            self.assertTrue(just_res["just_compacted"])
            self.assertEqual(just_res["pre_compact_tokens"], 190_000)
            self.assertEqual(just_res["turns"], 0)
            self.assertEqual(just_res["total_turns"], 1)
            self.assertEqual(just_res["compactions"], 1)

    def test_codex_unreadable_real_file_returns_failed(self) -> None:
        if os.name == "nt":
            self.skipTest("POSIX chmod(0o000) permission enforcement not supported on Windows")
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root bypasses chmod(0o000) read restrictions")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            locked = root / "rollout-locked.jsonl"
            locked.write_bytes((json.dumps({"type": "session_meta", "payload": {"id": "cx-locked"}}) + "\n").encode("utf-8"))
            locked.chmod(0o000)
            try:
                _PARSE_CACHE.clear()
                failed_cx = read_codex_context(transcript_path=locked, home=root)
            finally:
                locked.chmod(0o600)
            self.assertEqual(failed_cx["state"], "failed")
            self.assertTrue(failed_cx["errors"])
            self.assertIn("cannot read transcript", failed_cx["errors"][0]["reason"])

    def test_codex_paired_events_and_bootstrap_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Realistic Codex CLI rollout: startup bootstrap prompts, 1 paired compaction
            # (compacted + event_msg/context_compacted), and 3 paired user turns
            # (event_msg/user_message + response_item/message role=user).
            paired = root / "rollout-paired.jsonl"
            paired_rows = [
                {"type": "session_meta", "payload": {"id": "cx-paired", "context_window": 400_000}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context><cwd>/repo</cwd></environment_context>"}]}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "# AGENTS.md instructions for /repo"}]}},
                {"type": "event_msg", "payload": {"type": "user_message", "message": "turn 1 " + ("x" * 120)}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "turn 1"}]}},
                {"type": "compacted", "payload": {"pre_tokens": 110_000}},
                {"type": "event_msg", "payload": {"type": "context_compacted"}},
                {"type": "event_msg", "payload": {"type": "user_message", "message": "turn 2"}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "turn 2"}]}},
                {"type": "event_msg", "payload": {"type": "user_message", "message": "turn 3"}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "turn 3"}]}},
                {"type": "token_usage_record", "payload": {"usage": {"input_tokens": 60_000, "cached_input_tokens": 45_000}}},
            ]
            paired.write_bytes(("\n".join(json.dumps(r) for r in paired_rows) + "\n").encode("utf-8"))

            _PARSE_CACHE.clear()
            res = read_codex_context(transcript_path=paired, home=root)
            self.assertEqual(res["compactions"], 1)
            self.assertEqual(res["total_turns"], 3)
            self.assertEqual(res["turns"], 2)

            # Truncation right across the compaction pair (compacted in prefix, context_compacted in tail)
            # must still collapse the pair to 1 compaction and keep total_turns == 3.
            lines_bytes = [json.dumps(r).encode("utf-8") + b"\n" for r in paired_rows]
            tail_from_ctx_compact = sum(len(b) for b in lines_bytes[6:])
            split_window = tail_from_ctx_compact + 20  # seeks into line 5 (compacted), tail starts at line 6 (context_compacted)
            orig_max = context_mod.MAX_TRANSCRIPT_BYTES
            try:
                context_mod.MAX_TRANSCRIPT_BYTES = split_window
                split_tail, split_prefix_end, _ = context_mod._read_tail_window(paired, split_window)
                self.assertGreater(split_prefix_end, 0)
                self.assertTrue(split_tail.startswith(lines_bytes[6]))
                split_res = read_codex_context(transcript_path=paired, home=root)
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()
            self.assertEqual(split_res["session_id"], "cx-paired")
            self.assertEqual(split_res["window_size"], 400_000)
            self.assertEqual(split_res["compactions"], 1)
            self.assertEqual(split_res["total_turns"], 3)
            self.assertEqual(split_res["turns"], 2)

            # Fallback rollout with NO event_msg/user_message counts non-bootstrap response_item(role=user)
            # and collapses reversed-order paired compaction markers.
            fallback = root / "rollout-fallback.jsonl"
            fallback_rows = [
                {"type": "session_meta", "payload": {"id": "cx-fb", "context_window": 400_000}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context>env</environment_context>"}]}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "# AGENTS.md rules"}]}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "real turn 1"}]}},
                {"type": "event_msg", "payload": {"type": "context_compacted"}},
                {"type": "compacted", "payload": {"pre_tokens": 90_000}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "real turn 2"}]}},
                {"type": "token_usage_record", "payload": {"usage": {"input_tokens": 40_000, "cached_input_tokens": 20_000}}},
            ]
            fallback.write_bytes(("\n".join(json.dumps(r) for r in fallback_rows) + "\n").encode("utf-8"))
            fb_res = read_codex_context(transcript_path=fallback, home=root)
            self.assertEqual(fb_res["compactions"], 1)
            self.assertEqual(fb_res["total_turns"], 2)
            self.assertEqual(fb_res["turns"], 1)

    def test_tail_window_oversized_single_line_nl_idx_negative(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            transcript = root / "oversized.jsonl"
            rows = [
                {"type": "user", "message": {"content": "turn 1"}},
                {"type": "system", "subtype": "compact_boundary"},
                {"type": "user", "message": {"content": "post oversized " + ("z" * 800)}},
            ]
            # Write without trailing newline on the oversized final line so the last 200 bytes contain no '\n'.
            transcript.write_bytes("\n".join(json.dumps(r) for r in rows).encode("utf-8"))
            expected_size = transcript.stat().st_size

            tail_bytes, prefix_end, st = context_mod._read_tail_window(transcript, 200)
            self.assertEqual(tail_bytes, b"")
            self.assertEqual(prefix_end, expected_size)
            self.assertEqual(st.st_size, expected_size)

            _PARSE_CACHE.clear()
            orig_max = context_mod.MAX_TRANSCRIPT_BYTES
            try:
                context_mod.MAX_TRANSCRIPT_BYTES = 200
                parsed = context_mod._parse_claude_jsonl(transcript, home=root)
                _PARSE_CACHE.clear()
                ctx_res = read_context(
                    {"sources": {"context": {"enabled": True}}},
                    transcript_path=transcript,
                    session_id="ses-oversized",
                    home=root,
                )
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()
            self.assertEqual(parsed["compactions"], 1)
            self.assertEqual(parsed["total_turns"], 2)
            self.assertEqual(parsed["turns"], 1)
            self.assertEqual(parsed["transcript_bytes"], expected_size)
            # read_context on oversized final line (empty active events) must still preserve lifetime counters.
            self.assertEqual(ctx_res["state"], "empty")
            self.assertEqual(ctx_res["compactions"], 1)
            self.assertEqual(ctx_res["total_turns"], 2)
            self.assertEqual(ctx_res["turns"], 1)
            self.assertEqual(ctx_res["transcript_bytes"], expected_size)

    def test_claude_synthetic_user_records_excluded_in_prefix_and_active_window(self) -> None:
        """Real Claude synthetic user records must not inflate turns or total_turns."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            transcript = root / "ses-synth.jsonl"
            records: list[dict[str, object]] = [
                # Real turn 1 (pre-compact).
                {"type": "user", "message": {"role": "user", "content": "real pre turn 1 " + ("a" * 120)}},
                # Synthetic pre-compact records that must NOT count as turns:
                {"type": "user", "isMeta": True, "message": {"role": "user", "content": "Skill metadata injection"}},
                {"type": "user", "isMeta": True, "message": {"role": "user", "content": [{"type": "text", "text": "meta list"}]}},
                {"type": "user", "message": {"role": "user", "content": "<task-notification><task-id>t1</task-id></task-notification>"}},
                {"type": "user", "message": {"role": "user", "content": "<session-relay-message>relay ping</session-relay-message>"}},
                {"type": "user", "message": {"role": "user", "content": "<shared-guard-warning>notice</shared-guard-warning>"}},
                {"type": "user", "message": {"role": "user", "content": "<context-autoload>LOAD SKILL</context-autoload>"}},
                {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu0", "content": "ok"}]}},
                # Compaction boundary followed by real Claude isCompactSummary records
                # containing embedded <system-reminder> tags (string and list forms), which
                # must stay classified as System/Compaction summary, NEVER Valley hooks.
                {"type": "system", "subtype": "compact_boundary", "compactMetadata": {"preTokens": 120_000}},
                {
                    "type": "user",
                    "isCompactSummary": True,
                    "isVisibleInTranscriptOnly": True,
                    "message": {
                        "role": "user",
                        "content": (
                            "This session is being continued from a previous conversation... "
                            "<system-reminder>Summary reminder block</system-reminder> "
                            + ("s" * 160)
                        ),
                    },
                },
                {
                    "type": "user",
                    "isCompactSummary": True,
                    "message": {
                        "role": "user",
                        "content": [{"type": "text", "text": "Continued list summary <system-reminder>list reminder</system-reminder>"}],
                    },
                },
                # Post-compaction synthetic user records that must NOT count as turns:
                {"type": "user", "isMeta": True, "message": {"role": "user", "content": "post meta note without hook tag"}},
                {"type": "user", "isMeta": True, "message": {"role": "user", "content": [{"type": "text", "text": "meta list note"}]}},
                {"type": "user", "isMeta": True, "message": {"role": "user", "content": "meta with hook <context-autoload>META_SKILL</context-autoload>"}},
                {"type": "user", "message": {"role": "user", "content": "<command-name>/status</command-name>\n<command-message>status</command-message>\n<command-args></command-args>"}},
                {"type": "user", "message": {"role": "user", "content": "<command-name>/model</command-name>\n<command-message>model</command-message>"}},
                {"type": "user", "message": {"role": "user", "content": "<task-notification><status>completed</status></task-notification>"}},
                {"type": "user", "message": {"role": "user", "content": "<session-relay-note>peer update</session-relay-note>"}},
                {"type": "user", "message": {"role": "user", "content": "<shared-guard-feedback>guard</shared-guard-feedback>"}},
                {"type": "user", "message": {"role": "user", "content": "<context-autoload>SKILL</context-autoload>"}},
                {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu1", "content": "done"}]}},
                # Prompt slash commands starting with <command-message> ARE real user turns:
                {"type": "user", "message": {"role": "user", "content": "<command-message>handoff</command-message>\n<command-name>/handoff</command-name>"}},
                # Real post-compaction turns (string + list text).
                {"type": "user", "message": {"role": "user", "content": "real post turn 1 " + ("p" * 120)}},
                {"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": "real post turn 2"}]}},
                {
                    "type": "assistant",
                    "message": {
                        "usage": {"input_tokens": 4000, "cache_read_input_tokens": 36000, "cache_creation_input_tokens": 0},
                        "content": [{"type": "text", "text": "final answer"}],
                    },
                },
            ]
            transcript.write_bytes(("\n".join(json.dumps(r) for r in records) + "\n").encode("utf-8"))
            cfg = {"sources": {"context": {"enabled": True}}}

            _PARSE_CACHE.clear()
            full_res = read_context(cfg, transcript_path=transcript, session_id="ses-synth", home=root)
            self.assertEqual(full_res["state"], "ready")
            self.assertEqual(full_res["compactions"], 1)
            self.assertEqual(full_res["turns"], 3)
            self.assertEqual(full_res["total_turns"], 4)

            # Compaction summaries with embedded <system-reminder> must stay in System, never Hooks/drifted,
            # while isMeta records carrying real hook tags remain tracked in Hooks and command-name uses Meta & system notes.
            sys_cat = next(c for c in full_res["categories"] if c["id"] == "system")
            hooks_cat = next(c for c in full_res["categories"] if c["id"] == "hooks")
            chat_cat = next(c for c in full_res["categories"] if c["id"] == "chat")
            self.assertTrue(any(it["name"] == "Compaction summary" for it in sys_cat["items"]))
            self.assertFalse(any(it["name"] == "<system-reminder>" for it in hooks_cat["items"]))
            self.assertFalse(any(d["name"] == "<system-reminder>" for d in full_res["drifted"]))
            self.assertTrue(any(it["name"] == "<context-autoload>" for it in hooks_cat["items"]))
            self.assertTrue(any(it["name"] == "Meta & system notes" for it in chat_cat["items"]))

            # Truncated read (prefix scanner + active loop) must agree identically.
            orig_max = context_mod.MAX_TRANSCRIPT_BYTES
            try:
                context_mod.MAX_TRANSCRIPT_BYTES = 500
                _PARSE_CACHE.clear()
                trunc_res = read_context(cfg, transcript_path=transcript, session_id="ses-synth", home=root)
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()
            self.assertEqual(trunc_res["compactions"], 1)
            self.assertEqual(trunc_res["turns"], 3)
            self.assertEqual(trunc_res["total_turns"], 4)

    def test_empty_result_after_compact_boundary_preserves_lifetime_counters_and_age(self) -> None:
        """Right after compact_boundary (empty active window), lifetime counters and age severity stay intact."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            transcript = root / "ses-post-boundary.jsonl"
            records: list[dict[str, object]] = []
            for idx in range(8):
                records.append({"type": "user", "message": {"content": f"turn {idx}"}})
                records.append({
                    "type": "assistant",
                    "message": {"usage": {"input_tokens": 50_000, "cache_read_input_tokens": 80_000, "cache_creation_input_tokens": 0}, "content": [{"type": "text", "text": "ok"}]},
                })
                records.append({"type": "system", "subtype": "compact_boundary", "compactMetadata": {"preTokens": 130_000}})
            transcript.write_bytes(("\n".join(json.dumps(r) for r in records) + "\n").encode("utf-8"))
            expected_size = transcript.stat().st_size

            _PARSE_CACHE.clear()
            res = read_context(
                {"sources": {"context": {"enabled": True}}},
                transcript_path=transcript,
                session_id="ses-post-boundary",
                home=root,
            )
            self.assertEqual(res["state"], "empty")
            self.assertEqual(res["turns"], 0)
            self.assertEqual(res["total_turns"], 8)
            self.assertEqual(res["compactions"], 8)
            self.assertEqual(res["transcript_bytes"], expected_size)
            self.assertEqual(res["session_age_severity"], "warn")
            self.assertIn("8 compactions", res["session_age_reason"])
            self.assertTrue(res["just_compacted"])
            self.assertEqual(res["pre_compact_tokens"], 130_000)

    def test_codex_dec2026_rollout_schema_dict_context_window_and_task_started(self) -> None:
        """Real Dec 2026 Codex rollout shape: dict context_window + event_msg/task_started model_context_window."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rollout = root / "rollout-2026-12-16T10-00-00-019b1234-5678-7000-8000-abcdef123456.jsonl"
            rows: list[dict[str, object]] = [
                {
                    "type": "session_meta",
                    "payload": {
                        "id": "019b1234-5678-7000-8000-abcdef123456",
                        "context_window": {"window_id": "cw-dec2026-abc"},
                        "base_instructions": "B" * 300,
                    },
                },
                {
                    "type": "event_msg",
                    "payload": {
                        "type": "task_started",
                        "model_context_window": 258_400,
                        "turn_id": "t1",
                    },
                },
                {"type": "event_msg", "payload": {"type": "user_message", "message": "turn 1 " + ("w" * 240)}},
                {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "turn 1"}]}},
                {"type": "event_msg", "payload": {"type": "user_message", "message": "turn 2"}},
                {"type": "token_usage_record", "payload": {"usage": {"input_tokens": 64_600, "cached_input_tokens": 32_300}}},
            ]
            rollout.write_bytes(("\n".join(json.dumps(r) for r in rows) + "\n").encode("utf-8"))

            _PARSE_CACHE.clear()
            full_res = read_codex_context(transcript_path=rollout, home=root)
            self.assertEqual(full_res["state"], "ready")
            self.assertEqual(full_res["session_id"], "019b1234-5678-7000-8000-abcdef123456")
            self.assertEqual(full_res["window_size"], 258_400)
            self.assertEqual(full_res["active_tokens"], 64_600)
            self.assertEqual(full_res["used_percent"], 25)
            self.assertEqual(full_res["turns"], 2)
            self.assertEqual(full_res["total_turns"], 2)

            # Truncated tail with NO task_started or token_count in tail still recovers 258400 from prefix.
            orig_max = context_mod.MAX_TRANSCRIPT_BYTES
            try:
                context_mod.MAX_TRANSCRIPT_BYTES = 260
                _PARSE_CACHE.clear()
                trunc_res = read_codex_context(transcript_path=rollout, home=root)
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()
            self.assertEqual(trunc_res["session_id"], "019b1234-5678-7000-8000-abcdef123456")
            self.assertEqual(trunc_res["window_size"], 258_400)
            self.assertEqual(trunc_res["used_percent"], 25)
            self.assertEqual(trunc_res["turns"], 2)
            self.assertEqual(trunc_res["total_turns"], 2)

    def test_cross_process_disk_prefix_checkpoint_incremental_and_resilient(self) -> None:
        """L2 disk prefix checkpoint persists across cleared L1 cache and scans only newly appended bytes."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            transcript = root / "ses-ckpt.jsonl"
            rows: list[dict[str, object]] = []
            for idx in range(5):
                rows.append({"type": "user", "message": {"content": f"pre turn {idx} " + ("x" * 90)}})
                rows.append({"type": "system", "subtype": "compact_boundary"})
            rows.append({"type": "user", "message": {"content": "post turn 1 " + ("y" * 90)}})
            rows.append({
                "type": "assistant",
                "message": {"usage": {"input_tokens": 2000, "cache_read_input_tokens": 8000, "cache_creation_input_tokens": 0}, "content": [{"type": "text", "text": "ans 1"}]},
            })
            transcript.write_bytes(("\n".join(json.dumps(r) for r in rows) + "\n").encode("utf-8"))
            cfg = {"sources": {"context": {"enabled": True}}}
            cache_file = root / ".cache" / "llm-fleet" / "prefix-cache.json"

            orig_max = context_mod.MAX_TRANSCRIPT_BYTES
            try:
                context_mod.MAX_TRANSCRIPT_BYTES = 350
                _PARSE_CACHE.clear()
                res1 = read_context(cfg, transcript_path=transcript, session_id="ses-ckpt", home=root)
                self.assertEqual(res1["compactions"], 5)
                self.assertEqual(res1["total_turns"], 6)
                self.assertEqual(res1["turns"], 1)
                self.assertTrue(cache_file.is_file())
                ckpt1 = json.loads(cache_file.read_text(encoding="utf-8"))
                key = context_mod._prefix_cache_key("claude", transcript)
                self.assertIn(key, ckpt1["entries"])
                first_offset = ckpt1["entries"][key]["prefix_end"]
                self.assertGreater(first_offset, 0)
                first_mtime_ns = cache_file.stat().st_mtime_ns

                # Simulate fresh one-shot process (empty L1 _PARSE_CACHE): L2 hit reuses checkpoint without rewriting cache.
                _PARSE_CACHE.clear()
                res2 = read_context(cfg, transcript_path=transcript, session_id="ses-ckpt", home=root)
                self.assertEqual(res2["compactions"], 5)
                self.assertEqual(res2["total_turns"], 6)
                self.assertEqual(res2["turns"], 1)
                self.assertEqual(cache_file.stat().st_mtime_ns, first_mtime_ns)

                # Append 1 compaction + 2 new turns; fresh process advances checkpoint incrementally.
                appended = [
                    {"type": "system", "subtype": "compact_boundary"},
                    {"type": "user", "message": {"content": "post turn 2 " + ("z" * 180)}},
                    {"type": "user", "message": {"content": "post turn 3 " + ("w" * 180)}},
                    {"type": "assistant", "message": {"usage": {"input_tokens": 3000, "cache_read_input_tokens": 9000, "cache_creation_input_tokens": 0}, "content": [{"type": "text", "text": "ans 2"}]}},
                ]
                with transcript.open("ab") as fh:
                    fh.write(("\n".join(json.dumps(r) for r in appended) + "\n").encode("utf-8"))

                _PARSE_CACHE.clear()
                res3 = read_context(cfg, transcript_path=transcript, session_id="ses-ckpt", home=root)
                self.assertEqual(res3["compactions"], 6)
                self.assertEqual(res3["total_turns"], 8)
                self.assertEqual(res3["turns"], 2)
                ckpt2 = json.loads(cache_file.read_text(encoding="utf-8"))
                second_offset = ckpt2["entries"][key]["prefix_end"]
                self.assertGreater(second_offset, first_offset)

                # Verify real subprocess invocation reads the exact same counts from L2 disk cache.
                probe = (
                    "import json, sys; from pathlib import Path; "
                    f"sys.path.insert(0, {str(PLUGIN_ROOT)!r}); "
                    "import readers.context as c; c.MAX_TRANSCRIPT_BYTES = 350; "
                    f"r = c.read_context({{'sources': {{'context': {{'enabled': True}}}}}}, transcript_path=Path({str(transcript)!r}), session_id='ses-ckpt', home=Path({str(root)!r})); "
                    "print(json.dumps({'turns': r['turns'], 'total_turns': r['total_turns'], 'compactions': r['compactions']}))"
                )
                sub = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True, check=True)
                self.assertEqual(json.loads(sub.stdout), {"turns": 2, "total_turns": 8, "compactions": 6})

                # Unwritable cache path (directory where file expected) degrades cleanly without failing read.
                cache_file.unlink()
                cache_file.mkdir()
                _PARSE_CACHE.clear()
                res_unwritable = read_context(cfg, transcript_path=transcript, session_id="ses-ckpt", home=root)
                self.assertEqual(res_unwritable["state"], "ready")
                self.assertEqual(res_unwritable["compactions"], 6)
                self.assertEqual(res_unwritable["total_turns"], 8)
                self.assertEqual(res_unwritable["turns"], 2)
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()

    def test_build_actionable_warnings_emits_session_age_alert_with_reason(self) -> None:
        warn_ctx = {
            "state": "ready",
            "rot_score": 10,
            "used_percent": 20,
            "rot_zone": "SAFE",
            "recall_pct": 95,
            "drifted": [],
            "session_age_severity": "warn",
            "session_age_reason": "9 compactions \u00b7 110 turns \u00b7 28 MB - consider /handoff + new session",
        }
        warn_alerts = build_actionable_warnings(context=warn_ctx)
        age_alert = next(a for a in warn_alerts if a["id"] == "context:age")
        self.assertEqual(age_alert["level"], "warning")
        self.assertEqual(age_alert["action_kind"], "handoff")
        self.assertEqual(age_alert["action_label"], "/handoff")
        self.assertIn("9 compactions", age_alert["detail"])

        crit_ctx = {
            **warn_ctx,
            "session_age_severity": "critical",
            "session_age_reason": "150 turns \u00b7 2.0 MB - recommend /handoff + new session",
        }
        crit_alerts = build_actionable_warnings(context=crit_ctx)
        crit_age = next(a for a in crit_alerts if a["id"] == "context:age")
        self.assertEqual(crit_age["level"], "error")
        self.assertIn("150 turns", crit_age["detail"])

        # Empty context carrying warn/critical age severity (e.g. right after compaction boundary)
        # still emits context:age without emitting drift/compact alerts.
        empty_warn_ctx = {
            "state": "empty",
            "rot_score": 0,
            "used_percent": None,
            "rot_zone": None,
            "recall_pct": None,
            "drifted": [],
            "session_age_severity": "warn",
            "session_age_reason": "8 compactions \u00b7 80 turns - consider /handoff + new session",
        }
        empty_warn_alerts = build_actionable_warnings(context=empty_warn_ctx)
        self.assertEqual([a["id"] for a in empty_warn_alerts], ["context:age"])
        self.assertEqual(empty_warn_alerts[0]["level"], "warning")
        self.assertIn("8 compactions", empty_warn_alerts[0]["detail"])

        empty_crit_alerts = build_actionable_warnings(
            context={**empty_warn_ctx, "session_age_severity": "critical"}
        )
        self.assertEqual([a["id"] for a in empty_crit_alerts], ["context:age"])
        self.assertEqual(empty_crit_alerts[0]["level"], "error")

        # Disabled/unavailable context never emits context:age.
        self.assertEqual(
            build_actionable_warnings(context={**empty_warn_ctx, "state": "disabled"}),
            [],
        )
        self.assertEqual(
            build_actionable_warnings(context={**empty_warn_ctx, "state": "unavailable"}),
            [],
        )

    def test_prefix_cache_path_production_xdg_and_test_isolation(self) -> None:
        """Production calls (home=Path.home() or None) honor XDG_CACHE_HOME; explicit isolated homes stay isolated."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            xdg_dir = root / "xdg-cache"
            isolated_home = root / "isolated-home"
            override_file = root / "custom-prefix-cache.json"
            transcript = root / "ses-xdg.jsonl"
            rows = [
                {"type": "user", "message": {"content": "turn 1 " + ("x" * 120)}},
                {"type": "system", "subtype": "compact_boundary"},
                {"type": "user", "message": {"content": "turn 2 " + ("y" * 120)}},
                {
                    "type": "assistant",
                    "message": {
                        "usage": {"input_tokens": 1000, "cache_read_input_tokens": 4000, "cache_creation_input_tokens": 0},
                        "content": [{"type": "text", "text": "ok"}],
                    },
                },
            ]
            transcript.write_bytes(("\n".join(json.dumps(r) for r in rows) + "\n").encode("utf-8"))

            old_env = {
                k: os.environ.get(k)
                for k in ("LLM_FLEET_PREFIX_CACHE", "XDG_CACHE_HOME", "LOCALAPPDATA")
            }
            orig_max = context_mod.MAX_TRANSCRIPT_BYTES
            try:
                os.environ.pop("LLM_FLEET_PREFIX_CACHE", None)
                os.environ["XDG_CACHE_HOME"] = str(xdg_dir)
                # Keep LOCALAPPDATA set (if present or synthetic on Windows) so XDG precedence is verified.
                os.environ["LOCALAPPDATA"] = str(root / "local-app-data")

                # Production path (home=Path.home() as passed by snapshot.py main, and home=None) uses XDG_CACHE_HOME.
                expected_xdg = xdg_dir / "llm-fleet" / "prefix-cache.json"
                self.assertEqual(context_mod._prefix_cache_path(Path.home()), expected_xdg)
                self.assertEqual(context_mod._prefix_cache_path(None), expected_xdg)

                # Explicit isolated test home ignores XDG_CACHE_HOME so tests never pollute user caches.
                self.assertEqual(
                    context_mod._prefix_cache_path(isolated_home),
                    isolated_home / ".cache" / "llm-fleet" / "prefix-cache.json",
                )

                # End-to-end read_context with home=Path.home() writes to XDG_CACHE_HOME with current cache version.
                context_mod.MAX_TRANSCRIPT_BYTES = 240
                _PARSE_CACHE.clear()
                res = read_context(
                    {"sources": {"context": {"enabled": True}}},
                    transcript_path=transcript,
                    session_id="ses-xdg",
                    home=Path.home(),
                )
                self.assertEqual(res["total_turns"], 2)
                self.assertEqual(res["compactions"], 1)
                self.assertTrue(expected_xdg.is_file())
                doc = json.loads(expected_xdg.read_text(encoding="utf-8"))
                self.assertEqual(doc["v"], context_mod._PREFIX_CACHE_VERSION)
                self.assertGreaterEqual(doc["v"], 2)

                # LLM_FLEET_PREFIX_CACHE always wins over both isolated home and XDG_CACHE_HOME.
                os.environ["LLM_FLEET_PREFIX_CACHE"] = str(override_file)
                self.assertEqual(context_mod._prefix_cache_path(isolated_home), override_file)
                self.assertEqual(context_mod._prefix_cache_path(Path.home()), override_file)
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()
                for k, v in old_env.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v

    def test_prefix_checkpoint_never_saves_mid_record_for_oversized_partial_lines(self) -> None:
        """Checkpoints only advance at complete '\\n'-terminated records across Claude, AGY, and Codex."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache_file = root / ".cache" / "llm-fleet" / "prefix-cache.json"
            orig_max = context_mod.MAX_TRANSCRIPT_BYTES
            try:
                context_mod.MAX_TRANSCRIPT_BYTES = 200

                # 1) Claude Code JSONL: complete prefix + oversized partial user turn (no '\n'), then completed.
                cl_path = root / "cl-partial.jsonl"
                cl_complete = (
                    json.dumps({"type": "user", "message": {"content": "cl turn 1"}}) + "\n"
                    + json.dumps({"type": "system", "subtype": "compact_boundary"}) + "\n"
                ).encode("utf-8")
                cl_oversized_full = (
                    json.dumps({"type": "user", "message": {"content": "cl oversized " + ("a" * 320)}}) + "\n"
                ).encode("utf-8")
                cl_split = 260
                cl_path.write_bytes(cl_complete + cl_oversized_full[:cl_split])

                _PARSE_CACHE.clear()
                cl_mid = read_context(
                    {"sources": {"context": {"enabled": True}}},
                    transcript_path=cl_path,
                    session_id="cl-partial",
                    home=root,
                )
                self.assertEqual(cl_mid["compactions"], 1)
                self.assertEqual(cl_mid["total_turns"], 1)
                cl_doc = json.loads(cache_file.read_text(encoding="utf-8"))
                cl_key = context_mod._prefix_cache_key("claude", cl_path)
                self.assertEqual(cl_doc["entries"][cl_key]["prefix_end"], len(cl_complete))

                # Complete the oversized line and append an assistant usage line.
                cl_tail = (
                    json.dumps({
                        "type": "assistant",
                        "message": {
                            "usage": {"input_tokens": 2000, "cache_read_input_tokens": 8000, "cache_creation_input_tokens": 0},
                            "content": [{"type": "text", "text": "done"}],
                        },
                    }) + "\n"
                ).encode("utf-8")
                with cl_path.open("ab") as fh:
                    fh.write(cl_oversized_full[cl_split:] + cl_tail)

                _PARSE_CACHE.clear()
                cl_done = read_context(
                    {"sources": {"context": {"enabled": True}}},
                    transcript_path=cl_path,
                    session_id="cl-partial",
                    home=root,
                )
                self.assertEqual(cl_done["state"], "ready")
                self.assertEqual(cl_done["compactions"], 1)
                self.assertEqual(cl_done["total_turns"], 2)
                self.assertEqual(cl_done["turns"], 1)
                cl_doc2 = json.loads(cache_file.read_text(encoding="utf-8"))
                self.assertEqual(
                    cl_doc2["entries"][cl_key]["prefix_end"],
                    len(cl_complete) + len(cl_oversized_full),
                )

                # 2) Antigravity JSONL: complete prefix + oversized partial USER_INPUT, then completed.
                agy_path = root / "agy-partial.jsonl"
                agy_complete = (
                    json.dumps({"type": "USER_INPUT", "text": "agy turn 1"}) + "\n"
                    + json.dumps({"type": "USER_INPUT", "text": "[COMPACT:DONE] done"}) + "\n"
                ).encode("utf-8")
                agy_oversized_full = (
                    json.dumps({"type": "USER_INPUT", "text": "agy oversized " + ("b" * 320)}) + "\n"
                ).encode("utf-8")
                agy_split = 260
                agy_path.write_bytes(agy_complete + agy_oversized_full[:agy_split])

                _PARSE_CACHE.clear()
                agy_mid = read_opencode_context(
                    agy_transcript=agy_path,
                    session_id="agy-partial",
                    cwd=root,
                    home=root,
                )
                self.assertEqual(agy_mid["compactions"], 1)
                self.assertEqual(agy_mid["total_turns"], 1)
                agy_doc = json.loads(cache_file.read_text(encoding="utf-8"))
                agy_key = context_mod._prefix_cache_key("antigravity", agy_path)
                self.assertEqual(agy_doc["entries"][agy_key]["prefix_end"], len(agy_complete))

                agy_tail = (
                    json.dumps({"type": "PLANNER_RESPONSE", "input_tokens": 3000, "cache_read_tokens": 7000}) + "\n"
                ).encode("utf-8")
                with agy_path.open("ab") as fh:
                    fh.write(agy_oversized_full[agy_split:] + agy_tail)

                _PARSE_CACHE.clear()
                agy_done = read_opencode_context(
                    agy_transcript=agy_path,
                    session_id="agy-partial",
                    cwd=root,
                    home=root,
                )
                self.assertEqual(agy_done["compactions"], 1)
                self.assertEqual(agy_done["total_turns"], 2)
                self.assertEqual(agy_done["turns"], 1)

                # 3) Codex rollout JSONL: complete prefix + oversized partial user_message, then completed.
                cx_path = root / "rollout-partial.jsonl"
                cx_complete = (
                    json.dumps({"type": "session_meta", "payload": {"id": "cx-partial", "context_window": 258_400}}) + "\n"
                    + json.dumps({"type": "event_msg", "payload": {"type": "user_message", "message": "cx turn 1"}}) + "\n"
                    + json.dumps({"type": "compacted", "payload": {"pre_tokens": 90_000}}) + "\n"
                ).encode("utf-8")
                cx_oversized_full = (
                    json.dumps({"type": "event_msg", "payload": {"type": "user_message", "message": "cx oversized " + ("c" * 320)}}) + "\n"
                ).encode("utf-8")
                cx_split = 260
                cx_path.write_bytes(cx_complete + cx_oversized_full[:cx_split])

                _PARSE_CACHE.clear()
                cx_mid = read_codex_context(transcript_path=cx_path, home=root)
                self.assertEqual(cx_mid["compactions"], 1)
                self.assertEqual(cx_mid["total_turns"], 1)
                cx_doc = json.loads(cache_file.read_text(encoding="utf-8"))
                cx_key = context_mod._prefix_cache_key("codex", cx_path)
                self.assertEqual(cx_doc["entries"][cx_key]["prefix_end"], len(cx_complete))

                cx_tail = (
                    json.dumps({"type": "token_usage_record", "payload": {"usage": {"input_tokens": 12_000, "cached_input_tokens": 6_000}}}) + "\n"
                ).encode("utf-8")
                with cx_path.open("ab") as fh:
                    fh.write(cx_oversized_full[cx_split:] + cx_tail)

                _PARSE_CACHE.clear()
                cx_done = read_codex_context(transcript_path=cx_path, home=root)
                self.assertEqual(cx_done["state"], "ready")
                self.assertEqual(cx_done["compactions"], 1)
                self.assertEqual(cx_done["total_turns"], 2)
                self.assertEqual(cx_done["turns"], 1)
                cx_doc2 = json.loads(cache_file.read_text(encoding="utf-8"))
                self.assertEqual(
                    cx_doc2["entries"][cx_key]["prefix_end"],
                    len(cx_complete) + len(cx_oversized_full),
                )
            finally:
                context_mod.MAX_TRANSCRIPT_BYTES = orig_max
                _PARSE_CACHE.clear()


if __name__ == "__main__":
    unittest.main()
