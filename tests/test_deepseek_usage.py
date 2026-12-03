"""DeepSeek worker attribution through real launcher records and transcripts.

The launcher record is the only evidence that links a worker to a parent, so
the cases that matter are the ones a link can get wrong: two parents at once, a
record written twice, a home that has no records at all, a launch nobody
linked, two records that disagree, a worker belonging to somebody else, a
priced worker beside an unpriced one, and a transcript longer than the bound.
Every fixture is a real file in a temporary home, read through the real reader.

Run with: python3 scripts/test-report.py --file tests/test_deepseek_usage.py
"""

import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest

import paths  # noqa: F401  (puts the plugin root on the import path)
from config.loader import load_config
from readers.deepseek_usage import _newest, _rate_source, read_deepseek_usage


STAMP = "2026-10-12T10:00:00Z"
NOW = 1_800_000_000.0
LIMITS = {"sessionUsageFiles": 64, "agentTranscriptBytes": 64 * 1024}


def parent(session="parent-a"):
    return {"type": "user", "sessionId": session,
            "message": {"role": "user", "content": "start"}}


def launch(identifier="tool-1", session="parent-a", command="dsk"):
    return {"type": "assistant", "sessionId": session,
            "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": identifier, "name": "Bash",
                 "input": {"command": command}}]}}


def turn(message_id, model="deepseek-flash", new_input=0, read=0, write=0, output=0,
         stamp=STAMP, session="worker"):
    usage = {"input_tokens": new_input, "cache_creation_input_tokens": write,
             "cache_read_input_tokens": read, "output_tokens": output}
    return {"type": "assistant", "sessionId": session, "timestamp": stamp,
            "message": {"id": message_id, "model": model, "usage": usage}}


class DeepSeekCase(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="fleet-deepseek-"))
        self.addCleanup(shutil.rmtree, self.root, True)
        self.home = self.root / "dsk-home"
        self.home.mkdir()
        (self.home / "projects").mkdir()
        self.environment = {"HOME": str(self.root / "user")}

    def config(self, homes=None):
        providers = [{"id": "dsk-{0}".format(index), "home": str(home),
                      "usageProvider": "deepseek"}
                     for index, home in enumerate(homes or [self.home])]
        document = {"providers": providers, "sources": {"statusline": {"enabled": False}}}
        path = self.root / "config.json"
        path.write_bytes(json.dumps(document).encode("utf-8"))
        return load_config(str(path), environ=self.environment)

    def home_for(self, name):
        home = self.root / name
        home.mkdir()
        (home / "projects").mkdir()
        return home

    def marker(self, worker, parent_id, home=None):
        folder = (home or self.home) / "fleet-parents"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / (worker + ".json")).write_bytes(json.dumps(
            {"type": "fleet_parent", "parent_session_id": parent_id}).encode("utf-8"))

    def transcript(self, worker, records, home=None, folder="-work-project"):
        path = (home or self.home) / "projects" / folder / (worker + ".jsonl")
        path.parent.mkdir(parents=True, exist_ok=True)
        lines = [record if isinstance(record, str) else json.dumps(record)
                 for record in records]
        path.write_bytes(("\n".join(lines) + "\n").encode("utf-8"))
        return path

    def worker(self, worker, parent_id, records, home=None):
        self.marker(worker, parent_id, home)
        return self.transcript(worker, records, home)

    def read(self, records=None, config=None, **limits):
        return read_deepseek_usage(records if records is not None else [parent()],
                                   config or self.config(), LIMITS | limits, NOW)


class AttributionTests(DeepSeekCase):
    def test_two_simultaneous_parents_see_only_their_own_worker(self):
        self.worker("worker-a", "parent-a", [turn("m-a", output=10)])
        self.worker("worker-b", "parent-b", [turn("m-b", output=20)])
        first = self.read([launch("tool-a", "parent-a")])
        second = self.read([launch("tool-b", "parent-b")])
        self.assertEqual([run["runId"] for run in first["runs"]], ["worker-a"])
        self.assertEqual([run["runId"] for run in second["runs"]], ["worker-b"])
        self.assertEqual([request["output"] for request in first["runs"][0]["requests"]],
                         [10])
        self.assertEqual([request["output"] for request in second["runs"][0]["requests"]],
                         [20])
        self.assertAlmostEqual(first["subtotalUsd"], 10 * 1.2 / 1_000_000)
        self.assertAlmostEqual(second["subtotalUsd"], 20 * 1.2 / 1_000_000)

    def test_repeated_marker_and_launch_count_the_worker_once(self):
        self.worker("worker-a", "parent-a",
                    [turn("m-1", output=7), turn("m-2", output=9)])
        self.marker("worker-a", "parent-a")
        reading = self.read([launch("same", "parent-a"), launch("same", "parent-a")])
        self.assertEqual(len(reading["runs"]), 1)
        self.assertEqual(reading["runs"][0]["calls"], 2)
        self.assertEqual([request["output"] for request in reading["runs"][0]["requests"]],
                         [7, 9])
        self.assertAlmostEqual(reading["subtotalUsd"], (7 + 9) * 1.2 / 1_000_000)

    def test_a_worker_linked_to_another_parent_is_excluded(self):
        self.worker("worker-a", "parent-b", [turn("m-1", output=5)])
        reading = self.read()
        self.assertEqual(reading["runs"], [])
        self.assertEqual(reading["state"], "empty")
        self.assertIsNone(reading["subtotalUsd"])
        self.assertFalse(reading["priced"])

    def test_conflicting_parents_exclude_the_worker(self):
        other = self.home_for("other-home")
        self.worker("worker-a", "parent-a", [turn("m-1", output=5)])
        self.marker("worker-a", "parent-b", home=other)
        reading = self.read(config=self.config([self.home, other]))
        self.assertEqual(reading["runs"], [])
        self.assertIn("conflicting parent link", reading["incomplete"])
        self.assertEqual(reading["state"], "empty")
        self.assertIsNone(reading["subtotalUsd"])


class UnlinkedLaunchTests(DeepSeekCase):
    def test_legacy_home_with_no_launch_is_an_empty_bill_rather_than_a_gap(self):
        # The missing link has nothing to hide here: no shell in this transcript
        # started a worker, so the session routed nothing through DeepSeek, and
        # marking every total on a legacy machine a floor would be a claim the
        # transcript contradicts.
        reading = self.read([])
        self.assertEqual((reading["state"], reading["reason"], reading["runs"]),
                         ("empty", None, []))
        self.assertEqual(reading["incomplete"], [])
        self.assertTrue(reading["complete"])

    def test_legacy_home_keeps_a_launch_as_usage_not_recorded(self):
        reading = self.read([launch("tool-1")])
        self.assertEqual(reading["state"], "ready")
        self.assertEqual(reading["reason"], "parent link unavailable")
        self.assertIn("parent link unavailable", reading["incomplete"])
        self.assertIn("usage not recorded for this session", reading["incomplete"])
        run, = reading["runs"]
        self.assertEqual((run["runId"], run["requests"], run["priced"], run["complete"]),
                         ("tool-1", [], False, False))
        self.assertIsNone(reading["subtotalUsd"])

    def test_observed_launch_without_a_marker_is_usage_not_recorded(self):
        (self.home / "fleet-parents").mkdir()
        reading = self.read([launch("tool-1")])
        self.assertEqual(reading["state"], "ready")
        self.assertEqual(reading["reason"], "usage not recorded for this session")
        run, = reading["runs"]
        self.assertEqual((run["runId"], run["requests"], run["complete"]),
                         ("tool-1", [], False))

    def test_an_unlinked_launch_does_not_make_a_linked_worker_incomplete(self):
        self.worker("worker-a", "parent-a", [turn("m-1", output=4)])
        reading = self.read([launch("tool-1")])
        run, = reading["runs"]
        self.assertEqual(run["runId"], "worker-a")
        self.assertNotIn("usage not recorded for this session", reading["incomplete"])
        self.assertTrue(reading["complete"])


class PricingTests(DeepSeekCase):
    def test_priced_and_unpriced_workers_keep_the_sum_honest(self):
        self.worker("priced", "parent-a",
                    [turn("m-1", new_input=1_000_000, output=1_000_000)])
        self.worker("unpriced", "parent-a",
                    [turn("m-2", model="deepseek-unpriced", new_input=1_000, output=10)])
        reading = self.read([launch("tool-1"), launch("tool-2")])
        by_id = {run["runId"]: run for run in reading["runs"]}
        priced, unpriced = by_id["priced"], by_id["unpriced"]
        request, = priced["requests"]
        self.assertEqual((request["newInput"], request["cacheRead"], request["cacheWrite"],
                          request["output"], request["reasoning"], request["total"]),
                         (1_000_000, 0, 0, 1_000_000, None, None))
        self.assertAlmostEqual(request["costUsd"], 0.3 + 1.2)
        self.assertEqual(request["rateSource"], "table")
        self.assertEqual((priced["priced"], priced["complete"]), (True, True))
        self.assertAlmostEqual(priced["costUsd"], 1.5)
        self.assertNotIn("costUsd", unpriced["requests"][0])
        self.assertEqual((unpriced["priced"], unpriced["costUsd"], unpriced["complete"]),
                         (False, None, False))
        self.assertIn("unpriced", reading["incomplete"])
        self.assertAlmostEqual(reading["subtotalUsd"], 1.5)
        self.assertFalse(reading["priced"])
        self.assertFalse(reading["complete"])

    def test_an_inclusive_prompt_is_split_into_disjoint_buckets(self):
        # The DeepSeek API's own prompt count includes the cache hits, so the
        # miss count (or prompt less hits) is the new input.
        usage = {"prompt_tokens": 100, "prompt_cache_hit_tokens": 40,
                 "completion_tokens": 5}
        record = {"type": "assistant", "sessionId": "worker", "timestamp": STAMP,
                  "message": {"id": "m-1", "model": "deepseek-flash", "usage": usage}}
        self.worker("worker-a", "parent-a", [record])
        reading = self.read()
        request = reading["runs"][0]["requests"][0]
        self.assertEqual((request["newInput"], request["cacheRead"], request["output"]),
                         (60, 40, 5))
        self.assertAlmostEqual(request["costUsd"],
                               (60 * 0.3 + 40 * 0.006 + 5 * 1.2) / 1_000_000)
        self.assertTrue(reading["runs"][0]["complete"])

    def test_a_disjoint_input_is_taken_as_new_input(self):
        # The host transcript is Claude format, whose input count is separate
        # from its cache counters, so it is not reduced by them.
        self.worker("worker-a", "parent-a",
                    [turn("m-1", new_input=100, read=40, output=5)])
        reading = self.read()
        request = reading["runs"][0]["requests"][0]
        self.assertEqual((request["newInput"], request["cacheRead"], request["output"]),
                         (100, 40, 5))
        self.assertAlmostEqual(request["costUsd"],
                               (100 * 0.3 + 40 * 0.006 + 5 * 1.2) / 1_000_000)
        self.assertTrue(reading["runs"][0]["complete"])

    def test_a_disjoint_input_is_kept_when_cached_reads_exceed_it(self):
        # A cache read larger than the new input is never subtracted, so the
        # request stays priced rather than going negative.
        self.worker("worker-a", "parent-a",
                    [turn("m-1", new_input=3, read=4, output=5)])
        reading = self.read()
        request = reading["runs"][0]["requests"][0]
        self.assertEqual((request["newInput"], request["cacheRead"]), (3, 4))
        self.assertIn("costUsd", request)
        self.assertNotIn("input smaller than its cached counts", reading["incomplete"])
        self.assertTrue(reading["runs"][0]["complete"])

    def test_the_rate_source_names_the_tier_that_priced_the_request(self):
        info = {"deepseek-flash": {"state": "live"},
                "deepseek-flash-over-100000": {"state": "cached"}}
        self.assertEqual(_rate_source(info, "deepseek-flash-over-100000",
                                      "deepseek-flash"), "cached")

    def test_a_candidate_that_vanished_is_skipped_when_choosing_the_newest(self):
        real = self.transcript("worker-a", [turn("m-1", output=5)])
        vanished = real.parent / "gone.jsonl"
        self.assertEqual(_newest([vanished, real]), real)
        self.assertIsNone(_newest([vanished]))

    def test_a_bucket_the_transcript_did_not_state_is_never_zero(self):
        record = turn("m-1", new_input=10, output=5)
        del record["message"]["usage"]["output_tokens"]
        self.worker("worker-a", "parent-a", [record])
        reading = self.read()
        request = reading["runs"][0]["requests"][0]
        self.assertEqual(request["newInput"], 10)
        self.assertIsNone(request["output"])
        self.assertNotIn("costUsd", request)
        self.assertIn("usage not recorded for this session", reading["incomplete"])
        self.assertFalse(reading["runs"][0]["complete"])

    def test_a_recorded_zero_stays_zero(self):
        self.worker("worker-a", "parent-a", [turn("m-1", output=0)])
        reading = self.read()
        request = reading["runs"][0]["requests"][0]
        self.assertEqual(request["output"], 0)
        self.assertIs(type(request["output"]), int)
        self.assertIn("costUsd", request)
        self.assertTrue(reading["runs"][0]["complete"])


class BoundedReadTests(DeepSeekCase):
    def test_oversized_transcript_reads_its_tail_and_floors_the_sum(self):
        padding = {"type": "summary", "pad": "x" * 20_000}
        self.worker("worker-a", "parent-a",
                    [turn("early", output=999), padding, turn("late", output=7)])
        reading = self.read(agentTranscriptBytes=4096)
        self.assertIn("worker transcript byte limit reached", reading["incomplete"])
        run, = reading["runs"]
        self.assertEqual([request["output"] for request in run["requests"]], [7])
        self.assertTrue(run["priced"])
        self.assertFalse(run["complete"])
        self.assertFalse(reading["complete"])

    def test_unsafe_marker_name_is_refused_without_a_run(self):
        folder = self.home / "fleet-parents"
        folder.mkdir()
        (folder / "bad.name.json").write_bytes(json.dumps(
            {"type": "fleet_parent", "parent_session_id": "parent-a"}).encode("utf-8"))
        reading = self.read()
        self.assertEqual(reading["runs"], [])
        self.assertIn("worker identifier refused", reading["incomplete"])

    @unittest.skipIf(os.name == "nt", "Windows cannot create a file symlink without a privilege")
    def test_symlinked_marker_is_unreadable(self):
        outside = self.root / "outside.json"
        outside.write_bytes(json.dumps(
            {"type": "fleet_parent", "parent_session_id": "parent-a"}).encode("utf-8"))
        folder = self.home / "fleet-parents"
        folder.mkdir()
        (folder / "worker-a.json").symlink_to(outside)
        reading = self.read()
        self.assertEqual(reading["state"], "unavailable")
        self.assertIn("launcher record unreadable", reading["incomplete"])

    @unittest.skipIf(os.name == "nt", "Windows cannot create a file symlink without a privilege")
    def test_symlinked_transcript_is_refused(self):
        outside = self.root / "outside.jsonl"
        outside.write_bytes((json.dumps(turn("m-1", output=9)) + "\n").encode("utf-8"))
        self.marker("worker-a", "parent-a")
        folder = self.home / "projects" / "-work-project"
        folder.mkdir(parents=True)
        (folder / "worker-a.jsonl").symlink_to(outside)
        reading = self.read()
        run, = reading["runs"]
        self.assertEqual((run["runId"], run["requests"]), ("worker-a", []))
        self.assertIn("linked worker transcript refused", reading["incomplete"])
        self.assertIn("usage not recorded for this session", reading["incomplete"])


if __name__ == "__main__":
    unittest.main()
