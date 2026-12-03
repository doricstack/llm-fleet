"""Read Gemini usage from shell tool results in the parent and worker transcripts."""

import json
from pathlib import Path
import tempfile
import unittest

import paths  # noqa: F401 (makes the installed plugin modules importable)
from readers.agy_usage import read_agy_usage


LIMITS = {"agentTranscriptBytes": 65536}
COMMAND = "agy --output-format json"


def invocation(identifier="use-1", command=COMMAND, tool="Bash"):
    block = {"type": "tool_use", "id": identifier, "name": tool,
             "input": {"command": command}}
    return {"type": "assistant", "message": {"role": "assistant", "content": [block]}}


def result(content, identifier="use-1", timestamp=None):
    block = {"type": "tool_result", "tool_use_id": identifier, "content": content}
    record = {"type": "user", "message": {"role": "user", "content": [block]}}
    if timestamp is not None:
        record["timestamp"] = timestamp
    return record


def measured(usage, **fields):
    return json.dumps({"status": "success", "usage": usage, **fields})


def reading(*records):
    return read_agy_usage(iter(records), LIMITS)


class AgyUsageTests(unittest.TestCase):
    def assertUnmeasured(self, document, identifier="use-1"):
        self.assertEqual(document["state"], "ready")
        self.assertIn("usage not recorded", " ".join(document["incomplete"]))
        self.assertEqual(len(document["runs"]), 1)
        self.assertEqual(document["runs"][0]["runId"], identifier)
        self.assertEqual(document["runs"][0]["requests"], [])

    def test_cached_input_and_reasoning_stay_separate_in_vendor_result(self):
        usage = {"input_tokens": 278, "cache_read_tokens": 30214, "output_tokens": 20,
                 "thinking_tokens": 4, "total_tokens": 298}
        text = measured(usage, conversation_id="sample-conversation", response="done",
                        duration_seconds=2, num_turns=3)
        document = reading(invocation(), result(text, timestamp="1970-01-01T00:01:00Z"))
        self.assertEqual(set(document), {"provider", "state", "reason", "incomplete", "runs"})
        self.assertEqual(document["provider"], "gemini")
        self.assertEqual(document["state"], "ready")
        self.assertEqual(document["runs"], [{
            "runId": "use-1", "model": None, "role": None, "calls": None, "perRequest": False,
            "requests": [{"requestId": None, "newInput": 278, "cacheRead": 30214,
                          "cacheWrite": None, "output": 20, "reasoning": 4,
                          "total": 298, "atEpoch": 60}],
        }])

    def test_optional_envelope_fields_can_all_be_absent(self):
        text = json.dumps({"usage": {"total_tokens": 99}})
        request = reading(invocation(), result(text))["runs"][0]["requests"][0]
        self.assertEqual(request, {"requestId": None, "newInput": None, "cacheRead": None,
                                  "cacheWrite": None, "output": None, "reasoning": None,
                                  "total": 99, "atEpoch": None})

    def test_all_explicit_zero_counts_survive(self):
        usage = dict.fromkeys(("input_tokens", "cache_read_tokens", "output_tokens",
                               "thinking_tokens", "total_tokens"), 0)
        request = reading(invocation(), result(measured(usage)))["runs"][0]["requests"][0]
        for key in ("newInput", "cacheRead", "output", "reasoning", "total"):
            with self.subTest(key=key):
                self.assertIs(type(request[key]), int)
                self.assertEqual(request[key], 0)

    def test_missing_total_is_never_computed(self):
        request = reading(invocation(), result(measured({"input_tokens": 4, "output_tokens": 6})))
        self.assertIsNone(request["runs"][0]["requests"][0]["total"])

    def test_invalid_counters_do_not_erase_a_valid_sibling(self):
        for value in (True, -1, 0.5, "9", None):
            with self.subTest(value=value):
                usage = {"input_tokens": value, "output_tokens": 6}
                request = reading(invocation(), result(measured(usage)))["runs"][0]["requests"][0]
                self.assertIsNone(request["newInput"])
                self.assertEqual(request["output"], 6)

    def test_command_and_parent_model_do_not_name_the_model_that_ran(self):
        use = invocation(command=COMMAND + " --model requested-model")
        use["message"]["model"] = "parent-model"
        document = reading(use, result(measured({"output_tokens": 1}, num_turns=7)))
        self.assertIsNone(document["runs"][0]["model"])
        self.assertIsNone(document["runs"][0]["calls"])

    def test_one_tool_id_delivered_twice_produces_one_measurement(self):
        use = invocation()
        reply = result(measured({"output_tokens": 9}))
        runs = reading(use, reply, use, reply)["runs"]
        self.assertEqual(len(runs), 1)
        self.assertEqual(len(runs[0]["requests"]), 1)
        self.assertEqual(runs[0]["requests"][0]["output"], 9)

    def test_parent_and_subagent_models_stay_with_their_tool_ids(self):
        def records(path):
            for line in path.read_bytes().splitlines():
                yield json.loads(line)

        with tempfile.TemporaryDirectory() as folder:
            files = []
            for identifier, model, output in (("parent-use", "model-a", 3), ("child-use", "model-b", 8)):
                path = Path(folder) / (identifier + ".jsonl")
                text = measured({"output_tokens": output}, model=model, conversation_id="same-id")
                pair = (invocation(identifier), result(text, identifier))
                path.write_bytes(b"".join(json.dumps(row).encode() + b"\n" for row in pair))
                files.append(path)
            document = read_agy_usage((row for path in files for row in records(path)), LIMITS)
        by_run = {run["runId"]: (run["model"], run["requests"][0]["output"])
                  for run in document["runs"]}
        self.assertEqual(by_run, {"parent-use": ("model-a", 3), "child-use": ("model-b", 8)})

    def test_interleaved_tool_results_match_by_id(self):
        runs = reading(invocation("one"), invocation("two"),
                       result(measured({"output_tokens": 2}), "two"),
                       result(measured({"output_tokens": 1}), "one"))["runs"]
        self.assertEqual({run["runId"]: run["requests"][0]["output"] for run in runs},
                         {"one": 1, "two": 2})

    def test_worker_result_cannot_measure_parent_with_same_tool_id(self):
        use = invocation() | {"sessionId": "parent"}
        reply = result(measured({"output_tokens": 90}, model="foreign"))
        for foreign in ({"sessionId": "other"}, {"sessionId": "parent", "agentId": "worker"},
                        {"sessionId": "parent", "isSidechain": True}):
            with self.subTest(foreign=foreign):
                self.assertUnmeasured(reading(use, reply | foreign))
                own = result(measured({"output_tokens": 3}, model="own")) | {"sessionId": "parent"}
                run, = reading(use, reply | foreign, own)["runs"]
                self.assertEqual((run["model"], run["requests"][0]["output"]), ("own", 3))

    def test_unrelated_tool_result_never_supplies_missing_usage(self):
        text = measured({"total_tokens": 500})
        self.assertUnmeasured(reading(invocation(), invocation("other", "echo output"),
                                      result(text, "other")))

    def test_plain_text_retains_run_and_marks_usage_missing(self):
        self.assertUnmeasured(reading(invocation(command="agy -p question"), result("20 tokens")))

    def test_response_json_is_not_the_cli_usage(self):
        text = json.dumps({"status": "success", "structured_output": {"usage": {"total_tokens": 71}}})
        self.assertUnmeasured(reading(invocation(), result(text)))

    def test_unrelated_json_is_not_usage(self):
        self.assertUnmeasured(reading(invocation(), result('{"count":7,"price":3}')))

    def test_missing_usage_object_retains_observed_invocation(self):
        text = json.dumps({"conversation_id": "conversation-2", "status": "success", "response": "done"})
        self.assertUnmeasured(reading(invocation(), result(text)))

    def test_missing_tool_result_retains_observed_invocation(self):
        self.assertUnmeasured(reading(invocation()))

    def test_good_sibling_remains_measured_when_one_run_lacks_usage(self):
        document = reading(invocation("plain"), result("done", "plain"), invocation("known"),
                           result(measured({"output_tokens": 4}), "known"))
        runs = {run["runId"]: run for run in document["runs"]}
        self.assertEqual(document["state"], "ready")
        self.assertTrue(document["incomplete"])
        self.assertEqual(runs["plain"]["requests"], [])
        self.assertEqual(runs["known"]["requests"][0]["output"], 4)

    def test_empty_transcript_reports_empty(self):
        document = reading()
        self.assertEqual(document["state"], "empty")
        self.assertEqual(document["incomplete"], [])
        self.assertEqual(document["runs"], [])

    def test_shell_argument_mention_does_not_create_a_run(self):
        for command in ("echo 'agy --output-format json'", "which agy", "agy-other --output-format json",
                        "echo $(printf x) agy", "echo `printf x` agy", "echo $((agy + 1))",
                        "items=(agy)", "grep agy file", "echo agy", "ls ~/.agy", "printf x > agy",
                        "printf x > file && echo 'a; agy'", "echo '$(agy)'",
                        "printf x > file # && agy", "timeout 60 grep agy file",
                        'bash -c "echo agy" agy', "cat <<'END'\nagy\nEND"):
            with self.subTest(command=command):
                document = reading(invocation(command=command), result(measured({"total_tokens": 8})))
                self.assertEqual(document["runs"], [])
                self.assertEqual(document["state"], "empty")

    def test_shell_operators_preserve_observation_without_attributing_stdout(self):
        for command in ("printf x > in.txt && " + COMMAND, "(cd sub && " + COMMAND + ")",
                        "$(" + COMMAND + ")", 'echo "$(' + COMMAND + ')"',
                        "{ " + COMMAND + "; }", "if true; then " + COMMAND + "; fi",
                        "cat < agy.txt | " + COMMAND):
            with self.subTest(command=command):
                self.assertUnmeasured(reading(invocation(command=command),
                                              result(measured({"total_tokens": 8}))))

    def test_wrapped_launches_are_observed_without_attributing_stdout(self):
        for command in ("timeout 600 " + COMMAND, "nohup " + COMMAND, "env X=1 " + COMMAND,
                        "timeout --foreground 600 " + COMMAND, "env -i X=1 " + COMMAND,
                        "command -- " + COMMAND, "exec " + COMMAND,
                        'bash -c "' + COMMAND + '"'):
            with self.subTest(command=command):
                self.assertUnmeasured(reading(invocation(command=command),
                                              result(measured({"total_tokens": 8}))))

    def test_env_unset_with_timeout_observes_launch_without_claiming_stdout(self):
        use = invocation(command="env --unset NAME timeout -s TERM -k 1 5 " + COMMAND)
        self.assertUnmeasured(reading(use, result(measured({"output_tokens": 17}))))

    def test_short_output_option_keeps_usage_unmeasured(self):
        use = invocation(command="agy -o json")
        self.assertUnmeasured(reading(use, result(measured({"output_tokens": 17}))))

    def test_non_shell_tool_cannot_claim_a_run(self):
        document = reading(invocation(tool="Read"), result(measured({"total_tokens": 5})))
        self.assertEqual(document["runs"], [])

    def test_text_block_tool_result_is_supported(self):
        content = [{"type": "text", "text": measured({"total_tokens": 11})}]
        run = reading(invocation(), result(content))["runs"][0]
        self.assertEqual(run["requests"][0]["total"], 11)

    def test_stream_json_is_unmeasured_even_with_a_terminal_result(self):
        terminal = measured({"total_tokens": 15}, type="result")
        for stream in (terminal, measured({"total_tokens": 99}, type="message") + "\n" + terminal):
            with self.subTest(stream=stream):
                self.assertUnmeasured(reading(invocation(command="agy --output-format stream-json"),
                                              result(stream)))

    def test_interrupted_stream_does_not_count_intermediate_usage(self):
        stream = measured({"total_tokens": 99}, type="message")
        self.assertUnmeasured(reading(invocation(command="agy --output-format stream-json"),
                                      result(stream)))

    def test_failed_invocation_can_still_record_usage(self):
        text = measured({"total_tokens": 21}, status="error", error="synthetic failure")
        reply = result(text)
        reply["message"]["content"][0]["is_error"] = True
        run = reading(invocation(), reply)["runs"][0]
        self.assertEqual(run["requests"][0]["total"], 21)

    def test_invalid_result_timestamp_is_unknown(self):
        run = reading(invocation(), result(measured({"total_tokens": 6}), timestamp="invalid"))["runs"][0]
        self.assertIsNone(run["requests"][0]["atEpoch"])

    def test_utf8_byte_limit_includes_its_exact_boundary(self):
        text = json.dumps({"response": "\u03bb", "usage": {"output_tokens": 4}}, ensure_ascii=False)
        limits = {"agentTranscriptBytes": len(text.encode("utf-8"))}
        document = read_agy_usage([invocation(), result(text)], limits)
        self.assertEqual(document["runs"][0]["requests"][0]["output"], 4)

    def test_one_byte_over_utf8_limit_is_unmeasured(self):
        text = json.dumps({"response": "\u03bb", "usage": {"output_tokens": 4}}, ensure_ascii=False)
        limits = {"agentTranscriptBytes": len(text.encode("utf-8")) - 1}
        document = read_agy_usage([invocation(), result(text)], limits)
        self.assertUnmeasured(document)
        self.assertIn("byte limit", document["reason"])
        self.assertIn(str(limits["agentTranscriptBytes"]), document["reason"])

    def test_missing_transcript_byte_limit_raises(self):
        with self.assertRaisesRegex(KeyError, "agentTranscriptBytes"):
            read_agy_usage([invocation(), result(measured({"output_tokens": 4}))], {})

    def test_malformed_parsed_record_cannot_establish_no_runs(self):
        document = reading(["not a transcript record"])
        self.assertEqual(document["state"], "unavailable")
        self.assertTrue(document["incomplete"])
        self.assertEqual(document["runs"], [])

    def test_powershell_relative_executable_path(self):
        use = invocation(command=r".\AGY.exe --output-format json", tool="PowerShell")
        run = reading(use, result(measured({"output_tokens": 7})))["runs"][0]
        self.assertEqual(run["requests"][0]["output"], 7)

    def test_stderr_redirect_preserves_agy_stdout(self):
        use = invocation(command=COMMAND + " 2>errors.log")
        run = reading(use, result(measured({"output_tokens": 8})))["runs"][0]
        self.assertEqual(run["requests"][0]["output"], 8)

    def test_external_program_named_cd_does_not_own_agy_stdout(self):
        use = invocation(command="/somewhere/cd; " + COMMAND)
        self.assertUnmeasured(reading(use, result(measured({"output_tokens": 17}))))

    def test_another_commands_stdout_cannot_supply_agy_usage(self):
        use = invocation(command=COMMAND + "; cat other.json")
        self.assertUnmeasured(reading(use, result(measured({"total_tokens": 27}))))

    def test_model_and_usage_are_taken_from_the_same_envelope(self):
        other = result(json.dumps({"status": "success", "model": "other-model"}))
        measured_result = result(measured({"output_tokens": 5}))
        run = reading(invocation(), other, measured_result)["runs"][0]
        self.assertIsNone(run["model"])
        self.assertEqual(run["requests"][0]["output"], 5)


if __name__ == "__main__":
    unittest.main()
