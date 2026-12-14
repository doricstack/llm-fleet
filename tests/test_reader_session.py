#!/usr/bin/env python3
"""What this session spent, and what it is running under.

The payload behind these figures is written by a renderer this repository does
not run, so the cases here are about the two ways a figure can go wrong without
anybody noticing: a field the payload never carried drawn as a zero, and a
payload this layer could not read drawn as a session that spent nothing.
"""

from contextlib import contextmanager, redirect_stderr
import io
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile
import unittest

import paths  # noqa: F401  (puts the plugin root on the path)
import sandbox

from config.loader import load_config
from readers import payload as payload_writer
from readers import session as session_reader
from readers.snapshot import read_snapshot


PAYLOAD = {
    "session_id": "c9e47808-8e26",
    "session_name": "llm-fleet-DSK-Oct-12",
    "cwd": "/tmp/project",
    "version": "2.0.1",
    "model": {"id": "claude-opus-5-5", "display_name": "Opus 5.5"},
    "output_style": "concise",
    "effort": "high",
    "thinking": {"enabled": True},
    "worktree": {"path": "/tmp/worktrees/task"},
    "pr": None,
    "cost": {"total_cost_usd": 12.5, "total_duration_ms": 900000,
             "total_api_duration_ms": 300000, "total_lines_added": 420,
             "total_lines_removed": 88},
    "context_window": {"total_input_tokens": 180000, "total_output_tokens": 24000,
                       "remaining_percentage": 42.5, "context_window_size": 200000,
                       "current_usage": {"cache_read_input_tokens": 900000,
                                         "cache_creation_input_tokens": 20000}},
    "rate_limits": {"five_hour": {"used_percentage": 61, "resets_at": 1790009999},
                    "seven_day": {"used_percentage": 22},
                    "spend_limit": {"used_percentage": 8}},
}


class SessionCase(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="fleet-session-"))
        self.addCleanup(shutil.rmtree, self.root, True)
        self.payload = self.root / "payload.json"

    def config(self, limits=None, **statusline):
        document = {"sources": {"statusline": {"enabled": True,
                                               "payload": str(self.payload)}}}
        document["sources"]["statusline"].update(statusline)
        if limits is not None:
            document["limits"] = limits
        path = self.root / "config.json"
        path.write_text(json.dumps(document), encoding="utf-8")
        return load_config(path, environ=sandbox.home_environment(self.root))

    def wrote(self, payload):
        self.payload.write_text(payload if isinstance(payload, str) else json.dumps(payload),
                                encoding="utf-8")

    def read(self, limits=None, **statusline):
        return session_reader.read_session(self.config(limits=limits, **statusline))


class LinkedUsageTests(SessionCase):
    def setUp(self):
        super().setUp()
        self.project = self.root / "projects" / "sample"
        self.project.mkdir(parents=True)
        self.rollouts = self.root / "rollouts"
        self.day = self.rollouts / "2024" / "01" / "02"
        self.day.mkdir(parents=True)
        self.config_path = self.root / "config.json"
        self.settings = {"providers": [{"id": "parent", "home": str(self.root)}],
                         "sources": {"statusline": {"enabled": False,
                                                    "codexSessions": str(self.rollouts)}}}

    def snapshot(self):
        self.config_path.write_bytes(json.dumps(self.settings).encode())
        config = load_config(self.config_path, environ=sandbox.home_environment(self.root))
        return read_snapshot(config, only=["session"], session_id="parent-a")["session"]

    def test_recorded_agy_and_codex_reach_this_session_with_statusline_off(self):
        from test_agy_usage import invocation, measured, result
        import test_codex_usage as codex

        parent = [invocation(), result(measured({"output_tokens": 11}, model="gemini-example")),
                  codex.invocation(), codex.result(threadId="root-a")]
        rollout = [codex.meta("root-a"), codex.context("codex-example"),
                   codex.tokens(output_tokens=29)]
        for path, rows in ((self.project / "parent-a.jsonl", parent),
                           (self.day / "rollout-root-a.jsonl", rollout)):
            path.write_bytes(b"".join(json.dumps(row).encode() + b"\n" for row in rows))
        usage = self.snapshot()["sessionUsage"]
        self.assertEqual(usage["sessionId"], "parent-a")
        observed = [(source["provider"], run["model"], run["requests"][0]["output"])
                    for source in usage["providers"] for run in source["runs"]]
        self.assertCountEqual(observed, [("gemini", "gemini-example", 11),
                                         ("codex", "codex-example", 29)])

    def test_ambiguous_parent_cannot_supply_session_usage(self):
        other = self.project.with_name("other")
        other.mkdir()
        for folder in (self.project, other):
            (folder / "parent-a.jsonl").write_bytes(b"{}\n")
        usage = self.snapshot()["sessionUsage"]
        self.assertIn("ambiguous", usage["reason"])
        self.assertEqual(usage["providers"], [])

    def test_session_usage_switch_disables_attribution(self):
        self.settings["sources"]["sessionUsage"] = {"enabled": False}
        self.assertEqual(self.snapshot()["sessionUsage"]["state"], "disabled")


class ParentSearchTests(SessionCase):
    """How the parent transcript is located in a provider home with many projects."""

    SESSION = "parent-b"
    CWD = "/work/zzz-target"
    FOLDER = "-work-zzz-target"
    UNSET = object()

    def setUp(self):
        super().setUp()
        from test_agy_usage import invocation, measured, result

        self.projects = self.root / "projects"
        self.projects.mkdir()
        self.records = [invocation(), result(measured({"output_tokens": 11}))]
        self.config_path = self.root / "config.json"
        self.settings = {"providers": [{"id": "parent", "home": str(self.root)}],
                         "sources": {"statusline": {"enabled": True,
                                                    "payload": str(self.payload)}}}

    def many(self, count=300):
        for index in range(count):
            (self.projects / "project-{0:03d}".format(index)).mkdir()

    def transcript(self, folder, name=None):
        target = self.projects / folder
        target.mkdir()
        path = target / ((name or self.SESSION) + ".jsonl")
        path.write_bytes(b"".join(json.dumps(row).encode() + b"\n" for row in self.records))
        return path

    def usage(self, cwd=UNSET):
        payload = {"session_id": self.SESSION}
        if cwd is not self.UNSET:
            payload["cwd"] = cwd
        self.wrote(payload)
        self.config_path.write_bytes(json.dumps(self.settings).encode())
        config = load_config(self.config_path, environ=sandbox.home_environment(self.root))
        return session_reader.read_session(config, session_id=self.SESSION)["sessionUsage"]

    def test_a_transcript_past_the_scan_bound_is_found_from_its_cwd(self):
        # The project folder sits after three hundred others, and the scan stops
        # at the configured bound. The cwd names the folder directly, so the
        # reading never needs that scan and the bound never decides the answer.
        self.many()
        self.transcript(self.FOLDER)
        usage = self.usage(cwd=self.CWD)
        self.assertEqual(usage["state"], "ready")
        outputs = [request["output"] for provider in usage["providers"]
                   for run in provider["runs"] for request in run["requests"]]
        self.assertEqual(outputs, [11])
        self.assertEqual(usage["incomplete"], [])

    def test_a_folder_fixed_before_a_directory_change_is_found_in_an_ancestor(self):
        # A session keeps the folder it started in, while its reported working
        # directory can move beneath it. The nearest parent holding this
        # session's transcript supplies the reading without a scan.
        self.transcript(self.FOLDER)
        usage = self.usage(cwd=self.CWD + "/sub/directory")
        self.assertEqual(usage["state"], "ready")
        outputs = [request["output"] for provider in usage["providers"]
                   for run in provider["runs"] for request in run["requests"]]
        self.assertEqual(outputs, [11])
        self.assertEqual(usage["incomplete"], [])

    def test_an_exhausted_search_reports_incomplete_and_keeps_its_own_reason(self):
        # No folder matches the cwd and the scan runs out of budget. That marks
        # the search incomplete; it does not abandon the reading or replace the
        # reason the transcript was not found with the limit it stopped at.
        self.many()
        usage = self.usage(cwd="/work/absent")
        self.assertEqual(usage["state"], "unavailable")
        self.assertIn("not found", usage["reason"])
        self.assertIn("parent project search limit reached", usage["incomplete"])
        self.assertEqual(usage["providers"], [])

    def test_a_found_transcript_survives_an_incomplete_search(self):
        # The first home's project folder is its only entry, so the bound is
        # spent there; the second home is never searched. What was found is
        # still the reading, and the cut search is reported beside it.
        self.transcript(self.FOLDER)
        (self.root / "second" / "projects").mkdir(parents=True)
        self.settings["providers"].append({"id": "other", "home": str(self.root / "second")})
        self.settings["limits"] = {"sessionUsageFiles": 1}
        usage = self.usage()
        self.assertEqual(usage["state"], "ready")
        outputs = [request["output"] for provider in usage["providers"]
                   for run in provider["runs"] for request in run["requests"]]
        self.assertEqual(outputs, [11])
        self.assertEqual(usage["incomplete"], ["parent project search limit reached"])


class FigureTests(SessionCase):
    def test_nonfinite_payload_figures_are_absent_from_strict_json(self):
        self.payload.write_bytes(b'{"cost":{"total_cost_usd":1e400,"total_duration_ms":17},'
                                 b'"effort":-1e400}')
        result = self.read()
        self.assertEqual(result["durationMs"], 17)
        self.assertIn("costUsd", result["absent"])
        self.assertIn("effort", result["absent"])
        json.dumps(result, allow_nan=False)

    def test_a_cost_past_the_float_range_is_absent_not_a_crash(self):
        # A JSON integer can be larger than a float holds. It is money this
        # layer cannot price, so it draws as absent rather than raising through
        # the whole reading.
        self.assertIsNone(session_reader.priced_cost({"usage": {"cost": 10 ** 400}}))
        self.assertEqual(session_reader.priced_cost({"usage": {"cost": 2.5}}), 2.5)

    def test_retained_recording_becomes_stale_after_the_freshness_window(self):
        self.wrote(PAYLOAD)
        config = self.config()
        written = 1_800_000_000
        os.utime(self.payload, (written, written))
        cutoff = written + config["cache"]["snapshotSeconds"]
        self.assertEqual(session_reader.read_session(config, now=cutoff)["state"], "ready")
        retained = session_reader.read_session(config, now=cutoff + 1)
        self.assertEqual(retained["state"], "stale")
        self.assertEqual(retained["costUsd"], 12.5)
        self.assertTrue(retained["errors"])

    def test_the_figures_the_payload_carries_are_the_ones_reported(self):
        self.wrote(PAYLOAD)
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertEqual(result["costUsd"], 12.5)
        self.assertEqual(result["durationMs"], 900000)
        self.assertEqual(result["windowSize"], 200000)
        self.assertEqual(result["remainingPercent"], 42.5)
        self.assertEqual(result["model"], "claude-opus-5-5")
        self.assertEqual(result["modelName"], "Opus 5.5")
        self.assertEqual(result["fiveHourUsedPercent"], 61)
        self.assertEqual(result["parameters"], {"effort": "high", "thinking": "present",
                                                "worktree": "present"})

    def test_saved_session_names_are_cleaned_and_bounded(self):
        value = {**PAYLOAD, "session_name": "to\u034fken=abc12345"}
        self.payload.write_bytes(json.dumps(value).encode("utf-8"))
        result = self.read(limits={"nameCharacters": 12})
        self.assertEqual(result["state"], "ready")
        self.assertEqual(result["sessionName"], "[masked]")
        self.assertEqual(result["sessionId"], value["session_id"])

    def test_a_field_the_payload_did_not_carry_stays_absent(self):
        # The whole point of this layer. A nought here is the pane stating that
        # the session has spent nothing, which is a claim about the machine made
        # from a field the host never sent.
        self.wrote({"session_id": "abc", "model": {"id": "claude-opus-5-5"}})
        result = self.read()
        self.assertEqual(result["state"], "ready")
        self.assertNotIn("costUsd", result)
        self.assertNotIn("remainingPercent", result)
        for name in ("costUsd", "remainingPercent", "windowSize", "effort"):
            self.assertIn(name, result["absent"], name)
        self.assertEqual(result["parameters"], {})

    def test_a_field_of_the_wrong_type_is_absent_rather_than_coerced(self):
        # The host changing a field's type is the host telling us nothing. A cost
        # read as a string, or a percentage read as a boolean, would be this
        # layer inventing a figure out of whatever was there.
        self.wrote({"cost": {"total_cost_usd": "12.50"},
                    "context_window": {"remaining_percentage": True},
                    "session_id": 7})
        result = self.read()
        for name in ("costUsd", "remainingPercent", "sessionId"):
            self.assertIn(name, result["absent"], name)
        self.assertNotIn("costUsd", result)

    def test_a_parameter_that_is_an_object_is_reported_as_present(self):
        # `{'enabled': True}` drawn on a row is this layer printing the shape of
        # an object at somebody. What a pane wants to know about a worktree is
        # that there is one.
        self.wrote({"worktree": {"path": "/tmp/wt"}, "thinking": {"enabled": False},
                    "pr": [1, 2, 3], "prompt_cache": {}})
        result = self.read()
        self.assertEqual(result["parameters"]["worktree"], "present")
        self.assertEqual(result["parameters"]["thinking"], "present")
        self.assertEqual(result["parameters"]["pullRequest"], "3 set")
        # An empty object is nothing to report, so it is absent rather than a row
        # saying a cache exists.
        self.assertNotIn("promptCache", result["parameters"])


class RefusalTests(SessionCase):
    def test_a_source_that_is_off_is_not_read(self):
        self.wrote(PAYLOAD)
        result = self.read(enabled=False)
        self.assertEqual(result["state"], "disabled")
        self.assertNotIn("costUsd", result)

    def test_a_payload_that_is_not_there_is_unavailable_not_empty(self):
        result = self.read()
        self.assertEqual(result["state"], "unavailable")
        self.assertIn("has not written", result["errors"][0]["reason"])
        self.assertNotIn("costUsd", result)

    def test_a_payload_holding_nothing_is_empty_not_a_session(self):
        self.wrote("")
        result = self.read()
        self.assertEqual(result["state"], "empty")
        self.assertNotIn("costUsd", result)

    def test_a_payload_that_is_not_json_is_failed_with_its_reason(self):
        self.wrote("{not json")
        result = self.read()
        self.assertEqual(result["state"], "failed")
        self.assertIn("JSONDecodeError", result["errors"][0]["reason"])

    def test_a_payload_over_the_limit_is_refused_rather_than_truncated(self):
        # A truncated payload is a different document, and the fields missing
        # from it are missing because of this layer rather than the host. So one
        # byte over is a refusal, and the reason says which limit.
        self.wrote({"session_id": "abc", "padding": "x" * 3000})
        result = self.read(limits={"hostPayloadBytes": 1024})
        self.assertEqual(result["state"], "failed")
        self.assertIn("larger than the configured limit", result["errors"][0]["reason"])
        self.assertNotIn("sessionId", result)

    def test_a_payload_that_grows_after_it_is_opened_is_bounded_too(self):
        # A procfs file reports a size of zero and streams more than it says;
        # a regular file that grows once it is open is the same shape on every
        # platform, staged between the measurement and the read. The sentinel
        # reads one byte past the limit, and the length refuses it.
        self.wrote({"session_id": "abc"})
        def grow():
            with open(self.payload, "ab") as handle:
                handle.write(b" " * 4096)
        session_reader._grew = grow
        self.addCleanup(setattr, session_reader, "_grew", None)
        result = self.read(limits={"hostPayloadBytes": 1024})
        self.assertEqual(result["state"], "failed")
        self.assertIn("larger than the configured limit", result["errors"][0]["reason"])

    @unittest.skipUnless(sys.platform.startswith("linux"), "requires a Linux procfs file")
    def test_payload_bytes_are_bounded_even_when_metadata_reports_zero(self):
        payload = Path("/proc/sys/vm/swappiness")
        if not payload.is_file():
            self.skipTest("vm.swappiness is absent from procfs")
        self.assertEqual(payload.stat().st_size, 0)
        result = self.read(limits={"hostPayloadBytes": 1}, payload=str(payload))
        self.assertEqual(result["state"], "failed")
        self.assertIn("larger than the configured limit", result["errors"][0]["reason"])

    def test_a_deeply_nested_payload_is_failed_without_raising(self):
        self.wrote("[" * 2000 + "]" * 2000)
        result = self.read()
        self.assertEqual(result["state"], "failed")
        self.assertIn("JSON", result["errors"][0]["reason"])

    def test_malformed_and_empty_recordings_name_every_missing_field(self):
        names = {name for name, _ in (
            *session_reader.FIELDS, *session_reader.TEXTS, *session_reader.PARAMETERS)}
        for written, state in ((b"", "empty"), (b"{}", "empty"), (b"{", "failed"),
                               (b'"a string"', "failed"), (b"[1, 2]", "failed"),
                               (b"7", "failed"), (b"null", "failed")):
            with self.subTest(written=written):
                self.payload.write_bytes(written)
                result = self.read()
                self.assertEqual(result["state"], state)
                self.assertEqual(set(result["absent"]), names)
                self.assertEqual(bool(result["errors"]), state == "failed")


class PayloadPathTests(SessionCase):
    def test_reader_and_writer_refuse_directory_replaced_after_validation(self):
        for operation in ("read", "write"):
            with self.subTest(operation=operation):
                root = self.root / operation
                folder = root / "sample"
                folder.mkdir(parents=True)
                alternate = self.root / (operation + "-alternate")
                alternate.mkdir()
                original = b'{"session_id":"sample","version":"original"}'
                baseline = b'{"session_id":"sample","version":"alternate"}'
                (folder / "payload.json").write_bytes(original)
                (alternate / "payload.json").write_bytes(baseline)
                staged = root / "staged"
                try:
                    staged.symlink_to(alternate, target_is_directory=True)
                except OSError as error:
                    if getattr(error, "winerror", None) != 1314:
                        raise
                    self.skipTest("Windows did not grant permission to create symlinks")
                template = str(root / "{session}" / "payload.json")
                config = self.config(payload=template)
                # Observe the return from real path validation, before the
                # caller opens the entry. The alternate is a sibling of the
                # configured root, inside the same temporary test directory.
                def move_after_validation(frame, event, result):
                    if event == "return" and frame.f_code is session_reader.payload_path.__code__:
                        self.assertIsNone(result[1])
                        folder.rename(root / "original")
                        staged.rename(folder)

                previous = sys.getprofile()
                try:
                    sys.setprofile(move_after_validation)
                    if operation == "read":
                        document = session_reader.read_session(config, session_id="sample")
                        self.assertIn(document["state"], ("failed", "unavailable"))
                        self.assertNotIn("version", document)
                    else:
                        with redirect_stderr(io.StringIO()) as errors:
                            self.assertNotEqual(payload_writer.record(template, original), 0)
                        self.assertIn("cannot write", errors.getvalue())
                finally:
                    sys.setprofile(previous)
                self.assertTrue(folder.is_symlink())
                self.assertEqual((alternate / "payload.json").read_bytes(), baseline)

    def test_fixed_path_requires_the_requested_session(self):
        self.wrote(PAYLOAD)
        config = self.config()
        matching = session_reader.read_session(config, session_id=PAYLOAD["session_id"])
        self.assertEqual(matching["costUsd"], 12.5)
        for embedded in ("different", "", None):
            with self.subTest(embedded=embedded):
                self.wrote({**PAYLOAD, "session_id": embedded})
                result = session_reader.read_session(config, session_id=PAYLOAD["session_id"])
                self.assertEqual(result["state"], "unavailable")
                self.assertIn("session", result["errors"][0]["reason"])
                self.assertNotIn("costUsd", result)

    def test_recording_directory_stays_bound_across_a_path_swap(self):
        folder = self.root.resolve() / "session"
        folder.mkdir()
        path = folder / "payload.json"
        path.write_bytes(b"original")
        (folder / "pending").write_bytes(b"updated")
        held = self.root / "held"
        with session_reader.recording_directory(path) as directory:
            folder.rename(held)
            try:
                folder.mkdir()
                (folder / path.name).write_bytes(b"replacement")
                (folder / "pending").write_bytes(b"untouched")
                try:
                    handle = directory.open(path.name, os.O_RDONLY)
                except OSError:
                    pass  # Path-only platforms refuse the changed identity.
                else:
                    with os.fdopen(handle, "rb") as stream:
                        self.assertEqual(stream.read(), b"original")
                try:
                    directory.replace("pending", path.name)
                except OSError:
                    self.assertEqual((held / path.name).read_bytes(), b"original")
                else:
                    self.assertEqual((held / path.name).read_bytes(), b"updated")
                self.assertEqual((folder / path.name).read_bytes(), b"replacement")
                self.assertEqual((folder / "pending").read_bytes(), b"untouched")
            finally:
                shutil.rmtree(folder, ignore_errors=True)

    def test_a_payload_path_naming_the_session_is_filled_with_it(self):
        # One renderer serves every session on the machine, so a single file
        # holds whichever session rendered last. A path naming the session
        # reads this session's own payload, not another one's figures.
        template = self.root / "payload-{session}.json"
        (self.root / "payload-aaa.json").write_text(
            json.dumps({"model": {"id": "claude-opus-5-5"},
                        "cost": {"total_cost_usd": 3.0}}), encoding="utf-8")
        (self.root / "payload-bbb.json").write_text(
            json.dumps({"model": {"id": "claude-opus-5-5"},
                        "cost": {"total_cost_usd": 9.0}}), encoding="utf-8")
        config = self.config(payload=str(template))
        first = session_reader.read_session(config, session_id="aaa", model="claude-opus-5-5")
        second = session_reader.read_session(config, session_id="bbb", model="claude-opus-5-5")
        self.assertEqual(first["state"], "ready")
        self.assertEqual(first["costUsd"], 3.0)
        self.assertEqual(second["costUsd"], 9.0)

    def test_a_payload_path_naming_the_session_reads_unavailable_without_one(self):
        # No identifier is not every identifier: reading whichever file exists
        # would draw another session's spend under this session's name.
        config = self.config(payload=str(self.root / "payload-{session}.json"))
        result = session_reader.read_session(config)
        self.assertEqual(result["state"], "unavailable")
        self.assertIn("session", result["errors"][0]["reason"])

    def test_a_session_identifier_that_could_climb_is_refused(self):
        config = self.config(payload=str(self.root / "payload-{session}.json"))
        result = session_reader.read_session(config, session_id="../payload")
        self.assertEqual(result["state"], "unavailable")
        self.assertEqual(result["errors"][0]["source"], "session")

    def test_a_session_payload_cannot_follow_links_outside_its_folder(self):
        configured = self.root / "configured"
        outside = self.root / "outside"
        configured.mkdir()
        outside.mkdir()
        secret = outside / "payload.json"
        secret.write_bytes(b'{"cost":{"total_cost_usd":19}}')
        try:
            (configured / "other.json").symlink_to(secret)
            (configured / "other").symlink_to(outside, target_is_directory=True)
        except OSError as error:
            if getattr(error, "winerror", None) != 1314:
                raise
            self.skipTest("Windows did not grant permission to create symlinks")
        for template in (configured / "{session}.json", configured / "{session}" / "payload.json"):
            with self.subTest(template=template):
                result = session_reader.read_session(self.config(payload=str(template)),
                                                     session_id="other")
                self.assertEqual(result["state"], "unavailable")
                self.assertIn("outside", result["errors"][0]["reason"])
                self.assertNotIn("costUsd", result)


class ProviderCostTests(SessionCase):
    """A routed session's spend, as the status line priced it per session."""

    def setUp(self):
        super().setUp()
        self.costs = self.root / "statusline"
        self.costs.mkdir()
        self.config_with = self.config

    def memo(self, session_id, cost, provider="deepseek"):
        path = self.costs / (provider + "-session-" + session_id + ".json")
        usage = None if cost is None else {"cost": cost, "turns": 3}
        path.write_text(json.dumps({"usage": usage, "key": {"model": "deepseek-flash"}}),
                        encoding="utf-8")
        return path

    def read_for(self, session_id, model):
        return session_reader.read_session(self.config(sessionCosts=str(self.costs)),
                                           session_id=session_id, model=model)

    def test_provider_cost_preserves_oversized_payload_refusal(self):
        self.memo("priced", 2.5)
        self.payload.write_bytes(b"x" * 1025)
        config = self.config(sessionCosts=str(self.costs), limits={"hostPayloadBytes": 1024})
        result = session_reader.read_session(config, session_id="priced", model="deepseek")
        self.assertEqual(result["state"], "failed")
        self.assertIn("limit", result["errors"][0]["reason"])
        self.assertIn("costUsd", result["absent"])
        self.assertEqual(result["providerCostUsd"], 2.5)

    def test_a_routed_session_reports_the_priced_figure_and_not_the_hosts(self):
        self.memo("46812183", 0.06474438)
        result = self.read_for("46812183", "deepseek-flash[1m]")
        self.assertEqual(result["state"], "ready")
        self.assertAlmostEqual(result["providerCostUsd"], 0.06474438)
        self.assertEqual(result["costSource"], "provider")
        # The host's table is not repeated under the same name.
        self.assertNotIn("costUsd", result)

    def test_a_priced_session_is_ready_without_a_reason_for_the_missing_payload(self):
        # The priced figure is the session's money, and the payload was only
        # missing: the state the document left is not a warning to draw beside
        # it. Carried over, the reason said the session had no figures while the
        # pane printed one.
        self.memo("priced", 2.5)
        result = self.read_for("priced", "deepseek-flash")
        self.assertEqual(result["state"], "ready")
        self.assertEqual(result["providerCostUsd"], 2.5)
        self.assertEqual(result["errors"], [])
        self.assertIn("costUsd", result["absent"])

    def test_a_claude_session_keeps_the_hosts_figure(self):
        self.memo("abc123", 9.99)
        self.assertNotIn("providerCostUsd", self.read_for("abc123", "claude-opus-5-5"))

    def test_nothing_is_read_for_a_session_with_no_memo_or_no_priced_usage(self):
        self.assertNotIn("providerCostUsd", self.read_for("missing1", "deepseek-flash"))
        self.memo("unpriced1", None)
        self.assertNotIn("providerCostUsd", self.read_for("unpriced1", "deepseek-flash"))

    def test_an_identifier_that_could_climb_out_of_the_folder_is_refused(self):
        outside = self.root / "deepseek-session-..json"
        outside.write_text(json.dumps({"usage": {"cost": 1.0}}), encoding="utf-8")
        self.assertNotIn("providerCostUsd", self.read_for("../x", "deepseek-flash"))
        self.assertNotIn("providerCostUsd", self.read_for("..", "deepseek-flash"))

    def test_two_providers_naming_one_session_price_nothing(self):
        self.memo("both1", 1.0, provider="deepseek")
        self.memo("both1", 2.0, provider="mimo")
        self.assertNotIn("providerCostUsd", self.read_for("both1", "deepseek-flash"))


class SpendWindowTests(SessionCase):
    """What the whole machine spent, from the status line's priced session files."""

    NOW = 1_800_000_000.0

    def setUp(self):
        super().setUp()
        self.costs = self.root / "statusline"
        self.costs.mkdir()
        # The session's own payload is present, so the figure under test is the
        # only thing that could make the document unavailable.
        self.wrote(PAYLOAD)

    def spend_file(self, name, cost, written):
        path = self.costs / ("deepseek-session-" + name + ".json")
        path.write_text(json.dumps({"usage": {"cost": cost}}), encoding="utf-8")
        os.utime(path, (written, written))
        return path

    def read_at(self, **statusline):
        return session_reader.read_session(self.config(sessionCosts=str(self.costs), **statusline),
                                           now=self.NOW)

    def test_files_inside_the_window_are_summed_and_older_ones_are_cut(self):
        self.spend_file("one", 1.25, self.NOW - 60)
        self.spend_file("two", 1.79, self.NOW - 3600)
        # Older than the configured day, so it is a session that spent outside
        # the stretch being asked about rather than a file this read lost.
        self.spend_file("old", 9.99, self.NOW - 86401)
        result = self.read_at()
        self.assertAlmostEqual(result["spendWindowUsd"], 3.04)
        self.assertEqual(result["spendWindowFiles"], 2)
        self.assertEqual(result["spendWindowSkipped"], 0)
        self.assertEqual(result["spendWindowState"], "ready")
        # The session's own figures still stand beside the machine's spend.
        self.assertEqual(result["costUsd"], 12.5)

    def test_a_file_that_cannot_be_read_or_priced_is_skipped_and_counted(self):
        self.spend_file("good", 0.5, self.NOW - 60)
        broken = self.costs / "deepseek-session-broken.json"
        broken.write_text("{not json", encoding="utf-8")
        os.utime(broken, (self.NOW - 60, self.NOW - 60))
        unpriced = self.costs / "deepseek-session-unpriced.json"
        unpriced.write_text(json.dumps({"usage": {"cost": None}}), encoding="utf-8")
        os.utime(unpriced, (self.NOW - 60, self.NOW - 60))
        result = self.read_at()
        self.assertAlmostEqual(result["spendWindowUsd"], 0.5)
        self.assertEqual(result["spendWindowFiles"], 1)
        self.assertEqual(result["spendWindowSkipped"], 2)

    def test_a_file_over_the_byte_bound_is_skipped_rather_than_read(self):
        self.spend_file("good", 0.5, self.NOW - 60)
        huge = self.costs / "deepseek-session-huge.json"
        huge.write_text(json.dumps({"usage": {"cost": 8.0}, "padding": "x" * 4096}),
                        encoding="utf-8")
        os.utime(huge, (self.NOW - 60, self.NOW - 60))
        result = session_reader.read_session(
            self.config(sessionCosts=str(self.costs), limits={"jobStateBytes": 1024}),
            now=self.NOW)
        self.assertAlmostEqual(result["spendWindowUsd"], 0.5)
        self.assertEqual(result["spendWindowFiles"], 1)
        self.assertEqual(result["spendWindowSkipped"], 1)

    def test_a_window_in_which_every_file_was_skipped_has_no_figure(self):
        # A sum that lost every file is not a machine that spent nothing. The
        # card says "not reported" rather than "$0.00", and the count says why.
        broken = self.costs / "deepseek-session-broken.json"
        broken.write_text("{not json", encoding="utf-8")
        os.utime(broken, (self.NOW - 60, self.NOW - 60))
        result = self.read_at()
        self.assertNotIn("spendWindowUsd", result)
        self.assertEqual(result["spendWindowFiles"], 0)
        self.assertEqual(result["spendWindowSkipped"], 1)

    def test_a_folder_that_is_not_there_is_unavailable_never_a_zero(self):
        absent = self.root / "no-statusline-here"
        result = session_reader.read_session(
            self.config(sessionCosts=str(absent)), now=self.NOW)
        self.assertEqual(result["spendWindowState"], "unavailable")
        self.assertNotIn("spendWindowUsd", result)

    def test_an_empty_folder_is_a_proven_zero(self):
        result = self.read_at()
        self.assertEqual(result["spendWindowState"], "ready")
        self.assertEqual(result["spendWindowUsd"], 0)
        self.assertEqual(result["spendWindowFiles"], 0)
        self.assertEqual(result["spendWindowSkipped"], 0)
class CodexLimitTests(SessionCase):
    """Codex's own rate-limit windows, from the rollout it is writing."""

    def setUp(self):
        super().setUp()
        self.sessions = self.root / "codex-sessions"
        self.sessions.mkdir()

    def rollout(self, lines, name="rollout-one.jsonl", at=None):
        path = self.sessions / name
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        if at is not None:
            os.utime(path, (at, at))
        return path

    def limits_line(self, primary=None, secondary=None, credits=None):
        limits = {"limit_id": "codex"}
        if primary is not None:
            limits["primary"] = primary
        if secondary is not None:
            limits["secondary"] = secondary
        if credits is not None:
            limits["credits"] = credits
        return json.dumps({"type": "event_msg",
                           "payload": {"type": "token_count", "rate_limits": limits}})

    def read_codex(self, model="gpt-5-codex", limits=None, **statusline):
        return session_reader.read_session(
            self.config(codexSessions=str(self.sessions), limits=limits, **statusline),
            model=model)

    def test_a_rollout_under_home_is_not_read_when_no_folder_is_configured(self):
        under_home = self.root / "home" / ".codex" / "sessions"
        under_home.mkdir(parents=True)
        line = self.limits_line(
            primary={"used_percent": 9.0, "window_minutes": 300, "resets_at": 1})
        (under_home / "rollout-home.jsonl").write_bytes((line + "\n").encode("utf-8"))
        for name in ("HOME", "USERPROFILE"):
            self.addCleanup(self.restore_variable, name, os.environ.get(name))
            os.environ[name] = str(self.root / "home")

        found = session_reader.read_session(
            self.config(codexSessions=None), model="gpt-5-codex")["limits"]

        self.assertEqual(found["state"], "unavailable")
        self.assertNotIn("windows", found)
        self.assertEqual(found["errors"][0]["reason"],
                         "no folder is configured for Codex sessions")

    def restore_variable(self, name, value):
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value

    def test_the_newest_rollout_supplies_the_windows_and_the_credit(self):
        self.rollout([self.limits_line(
            primary={"used_percent": 1.0, "window_minutes": 300, "resets_at": 1},
            secondary={"used_percent": 2.0, "window_minutes": 10080, "resets_at": 2})],
            name="rollout-old.jsonl", at=1_000_000)
        self.rollout([self.limits_line(
            primary={"used_percent": 100.0, "window_minutes": 300, "resets_at": 1792270988},
            secondary={"used_percent": 47.0, "window_minutes": 10080, "resets_at": 1792821767},
            credits={"has_credits": True, "unlimited": False, "balance": "60924.3421900000"})],
            name="rollout-new.jsonl", at=2_000_000)
        found = self.read_codex()["limits"]
        self.assertEqual(found["state"], "ready")
        self.assertEqual(found["provider"], "codex")
        self.assertEqual(found["windows"], [
            {"name": "primary", "usedPercent": 100.0, "windowMinutes": 300,
             "resetsAt": 1792270988},
            {"name": "secondary", "usedPercent": 47.0, "windowMinutes": 10080,
             "resetsAt": 1792821767},
        ])
        self.assertAlmostEqual(found["credits"], 60924.34219)

    def test_a_half_written_final_line_is_skipped_for_the_one_before_it(self):
        # A rollout is appended to while it is read, so the last line can end
        # mid-record. That line is not a reading, and the one before it is.
        path = self.rollout([self.limits_line(
            primary={"used_percent": 61, "window_minutes": 300, "resets_at": 50})])
        with path.open("a", encoding="utf-8") as handle:
            handle.write('{"type": "event_msg", "payload": {"type": "token_c')
        found = self.read_codex()["limits"]
        self.assertEqual(found["state"], "ready")
        self.assertEqual(found["windows"][0]["usedPercent"], 61)

    def test_a_percentage_outside_the_range_is_absent_rather_than_nought(self):
        self.rollout([self.limits_line(
            primary={"used_percent": 140, "window_minutes": 300, "resets_at": 50},
            secondary={"used_percent": 47, "window_minutes": 10080})])
        windows = self.read_codex()["limits"]["windows"]
        self.assertNotIn("usedPercent", windows[0])
        self.assertEqual(windows[0]["windowMinutes"], 300)
        self.assertEqual(windows[0]["resetsAt"], 50)
        self.assertEqual(windows[1]["usedPercent"], 47)

    def test_a_missing_window_is_absent_and_the_other_still_draws(self):
        self.rollout([self.limits_line(
            secondary={"used_percent": 47, "window_minutes": 10080})])
        windows = self.read_codex()["limits"]["windows"]
        self.assertEqual([window["name"] for window in windows], ["secondary"])

    def test_a_missing_folder_is_unavailable_not_a_zeroed_window(self):
        shutil.rmtree(self.sessions)
        found = self.read_codex()["limits"]
        self.assertEqual(found["state"], "unavailable")
        self.assertNotIn("windows", found)

    def test_a_rollout_with_no_rate_limits_is_unavailable(self):
        self.rollout([json.dumps({"type": "event_msg",
                                  "payload": {"type": "token_count"}})])
        self.assertEqual(self.read_codex()["limits"]["state"], "unavailable")

    def test_a_file_over_the_byte_bound_is_read_from_its_end(self):
        # The latest line is what matters, so the bound is spent on the tail.
        filler = [json.dumps({"type": "response_item", "payload": {"pad": "x" * 80}})] * 40
        path = self.rollout(filler + [self.limits_line(
            primary={"used_percent": 88, "window_minutes": 300, "resets_at": 60})])
        self.assertGreater(path.stat().st_size, 1024)
        self.assertEqual(self.read_codex(limits={"jobStateBytes": 1024})
                         ["limits"]["windows"][0]["usedPercent"], 88)

    def test_a_line_beyond_the_byte_bound_is_not_read(self):
        path = self.rollout([self.limits_line(
            primary={"used_percent": 88, "window_minutes": 300, "resets_at": 60})]
            + [json.dumps({"type": "response_item", "payload": {"pad": "x" * 80}})] * 40)
        self.assertGreater(path.stat().st_size, 1024)
        self.assertEqual(self.read_codex(limits={"jobStateBytes": 1024})
                         ["limits"]["state"], "unavailable")

    def test_only_the_last_two_thousand_lines_are_scanned(self):
        self.rollout([self.limits_line(
            primary={"used_percent": 88, "window_minutes": 300, "resets_at": 60})]
            + [json.dumps({"type": "response_item"})] * 2100)
        self.assertEqual(self.read_codex()["limits"]["state"], "unavailable")

    def test_only_a_codex_model_gets_codex_windows(self):
        self.rollout([self.limits_line(
            primary={"used_percent": 88, "window_minutes": 300, "resets_at": 60})])
        for model in ("claude-opus-5-5", "deepseek-flash[1m]", "kimi-k2", ""):
            self.assertIsNone(self.read_codex(model=model)["limits"], model)
        self.assertIsNotNone(self.read_codex(model="codex-5")["limits"])

    def test_a_credit_is_reported_only_when_it_is_a_balance(self):
        self.rollout([self.limits_line(
            primary={"used_percent": 10, "window_minutes": 300, "resets_at": 60},
            credits={"has_credits": False, "unlimited": False, "balance": "5"})])
        self.assertNotIn("credits", self.read_codex()["limits"])
        self.rollout([self.limits_line(
            primary={"used_percent": 10, "window_minutes": 300, "resets_at": 60},
            credits={"has_credits": True, "unlimited": True, "balance": "5"})])
        self.assertNotIn("credits", self.read_codex()["limits"])

    def test_a_large_sessions_folder_is_walked_within_the_bound(self):
        # Five hundred entries live one day away from the newest rollouts, and
        # the newest day is listed first. The read visits only the entries its
        # bound admits and still returns the newest rollout by its own clock.
        newer = self.sessions / "2026" / "11" / "26"
        older = self.sessions / "2026" / "11" / "25"
        for folder in (newer, older):
            folder.mkdir(parents=True)
        for index in range(500):
            (older / "aaa-unrelated-{0:03d}.txt".format(index)).write_bytes(b"x")
        for name, percent, at in (("rollout-b.jsonl", 88, 2_000_000),
                                  ("rollout-a.jsonl", 12, 1_000_000)):
            path = newer / name
            path.write_bytes((self.limits_line(
                primary={"used_percent": percent, "window_minutes": 300,
                         "resets_at": 60}) + "\n").encode())
            os.utime(path, (at, at))
        visited = []

        @contextmanager
        def counted_scan(folder):
            def counted_entries(listing):
                for entry in listing:
                    visited.append(entry.name)
                    yield entry

            with os.scandir(folder) as listing:
                yield counted_entries(listing)

        found = session_reader.codex_limits(self.sessions, 65536, 2, scan=counted_scan)
        self.assertEqual(found["state"], "ready")
        self.assertEqual(found["windows"][0]["usedPercent"], 88)
        self.assertLessEqual(len(visited), 16 * 2 + 1)
        self.assertLess(len(visited), 500)

    def test_a_linked_rollout_is_never_followed(self):
        target = self.root / "elsewhere.jsonl"
        target.write_bytes((self.limits_line(
            primary={"used_percent": 9, "window_minutes": 300, "resets_at": 5}) + "\n").encode())
        link = self.sessions / "rollout-link.jsonl"
        try:
            os.symlink(target, link)
        except (OSError, NotImplementedError):
            self.skipTest("this platform will not make a file link without a privilege")
        found = self.read_codex()["limits"]
        self.assertEqual(found["state"], "unavailable")
        self.assertNotIn("windows", found)

    def test_a_vanished_or_nonregular_rollout_is_skipped_by_name(self):
        # The walk can carry a name the filesystem no longer holds, and a folder
        # can carry a rollout's name. Neither is a rollout, and neither is a
        # reason to lose the folder's other rollouts.
        self.assertIsNone(session_reader._regular_file(self.sessions / "rollout-gone.jsonl"))
        folder = self.sessions / "rollout-folder.jsonl"
        folder.mkdir()
        self.assertIsNone(session_reader._regular_file(folder))
        real = self.rollout([self.limits_line(
            primary={"used_percent": 12, "window_minutes": 300, "resets_at": 5})])
        self.assertTrue(stat.S_ISREG(session_reader._regular_file(real).st_mode))


class ClaudeLimitTests(SessionCase):
    """The account's Claude windows, from the file the status line writes."""

    def setUp(self):
        super().setUp()
        self.folder = self.root / "statusline"
        self.folder.mkdir()
        self.limits_file = self.folder / "claude-rate-limits.json"

    def wrote_limits(self, document):
        self.limits_file.write_text(
            document if isinstance(document, str) else json.dumps(document),
            encoding="utf-8")
        return self.limits_file

    def read_claude(self, model="claude-opus-5-5", limits=None, **statusline):
        statusline.setdefault("sessionCosts", str(self.folder))
        return session_reader.read_session(
            self.config(limits=limits, **statusline), model=model)

    def test_the_account_windows_fill_a_claude_session_whose_payload_carries_none(self):
        self.wrote_limits({"ts": "2026-10-17T23:25:25Z",
                           "five_hour": {"percent": 20, "resets_at": 1792281600},
                           "weekly": {"percent": 95, "resets_at": 1792393200}})
        found = self.read_claude()["limits"]
        self.assertEqual(found["state"], "ready")
        self.assertEqual(found["provider"], "claude")
        self.assertEqual(found["windows"], [
            {"name": "five_hour", "windowMinutes": 300, "usedPercent": 20.0,
             "resetsAt": 1792281600.0},
            {"name": "weekly", "windowMinutes": 10080, "usedPercent": 95.0,
             "resetsAt": 1792393200.0},
        ])

    def test_a_payload_that_carries_windows_is_not_second_guessed(self):
        self.wrote(PAYLOAD)
        self.wrote_limits({"five_hour": {"percent": 20, "resets_at": 1},
                           "weekly": {"percent": 95, "resets_at": 2}})
        self.assertIsNone(self.read_claude()["limits"])

    def test_a_window_the_payload_did_not_report_comes_from_the_account_file(self):
        # The host's report stands over the file for the window it sent, and
        # only for that one: with a window carried, the file was dropped whole,
        # so the window it alone knows was lost and its figure read nothing.
        partial = {**PAYLOAD,
                   "rate_limits": {"five_hour": {"used_percentage": 28,
                                                 "resets_at": 1790009999}}}
        self.wrote(partial)
        self.wrote_limits({"five_hour": {"percent": 40, "resets_at": 1},
                           "weekly": {"percent": 55, "resets_at": 1790012345}})
        result = self.read_claude()
        self.assertEqual(result["fiveHourUsedPercent"], 28)
        found = result["limits"]
        self.assertEqual(found["state"], "ready")
        self.assertEqual(found["windows"], [
            {"name": "weekly", "windowMinutes": 10080, "usedPercent": 55.0,
             "resetsAt": 1790012345.0}])

    def test_a_window_the_file_does_not_carry_is_left_to_the_payload(self):
        # The other direction: the payload reported the weekly window and the
        # file holds only the five-hour one, which is what a file written
        # before the weekly window existed looks like.
        partial = {**PAYLOAD,
                   "rate_limits": {"seven_day": {"used_percentage": 22}}}
        self.wrote(partial)
        self.wrote_limits({"five_hour": {"percent": 40, "resets_at": 1}})
        found = self.read_claude()["limits"]
        self.assertEqual(found["state"], "ready")
        self.assertEqual([(window["windowMinutes"], window["usedPercent"])
                          for window in found["windows"]], [(300, 40.0)])

    def test_a_window_whose_reset_the_payload_reported_is_left_to_the_payload(self):
        # A reset is a report of its window as much as a percentage is: with the
        # weekly reset in the payload and no share, the file's weekly figure
        # stood over a timestamp the host had sent, under the file's source.
        partial = {**PAYLOAD,
                   "rate_limits": {"seven_day": {"resets_at": 1790020000}}}
        self.wrote(partial)
        self.wrote_limits({"five_hour": {"percent": 40, "resets_at": 1},
                           "weekly": {"percent": 55, "resets_at": 1790012345}})
        found = self.read_claude()["limits"]
        self.assertEqual(found["state"], "ready")
        self.assertEqual([(window["windowMinutes"], window["usedPercent"])
                          for window in found["windows"]], [(300, 40.0)])

    def test_a_partial_payload_with_no_file_draws_no_error_beside_it(self):
        # The file says nothing the payload has not already said, and a state
        # drawn beside a figure the host did send is noise about a file nobody
        # needed.
        partial = {**PAYLOAD,
                   "rate_limits": {"five_hour": {"used_percentage": 28}}}
        self.wrote(partial)
        self.assertIsNone(self.read_claude()["limits"])

    def test_stale_payload_windows_allow_the_current_account_limits(self):
        self.wrote(PAYLOAD)
        os.utime(self.payload, (1, 1))
        self.wrote_limits({"five_hour": {"percent": 24, "resets_at": 101}})
        result = self.read_claude()
        self.assertEqual(result["state"], "stale")
        self.assertEqual(result["limits"]["windows"][0]["usedPercent"], 24)

    def test_a_missing_file_is_unavailable_not_a_zeroed_window(self):
        found = self.read_claude()["limits"]
        self.assertEqual(found["state"], "unavailable")
        self.assertNotIn("windows", found)

    def test_a_file_that_is_not_json_is_unavailable(self):
        self.wrote_limits("{ not json")
        self.assertEqual(self.read_claude()["limits"]["state"], "unavailable")

    def test_no_configured_place_reports_nothing(self):
        # With nowhere to read, the payload's own windows are the reading; a
        # state here would put noise in every Claude session's document.
        self.assertIsNone(self.read_claude(sessionCosts=None)["limits"])

    def test_a_declared_file_stands_over_the_priced_spend_folder(self):
        elsewhere = self.root / "declared.json"
        elsewhere.write_text(json.dumps({"five_hour": {"percent": 11, "resets_at": 5}}),
                             encoding="utf-8")
        found = self.read_claude(claudeLimits=str(elsewhere))["limits"]
        self.assertEqual(found["state"], "ready")
        self.assertEqual(found["windows"][0]["usedPercent"], 11.0)

    def test_a_percentage_outside_the_range_is_absent_rather_than_nought(self):
        self.wrote_limits({"five_hour": {"percent": 140, "resets_at": 5},
                           "weekly": {"percent": 47}})
        windows = self.read_claude()["limits"]["windows"]
        self.assertNotIn("usedPercent", windows[0])
        self.assertEqual(windows[0]["resetsAt"], 5.0)
        self.assertEqual(windows[1]["usedPercent"], 47.0)

    def test_a_file_over_the_byte_bound_is_unavailable(self):
        self.wrote_limits({"five_hour": {"percent": 20, "resets_at": 1,
                                         "pad": "x" * 4096}})
        found = self.read_claude(limits={"jobStateBytes": 1024})["limits"]
        self.assertEqual(found["state"], "unavailable")

    def test_only_a_claude_model_gets_the_account_windows(self):
        self.wrote_limits({"five_hour": {"percent": 20, "resets_at": 1}})
        for model in ("deepseek-flash[1m]", "kimi-k2", ""):
            self.assertIsNone(self.read_claude(model=model)["limits"], model)
        # A Codex session is metered by Codex and never borrows the Claude
        # account's figures. Its own folder is named here rather than left to
        # the machine's home, so the case answers the same on every runner.
        empty = self.root / "codex-sessions"
        empty.mkdir()
        found = self.read_claude(model="gpt-5-codex", codexSessions=str(empty))["limits"]
        self.assertEqual(found["state"], "unavailable")
        self.assertNotIn("provider", found)

    def test_fresher_claude_credits_file_wins_over_stale_rate_limits(self):
        self.wrote_limits({
            "ts": "2026-12-13T22:00:15Z",
            "five_hour": {"percent": 15, "resets_at": 1797231600},
            "weekly": {"percent": 13, "resets_at": 1797231600},
        })
        (self.folder / "claude-credits.json").write_text(
            json.dumps({
                "fetched_at": "2026-12-14T05:16:23Z",
                "weekly": {"percent": 100.0, "resets_at": 1797231600},
            }),
            encoding="utf-8",
        )
        windows = {w["name"]: w for w in self.read_claude()["limits"]["windows"]}
        self.assertEqual(windows["weekly"]["usedPercent"], 100.0)
        self.assertEqual(windows["five_hour"]["usedPercent"], 15.0)
        self.assertEqual(self.read_claude()["limits"]["provider"], "claude")


if __name__ == "__main__":
    unittest.main()
