"""Session attribution against synthetic parent messages and on-disk Codex rollouts."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import paths  # noqa: F401  (adds the plugin root)
from config import load_config
from readers.codex_usage import _candidates, read_codex_usage


STAMP = "2024-01-02T00:00:00Z"
LIMITS = {"sessionUsageFiles": 20, "agentTranscriptBytes": 64 * 1024}


def message(role, block):
    return {"type": role, "message": {"role": role, "content": [block]}}


def invocation(tool="mcp__codex__codex", identifier="call-a", **arguments):
    return message("assistant", {"type": "tool_use", "id": identifier,
                                 "name": tool, "input": arguments})


def result(identifier="call-a", **body):
    return message("user", {"type": "tool_result", "tool_use_id": identifier,
                            "content": [{"type": "text", "text": json.dumps(body)}]})


def record(kind, **payload):
    return {"timestamp": STAMP, "type": kind, "payload": payload}


def meta(thread, parent=None, role=None):
    payload = {"id": thread, "session_id": thread}
    if parent is not None:
        payload["parent_thread_id"] = parent
    if role is not None:
        payload["agent_role"] = role
    return record("session_meta", **payload)


def context(model="model-a", turn="turn-a"):
    return record("turn_context", turn_id=turn, model=model)


def tokens(thread="root-a", turn="turn-a", response="response-a", **counts):
    return record("token_usage_record", thread_id=thread, session_id=thread,
                  turn_id=turn, response_id=response, usage=counts)


class CodexUsageTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.day = self.root / "2024" / "01" / "02"
        self.day.mkdir(parents=True)
        self.parent = [invocation(), result(threadId="root-a")]

    def rollout(self, name, *records):
        path = self.day / ("rollout-" + name + ".jsonl")
        data = b"".join(json.dumps(row).encode() + b"\n" for row in records)
        path.write_bytes(data)
        return path

    def read(self, parent=None, **limits):
        records = self.parent if parent is None else parent
        return read_codex_usage(iter(records), self.root, LIMITS | limits)

    def test_default_configuration_reads_linked_rollout(self):
        limits = load_config(environ={"HOME": str(self.root)})["limits"]
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=7))
        reading = read_codex_usage(self.parent, self.root, limits)
        self.assertEqual(reading["runs"][0]["requests"][0]["output"], 7)

    def test_session_usage_has_an_independent_default_switch(self):
        sources = load_config(environ={"HOME": str(self.root)})["sources"]
        self.assertEqual((sources["statusline"]["enabled"], sources["sessionUsage"]["enabled"]),
                         (False, True))

    def test_generated_answer_cannot_link_a_rollout(self):
        self.rollout("example-id", meta("example-id"), context(), tokens("example-id", output_tokens=91))
        text = json.dumps({"thread_id": "example-id"})
        for generated in ({"result": text}, {"content": text},
                          {"content": [{"type": "text", "text": text}]}):
            with self.subTest(generated=generated):
                reading = self.read([invocation(), result(**generated)])
                run, = reading["runs"]
                self.assertEqual((run["runId"], run["requests"]), ("tool:call-a", []))
                self.assertIn("usage not recorded for this session", reading["incomplete"])

    def test_other_mcp_servers_cannot_impersonate_the_broker(self):
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=7))
        tool = invocation("mcp__example__broker_call_tool", name="codex.review")
        reading = self.read([tool, result(thread_id="root-a")])
        self.assertEqual((reading["runs"], reading["state"]), ([], "empty"))

    def test_thread_total_preserves_turn_usage_without_request_ids(self):
        self.rollout("root-a", meta("root-a"), context(), tokens(response=None, output_tokens=10),
                     context("model-b", "turn-b"), tokens(turn="turn-b", response=None, output_tokens=20),
                     record("token_usage_record", thread_token_usage={"output_tokens": 30}))
        rows = self.read()["runs"]
        self.assertCountEqual([(r["model"], [u["output"] for u in r["requests"]], r["calls"])
                               for r in rows], [("model-a", [10], None), ("model-b", [20], None)])

    def test_thread_total_preserves_each_observed_model(self):
        self.rollout("root-a", meta("root-a"), context(), context("model-b", "turn-b"),
                     record("token_usage_record", turn_id="turn-b", thread_token_usage={"output_tokens": 7}))
        reading = self.read()
        models = {run["model"]: run["requests"] for run in reading["runs"]}
        self.assertEqual(set(models), {None, "model-a", "model-b"})
        self.assertEqual((models["model-a"], models["model-b"]), ([], []))
        self.assertEqual([req["output"] for req in models[None]], [7])
        self.assertIn("usage not recorded for this session", reading["incomplete"])

    def test_unmeasured_turn_of_a_measured_model_is_incomplete(self):
        self.rollout("root-a", meta("root-a"), context(),
                     tokens(input_tokens=10, cached_input_tokens=2, output_tokens=4),
                     context("model-a", "turn-b"))
        reading = self.read()
        run, = reading["runs"]
        self.assertEqual([req["output"] for req in run["requests"]], [4])
        self.assertIn("usage not recorded for this session", reading["incomplete"])
        self.assertIsNone(run["calls"])

    def test_rollout_limit_bounds_discovery_without_a_matching_root(self):
        for index in range(128):
            self.rollout(f"other-{index}")
        reading = self.read(sessionUsageFiles=1)
        self.assertIn("rollout directory entry limit reached", reading["incomplete"])
        self.assertEqual(reading["runs"][0]["requests"], [])
        visited = []

        @contextmanager
        def counted_scan(folder):
            def counted_entries(listing):
                for entry in listing:
                    visited.append(entry.name)
                    yield entry

            with os.scandir(folder) as listing:
                yield counted_entries(listing)

        problems = set()
        retained = list(_candidates(self.root.resolve(), 1, problems, scan=counted_scan))
        self.assertIn("rollout directory entry limit reached", problems)
        self.assertEqual(len(visited), 17)  # Sixteen names and one lookahead for overflow.
        self.assertEqual(len(retained), 13)  # Three of the sixteen names were date folders.

    def test_shell_arithmetic_observes_only_nested_command_substitutions(self):
        for expression, expected in (("$((codex + 1))", 0), ("$((1 + $(codex exec sample)))", 1)):
            for argument in (expression, f'"{expression}"'):
                with self.subTest(argument=argument):
                    reading = self.read([invocation("Bash", command="echo " + argument)])
                    self.assertEqual(len(reading["runs"]), expected)

    def test_here_document_and_array_mentions_leave_a_complete_empty_reading(self):
        for command in ("cat <<END\ncodex exec\nEND", "items=(codex exec)"):
            with self.subTest(command=command):
                reading = self.read([invocation("Bash", command=command)])
                self.assertEqual((reading["state"], reading["runs"], reading["incomplete"]),
                                 ("empty", [], []))

    def test_wrapped_conditional_launch_is_partial_even_with_a_rollout_nearby(self):
        self.rollout("other", meta("other"), context(), tokens("other", output_tokens=3))
        command = "if true; then env -u MODEL timeout -k 2 30 nohup bash -c 'codex exec'; fi"
        reading = self.read([invocation("Bash", command=command)])
        self.assertEqual((reading["state"], reading["incomplete"]),
                         ("ready", ["usage not recorded for this session"]))
        run, = reading["runs"]
        self.assertEqual((run["calls"], run["requests"]), (None, []))

    def test_shell_wrappers_and_subcommands_observe_one_unmeasured_run(self):
        for command in ("timeout 600 codex exec sample", "nohup codex exec sample",
                        "nohup -- codex exec sample", "timeout --signal TERM 600 codex exec sample",
                        'echo "$(echo "$(codex exec sample)")"', 'echo "$(codex exec $(pwd))"',
                        "env X=1 codex exec sample", 'bash -c "codex exec sample"',
                        "value=$(codex exec sample)", 'echo "$(codex exec sample)"',
                        "(cd x && codex)", "echo 'unfinished\ncodex exec sample"):
            with self.subTest(command=command):
                reading = self.read([invocation("Bash", command=command)])
                self.assertEqual(reading["state"], "ready")
                self.assertEqual(reading["incomplete"], ["usage not recorded for this session"])
                run, = reading["runs"]
                self.assertIsNone(run["calls"])
                self.assertEqual(run["requests"], [])

    def test_shell_arguments_comments_and_quoted_commands_do_not_count_as_runs(self):
        for command in ("grep codex file", "echo codex", "ls ~/.codex",
                        "nohup -- echo codex", "timeout --signal TERM 600 echo codex",
                        """echo "$(echo '$(codex exec sample)')" """,
                        "X=/bin/codex echo ready", "timeout 600 echo codex", 'bash -c "echo codex"',
                        "echo '$(codex exec sample)'", "echo 'a\ncodex exec sample'",
                        "echo ready # codex exec sample", r"echo x\;codex exec sample"):
            with self.subTest(command=command):
                reading = self.read([invocation("Bash", command=command)])
                self.assertEqual((reading["state"], reading["runs"]), ("empty", []))

    def test_identical_thread_only_even_for_rollouts_in_the_same_minute(self):
        self.rollout("2024-01-02T00-00-00-foreign", meta("foreign"), context(), tokens("foreign", output_tokens=999))
        self.rollout("2024-01-02T00-00-00-root-a", meta("root-a"), context(), tokens(output_tokens=3))
        reading = self.read()
        self.assertEqual([run["runId"] for run in reading["runs"]], ["root-a"])
        self.assertEqual(reading["runs"][0]["requests"][0]["output"], 3)

    def test_nested_rollout_name_outside_the_date_layout_is_ignored(self):
        misplaced = self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=999))
        misplaced.rename(self.root / misplaced.name)
        reading = self.read()
        self.assertTrue(reading["incomplete"])
        self.assertFalse(any(run["requests"] for run in reading["runs"]))

    def test_repeat_delivery_and_grandchild_each_count_once(self):
        self.rollout("c", meta("grandchild", "child"), context(), tokens("grandchild", output_tokens=3))
        self.rollout("child", meta("child", "root-a", "worker"), context(), tokens("child", output_tokens=2))
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=1))
        parent = self.parent + [result(threadId="root-a"), invocation(identifier="call-b"),
                                result("call-b", thread_id="child")]
        runs = self.read(parent)["runs"]
        self.assertCountEqual([run["runId"] for run in runs], ["root-a", "child", "grandchild"])
        self.assertEqual(next(run["role"] for run in runs if run["runId"] == "child"), "worker")
        self.assertEqual(sum(run["calls"] for run in runs), 3)

    def test_cycle_terminates_and_foreign_cycle_stays_out(self):
        for thread, parent in (("root-a", "child"), ("child", "root-a"),
                               ("other", "other-child"), ("other-child", "other")):
            self.rollout(thread, meta(thread, parent), context(), tokens(thread, output_tokens=1))
        self.assertCountEqual([run["runId"] for run in self.read()["runs"]], ["root-a", "child"])

    def test_broker_target_and_snake_case_result_link_a_root(self):
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=3))
        broker = invocation("mcp__mcp-broker__broker_call_tool", name="codex.review")
        reading = self.read([broker, result(thread_id="root-a")])
        self.assertEqual(reading["runs"][0]["requests"][0]["output"], 3)

    def test_other_tool_result_cannot_supply_the_missing_codex_link(self):
        self.rollout("a", meta("foreign"), context(), tokens("foreign", output_tokens=999))
        reading = self.read([invocation(), result(result="no thread"), invocation("Read", "call-b"),
                             result("call-b", threadId="foreign")])
        self.assertTrue(reading["incomplete"])
        self.assertEqual(len(reading["runs"]), 1)
        self.assertFalse(reading["runs"][0]["requests"])

    def test_shell_launch_stays_visible_without_attributing_a_rollout(self):
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=999))
        reading = self.read([invocation("Bash", command="codex exec 'sample task'")])
        self.assertEqual(reading["state"], "ready")
        self.assertEqual(len(reading["runs"]), 1)
        self.assertIsNone(reading["runs"][0]["calls"])
        self.assertTrue(reading["incomplete"])
        self.assertFalse(reading["runs"][0]["requests"])

    def test_mentioning_codex_in_text_does_not_observe_a_launch(self):
        reading = self.read([invocation("Bash", command="echo 'codex exec sample'")])
        self.assertEqual(reading["state"], "empty")
        self.assertEqual(reading["runs"], [])

    def test_shell_separator_starts_a_command_but_quoted_separator_does_not(self):
        for command, state in (("echo ready && codex exec sample", "ready"),
                               ("echo 'ready && codex exec sample'", "empty")):
            with self.subTest(command=command):
                self.assertEqual(self.read([invocation("Bash", command=command)])["state"], state)

    def test_named_thread_without_rollout_stays_visible(self):
        reading = self.read()
        self.assertEqual([run["runId"] for run in reading["runs"]], ["root-a"])
        self.assertIsNone(reading["runs"][0]["model"])
        self.assertTrue(reading["incomplete"])

    def test_model_switch_keeps_the_same_run_and_uses_the_matching_turn(self):
        self.rollout("root-a", meta("root-a"), context("model-a", "turn-a"), context("model-b", "turn-b"),
                     tokens(turn="turn-a", output_tokens=2),
                     tokens(turn="turn-b", response="response-b", output_tokens=7))
        runs = self.read()["runs"]
        self.assertEqual([(r["runId"], r["model"], r["calls"], r["requests"][0]["output"])
                          for r in sorted(runs, key=lambda r: r["model"])],
                         [("root-a", "model-a", 1, 2), ("root-a", "model-b", 1, 7)])

    def test_missing_turn_context_preserves_usage_without_a_model(self):
        self.rollout("root-a", meta("root-a"), tokens(output_tokens=9))
        run, = self.read()["runs"]
        self.assertIsNone(run["model"])
        self.assertEqual(run["requests"][0]["output"], 9)

    def test_response_identity_deduplicates_checkpoints_across_timestamps(self):
        first = tokens(input_tokens=100, cached_input_tokens=40, output_tokens=10)
        repeat = dict(first, timestamp="2024-01-02T00:00:01Z")
        self.rollout("root-a", meta("root-a"), context(), first, repeat)
        run, = self.read()["runs"]
        self.assertIs(run["perRequest"], True)
        self.assertEqual(run["calls"], 1)
        self.assertEqual([r["requestId"] for r in run["requests"]], ["response-a"])

    def test_fuller_duplicate_fills_the_missing_measurements_without_a_second_call(self):
        self.rollout("root-a", meta("root-a"), context(), tokens(input_tokens=9, cached_input_tokens=3),
                     tokens(input_tokens=9, cached_input_tokens=3, output_tokens=5))
        run, = self.read()["runs"]
        self.assertEqual(run["calls"], 1)
        request, = run["requests"]
        self.assertEqual((request["newInput"], request["cacheRead"], request["output"]), (6, 3, 5))

    def test_response_counts_win_over_turn_and_thread_cumulative_counters(self):
        first = tokens(output_tokens=3)
        second = tokens(response="response-b", output_tokens=4)
        for event, cumulative in ((first, 3), (second, 7)):
            event["payload"].update(turn_token_usage={"output_tokens": cumulative},
                                    thread_token_usage={"output_tokens": cumulative})
        self.rollout("root-a", meta("root-a"), context(), first, second)
        run, = self.read()["runs"]
        self.assertEqual(run["calls"], 2)
        self.assertCountEqual([r["output"] for r in run["requests"]], [3, 4])

    def test_distinct_responses_with_equal_counts_are_distinct_calls(self):
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=3),
                     tokens(response="response-b", output_tokens=3))
        run, = self.read()["runs"]
        self.assertEqual(run["calls"], 2)
        self.assertCountEqual([r["requestId"] for r in run["requests"]], ["response-a", "response-b"])

    def test_only_thread_totals_remain_an_aggregate_without_a_call_count(self):
        base = {"thread_id": "root-a", "session_id": "root-a", "turn_id": "turn-a"}
        self.rollout("root-a", meta("root-a"), context(),
                     *(record("token_usage_record", **base, thread_token_usage={"output_tokens": n})
                       for n in (3, 7, 7)))
        run, = self.read()["runs"]
        self.assertIsNone(run["calls"])
        self.assertIs(run["perRequest"], False)
        self.assertEqual(sum(r["output"] for r in run["requests"]), 7)

    def test_aggregate_only_second_turn_keeps_its_own_model_and_subtotal(self):
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=3),
                     context("model-b", "turn-b"),
                     record("token_usage_record", thread_id="root-a", turn_id="turn-b",
                            turn_token_usage={"output_tokens": 12}, thread_token_usage={"output_tokens": 15}))
        by_model = {run["model"]: run for run in self.read()["runs"]}
        self.assertEqual(set(by_model), {"model-a", "model-b"})
        self.assertEqual([r["output"] for r in by_model["model-a"]["requests"]], [3])
        self.assertEqual([r["output"] for r in by_model["model-b"]["requests"]], [12])
        self.assertEqual(by_model["model-a"]["calls"], 1)
        self.assertIsNone(by_model["model-b"]["calls"])
        self.assertIs(by_model["model-b"]["perRequest"], False)

    def test_thread_checkpoint_exceeding_named_requests_cannot_be_added_or_silently_dropped(self):
        full = dict(input_tokens=10, cached_input_tokens=2, cache_write_input_tokens=0,
                    output_tokens=3, reasoning_output_tokens=1, total_tokens=13)
        latest = dict(full, output_tokens=9, total_tokens=19)
        self.rollout("root-a", meta("root-a"), context(), tokens(**full),
                     record("token_usage_record", thread_id="root-a", turn_id="turn-a",
                            thread_token_usage=latest))
        reading = self.read()
        runs = reading["runs"]
        total = sum(r["output"] for run in runs for r in run["requests"])
        self.assertIn(total, (3, 9))
        if total == 3:
            self.assertTrue(reading["incomplete"])
        else:
            self.assertTrue(any(run["calls"] is None and not run["perRequest"] for run in runs))

    def test_inclusive_input_and_reasoning_remain_disjoint_from_billable_buckets(self):
        self.rollout("root-a", meta("root-a"), context(),
                     tokens(input_tokens=100, cached_input_tokens=40, cache_write_input_tokens=0,
                            output_tokens=10, reasoning_output_tokens=4, total_tokens=110))
        run, = self.read()["runs"]
        self.assertEqual(run["requests"], [
            {"requestId": "response-a", "newInput": 60, "cacheRead": 40, "cacheWrite": 0,
             "output": 10, "reasoning": 4, "total": 110, "atEpoch": 1704153600}])

    def test_inconsistent_cached_input_does_not_produce_negative_new_input(self):
        self.rollout("root-a", meta("root-a"), context(),
                     tokens(input_tokens=3, cached_input_tokens=4, output_tokens=5))
        request, = self.read()["runs"][0]["requests"]
        self.assertIsNone(request["newInput"])
        self.assertEqual(request["output"], 5)

    def test_recorded_writes_have_their_own_bucket(self):
        self.rollout("root-a", meta("root-a"), context(),
                     tokens(input_tokens=100, cached_input_tokens=40, cache_write_input_tokens=7))
        request, = self.read()["runs"][0]["requests"]
        self.assertEqual((request["newInput"], request["cacheRead"], request["cacheWrite"]),
                         (53, 40, 7))

    def test_recorded_zero_and_missing_measurements_stay_distinct(self):
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=0))
        request, = self.read()["runs"][0]["requests"]
        self.assertEqual(request["output"], 0)
        for key in ("newInput", "cacheRead", "cacheWrite", "reasoning", "total"):
            self.assertIsNone(request[key], key)

    def test_inherited_foreign_usage_in_a_linked_file_stays_out(self):
        self.rollout("root-a", meta("root-a"), context(), tokens("foreign", output_tokens=999),
                     tokens(response="response-b", output_tokens=6))
        run, = self.read()["runs"]
        self.assertEqual([r["output"] for r in run["requests"]], [6])

    def test_spawn_metadata_uses_child_thread_identity_despite_shared_session_and_copied_history(self):
        child = meta("child")
        child["payload"].update(session_id="root-a",
                                source={"subagent": {"thread_spawn": {
                                    "parent_thread_id": "root-a", "agent_role": "explorer"}}})
        measured = tokens("child", turn="child-turn", response="child-response", output_tokens=4)
        measured["payload"]["session_id"] = "root-a"
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=3))
        self.rollout("child", child, meta("root-a"), context(), tokens(output_tokens=3),
                     context("child-model", "child-turn"), measured)
        by_thread = {run["runId"]: run for run in self.read()["runs"]}
        self.assertEqual(set(by_thread), {"root-a", "child"})
        self.assertEqual(by_thread["child"]["role"], "explorer")
        self.assertEqual(by_thread["child"]["model"], "child-model")
        self.assertEqual([r["output"] for r in by_thread["child"]["requests"]], [4])

    def test_child_history_boundary_excludes_inherited_untagged_records(self):
        child = meta("child", "root-a")
        child["payload"]["subagent_history_start_ordinal"] = 7
        copied = tokens(output_tokens=999)
        del copied["payload"]["thread_id"]
        copied["ordinal"] = 5
        measured = tokens("child", response="response-b", output_tokens=4)
        measured["ordinal"] = 7
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=3))
        self.rollout("b", child, copied, dict(context(), ordinal=6), measured)
        run = next(row for row in self.read()["runs"] if row["runId"] == "child")
        self.assertIsNone(run["model"])
        self.assertEqual([r["output"] for r in run["requests"]], [4])

    def test_bad_json_in_foreign_body_does_not_mark_healthy_linked_usage_partial(self):
        foreign = self.rollout("other", meta("other"))
        foreign.write_bytes(foreign.read_bytes() + b"{broken\n")
        self.rollout("root-a", meta("root-a"), context(),
                     tokens(input_tokens=8, cached_input_tokens=4, cache_write_input_tokens=0,
                            output_tokens=2, reasoning_output_tokens=1, total_tokens=10))
        reading = self.read()
        self.assertEqual(reading["state"], "ready")
        self.assertEqual(reading["incomplete"], [])

    def test_symlinked_rollout_cannot_read_measurements_outside_sessions(self):
        with TemporaryDirectory() as other:
            path = self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=999))
            outside = Path(other) / "foreign.jsonl"
            path.rename(outside)
            try:
                path.symlink_to(outside)
            except OSError as exc:
                self.skipTest(f"File symlinks unavailable on this filesystem: {exc}")
            reading = self.read()
            self.assertTrue(reading["incomplete"])
            self.assertFalse(any(run["requests"] for run in reading["runs"]))

    def test_older_rollouts_do_not_consume_the_content_budget(self):
        root = "2024-01-02T12-00-00-root-a"
        self.rollout(root, meta("root-a"), context(),
                     tokens(input_tokens=5, cached_input_tokens=1, output_tokens=3))
        for minute in range(4):
            old = self.rollout(f"2024-01-02T11-0{minute}-00-old-{minute}")
            old.write_bytes(b"invalid metadata\n")
        yesterday = self.day.with_name("01")
        yesterday.mkdir()
        (yesterday / "rollout-2024-01-01T23-59-59-old.jsonl").write_bytes(b"invalid metadata\n")
        reading = self.read(sessionUsageFiles=1)
        self.assertEqual(reading["incomplete"], [])
        self.assertEqual(reading["runs"][0]["requests"][0]["output"], 3)

    def test_failed_open_does_not_charge_a_file_whose_contents_were_never_read(self):
        (self.day / "rollout-z.jsonl").mkdir()
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=3))
        parent = self.parent + [invocation(identifier="second"), result("second", thread_id="z")]
        reading = self.read(parent, sessionUsageFiles=1)
        self.assertIn("unreadable or malformed linked rollout", reading["incomplete"])
        self.assertNotIn("rollout file limit reached", reading["incomplete"])
        self.assertEqual([r["output"] for run in reading["runs"] for r in run["requests"]], [3])

    def test_root_has_priority_then_newest_descendant_within_budget(self):
        self.rollout("2024-01-02T10-00-00-root-a", meta("root-a"), context(),
                     tokens(output_tokens=1))
        for minute in range(1, 5):
            thread = f"child-{minute}"
            self.rollout(f"2024-01-02T10-0{minute}-00-{thread}", meta(thread, "root-a"),
                         context(), tokens(thread, output_tokens=minute))
        reading = self.read(sessionUsageFiles=2)
        self.assertIn("rollout file limit reached", reading["incomplete"])
        self.assertCountEqual([(run["runId"], [r["output"] for r in run["requests"]])
                               for run in reading["runs"]], [("root-a", [1]), ("child-4", [4])])

    def test_filename_hint_requires_matching_root_metadata(self):
        self.rollout("2024-01-02T10-00-00-root-a", meta("foreign"))
        self.rollout("2024-01-02T11-00-00-other", meta("root-a"), context(),
                     tokens(output_tokens=999))
        reading = self.read()
        self.assertIn("usage not recorded for this session", reading["incomplete"])
        self.assertFalse(reading["runs"][0]["requests"])

    @unittest.skipIf(os.name == "nt", "Windows chmod does not revoke read access")
    def test_unreadable_linked_rollout_keeps_the_reason(self):
        path = self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=999))
        self.addCleanup(path.chmod, 0o600)
        path.chmod(0)
        reading = self.read()
        self.assertIn("unreadable or malformed linked rollout", reading["incomplete"])
        self.assertEqual(reading["state"], "failed")
        self.assertFalse(reading["runs"][0]["requests"])

    def test_overlong_session_meta_line_keeps_the_reason(self):
        header = meta("root-a")
        header["payload"]["padding"] = "x" * 256
        self.rollout("root-a", header, context(), tokens(output_tokens=999))
        reading = self.read(agentTranscriptBytes=128)
        self.assertIn("rollout metadata exceeds byte limit", reading["incomplete"])
        self.assertFalse(reading["runs"][0]["requests"])

    def test_symlinked_day_cannot_supply_a_rollout(self):
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=999))
        with TemporaryDirectory() as other:
            outside = Path(other) / "day"
            self.day.rename(outside)
            try:
                self.day.symlink_to(outside, target_is_directory=True)
            except OSError as exc:
                self.skipTest(f"Directory symlinks unavailable on this filesystem: {exc}")
            reading = self.read()
            self.assertIn("linked rollout directory refused", reading["incomplete"])
            self.assertFalse(reading["runs"][0]["requests"])

    def test_thread_path_traversal_in_result_stays_unlinked(self):
        reading = self.read([invocation(), result(thread_id="../x")])
        run, = reading["runs"]
        self.assertIn("usage not recorded for this session", reading["incomplete"])
        self.assertNotEqual(run["runId"], "../x")
        self.assertFalse(run["requests"])

    def test_file_limit_marks_incomplete_and_bounds_the_number_of_measured_runs(self):
        parent = []
        for name in ("first", "second", "third"):
            self.rollout(name, meta(name), context(), tokens(name, output_tokens=1))
            parent.extend([invocation(identifier=name), result(name, threadId=name)])
        reading = self.read(parent, sessionUsageFiles=1)
        self.assertTrue(reading["incomplete"])
        self.assertEqual(sum(len(run["requests"]) for run in reading["runs"]), 1)

    def test_byte_limit_keeps_healthy_sibling_and_excludes_usage_beyond_bound(self):
        self.rollout("root-a", meta("root-a"), context(), tokens(output_tokens=1))
        self.rollout("b", meta("child", "root-a"), record("padding", text="x" * 2000),
                     context(), tokens("child", output_tokens=999))
        reading = self.read(agentTranscriptBytes=1200)
        self.assertTrue(reading["incomplete"])
        self.assertEqual([r["output"] for run in reading["runs"] for r in run["requests"]], [1])

    def test_malformed_rollout_is_reported(self):
        path = self.rollout("root-a")
        path.write_bytes(b"{broken\n")
        reading = self.read()
        self.assertEqual(reading["state"], "failed")
        self.assertTrue(reading["incomplete"])

    def test_unconfigured_directory_has_its_own_state(self):
        reading = read_codex_usage(self.parent, None, LIMITS)
        self.assertEqual(reading["state"], "unconfigured")
        self.assertTrue(reading["reason"])

    def test_missing_configured_directory_has_its_own_state(self):
        reading = read_codex_usage(self.parent, self.root / "absent", LIMITS)
        self.assertEqual(reading["state"], "unavailable")
        self.assertTrue(reading["reason"])

    def test_successful_check_without_an_invocation_is_empty(self):
        self.rollout("foreign", meta("foreign"), context(), tokens("foreign", output_tokens=5))
        reading = self.read([])
        self.assertEqual((reading["provider"], reading["state"], reading["incomplete"], reading["runs"]),
                         ("codex", "empty", [], []))


    def broker(self, method, identifier, operation=None):
        arguments = {} if operation is None else {"operation_id": operation}
        return invocation("mcp__mcp-broker__broker_call_tool", identifier,
                          name="codex." + method, arguments=arguments)

    def test_broker_operation_joins_start_status_and_result_by_exact_id(self):
        self.rollout("root-a", meta("root-a"), context(),
                     tokens(input_tokens=8, cached_input_tokens=3, output_tokens=1))
        for linked in ("status", "result"):
            with self.subTest(linked=linked):
                records = [
                    self.broker("start-task", "start"),
                    result("start", operation_id="op-a", thread_id=None),
                    self.broker("task-status", "status", "op-a"),
                    result("status", thread_id="root-a" if linked == "status" else None),
                    self.broker("task-result", "result", "op-a"),
                    result("result", thread_id="root-a" if linked == "result" else None),
                ]
                reading = self.read(records)
                self.assertEqual(reading["incomplete"], [])
                run, = reading["runs"]
                self.assertEqual((run["runId"], run["calls"]), ("root-a", 1))

    def test_broker_operation_unresolved_starts_stay_distinct_through_polls(self):
        records = []
        for start, operation in (("first", "op-a"), ("second", "op-aa")):
            records.extend([self.broker("start-task", start, operation),
                            result(start, operation_id=operation, thread_id=None),
                            self.broker("task-status", "poll-" + start, operation),
                            result("poll-" + start, operation_id=operation, thread_id=None)])
        reading = self.read(records)
        self.assertEqual(reading["incomplete"], ["usage not recorded for this session"])
        self.assertEqual(len({run["runId"] for run in reading["runs"]}), 2)
        self.assertEqual(len(reading["runs"]), 2)
        self.assertTrue(all(run["calls"] is None for run in reading["runs"]))

    def test_close_supplies_thread_for_running_start_without_adding_a_run(self):
        self.rollout("root-a", meta("root-a"), context(),
                     tokens(input_tokens=8, cached_input_tokens=3, output_tokens=1))
        records = [self.broker("start-task", "start"),
                   result("start", status="running", operation_id="op-a"),
                   self.broker("close-task", "close", "op-a"),
                   result("close", thread_id="root-a")]
        reading = self.read(records)
        self.assertEqual(reading["incomplete"], [])
        run, = reading["runs"]
        self.assertEqual((run["runId"], run["calls"]), ("root-a", 1))

    def test_failed_close_preserves_successful_start_link(self):
        self.rollout("root-a", meta("root-a"), context(),
                     tokens(input_tokens=8, cached_input_tokens=3, output_tokens=1))
        error = result("close", thread_id="other")
        error["message"]["content"][0]["is_error"] = True
        records = [self.broker("start-task", "start"),
                   result("start", operation_id="op-a", thread_id="root-a"),
                   self.broker("close-task", "close", "op-a"), error]
        reading = self.read(records)
        self.assertEqual(reading["incomplete"], [])
        run, = reading["runs"]
        self.assertEqual((run["runId"], run["calls"]), ("root-a", 1))

    def test_failed_mcp_result_cannot_override_the_linked_start(self):
        records = [self.broker("start-task", "start"),
                   result("start", operation_id="op-a", thread_id="root-a"),
                   self.broker("close-task", "close", "op-a"),
                   result("close", isError=True, structuredContent={"thread_id": "other"})]
        self.assertEqual([run["runId"] for run in self.read(records)["runs"]], ["root-a"])

    def test_any_codex_method_can_name_the_operation_in_its_arguments(self):
        self.rollout("root-a", meta("root-a"), context(),
                     tokens(input_tokens=8, cached_input_tokens=3, output_tokens=1))
        records = [self.broker("start-task", "start"),
                   result("start", operation_id="op-a", status="running"),
                   self.broker("follow-up", "follow", "op-a"),
                   result("follow", thread_id="root-a")]
        reading = self.read(records)
        self.assertEqual(reading["incomplete"], [])
        run, = reading["runs"]
        self.assertEqual((run["runId"], run["calls"]), ("root-a", 1))

    def test_direct_codex_namespace_joins_by_operation(self):
        self.rollout("root-a", meta("root-a"), context(),
                     tokens(input_tokens=8, cached_input_tokens=3, output_tokens=1))
        for target in ("codex.close-task", "mcp__codex__close_task"):
            with self.subTest(target=target):
                records = [self.broker("start-task", "start"),
                           result("start", operation_id="op-a", status="running"),
                           invocation(target, "close", operation_id="op-a"),
                           result("close", thread_id="root-a")]
                reading = self.read(records)
                self.assertEqual(reading["incomplete"], [])
                run, = reading["runs"]
                self.assertEqual((run["runId"], run["calls"]), ("root-a", 1))

    def test_foreign_tool_with_codex_in_its_name_cannot_supply_a_thread(self):
        reading = self.read([invocation("mcp__docs__find_codex"),
                             result(thread_id="other")])
        self.assertEqual((reading["state"], reading["runs"]), ("empty", []))

    def test_orphan_close_without_a_thread_leaves_the_provider_empty(self):
        reading = self.read([self.broker("close-task", "close", "op-a"), result("close")])
        self.assertEqual((reading["state"], reading["runs"], reading["incomplete"]),
                         ("empty", [], []))

    def test_broker_operation_orphan_poll_needs_a_thread(self):
        records = [self.broker("task-status", "poll", "op-x"),
                   result("poll", operation_id="op-x", thread_id=None)]
        reading = self.read(records)
        self.assertEqual((reading["state"], reading["incomplete"], reading["runs"]),
                         ("empty", [], []))
        records += [self.broker("task-result", "last", "op-x"),
                    result("last", operation_id="op-x", thread_id="root-a")]
        self.assertEqual([run["runId"] for run in self.read(records)["runs"]], ["root-a"])

    def test_broker_operation_repeat_starts_join_only_their_own_polls(self):
        records = [self.broker("task-status", "poll", "op-aa"),
                   result("poll", thread_id="root-a")]
        for call, op in (("a", "op-a"), ("b", "op-aa"), ("c", "op-a")):
            records.extend([self.broker("start-task", call),
                            result(call, operation_id=op, thread_id=None)])
        runs = self.read(records)["runs"]
        self.assertEqual(len(runs), 2)
        self.assertEqual(sum(run["runId"] == "root-a" for run in runs), 1)

    def test_broker_operation_id_is_an_opaque_join_key(self):
        records = [self.broker("start-task", "start"),
                   result("start", operation_id="run.1", thread_id=None),
                   self.broker("task-result", "poll", "run.1"),
                   result("poll", thread_id="root-a")]
        self.assertEqual([run["runId"] for run in self.read(records)["runs"]], ["root-a"])

    def test_broker_operation_conflicting_orphan_polls_keep_one_unresolved_run(self):
        records = [self.broker("task-status", "poll", "op-x"),
                   result("poll", thread_id="root-a"),
                   self.broker("task-result", "last", "op-x"),
                   result("last", thread_id="root-b")]
        reading = self.read(records)
        self.assertEqual(reading["state"], "ready")
        self.assertEqual(reading["incomplete"], ["usage not recorded for this session"])
        run, = reading["runs"]
        self.assertNotIn(run["runId"], ("root-a", "root-b"))
        self.assertEqual(run["requests"], [])


if __name__ == "__main__":
    unittest.main()
