/**
 * What needs a person: one list the band counts and the pane's inbox draws.
 *
 * The cases read a snapshot assembled the way the plugin assembles one, from
 * documents shaped as the readers print them, so an item is proved against the
 * same fields both surfaces read. Nothing here mocks a reader: the documents
 * are the readers' own shapes and the functions under test do the deriving.
 *
 * Run with: node --test components/attention.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { attentionCount, attentionItems, attentionState, ATTENTION_STALE_SECONDS }
  from "../plugins/llm-fleet/components/attention.ts";
import { bandItems } from "../plugins/llm-fleet/components/band.ts";
import { snapshotFrom, type ReaderDocuments } from "../plugins/llm-fleet/components/snapshot.ts";

const AT = 1_790_000_000;

function job(id: string, state: string, extra: Record<string, unknown> = {}) {
  return { provider: "one", id, name: "Job " + id, state, label: state, started_at: AT - 600,
           last_seen_at: AT - 5, folder: "/tmp/p", ...extra };
}

function run(repo: string | null, at: number, reason: string | null) {
  return { at, repo, waitSeconds: 0, runSeconds: 1, exit: 75, slot: null, mode: "refused",
           reason };
}

function pull(checks: string, extra: Record<string, unknown> = {}) {
  return { repo: "owner/project", number: 7, title: "Fix it", branch: "fix", head: "abc",
           is_draft: false, checks, ...extra };
}

function tree(state: string, extra: Record<string, unknown> = {}) {
  // A state the snapshot can believe: a merge claim needs the merge, the
  // archive and the holders answered, which is what the reader sends.
  const facts = state === "preserved" ? { merged: false, archived: true, held: false }
    : state === "merged" ? { merged: true, archived: true, held: false }
      : state === "held" ? { merged: null, archived: null, held: true }
        : { merged: false, archived: false, held: false };
  return { id: "wt-" + state + "-" + (extra.name ?? "tree"), name: state + "-tree",
           path: "/tmp/wt/" + state + "-tree", branch: state + "-branch", state,
           cleanup_command: "git worktree remove /tmp/wt/" + state + "-tree", ...facts,
           ...extra };
}

function reading(overrides: Record<string, unknown> = {}): ReaderDocuments {
  return {
    roster: { state: "ready", providers: { one: { state: "ready", jobs: 0 } },
              jobs: [], sources: { jobs: "ready", interactive: "empty" }, interactive: {},
              errors: [] },
    pacer: { state: "ready", enabled: true, slotCount: 2, slots: [], waiting: [], recent: [],
             errors: [] },
    prs: { state: "ready", prs: [], errors: [] },
    skills: { state: "empty" },
    worktrees: { state: "empty" },
    ...overrides,
  } as unknown as ReaderDocuments;
}

test("a job two readings both carry is one item, and counts once", () => {
  const twice = reading({
    roster: { state: "ready", providers: {}, interactive: {}, errors: [],
              sources: { jobs: "ready", interactive: "empty" },
              jobs: [job("same1111", "blocked", { since: AT - 30 }),
                     job("same1111", "blocked", { since: AT - 30, provider: "two" })] },
  });
  const items = attentionItems(snapshotFrom(twice, AT), [], "");
  const waiting = items.filter((item) => item.source === "roster");
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]?.key, "job:same1111:blocked:" + (AT - 30));
  assert.equal(waiting[0]?.entity, "same1111");
  assert.equal(attentionCount(items), 1);
});

test("a blocked job, a repeated refusal, a failing PR and an actionable worktree need a person", () => {
  const planted = reading({
    roster: { state: "ready", providers: {}, interactive: {}, errors: [],
              sources: { jobs: "ready", interactive: "empty" },
              jobs: [job("bbbb2222", "blocked", { since: AT - 120 })] },
    pacer: { state: "ready", enabled: true, slotCount: 2, slots: [], errors: [],
             recent: [run("web-app", AT - 30, "memory pressure"),
                      run("web-app", AT - 60, "memory pressure")] },
    prs: { state: "ready", errors: [], prs: [pull("fail")] },
    worktrees: { state: "ready", errors: [], worktrees: [
      tree("preserved", { name: "release-check" }),
      // A held checkout on its own requires no action, and a confirmed merge
      // with nothing outstanding is finished rather than a decision.
      tree("held", { name: "live" }),
      tree("merged", { name: "done", merge_evidence: "finished", change_state: "MERGED",
                       archived: true, merged: true, held: false }),
    ] },
  });
  const snapshot = snapshotFrom(planted, AT);
  const items = attentionItems(snapshot, [], "");
  // Failures lead requests for input, in the order each list already had.
  assert.deepEqual(items.map((item) => item.level), ["error", "error", "warning", "warning"]);
  assert.deepEqual(items.map((item) => item.source), ["pacer", "prs", "roster", "worktrees"]);
  assert.deepEqual(items.map((item) => item.entity),
                   ["web-app", "owner/project#7", "bbbb2222", "wt-preserved-release-check"]);
  assert.deepEqual(items.map((item) => item.text), [
    "Pacer refused 2 runs in web-app: memory pressure",
    "PR 7 checks failing: Fix it",
    "Job bbbb2222 is waiting for you",
    "Worktree release-check needs you: not merged; an archived copy is kept",
  ]);
  assert.equal(attentionCount(items), 4);
  // The band reads the same list: its keys and levels are these, and it keeps
  // the three fields it draws.
  const band = bandItems(snapshot, [], "");
  assert.deepEqual(band.map((item) => item.key), items.map((item) => item.key));
  assert.deepEqual(band.map((item) => item.level), items.map((item) => item.level));
  assert.deepEqual(Object.keys(band[0] ?? {}).sort(), ["key", "level", "text"]);
});

test("a cleared item leaves the list and the count until it changes", () => {
  const state = reading({
    roster: { state: "ready", providers: {}, interactive: {}, errors: [],
              sources: { jobs: "ready", interactive: "empty" },
              jobs: [job("bbbb2222", "blocked", { since: AT - 120 })] },
  });
  const snapshot = snapshotFrom(state, AT);
  const [item] = attentionItems(snapshot, [], "");
  assert.notEqual(item, undefined);
  const cleared = attentionItems(snapshot, [item!.key], "");
  assert.equal(cleared.some((entry) => entry.key === item!.key), false);
  assert.equal(attentionCount(cleared), 0);
  // A session that waits a second time is a new item, not a cleared one: its
  // key carries the time it blocked.
  const again = snapshotFrom(reading({
    roster: { state: "ready", providers: {}, interactive: {}, errors: [],
              sources: { jobs: "ready", interactive: "empty" },
              jobs: [job("bbbb2222", "blocked", { since: AT + 300 })] },
  }), AT + 400);
  assert.equal(attentionItems(again, [item!.key], "").length, 1);
});

test("the settings a caller passes reach the wait and the clock", () => {
  const snapshot = snapshotFrom(reading({
    roster: { state: "ready", providers: {}, interactive: {}, errors: [],
              sources: { jobs: "ready", interactive: "empty" },
              jobs: [job("recent", "blocked", { since: AT - 100 }),
                     job("parked", "blocked", { since: AT - 601 })] },
  }), AT);
  // A partial is enough: the caller names the span it lowered and nothing else.
  assert.deepEqual(attentionItems(snapshot, [], "", { waitingJobSeconds: 600 })
    .filter((item) => item.source === "roster").map((item) => item.entity), ["recent"]);
  // Without one, the packaged day stands, so the parked job is still an item.
  assert.deepEqual(attentionItems(snapshot, [], "")
    .filter((item) => item.source === "roster").map((item) => item.entity), ["recent", "parked"]);
});

test("a source that could not be read makes the inbox incomplete, with its cause", () => {
  const broken = reading({
    roster: { state: "unavailable", providers: {}, interactive: {},
              sources: { jobs: "unavailable", interactive: "empty" }, jobs: [],
              errors: [{ source: "jobs:one", reason: "home not configured" }] },
    // A failure the reading did carry still needs the person while the roster
    // above it could not be read.
    prs: { state: "ready", errors: [], prs: [pull("fail")] },
  });
  const snapshot = snapshotFrom(broken, AT);
  const status = attentionState(snapshot, AT);
  assert.equal(status.state, "incomplete");
  assert.equal(status.reason, "roster unavailable: home not configured");
  assert.equal(status.age, undefined);
  assert.equal(attentionItems(snapshot, [], "").some((item) => item.source === "prs"), true);
  // The cause is the source's own, named rather than guessed at.
  const failedPrs = reading({ prs: { state: "failed", prs: [],
                                     errors: [{ source: "prs:one", reason: "exit 3" }] } });
  assert.deepEqual(attentionState(snapshotFrom(failedPrs, AT)),
                   { state: "incomplete", reason: "pull requests failed: exit 3" });
});

test("a healthy empty reading is ready, and an old one is stale with its age", () => {
  const snapshot = snapshotFrom(reading(), AT);
  assert.deepEqual(attentionState(snapshot, AT), { state: "ready" });
  // Ready is a statement about the sources, not about the item count: a
  // reading whose sources were all read is still ready with an item in it.
  const busy = snapshotFrom(reading({
    prs: { state: "ready", errors: [], prs: [pull("fail")] },
  }), AT);
  assert.deepEqual(attentionState(busy, AT), { state: "ready" });
  // Stale is counted from the reading's own stamp, so a paint's clock later
  // than the read is what ages it.
  assert.deepEqual(attentionState(snapshot, AT + ATTENTION_STALE_SECONDS),
                   { state: "ready" });
  assert.deepEqual(attentionState(snapshot, AT + ATTENTION_STALE_SECONDS + 5),
                   { state: "stale", age: ATTENTION_STALE_SECONDS + 5 });
  // A clock behind the reading never invents an age.
  assert.deepEqual(attentionState(snapshot, AT - 900), { state: "ready" });
});

test("the cause an incomplete inbox states is masked like every other name", () => {
  const leaked = reading({ prs: { state: "failed", prs: [], errors: [
    { source: "prs:one", reason: "could not reach the host: password: fixture-value-123" } ] } });
  const status = attentionState(snapshotFrom(leaked, AT));
  assert.equal(status.state, "incomplete");
  assert.ok(status.reason !== undefined);
  assert.equal(status.reason!.includes("fixture-value-123"), false, status.reason);
  assert.ok(status.reason!.includes("[masked]"), status.reason);
});
