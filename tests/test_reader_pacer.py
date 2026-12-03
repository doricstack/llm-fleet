#!/usr/bin/env python3
"""The pacer reader: the machine's run slots, read through pacer's own status.

Every case runs a real stub command that prints what `pacer.py status --json`
prints, so the reader is held to the same contract the tool keeps: the switch,
each slot and who holds it, and, from the version that records them, the
callers waiting for a slot and the runs that finished. A field the tool did not
send is reported as not sent rather than as nothing, and a command that fails
in any way is a failed source, never an idle machine.
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import tracemalloc
import unittest
import inspect

import paths  # noqa: F401  (puts the plugin root on the path)

from config.loader import load_config
from readers import pacer

# A stand-in for pacer.py: prints the scenario file's status, records the words
# it was given, and for `on` or `off` writes the switch into the scenario first.
STUB = """\
import json, sys
scenario_path, words = sys.argv[1], sys.argv[2:]
with open(scenario_path + ".calls", "a", encoding="utf-8") as calls:
    calls.write(json.dumps(words) + "\\n")
scenario = json.load(open(scenario_path, encoding="utf-8"))
if words and words[0] == "watch":
    if scenario.get("watch_sleep"):
        import time
        time.sleep(scenario["watch_sleep"])
    if scenario.get("watch_raw") is not None:
        sys.stdout.write(scenario["watch_raw"])
    elif scenario.get("watch") is not None:
        sys.stdout.write(json.dumps(scenario["watch"]))
    sys.exit(scenario.get("watch_exit", 0))
if scenario.get("exit"):
    if scenario.get("stderr_hex"):
        sys.stderr.buffer.write(bytes.fromhex(scenario["stderr_hex"]))
    else:
        sys.stderr.write(scenario.get("stderr", "pacer: refused"))
    sys.exit(scenario["exit"])
if scenario.get("sleep"):
    import time
    time.sleep(scenario["sleep"])
if words and words[0] in ("on", "off"):
    scenario["status"]["enabled"] = words[0] == "on"
    json.dump(scenario, open(scenario_path, "w", encoding="utf-8"))
sys.stdout.write(scenario.get("raw") or json.dumps(scenario["status"]))
"""

# A pid no process can hold: the reader asks the machine for each held slot's
# working directory, and a pid a live process happened to own would give this
# slot its project, wherever that process was running (the mutation harness saw
# one on 2026-11-26).
PID_THAT_CANNOT_EXIST = 2 ** 31 - 1
HOLDER = {"pid": PID_THAT_CANNOT_EXIST, "repo": "llm-fleet-private", "started_at": "2026-10-20T10:00:00Z"}
STARTED = 1792490400.0  # 2026-10-20T10:00:00Z


def status(**overrides) -> dict:
    document = {
        "enabled": True, "source": "missing", "reason": "no switch file",
        "path": "/state/pacer-switch.json",
        "config": {"slots": 4, "workers_per_run": 6, "qos": "utility", "nice": 10},
        "slots": [{"slot": 0, "busy": True, "holder": HOLDER},
                  {"slot": 1, "busy": False, "holder": None},
                  {"slot": 2, "busy": False, "holder": None},
                  {"slot": 3, "busy": False, "holder": None}],
    }
    document.update(overrides)
    return document


class PacerCase(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name).resolve()
        self.stub = self.root / "pacer_stub.py"
        self.stub.write_text(STUB, encoding="utf-8")
        self.scenario = self.root / "scenario.json"

    def tearDown(self) -> None:
        self.directory.cleanup()

    def given(self, **scenario) -> None:
        scenario.setdefault("status", status())
        self.scenario.write_text(json.dumps(scenario), encoding="utf-8")

    def calls(self) -> list[list[str]]:
        log = Path(str(self.scenario) + ".calls")
        if not log.exists():
            return []
        return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]

    def config(self, enabled: bool = True, command: object = "stub", seconds: int = 8,
               job_state_bytes: int | None = None) -> dict:
        document: dict = {"stateDir": str(self.root / "state"),
                          "timeouts": {"commandSeconds": seconds},
                          "sources": {"pacer": {"enabled": enabled}}}
        if job_state_bytes is not None:
            document["limits"] = {"jobStateBytes": job_state_bytes}
        if command == "stub":
            command = [sys.executable, str(self.stub), str(self.scenario)]
        if command is not None:
            document["sources"]["pacer"]["command"] = command
        path = self.root / "config.json"
        path.write_text(json.dumps(document), encoding="utf-8")
        return load_config(str(path), environ={**os.environ, "HOME": str(self.root / "user")})

    def read(self, **options) -> dict:
        return pacer.read_pacer(self.config(**options))


class StateTests(PacerCase):
    def test_a_source_switched_off_reads_nothing_and_runs_nothing(self):
        self.given()
        result = self.read(enabled=False)
        self.assertEqual(result["state"], "disabled")
        self.assertEqual(result["slots"], [])
        self.assertEqual(self.calls(), [])

    def test_a_source_switched_on_without_a_command_is_refused_by_name(self):
        # Like every other source, switching it on means naming what to read.
        from config.loader import ConfigError
        with self.assertRaises(ConfigError) as caught:
            self.config(command=None)
        self.assertIn("sources.pacer.command", str(caught.exception))

    def test_the_packaged_default_reads_nothing(self):
        # Pacer is tooling a person may not run, so the stock install has it off.
        config = load_config(None, environ={"HOME": str(self.root / "user")})
        result = pacer.read_pacer(config)
        self.assertEqual(result["state"], "disabled")
        self.assertEqual(result["slots"], [])

    def test_a_document_that_names_no_command_is_unconfigured(self):
        # A caller that hands over a source with no command gets nothing run.
        config = dict(self.config())
        config["sources"] = dict(config["sources"], pacer={"enabled": True, "command": None})
        result = pacer.read_pacer(config)
        self.assertEqual(result["state"], "unconfigured")
        self.assertEqual(result["errors"], [])

    def test_a_command_that_is_not_on_the_path_is_unavailable_and_named(self):
        result = self.read(command=["pacer-that-is-not-installed-anywhere"])
        self.assertEqual(result["state"], "unavailable")
        self.assertEqual(result["slots"], [])
        self.assertIn("not on PATH", result["errors"][0]["reason"])

    def test_the_status_is_asked_for_as_json_and_the_watchdog_beside_it(self):
        # The default reading holds a slot, so the watchdog is asked too: its
        # report is the only thing that says whether that held run is wedged.
        self.given()
        self.read()
        self.assertEqual(self.calls(), [["status", "--json"], ["watch", "--json"]])


class ReadyTests(PacerCase):
    def test_each_slot_is_read_with_who_holds_it_and_since_when(self):
        self.given()
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertEqual(result["slotCount"], 4)
        self.assertEqual(result["workersPerRun"], 6)
        self.assertEqual(result["slots"][0], {"slot": 0, "busy": True, "pid": PID_THAT_CANNOT_EXIST,
                                              "repo": "llm-fleet-private", "name": None,
                                              "project": None, "startedAt": STARTED})
        self.assertEqual(result["slots"][1], {"slot": 1, "busy": False, "pid": None,
                                              "repo": None, "name": None, "project": None,
                                              "startedAt": None})
        self.assertEqual(sum(1 for slot in result["slots"] if slot["busy"]), 1)

    def test_slots_beyond_the_configured_pool_are_read_as_pacer_reports_them(self):
        # `config set slots` can shrink the pool while the files for the higher
        # slots remain, and pacer reports every file it finds. That is real
        # state, so the section reads it instead of failing whole.
        listed = [{"slot": 0, "busy": True, "holder": HOLDER}]
        listed += [{"slot": number, "busy": False, "holder": None} for number in range(1, 8)]
        self.given(status=status(slots=listed))
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertEqual(result["slotCount"], 4)
        self.assertEqual(len(result["slots"]), 8)
        self.assertEqual(result["errors"], [])

    def test_a_listing_shorter_than_the_pool_is_refused(self):
        # A pool slot missing from the listing would be counted as free in
        # "N of M busy", so it fails by name instead.
        self.given(status=status(slots=[{"slot": 0, "busy": True, "holder": HOLDER}]))
        result = self.read()
        self.assertEqual(result["state"], "failed")
        self.assertEqual(result["errors"][0]["reason"], "the status lists 1 of 4 slots")

    def test_a_pool_slot_missing_behind_a_higher_file_is_refused(self):
        # Length alone cannot tell a shrink from a hole: four files plus one
        # above the pool still lists a pool with a slot missing, and the pane
        # would draw the hole as free.
        listed = [{"slot": number, "busy": False, "holder": None}
                  for number in (0, 1, 2, 4, 5)]
        self.given(status=status(slots=listed))
        result = self.read()
        self.assertEqual(result["state"], "failed")
        self.assertEqual(result["errors"][0]["reason"], "the status lists 3 of 4 slots")

    def test_a_repeated_slot_number_is_refused(self):
        # The same slot drawn twice would count its run twice in "N of M busy".
        listed = [{"slot": 0, "busy": True, "holder": HOLDER},
                  {"slot": 0, "busy": True, "holder": HOLDER},
                  {"slot": 1, "busy": False, "holder": None},
                  {"slot": 2, "busy": False, "holder": None},
                  {"slot": 3, "busy": False, "holder": None}]
        self.given(status=status(slots=listed))
        result = self.read()
        self.assertEqual(result["state"], "failed")
        self.assertEqual(result["errors"][0]["reason"], "the status has a slot the pane cannot read")

    def test_the_switch_is_read_with_where_its_answer_came_from(self):
        self.given(status=status(enabled=False, source="file", reason="switched off"))
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertIs(result["enabled"], False)
        self.assertEqual(result["switchSource"], "file")
        self.assertEqual(result["reason"], "switched off")

    def test_waiting_and_recent_runs_not_sent_are_named_as_not_sent(self):
        # The first pacer keeps no record of a caller waiting for a slot. A
        # count of nought would say nobody waits, which nobody measured.
        self.given()
        result = self.read()
        self.assertIsNone(result["waiting"])
        self.assertIsNone(result["recent"])
        self.assertIsNone(result["version"])

    def test_waiting_callers_and_recent_runs_are_read_when_sent(self):
        self.given(status=status(
            version=1,
            waiting=[{"pid": 7, "repo": "shared-tools", "since": "2026-10-20T10:05:00Z"}],
            recent=[{"ts": "2026-10-20T09:59:00Z", "repo": "shared-tools", "wait_s": 12.5,
                     "run_s": 300.0, "exit": 0, "slot": 2, "mode": "on"},
                    {"ts": "2026-10-20T09:50:00Z", "repo": "web-app", "wait_s": 0.0,
                     "run_s": None, "exit": 75, "slot": None, "mode": "refused",
                     "reason": "memory pressure"}]))
        result = self.read()
        self.assertEqual(result["version"], 1)
        self.assertEqual(result["waiting"], [{"pid": 7, "repo": "shared-tools",
                                              "since": STARTED + 300}])
        self.assertEqual(result["recent"][0], {
            "at": STARTED - 60, "repo": "shared-tools", "waitSeconds": 12.5,
            "runSeconds": 300.0, "exit": 0, "slot": 2, "mode": "on", "reason": None})
        self.assertEqual(result["recent"][1]["mode"], "refused")
        self.assertEqual(result["recent"][1]["reason"], "memory pressure")
        self.assertIsNone(result["recent"][1]["runSeconds"])

    def test_a_run_record_missing_its_exit_or_time_is_dropped_not_guessed(self):
        self.given(status=status(recent=[
            {"ts": "2026-10-20T09:59:00Z", "repo": "a", "wait_s": 1, "run_s": 2, "mode": "on"},
            {"repo": "b", "wait_s": 1, "run_s": 2, "exit": 0, "mode": "on"},
            {"ts": "yesterday", "repo": "c", "wait_s": 1, "run_s": 2, "exit": 0, "mode": "on"},
            {"ts": "2026-10-20T09:59:00Z", "repo": "d", "wait_s": 1, "run_s": 2, "exit": 1,
             "mode": "on"}]))
        result = self.read()
        self.assertEqual([run["repo"] for run in result["recent"]], ["d"])
        self.assertEqual(result["recent"][0]["exit"], 1)

    def test_a_busy_slot_whose_holder_is_damaged_stays_busy_with_no_holder(self):
        # The lock decides busy, not the file text: a holder that cannot be read
        # leaves the slot taken by somebody nobody can name.
        self.given(status=status(slots=[
            {"slot": 0, "busy": True, "holder": "garbage"},
            {"slot": 1, "busy": True, "holder": {"pid": "x", "repo": 5, "started_at": "soon"}}],
            config={"slots": 2, "workers_per_run": 6}))
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertEqual([slot["busy"] for slot in result["slots"]], [True, True])
        self.assertEqual([slot["repo"] for slot in result["slots"]], [None, None])
        self.assertEqual([slot["startedAt"] for slot in result["slots"]], [None, None])

    def test_a_free_slot_names_no_holder_even_when_one_was_left_behind(self):
        self.given(status=status(slots=[
            {"slot": 0, "busy": False, "holder": HOLDER},
            {"slot": 1, "busy": False, "holder": None}],
            config={"slots": 2, "workers_per_run": 6}))
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertEqual([(slot["pid"], slot["repo"], slot["startedAt"]) for slot in result["slots"]],
                         [(None, None, None), (None, None, None)])

    def test_slots_listed_out_of_order_come_back_in_order(self):
        self.given(status=status(slots=[
            {"slot": 2, "busy": False, "holder": None},
            {"slot": 0, "busy": True, "holder": HOLDER},
            {"slot": 1, "busy": False, "holder": None}],
            config={"slots": 3, "workers_per_run": 6}))
        result = self.read()
        self.assertEqual([slot["slot"] for slot in result["slots"]], [0, 1, 2])
        self.assertEqual([slot["busy"] for slot in result["slots"]], [True, False, False])

    def test_a_time_with_no_zone_is_not_placed(self):
        self.given(status=status(slots=[
            {"slot": 0, "busy": True, "holder": {**HOLDER, "started_at": "2026-10-20T10:00:00"}}],
            config={"slots": 1, "workers_per_run": 6}))
        result = self.read()
        self.assertEqual(result["slots"][0]["repo"], HOLDER["repo"])
        self.assertIsNone(result["slots"][0]["startedAt"])

    def test_a_switch_source_pacer_does_not_name_is_not_passed_on(self):
        self.given(status=status(source="somewhere"))
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertIsNone(result["switchSource"])

    def test_a_switch_source_of_the_wrong_shape_is_not_passed_on(self):
        # A document is not a set member; the reader must not crash asking it.
        for source in ({"where": "file"}, ["file"]):
            with self.subTest(source=source):
                self.given(status=status(source=source))
                result = self.read()
                self.assertEqual(result["state"], "ready")
                self.assertIsNone(result["switchSource"])

    def test_an_extreme_moment_does_not_crash_the_read(self):
        # Pacer wrote the date and this reader must place it or leave it out,
        # never crash on a timestamp the platform refuses to convert.
        self.given(status=status(slots=[
            {"slot": 0, "busy": True,
             "holder": {**HOLDER, "started_at": "9999-12-31T23:59:59-23:59"}}],
            config={"slots": 1, "workers_per_run": 6}))
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertEqual(result["slots"][0]["repo"], HOLDER["repo"])

    def test_a_waiter_with_no_time_is_dropped_not_placed(self):
        self.given(status=status(waiting=[{"pid": 1, "repo": "a"},
                                          {"pid": 2, "repo": "b", "since": "2026-10-20T10:00:00Z"}]))
        result = self.read()
        self.assertEqual([caller["repo"] for caller in result["waiting"]], ["b"])

    def test_a_repo_name_past_the_question_limit_is_kept_whole(self):
        long_repo = "r" * 500
        self.given(status=status(slots=[{"slot": 0, "busy": True,
                                         "holder": {**HOLDER, "repo": long_repo}}],
                                 config={"slots": 1, "workers_per_run": 6}))
        result = self.read()
        self.assertEqual(result["slots"][0]["repo"], long_repo)


class FailureTests(PacerCase):
    def test_a_command_that_exits_nonzero_is_failed_with_its_exit(self):
        self.given(exit=3)
        result = self.read()
        self.assertEqual(result["state"], "failed")
        self.assertEqual(result["slots"], [])
        self.assertIn("exit 3", result["errors"][0]["reason"])

    def test_output_that_is_not_json_is_failed(self):
        self.given(raw="pacer: waiting for a slot")
        result = self.read()
        self.assertEqual(result["state"], "failed")
        self.assertIn("not JSON", result["errors"][0]["reason"])

    def test_an_answer_too_deep_to_parse_is_failed_rather_than_escaping(self):
        # A body nested past the parser's depth bound makes json raise
        # RecursionError, which is not a ValueError. It is refused as unreadable
        # JSON like any other answer, and a host whose interpreter is shallower
        # reaches the same line at a much smaller bound, so the read keeps the
        # section's failed state and its reason instead of escaping with neither.
        deep = "[" * 200000 + "]" * 200000
        self.given(raw=deep)
        result = self.read(job_state_bytes=len(deep) + 1)
        self.assertEqual(result["state"], "failed")
        self.assertIn("not JSON", result["errors"][0]["reason"])

    def test_a_document_without_slots_or_switch_is_failed_by_name(self):
        for broken, word in ((status(slots="none"), "slots"),
                             (status(enabled="yes"), "enabled"),
                             (status(config={"slots": "four"}), "slots"),
                             ([1, 2], "object")):
            with self.subTest(word=word):
                self.given(status=broken)
                result = self.read()
                self.assertEqual(result["state"], "failed")
                self.assertIn(word, result["errors"][0]["reason"])

    def test_a_slot_the_reader_cannot_read_fails_the_count_rather_than_freeing_it(self):
        # A dropped slot would read as one more free slot than the machine has.
        damaged = status()
        damaged["slots"][2] = {"slot": "two", "busy": True}
        unlisted = status()
        unlisted["slots"] = unlisted["slots"][:3]
        for broken, word in ((damaged, "cannot read"), (unlisted, "3 of 4")):
            with self.subTest(word=word):
                self.given(status=broken)
                result = self.read()
                self.assertEqual(result["state"], "failed")
                self.assertIn(word, result["errors"][0]["reason"])
                self.assertEqual(result["slots"], [])

    def test_more_slots_than_a_machine_has_is_failed(self):
        many = [{"slot": number, "busy": False, "holder": None}
                for number in range(pacer.MAX_SLOTS + 1)]
        self.given(status=status(slots=many, config={"slots": pacer.MAX_SLOTS + 1}))
        result = self.read()
        self.assertEqual(result["state"], "failed")
        self.assertIn("slots", result["errors"][0]["reason"])

    def test_a_command_that_overruns_its_timeout_is_failed_not_waited_on(self):
        self.given(sleep=5)
        result = self.read(seconds=1)
        self.assertEqual(result["state"], "failed")
        self.assertIn("timed out", result["errors"][0]["reason"])


class LivenessTests(PacerCase):
    """The watchdog's reading of a held slot, read beside the status.

    `pacer.py watch --json` classifies each held slot as finished, healthy,
    suspect or wedge, and exits 1 when it saw anything suspect. That exit is an
    answer, not a failure. A pacer too old to have the command, one that fails,
    overruns or prints something else leaves today's drawing exactly as it was:
    the liveness look is an extra, never the section's own health.
    """

    def watch(self, *slots: dict, **overrides) -> dict:
        document = {
            "version": 3, "kill_requested": False, "kill_allowed": False,
            "slots": list(slots),
            "summary": {"finished": 0, "healthy": 0, "suspect": 0, "wedge": 0},
            "alert": True,
        }
        document.update(overrides)
        return document

    @staticmethod
    def held(number: int, state: str, **overrides) -> dict:
        reading = {"slot": number, "state": state, "reason": "the slot's child is gone",
                   "holder": HOLDER, "child_pid": PID_THAT_CANNOT_EXIST, "child_start": STARTED,
                   "age_s": 812.5, "persisted_s": 0.0, "killable": False, "killed": False}
        reading.update(overrides)
        return reading

    def liveness(self, result: dict, number: int) -> dict | None:
        for slot in result["slots"]:
            if slot["slot"] == number:
                return slot.get("liveness")
        raise AssertionError("no slot {0} in the reading".format(number))

    def test_a_suspect_slot_carries_the_watchdogs_reading_on_its_row(self):
        self.given(watch=self.watch(self.held(0, "suspect")))
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertEqual(self.calls(), [["status", "--json"], ["watch", "--json"]])
        self.assertEqual(self.liveness(result, 0),
                         {"state": "suspect", "reason": "the slot's child is gone",
                          "ageSeconds": 812.5, "unchangedSeconds": 0.0})
        # A slot the watchdog did not name is drawn as it was, not guessed at.
        self.assertIsNone(self.liveness(result, 1))
        self.assertEqual(result["errors"], [])

    def test_a_wedge_carries_how_long_its_condition_has_stood(self):
        self.given(watch=self.watch(self.held(0, "wedge", persisted_s=120.5)))
        reading = self.liveness(self.read(), 0)
        self.assertIsNotNone(reading)
        assert reading is not None
        self.assertEqual(reading["state"], "wedge")
        self.assertEqual(reading["unchangedSeconds"], 120.5)

    def test_non_finite_seconds_do_not_reach_the_snapshot(self):
        holder = self.held(0, "wedge", age_s="overflow", persisted_s="overflow")
        raw = json.dumps(self.watch(holder)).replace('"overflow"', '1e400')
        self.given(watch_raw=raw)
        result = self.read()
        self.assertEqual(result["state"], "ready")
        reading = self.liveness(result, 0)
        self.assertIsNotNone(reading)
        self.assertIsNone(reading["ageSeconds"])
        self.assertIsNone(reading["unchangedSeconds"])
        json.dumps(result, allow_nan=False)

    def test_an_unhashable_watch_state_drops_only_its_own_entry(self):
        self.given(watch=self.watch(self.held(1, []), self.held(0, "suspect")))
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertEqual(self.liveness(result, 0)["state"], "suspect")
        self.assertEqual(result["errors"], [])

    def test_watch_liveness_cannot_cross_between_holders_of_the_same_slot(self):
        for holder in ({**HOLDER, "pid": 101},
                       {**HOLDER, "started_at": "2026-10-20T10:01:00Z"},
                       None):
            with self.subTest(holder=holder):
                self.given(watch=self.watch(self.held(0, "wedge", holder=holder)))
                result = self.read()
                self.assertEqual(result["state"], "ready")
                self.assertEqual(result["slots"][0]["pid"], HOLDER["pid"])
                self.assertIsNone(self.liveness(result, 0))

    def test_watch_requires_a_holder_start_time_to_confirm_identity(self):
        holder = {key: value for key, value in HOLDER.items() if key != "started_at"}
        document = status()
        document["slots"][0]["holder"] = holder
        self.given(status=document, watch=self.watch(self.held(0, "wedge", holder=holder)))
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertEqual(result["slots"][0]["pid"], HOLDER["pid"])
        self.assertIsNone(self.liveness(result, 0))

    def test_the_watchdogs_suspect_exit_is_an_answer_not_a_failure(self):
        # The watchdog exits 1 when anything is suspect, which is the very case
        # this read exists for; refusing it would hide the wedge it just found.
        self.given(watch=self.watch(self.held(0, "suspect")), watch_exit=1)
        result = self.read()
        self.assertEqual(result["state"], "ready")
        reading = self.liveness(result, 0)
        self.assertIsNotNone(reading)
        assert reading is not None
        self.assertEqual(reading["state"], "suspect")

    def test_a_watch_read_that_fails_or_is_missing_leaves_the_status_alone(self):
        cases = {
            # A pacer from before the watchdog: the command is a usage error.
            "an older tool": {"watch_raw": "usage: pacer.py watch [--json] [--kill]",
                              "watch_exit": 2},
            "output that is not JSON": {"watch_raw": "pacer: no such command"},
            "a document that is not a watch report": {"watch_raw": '{"slots": "none"}'},
            "nothing at all": {},
        }
        for word, scenario in cases.items():
            with self.subTest(word=word):
                self.given(**scenario)
                result = self.read()
                self.assertEqual(result["state"], "ready")
                self.assertEqual(result["errors"], [])
                self.assertEqual(result["slots"][0]["repo"], HOLDER["repo"])
                self.assertIsNone(self.liveness(result, 0))

    def test_oversized_or_deeply_nested_watch_output_leaves_status_intact(self):
        for raw in ("x" * 65537, "[" * 2000 + "]" * 2000):
            with self.subTest(size=len(raw)):
                self.given(watch_raw=raw)
                result = self.read()
                self.assertEqual(result["state"], "ready")
                self.assertEqual(result["errors"], [])
                self.assertEqual(result["slots"][0]["repo"], HOLDER["repo"])
                self.assertIsNone(self.liveness(result, 0))

    def test_oversized_lsof_output_drops_only_the_project(self):
        listing = self.root / "listing"
        listing.write_bytes("p{0}\nn/path/should-not-be-used\n".format(PID_THAT_CANNOT_EXIST).encode()
                            + b"x" * 4096)
        if os.name == "nt":
            (self.root / "lsof.cmd").write_bytes(b'@type "%FLEET_LISTING%"\r\n')
        else:
            lookup = self.root / "lsof"
            lookup.write_bytes(b'#!/bin/sh\nexec /bin/cat "$FLEET_LISTING"\n')
            lookup.chmod(0o700)
        environ = {**os.environ, "PATH": str(self.root) + os.pathsep + os.defpath,
                   "FLEET_LISTING": str(listing)}
        self.given(watch=self.watch(self.held(0, "wedge")))
        config = self.config()
        config["limits"]["jobStateBytes"] = 2048
        result = pacer.read_pacer(config, environ=environ)
        self.assertEqual(result["state"], "ready")
        self.assertEqual(self.liveness(result, 0)["state"], "wedge")
        self.assertIsNone(result["slots"][0]["project"])

    @unittest.skipIf(os.name == "nt", "lsof fallback uses a POSIX executable")
    def test_a_slow_directory_lookup_uses_filtered_environment_and_the_watch_budget(self):
        calls = self.root / "calls"
        command = self.root / "pacer"
        answers = {
            "status": json.dumps(status()),
            "watch": json.dumps(self.watch(self.held(0, "suspect"))),
        }
        for word, answer in answers.items():
            (self.root / word).write_bytes(answer.encode("utf-8"))
        command.write_bytes(
            b'#!/bin/sh\nprintf "%s %s\\n" "$1" "$2" >> "$FLEET_CALLS"\n'
            b'exec /bin/cat "$FLEET_FIXTURES/$1"\n')
        command.chmod(0o700)
        lookup_log = self.root / "lookup"
        lookup = self.root / "lsof"
        lookup.write_bytes(
            b'#!/bin/sh\nprintf "%s" "${ANTHROPIC_FLEET_TEST-unset}" > "$FLEET_LOOKUP_LOG"\n'
            b'exec /bin/sleep 10\n')
        lookup.chmod(0o700)
        environ = {**os.environ, "PATH": str(self.root) + os.pathsep + os.defpath,
                   "ANTHROPIC_FLEET_TEST": "fixture", "FLEET_LOOKUP_LOG": str(lookup_log),
                   "FLEET_CALLS": str(calls), "FLEET_FIXTURES": str(self.root)}
        config = self.config(command=[str(command)], seconds=3)
        started = time.monotonic()
        # The lookup's own budget is longer than the read's, so only the shared
        # deadline can cut it; a lookup handed a fresh budget of its own would
        # run past the elapsed bound instead of finishing with the read.
        result = pacer.read_pacer(config, environ=environ, root_seconds=10)
        elapsed = time.monotonic() - started
        self.assertEqual(result["state"], "ready")
        self.assertEqual(calls.read_text(encoding="utf-8").splitlines(),
                         ["status --json", "watch --json"])
        self.assertEqual(self.liveness(result, 0)["state"], "suspect")
        self.assertEqual(lookup_log.read_text(encoding="utf-8"), "unset")
        self.assertIsNone(result["slots"][0]["project"])
        self.assertLess(elapsed, 3.9)

    def test_a_watch_that_overruns_is_dropped_instead_of_failing_the_section(self):
        self.given(watch=self.watch(self.held(0, "suspect")), watch_sleep=2)
        result = self.read(seconds=1)
        self.assertEqual(result["state"], "ready")
        self.assertEqual(result["errors"], [])
        self.assertIsNone(self.liveness(result, 0))

    def test_the_watchdog_is_not_asked_on_a_machine_with_no_held_slot(self):
        # With nothing held the answer is a list of finished slots, which the
        # pane draws just as it draws no liveness at all: the extra call buys
        # nothing, and the live refresh makes it every second.
        self.given(status=status(slots=[
            {"slot": 0, "busy": False, "holder": None},
            {"slot": 1, "busy": False, "holder": None},
            {"slot": 2, "busy": False, "holder": None},
            {"slot": 3, "busy": False, "holder": None}]),
            watch=self.watch(self.held(0, "suspect")))
        self.assertEqual(self.read()["state"], "ready")
        self.assertEqual(self.calls(), [["status", "--json"]])

    def test_a_state_the_watchdog_does_not_name_and_a_slot_it_never_listed_are_dropped(self):
        self.given(watch=self.watch(
            self.held(0, "zombie"),
            self.held(9, "wedge"),
            {"slot": "zero", "state": "suspect"}))
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertIsNone(self.liveness(result, 0))

    def test_watch_text_is_cut_like_every_other_words_from_the_tool(self):
        self.given(watch=self.watch(self.held(0, "suspect", reason="r" * 500)))
        reading = self.liveness(self.read(), 0)
        self.assertIsNotNone(reading)
        assert reading is not None
        self.assertLessEqual(len(reading["reason"]), 200)

    def test_a_free_slot_gets_no_liveness_even_when_the_watchdog_names_it(self):
        self.given(watch=self.watch(self.held(0, "suspect"), self.held(1, "wedge")))
        result = self.read()
        reading = self.liveness(result, 0)
        self.assertIsNotNone(reading)
        assert reading is not None
        self.assertEqual(reading["state"], "suspect")
        self.assertIsNone(self.liveness(result, 1))


class SwitchTests(PacerCase):
    def test_switch_diagnostics_bound_both_streams_while_the_command_runs(self):
        self.stub.write_bytes(
            b'import sys\n'
            b'for stream in (sys.stdout.buffer, sys.stderr.buffer):\n'
            b'    stream.write(b"out " if stream is sys.stdout.buffer else b"error ")\n'
            b'    for _ in range(1024):\n'
            b'        stream.write(b"x" * 4096)\n'
            b'sys.exit(1)\n')
        config = self.config()
        tracemalloc.start()
        try:
            result = pacer.set_pacer(config, False)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertTrue(result["errors"][0]["reason"].startswith("error "))
        self.assertLess(peak, 1024 * 1024)

    def test_switching_off_runs_the_command_with_off_and_reads_the_answer(self):
        self.given()
        result = pacer.set_pacer(self.config(), False)
        self.assertEqual(result["state"], "ready")
        self.assertIs(result["enabled"], False)
        self.assertEqual(self.calls()[0], ["off"])

    def test_switching_on_says_on(self):
        self.given(status=status(enabled=False, source="file"))
        result = pacer.set_pacer(self.config(), True)
        self.assertIs(result["enabled"], True)
        self.assertEqual(self.calls()[0], ["on"])

    def test_a_switch_the_command_refuses_is_failed_with_its_words(self):
        self.given(exit=1, stderr="cannot write the switch file")
        result = pacer.set_pacer(self.config(), False)
        self.assertEqual(result["state"], "failed")
        self.assertIn("cannot write the switch file", result["errors"][0]["reason"])

    def test_a_refusal_in_bytes_that_are_not_text_is_still_said(self):
        self.given(exit=2, stderr_hex="ff6e6f207772697465")
        result = pacer.set_pacer(self.config(), False)
        self.assertEqual(result["state"], "failed")
        self.assertIn("no write", result["errors"][0]["reason"])
        self.assertEqual(self.calls()[0], ["off"])

    def test_the_switch_and_the_read_after_it_share_one_time_limit(self):
        # Each call takes most of the limit, so a read given a limit of its own
        # would answer after the caller stopped waiting for the switch. The
        # times are wide enough that process start on a loaded machine does not
        # decide the outcome: the switch finishes with several seconds to spare,
        # and the read is given only what is left, which is less than its sleep.
        self.given(sleep=10)
        result = pacer.set_pacer(self.config(seconds=16), False)
        self.assertEqual(result["state"], "failed")
        self.assertIn("switched off", result["errors"][0]["reason"])
        self.assertEqual(self.calls(), [["off"], ["status", "--json"]])

    def test_a_switch_that_never_answers_is_failed_in_time(self):
        self.given(sleep=5)
        result = pacer.set_pacer(self.config(seconds=1), False)
        self.assertEqual(result["state"], "failed")
        self.assertIn("did not answer in time", result["errors"][0]["reason"])

    def test_a_switch_that_ended_reports_no_diagnostic_as_nothing(self):
        # The process has ended, so a reader thread that has not stored its last
        # bytes yet has nothing to say, and must not be called an unanswered switch.
        import queue
        empty: "queue.Queue[bytes]" = queue.Queue(maxsize=1)
        self.assertEqual(pacer._last_bytes(empty, time.monotonic() - 1), b"")
        full: "queue.Queue[bytes]" = queue.Queue(maxsize=1)
        full.put(b"cannot write the switch file")
        self.assertEqual(pacer._last_bytes(full, time.monotonic() - 1),
                         b"cannot write the switch file")

    def test_a_refusal_that_says_nothing_is_still_a_refusal(self):
        self.given(exit=1, stderr="")
        result = pacer.set_pacer(self.config(), False)
        self.assertEqual(result["state"], "failed")
        self.assertEqual(result["errors"][0]["reason"], "the switch refused it")

    def test_the_command_line_exits_nonzero_only_when_a_switch_failed(self):
        path = self.root / "config.json"
        self.config()
        self.given(exit=1, stderr="cannot write the switch file")
        self.assertEqual(pacer.main(["--config", str(path), "--set", "off"]), 1)
        # A read that failed is a document to draw, not a failed command.
        self.assertEqual(pacer.main(["--config", str(path)]), 0)
        self.given()
        self.assertEqual(pacer.main(["--config", str(path), "--set", "off"]), 0)

    def test_a_source_switched_off_moves_no_switch(self):
        self.given()
        result = pacer.set_pacer(self.config(enabled=False), False)
        self.assertEqual(result["state"], "disabled")
        self.assertEqual(self.calls(), [])


class ProjectTests(PacerCase):
    """Which project an occupied slot is running for: the row says it, the reader reads it."""

    def test_a_stalled_project_file_cannot_outlive_the_shared_read_deadline(self):
        project = self.root / "slow-project"
        project.mkdir()
        marker = project / ".git"
        marker.write_bytes(b"gitdir: missing\n")
        answer = status()
        answer["slots"][0]["holder"] = {**HOLDER, "cwd": str(project)}
        self.given(status=answer)
        self.config(seconds=2)
        # An isolated audit hook holds this exact file open as a stalled mount
        # would. The hook goes away with the child when the read returns.
        probe = """
import json, sys, time
sys.path.insert(0, sys.argv[1])
from config.loader import load_config
from readers.pacer import read_pacer
held = []
def delay(event, args):
    if event == 'open' and args[0] == sys.argv[2]:
        held.append(True)
        time.sleep(5)
sys.addaudithook(delay)
config = load_config(sys.argv[3])
start = time.monotonic()
result = read_pacer(config)
print(json.dumps([held, time.monotonic() - start, result]))
"""
        output = subprocess.check_output(
            [sys.executable, "-c", probe, str(Path(pacer.__file__).resolve().parents[1]),
             str(marker), str(self.root / "config.json")], timeout=15)
        held, elapsed, result = json.loads(output)
        self.assertTrue(held)
        self.assertEqual(result["state"], "ready")
        self.assertLess(elapsed, 3.5)
        self.assertIsNone(result["slots"][0]["project"])

    def test_a_slot_names_the_project_its_run_started_in(self):
        # A real process in a real folder: the slot's pid is the only thing
        # pacer publishes, and the folder is read from the process, not guessed
        # from its name. A platform with no lsof cannot answer, so it says so
        # rather than failing a read that is only unavailable there. The lookup
        # is given more room than production's bound, because a loaded machine
        # can take longer than three seconds to answer for a live pid.
        if shutil.which("lsof") is None:
            self.skipTest("no lsof on this platform")
        project = self.root / "my-project"
        project.mkdir()
        worker = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
                                  cwd=str(project))
        try:
            self.given(status=status(slots=[
                {"slot": 0, "busy": True,
                 "holder": {"pid": worker.pid, "repo": "feat-one",
                            "started_at": "2026-10-20T10:00:00Z"}},
                {"slot": 1, "busy": False, "holder": None},
                {"slot": 2, "busy": False, "holder": None},
                {"slot": 3, "busy": False, "holder": None}]))
            self.assertEqual(pacer.read_pacer(self.config(), root_seconds=60)["slots"][0]["project"],
                             "my-project")
        finally:
            worker.terminate()
            worker.wait(timeout=10)

    def test_the_production_lookup_bound_is_the_default(self):
        # The seam exists for a loaded machine's test; a caller that names no
        # bound, which is every production caller, still reads the kernel's
        # process table with the three-second bound.
        for function, parameter in ((pacer.read_pacer, "root_seconds"),
                                    (pacer._roots, "seconds")):
            self.assertEqual(inspect.signature(function).parameters[parameter].default,
                             pacer.ROOT_SECONDS)

    def test_a_root_pacer_reports_is_read_rather_than_looked_up(self):
        # When pacer names the folder, that word is the answer: the pid is not
        # asked, so a run whose process has left still says where it ran.
        self.given(status=status(slots=[
            {"slot": 0, "busy": True,
             "holder": {"pid": PID_THAT_CANNOT_EXIST, "repo": "feat-one", "cwd": "/work/from-pacer",
                        "started_at": "2026-10-20T10:00:00Z"}},
            {"slot": 1, "busy": False, "holder": None},
            {"slot": 2, "busy": False, "holder": None},
            {"slot": 3, "busy": False, "holder": None}]))
        self.assertEqual(self.read()["slots"][0]["project"], "from-pacer")

    def test_a_project_past_the_question_limit_is_kept_whole(self):
        # The folder is another tool's word: it reaches the pane bounded, not
        # whatever length a person happened to name it.
        long_name = "p" * 400
        self.given(status=status(slots=[
            {"slot": 0, "busy": True,
             "holder": {"pid": PID_THAT_CANNOT_EXIST, "repo": "feat-one", "cwd": "/work/" + long_name,
                        "started_at": "2026-10-20T10:00:00Z"}},
            {"slot": 1, "busy": False, "holder": None},
            {"slot": 2, "busy": False, "holder": None},
            {"slot": 3, "busy": False, "holder": None}]))
        project = self.read()["slots"][0]["project"]
        self.assertEqual(project, long_name)

    def test_pacer_names_keep_spaces_and_use_the_name_bound(self):
        first = {"slot": 0, "busy": True, "name": "a  b\u034f" + "n" * 20,
                 "holder": {"pid": 42, "repo": "to\u034fken=abc12345",
                            "cwd": str(self.root / ("p  " + "x" * 35))}}
        self.given(status=status(slots=[first, *status()["slots"][1:]]))
        config = self.config()
        config["limits"].update(questionCharacters=5, nameCharacters=16)
        result = pacer.read_pacer(config)
        slot = result["slots"][0]
        self.assertEqual(slot["name"], "a  b" + "n" * 12)
        self.assertEqual(slot["project"], "p  " + "x" * 13)
        self.assertEqual(slot["repo"], "[masked]")

    def test_a_repository_of_spaces_alone_names_nothing(self):
        # The blank rule every display field keeps: spaces alone are no name,
        # and a real name keeps the spaces its folder gave it.
        self.given(status=status(slots=[
            {"slot": 0, "busy": True, "name": "   ",
             "holder": {"pid": PID_THAT_CANNOT_EXIST, "repo": "   ",
                        "started_at": "2026-10-20T10:00:00Z"}},
            {"slot": 1, "busy": False, "holder": None},
            {"slot": 2, "busy": False, "holder": None},
            {"slot": 3, "busy": False, "holder": None}]))
        first = self.read()["slots"][0]
        self.assertIsNone(first["repo"])
        self.assertIsNone(first["name"])

    def test_a_waiter_or_a_finished_run_drops_a_name_of_spaces(self):
        document = status(waiting=[{"pid": 5, "repo": "   ",
                                    "since": "2026-10-20T10:00:00Z"}],
                          recent=[{"exit": 0, "repo": "   ",
                                   "ts": "2026-10-20T10:00:00Z"}])
        self.given(status=document)
        result = self.read()
        self.assertIsNone(result["waiting"][0]["repo"])
        self.assertIsNone(result["recent"][0]["repo"])

    def test_a_project_folder_of_spaces_alone_names_nothing(self):
        # A folder the process really sits in, named with spaces alone: the
        # project is a display field, so it reads nothing rather than a blank
        # cell. A folder of spaces alone cannot be made on Windows, which
        # drops trailing spaces from a name, and a platform with no lsof
        # cannot answer at all.
        if os.name == "nt":
            self.skipTest("Windows drops trailing spaces from a folder name, so it cannot be made there")
        if shutil.which("lsof") is None:
            self.skipTest("no lsof on this platform")
        project = self.root / "   "
        project.mkdir()
        worker = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
                                  cwd=str(project))
        try:
            self.given(status=status(slots=[
                {"slot": 0, "busy": True,
                 "holder": {"pid": worker.pid, "repo": "feat-one",
                            "started_at": "2026-10-20T10:00:00Z"}},
                {"slot": 1, "busy": False, "holder": None},
                {"slot": 2, "busy": False, "holder": None},
                {"slot": 3, "busy": False, "holder": None}]))
            self.assertIsNone(pacer.read_pacer(self.config(), root_seconds=60)["slots"][0]["project"])
        finally:
            worker.terminate()
            worker.wait(timeout=10)

    def test_a_slot_keeps_the_name_pacer_gave_it(self):
        # The reserved slot is named rather than numbered, and the number stays
        # for the pane's own keys.
        self.given(status=status(slots=[
            {"slot": 0, "busy": True, "name": "Long (reserved)",
             "holder": {"pid": PID_THAT_CANNOT_EXIST, "repo": "long-run",
                        "started_at": "2026-10-20T10:00:00Z"}},
            {"slot": 1, "busy": False, "holder": None},
            {"slot": 2, "busy": False, "holder": None},
            {"slot": 3, "busy": False, "holder": None}]))
        first = self.read()["slots"][0]
        self.assertEqual(first["name"], "Long (reserved)")
        self.assertEqual(first["slot"], 0)

    def test_a_slot_whose_folder_cannot_be_read_names_no_project(self):
        # A pid that belongs to nothing is not a project called nothing.
        self.given(status=status(slots=[
            {"slot": 0, "busy": True,
             "holder": {"pid": PID_THAT_CANNOT_EXIST, "repo": "feat-one",
                        "started_at": "2026-10-20T10:00:00Z"}},
            {"slot": 1, "busy": False, "holder": None},
            {"slot": 2, "busy": False, "holder": None},
            {"slot": 3, "busy": False, "holder": None}]))
        self.assertIsNone(self.read()["slots"][0]["project"])

    def test_a_worktree_names_the_project_it_belongs_to(self):
        # A run in a worktree is working on the repository, and the worktree's
        # own name is already the Worktree column: the folder is asked which
        # repository owns it rather than read as a name.
        project = self.root / "workbench"
        project.mkdir()
        (project / ".git").mkdir()
        worktree = self.root / "elsewhere" / "perf-zod"
        worktree.mkdir(parents=True)
        (worktree / ".git").write_text(
            "gitdir: " + str(project / ".git" / "worktrees" / "perf-zod") + "\n",
            encoding="utf-8")
        self.assertEqual(pacer._project(7, {7: worktree}), "workbench")
        # A folder outside any repository is its own name, which is what a
        # scratch copy of a tree is.
        scratch = self.root / "mut2" / "w2"
        scratch.mkdir(parents=True)
        self.assertEqual(pacer._project(8, {8: scratch}), "w2")
        # A pid nobody can place is no project, not one called nothing.
        self.assertIsNone(pacer._project(9, {}))


if __name__ == "__main__":
    unittest.main()
