#!/usr/bin/env python3
"""Rate-card parsing, driven through pages captured from each provider.

The OpenAI and Gemini excerpts were read on 2026-11-26. The other fixtures
were captured on 2026-10-20, with Fable 5.2 pricing added on 2026-11-25.
The cases that matter are the ones where the page is not what the
parser expects: a model the card does not list, a table whose shape moved, a
host the card does not name, and the invisible characters a real page carries.
Each must refuse by name rather than price a model with another one's rate.

Run with: python3 tests/test_rate_cards.py -v
"""

from datetime import date
from pathlib import Path
import json
import shutil
import subprocess
import sys
import tempfile
import unittest

from paths import PLUGIN

from readers import gemini_rates, rate_cards
from readers.rate_cards import RateError


CARDS = Path(__file__).resolve().parent / "fixtures" / "rate-cards"


def page(name: str) -> str:
    return (CARDS / name).read_text(encoding="utf-8")


FLASH = "gemini-3.8-flash"
LITE = "gemini-3.5-flash-lite"


class GeminiRateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.page = page("gemini.md")

    def rates(self, text: str, model: str = FLASH, day: date = date(2026, 12, 31)):
        return rate_cards.parse("gemini", text, model, applied_on=day)

    def test_flash_prices_change_on_january_first(self) -> None:
        self.assertEqual(self.rates(self.page), [{"input": 0.75, "output": 3.75, "cacheRead": 0.075}])
        self.assertEqual(self.rates(self.page, day=date(2027, 1, 1)),
                         [{"input": 1.50, "output": 7.50, "cacheRead": 0.15}])

    def test_standard_prices_on_a_crlf_page(self) -> None:
        text = self.page.replace("\n", "\r\n")
        self.assertEqual(self.rates(text), [{"input": 0.75, "output": 3.75, "cacheRead": 0.075}])

    def test_undated_flash_lite_rates_apply_on_both_dates(self) -> None:
        for day in (date(2026, 12, 31), date(2027, 1, 1)):
            with self.subTest(day=day):
                self.assertEqual(self.rates(self.page, LITE, day),
                                 [{"input": 0.30, "output": 2.50, "cacheRead": 0.03}])

    def test_only_the_standard_paid_tier_prices_the_named_model(self) -> None:
        opening = '{% tab title="Standard" %}'
        through = self.page.partition('{% /tab %}')[0]
        batch = through[through.index(opening):].replace('title="Standard"', 'title="Batch"')
        batch = batch.replace("$0.75", "$70.00") + '{% /tab %}\n'
        text = self.page.replace(opening, batch + opening, 1).replace("Free of charge", "$900")
        self.assertEqual(self.rates(text)[0]["input"], 0.75)
        for missing in (self.page.replace(FLASH + '"', FLASH + '-preview"'),
                        self.page.replace(opening, '{% tab title="Batch" %}', 1),
                        self.page.replace("Paid Tier, per 1M tokens in USD", "Paid per request", 1)):
            with self.assertRaisesRegex(RateError, FLASH):
                self.rates(missing)

    def test_storage_can_never_supply_a_missing_cache_read_price(self) -> None:
        text = self.page.replace("$0.03", "Not published")
        with self.assertRaisesRegex(RateError, "Context caching price"):
            self.rates(text, LITE)

    def test_dates_are_read_from_the_page_and_overlapping_prices_are_refused(self) -> None:
        shifted = self.page.replace("December 31, 2026", "February 28, 2027")
        shifted = shifted.replace("January 1, 2027", "March 1, 2027")
        self.assertEqual(self.rates(shifted, day=date(2027, 2, 28))[0]["input"], 0.75)
        self.assertEqual(self.rates(shifted, day=date(2027, 3, 1))[0]["input"], 1.50)
        overlap = self.page.replace("January 1, 2027", "December 31, 2026")
        with self.assertRaisesRegex(RateError, FLASH):
            self.rates(overlap)

    def test_a_missing_or_malformed_paid_row_is_refused_by_name(self) -> None:
        for source in (self.page.replace("Output price (including thinking tokens)", "Output", 1),
                       self.page.replace("$3.75 through", "3.75 through", 1),
                       self.page.replace("$3.75 through", "$3.75 or $4 through", 1)):
            with self.assertRaisesRegex(RateError, "Output price"):
                self.rates(source)

    def test_a_damaged_cached_schedule_cannot_supply_a_price(self) -> None:
        rates = {"input": 0.3, "output": 2.5, "cacheRead": 0.03}
        for periods in (None, [], [{"from": None, "through": "unknown", "rates": rates}],
                        [{"from": "2027-02-01", "through": "2027-01-01", "rates": rates}],
                        [{"from": None, "through": None, "rates": {"input": 0.3}}]):
            with self.subTest(periods=periods), self.assertRaisesRegex(RateError, LITE):
                gemini_rates.select(periods, date(2027, 1, 1), LITE)


class AnthropicTests(unittest.TestCase):
    def test_each_generation_reads_its_own_row(self) -> None:
        text = page("anthropic.md")
        self.assertEqual(rate_cards.parse("anthropic", text, "fable-5-2"),
                         [{"input": 8, "write5m": 10, "write1h": 16, "cacheRead": 0.2, "output": 40}])
        self.assertEqual(rate_cards.parse("anthropic", text, "opus-5-5"),
                         [{"input": 4.0, "write5m": 5, "write1h": 8, "cacheRead": 0.2, "output": 20.0}])
        self.assertEqual(rate_cards.parse("anthropic", text, "fable-5-1"),
                         [{"input": 10.0, "write5m": 12.5, "write1h": 20, "cacheRead": 0.25, "output": 50.0}])
        # The page prices Sonnet 5.5 cache hits at a twentieth of input, not a tenth.
        self.assertEqual(rate_cards.parse("anthropic", text, "sonnet-5-5"),
                         [{"input": 2.0, "write5m": 2.5, "write1h": 4, "cacheRead": 0.1, "output": 10.0}])

    def test_a_generation_is_not_read_from_a_longer_name(self) -> None:
        text = page("anthropic.md")
        # "Opus 5" must not take the "Opus 5.5" row, nor "Fable 5" the "Fable 5.1" one.
        self.assertEqual(rate_cards.parse("anthropic", text, "opus-5"),
                         [{"input": 5.0, "write5m": 6.25, "write1h": 10, "cacheRead": 0.5, "output": 25.0}])
        self.assertEqual(rate_cards.parse("anthropic", text, "fable-5"),
                         [{"input": 10.0, "write5m": 12.5, "write1h": 20, "cacheRead": 1.0, "output": 50.0}])

    def test_tiers_are_selected_by_label_in_either_order(self) -> None:
        text = page("anthropic.md")
        low, high = [line for line in text.splitlines()
                     if line.startswith("| Claude Haiku 5.5 (")][:2]
        for source in (text, text.replace(low + "\n" + high, high + "\n" + low)):
            self.assertEqual(rate_cards.parse("anthropic", source, "haiku-5-5"),
                             [{"input": 0.1, "write5m": 0.125, "write1h": 0.2,
                               "cacheRead": 0.01, "output": 0.5}])
            self.assertEqual(rate_cards.parse("anthropic", source, "haiku-5-5-over-100000"),
                             [{"input": 0.5, "write5m": 0.625, "write1h": 1,
                               "cacheRead": 0.05, "output": 2.5}])

    def test_missing_or_renamed_rate_rows_are_refused_by_name(self) -> None:
        text = page("anthropic.md")
        for model, name in (("haiku-5-5", "Claude Haiku 5.5 (for prompts up to 100,000 tokens)"),
                            ("haiku-5-5-over-100000", "Claude Haiku 5.5 (for prompts over 100,000 tokens)"),
                            ("fable-5-2", "Claude Fable 5.2")):
            with self.subTest(model=model), self.assertRaises(RateError) as caught:
                rate_cards.parse("anthropic", text.replace(name, "Other model", 1), model)
            self.assertIn(model, str(caught.exception))
            self.assertIn("not on the card", str(caught.exception))

    def test_a_missing_or_extra_cell_refuses_the_named_row(self) -> None:
        text = page("anthropic.md")
        for model, name in (("haiku-5-5", "Claude Haiku 5.5 (for prompts up to"),
                            ("haiku-5-5-over-100000", "Claude Haiku 5.5 (for prompts over"),
                            ("fable-5-2", "Claude Fable 5.2")):
            line = next(row for row in text.splitlines() if row.startswith("| " + name))
            for changed in (line.rsplit("|", 2)[0] + "|", line + " $1 |"):
                with self.subTest(model=model), self.assertRaisesRegex(RateError, model):
                    rate_cards.parse("anthropic", text.replace(line, changed, 1), model)

    def test_a_duplicate_row_refuses_the_ambiguous_price(self) -> None:
        text = page("anthropic.md")
        line = next(row for row in text.splitlines() if row.startswith("| Claude Fable 5.2"))
        with self.assertRaisesRegex(RateError, "fable-5-2"):
            rate_cards.parse("anthropic", text.replace(line, line + "\n" + line), "fable-5-2")

    def test_a_changed_cache_write_duration_is_refused_by_name(self) -> None:
        for duration, renamed in (("5m", "15m"), ("1h", "2h")):
            text = page("anthropic.md").replace(duration + " cache writes", renamed + " cache writes", 1)
            with self.subTest(duration=duration), self.assertRaisesRegex(RateError, duration + " cache writes"):
                rate_cards.parse("anthropic", text, "haiku-5-5")

    def test_a_model_the_card_does_not_list_is_refused(self) -> None:
        with self.assertRaisesRegex(RateError, "not on the card"):
            rate_cards.parse("anthropic", page("anthropic.md"), "opus-9-9")

    def test_a_moved_column_is_refused(self) -> None:
        text = page("anthropic.md").replace("| Output tokens ", "| Output ", 1)
        with self.assertRaisesRegex(RateError, "column"):
            rate_cards.parse("anthropic", text, "opus-5-5")


class OpenAITests(unittest.TestCase):
    def test_the_card_parser_and_request_reader_use_the_packaged_threshold_rule(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            for package in ("config", "readers"):
                shutil.copytree(PLUGIN / package, root / package, ignore=shutil.ignore_patterns("__pycache__"))
            schema_file = root / "config" / "schema.json"
            schema = json.loads(schema_file.read_bytes())
            rule = next(rule for rule in schema["rules"] if rule["rule"] == "cardPromptThreshold")
            rule["thresholdsByParser"]["openai"] = 900
            schema_file.write_bytes(json.dumps(schema).encode("utf-8"))
            probe = (
                "from readers.rate_cards import openai_model\n"
                "from readers.agents import price_key\n"
                "prices = {'rateCardSpecs': {'custom': 'openai https://example.org'}, "
                "'longPromptThresholdTokens': {'custom': 900}}\n"
                "print(openai_model('custom-over-900'))\n"
                "print(price_key('custom', 901, prices))\n"
            )
            result = subprocess.run([sys.executable, "-c", probe], cwd=root, capture_output=True,
                                    text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.splitlines(), ["custom", "custom-over-900"])

    def test_generation_selects_tier_when_card_names_a_base_model(self) -> None:
        base = "gpt-6.2-astra"
        [long] = rate_cards.parse("openai", page("openai.md"), base, generation=base + "-over-272000")
        self.assertEqual(long, {"input": 16, "output": 60, "cacheRead": 0.8,
                                "write30m": 20, "write12h": 40})

    def test_model_override_cannot_name_a_context_tier(self) -> None:
        long = "gpt-6.2-astra-over-272000"
        with self.assertRaisesRegex(RateError, "model=.*over-272000"):
            rate_cards.parse("openai", page("openai.md"), long, generation=long)

    def test_an_unpublished_context_tier_names_the_generation(self) -> None:
        generation = "custom-generation-over-300000"
        with self.assertRaisesRegex(RateError, generation):
            rate_cards.parse("openai", page("openai.md"), "gpt-6.2-sol", generation=generation)

    def test_standard_prices_both_contexts_and_write_lifetimes(self) -> None:
        text = page("openai.md")
        self.assertEqual(rate_cards.parse("openai", text, "gpt-6.2-astra"),
                         [{"input": 8, "output": 40, "cacheRead": 0.4,
                           "write30m": 10, "write12h": 20}])
        self.assertEqual(rate_cards.parse("openai", text, "gpt-6.2-astra-over-272000"),
                         [{"input": 16, "output": 60, "cacheRead": 0.8,
                           "write30m": 20, "write12h": 40}])

    def test_a_model_only_in_another_table_is_refused(self) -> None:
        text = page("openai.md").replace("| gpt-6.2-astra |", "| gpt-6.2-astra-preview |", 1)
        for mode in ("Batch", "Flex", "Fast", "Ultrafast"):
            with self.subTest(mode=mode), self.assertRaisesRegex(RateError, "gpt-6.2-astra"):
                rate_cards.parse("openai", text.replace("### Batch", "### " + mode), "gpt-6.2-astra")

    def test_model_without_published_write_prices_names_the_missing_price(self) -> None:
        with self.assertRaisesRegex(RateError, r"gpt-5\.5: Short context 30m write"):
            rate_cards.parse("openai", page("openai.md"), "gpt-5.5")

    def test_a_changed_column_names_the_expected_label(self) -> None:
        text = page("openai.md")
        for replacement in ("Short context read | Short context 30m write",
                            "Short context 30m write | Short context cached input"):
            with self.subTest(replacement=replacement), self.assertRaisesRegex(RateError, "Short context cached input"):
                rate_cards.parse("openai", text.replace("Short context cached input | Short context 30m write",
                                                       replacement, 1), "gpt-6.2-astra")

    def test_unpublished_or_malformed_cells_refuse_the_named_price(self) -> None:
        text = page("openai.md")
        for value in ("-", "10.00", "$10.00 or $12.00", "$10.00/hour"):
            with self.subTest(value=value), self.assertRaisesRegex(RateError, "gpt-6.2-astra.*Short context 30m write"):
                rate_cards.parse("openai", text.replace("$10.00 | $20.00", value + " | $20.00", 1),
                                 "gpt-6.2-astra")

    def test_duplicate_model_and_wrong_row_length_are_refused(self) -> None:
        text = page("openai.md")
        row = next(line for line in text.splitlines() if line.startswith("| gpt-6.2-astra |"))
        for replacement in (row + "\n" + row, row.rsplit("|", 2)[0] + "|"):
            with self.subTest(replacement=replacement), self.assertRaisesRegex(RateError, "gpt-6.2-astra"):
                rate_cards.parse("openai", text.replace(row, replacement, 1), "gpt-6.2-astra")


class DeepSeekTests(unittest.TestCase):
    def test_both_periods_are_read(self) -> None:
        rates = rate_cards.parse("deepseek", page("deepseek.html"), "deepseek-flash")
        self.assertEqual(rates, [{"input": 0.15, "cacheRead": 0.003, "output": 0.6},
                                 {"input": 0.3, "cacheRead": 0.006, "output": 1.2}])

    def test_the_other_column_is_its_own_model(self) -> None:
        flash = rate_cards.parse("deepseek", page("deepseek.html"), "deepseek-flash")
        pro = rate_cards.parse("deepseek", page("deepseek.html"), "deepseek-v4-pro")
        self.assertNotEqual(flash, pro)
        self.assertEqual(len(pro), 2)

    def test_invisible_characters_in_a_live_page_are_read_through(self) -> None:
        # The live page carries zero-width spaces and the fixture does not.
        text = page("deepseek.html").replace("deepseek-flash", "deepseek-\u200bflash", 1)
        text = "\ufeff" + text.replace("$0.15", "$\u00a00.15", 1)
        rates = rate_cards.parse("deepseek", text, "deepseek-flash")
        self.assertEqual(rates[0], {"input": 0.15, "cacheRead": 0.003, "output": 0.6})

    def test_a_model_the_card_does_not_list_is_refused(self) -> None:
        with self.assertRaisesRegex(RateError, "not on the card"):
            rate_cards.parse("deepseek", page("deepseek.html"), "deepseek-r9")


class KimiTests(unittest.TestCase):
    def test_the_model_row_is_read(self) -> None:
        self.assertEqual(rate_cards.parse("kimi", page("kimi.md"), "kimi-k2.7-code"),
                         [{"input": 0.95, "cacheRead": 0.19, "output": 4.0}])

    def test_a_model_the_card_does_not_list_is_refused(self) -> None:
        with self.assertRaisesRegex(RateError, "not on the card"):
            rate_cards.parse("kimi", page("kimi.md"), "kimi-k9")


class MimoTests(unittest.TestCase):
    def test_the_realtime_row_is_read(self) -> None:
        self.assertEqual(rate_cards.parse("mimo", page("mimo.md"), "mimo-v2.6-flash"),
                         [{"input": 0.14, "cacheRead": 0.0028, "output": 0.28}])

    def test_a_page_without_the_overseas_section_is_refused(self) -> None:
        text = page("mimo.md").replace("### Overseas Pricing of the Model", "### Pricing")
        with self.assertRaisesRegex(RateError, "section"):
            rate_cards.parse("mimo", text, "mimo-v2.6-flash")


class OpenRouterTests(unittest.TestCase):
    def test_the_named_host_is_read(self) -> None:
        rates = rate_cards.parse("openrouter", page("openrouter.json"),
                                 "deepseek/deepseek-v4.1-flash", host="Together")
        self.assertEqual(rates, [{"input": 0.3, "cacheRead": 0.006, "output": 1.2}])

    def test_a_card_without_a_host_is_refused(self) -> None:
        # One model, many hosts, many prices: which one served the session is
        # not on the page, and the highest of thirty is nobody's bill.
        with self.assertRaisesRegex(RateError, "host"):
            rate_cards.parse("openrouter", page("openrouter.json"), "deepseek/deepseek-v4.1-flash")

    def test_a_host_the_model_does_not_run_on_is_refused(self) -> None:
        with self.assertRaisesRegex(RateError, "host"):
            rate_cards.parse("openrouter", page("openrouter.json"),
                             "deepseek/deepseek-v4.1-flash", host="Nobody")

    def test_another_model_answer_is_refused(self) -> None:
        with self.assertRaisesRegex(RateError, "model"):
            rate_cards.parse("openrouter", page("openrouter.json"), "z-ai/glm-5.3",
                             host="Together")

    def test_a_host_with_an_unknown_cache_price_is_refused(self) -> None:
        document = json.loads(page("openrouter.json"))
        for endpoint in document["data"]["endpoints"]:
            if endpoint["provider_name"] == "Together":
                endpoint["pricing"].pop("input_cache_read", None)
                endpoint["supports_implicit_caching"] = True
        with self.assertRaisesRegex(RateError, "incomplete"):
            rate_cards.parse("openrouter", json.dumps(document), "deepseek/deepseek-v4.1-flash",
                             host="Together")


class ParserTests(unittest.TestCase):
    def test_an_unknown_parser_is_refused(self) -> None:
        with self.assertRaisesRegex(RateError, "no parser"):
            rate_cards.parse("guesswork", "anything", "opus-5-5")

    def test_a_negative_or_missing_rate_is_refused(self) -> None:
        text = page("kimi.md").replace('{"$"}0.95', '{"$"}-0.95', 1)
        self.assertNotEqual(text, page("kimi.md"))
        with self.assertRaises(RateError):
            rate_cards.parse("kimi", text, "kimi-k2.7-code")

    def test_the_parsers_named_are_the_ones_that_run(self) -> None:
        self.assertEqual(set(rate_cards.PARSERS),
                         {"anthropic", "deepseek", "gemini", "kimi", "mimo", "openai", "openrouter"})


if __name__ == "__main__":
    unittest.main()
