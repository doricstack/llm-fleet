#!/usr/bin/env python3
"""Claude session usage and per-request published-rate pricing.

The cases here are the ones a session card can get wrong without anyone
noticing: a response the host wrote several times counted once, a response a
parent and its subagent both echo, a copy written before and after it was
complete, two copies that disagree, the input counter kept beside its cache
counters, reasoning inside the output count, a prompt that crosses a rate tier,
and a model no rate names. Every figure is driven through real files on disk
and the reader's own document; nothing here stands in for a provider or a clock.
"""

import json
from pathlib import Path
import shutil
import tempfile
import unittest

import paths  # noqa: F401  (puts the plugin root on the path)
import sandbox  # noqa: F401  (a symlink this machine can make, or a stated skip)

from config.loader import load_config
from readers import agents
from readers.rates import priced
from readers.session_usage import _price, _price_block, session_usage


SESSION = "0123abcd-0000-4000-8000-00000000beef"
NOW = 1_800_000_000.0
STAMP = "2026-10-12T10:00:00Z"

MAIN = "main"
NOT_RECORDED = "subagent (role not recorded)"


def turn(identifier, model="claude-opus-5-5", input_tokens=10, cache_read=0,
         cache_write=0, output=5, write_5m=None, write_1h=None,
         reasoning=None, stamp=STAMP, omit=()):
    """One assistant record, as the host writes one per content block."""
    usage = {}
    if "input_tokens" not in omit:
        usage["input_tokens"] = input_tokens
    if "cache_read_input_tokens" not in omit:
        usage["cache_read_input_tokens"] = cache_read
    if "cache_creation_input_tokens" not in omit:
        usage["cache_creation_input_tokens"] = cache_write
    if "output_tokens" not in omit:
        usage["output_tokens"] = output
    if write_5m is not None or write_1h is not None:
        usage["cache_creation"] = {
            "ephemeral_5m_input_tokens": 0 if write_5m is None else write_5m,
            "ephemeral_1h_input_tokens": 0 if write_1h is None else write_1h,
        }
    if reasoning is not None:
        usage["reasoning_output_tokens"] = reasoning
    return {"type": "assistant", "timestamp": stamp, "sessionId": SESSION,
            "message": {"id": identifier, "model": model, "usage": usage,
                        "content": [{"type": "text", "text": "answer"}]}}


def tool_use(name, command, identifier, tool="Bash"):
    return {"type": "assistant", "timestamp": STAMP, "sessionId": SESSION,
            "message": {"id": None, "model": "claude-opus-5-5", "usage": None,
                        "content": [{"type": "tool_use", "id": identifier,
                                     "name": tool, "input": {"command": command}}]}}


class SessionCase(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="fleet-session-usage-"))
        self.addCleanup(shutil.rmtree, self.root, True)
        self.home = self.root / "home"
        self.project = self.home / "projects" / "-work-project"
        self.project.mkdir(parents=True)
        self.config_path = self.root / "config.json"

    def document(self, **providers):
        settings = {
            "stateDir": str(self.root / "state"),
            "providers": [{"id": "parent", "home": str(self.home)}],
            "sources": {"statusline": {"enabled": False}},
        }
        settings.update(providers)
        return settings

    def config(self, **providers):
        self.config_path.write_bytes(json.dumps(self.document(**providers)).encode())
        return load_config(self.config_path, environ={"HOME": str(self.root / "user")})

    def write(self, path, rows):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"".join(json.dumps(row).encode() + b"\n" for row in rows))
        return path

    def transcript(self, rows):
        return self.write(self.project / (SESSION + ".jsonl"), rows)

    def subagent(self, agent_id, rows, role=None, metadata=True):
        folder = self.project / SESSION / "subagents"
        stem = "agent-" + agent_id
        path = self.write(folder / (stem + ".jsonl"), rows)
        if metadata:
            body = {} if role is None else {"agentType": role}
            (folder / (stem + ".meta.json")).write_bytes(json.dumps(body).encode())
        return path

    def usage(self, **providers):
        return session_usage(self.config(**providers), SESSION, now=NOW)

    def claude(self, **providers):
        return next(block for block in self.usage(**providers)["providers"]
                    if block["provider"] == "claude")

    def requests(self, block):
        return [request for run in block["runs"] for request in run["requests"]]

    def run_of(self, block, role):
        return next(run for run in block["runs"] if run["role"] == role)


class ClaudeBlockTests(SessionCase):
    def test_a_model_switch_draws_a_row_for_each_model(self):
        self.transcript([turn("one", model="claude-opus-5-5"),
                         turn("two", model="claude-haiku-4-5")])
        block = self.claude()
        self.assertEqual(block["state"], "ready")
        self.assertCountEqual([run["model"] for run in block["runs"]],
                              ["claude-opus-5-5", "claude-haiku-4-5"])
        self.assertTrue(all(run["complete"] for run in block["runs"]))

    def test_two_web_fetch_agents_are_counted_with_their_role(self):
        self.transcript([turn("main", model="claude-opus-5-5")])
        self.subagent("a1", [turn("s1", model="claude-haiku-4-5")], role="web-fetch")
        self.subagent("a2", [turn("s2", model="claude-haiku-4-5")], role="web-fetch")
        block = self.claude()
        roles = [run["role"] for run in block["runs"]]
        self.assertEqual(roles.count("web-fetch"), 2)
        self.assertEqual(block["state"], "ready")
        self.assertEqual(len(self.requests(block)), 3)

    def test_an_agent_without_metadata_keeps_its_run_under_a_named_role(self):
        self.transcript([])
        self.subagent("a1", [turn("s1")], metadata=False)
        block = self.claude()
        run, = block["runs"]
        self.assertEqual(run["role"], NOT_RECORDED)
        self.assertEqual(run["model"], "claude-opus-5-5")

    def test_a_meta_without_a_role_is_the_same_as_no_metadata(self):
        self.transcript([])
        self.subagent("a1", [turn("s1")], role=None)
        run, = self.claude()["runs"]
        self.assertEqual(run["role"], NOT_RECORDED)

    def test_a_linked_session_folder_is_not_followed_for_subagents(self):
        self.transcript([turn("main")])
        outside = self.root / "outside"
        folder = outside / "subagents"
        folder.mkdir(parents=True)
        self.write(folder / "agent-a1.jsonl", [turn("s1", model="claude-haiku-4-5")])
        (folder / "agent-a1.meta.json").write_bytes(b'{"agentType": "web-fetch"}')
        sandbox.symlink(outside, self.project / SESSION, target_is_directory=True)
        block = self.claude()
        run, = block["runs"]
        self.assertEqual(run["role"], MAIN)
        self.assertEqual(len(self.requests(block)), 1)

    def test_a_session_path_that_is_not_a_folder_has_no_subagents(self):
        self.transcript([turn("main")])
        (self.project / SESSION).write_bytes(b"not a folder")
        block = self.claude()
        self.assertEqual(len(self.requests(block)), 1)
        self.assertEqual(block["incomplete"], [])

    def test_a_session_with_no_usage_is_a_complete_zero_not_a_missing_measure(self):
        self.transcript([{"type": "user", "timestamp": STAMP, "sessionId": SESSION,
                          "message": {"role": "user", "content": "hello"}}])
        usage = self.usage()
        block = next(block for block in usage["providers"]
                     if block["provider"] == "claude")
        self.assertEqual(block["state"], "empty")
        self.assertEqual(block["subtotalUsd"], 0.0)
        self.assertTrue(block["priced"])
        self.assertTrue(block["complete"])
        self.assertEqual(usage["totalUsd"], 0.0)
        self.assertTrue(usage["complete"])


class RepeatedMessageTests(SessionCase):
    def test_one_response_written_as_two_content_blocks_counts_once(self):
        self.transcript([turn("same"), turn("same")])
        block = self.claude()
        run, = block["runs"]
        self.assertEqual(len(run["requests"]), 1)
        self.assertEqual(run["calls"], 1)
        self.assertEqual(self.requests(block)[0]["output"], 5)

    def test_a_parent_echo_of_a_subagent_response_counts_once_with_the_agents_role(self):
        self.transcript([turn("echo")])
        self.subagent("a1", [turn("echo", stamp="2026-10-12T09:59:00Z")], role="web-fetch")
        block = self.claude()
        self.assertEqual(len(self.requests(block)), 1)
        run, = block["runs"]
        self.assertEqual((run["role"], run["runId"]), ("web-fetch", "a1"))

    def test_a_late_complete_copy_replaces_the_partial_one(self):
        self.transcript([turn("late", omit=("output_tokens",)),
                         turn("late", output=7)])
        block = self.claude()
        request, = self.requests(block)
        self.assertEqual(request["output"], 7)
        self.assertIn("costUsd", request)
        self.assertTrue(block["runs"][0]["complete"])
        self.assertEqual(block["incomplete"], [])

    def test_a_richer_copy_keeps_the_model_the_earlier_copy_named(self):
        partial = turn("late", model="claude-opus-5-5", omit=("output_tokens",))
        richer = turn("late", output=7)
        del richer["message"]["model"]
        self.transcript([partial, richer])
        block = self.claude()
        run, = block["runs"]
        self.assertEqual(run["model"], "claude-opus-5-5")
        request, = self.requests(block)
        self.assertEqual(request["output"], 7)

    def test_a_richer_copy_that_disagrees_is_a_conflict(self):
        partial = turn("late", output=5, omit=("cache_read_input_tokens",))
        richer = turn("late", output=7, cache_read=0)
        self.transcript([partial, richer])
        block = self.claude()
        request, = self.requests(block)
        self.assertEqual(request["output"], 5)
        self.assertIn("conflicting usage for one response", block["incomplete"])

    def test_complementary_partial_copies_merge_into_one_complete_response(self):
        early = turn("split", input_tokens=10, output=5,
                     omit=("cache_read_input_tokens", "cache_creation_input_tokens"))
        late = turn("split", cache_read=40, cache_write=0,
                    omit=("input_tokens", "output_tokens"))
        self.transcript([early, late])
        block = self.claude()
        request, = self.requests(block)
        self.assertEqual((request["newInput"], request["cacheRead"],
                          request["cacheWrite"], request["output"]), (10, 40, 0, 5))
        self.assertIn("costUsd", request)
        self.assertTrue(block["runs"][0]["complete"])

    def test_conflicting_copies_are_counted_once_and_named_incomplete(self):
        self.transcript([turn("twice", output=5), turn("twice", output=7)])
        block = self.claude()
        self.assertEqual(len(self.requests(block)), 1)
        self.assertEqual(self.requests(block)[0]["output"], 5)
        self.assertIn("conflicting usage for one response", block["incomplete"])
        self.assertFalse(block["complete"])

    def test_a_response_without_an_identity_is_kept_and_named_incomplete(self):
        self.transcript([turn(None)])
        block = self.claude()
        request, = self.requests(block)
        self.assertIsNone(request["requestId"])
        self.assertIn("response identity not recorded", block["incomplete"])
        self.assertIsNone(block["runs"][0]["calls"])


class TokenAccountingTests(SessionCase):
    def test_a_disjoint_input_counter_is_taken_as_new_input(self):
        # Claude supplies input, cache-read and cache-creation as separate
        # counters, so the recorded input is already the new input.
        self.transcript([turn("one", input_tokens=100, cache_read=40, output=0)])
        request, = self.requests(self.claude())
        self.assertEqual((request["newInput"], request["cacheRead"]), (100, 40))
        self.assertEqual((request["cacheWrite"], request["output"]), (0, 0))
        self.assertEqual(request["total"], 140)
        self.assertAlmostEqual(request["costUsd"], (100 * 4 + 40 * 0.2) / 1_000_000)

    def test_a_disjoint_input_is_kept_when_cached_reads_exceed_it(self):
        # A cache read can be larger than the new input; it is never subtracted
        # from it, so the request stays priced.
        self.transcript([turn("cached", input_tokens=10, cache_read=40, output=0)])
        request, = self.requests(self.claude())
        self.assertEqual((request["newInput"], request["cacheRead"]), (10, 40))
        self.assertIn("costUsd", request)
        self.assertNotIn("unpriced", request)
        self.assertNotIn("input smaller than its cached counts",
                         self.claude()["incomplete"])

    def test_reasoning_inside_output_contributes_once_and_is_kept_as_detail(self):
        self.transcript([turn("one", input_tokens=10, output=10, reasoning=4)])
        request, = self.requests(self.claude())
        self.assertEqual(request["reasoning"], 4)
        self.assertEqual(request["total"], 20)
        self.assertAlmostEqual(request["costUsd"], 0.00024)

    def test_a_recorded_zero_is_a_measurement_and_a_missing_count_is_not(self):
        self.transcript([turn("missing", omit=("output_tokens",)),
                         turn("zero", input_tokens=0, output=0)])
        block = self.claude()
        missing, zero = self.requests(block)
        self.assertIsNone(missing["output"])
        self.assertNotIn("costUsd", missing)
        self.assertIn("unpriced", missing)
        self.assertEqual(zero["output"], 0)
        self.assertEqual(zero["costUsd"], 0.0)
        self.assertIn("rateSource", zero)
        self.assertFalse(block["complete"])

    def test_a_cumulative_total_is_detail_and_never_charged_beside_the_buckets(self):
        record = turn("one", input_tokens=10, output=5)
        record["message"]["usage"]["total_tokens"] = 999
        self.transcript([record])
        request, = self.requests(self.claude())
        self.assertEqual(request["total"], 15)
        self.assertAlmostEqual(request["costUsd"], (10 * 4 + 5 * 20) / 1_000_000)


class PricingTests(SessionCase):
    def test_two_requests_straddling_a_tier_use_each_requests_own_rate(self):
        self.transcript([turn("under", model="claude-haiku-5-5", input_tokens=50_000, output=0),
                         turn("over", model="claude-haiku-5-5", input_tokens=200_000, output=0)])
        block = self.claude()
        under, over = self.requests(block)
        self.assertAlmostEqual(under["costUsd"], 0.005)
        self.assertAlmostEqual(over["costUsd"], 0.1)
        self.assertEqual({under["rateSource"], over["rateSource"]}, {"table"})
        self.assertAlmostEqual(block["subtotalUsd"], 0.105)

    def test_cache_reads_are_priced_at_their_own_rate(self):
        self.transcript([turn("read", input_tokens=40, cache_read=40, output=0)])
        request, = self.requests(self.claude())
        # The new input is 40 tokens beside 40 cached reads, each at its own rate.
        self.assertAlmostEqual(request["costUsd"], (40 * 4 + 40 * 0.2) / 1_000_000)

    def test_five_minute_and_one_hour_writes_use_their_own_lifetimes(self):
        self.transcript([turn("writes", input_tokens=10_000, cache_write=10_000,
                              write_5m=4_000, write_1h=6_000, output=0)])
        request, = self.requests(self.claude())
        expected = (10_000 * 4 + 4_000 * 5 + 6_000 * 8) / 1_000_000
        self.assertAlmostEqual(request["costUsd"], expected)
        self.assertEqual(request["cacheWrite"], 10_000)

    def test_an_unknown_generation_is_unpriced_not_borrowed_from_its_family(self):
        self.transcript([turn("near", model="claude-opus-5-1")])
        block = self.claude()
        request, = self.requests(block)
        self.assertNotIn("costUsd", request)
        self.assertIn("unpriced", request)
        self.assertIsNone(block["subtotalUsd"])
        self.assertFalse(block["priced"])

    def test_a_model_no_rate_names_is_unpriced(self):
        self.transcript([turn("mystery", model="vendor-mystery-1")])
        request, = self.requests(self.claude())
        self.assertEqual(request["unpriced"], "no published rate for vendor-mystery-1")

    def test_a_deepseek_run_never_takes_a_host_cost_figure(self):
        self.transcript([
            tool_use("Bash", "dsk exec --prompt hello", "tool-1"),
            {"type": "cost-state", "timestamp": STAMP, "totalCostUSD": 2.61,
             "startTime": 0, "hasUnknownModelCost": False},
        ])
        block = next(block for block in self.usage()["providers"]
                     if block["provider"] == "deepseek")
        self.assertEqual(block["state"], "ready")
        run, = block["runs"]
        self.assertIsNone(run["costUsd"])
        self.assertFalse(run["priced"])

    def test_a_long_tier_request_reports_the_rate_source_of_the_tier_it_priced(self):
        # The price came from the -over- card, so the reported source is that
        # card's state, never the base generation's.
        prices, _ = priced(self.config(), NOW)
        families = agents.price_families(prices)
        info = {"haiku-5-5": {"state": "live"},
                "haiku-5-5-over-100000": {"state": "cached"}}
        request = {"newInput": 200_000, "cacheRead": 0, "cacheWrite": 0,
                   "output": 0, "atEpoch": None}
        cost, source, marker = _price(request, "claude-haiku-5-5", prices, families, info)
        self.assertIsNotNone(cost)
        self.assertIsNone(marker)
        self.assertEqual(source, "cached")

    def test_repricing_an_unpriced_request_drops_its_stale_cost(self):
        # A request its provider reader had priced, but whose rate the session
        # layer cannot apply, must not keep the old cost beside "unpriced".
        prices, _ = priced(self.config(), NOW)
        block = {"runs": [{"model": "vendor-mystery-1", "requests": [
            {"newInput": 10, "cacheRead": 0, "cacheWrite": 0, "output": 0,
             "costUsd": 1.23, "rateSource": "table"}]}]}
        _price_block(block, prices, agents.price_families(prices), {})
        request = block["runs"][0]["requests"][0]
        self.assertIn("unpriced", request)
        self.assertNotIn("costUsd", request)
        self.assertNotIn("rateSource", request)


class DocumentSummaryTests(SessionCase):
    def test_the_document_states_a_priced_total_and_every_level_below_it(self):
        self.transcript([turn("one", input_tokens=100, output=0)])
        usage = self.usage()
        self.assertEqual(usage["state"], "ready")
        self.assertTrue(usage["priced"])
        self.assertTrue(usage["complete"])
        self.assertAlmostEqual(usage["totalUsd"], 0.0004)
        block = next(block for block in usage["providers"]
                     if block["provider"] == "claude")
        self.assertAlmostEqual(block["subtotalUsd"], 0.0004)
        run, = block["runs"]
        self.assertAlmostEqual(run["costUsd"], 0.0004)
        request, = run["requests"]
        self.assertEqual(set(request) & {"costUsd", "rateSource"},
                         {"costUsd", "rateSource"})
        # The keys the other provider readers already emit are untouched.
        self.assertTrue({"runId", "model", "role", "calls", "perRequest", "requests"}
                        <= set(run))

    def test_an_unconfigured_provider_that_was_invoked_is_not_complete(self):
        # Codex was invoked but its sessions directory is unconfigured: the run
        # is unmeasured, so the provider is counted and the total is a floor.
        self.transcript([tool_use("Bash", "codex exec hello", "tool-1")])
        usage = self.usage()
        codex = next(block for block in usage["providers"]
                     if block["provider"] == "codex")
        self.assertEqual(codex["state"], "unconfigured")
        self.assertTrue(codex["runs"])
        self.assertFalse(codex["priced"])
        self.assertFalse(codex["complete"])
        self.assertFalse(usage["priced"])
        self.assertFalse(usage["complete"])

    def test_a_truncated_worker_run_stays_incomplete_through_repricing(self):
        # The worker transcript is longer than the byte bound, so its run is
        # priced from the tail and marked incomplete. Repricing the block in
        # the session layer must not clear that.
        home = self.root / "dsk-home"
        (home / "projects" / "-work-project").mkdir(parents=True)
        markers = home / "fleet-parents"
        markers.mkdir()
        (markers / "worker-a.json").write_bytes(json.dumps(
            {"type": "fleet_parent", "parent_session_id": SESSION}).encode())
        pad = {"type": "summary", "pad": "x" * 8000}
        payload = (json.dumps(pad) + "\n" + json.dumps(turn("m-1", output=5)) + "\n")
        (home / "projects" / "-work-project" / "worker-a.jsonl").write_bytes(
            payload.encode())
        self.transcript([tool_use("Bash", "dsk exec --prompt hello", "tool-1")])
        usage = self.usage(
            providers=[{"id": "parent", "home": str(self.home)},
                       {"id": "dsk", "home": str(home), "usageProvider": "deepseek"}],
            limits={"agentTranscriptBytes": 4096})
        block = next(block for block in usage["providers"]
                     if block["provider"] == "deepseek")
        run, = block["runs"]
        self.assertTrue(run["priced"])
        self.assertFalse(run["complete"])

    def test_a_missing_parent_transcript_is_unavailable_with_no_total(self):
        usage = session_usage(self.config(), "11111111-1111-4111-8111-111111111111",
                              now=NOW)
        self.assertEqual(usage["state"], "unavailable")
        self.assertIsNone(usage["totalUsd"])
        self.assertFalse(usage["priced"])
        self.assertFalse(usage["complete"])

    def test_two_project_folders_holding_one_name_are_ambiguous(self):
        self.transcript([turn("one")])
        other = self.home / "projects" / "-other-project"
        self.write(other / (SESSION + ".jsonl"), [turn("one")])
        usage = self.usage()
        self.assertEqual(usage["state"], "unavailable")
        self.assertIn("ambiguous", usage["reason"])

    def test_a_session_id_that_could_climb_is_refused(self):
        for identifier in ("../parent", "", "bad id"):
            with self.subTest(identifier=identifier):
                usage = session_usage(self.config(), identifier, now=NOW)
                self.assertEqual(usage["state"], "unavailable")
                self.assertIn("session ID", usage["reason"])

    def test_the_usage_switch_disables_every_read(self):
        usage = session_usage(self.config(sources={"statusline": {"enabled": False},
                                                  "sessionUsage": {"enabled": False}}),
                              SESSION, now=NOW)
        self.assertEqual(usage["state"], "disabled")
        self.assertEqual(usage["providers"], [])
        self.assertFalse(usage["priced"])


if __name__ == "__main__":
    unittest.main()
