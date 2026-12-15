"""Tests for plugins/llm-fleet/readers/context.py (CC + OC + AGY realtime context & warnings)."""

from __future__ import annotations

from datetime import datetime, timezone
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
    TINY_CTX_GUARD,
    _parse_epoch_seconds,
    build_actionable_warnings,
    cap_primacy,
    compute_valley,
    compute_zone_and_q,
    distance_to_next_zone,
    primacy_fallback,
    read_context,
    read_opencode_context,
    recency_buffer,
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


if __name__ == "__main__":
    unittest.main()
