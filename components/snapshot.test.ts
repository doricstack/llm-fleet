/**
 * Snapshot assembly behavior.
 *
 * What arrives from the readers is parsed JSON from another process, so the cases
 * here are about untrusted shapes: a document that is absent, of the wrong type,
 * or naming a state this layer does not know must become a source that failed.
 * A silently empty group would read as nothing running.
 *
 * Run with: node --test plugins/llm-fleet/components/snapshot.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { snapshotFrom } from "../plugins/llm-fleet/components/snapshot.ts";
import { DEFAULT_KEYS, paneFrom, type PaneOptions } from "../plugins/llm-fleet/components/pane.ts";
import { GEOMETRY } from "../plugins/llm-fleet/components/options.ts";
import { renderedText, renderPane } from "../plugins/llm-fleet/components/layout.ts";

const NOW = 1_700_000_000;

const SECTIONS = ["sessions", "session", "trials", "prs", "warnings", "worktrees", "skills",
                  "running", "keys"];

const OPTIONS: PaneOptions = {
  width: 120,
  narrowAt: 60,
  now: NOW,
  sectionOrder: SECTIONS,
  sections: Object.fromEntries(SECTIONS.map((name) =>
    [name, { visible: true, collapsed: false }])),
  keys: DEFAULT_KEYS,
  geometry: GEOMETRY,
};

function rendered(documents: Parameters<typeof snapshotFrom>[0]): string[] {
  return renderedText(renderPane(paneFrom(snapshotFrom(documents, NOW - 4), OPTIONS)));
}

test("the watchdog's reading is kept when it is one, and dropped when it is not", () => {
  const read = snapshotFrom({ pacer: {
    state: "ready", enabled: true, slotCount: 4,
    slots: [{ slot: 0, busy: true, repo: "r", startedAt: NOW - 5,
              liveness: { state: "wedge", reason: "gone", ageSeconds: 5.5,
                          unchangedSeconds: 60 } },
            // A state the watchdog does not classify is not grounded on.
            { slot: 1, busy: true, liveness: { state: "zombie", reason: "x" } },
            // A figure that is not one, and a word that is not text, are absent.
            { slot: 2, busy: true, liveness: { state: "suspect", reason: 7,
                                              ageSeconds: -1, unchangedSeconds: "long" } },
            { slot: 3, busy: false, liveness: "gone" }],
    errors: [] } }, NOW);
  assert.deepEqual(read.pacer?.slots[0]?.liveness,
                   { state: "wedge", reason: "gone", ageSeconds: 5.5, unchangedSeconds: 60 });
  assert.equal(read.pacer?.slots[1]?.liveness, undefined);
  assert.deepEqual(read.pacer?.slots[2]?.liveness,
                   { state: "suspect", reason: null, ageSeconds: null,
                     unchangedSeconds: null });
  assert.equal(read.pacer?.slots[3]?.liveness, undefined);
  // A reading from a status alone carries no liveness at all, not a nought.
  const older = snapshotFrom({ pacer: { state: "ready", enabled: true, slotCount: 1,
                                        slots: [{ slot: 0, busy: true }], errors: [] } }, NOW);
  assert.equal(older.pacer?.slots[0]?.liveness, undefined);
});

test("this session's figures reach the pane from the document that carried them", () => {
  // Read off the reader's own document as it prints it, rather than off a
  // snapshot a test built: the mapping between the two is where a field the
  // reader renamed would go missing in silence.
  const values = rendered({
    session: { state: "ready", absent: ["spendUsedPercent"],
               parameters: { effort: "high" },
               costUsd: 12.5, durationMs: 900_000, modelName: "Opus 5.5",
               remainingPercent: 42.5, windowSize: 200_000 },
  });
  for (const figure of ["$12.50", "42.5% left", "effort high"]) {
    assert.equal(values.includes(figure), true, figure);
  }
  // A figure the payload did not carry is named rather than drawn as a nought.
  const bare = rendered({ session: { state: "ready", absent: ["costUsd"], parameters: {},
                                     modelName: "Opus 5.5", remainingPercent: 42.5,
                                     windowSize: 200_000 } });
  assert.equal(bare.includes("not reported"), true);
  assert.equal(bare.some((value) => value.includes("$")), false);
});

test("an absent document reads as unavailable, never as an answered empty", () => {
  // A reading that never named a source is not evidence the source was empty:
  // shown as empty, the pane drew "0 open" and "none" over a question nothing
  // asked. Found by review, 2026-11-23.
  const snapshot = snapshotFrom({}, NOW);
  assert.equal(snapshot.roster.state, "unavailable");
  assert.equal(snapshot.pacer?.state, "disabled");
  assert.equal(snapshot.prs.state, "unavailable");
  assert.equal(snapshot.skills.state, "unavailable");
  assert.equal(snapshot.worktrees.state, "unavailable");
  assert.deepEqual(snapshot.roster.jobs, []);
});

test("a document that is not an object reads as failed", () => {
  const snapshot = snapshotFrom({ roster: "not a document", prs: [1, 2, 3] }, NOW);
  assert.equal(snapshot.roster.state, "failed");
  assert.equal(snapshot.prs.state, "failed");
});

test("a document naming a state this layer does not know reads as failed", () => {
  const snapshot = snapshotFrom({ roster: { state: "flourishing" } }, NOW);
  assert.equal(snapshot.roster.state, "failed");
});

test("a failed document renders as a failed group, not an empty one", () => {
  const values = rendered({ roster: { state: "failed", errors: [{ source: "jobs:x", reason: "exit 3" }] } });
  assert.equal(values.includes("unknown"), true);
  assert.equal(values.some((value) => value.includes("Could not read Background sessions")), true);
  assert.equal(values.some((value) => value.includes("No background jobs")), false);
});

test("a roster row is read with its identifiers and nothing invented", () => {
  const snapshot = snapshotFrom({ roster: { state: "ready", jobs: [
    { id: "a", name: "Review", state: "blocked", label: "Provider A", since: NOW - 120,
      needs: "Which source?", session_id: "1234abcd-ffff", started_at: NOW - 600 },
    { id: "b" },
  ], interactive: { primary: 2 }, sources: { jobs: "ready", interactive: "ready" } } }, NOW);
  assert.equal(snapshot.roster.jobs.length, 2);
  assert.equal(snapshot.roster.jobs[0]?.label, "Provider A");
  assert.equal(snapshot.roster.jobs[0]?.needs, "Which source?");
  assert.equal(snapshot.roster.jobs[1]?.name, "unnamed");
  assert.equal(snapshot.roster.jobs[1]?.state, "unknown");
  assert.equal(snapshot.roster.jobs[1]?.since, null);
  assert.deepEqual(snapshot.roster.interactive, { primary: 2 });
});

test("a job with no count is not given one", () => {
  const snapshot = snapshotFrom({ roster: { state: "ready", jobs: [
    { id: "a", name: "x", state: "working", started_at: "soon" },
  ] } }, NOW);
  assert.equal(snapshot.roster.jobs[0]?.started_at, null);
});

test("a provider map keeps the states it was given and refuses the rest", () => {
  const snapshot = snapshotFrom({ roster: { state: "ready", providers: {
    primary: { state: "ready", reason: null },
    off: { state: "disabled" },
    odd: { state: "sleepy" },
    shapeless: 7,
  } } }, NOW);
  assert.equal(snapshot.roster.providers.primary?.state, "ready");
  assert.equal(snapshot.roster.providers.off?.state, "disabled");
  assert.equal(snapshot.roster.providers.odd?.state, "unavailable");
  assert.equal(snapshot.roster.providers.shapeless?.state, "unavailable");
});

test("each roster source is read from its own state, not from the map that holds them", () => {
  // `sources` is a map of source name to state word. Asking the map for a state
  // of its own found none and marked both sources failed, so a ready jobs read
  // and a switched-off interactive read reached the pane as two failures.
  const named = snapshotFrom({ roster: { state: "ready",
    sources: { jobs: "ready", interactive: "disabled" } } }, NOW);
  assert.deepEqual(named.roster.sources, { jobs: "ready", interactive: "disabled" });
  // A word this layer does not know is the source failing, as it is for a document.
  const odd = snapshotFrom({ roster: { state: "ready",
    sources: { jobs: "ready", interactive: "sleepy" } } }, NOW);
  assert.deepEqual(odd.roster.sources, { jobs: "ready", interactive: "failed" });
  // A roster that sent no map at all is the fallback, not a failure.
  assert.deepEqual(snapshotFrom({ roster: { state: "ready" } }, NOW).roster.sources,
                   { jobs: "empty", interactive: "empty" });
});

test("a pull request without a number keeps it absent and its checks unknown", () => {
  const snapshot = snapshotFrom({ prs: { state: "ready", prs: [
    { repo: "owner/one", title: "t", checks: "weird" },
  ] } }, NOW);
  assert.equal(snapshot.prs.prs[0]?.number, null);
  assert.equal(snapshot.prs.prs[0]?.checks, "none");
  assert.equal(snapshot.prs.prs[0]?.is_draft, false);
});

test("a running scan without a denominator is not published as one", () => {
  const snapshot = snapshotFrom({ skills: { state: "ready", running: { done: 5 } } }, NOW);
  assert.equal(snapshot.skills.running, null);
  const counted = snapshotFrom({ skills: { state: "ready", running: { done: 5, total: 20 } } }, NOW);
  assert.deepEqual(counted.skills.running, { done: 5, total: 20 });
});

test("a worktree state outside the known set reads as unknown", () => {
  const snapshot = snapshotFrom({ worktrees: { state: "ready", worktrees: [
    { name: "lane", state: "haunted", cleanup_command: "" },
  ] } }, NOW);
  assert.equal(snapshot.worktrees.worktrees[0]?.state, "unknown");
  assert.equal(snapshot.worktrees.worktrees[0]?.held, null);
});

test("a worktree whose merge is unknown is carried as unknown and drawn as neither", () => {
  const snapshot = snapshotFrom({ worktrees: { state: "ready", worktrees: [
    { name: "open", branch: "a", state: "active", merged: false, archived: false, held: false,
      cleanup_command: "clean a" },
    { name: "done", branch: "b", state: "merged", merged: true, archived: false, held: false,
      cleanup_command: "clean b" },
    { name: "cut", branch: "c", state: "unknown", merged: null, cleanup_command: "",
      error: "probe budget of 1s was spent" },
    // A row claiming a state its merge fact cannot back is not believed.
    // Each carries every other fact, so the merge alone is what is missing.
    { name: "claims-merged", branch: "d", state: "merged", merged: null, archived: false,
      held: false, cleanup_command: "clean d" },
    { name: "claims-active", branch: "e", state: "active", archived: false, held: false,
      cleanup_command: "clean e" },
    { name: "claims-preserved", branch: "f", state: "preserved", merged: "yes", archived: true,
      held: false, cleanup_command: "clean f" },
    // Held is a fact about a process, not about the merge, so it stands.
    { name: "held", branch: "g", state: "held", merged: null, held: true,
      cleanup_command: "clean g" },
  ] } }, NOW);
  const trees = snapshot.worktrees.worktrees;
  assert.deepEqual(trees.map((tree) => tree.merged), [false, true, null, null, null, null, null]);
  assert.deepEqual(trees.map((tree) => tree.state),
                   ["active", "merged", "unknown", "unknown", "unknown", "unknown", "held"]);
  const values = rendered({ worktrees: { state: "ready", worktrees: [
    { name: "cut", branch: "c", state: "merged", merged: null, cleanup_command: "clean c",
      error: "git merge-base exited 128" },
  ] } });
  const words = values.join("\n");
  assert.equal(words.includes("could not check: git merge-base exited 128"), true, words);
  for (const claim of ["in use", "not merged", "no changes yet", "cleaned automatically",
                       "press to copy cleanup"]) {
    assert.equal(words.includes(claim), false, claim);
  }
});

test("a worktree whose archive or live holders are unknown is carried and drawn as unknown", () => {
  const snapshot = snapshotFrom({ worktrees: { state: "ready", worktrees: [
    { name: "kept", branch: "a", state: "preserved", merged: false, archived: true, held: false,
      cleanup_command: "clean a" },
    { name: "no-archive", branch: "b", state: "active", merged: false, archived: null, held: false,
      cleanup_command: "clean b" },
    { name: "merged-no-archive", branch: "c", state: "merged", merged: true, archived: "maybe",
      held: false, cleanup_command: "clean c" },
    { name: "no-lsof", branch: "d", state: "active", merged: false, archived: false, held: null,
      cleanup_command: "clean d" },
    // A row that says a process holds it, with nothing behind the claim.
    { name: "claims-held", branch: "e", state: "held", merged: false, archived: false,
      cleanup_command: "clean e" },
  ] } }, NOW);
  const trees = snapshot.worktrees.worktrees;
  assert.deepEqual(trees.map((tree) => tree.archived), [true, null, null, false, false]);
  assert.deepEqual(trees.map((tree) => tree.held), [false, false, false, null, null]);
  assert.deepEqual(trees.map((tree) => tree.state),
                   ["preserved", "unknown", "unknown", "unknown", "unknown"]);
  const values = rendered({ worktrees: { state: "ready", worktrees: [
    { name: "no-lsof", branch: "d", state: "active", merged: false, archived: false, held: null,
      cleanup_command: "clean d",
      error: "live process inspection unavailable: lsof is not on the PATH" },
  ] } });
  const words = values.join("\n");
  assert.equal(words.includes("could not check: live process inspection unavailable"), true, words);
  for (const claim of ["in use", "press to copy cleanup"]) {
    assert.equal(words.includes(claim), false, claim);
  }
});

test("a worktree that was not rechecked keeps that note and its age", () => {
  const snapshot = snapshotFrom({ worktrees: { state: "ready", worktrees: [
    { name: "lane", branch: "x", state: "active", merged: false, checked_at: NOW - 600,
      recheck_error: "timed out after 2s" },
  ] } }, NOW);
  const tree = snapshot.worktrees.worktrees[0];
  assert.equal(tree?.recheck_error, "timed out after 2s");
  assert.equal(tree?.checked_at, NOW - 600);
  const values = rendered({ worktrees: { state: "ready", worktrees: [
    { name: "lane", branch: "x", state: "active", merged: false, archived: false, held: false,
      cleanup_command: "clean" },
  ] } });
  // What happens to it next is said under it, in the words the last pane used.
  assert.equal(values.includes("in use"), true);
});

test("a worktree offered no cleanup command keeps the note saying why", () => {
  const snapshot = snapshotFrom({ worktrees: { state: "ready", worktrees: [
    { name: "odd", branch: "x", state: "merged", merged: true, cleanup_command: "",
      cleanup_note: "clean this worktree up by hand" },
    { name: "plain", branch: "y", state: "merged", merged: true, cleanup_command: "clean" },
  ] } }, NOW);
  assert.equal(snapshot.worktrees.worktrees[0]?.cleanup_note, "clean this worktree up by hand");
  assert.equal(snapshot.worktrees.worktrees[1]?.cleanup_note, undefined);
});

test("an error list survives assembly and reaches the warnings group", () => {
  const values = rendered({
    roster: { state: "failed", errors: [{ source: "jobs:primary", reason: "exit 3" }] },
    prs: { state: "failed", errors: [{}, { reason: "no source" }] },
  });
  assert.equal(values.includes("jobs:primary"), true);
  assert.equal(values.includes("unknown"), true);
  assert.equal(values.includes("no reason was given"), true);
});

test("a snapshot carries the moment the read finished", () => {
  assert.equal(snapshotFrom({}, NOW)?.generated_at, NOW);
  const values = renderedText(renderPane(paneFrom(snapshotFrom({}, NOW - 60), OPTIONS)));
  assert.equal(values.includes("Updated 1m ago"), true);
});

test("a reading keeps its own clock rather than the moment it was painted", () => {
  // The pane can open on a reading from the last session. Its age is then the
  // reading's, not this paint's: a pane that stamped every reading with the
  // moment it drew it would label an hour-old fleet as current.
  const documents = { generated_at: NOW - 3600, roster: { state: "empty" } };
  assert.equal(snapshotFrom(documents as never, NOW)?.generated_at, NOW - 3600);
  const values = renderedText(renderPane(paneFrom(snapshotFrom(documents as never, NOW), OPTIONS)));
  assert.equal(values.includes("Updated 1h ago"), true);
});

test("a reading with no clock of its own falls back to when it was read", () => {
  assert.equal(snapshotFrom({ roster: { state: "empty" } } as never, NOW)?.generated_at, NOW);
  assert.equal(snapshotFrom({ generated_at: "yesterday" } as never, NOW)?.generated_at, NOW);
});

test("a stamp later than the read that carries it is not trusted", () => {
  // The reader stamps before it returns, so a stamp from after the read is
  // inconsistent, and drawn as-is it would date a reading to the future and
  // clamp to an age of nothing. The time the reading was taken cannot be wrong.
  const ahead = { generated_at: NOW + 3600, roster: { state: "empty" } };
  assert.equal(snapshotFrom(ahead as never, NOW)?.generated_at, NOW);
  const values = renderedText(renderPane(paneFrom(snapshotFrom(ahead as never, NOW), OPTIONS)));
  assert.equal(values.includes("Updated 0s ago"), true);
});

test("a job's subagent tasks are kept as the state file listed them, and broken ones dropped", () => {
  const built = snapshotFrom({ roster: { state: "ready", jobs: [{
    id: "a", name: "job", state: "working", provider: "one",
    attach_command: "CLAUDE_CONFIG_DIR=/h claude attach a",
    fan: [{ kind: "agent", label: "Read", startedAt: 5, doneAt: 9 },
          { kind: "agent", label: "Open", startedAt: 7 },
          { kind: "todo", label: "Later" },
          { kind: "agent", label: "Bad time", startedAt: "soon", doneAt: Number.NaN },
          { kind: "", label: "No kind" }, { kind: "agent" }, "not an entry", null],
  }] } }, NOW);
  const job = built.roster.jobs[0];
  assert.deepEqual(job?.fan, [{ kind: "agent", label: "Read", startedAt: 5, doneAt: 9 },
                              { kind: "agent", label: "Open", startedAt: 7 },
                              { kind: "todo", label: "Later" },
                              { kind: "agent", label: "Bad time" }]);
  assert.equal(job?.attach_command, "CLAUDE_CONFIG_DIR=/h claude attach a");
  const bare = snapshotFrom({ roster: { state: "ready", jobs: [{ id: "b", fan: "nope" }] } }, NOW);
  assert.deepEqual(bare.roster.jobs[0]?.fan, []);
  assert.equal(bare.roster.jobs[0]?.attach_command, null);
});

test("a registry failure carries its own reason independent of activity detail", () => {
  const reading = snapshotFrom({ roster: { state: "ready", jobs: [
    { id: "a", state: "failed", reason: "Model unavailable", detail: "Checking build" },
    { id: "b", state: "error", reason: { damaged: true } },
  ] } }, NOW);
  assert.deepEqual(reading.roster.jobs.map((job) => job.reason), ["Model unavailable", null]);
  assert.equal(reading.roster.jobs[0]?.detail, "Checking build");
});

test("a waiting job's question hash travels, and one that is not text is none", () => {
  const built = snapshotFrom({ roster: { state: "ready", jobs: [
    { id: "a", state: "blocked", provider: "one", needs: "Go?", needs_hash: "abc123" },
    { id: "b", state: "blocked", provider: "one", needs: "Go?", needs_hash: 7 },
    { id: "c", state: "blocked", provider: "one", needs: "Go?" },
  ] } }, NOW);
  assert.deepEqual(built.roster.jobs.map((job) => job.needs_hash), ["abc123", null, null]);
});

test("where a waiting job's reply stands travels, and anything else is no reply", () => {
  const built = snapshotFrom({ roster: { state: "ready", jobs: [
    { id: "a", state: "blocked", provider: "one", reply: { state: "pending", at: NOW - 5 } },
    { id: "b", state: "blocked", provider: "one", reply: { state: "sent", at: NOW - 9 } },
    { id: "c", state: "blocked", provider: "one", reply: { state: "lost", at: NOW } },
    { id: "d", state: "blocked", provider: "one", reply: { state: "pending", at: "soon" } },
    { id: "e", state: "blocked", provider: "one" },
    { id: "f", state: "blocked", provider: "one", reply: { state: "unreadable", at: null, id: "7-1" } },
    { id: "g", state: "blocked", provider: "one", reply: { state: "unreadable" } },
    { id: "h", state: "blocked", provider: "one", reply: { state: "unreadable", at: null, id: 7 } },
  ] } }, NOW);
  // A marker that is there but does not read holds the question: it travels as
  // a state of its own, with no time, and never as no reply. Its id names that
  // very file, and one that is not text is dropped rather than guessed.
  assert.deepEqual(built.roster.jobs.map((job) => job.reply),
                   [{ state: "pending", at: NOW - 5 }, { state: "sent", at: NOW - 9 }, null, null, null,
                    { state: "unreadable", at: null, id: "7-1" }, { state: "unreadable", at: null, id: null },
                    { state: "unreadable", at: null, id: null }]);
});

test("the skill report command travels with the scan, and a reading without one has none", () => {
  const carried = snapshotFrom({ skills: { state: "ready", report_command: "scan report" } }, NOW);
  assert.equal(carried.skills.report_command, "scan report");
  const without = snapshotFrom({ skills: { state: "ready", report_command: 7 } }, NOW);
  assert.equal(without.skills.report_command, null);
});

test("the scan's counts by whose skill they are in travel, and a broken one is dropped", () => {
  const built = snapshotFrom({ skills: {
    state: "ready",
    scopes: {
      own: { targets: 23, flagged: 17, review: 5, failed: 0 },
      installed: { targets: 130, flagged: 23, review: 3, failed: 6 },
      synced: "many",
    },
    items: [{ name: "one", target: "~/skills/one", verdict: "flagged", scope: "installed" },
            { name: "two", target: "~/skills/two", verdict: "flagged", scope: 9 }],
  } }, NOW);
  assert.deepEqual(built.skills.scopes, {
    own: { targets: 23, flagged: 17, review: 5, failed: 0 },
    installed: { targets: 130, flagged: 23, review: 3, failed: 6 },
  });
  assert.equal(built.skills.items[0]?.scope, "installed");
  // A scope that is not a string is no scope at all, not a label to draw.
  assert.equal(built.skills.items[1]?.scope, undefined);
});

/** An ISO time `ago` seconds before NOW, to the second, as the readers write one. */
function iso(ago: number): string {
  return new Date((NOW - ago) * 1000).toISOString().replace(".000Z", "Z");
}

test("a pull request's checks travel by name and state, and what is not a check is dropped", () => {
  const built = snapshotFrom({ prs: { state: "ready", prs: [{
    repo: "o/p", number: 1, title: "t", checks: "fail", opened_at: iso(600),
    check_runs: [{ name: "lint", state: "fail" }, { name: "", state: "pass" }, { state: "pass" },
                 "build", { name: "docs", state: 3 }],
    check_runs_more: 4,
  }, { repo: "o/p", number: 2, title: "u", checks: "none", check_runs: "lots", check_runs_more: -1,
       opened_at: "yesterday" }] } }, NOW);
  const [first, second] = built.prs.prs;
  // A check with no name keeps its dot under the empty name, as the reader sends it.
  assert.deepEqual(first?.check_runs, [{ name: "lint", state: "fail" }, { name: "", state: "pass" }]);
  assert.equal(first?.check_runs_more, 4);
  assert.equal(first?.opened_at, NOW - 600);
  // Not a list is no checks listed, and a count that is not one is none.
  assert.equal(second?.check_runs, undefined);
  assert.equal(second?.check_runs_more, 0);
  assert.equal(second?.opened_at, null);
});

test("the roster's spend series is kept whole or not at all", () => {
  const series = { bucket_minutes: 60, buckets: [0, 1.5], total: 1.5, complete: true, sessions: 2 };
  assert.deepEqual(snapshotFrom({ roster: { state: "ready", jobs: [], spend_series: series } }, NOW)
    .roster.spend_series, series);
  // A bucket that is not a figure, or a figure below nothing, is a series that cannot be drawn.
  for (const buckets of [[0, "1"], [0, -1], [0, Number.NaN], "0,1"]) {
    const built = snapshotFrom({ roster: { state: "ready", jobs: [],
                                           spend_series: { ...series, buckets } } }, NOW);
    assert.equal(built.roster.spend_series, null, JSON.stringify(buckets));
  }
  // Complete is only ever what the reader said it was.
  const unsure = snapshotFrom({ roster: { state: "ready", jobs: [],
                                          spend_series: { ...series, complete: "yes" } } }, NOW);
  assert.equal(unsure.roster.spend_series?.complete, false);
  assert.equal(snapshotFrom({ roster: { state: "ready", jobs: [] } }, NOW).roster.spend_series, null);
});

test("an agent's timeline is read as times, and a segment that is not one refuses the whole", () => {
  const timeline = [{ start: iso(600), end: iso(300), state: "working" },
                    { start: iso(300), end: iso(100), state: "idle" }];
  const job = (line: unknown) => ({ roster: { state: "ready", jobs: [{ id: "a", state: "working",
                                                                       agent: { state: "ready", timeline: line } }] } });
  const built = snapshotFrom(job(timeline), NOW);
  assert.deepEqual(built.roster.jobs[0]?.agent?.timeline,
                   [{ start: NOW - 600, end: NOW - 300, state: "working" },
                    { start: NOW - 300, end: NOW - 100, state: "idle" }]);
  for (const broken of [[{ start: "then", end: iso(1), state: "working" }],
                        [{ start: iso(9), end: iso(1) }], "working",
                        [{ start: iso(1), end: iso(9), state: "working" }]]) {
    assert.equal(snapshotFrom(job(broken), NOW).roster.jobs[0]?.agent?.timeline, null,
                 JSON.stringify(broken));
  }
});

test("a process under load reaches the pane only with the figures that read", () => {
  const snapshot = snapshotFrom({ load: { state: "ready", sampled_at: NOW, total: 3, processes: [
    { pid: 101, command: "python3 worker.py", cpu_percent: 12.5, memory_bytes: 2048 * 1024,
      elapsed_seconds: 60, project: "repo", project_root: "/p/repo" },
    // A pid of zero places no process, so the row is dropped rather than drawn
    // against a process this layer did not read.
    { pid: 0, command: "bad", cpu_percent: 5, memory_bytes: 1, elapsed_seconds: 1 },
    { pid: 202, command: "hog", cpu_percent: 90, memory_bytes: 1024, elapsed_seconds: 2,
      project: "repo" },
    { pid: 303, command: "", cpu_percent: 1, memory_bytes: 1, elapsed_seconds: 1 },
  ] } }, NOW);
  assert.equal(snapshot.load.total, 3);
  assert.deepEqual(snapshot.load.processes.map((entry) => entry.pid), [101, 202]);
  assert.equal(snapshot.load.processes[0]?.project_root, "/p/repo");
  // A project without a root keeps the name and invents no path.
  assert.equal(snapshot.load.processes[1]?.project_root, undefined);
  // A reading from before the load was read names no load at all: nobody asked
  // this machine about it, and "empty" would say the machine was idle.
  assert.equal(snapshotFrom({}, NOW).load.state, "unavailable");
});

test("the machine's own figures reach the pane only where they are numbers", () => {
  const read = snapshotFrom({ load: { state: "ready", sampled_at: NOW, total: 1, processes: [],
    system: { cpuPercent: 75.4, loadAverage: [1.5, 1.2, 0.9],
              memoryUsedBytes: 8 * 1024 ** 3, memoryTotalBytes: 16 * 1024 ** 3 } } }, NOW);
  assert.deepEqual(read.load.system, { cpuPercent: 75.4, loadAverage: [1.5, 1.2, 0.9],
                                       memoryUsedBytes: 8 * 1024 ** 3,
                                       memoryTotalBytes: 16 * 1024 ** 3 });
  // A figure outside the range a meter can draw is not a figure: a share above
  // a hundred would put the bar past its end, and memory used above its total
  // is a reading that contradicts itself.
  const refused = snapshotFrom({ load: { state: "ready", sampled_at: NOW, total: 1,
    processes: [], system: { cpuPercent: 140, loadAverage: [1, 2], memoryUsedBytes: 20,
                             memoryTotalBytes: 10 } } }, NOW);
  assert.equal(refused.load.system, null);
  // A platform that stated nothing is not a machine at nought.
  assert.equal(snapshotFrom({ load: { state: "ready", total: 1, processes: [] } }, NOW)
                 .load.system, null);
  assert.equal(snapshotFrom({ load: { state: "ready", total: 1, processes: [],
                                      system: "busy" } }, NOW).load.system, null);
  // One figure without the other is kept as itself: a platform that states the
  // CPU share but no memory still has a meter to draw.
  const partial = snapshotFrom({ load: { state: "ready", total: 1, processes: [],
    system: { cpuPercent: 12, memoryUsedBytes: 5 } } }, NOW);
  assert.deepEqual(partial.load.system, { cpuPercent: 12, loadAverage: null,
                                          memoryUsedBytes: null, memoryTotalBytes: null });
});

test("a pacer document keeps what was sent and names what was not", () => {
  const read = snapshotFrom({ pacer: {
    state: "ready", enabled: true, switchSource: "file", reason: null, version: 1,
    slotCount: 4, workersPerRun: 6,
    slots: [{ slot: 0, busy: true, pid: 9, repo: "r", startedAt: NOW - 5 },
            { slot: "one", busy: true }, { slot: 2, busy: "yes" }, "junk"],
    waiting: [{ pid: 1, repo: "w", since: NOW - 9 }, { pid: 2, repo: "no time" }],
    recent: [{ at: NOW - 60, repo: "x", waitSeconds: 1, runSeconds: 2, exit: 0, slot: 0,
               mode: "on", reason: null },
             { at: NOW - 60, repo: "no exit", mode: "on" },
             { at: NOW - 60, repo: "fractional", exit: 1.5 }],
    errors: [] } }, NOW);
  assert.equal(read.pacer?.state, "ready");
  assert.deepEqual(read.pacer?.slots, [{ slot: 0, busy: true, pid: 9, repo: "r",
                                         name: null, project: null, startedAt: NOW - 5 }]);
  assert.deepEqual(read.pacer?.waiting, [{ pid: 1, repo: "w", since: NOW - 9 }]);
  assert.deepEqual(read.pacer?.recent?.map((run) => run.repo), ["x"]);
  // Lists the reader did not send stay null: nobody counted is not nobody.
  const first = snapshotFrom({ pacer: { state: "ready", enabled: false, slotCount: 2,
                                        slots: [], errors: [] } }, NOW);
  assert.equal(first.pacer?.waiting, null);
  assert.equal(first.pacer?.recent, null);
  assert.equal(first.pacer?.enabled, false);
  // A failed read carries no switch, and a reading from before pacer is disabled.
  const failed = snapshotFrom({ pacer: { state: "failed", enabled: true, errors: [
    { source: "pacer", reason: "exit 3" }] } }, NOW);
  assert.equal(failed.pacer?.state, "failed");
  assert.deepEqual(failed.pacer?.errors, [{ source: "pacer", reason: "exit 3" }]);
  assert.equal(snapshotFrom({}, NOW).pacer?.state, "disabled");
});

test("a session context document preserves exact flags, zones, drift and never fabricates missing figures", () => {
  const ready = snapshotFrom({ context: {
    state: "ready",
    harness: "claude",
    session_id: "ses-42",
    active_tokens: 268000,
    window_size: 1000000,
    used_percent: 27,
    tokens_exact: true,
    turns: 34,
    total_turns: 145,
    compactions: 1,
    transcript_bytes: 37748736,
    session_age_severity: "warn",
    session_age_reason: "11 compactions \u00b7 145 turns \u00b7 36 MB - consider /handoff + new session",
    overhead_tokens: 94000,
    overhead_percent: 35,
    chat_tokens: 174000,
    chat_percent: 65,
    rot_score: 42,
    rot_level: "warning",
    rot_zone: "DRIFT",
    recall_pct: 78,
    primacy_tokens: 50000,
    valley_tokens: 168000,
    recency_tokens: 50000,
    next_zone: "DECAY",
    next_delta: 132000,
    valley_growth: 4941,
    turns_to_next: 27,
    cache_hit_pct: 94,
    warm: true,
    just_compacted: false,
    pre_compact_tokens: 0,
    zones: {
      primacy: { tokens: 48000, percent: 18, items: 4, codes: ["SYS", "R"] },
      valley: { tokens: 161000, percent: 60, items: 10, codes: ["R", "S"],
                drifted_rules: 1, drifted_skills: 1, drifted_hooks: 0 },
      recency: { tokens: 59000, percent: 22, items: 5, codes: ["NOW"] },
    },
    drifted: [
      { category: "rules", name: "parallel-worker.md", path: "~/.config/fleet/rules/parallel-worker.md",
        pos_pct: 33, turn: 4, tokens: 5000 },
    ],
    categories: [
      { id: "rules", label: "Rules", count: 2, count_label: "2", tokens: 15000, percent: 6,
        zones: ["P", "V", "bogus"], drifted_count: 1, more: 0,
        items: [{ key: "rules:pw", name: "parallel-worker.md", path: "~/.config/fleet/rules/parallel-worker.md",
                  tokens: 5000, percent: 2, zone: "V", pos_pct: 33, turn: 4, drifted: true, hits: 1 }] },
    ],
    errors: [],
  } }, NOW);
  assert.equal(ready.context.state, "ready");
  assert.equal(ready.context.tokens_exact, true);
  assert.equal(ready.context.active_tokens, 268000);
  assert.equal(ready.context.window_size, 1000000);
  assert.equal(ready.context.used_percent, 27);
  assert.equal(ready.context.rot_score, 42);
  assert.equal(ready.context.rot_level, "warning");
  assert.equal(ready.context.rot_zone, "DRIFT");
  assert.equal(ready.context.recall_pct, 78);
  assert.equal(ready.context.primacy_tokens, 50000);
  assert.equal(ready.context.valley_tokens, 168000);
  assert.equal(ready.context.recency_tokens, 50000);
  assert.equal(ready.context.next_zone, "DECAY");
  assert.equal(ready.context.next_delta, 132000);
  assert.equal(ready.context.valley_growth, 4941);
  assert.equal(ready.context.turns_to_next, 27);
  assert.equal(ready.context.cache_hit_pct, 94);
  assert.equal(ready.context.warm, true);
  assert.equal(ready.context.just_compacted, false);
  assert.equal(ready.context.pre_compact_tokens, 0);
  assert.equal(ready.context.turns, 34);
  assert.equal(ready.context.total_turns, 145);
  assert.equal(ready.context.transcript_bytes, 37748736);
  assert.equal(ready.context.session_age_severity, "warn");
  assert.equal(ready.context.session_age_reason,
               "11 compactions \u00b7 145 turns \u00b7 36 MB - consider /handoff + new session");
  assert.equal(ready.context.zones.valley.drifted_rules, 1);
  assert.equal(ready.context.zones.valley.drifted_skills, 1);
  assert.equal(ready.context.drifted.length, 1);
  assert.deepEqual(ready.context.categories[0]?.zones, ["P", "V"]);
  assert.equal(ready.context.categories[0]?.items[0]?.drifted, true);

  // Missing figures stay null rather than being fabricated as zero.
  const partial = snapshotFrom({ context: {
    state: "ready", active_tokens: null, window_size: 0, used_percent: "bad",
    tokens_exact: false, rot_level: "unknown", categories: [],
  } }, NOW);
  assert.equal(partial.context.active_tokens, null);
  assert.equal(partial.context.window_size, null);
  assert.equal(partial.context.used_percent, null);
  assert.equal(partial.context.tokens_exact, false);
  assert.equal(partial.context.rot_level, "ok");
  assert.equal(partial.context.rot_zone, undefined);
  assert.equal(partial.context.recall_pct, undefined);
  assert.equal(partial.context.warm, undefined);

  // Explicit nulls on empty/unavailable/no-timestamp readings are preserved honestly without fabrication.
  const honestEmpty = snapshotFrom({ context: {
    state: "empty", harness: "claude", session_id: "",
    active_tokens: null, window_size: null, used_percent: null,
    rot_zone: null, recall_pct: null, warm: null, categories: [],
  } }, NOW);
  assert.equal(honestEmpty.context.state, "empty");
  assert.equal(honestEmpty.context.rot_zone, null);
  assert.equal(honestEmpty.context.recall_pct, null);
  assert.equal(honestEmpty.context.warm, null);

  // Absent document (older reading) reads as empty; malformed document reads as failed.
  assert.equal(snapshotFrom({}, NOW).context.state, "empty");
  assert.equal(snapshotFrom({ context: "broken" }, NOW).context.state, "failed");

  // Session-age fields validate untrusted values and enforce total_turns >= turns.
  const clamped = snapshotFrom({ context: {
    state: "ready",
    turns: 12,
    total_turns: 4,
    compactions: 2,
    transcript_bytes: -500,
    session_age_severity: "bogus",
    session_age_reason: 42,
    categories: [],
  } }, NOW);
  assert.equal(clamped.context.turns, 12);
  assert.equal(clamped.context.total_turns, 12);
  assert.equal(clamped.context.transcript_bytes, undefined);
  assert.equal(clamped.context.session_age_severity, undefined);
  assert.equal(clamped.context.session_age_reason, undefined);

  const crit = snapshotFrom({ context: {
    state: "ready",
    turns: 3,
    total_turns: 160,
    compactions: 12,
    transcript_bytes: 52428800,
    session_age_severity: "critical",
    session_age_reason: "12 compactions \u00b7 160 turns \u00b7 50 MB - recommend /handoff + new session",
    categories: [],
  } }, NOW);
  assert.equal(crit.context.total_turns, 160);
  assert.equal(crit.context.transcript_bytes, 52428800);
  assert.equal(crit.context.session_age_severity, "critical");
  assert.equal(crit.context.session_age_reason,
               "12 compactions \u00b7 160 turns \u00b7 50 MB - recommend /handoff + new session");
});


