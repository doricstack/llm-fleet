/**
 * This session's figures from the engine, as the section's document.
 *
 * Run with: node --test components/session.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { bandSpend, headroom, sessionDocument, shareOf, totalLabel, usageCard, withSession } from "../plugins/llm-fleet/components/session.ts";
import { paneFrom } from "../plugins/llm-fleet/components/pane.ts";
import { paneOptions } from "../plugins/llm-fleet/components/options.ts";
import { renderedText, renderPane } from "../plugins/llm-fleet/components/layout.ts";
import { snapshotFrom, type ReaderDocuments } from "../plugins/llm-fleet/components/snapshot.ts";

const NOW_MS = 1_790_000_000_000;

const USAGE = {
  startedAt: NOW_MS - 3_600_000,
  context: { tokens: 50_000, window: 200_000, percent: 25 },
  rateLimits: [
    { kind: "five_hour", percentUsed: 42, resetsAt: "2026-10-12T16:00:00Z" },
    { kind: "seven_day", percentUsed: 7 },
  ],
  cost: { usd: 1.23 },
};

test("the engine's figures fill the fields the section draws", () => {
  const document = sessionDocument(USAGE, "claude-opus-5-5", { version: "2.1.296" }, "abc", NOW_MS);
  assert.ok(document);
  assert.equal(document.state, "ready");
  assert.equal(document.costUsd, 1.23);
  assert.equal(document.durationMs, 3_600_000);
  assert.equal(document.windowSize, 200_000);
  assert.equal(document.remainingPercent, 75);
  assert.equal(document.fiveHourUsedPercent, 42);
  assert.equal(document.fiveHourResetsAt, Date.parse("2026-10-12T16:00:00Z") / 1000);
  assert.equal(document.sevenDayUsedPercent, 7);
  assert.equal(document.model, "claude-opus-5-5");
  assert.equal(document.version, "2.1.296");
  assert.equal(document.sessionId, "abc");
});

test("what the engine did not report is named absent, never drawn as nought", () => {
  const document = sessionDocument({ context: { window: 200_000 }, rateLimits: [] }, null, null, "",
                                   NOW_MS);
  assert.ok(document);
  const absent = document.absent as string[];
  for (const name of ["costUsd", "durationMs", "remainingPercent", "fiveHourUsedPercent",
                      "weekResetsAt", "spendUsedPercent", "model", "version", "sessionId",
                      "linesAdded", "inputTokens"]) {
    assert.equal(absent.includes(name), true, name);
    assert.equal(name in document, false, name);
  }
  // A value of the wrong kind is absent too, not coerced.
  const odd = sessionDocument({ cost: { usd: "1" }, startedAt: NOW_MS + 5,
                                context: { percent: 140 } }, 3, "v", "", NOW_MS);
  assert.ok(odd);
  for (const name of ["costUsd", "durationMs", "remainingPercent", "model", "version"]) {
    assert.equal(name in odd, false, name);
  }
});

test("a usage that is not one leaves the reading's own document standing", () => {
  assert.equal(sessionDocument(null, "m", null, "", NOW_MS), null);
  assert.equal(sessionDocument("usage", "m", null, "", NOW_MS), null);
  const documents = { session: { state: "disabled" } };
  assert.equal(withSession(documents, null), documents);
  assert.equal(withSession(null, { state: "ready" }), null);
});

test("the active session rejects a foreign recording before engine usage arrives", () => {
  const reading = readingWith({ sessionId: "previous", costUsd: 42, cacheReadTokens: 81,
                                spendWindowUsd: 19 });
  const merged = withSession(reading, null, "active") as { session: Record<string, unknown> };
  assert.equal(merged.session.state, "unavailable");
  assert.equal(merged.session.costUsd, undefined);
  assert.equal(merged.session.cacheReadTokens, undefined);
  assert.equal(merged.session.spendWindowUsd, 19);
});

test("the account's file never overwrites a window the engine reported", () => {
  // The reader hands back a window the recording did not carry, and the file's
  // figure was spread over the engine's own: the account's weekly share drew as
  // this session's, under a source that said the host sent it.
  const reading = readingWith({
    sessionId: "abc",
    limits: { state: "ready", provider: "claude", source: "Status line limits file",
              windows: [{ name: "weekly", windowMinutes: 10080, usedPercent: 55,
                          resetsAt: 1_790_020_000 }] },
  });
  const engine = { state: "ready", sessionId: "abc", sevenDayUsedPercent: 22 };
  const merged = withSession(reading, engine) as { session: Record<string, unknown> };
  assert.equal(merged.session.sevenDayUsedPercent, 22);
  assert.equal(merged.session.weekResetsAt, undefined);
  // A window the engine did not report is still filled from the file.
  const other = withSession(reading, { state: "ready", sessionId: "abc" }) as
    { session: Record<string, unknown> };
  assert.equal(other.session.sevenDayUsedPercent, 55);
  assert.equal(other.session.weekResetsAt, 1_790_020_000);
});

test("an account window the engine reported a reset for is not drawn from the file", () => {
  // A reset is the engine's word about that window, and the account's share
  // belongs to the account's own reset: drawing it under the engine's reset
  // would pair one window's percentage with another period's end.
  const engineReset = 1_790_500_000;
  const reading = readingWith({
    sessionId: "abc",
    limits: { state: "ready", provider: "claude", source: "Status line limits file",
              windows: [{ name: "weekly", windowMinutes: 10080, usedPercent: 55,
                          resetsAt: 1_790_020_000 }] },
  });
  const merged = withSession(reading, { state: "ready", sessionId: "abc",
                                        weekResetsAt: engineReset }) as
    { session: Record<string, unknown> };
  assert.equal(merged.session.weekResetsAt, engineReset);
  assert.equal(merged.session.sevenDayUsedPercent, undefined);
  const rows = headroom(merged.session, NOW_MS / 1000);
  const weekly = rows.filter((row) => row.provider === "Claude" && row.window === "1w");
  assert.deepEqual(weekly, []);
  // The window the engine said nothing about still comes from the file.
  const other = withSession(reading, { state: "ready", sessionId: "abc" }) as
    { session: Record<string, unknown> };
  assert.deepEqual(headroom(other.session, NOW_MS / 1000)
    .filter((row) => row.window === "1w").map((row) => [row.usedPercent, row.remainingPercent]),
    [[55, 45]]);
});

test("an engine that carries its own document keeps it over the account's", () => {
  // The engine's fields stand over the reading's, and its document is one of
  // them: filtering the account's document must not put it back in its place.
  const reading = readingWith({
    sessionId: "abc",
    limits: { state: "ready", provider: "claude", source: "Status line limits file",
              windows: [{ name: "weekly", windowMinutes: 10080, usedPercent: 55,
                          resetsAt: 1_790_020_000 }] },
  });
  const engineLimits = { state: "ready", provider: "claude",
                         windows: [{ windowMinutes: 10080, usedPercent: 9 }] };
  const merged = withSession(reading, { state: "ready", sessionId: "abc",
                                        weekResetsAt: 1_790_500_000,
                                        limits: engineLimits }) as
    { session: Record<string, unknown> };
  assert.deepEqual(merged.session.limits, engineLimits);
  assert.deepEqual(headroom(merged.session, NOW_MS / 1000)
    .filter((row) => row.window === "1w").map((row) => row.usedPercent), [9]);
});

test("engine usage preserves reported payload fields and clears their absence", () => {
  const engine = sessionDocument(USAGE, "active-model", null, "abc", NOW_MS);
  assert.ok(engine);
  const payload = { cacheReadTokens: 77, cacheCreationTokens: 0, sessionName: "Current work",
                    parameters: { effort: "high" }, model: "older-model", sessionId: "abc" };
  const merged = withSession(readingWith(payload), engine) as { session: Record<string, unknown> };
  for (const field of ["cacheReadTokens", "cacheCreationTokens", "sessionName", "parameters"] as const) {
    assert.deepEqual(merged.session[field], payload[field], field);
    assert.ok(!(merged.session.absent as string[]).includes(field), field);
  }
  assert.equal(merged.session.model, "active-model");
  assert.ok((merged.session.absent as string[]).includes("inputTokens"));
});

test("live engine usage keeps the failed recording's diagnostic in Warnings", () => {
  const engine = sessionDocument(USAGE, "active-model", null, "abc", NOW_MS);
  const reason = "the payload is larger than the configured limit";
  const reading = readingWith({ state: "failed", errors: [{ source: "session", reason }] });
  const merged = withSession(reading, engine) as ReaderDocuments;
  const now = NOW_MS / 1000;
  const snapshot = snapshotFrom(merged, now);
  assert.equal(snapshot.session.costUsd, 1.23);
  assert.deepEqual(snapshot.session.errors, [{ source: "session", reason }]);
  const pane = paneFrom(snapshot, { ...paneOptions(120, now), folded: { warnings: false } });
  assert.ok(renderedText(renderPane(pane)).some((line) => line.includes(reason)));
});

test("a stale recording without engine usage is identified as stale in the pane", () => {
  const reading = readingWith({ state: "stale", cacheReadTokens: 700,
    errors: [{ source: "session", reason: "the recording is stale" }] });
  const now = NOW_MS / 1000;
  const snapshot = snapshotFrom(withSession(reading, null) as ReaderDocuments, now);
  assert.equal(snapshot.session.state, "stale");
  const pane = paneFrom(snapshot, paneOptions(120, now, null));
  const section = pane.groups.find((group) => group.title === "This session");
  assert.equal(section?.state, "stale");
  assert.ok(renderedText(renderPane(pane)).some((line) => /recording is stale/i.test(line)));
  // The figures are kept rather than blanked, so the line dates them: a stale
  // figure with no age reads as today's.
  const lines = renderedText(renderPane(pane));
  assert.ok(lines.some((line) => /recording is stale; these figures are from/i.test(line)));
  // And the rows the recording still holds are drawn, not dropped with the
  // state: the cache figure is what the person keeps the pane open to read.
  assert.ok(lines.some((line) => line.includes("Through the cache")), lines.join("\n"));
  assert.ok(lines.some((line) => line.includes("stale recording")), lines.join("\n"));
});

test("a routed session's priced spend stands over the host's table", () => {
  // The engine's cost is an Anthropic-table figure. On a session routed to
  // another provider it is not that provider's money, so the figure the status
  // line priced from the transcript is the one drawn.
  const reading = { session: { state: "ready", providerCostUsd: 0.0647,
                               costSource: "provider", errors: [] } };
  const engine = sessionDocument(USAGE, "deepseek-flash[1m]", null, "abc", NOW_MS);
  assert.ok(engine);
  const merged = withSession(reading, engine) as { session: Record<string, unknown> };
  assert.equal(merged.session.costUsd, 0.0647);
  assert.equal(merged.session.providerCostUsd, 0.0647);
  assert.equal(merged.session.costSource, "provider");
  // Every other engine figure still stands over the reading.
  assert.equal(merged.session.remainingPercent, engine.remainingPercent);
  // A reading carrying no priced figure leaves the engine's own cost alone.
  const plain = withSession({ session: { state: "ready", errors: [] } }, engine) as
    { session: Record<string, unknown> };
  assert.equal(plain.session.costUsd, 1.23);
});

test("a routed session's Cost card draws the reader's figure over the host's table", () => {
  // The document the pane draws can carry both figures: the host's, priced from
  // the Anthropic table, and the reader's, priced from the session's own
  // transcript. The provider's is the money this session spends, so it is the
  // one the Cost card and the section's heading state.
  const documents = readingWith({ costUsd: 149.52, providerCostUsd: 0.9659,
                                  costSource: "provider" });
  const lines = linesOf(documents);
  assert.equal(lines.includes("$149.52"), false, lines.join("\n"));
  const at = lines.indexOf("Cost (API)");
  assert.notEqual(at, -1);
  assert.equal(lines[at + 1], "$0.97");
  // The heading states the same figure, and the row says which pricing it is.
  assert.equal(lines.filter((line) => line === "$0.97").length >= 2, true, lines.join("\n"));
  assert.equal(lines.some((line) => line.includes("priced from the transcript")), true,
               lines.join("\n"));
});

test("a routed session priced before the engine answers draws what the reader priced", () => {
  // The reader can price a session before the engine has reported anything.
  // The Cost card then has no engine figure to fall back on and must not draw
  // the price it does hold as missing.
  const documents = withSession(readingWith({ providerCostUsd: 0.9659,
                                              costSource: "provider" }), null) as ReaderDocuments;
  const lines = linesOf(documents);
  const at = lines.indexOf("Cost (API)");
  assert.notEqual(at, -1);
  assert.equal(lines[at + 1], "$0.97");
});

test("the engine's table stands where the reader priced nothing", () => {
  // A hosted session is priced by the engine's table and the reader carries no
  // figure of its own, so the engine's is the one drawn.
  const documents = readingWith({ costUsd: 149.52, costSource: "host" });
  const lines = linesOf(documents);
  const at = lines.indexOf("Cost (API)");
  assert.notEqual(at, -1);
  assert.equal(lines[at + 1], "$149.52");
});

/** The reading the pane needs beside the engine's document, with this session's own spent. */
function readingWith(session: Record<string, unknown>): ReaderDocuments {
  return {
    roster: { state: "ready", providers: {}, jobs: [], sources: { jobs: "ready", interactive: "empty" },
              interactive: {} },
    trials: { state: "empty" }, progress: { state: "empty" }, prs: { state: "empty", prs: [], errors: [] },
    skills: { state: "empty" }, worktrees: { state: "empty" },
    session: { state: "ready", errors: [], ...session },
  } as ReaderDocuments;
}

function linesOf(documents: ReaderDocuments): string[] {
  const now = NOW_MS / 1000;
  const pane = paneFrom(snapshotFrom(documents, now), paneOptions(120, now, null));
  return renderedText(renderPane(pane, 120));
}

test("the machine's 24-hour spend is a card beside this session's cost", () => {
  const engine = sessionDocument(USAGE, "deepseek-flash[1m]", null, "abc", NOW_MS);
  assert.ok(engine);
  const merged = withSession(readingWith({ spendWindowUsd: 3.04, spendWindowFiles: 4,
                                           spendWindowSkipped: 1 }), engine) as ReaderDocuments;
  // The reader's window figure survives the engine's document replacing the payload's.
  assert.equal((merged.session as Record<string, unknown>).spendWindowUsd, 3.04);
  const lines = linesOf(merged);
  const at = lines.indexOf("24h routed");
  assert.notEqual(at, -1);
  assert.equal(lines[at + 1], "$3.04");
  assert.equal(lines.includes("$0.00"), false);
});

test("a machine spend nobody could price says so, never $0.00", () => {
  const engine = sessionDocument(USAGE, "deepseek-flash[1m]", null, "abc", NOW_MS);
  assert.ok(engine);
  const lines = linesOf(withSession(readingWith({}), engine) as ReaderDocuments);
  const at = lines.indexOf("24h routed");
  assert.notEqual(at, -1);
  assert.equal(lines[at + 1], "not reported");
  assert.equal(lines.includes("$0.00"), false);
});

test("the section draws the engine's figures where it drew nothing before", () => {
  const reading = {
    roster: { state: "ready", providers: {}, jobs: [], sources: { jobs: "ready", interactive: "empty" },
              interactive: {} },
    trials: { state: "empty" }, progress: { state: "empty" }, prs: { state: "empty", prs: [], errors: [] },
    skills: { state: "empty" }, worktrees: { state: "empty" },
    session: { state: "disabled", errors: [] },
  };
  const engine = sessionDocument(USAGE, "claude-opus-5-5", { version: "2.1.296" }, "abc", NOW_MS);
  const merged = withSession(reading, engine) as ReaderDocuments;
  const now = NOW_MS / 1000;
  const pane = paneFrom(snapshotFrom(merged, now), paneOptions(120, now, null));
  const text = renderedText(renderPane(pane, 120)).join("\n");
  assert.equal(text.includes("$1.23"), true);
  // The model is said the way a person says it, once.
  assert.equal(text.includes("opus 5.5"), true);
  assert.equal(text.includes("claude-opus-5-5"), false);
});

const CODEX_LIMITS = {
  state: "ready",
  provider: "codex",
  windows: [
    { name: "primary", usedPercent: 100, windowMinutes: 300, resetsAt: 1_792_270_988 },
    { name: "secondary", usedPercent: 47, windowMinutes: 10080, resetsAt: 1_792_821_767 },
  ],
  credits: 60_924.34,
};

function codexReading(limits: unknown): ReaderDocuments {
  return {
    roster: { state: "ready", providers: {}, jobs: [],
              sources: { jobs: "ready", interactive: "empty" }, interactive: {} },
    trials: { state: "empty" }, progress: { state: "empty" },
    prs: { state: "empty", prs: [], errors: [] },
    skills: { state: "empty" }, worktrees: { state: "empty" },
    session: { state: "ready", errors: [], limits },
  } as ReaderDocuments;
}

test("a codex session's own windows fill the subscription rows the pane draws", () => {
  // The engine reports no rate limits on a Codex session. The reader's rollout
  // windows are what a person is metered by, so they fill the same rows and
  // tiles the Claude subscription session uses.
  const engine = sessionDocument({ cost: { usd: 0 } }, "gpt-5-codex", null, "abc", NOW_MS);
  const merged = withSession(codexReading(CODEX_LIMITS), engine) as
    { session: Record<string, unknown> };
  assert.equal(merged.session.fiveHourUsedPercent, 100);
  assert.equal(merged.session.fiveHourResetsAt, 1_792_270_988);
  assert.equal(merged.session.sevenDayUsedPercent, 47);
  assert.equal(merged.session.weekResetsAt, 1_792_821_767);
  const now = NOW_MS / 1000;
  const text = renderedText(renderPane(
    paneFrom(snapshotFrom(merged as ReaderDocuments, now), paneOptions(120, now, null)), 120))
    .join("\n");
  assert.equal(text.includes("Five-hour window"), true);
  assert.equal(text.includes("100% used"), true);
  assert.equal(text.includes("Weekly window"), true);
  assert.equal(text.includes("47% used"), true);
  // The reset travels with each window.
  assert.equal(text.includes("resets in"), true);
});

const CLAUDE_LIMITS = {
  state: "ready",
  provider: "claude",
  windows: [
    { name: "five_hour", usedPercent: 20, windowMinutes: 300, resetsAt: 1_792_281_600 },
    { name: "weekly", usedPercent: 95, windowMinutes: 10080, resetsAt: 1_792_393_200 },
  ],
};

test("a claude session with no windows in its payload takes the account's own", () => {
  // The engine reports no rate limits on a routed Claude session, and the
  // reader fills them from the file the status line writes for the account.
  const engine = sessionDocument({ cost: { usd: 0 } }, "claude-opus-5-5", null, "abc", NOW_MS);
  const merged = withSession(codexReading(CLAUDE_LIMITS), engine) as
    { session: Record<string, unknown> };
  assert.equal(merged.session.fiveHourUsedPercent, 20);
  assert.equal(merged.session.fiveHourResetsAt, 1_792_281_600);
  assert.equal(merged.session.sevenDayUsedPercent, 95);
  assert.equal(merged.session.weekResetsAt, 1_792_393_200);
});

test("a session without codex limits draws no window rows", () => {
  // A DeepSeek or Claude session never shows Codex's windows, and an
  // unavailable rollout reading is not a set of noughts to draw.
  for (const limits of [null, { state: "unavailable", errors: [] },
                        { state: "ready", provider: "deepseek",
                          windows: [{ usedPercent: 47, windowMinutes: 10080 }] }]) {
    const engine = sessionDocument({ cost: { usd: 1.23 } }, "deepseek-flash[1m]", null, "", NOW_MS);
    const merged = withSession(codexReading(limits), engine) as
      { session: Record<string, unknown> };
    for (const name of ["fiveHourUsedPercent", "fiveHourResetsAt", "sevenDayUsedPercent",
                        "weekResetsAt"]) {
      assert.equal(name in merged.session, false, name);
    }
    const now = NOW_MS / 1000;
    const text = renderedText(renderPane(
      paneFrom(snapshotFrom(merged as ReaderDocuments, now), paneOptions(120, now, null)), 120))
      .join("\n");
    assert.equal(text.includes("Five-hour window"), false);
    assert.equal(text.includes("Weekly window"), false);
  }
});

test("a window of another length is left out rather than mislabeled", () => {
  const engine = sessionDocument({ cost: { usd: 0 } }, "gpt-5-codex", null, "", NOW_MS);
  const merged = withSession(codexReading({
    state: "ready", provider: "codex",
    windows: [{ name: "primary", usedPercent: 42, windowMinutes: 1440, resetsAt: 5 }],
  }), engine) as { session: Record<string, unknown> };
  assert.equal("fiveHourUsedPercent" in merged.session, false);
  assert.equal("sevenDayUsedPercent" in merged.session, false);
});

test("a DeepSeek session only shows a provider-priced cost", () => {
  const engine = sessionDocument({ cost: { usd: 2.61 } }, "deepseek-flash", null, "abc", NOW_MS);
  const unpriced = linesOf(withSession(readingWith({}), engine) as ReaderDocuments);
  assert.equal(unpriced[unpriced.indexOf("Cost (API)") + 1], "not reported");
  assert.ok(!unpriced.includes("$2.61"));
  const priced = linesOf(withSession(readingWith({ providerCostUsd: 0.30 }), engine) as ReaderDocuments);
  assert.equal(priced[priced.indexOf("Cost (API)") + 1], "$0.30");
});

/** One provider document as the reader emits it, with the fields each test varies. */
function providerDocument(providers: Record<string, unknown>[], overrides = {}) {
  return { state: "ready", sessionId: "abc", providers, incomplete: [], ...overrides };
}

function runOf(model: string | null, role: string | null, costs: (number | null)[],
               extra: Record<string, unknown> = {}) {
  return {
    runId: model + "/" + (role ?? ""),
    model, role,
    calls: costs.length,
    perRequest: true,
    requests: costs.map((cost) => ({
      newInput: 1000, cacheRead: 0, cacheWrite: 0, output: 100, reasoning: 0,
      ...(cost === null ? {} : { costUsd: cost }),
    })),
    ...extra,
  };
}

test("a model in two roles is two rows, and one role across two agents is one row saying x2", () => {
  const card = usageCard(providerDocument([{
    provider: "claude", state: "ready", incomplete: [],
    runs: [runOf("sonnet-5-5", "main", [1.0]),
           runOf("sonnet-5-5", "web fetch", [0.5]),
           runOf("sonnet-5-5", "web fetch", [0.25], { runId: "second-agent" })],
  }]));
  assert.ok(card);
  const rows = card.blocks[0].rows;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.model), ["sonnet-5-5", "sonnet-5-5"]);
  assert.deepEqual(rows.map((row) => row.role), ["main", "web fetch"]);
  assert.equal(rows[1].agents, 2);
  assert.equal(rows[1].costUsd, 0.75);
  assert.equal(card.blocks[0].subtotalUsd, 1.75);
});

test("a share is the unrounded cost over the complete total, and <1% below one percent", () => {
  const card = usageCard(providerDocument([{
    provider: "claude", state: "ready", incomplete: [],
    runs: [runOf("sonnet-5-5", "main", [5.14]), runOf("haiku-5-5", "web fetch", [0.01]),
           runOf("haiku-5-5", "fetch", [0.04], { runId: "b" })],
  }]));
  assert.ok(card);
  assert.equal(card.totalUsd?.toFixed(2), "5.19");
  const rows = card.blocks[0].rows;
  assert.equal(shareOf(rows[0].costUsd, card)?.label, "99%");
  assert.equal(shareOf(rows[1].costUsd, card)?.label, "<1%");
  // A zero total has no share to draw, rather than a division drawn as 0%.
  const zero = usageCard(providerDocument([{
    provider: "claude", state: "ready", incomplete: [],
    runs: [runOf("sonnet-5-5", "main", [0])],
  }]));
  assert.ok(zero);
  assert.equal(shareOf(zero.blocks[0].rows[0].costUsd, zero), null);
});

test("an incomplete reading totals at least the priced spend and draws no shares", () => {
  const card = usageCard(providerDocument([{
    provider: "codex", state: "ready", incomplete: ["usage not recorded for this session"],
    runs: [runOf("gpt-5-codex", null, [0.2], { runId: "priced" }),
           runOf("gpt-5-codex", null, [null], { runId: "unpriced" })],
  }]));
  assert.ok(card);
  assert.equal(card.complete, false);
  assert.equal(card.totalUsd, 0.2);
  assert.equal(totalLabel(card), "at least $0.20");
  assert.equal(shareOf(0.2, card), null);
});

test("only unpriced calls make the total unavailable rather than nought", () => {
  const card = usageCard(providerDocument([{
    provider: "gemini", state: "ready", incomplete: [],
    runs: [runOf("gemini-3-pro", null, [null])],
  }]));
  assert.ok(card);
  assert.equal(card.totalUsd, null);
  assert.equal(totalLabel(card), null);
  assert.equal(card.blocks[0].rows[0].costUsd, null);
});

test("the section draws the mockup: heading, provider subtotals, a share and the counts", () => {
  const usage = providerDocument([
    { provider: "claude", state: "ready", incomplete: [], runs: [
      runOf("claude-sonnet-5-5", "main", [5.14]), runOf("claude-haiku-5-5", "web fetch", [0.01], { runId: "h" })] },
    { provider: "deepseek", state: "ready", incomplete: [], runs: [
      runOf("deepseek-flash", "research", [0.04], { runId: "d" })] },
    { provider: "codex", state: "empty", incomplete: [], runs: [] },
  ]);
  const lines = linesOf(readingWith({ sessionUsage: usage }));
  const text = lines.join("\n");
  assert.ok(text.includes("$5.19"), text);
  assert.ok(text.includes("API list price"), text);
  assert.ok(text.includes("$5.15"), text);
  assert.ok(text.includes("$0.04"), text);
  assert.ok(text.includes("99%"), text);
  assert.ok(text.includes("<1%"), text);
  assert.ok(text.includes("1 call"), text);
  // The headroom table names providers too, so the card's row is the one with
  // the provider's reading under it, not the first line that spells the name.
  const codex = lines.findIndex((line, index) => line.trim() === "Codex"
    && lines.slice(index, index + 4).some((near) => near.includes("no runs")));
  assert.ok(codex >= 0, text);
  // The counts line sits under the model row, not on the heading.
  assert.ok(text.includes("1k new"), text);
  assert.ok(text.includes("100 out"), text);
});

test("a disabled usage reading says so and draws no provider rows", () => {
  const lines = linesOf(readingWith({ sessionUsage: { state: "disabled", sessionId: "abc" } }));
  const text = lines.join("\n");
  assert.ok(text.includes("usage reading switched off"), text);
  assert.ok(!text.includes("API list price"), text);
});

test("the band chip names the model that spent most and says the figure is a floor", () => {
  const card = usageCard(providerDocument([{
    provider: "deepseek", state: "ready", incomplete: [], runs: [
      runOf("deepseek-flash", "research", [0.04], { runId: "d" }),
      runOf("claude-sonnet-5-5", "main", [1.2], { runId: "m" })],
  }, {
    provider: "codex", state: "ready", incomplete: ["usage not recorded for this session"],
    runs: [runOf("gpt-5-codex", null, [0.3], { runId: "c" })],
  }]));
  assert.ok(card);
  // Two models are two generations named by the larger one, and the unrecorded
  // call makes the whole chip a floor.
  assert.equal(bandSpend(card), "at least Sonnet-5-5 $1.54 +2 models API list price");
  // Nothing priced, and a total of nothing, are both no chip at all.
  assert.equal(bandSpend(null), null);
  const free = usageCard(providerDocument([{
    provider: "claude", state: "ready", incomplete: [],
    runs: [runOf("claude-sonnet-5-5", "main", [0])],
  }]));
  assert.equal(bandSpend(free), null);
});

test("headroom states a remaining share only from a used share it was given", () => {
  const now = 1_790_000_000;
  const rows = headroom({
    fiveHourUsedPercent: 72,
    fiveHourResetsAt: now + 3_600,
    sevenDayUsedPercent: 100,
    limits: { state: "ready", provider: "claude", source: "Host session usage", windows: [] },
  }, now);
  const five = rows.find((row) => row.provider === "Claude" && row.window === "5h");
  const week = rows.find((row) => row.provider === "Claude" && row.window === "1w");
  assert.equal(five?.remainingPercent, 28);
  assert.equal(five?.source, "Host session usage");
  assert.equal(five?.reset, false);
  // A hundred percent used is nought left, not a missing figure.
  assert.equal(week?.remainingPercent, 0);
});

test("a used share outside the scale is no share at all", () => {
  const now = 1_790_000_000;
  const above = headroom({ fiveHourUsedPercent: 101 }, now);
  const row = above.find((entry) => entry.provider === "Claude" && entry.window === "5h");
  assert.equal(row?.usedPercent, null);
  assert.equal(row?.remainingPercent, null);
  const zero = headroom({ fiveHourUsedPercent: 0 }, now)
    .find((entry) => entry.provider === "Claude" && entry.window === "5h");
  assert.equal(zero?.remainingPercent, 100);
});

test("a window whose reset has passed does not imply a fresh share", () => {
  const now = 1_790_000_000;
  const row = headroom({ fiveHourUsedPercent: 90, fiveHourResetsAt: now - 60 }, now)
    .find((entry) => entry.provider === "Claude" && entry.window === "5h");
  assert.equal(row?.reset, true);
  assert.equal(row?.remainingPercent, null);
  assert.equal(row?.usedPercent, 90);
});

test("the account's own file fills a window the host did not report", () => {
  const now = 1_790_000_000;
  const rows = headroom({
    fiveHourUsedPercent: 12,
    limits: { state: "ready", provider: "claude", source: "Status line limits file",
              windows: [{ name: "weekly", windowMinutes: 10080, usedPercent: 44 }] },
  }, now);
  const week = rows.find((entry) => entry.provider === "Claude" && entry.window === "1w");
  assert.equal(week?.remainingPercent, 56);
  assert.equal(week?.source, "Status line limits file");
});

test("Codex windows come from its rollout, and a credit balance stands in for one", () => {
  const now = 1_790_000_000;
  const rows = headroom({ limits: {
    state: "ready", provider: "codex", source: "Codex rollout",
    windows: [{ name: "primary", windowMinutes: 300, usedPercent: 64,
                resetsAt: now + 1_800 }],
  } }, now);
  const codex = rows.filter((entry) => entry.provider === "Codex");
  assert.equal(codex.length, 1);
  assert.equal(codex[0]?.remainingPercent, 36);
  assert.equal(codex[0]?.source, "Codex rollout");
  // Only a balance: the row states it, and states no share.
  const credit = headroom({ limits: { state: "ready", provider: "codex", credits: 12.5 } }, now)
    .find((entry) => entry.provider === "Codex");
  assert.equal(credit?.credits, 12.5);
  assert.equal(credit?.remainingPercent, null);
});

test("a provider that records no limit says unavailable rather than nought left", () => {
  const rows = headroom({}, 1_790_000_000);
  const deepseek = rows.find((entry) => entry.provider === "DeepSeek");
  const gemini = rows.find((entry) => entry.provider === "Gemini (agy)");
  assert.equal(deepseek?.remainingPercent, null);
  assert.equal(deepseek?.source, "No limit source");
  assert.equal(gemini?.remainingPercent, null);
  // The provider this session is metered by is named in the other rows' reasons.
  const codex = rows.find((entry) => entry.provider === "Codex");
  assert.equal(codex?.remainingPercent, null);
});

test("the pane draws the headroom table with its remaining share and source", () => {
  const snapshot = snapshotFrom({
    session: {
      state: "ready", absent: [], fiveHourUsedPercent: 72, fiveHourResetsAt: 1_790_003_600,
      parameters: {}, errors: [],
    },
  } as ReaderDocuments, 1_790_000_000);
  const pane = paneFrom(snapshot, paneOptions(100, 1_790_000_000));
  assert.ok(pane.headroom);
  const text = renderedText(renderPane(pane)).join("\n");
  assert.ok(text.includes("Rate-limit headroom"), text);
  assert.ok(text.includes("28%"), text);
  assert.ok(text.includes("Host session usage"), text);
  assert.ok(text.includes("DeepSeek"), text);
  assert.ok(text.includes("No limit source"), text);
});

test("a provider this session never used adds no gap to the usage total", () => {
  // A stock install configures no Codex sessions folder, and the Codex reader
  // says unconfigured. A provider this machine never measured is not a gap: it
  // spent nothing here, so the total is the figure and the rows keep their share.
  const claude = { provider: "claude", state: "ready", incomplete: [],
                   runs: [runOf("claude-sonnet-5-5", "main", [5])] };
  const card = usageCard(providerDocument([claude, {
    provider: "codex", state: "unconfigured", reason: "Codex sessions directory unconfigured",
    incomplete: ["Codex sessions directory unconfigured"], runs: [] }]));
  assert.ok(card);
  assert.equal(card.complete, true);
  assert.equal(totalLabel(card), "$5.00");
  assert.equal(shareOf(card.blocks[0]?.rows[0]?.costUsd ?? null, card)?.label, "100%");
  // The reader's reason being absent changes nothing about the provider.
  const quiet = usageCard(providerDocument([claude, {
    provider: "codex", state: "unconfigured", reason: "Codex sessions directory unconfigured",
    incomplete: [], runs: [] }]));
  assert.ok(quiet);
  assert.equal(quiet.complete, true);
});

test("an unconfigured provider that was invoked makes the total a floor", () => {
  // An observed Codex thread with no directory to read it from cannot be priced.
  // The provider was used, so the total is at least the spend that could be read.
  const card = usageCard(providerDocument([
    { provider: "claude", state: "ready", incomplete: [],
      runs: [runOf("claude-sonnet-5-5", "main", [5])] },
    { provider: "codex", state: "unconfigured", reason: "Codex sessions directory unconfigured",
      incomplete: ["Codex sessions directory unconfigured"],
      runs: [{ runId: "thread", model: "gpt-5-codex", role: null, calls: null, requests: [] }] },
  ]));
  assert.ok(card);
  assert.equal(card.complete, false);
  assert.equal(totalLabel(card), "at least $5.00");
  assert.equal(shareOf(card.blocks[0]?.rows[0]?.costUsd ?? null, card), null);
});

test("a bucket the reader treats as optional does not make the counts a floor", () => {
  // A non-reasoning Codex or DeepSeek turn records no reasoning, and the agy
  // reader records no cache write at all. Both are optional detail beside the
  // billable buckets, so their absence is not a gap in what the row measured.
  const usage = providerDocument([
    { provider: "codex", state: "ready", incomplete: [], runs: [
      { runId: "codex", model: "gpt-5-codex", role: null, calls: 1,
        requests: [{ newInput: 1000, cacheRead: 0, output: 100, costUsd: 0.2 }] }] },
    { provider: "gemini", state: "ready", incomplete: [], runs: [
      { runId: "agy", model: "gemini-3-pro", role: null, calls: 1,
        requests: [{ newInput: 1000, cacheRead: 0, output: 100, cacheWrite: null,
                     reasoning: null, costUsd: 0.3 }] }] },
  ]);
  const card = usageCard(usage);
  assert.ok(card);
  assert.deepEqual(card.blocks.flatMap((block) => block.rows).map((row) => row.measured),
                   [true, true]);
  const text = linesOf(readingWith({ sessionUsage: usage })).join("\n");
  assert.ok(text.includes("1k new"), text);
  assert.equal(text.includes("at least 1k new"), false, text);
  // A billable bucket nobody recorded is still a floor.
  const gap = usageCard(providerDocument([{
    provider: "codex", state: "ready", incomplete: [],
    runs: [{ runId: "codex", model: "gpt-5-codex", role: null, calls: 1,
             requests: [{ newInput: 1000, output: 100, costUsd: 0.2 }] }],
  }]));
  assert.ok(gap);
  assert.equal(gap.blocks[0]?.rows[0]?.measured, false);
});

test("merging two runs of one model keeps the row a floor when either was unmeasured", () => {
  // The second run recorded every bucket at least once, so merging by bucket
  // alone would keep the first run's whole count. One request in it never
  // stated its input, and that makes the merged count a floor too.
  const card = usageCard(providerDocument([{
    provider: "claude", state: "ready", incomplete: [],
    runs: [
      { runId: "first", model: "claude-sonnet-5-5", role: "main", calls: 1,
        requests: [{ newInput: 10, cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0,
                     costUsd: 1 }] },
      { runId: "second", model: "claude-sonnet-5-5", role: "main", calls: 2,
        requests: [{ newInput: 10, cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0,
                     costUsd: 1 },
                   { cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0, costUsd: 1 }] },
    ],
  }]));
  assert.ok(card);
  const rows = card.blocks[0]?.rows ?? [];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.agents, 2);
  assert.equal(rows[0]?.measured, false);
});

test("a session's own usage survives a fleet reading another session recorded", () => {
  // Session B adopts the reading session A recorded, and B's own usage is
  // attached to that reading by identifier. The reading's other figures are A's
  // and are dropped, but B's card is what the pane and the band draw.
  const own = providerDocument([{ provider: "claude", state: "ready", incomplete: [],
    runs: [runOf("claude-sonnet-5-5", "main", [1.5])] }], { sessionId: "beta" });
  const shared = readingWith({ sessionId: "alpha", costUsd: 42, sessionUsage: own });
  const engine = { state: "ready", sessionId: "beta", costUsd: 0.4 };
  const merged = withSession(shared, engine, "beta") as ReaderDocuments;
  const session = snapshotFrom(merged, NOW_MS / 1000).session;
  assert.equal(session.usageCard?.totalUsd, 1.5);
  assert.equal(session.costUsd, 0.4);
  const text = linesOf(merged).join("\n");
  assert.ok(text.includes("sonnet-5-5"), text);
  // A's usage, keyed to the other session, never rides along.
  const foreign = readingWith({ sessionId: "alpha", sessionUsage: { ...own, sessionId: "alpha" } });
  const other = withSession(foreign, engine, "beta") as ReaderDocuments;
  assert.equal(snapshotFrom(other, NOW_MS / 1000).session.usageCard, undefined);
});

test("a codex session without a payload keeps its rollout through the engine merge", () => {
  // A Codex session writes no statusline payload, so the reading says
  // unavailable while its rollout reading is ready. The card's figures and its
  // limits document both have to survive the engine's merge.
  const engine = sessionDocument({ cost: { usd: 0 } }, "gpt-5-codex", null, "abc", NOW_MS);
  assert.ok(engine);
  const reading = codexReading(CODEX_LIMITS);
  (reading.session as Record<string, unknown>).state = "unavailable";
  const merged = withSession(reading, engine) as { session: Record<string, unknown> };
  assert.deepEqual(merged.session.limits, CODEX_LIMITS);
  const rows = headroom(merged.session, NOW_MS / 1000);
  const codex = rows.find((row) => row.provider === "Codex");
  assert.equal(codex?.source, "Codex rollout");
  assert.equal(codex?.remainingPercent, 0);
  // The Claude row does not borrow the rollout's quota.
  const claude = rows.find((row) => row.provider === "Claude");
  assert.equal(claude?.remainingPercent, null);
  assert.equal(claude?.source, "This session is metered by codex, not claude");
});

test("a limits-file window says which file it came from, not the host", () => {
  const now = 1_790_000_000;
  const rows = headroom({
    fiveHourUsedPercent: 20, fiveHourResetsAt: 1_792_281_600,
    limits: { state: "ready", provider: "claude", source: "Status line limits file",
              windows: [{ name: "five_hour", windowMinutes: 300, usedPercent: 20,
                          resetsAt: 1_792_281_600 }] },
  }, now);
  const five = rows.find((row) => row.provider === "Claude" && row.window === "5h");
  assert.equal(five?.remainingPercent, 80);
  assert.equal(five?.source, "Status line limits file");
});
