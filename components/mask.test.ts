/**
 * Masking behavior, including what it must leave alone.
 *
 * Every rule is tested twice: once on the shape it exists to hide, and once on
 * ordinary text that must survive it. A masker that hides the wrong thing is
 * worse than none, because the pane then lies about what it is showing.
 *
 * The values here are invented. A real one written into a test would be a real
 * one published by this repository.
 *
 * Run with: node --import ./components/resolve.ts --test components/mask.test.ts
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as masker from "../plugins/llm-fleet/components/mask.ts";
import { hides, MASK, mask } from "../plugins/llm-fleet/components/mask.ts";

function didMask(value: string): boolean {
  return mask(value).rules.length > 0;
}

type Case = {case: string; parts: string[]; expected?: string; unchanged?: boolean;
             fired: string[]; nearMiss?: string[]; limit?: number};
const corpus = new URL("../config/fixtures/masking.json", import.meta.url);
const cases: Case[] = JSON.parse(readFileSync(corpus, "utf8"));

test("the pane agrees with the reader masking corpus on text and fired ids", () => {
  for (const row of cases) {
    const input = row.parts.join("");
    const expected = row.unchanged ? input : row.expected;
    assert.deepEqual(mask(input, row.limit), { text: expected, rules: row.fired }, row.case);
  }
});

test("masking the displayed reader text is idempotent", () => {
  for (const row of cases) {
    const shown = row.unchanged ? row.parts.join("") : row.expected;
    assert.deepEqual(mask(shown, row.limit), { text: shown, rules: [] }, row.case);
  }
});

test("generated names match the reader on text and fired ids and remain masked", () => {
  const generator = fileURLToPath(new URL("../tests/test_name_mask.py", import.meta.url));
  const python = process.env["PYTHON"] ||(process.platform === "win32" ? "python" : "python3");
  const result = spawnSync(python, ["-B", generator, "--generated"], {
    encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const readings: [string, number, string, string[]][] = JSON.parse(result.stdout);
  assert.equal(readings.length, 3072);
  for (const [value, limit, text, rules] of readings) {
    const detail = JSON.stringify([value, limit]);
    assert.deepEqual(mask(value, limit), { text, rules }, detail);
    assert.equal(mask(text, limit).text, text, detail);
  }
});

test("rule order changes nothing", () => {
  const reverse = [...masker.MASK_RULES].reverse();
  for (const row of cases) {
    const input = row.parts.join("");
    assert.deepEqual(mask(input, row.limit, reverse), mask(input, row.limit), row.case);
  }
});

test("every rule has a firing case and a near miss", () => {
  const ids = new Set(masker.MASK_RULES.map(rule => rule.name));
  assert.deepEqual(new Set(cases.flatMap(row => row.fired)), ids);
  const misses = cases.filter(row => row.unchanged && row.fired.length === 0);
  assert.deepEqual(new Set(misses.flatMap(row => row.nearMiss ?? [])), ids);
});

test("mask reads no further than the window", () => {
  const padding = "\u{E0041}".repeat(16384 + 7);
  assert.deepEqual(mask(padding + " A", 8), { text: " ", rules: [] });
  assert.deepEqual(mask(padding + "A", 8), { text: "A", rules: [] });
});

test("the fallback display limit equals the schema default", () => {
  const schema = new URL("../plugins/llm-fleet/config/schema.json", import.meta.url);
  const fields: {path: string; default: number}[] = JSON.parse(readFileSync(schema, "utf8")).fields;
  const limit = fields.find(field => field.path === "limits.nameCharacters")!.default;
  assert.equal(masker.DEFAULT_NAME_CHARACTERS, limit);
  assert.equal(mask("x".repeat(limit + 1)).text.length, limit);
});

test("a value cut by the window is hidden", () => {
  const limit = 15;
  const prefix = "name token=ab";
  const padding = "\x00".repeat(limit + 16384 - prefix.length);
  assert.deepEqual(mask(padding + prefix + "cdef12345", limit), {text: "name [masked]", rules: []});
});

test("mask cuts by code point after masking", () => {
  assert.equal(mask("\u{1f680} token=fixture12345", 5).text, "\u{1f680} [ma");
});

test("overlapping labels within one rule cannot expose the second value", () => {
  assert.equal(mask("token=token= fixture12345").text, "token=[masked]");
  assert.equal(mask("login=login= sample9pass").text, MASK);
  assert.equal(mask("login password sample9pass").text, "login password [masked]");
});

test("an unfinished nested private key extends beyond the first footer", () => {
  const text = shapedKey("-----BEGIN ", "PRIVATE KEY----- ", "-----BEGIN ", "RSA PRIVATE KEY----- ",
                         "-----END ", "PRIVATE KEY----- sample");
  assert.equal(mask(text).text, MASK);
});

test("adversarial input at the full window finishes within one second", () => {
  const limit = 1024;
  const size = limit + 16384;
  const samples = [shapedKey("-----BEG", "IN PRIVATE", " KEY-----"), "login password ", "key=", "token "]
    .map(part => part.repeat(Math.ceil(size / part.length)).slice(0, size));
  samples.push("token=" + "a".repeat(size - 7) + "1");
  const start = performance.now();
  for (const value of samples) mask(value, limit);
  const chain = "MID-1234" + "org_1".repeat(Math.floor((size - 8) / 5));
  const result = mask(chain, limit);
  assert.ok(performance.now() - start < 1000);
  assert.deepEqual(result, { text: MASK, rules: ["organization", "merchant identifier"] });
});

// A group with an unbounded repetition cannot itself repeat without a bound.
function nestsUnbounded(source: string): boolean {
  const groups = [false];
  const tokens = source.match(/\\.|\[(?:\\.|[^\]\\])*\]|\{\d+,\}|./g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "(") groups.push(false);
    else if (token === ")") {
      const inner = groups.pop();
      if (inner && /^(?:[+*]|\{\d+,\})$/.test(tokens[i + 1] ?? "")) return true;
      if (inner) groups[groups.length - 1] = true;
    } else if (/^(?:[+*]|\{\d+,\})$/.test(token)) groups[groups.length - 1] = true;
  }
  return false;
}

test("no rule nests unbounded quantifiers", () => {
  assert.equal(nestsUnbounded(/((?:a{2,})b)+/.source), true);
  for (const rule of masker.MASK_RULES) {
    assert.equal(nestsUnbounded(rule.pattern.source), false, rule.name);
  }
});

test("an unfinished PEM is reported as a private key", () => {
  assert.deepEqual(mask(shapedKey("-----BEGIN ", "PRIVATE KEY-----", "sample")),
                   { text: MASK, rules: ["private key"] });
});

test("an organization or location identifier is hidden", () => {
  assert.equal(didMask("key for the MID behind org_300382"), true);
  assert.equal(didMask("located at loc_173185"), true);
  assert.equal(mask("org_300382 and loc_173185").text, MASK + " and " + MASK);
});

test("a merchant identifier and an account number are hidden", () => {
  assert.equal(mask("MID 1234567").text, MASK);
  assert.equal(mask("MID: 1234567890").text, MASK);
  assert.equal(mask("account 1234567890").text, MASK);
  assert.equal(mask("card 4111111111111111").text, MASK);
});

test("a sign-in written with a separator is hidden", () => {
  assert.equal(mask("login: someone@example.invalid").text, MASK);
  assert.equal(mask("password=hunter2").text, MASK);
  assert.equal(mask("username = operator").text, MASK);
});

test("a sign-in written as a value that carries a digit is hidden", () => {
  assert.equal(mask("login y1avJp1mg").text, "login " + MASK);
  assert.equal(mask("(login y1avJp1mg)").text, "(login " + MASK + ")");
});

test("key material is hidden", () => {
  assert.equal(mask("token: abc123def456").text, MASK);
  assert.equal(mask("secure_key = 9f8e7d6c").text, MASK);
});

/**
 * A value in the shape of a key, joined from parts.
 *
 * The shape is what these cases test, and a key-shaped literal in this file is a
 * key-shaped literal the export would have to carry. Joining the parts keeps the
 * file publishable while the masker still sees the whole value.
 */
function shapedKey(...parts: string[]): string {
  return parts.join("");
}

test("a key carrying its vendor prefix is hidden", () => {
  const anthropic = shapedKey("sk-", "ant-", "api03-", "a".repeat(20));
  const hub = shapedKey("ghp", "_", "b".repeat(24));
  const aws = shapedKey("AKIA", "C".repeat(16));
  assert.equal(mask("key " + anthropic).text, "key " + MASK);
  assert.equal(mask("token " + hub).text, "token " + MASK);
  assert.equal(mask("id " + aws).text, "id " + MASK);
});

test("a private key block is hidden whole", () => {
  const block = shapedKey("-----BEGIN ", "RSA ", "PRIVATE KEY-----", "\n",
                          "d".repeat(40), "\n-----END ", "RSA ", "PRIVATE KEY-----");
  assert.equal(mask("here: " + block).text, "here: " + MASK);
  assert.equal(mask("here: " + block).text.includes("d".repeat(40)), false);
});

test("a credential inside a url is hidden and the url survives", () => {
  const url = "https://" + shapedKey("operator", ":", "hunter2") + "@example.invalid/path";
  assert.equal(mask(url).text, "https://" + MASK + "@example.invalid/path");
});

test("a colon after a word is not proof of a credential", () => {
  const prose = "high secret: looks like a key (a.py:4)";
  assert.deepEqual(mask(prose), { text: prose, rules: [] });
  // The same word with a value that is material is hidden.
  assert.equal(mask("secret: abc123def456").text, MASK);
  assert.equal(mask("token=9f8e7d6c1a2b").text, MASK);
});

test("ordinary text is left exactly as it was", () => {
  const ordinary = [
    "Review adapter behavior",
    "waiting 5m",
    "mid-turn",
    "the key is here",
    "login failed",
    "MID-Atlantic region",
    "org chart for the quarter",
    "the location of the file",
    "a monkey and a keyboard",
    "3 working, 1 waiting, 2 failed",
    "Which source should this adapter read?",
    "test_a_leak_is_refused",
    "task/pane-view",
    "~/skills/two/v1.2.0",
  ];
  for (const value of ordinary) {
    assert.deepEqual(mask(value), { text: value, rules: [] }, value);
  }
});

test("a hidden value is replaced, never repeated", () => {
  const secret = "org_300382";
  const masked = mask("behind " + secret);
  assert.equal(masked.text.includes(secret), false);
  assert.equal(masked.text.includes(MASK), true);
});

test("what fired is named rather than counted", () => {
  assert.deepEqual(mask("org_1 loc_2").rules, ["organization", "location"]);
  assert.deepEqual(mask("nothing to hide").rules, []);
});

test("several shapes in one line are all hidden", () => {
  const text = "Secure Transaction Key for the MID behind org_300382 / loc_173185 (login y1avJp1mg)";
  const masked = mask(text);
  assert.equal(masked.text.includes("org_300382"), false);
  assert.equal(masked.text.includes("loc_173185"), false);
  assert.equal(masked.text.includes("y1avJp1mg"), false);
  // The words around them survive, and so does the bracket that closed the value.
  assert.equal(masked.text.includes("Secure Transaction Key"), true);
  assert.equal(masked.text.endsWith(")"), true);
  // A merchant identifier with no value beside it is prose about one, not one.
  assert.deepEqual(masked.rules, ["organization", "location", "sign-in"]);
});

test("a merchant identifier with its value is hidden with it", () => {
  const masked = mask("MID behind org_300382, MID 1234567");
  assert.equal(masked.text.includes("1234567"), false);
  assert.equal(masked.rules.includes("merchant identifier"), true);
});

test("text that is not a string is nothing to mask", () => {
  for (const value of [null, undefined, 7, true, {}, []]) {
    assert.deepEqual(mask(value), { text: "", rules: [] });
  }
  assert.deepEqual(mask("org_1", 0), { text: "", rules: [] });
  assert.equal(mask("").text, "");
  assert.equal(hides(""), false);
  assert.equal(hides("org_1"), true);
});
