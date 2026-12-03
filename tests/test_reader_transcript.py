#!/usr/bin/env python3
"""Transcript economics, driven through real files and a real command.

The cases that matter are the ones where the transcript is not what a reader would
like: absent, empty, half-written, damaged in the middle, holding records that are
not assistant turns, or longer than the byte limit. Each has to land in a state
that says which happened, and the arithmetic has to be the arithmetic.

Run with: python3 tests/test_reader_transcript.py -v
"""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import paths  # noqa: F401  (puts the plugin root on the path)

from readers import transcript
from readers.rates import CACHE_NAME, RECORDS


ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "plugins" / "llm-fleet" / "readers" / "transcript.py"
# The `sources.agents` group as the schema defaults it, for the current
# generation of each family: the session section prices its cache saving from
# the same rates the agent cards do. A key names a generation, which is what the
# shipped maps hold, so each entry here is a generation the tests read with.
PRICES = {"inputPricePerMTok": {"fable-5-1": 10, "opus-5-5": 4, "sonnet-5-5": 2,
                                "haiku-5-5": 0.1, "haiku-5-5-over-100000": 0.5},
          "outputPricePerMTok": {"fable-5-1": 50, "opus-5-5": 20, "sonnet-5-5": 10,
                                 "haiku-5-5": 0.5},
          "cacheReadPricePerMTok": {"fable-5-1": 0.25, "opus-5-5": 0.2, "sonnet-5-5": 0.2,
                                    "haiku-5-5": 0.01, "haiku-5-5-over-100000": 0.05},
          "longPromptThresholdTokens": {"haiku-5-5": 100_000},
          "cacheWrite5mMultiplier": 1.25, "cacheWrite1hMultiplier": 2}


def assistant(input_tokens=0, cache_creation=0, cache_read=0, extra=None, long_lived=None):
    usage = {"input_tokens": input_tokens,
             "cache_creation_input_tokens": cache_creation,
             "cache_read_input_tokens": cache_read}
    if long_lived is not None:
        usage["cache_creation"] = {"ephemeral_5m_input_tokens": cache_creation - long_lived,
                                   "ephemeral_1h_input_tokens": long_lived}
    if extra:
        usage.update(extra)
    return {"type": "assistant", "message": {"usage": usage}}


class TranscriptCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def config_file(self):
        """A configuration of this case's own: the command reads no machine's file."""
        path = self.root / "config.json"
        path.write_text(json.dumps({"stateDir": str(self.root / "state")}))
        return path

    def transcript(self, records, name="session.jsonl"):
        path = self.root / name
        path.write_bytes(("\n".join(
            record if isinstance(record, str) else json.dumps(record) for record in records
        ) + "\n").encode("utf-8"))
        return path

    def read(self, path, model_id="claude-opus-5-5[1m]", max_bytes=1048576, prices=PRICES):
        return transcript.read_transcript(path, max_bytes=max_bytes, model_id=model_id,
                                          prices=prices)

    def test_savings_use_the_request_date_and_only_require_used_lifetimes(self):
        model = "gemini-3.8-flash"
        prices = {**PRICES, "inputPricePerMTok": {model: 1.5}, "cacheReadPricePerMTok": {model: .15},
                  "pricePeriods": {model: [
                      {"from": None, "through": "2026-12-31", "rates": {"input": .75, "output": 3.75, "cacheRead": .075}},
                      {"from": "2027-01-01", "through": None, "rates": {"input": 1.5, "output": 7.5, "cacheRead": .15}}
                  ]}}
        record = assistant(cache_read=1_000_000)
        record["message"]["model"] = "gemini-3.8-flash"
        for stamp, expected in (("2026-12-31T23:00:00Z", .675), ("2027-01-01T00:00:00Z", 1.35)):
            record["timestamp"] = stamp
            with self.subTest(stamp=stamp):
                self.assertEqual(self.read(self.transcript([record]), prices=prices).get("savedUsd"), expected)
        del record["timestamp"]
        refused = self.read(self.transcript([record]), prices=prices)
        self.assertNotIn("savedUsd", refused)
        self.assertIn("timestamp", refused["reason"])

    def test_the_arithmetic_is_the_arithmetic(self):
        # saved = read * (in - read rate) - write5m * in * 0.25 - write1h * in * 1, per million
        rates = transcript.rates_for("opus-5-5", PRICES)
        self.assertEqual(rates, {"input": 4.0, "cacheRead": 0.2, "write5m": 5, "write1h": 8})
        self.assertAlmostEqual(transcript.saved_usd(20_000, 0, 1_780_000, rates), 6.744)
        self.assertAlmostEqual(transcript.saved_usd(0, 20_000, 1_780_000, rates), 6.684)
        self.assertAlmostEqual(transcript.saved_usd(0, 0, 0, rates), 0.0)

    def test_a_summed_session_reports_its_economics(self):
        path = self.transcript([
            assistant(1_000, 20_000, 880_000),
            {"type": "user", "message": {"content": "next"}},
            assistant(500, 0, 900_000),
        ])
        document = self.read(path)
        self.assertEqual(document["state"], "ready")
        self.assertEqual(document["records"], 2)
        self.assertEqual(document["inputTokens"], 1_500)
        self.assertEqual(document["cacheCreationTokens"], 20_000)
        self.assertEqual(document["cacheReadTokens"], 1_780_000)
        self.assertEqual(document["cacheWrite1hTokens"], 0)
        self.assertEqual(document["rawTokens"], 1_801_500)
        self.assertEqual(document["savedTokens"], 1_686_000)
        self.assertEqual(document["priceFamily"], "opus-5-5")
        self.assertEqual(document["pricePerMTok"], 4)
        self.assertEqual(document["savedUsd"], 6.744)

    def test_card_only_openai_generation_reports_its_missing_threshold(self):
        model = "card-only"
        prices = dict(PRICES, rateCardSpecs={model: "openai https://example.com/prices"})
        result = self.read(self.transcript([assistant(input_tokens=300001)]), model_id=model, prices=prices)
        self.assertNotIn("savedUsd", result)
        self.assertIn(model, result["reason"])
        self.assertIn("272000", result["reason"])

    def test_openai_writes_use_the_recorded_lifetime(self):
        model = "gpt-6.2-astra"
        prices = {"inputPricePerMTok": {model: 8}, "cacheReadPricePerMTok": {model: .4},
                  "longPromptThresholdTokens": {model: 272000},
                  "cacheWrite30mPricePerMTok": {model: 10}, "cacheWrite12hPricePerMTok": {model: 20}}
        record = assistant(0, 100_000, 0)
        record["message"]["model"] = model
        unknown = self.read(self.transcript([record]), prices=prices)
        self.assertNotIn("savedUsd", unknown)
        self.assertIn("lifetime", unknown["reason"])
        record["message"]["usage"]["cache_creation"] = {"ephemeral_12h_input_tokens": 100_000}
        self.assertEqual(self.read(self.transcript([record]), prices=prices)["savedUsd"], -1.2)

    def test_inconsistent_openai_write_split_withholds_session_savings(self):
        model = "demo"
        prices = {"rateCardSpecs": {model: "openai https://example.com/prices"},
                  "longPromptThresholdTokens": {model: 272_000},
                  "inputPricePerMTok": {model: 2}, "cacheReadPricePerMTok": {model: .1}}
        split = {"ephemeral_1h_input_tokens": 100_001}
        path = self.transcript([assistant(cache_read=100_000),
                                assistant(cache_creation=100_000, extra={"cache_creation": split})])
        result = self.read(path, model_id=model, prices=prices)
        self.assertNotIn("savedUsd", result)
        self.assertNotIn("savedTokens", result)
        self.assertEqual((result["cacheReadTokens"], result["cacheCreationTokens"]), (100_000, 100_000))
        self.assertEqual(result["prices"], "absent")
        self.assertIn(model, result["reason"])
        self.assertIn("total", result["reason"])

    def test_a_long_lived_cache_write_is_priced_at_its_own_premium(self):
        # One million written, four hundred thousand of it for an hour:
        # 600k at a quarter of the input rate over, 400k at the whole of it.
        path = self.transcript([assistant(0, 1_000_000, 0, long_lived=400_000)])
        document = self.read(path)
        self.assertEqual(document["cacheCreationTokens"], 1_000_000)
        self.assertEqual(document["cacheWrite1hTokens"], 400_000)
        self.assertEqual(document["savedUsd"], -2.2)
        self.assertEqual(document["savedTokens"], -550_000)

    def test_a_corrected_openai_split_can_price_the_same_response(self):
        model = "gpt-6.2-astra"
        prices = {"inputPricePerMTok": {model: 8}, "cacheReadPricePerMTok": {model: .4},
                  "longPromptThresholdTokens": {model: 272_000}, "cacheWrite12hPricePerMTok": {model: 20}}
        records = []
        for count in (100_001, 100_000):
            record = assistant(cache_creation=100_000, extra={"cache_creation": {"ephemeral_1h_input_tokens": count}})
            record["message"].update(id="same-response", model=model)
            records.append(record)
        result = self.read(self.transcript(records), prices=prices)
        self.assertEqual(result.get("savedUsd"), -1.2)
        self.assertEqual(result["records"], 1)
        self.assertEqual(result["cacheCreationTokens"], 100_000)

    def test_conflicting_cache_write_lifetime_splits_leave_the_response_unpriced(self):
        # Two copies of one response that agree on the writes but disagree on
        # their lifetime split cannot price the response.
        records = []
        for long_lived in (0, 1_000):
            record = assistant(cache_creation=1_000, long_lived=long_lived)
            record["message"]["id"] = "split-conflict"
            records.append(record)
        result = self.read(self.transcript(records))
        self.assertEqual(result["records"], 1)
        self.assertEqual(result["cacheCreationTokens"], 1_000)
        self.assertNotIn("savedUsd", result)
        self.assertEqual(result["prices"], "absent")
        self.assertIn("conflicting cache write lifetime split", result["reason"])

    def test_an_unpublished_anthropic_write_lifetime_keeps_the_recorded_total(self):
        split = {"ephemeral_24h_input_tokens": 100}
        result = self.read(self.transcript([assistant(cache_creation=100, extra={"cache_creation": split})]))
        self.assertEqual(result["cacheCreationTokens"], 100)
        self.assertIn("24h", result["reason"])
        self.assertNotIn("savedUsd", result)

    def test_cardless_claude_cache_savings_use_the_turn_or_session_model(self):
        family = "opus-7"
        prices = {**PRICES, "inputPricePerMTok": {family: 4}, "cacheReadPricePerMTok": {family: .2}}
        for recorded_model, session_model in ((None, "claude-opus-7"), ("claude-opus-7", "other")):
            with self.subTest(recorded_model=recorded_model):
                entry = assistant(cache_creation=1_000_000, long_lived=400_000)
                if recorded_model:
                    entry["message"]["model"] = recorded_model
                result = self.read(self.transcript([entry]), model_id=session_model, prices=prices)
                self.assertEqual(result.get("savedUsd"), -2.2)

    def test_cardless_write_refusal_names_the_non_claude_model(self):
        model = "notclaude-opus-7"
        prices = {**PRICES, "inputPricePerMTok": {"opus-7": 4}, "cacheReadPricePerMTok": {"opus-7": .2}}
        entry = assistant(cache_creation=100, long_lived=0)
        entry["message"]["model"] = model
        result = self.read(self.transcript([entry]), prices=prices)
        self.assertNotIn("savedUsd", result)
        self.assertIn(model, result["reason"])

    def test_an_unsplit_cache_write_is_taken_at_the_short_lived_premium(self):
        # The cheaper premium never overstates what the cache saved.
        split = self.read(self.transcript([assistant(0, 1_000_000, 0, long_lived=0)], "a.jsonl"))
        unsplit = self.read(self.transcript([assistant(0, 1_000_000, 0)], "b.jsonl"))
        self.assertEqual(split["savedUsd"], unsplit["savedUsd"])
        self.assertEqual(unsplit["savedUsd"], -1.0)

    def test_a_response_written_as_several_records_counts_once(self):
        # The host writes a record per content block, each with the whole
        # response's usage. A record without an identifier is still counted.
        first = assistant(100, 0, 1_000)
        first["message"]["id"] = "m1"
        second = assistant(50, 0, 500)
        second["message"]["id"] = "m2"
        document = self.read(self.transcript([first, first, first, second,
                                              assistant(1, 0, 0)]))
        self.assertEqual(document["records"], 3)
        self.assertEqual(document["inputTokens"], 151)
        self.assertEqual(document["cacheReadTokens"], 1_500)

    def test_a_partial_record_leaves_the_request_for_the_complete_one(self):
        def record(usage):
            return {"type": "assistant",
                    "message": {"id": "m1", "model": "claude-haiku-5-5", "usage": usage}}

        partial = record({"input_tokens": 0, "output_tokens": 50})
        complete = record({"input_tokens": 0, "cache_creation_input_tokens": 0,
                           "cache_read_input_tokens": 150_000, "output_tokens": 50})
        result = self.read(self.transcript([partial, complete]))
        self.assertEqual(result["records"], 1)
        self.assertEqual(result["cacheReadTokens"], 150_000)
        self.assertEqual(result["pricePerMTok"], 0.5)
        self.assertEqual(result["savedUsd"], 0.0675)

    def test_a_request_no_record_measures_leaves_the_cost_absent(self):
        for identifier in ("m2", None):
            with self.subTest(identifier=identifier):
                message = {"model": "claude-opus-5-5",
                           "usage": {"cache_read_input_tokens": 1000, "output_tokens": 5}}
                if identifier:
                    message["id"] = identifier
                result = self.read(self.transcript(
                    [assistant(cache_read=1000), {"type": "assistant", "message": message}]))
                self.assertEqual(result["records"], 2)
                self.assertEqual(result["cacheReadTokens"], 2000)
                self.assertEqual(result["prices"], "absent")
                self.assertNotIn("savedUsd", result)

    def test_partial_response_preserves_known_counts_and_names_missing_fields(self):
        partial = {"type": "assistant", "message": {"id": "m1", "usage": {"input_tokens": 42}}}
        result = self.read(self.transcript([partial, partial]))
        self.assertEqual((result["state"], result["records"], result["inputTokens"]), ("ready", 1, 42))
        self.assertIsNone(result.get("cacheCreationTokens"))
        self.assertIsNone(result.get("cacheReadTokens"))
        self.assertIsNone(result.get("rawTokens"))
        self.assertNotIn("savedUsd", result)
        for field in ("cache_creation_input_tokens", "cache_read_input_tokens"):
            self.assertIn(field, " ".join(result["incomplete"]))

    def test_conflicting_response_copies_withhold_savings_in_either_order(self):
        first, second = assistant(42, 0, 1_000_000), assistant(42, 0, 2_000_000)
        for row in (first, second):
            row["message"]["id"] = "same"
        forward = self.read(self.transcript([first, second]))
        backward = self.read(self.transcript([second, first]))
        self.assertEqual(forward, backward)
        self.assertEqual((forward["inputTokens"], forward["records"]), (42, 1))
        self.assertIsNone(forward.get("cacheReadTokens"))
        self.assertNotIn("savedUsd", forward)
        self.assertNotIn("savedTokens", forward)
        self.assertIn("conflict", " ".join(forward["incomplete"]))

    def test_conflicting_partial_copies_keep_only_agreed_counts(self):
        def partial(read):
            return {"type": "assistant", "message": {"id": "same", "usage": {
                "input_tokens": 42, "cache_read_input_tokens": read}}}
        for order in ((1_000_000, 2_000_000), (2_000_000, 1_000_000)):
            with self.subTest(order=order):
                result = self.read(self.transcript([partial(count) for count in order]))
                self.assertEqual(result["records"], 1)
                self.assertEqual(result["inputTokens"], 42)
                self.assertIsNone(result["cacheReadTokens"])
                self.assertNotIn("savedUsd", result)
                reason = " ".join(result["incomplete"])
                self.assertIn("cache_creation_input_tokens not recorded", reason)
                self.assertIn("conflicting cache_read_input_tokens", reason)

    def test_complete_copy_cannot_override_a_contradictory_partial_count(self):
        complete = assistant(42, 0, 1_000_000, extra={"output_tokens": 5})
        complete["message"]["id"] = "same"
        partial = {"type": "assistant", "message": {"id": "same", "usage": {
            "cache_read_input_tokens": 2_000_000}}}
        for records in ([partial, complete], [complete, partial]):
            with self.subTest(first=records[0]):
                result = self.read(self.transcript(records))
                self.assertIsNone(result.get("cacheReadTokens"))
                self.assertEqual(result["inputTokens"], 42)
                self.assertEqual(result.get("outputTokens"), 5)
                self.assertIn("conflicting cache_read_input_tokens", " ".join(result["incomplete"]))
                self.assertNotIn("savedUsd", result)

    def test_output_only_response_keeps_the_recorded_output(self):
        row = {"type": "assistant", "message": {"id": "m1", "usage": {"output_tokens": 42}}}
        result = self.read(self.transcript([row, row]))
        self.assertEqual(result.get("outputTokens"), 42)
        self.assertEqual((result["records"], result["state"]), (1, "ready"))
        self.assertIsNone(result["inputTokens"])
        for key in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"):
            self.assertIn(key + " not recorded", " ".join(result["incomplete"]))
        self.assertNotIn("savedUsd", result)

    def test_the_price_comes_from_the_generation_the_model_names(self):
        path = self.transcript([assistant(0, 0, 1_000_000)])
        fable = self.read(path, model_id="claude-fable-5-1")
        opus = self.read(path, model_id="claude-opus-5-5")
        sonnet = self.read(path, model_id="claude-sonnet-5-5")
        haiku = self.read(path, model_id="claude-haiku-5-5")
        self.assertEqual((fable["priceFamily"], fable["pricePerMTok"], fable["savedUsd"]),
                         ("fable-5-1", 10, 9.75))
        self.assertEqual((opus["priceFamily"], opus["pricePerMTok"], opus["savedUsd"]),
                         ("opus-5-5", 4, 3.8))
        self.assertEqual((sonnet["priceFamily"], sonnet["pricePerMTok"], sonnet["savedUsd"]),
                         ("sonnet-5-5", 2, 1.8))
        self.assertEqual((haiku["priceFamily"], haiku["pricePerMTok"], haiku["savedUsd"]),
                         ("haiku-5-5", 0.5, 0.45))

    def test_each_request_uses_its_own_complete_prompt_length(self):
        at_limit = assistant(10_000, 40_000, 50_000, long_lived=10_000,
                             extra={"output_tokens": 500_000})
        over_by_read = assistant(10_000, 40_000, 50_001, long_lived=10_000)
        over_by_read["message"]["id"] = "high"
        for request in (at_limit, over_by_read):
            request["message"]["model"] = "claude-haiku-5-5"
        base = self.read(self.transcript([at_limit]))
        high = self.read(self.transcript([over_by_read]))
        self.assertEqual((base["pricePerMTok"], high["pricePerMTok"]), (0.1, 0.5))
        mixed = self.read(self.transcript([at_limit, over_by_read, over_by_read]))
        # Base savings $0.00275 plus high savings $0.01375045.
        self.assertEqual(mixed["savedUsd"], 0.0165)
        self.assertEqual(mixed["savedTokens"], 55_001)
        self.assertNotIn("pricePerMTok", mixed)
        self.assertEqual(mixed["priceFamily"], "haiku-5-5")

    def test_each_request_uses_its_own_model_and_unknown_usage_keeps_cost_absent(self):
        haiku = assistant(0, 0, 1_000_000)
        haiku["message"]["model"] = "claude-haiku-5-5"
        opus = assistant(0, 0, 1_000_000)
        mixed = self.read(self.transcript([haiku, opus]))
        self.assertEqual(mixed["savedUsd"], 4.25)
        self.assertEqual(mixed["savedTokens"], 1_850_000)
        self.assertNotIn("pricePerMTok", mixed)
        self.assertNotIn("priceFamily", mixed)
        opus["message"]["model"] = "no-such-model"
        unknown = self.read(self.transcript([haiku, opus]))
        self.assertEqual(unknown["prices"], "absent")
        self.assertNotIn("savedUsd", unknown)

    def test_host_placeholders_cannot_claim_a_real_requests_id(self):
        synthetic = assistant(extra={"output_tokens": 1})
        synthetic["message"].update(model="<synthetic>", id="real")
        empty = assistant()
        empty["message"].update(model="unpriced", id="real")
        real = assistant(0, 0, 1_000_000)
        real["message"]["id"] = "real"
        result = self.read(self.transcript([synthetic, empty, real]))
        self.assertEqual((result["records"], result["savedUsd"]), (1, 3.8))

    def test_a_malformed_model_never_uses_the_session_model(self):
        record = assistant(0, 0, 1_000_000)
        record["message"]["model"] = {"name": "broken"}
        result = self.read(self.transcript([record]))
        self.assertEqual(result["prices"], "absent")
        self.assertNotIn("savedUsd", result)

    def test_live_write_prices_override_multipliers_even_at_zero_input_price(self):
        prices = dict(PRICES, inputPricePerMTok={"opus-5-5": 0},
                      cacheWrite5mPricePerMTok={"opus-5-5": 3},
                      cacheWrite1hPricePerMTok={"opus-5-5": 7})
        result = self.read(self.transcript([assistant(0, 1_000_000, 0, long_lived=200_000)]),
                           prices=prices)
        self.assertEqual(result["savedUsd"], -3.8)
        self.assertNotIn("savedTokens", result)

    def test_a_model_outside_the_families_has_no_saving_rather_than_another_rate(self):
        path = self.transcript([assistant(0, 0, 1_000_000)])
        other = self.read(path, model_id="qwen3-coder")
        self.assertEqual(other["state"], "ready")
        self.assertEqual(other["priceFamily"], "other")
        self.assertEqual(other["prices"], "absent")
        self.assertNotIn("savedUsd", other)
        self.assertNotIn("savedTokens", other)
        self.assertNotIn("pricePerMTok", other)

    def test_a_family_rate_never_prices_a_model_of_another_family(self):
        # A map naming a family without a generation prices that family's own
        # models, and nothing else: a model outside every family has no saving
        # rather than whatever rate a fallback happened to reach.
        prices = json.loads(json.dumps(PRICES))
        prices["inputPricePerMTok"]["opus"] = 4
        prices["cacheReadPricePerMTok"]["opus"] = 0.2
        document = self.read(self.transcript([assistant(0, 0, 1_000_000)]),
                             model_id="qwen3-coder", prices=prices)
        self.assertEqual(document["priceFamily"], "other")
        self.assertEqual(document["prices"], "absent")
        self.assertNotIn("savedUsd", document)
        self.assertNotIn("savedTokens", document)
        self.assertNotIn("pricePerMTok", document)

    def test_a_configured_other_family_prices_a_model_outside_the_rest(self):
        prices = json.loads(json.dumps(PRICES))
        prices["inputPricePerMTok"]["other"] = 3
        prices["cacheReadPricePerMTok"]["other"] = 0.3
        other = self.read(self.transcript([assistant(0, 0, 1_000_000)]),
                          model_id="qwen3-coder", prices=prices)
        self.assertEqual((other["pricePerMTok"], other["savedUsd"]), (3, 2.7))

    def test_a_generation_the_configuration_adds_prices_its_model(self):
        # A vendor key names the generation, which is what the shipped maps
        # hold and what a key has to name to price anything.
        prices = json.loads(json.dumps(PRICES))
        prices["inputPricePerMTok"]["mythos-1"] = 3
        prices["cacheReadPricePerMTok"]["mythos-1"] = 0.3
        document = self.read(self.transcript([assistant(0, 0, 1_000_000)]),
                             model_id="mythos-1", prices=prices)
        self.assertEqual((document["priceFamily"], document["pricePerMTok"],
                          document["savedUsd"]), ("mythos-1", 3, 2.7))

    def test_a_key_naming_only_a_vendor_prices_no_model_of_it(self):
        # A vendor key without a generation is not a whole model, so it prices
        # nothing rather than every model the vendor ships.
        prices = json.loads(json.dumps(PRICES))
        prices["inputPricePerMTok"]["mythos"] = 3
        prices["cacheReadPricePerMTok"]["mythos"] = 0.3
        document = self.read(self.transcript([assistant(0, 0, 1_000_000)]),
                             model_id="mythos-1", prices=prices)
        self.assertEqual(document["prices"], "absent")
        self.assertNotIn("pricePerMTok", document)
        self.assertNotIn("savedUsd", document)

    def test_a_family_with_no_cache_read_rate_has_no_saving(self):
        prices = json.loads(json.dumps(PRICES))
        del prices["cacheReadPricePerMTok"]["opus-5-5"]
        document = self.read(self.transcript([assistant(0, 0, 1_000_000)]), prices=prices)
        self.assertEqual(document["prices"], "absent")
        self.assertNotIn("savedUsd", document)

    def test_a_missing_write_multiplier_has_no_saving(self):
        prices = json.loads(json.dumps(PRICES))
        del prices["cacheWrite1hMultiplier"]
        document = self.read(self.transcript([assistant(0, 1, 1_000_000, long_lived=1)]), prices=prices)
        self.assertEqual(document["prices"], "absent")
        self.assertNotIn("savedUsd", document)

    def test_a_cold_session_reports_the_negative_saving_rather_than_clamping_it(self):
        # Nothing cached yet: the write premium is real, so the difference is
        # negative, and the renderer decides whether to draw it.
        path = self.transcript([assistant(0, 1_000_000, 0)])
        document = self.read(path)
        self.assertEqual(document["savedTokens"], -250_000)
        self.assertEqual(document["savedUsd"], -1.0)

    def test_records_that_are_not_assistant_turns_are_skipped_not_counted(self):
        path = self.transcript([
            {"type": "user", "message": {"content": "hello"}},
            {"type": "summary", "summary": "a summary"},
            {"type": "assistant", "message": {"content": [{"type": "text"}]}},
            assistant(10, 0, 0),
        ])
        document = self.read(path)
        self.assertEqual(document["records"], 1)
        self.assertEqual(document["damagedRecords"], 0)
        self.assertEqual(document["inputTokens"], 10)

    def test_a_damaged_record_is_counted_and_the_scan_continues(self):
        path = self.transcript([
            assistant(10, 0, 0),
            '{"type": "assistant", "message": {"usage":',  # written while read
            assistant(20, 0, 0),
        ])
        document = self.read(path)
        self.assertEqual(document["records"], 2)
        self.assertEqual(document["damagedRecords"], 1)
        self.assertEqual(document["inputTokens"], 30)
        self.assertEqual(document["state"], "ready")

    def test_a_record_whose_counts_are_not_counts_is_damaged(self):
        path = self.transcript([
            assistant(extra={"input_tokens": "ten"}),
            assistant(5, 0, 0),
        ])
        document = self.read(path)
        self.assertEqual(document["records"], 1)
        self.assertEqual(document["damagedRecords"], 1)
        self.assertEqual(document["inputTokens"], 5)

    def test_a_negative_count_is_damaged_rather_than_subtracted(self):
        path = self.transcript([assistant(-5, 0, 0), assistant(7, 0, 0)])
        document = self.read(path)
        self.assertEqual(document["inputTokens"], 7)
        self.assertEqual(document["damagedRecords"], 1)

    def test_a_cache_write_split_that_is_not_a_split_is_damaged(self):
        path = self.transcript([
            assistant(1, 10, 0, extra={"cache_creation": "ten"}),
            assistant(2, 10, 0, extra={"cache_creation": {"ephemeral_1h_input_tokens": -1}}),
            assistant(4, 10, 0, extra={"cache_creation": {"ephemeral_1h_input_tokens": 11}}),
            assistant(8, 10, 0, long_lived=10),
        ])
        document = self.read(path)
        self.assertEqual(document["damagedRecords"], 3)
        self.assertEqual(document["records"], 1)
        self.assertEqual(document["inputTokens"], 8)
        self.assertEqual(document["cacheWrite1hTokens"], 10)

    def test_a_boolean_count_is_damaged_rather_than_read_as_one(self):
        path = self.transcript([assistant(extra={"input_tokens": True}), assistant(3, 0, 0)])
        document = self.read(path)
        self.assertEqual(document["inputTokens"], 3)
        self.assertEqual(document["damagedRecords"], 1)

    def test_a_transcript_with_no_readable_record_is_empty_not_ready(self):
        path = self.transcript(['not json at all'])
        document = self.read(path)
        self.assertEqual(document["state"], "empty")
        self.assertEqual(document["damagedRecords"], 1)
        self.assertEqual(document["reason"], "no record in the transcript could be read")

    def test_a_transcript_holding_only_other_records_is_empty(self):
        path = self.transcript([{"type": "user", "message": {"content": "hi"}}])
        document = self.read(path)
        self.assertEqual(document["state"], "empty")
        self.assertEqual(document["records"], 0)
        self.assertNotIn("savedUsd", document)

    def test_a_missing_transcript_is_unavailable_and_says_so(self):
        document = self.read(self.root / "not-there.jsonl")
        self.assertEqual(document["state"], "unavailable")
        self.assertEqual(document["reason"], "the transcript is not there")

    def test_no_path_at_all_is_unavailable_rather_than_a_crash(self):
        document = self.read(None)
        self.assertEqual(document["state"], "unavailable")
        self.assertEqual(document["reason"], "the host named no transcript")

    def test_an_empty_file_is_empty(self):
        path = self.root / "empty.jsonl"
        path.write_text("")
        document = self.read(path)
        self.assertEqual(document["state"], "empty")
        self.assertEqual(document["bytes"], 0)

    def test_a_transcript_over_the_limit_is_truncated_and_says_so(self):
        path = self.transcript([assistant(1_000, 0, 0), assistant(2_000, 0, 0)])
        whole = self.read(path)
        self.assertEqual(whole["state"], "ready")
        self.assertEqual(whole["truncated"], False)
        self.assertEqual(whole["inputTokens"], 3_000)

        cut = self.read(path, max_bytes=120)
        self.assertEqual(cut["truncated"], True)
        self.assertIn("longer than 120 bytes", cut["reason"])
        self.assertLess(cut["inputTokens"], 3_000)
        self.assertLessEqual(cut["bytes"], 120)

    def test_a_half_written_final_line_is_not_counted_as_damage(self):
        # A cut read ends mid-record; the partial line is dropped rather than
        # reported as a damaged record that the transcript never contained.
        path = self.transcript([assistant(1_000, 0, 0), assistant(2_000, 0, 0)])
        cut = self.read(path, max_bytes=110)
        self.assertEqual(cut["truncated"], True)
        self.assertEqual(cut["damagedRecords"], 0)

    def test_a_limit_of_zero_is_refused(self):
        document = self.read(self.transcript([assistant(1, 0, 0)]), max_bytes=0)
        self.assertEqual(document["state"], "failed")
        self.assertIn("positive", document["reason"])

    def test_a_prices_map_without_the_family_reports_prices_absent(self):
        path = self.transcript([assistant(0, 0, 1_000_000)])
        document = transcript.read_transcript(path, max_bytes=1048576,
                                              model_id="claude-opus-4-6", prices={})
        self.assertEqual(document["state"], "ready")
        self.assertEqual(document["prices"], "absent")
        self.assertNotIn("savedUsd", document)

    def test_the_command_reads_the_prices_from_the_configuration(self):
        path = self.transcript([assistant(0, 0, 1_000_000)])
        result = subprocess.run([sys.executable, str(SCRIPT), "--config", str(self.config_file()),
                                 "--path", str(path),
                                 "--model", "claude-sonnet-5-5"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        document = json.loads(result.stdout)
        self.assertEqual(document["pricePerMTok"], 2)
        # A Sonnet 5.5 cache hit is a twentieth of input, $0.10, as Anthropic's
        # rate card lists it: a million read saves 2 - 0.1.
        self.assertEqual(document["savedUsd"], 1.9)

    def test_the_command_prices_a_fable_session_at_the_fable_rates(self):
        # The family the retired statusline map never had: priced at the
        # `other` rate of 5 there, at its own rates from the agents group here.
        # The key is the family and generation the rates were checked against.
        path = self.transcript([assistant(0, 0, 1_000_000)])
        result = subprocess.run([sys.executable, str(SCRIPT), "--config", str(self.config_file()),
                                 "--path", str(path),
                                 "--model", "claude-fable-5-1"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        document = json.loads(result.stdout)
        self.assertEqual((document["priceFamily"], document["pricePerMTok"]), ("fable-5-1", 10))
        self.assertEqual(document["savedUsd"], 9.75)

    def test_the_command_reads_the_cached_card_for_the_requests_tier(self):
        config = self.config_file()
        folder = self.root / "state" / RECORDS
        folder.mkdir(parents=True)
        high = {"rates": {"input": 4, "cacheRead": 1, "output": 8,
                          "write5m": 6, "write1h": 9}, "checkedAt": 1000}
        (folder / CACHE_NAME).write_bytes(json.dumps(
            {"cards": {"haiku-5-5-over-100000": high}}).encode("utf-8"))
        path = self.transcript([assistant(0, 60_000, 60_000, long_lived=20_000)])
        result = subprocess.run([sys.executable, str(SCRIPT), "--config", str(config),
                                 "--path", str(path), "--model", "claude-haiku-5-5"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        document = json.loads(result.stdout)
        self.assertEqual(document["pricePerMTok"], 4)
        self.assertEqual(document["savedUsd"], 0)

    def test_the_command_prices_an_older_generation_at_the_generation_rates(self):
        # A session on an older generation of a family the packaged keys name:
        # priced at that generation's own rates, not at its family's, and the
        # generation key wins over the family key it also matches.
        path = self.transcript([assistant(0, 0, 1_000_000)])
        result = subprocess.run([sys.executable, str(SCRIPT), "--config", str(self.config_file()),
                                 "--path", str(path),
                                 "--model", "claude-opus-4-7"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        document = json.loads(result.stdout)
        self.assertEqual((document["priceFamily"], document["pricePerMTok"]), ("opus-4-7", 5))
        self.assertEqual(document["savedUsd"], 4.5)

    def test_the_command_prices_a_generation_no_key_names_as_unpriced(self):
        # A generation the packaged keys do not name, of a family they do:
        # no cost rather than its family's rate, and no saving rather than one
        # priced at another generation's rate.
        path = self.transcript([assistant(0, 0, 1_000_000)])
        result = subprocess.run([sys.executable, str(SCRIPT), "--config", str(self.config_file()),
                                 "--path", str(path),
                                 "--model", "claude-opus-4-6"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        document = json.loads(result.stdout)
        self.assertEqual((document["priceFamily"], document["prices"]), ("other", "absent"))
        self.assertNotIn("savedUsd", document)
        self.assertNotIn("pricePerMTok", document)

    def test_the_command_exits_nonzero_when_there_is_no_economics(self):
        result = subprocess.run([sys.executable, str(SCRIPT), "--config", str(self.config_file()),
                                 "--path", str(self.root / "not-there.jsonl")],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(json.loads(result.stdout)["state"], "unavailable")


if __name__ == "__main__":
    unittest.main()
