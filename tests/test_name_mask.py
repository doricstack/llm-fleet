"""Display-name masking at the reader boundary."""

import json
import random
import re
import sys
import tempfile
import time
from pathlib import Path
import unittest
from re import _parser

from paths import ROOT
from readers import custom, jobs, prs, runtime, skills, worktrees
from readers.runtime import clean_name


def corpus():
    return json.loads((ROOT / "config/fixtures/masking.json").read_bytes())


def generated_names():
    """The reader and surface suites use this same stream of synthetic inputs."""
    randomizer = random.Random(43411)
    fragments = ["".join(row["parts"]) for row in corpus()]
    separators = ("", "", "", " ", "-", "_", "=", ":", "\u200b")
    for _ in range(3072):
        pieces = [randomizer.choice(fragments)]
        for _ in range(randomizer.randint(1, 6)):
            pieces.extend((randomizer.choice(separators), randomizer.choice(fragments)))
        value = "".join(pieces)
        limit = randomizer.choice((1024, 1024, randomizer.randint(1, len(value))))
        yield value, limit


def nested_unbounded(nodes, inside=False):
    for op, args in nodes:
        if op in (_parser.MAX_REPEAT, _parser.MIN_REPEAT, _parser.POSSESSIVE_REPEAT):
            _, maximum, child = args
            unbounded = maximum == _parser.MAXREPEAT
            if inside and unbounded or nested_unbounded(child, inside or unbounded):
                return True
        elif op in (_parser.SUBPATTERN, _parser.ASSERT, _parser.ASSERT_NOT):
            if nested_unbounded(args[-1], inside):
                return True
        elif op == _parser.BRANCH:
            if any(nested_unbounded(branch, inside) for branch in args[1]):
                return True
    return False


class DisplayNameTests(unittest.TestCase):
    def test_whitespace_keeps_word_boundaries(self):
        for space in ("\t", "\n", "\u00a0", "\u2003", "\u2028"):
            for label, value, expected in (
                ("password", "sample9pass", "password  [masked]"),
                ("login", "sample9user", "login  [masked]"),
                ("MID", "12345678", "[masked]"),
                ("card", "4111111111111111", "[masked]"),
            ):
                with self.subTest(space=repr(space), label=label):
                    self.assertEqual(clean_name(label + space * 2 + value, 80), expected)

    def test_inspection_ends_at_the_raw_lookahead_boundary(self):
        limit = 8
        padding = "\x00" * (limit + 16384 - 2)
        self.assertEqual(clean_name(padding + "A B", limit), "A ")
        self.assertEqual(clean_name(padding + "AB", limit), "AB")
        for value in (None, {}, 19, True, ""):
            self.assertEqual(clean_name(value, limit), "")

    def test_value_cut_by_the_window_is_hidden(self):
        limit = 20
        prefix = "build token=ab"
        padding = "\x00" * (limit + 16384 - len(prefix))
        self.assertEqual(clean_name(padding + prefix + "cd12345", limit), "build [masked]")
        self.assertEqual(clean_name("ordinary" * 3000, limit), "[masked]")

    def test_credential_is_masked_before_the_display_cut(self):
        self.assertEqual(clean_name("token=sample12345", 7), "[masked")
        self.assertEqual(clean_name("\U0001f680 token=sample12345", 5), "\U0001f680 [ma")

    def test_shared_masking_corpus(self):
        for row in corpus():
            with self.subTest(case=row["case"]):
                value = "".join(row["parts"])
                expected = value if row.get("unchanged") else row["expected"]
                limit = row.get("limit", 1024)
                self.assertEqual(clean_name(value, limit), expected)
                self.assertEqual(runtime.mask_name(value, limit), (expected, row["fired"]))

    def test_rule_order_changes_nothing(self):
        reversed_rules = tuple(reversed(runtime.mask_rules()))
        for row in corpus():
            with self.subTest(case=row["case"]):
                value = "".join(row["parts"])
                limit = row.get("limit", 1024)
                self.assertEqual(runtime.mask_name(value, limit, reversed_rules),
                                 runtime.mask_name(value, limit))

    def test_generated_names_are_idempotent(self):
        for value, limit in generated_names():
            shown = clean_name(value, limit)
            self.assertEqual(clean_name(shown, limit), shown, (value, limit))

    def test_every_rule_has_a_firing_case_and_a_near_miss(self):
        rule_ids = {rule.name for rule in runtime.mask_rules()}
        fired, missed = set(), set()
        for row in corpus():
            fired.update(row["fired"])
            if row.get("nearMiss"):
                value = "".join(row["parts"])
                self.assertEqual(runtime.mask_name(value, row.get("limit", 1024)), (value, []))
                missed.update(row["nearMiss"])
        self.assertEqual(fired, rule_ids)
        self.assertEqual(missed, rule_ids)

    def test_what_fired_is_named_rather_than_counted(self):
        result = runtime.mask_name("loc_2 org_1 org_3", 100)
        self.assertEqual(result, ("[masked] [masked] [masked]", ["organization", "location"]))

    def test_a_hidden_value_is_replaced_never_repeated(self):
        result = runtime.mask_name("password\u200bsample9pass", 100)
        self.assertEqual(result, ("password[masked]", ["sign-in"]))
        self.assertEqual(runtime.mask_name(result[0], 100), (result[0], []))
        self.assertEqual(runtime.mask_name("[masked]", 100), ("[masked]", []))

    def test_each_label_uses_its_own_value(self):
        for raw, expected in (("token=token= fixture12345", "token=[masked]"),
                              ("login=login= sample9pass", "[masked]"),
                              ("login password sample9pass", "login password [masked]")):
            with self.subTest(raw=raw):
                self.assertEqual(clean_name(raw, 1024), expected)

    def test_custom_row_masks_before_cutting_each_display_field(self):
        source = dict.fromkeys(("title", "detail", "slot"), "token=fixture12345")
        row = custom.custom_row(source, 7)
        for key in source:
            self.assertEqual(row[key], "[masked")

    def test_job_display_masks_before_cut_and_preserves_the_suggested_action(self):
        secret = "token=fixture12345"
        record = {"needs": secret, "suggestedReply": secret, "detail": secret,
                  "fan": [{"kind": secret, "label": secret}]}
        with tempfile.TemporaryDirectory() as home:
            path = Path(home) / "jobs" / "fixture" / "state.json"
            path.parent.mkdir(parents=True)
            path.write_bytes(json.dumps(record).encode("utf-8"))
            limits = {"questionCharacters": 7, "jobStateBytes": 2048}
            question = jobs.job_question(Path(home), "fixture", limits)
            self.assertEqual(question, ("[masked", "token=f", jobs.question_digest(secret), "[masked"))
            detail, fans = jobs.job_activity(Path(home), "fixture", limits)
            self.assertEqual((detail, fans), ("[masked", [{"kind": "[masked", "label": "[masked"}]))
            record["suggestedReply"] = " " * 7 + secret
            path.write_bytes(json.dumps(record).encode("utf-8"))
            question = jobs.job_question(Path(home), "fixture", limits)
            self.assertEqual(question[3], " " * 7)

    def test_pr_labels_mask_before_their_display_bound(self):
        prefix = "a" * (prs.CHECK_NAME_LENGTH - 9) + " "
        checks, _ = prs.check_runs([{"name": prefix + "token=fixture12345"},
                                    {"name": "password\u200bsample9pass"}], 10)
        self.assertEqual({item["name"] for item in checks}, {prefix + "[masked]", "password[masked]"})
        [pull] = prs.pull_requests("example/project", [{"headRefOid": "token=fixture12345"}], name_limit=100)
        self.assertEqual(pull["head"], "[masked]")

    def test_shortened_and_full_paths_mask_the_original_spelling(self):
        home = Path("fixture") / "home"
        label = "password\u200bsample9pass"
        target = str(home / label)
        self.assertEqual(jobs.short_path(target, home, 1024), str(Path("~") / "password[masked]"))
        for folded in (None, home):
            item = skills.skill_item({"target": target, "verdict": "issues", "issues": [
                {"finding": label}]}, folded, 200, 1024)
            self.assertEqual(item["name"], "password[masked]")
            self.assertEqual(item["target"], str((home if folded is None else Path("~")) / "password[masked]"))
            self.assertIn("password[masked]", item["issue"])

    def test_worktree_diagnostic_masks_before_the_display_bound(self):
        prefix = "a" * 151 + " "
        self.assertEqual(worktrees.first_line(prefix + "token=fixture12345"), prefix + "[masked]")

    def test_private_key_label_is_bounded_at_forty_characters(self):
        for prefix_length in (29, 30):
            header = "-----BEGIN " + "A" * prefix_length + "PRIVATE KEY-----"
            self.assertEqual(clean_name(header + "sample", 1024),
                             "[masked]" if prefix_length == 29 else header + "sample")

    def test_patterns_refuse_nested_unbounded_quantifiers(self):
        self.assertTrue(nested_unbounded(_parser.parse(r"(?:a+|b)+", re.ASCII)))
        for rule in runtime.mask_rules():
            with self.subTest(rule=rule.name):
                for pattern in rule.patterns:
                    self.assertFalse(nested_unbounded(_parser.parse(pattern.pattern, pattern.flags)))

    def test_adversarial_input_at_the_full_window_finishes_within_one_second(self):
        limit = 1024
        size = 16384 + limit
        for fragment, prefix in (("-----BEGIN " + "PRIVATE KEY-----", ""),
                                 ("-----BEGIN " + "A" * 90, ""),
                                 ("password ", ""), ("token=", ""), ("a", "token=9")):
            value = (prefix + fragment * size)[:size]
            with self.subTest(fragment=fragment):
                start = time.perf_counter()
                clean_name(value, limit)
                self.assertLess(time.perf_counter() - start, 1)
        chain = "MID-1234" + "org_1" * ((size - 8) // 5)
        start = time.perf_counter()
        result = runtime.mask_name(chain, limit)
        self.assertLess(time.perf_counter() - start, 1)
        self.assertEqual(result, ("[masked]", ["organization", "merchant identifier"]))


if __name__ == "__main__":
    if sys.argv[1:] == ["--generated"]:
        json.dump([(value, limit, *runtime.mask_name(value, limit))
                   for value, limit in generated_names()], sys.stdout)
    else:
        unittest.main()
