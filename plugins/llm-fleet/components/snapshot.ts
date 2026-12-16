/**
 * The snapshot, assembled from what the readers printed.
 *
 * The readers are a separate process, so what arrives here is parsed JSON and not
 * a value this program built. Every field is therefore checked before it is used:
 * a document that is missing, of the wrong shape, or naming a state this layer
 * does not know becomes a source that failed, never a group that quietly reads as
 * empty. That distinction is the whole reason this function exists rather than a
 * cast.
 */

import type {
  AgentFigures, ContextCategory, ContextDriftItem, ContextItem, ContextRotZone,
  ContextValleyZone, ContextZone, ContextZones, FanEntry, Job, ModelSpend, RateAccount, JobReply,
  Load, LoadProcess, LoadSystem,
  PullRequest, PullRequests, ReaderState, Roster, SessionAgeSeverity, SessionContext, SkillItem, SkillScope, Skills,
  SessionFigures, Snapshot, SourceState, Worktree,
  Worktrees, Custom, CustomRow, CustomSection, CheckRun, SpendSeries,
  ProviderLimits, ProviderWindow,
  TimelineSegment, Pacer, PacerLiveness, PacerOutside, PacerRun, PacerSlot, PacerWaiter } from "./state.js";
import { usageCard } from "./session.js";

export type ReaderDocuments = {
  roster?: unknown;
  session?: unknown;
  prs?: unknown;
  context?: unknown;
  skills?: unknown;
  worktrees?: unknown;
  load?: unknown;
  custom?: unknown;
  disk?: unknown;
  pacer?: unknown;
};

const READER_STATES = new Set<ReaderState>([
  "disabled", "unconfigured", "unavailable", "ready", "empty", "failed", "paused", "stale",
]);

const WORKTREE_STATES = new Set<Worktree["state"]>([
  "merged", "held", "active", "unknown", "preserved",
]);

// The states that say whether a branch is merged: active and preserved say it is
// not, merged says it is. Held says only that a process has the folder open.
const MERGE_CLAIMS = new Set<Worktree["state"]>(["merged", "active", "preserved"]);

/**
 * Whether a worktree's state rests on facts the row carries. Held needs a
 * process seen holding it; merged, active and preserved need the merge, the
 * archive and the holders all answered, the last with nothing holding it. A
 * state without its facts is drawn as unknown, never as the claim.
 */
function believed(state: Worktree["state"], merged: boolean | null, archived: boolean | null,
                  held: boolean | null): boolean {
  if (state === "held") {
    return held === true;
  }
  if (MERGE_CLAIMS.has(state)) {
    return merged !== null && archived !== null && held === false;
  }
  return true;
}

// A provider has a configuration state, not a reader state: whether a home was
// read is a property of the roster, not of the home.
const PROVIDER_STATES = new Set<SourceState>([
  "disabled", "unconfigured", "unavailable", "ready",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function maybeText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function maybeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * The moment the read finished, as the reading recorded it.
 *
 * The reader stamps the top level of what it prints, and that stamp is the
 * reading's, not the paint's: a reading drawn a second after it was taken and
 * one drawn on the next session's first frame are the same reading, and the age
 * beside the counts has to say which. A reading with no usable clock of its own
 * falls back to the moment the caller read it, which is what a document set
 * that never carried one used to get.
 */
function readingClock(documents: ReaderDocuments, readAt: number): number {
  const claimed = (documents as { generated_at?: unknown }).generated_at;
  // A stamp later than the read that carries it is inconsistent: the reader
  // stamps its own clock before it returns. Drawn as-is it would date the
  // reading to the future and clamp to an age of nothing, so the recorded time
  // wins, being the one that cannot be wrong.
  return typeof claimed === "number" && Number.isFinite(claimed) && claimed <= readAt
    ? claimed
    : readAt;
}

/**
 * The state a document claims.
 *
 * Absent means no read happened, so the source is empty; present but not an
 * object, or naming a state this layer does not know, means the read went wrong
 * and is reported as failed. Reading the second as empty would claim nothing is
 * running when nothing could be read.
 */
function stateOf(document: unknown, fallback: ReaderState): ReaderState {
  if (document === undefined || document === null) {
    return fallback;
  }
  if (!isObject(document)) {
    return "failed";
  }
  const claimed = document.state;
  return typeof claimed === "string" && READER_STATES.has(claimed as ReaderState)
    ? claimed as ReaderState
    : "failed";
}

/**
 * One source's own state, read from that source rather than from its container.
 *
 * The roster publishes `sources` as a map of source name to state word, and the
 * map has no state of its own: asking it for one found nothing and marked every
 * source failed. A word this layer does not know is the source failing, as it is
 * for a whole document; an absent entry is the fallback.
 */
function sourceState(value: unknown, fallback: ReaderState): ReaderState {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value === "string") {
    return READER_STATES.has(value as ReaderState) ? value as ReaderState : "failed";
  }
  return stateOf(value, fallback);
}

function errorsOf(document: unknown): { source: string; reason: string }[] {
  if (!isObject(document)) {
    return [];
  }
  return list(document.errors).filter(isObject).map((entry) => ({
    source: text(entry.source, "unknown"),
    reason: text(entry.reason, "no reason was given"),
  }));
}

/** A count the reader published, kept only when it is one: whole and not negative. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * A card's figures, kept field by field, and only as the reader published them.
 *
 * Anything that is not the shape it should be is left out rather than repaired:
 * a token total missing one of its four parts is no total, a step count whose
 * done exceeds its total is no step count, and a cost that is not a finite,
 * non-negative number is no cost. Each absence draws as the words for it.
 */
/**
 * A model's rate account as the reader wrote it, or null for one not written whole.
 *
 * A card read is dated and a table rate is not; an account claiming either
 * the other way is dropped rather than drawn as a date nobody read.
 */
function rateAccountOf(value: unknown): RateAccount | null {
  if (!isObject(value)) {
    return null;
  }
  const state = value.state;
  if (state !== "live" && state !== "cached" && state !== "table") {
    return null;
  }
  const checked = value.checkedAt;
  const dated = typeof checked === "number" && Number.isFinite(checked) && checked >= 0;
  if (state === "table" ? checked !== null : !dated) {
    return null;
  }
  const account: RateAccount = { state, checkedAt: dated ? checked : null };
  if (typeof value.reason === "string" && value.reason) {
    account.reason = value.reason;
  }
  return account;
}

/**
 * The per-model split as the reader wrote it, keeping only whole rows.
 *
 * A row with no turn count, or a cost that is neither a non-negative number
 * nor null, is dropped rather than drawn: a null cost is a model no rate
 * prices, and a missing one would read as free.
 */
function modelsOf(value: unknown): ModelSpend[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const rows: ModelSpend[] = [];
  for (const item of value) {
    if (!isObject(item)) {
      continue;
    }
    const turns = tokenCount(item.turns);
    const cost = item.costUsd;
    const priced = typeof cost === "number" && Number.isFinite(cost) && cost >= 0;
    if (turns === undefined || (!priced && cost !== null)) {
      continue;
    }
    const row: ModelSpend = {
      model: typeof item.model === "string" && item.model ? item.model : null,
      turns,
      costUsd: priced ? cost : null,
    };
    const rates = rateAccountOf(item.rates);
    if (rates !== null) {
      row.rates = rates;
    }
    rows.push(row);
  }
  return rows;
}

function agentOf(value: unknown): AgentFigures | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const state = stateOf(value, "failed");
  const figures: AgentFigures = { state };
  if (typeof value.reason === "string") {
    figures.reason = value.reason;
  }
  figures.title = maybeText(value.title);
  figures.model = maybeText(value.model);
  figures.effort = maybeText(value.effort);
  const turns = tokenCount(value.turns);
  if (turns !== undefined) {
    figures.turns = turns;
  }
  const context = tokenCount(value.contextTokens);
  if (context !== undefined) {
    figures.contextTokens = context;
  }
  const window = tokenCount(value.contextWindow);
  if (window !== undefined && window > 0) {
    figures.contextWindow = window;
  }
  if (isObject(value.tokens)) {
    const parts = ["input", "cacheWrite", "cacheRead", "output"].map(
      (key) => tokenCount((value.tokens as Record<string, unknown>)[key]));
    if (parts.every((part) => part !== undefined)) {
      const [input, cacheWrite, cacheRead, output] = parts as [number, number, number, number];
      figures.tokens = { input, cacheWrite, cacheRead, output };
    }
  }
  const cost = value.costUsd;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0
      && (value.costSource === "host" || value.costSource === "estimate"
          || value.costSource === "floor")) {
    figures.costUsd = cost;
    figures.costSource = value.costSource;
  }
  const rates = rateAccountOf(value.rates);
  if (rates !== null) {
    figures.rates = rates;
  }
  const models = modelsOf(value.models);
  if (models !== undefined) {
    figures.models = models;
  }
  figures.lowerBound = value.lowerBound === true;
  figures.firstActivity = maybeCount(value.firstActivity);
  figures.lastActivity = maybeCount(value.lastActivity);
  const steps = value.steps;
  if (isObject(steps)) {
    const done = tokenCount(steps.done);
    const total = tokenCount(steps.total);
    figures.steps = done !== undefined && total !== undefined && total > 0 && done <= total
      ? { done, total, phase: maybeText(steps.phase) } : null;
  } else {
    figures.steps = null;
  }
  figures.timeline = timelineOf(value.timeline);
  return figures;
}

/**
 * An ISO 8601 time that states its zone, as epoch seconds, or null.
 *
 * The readers write UTC with a `Z`. A time with no zone is read by the runtime
 * as this machine's local time, which is a guess at what the writer meant, so it
 * is refused rather than placed.
 */
function isoSeconds(value: unknown): number | null {
  if (typeof value !== "string" || !/(Z|[+-]\d\d:\d\d)$/.test(value)) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed / 1000 : null;
}

/**
 * A session's working and idle stretches, or null when there is no timeline to
 * draw: not read, not a list, or holding a stretch that is not two times in
 * order with a state. One bad stretch refuses the whole, because a strip drawn
 * with a hole in it says the session was doing nothing there.
 */
function timelineOf(value: unknown): TimelineSegment[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const segments: TimelineSegment[] = [];
  for (const entry of value) {
    const start = isObject(entry) ? isoSeconds(entry.start) : null;
    const end = isObject(entry) ? isoSeconds(entry.end) : null;
    if (!isObject(entry) || start === null || end === null || end < start
        || typeof entry.state !== "string" || !entry.state) {
      return null;
    }
    segments.push({ start, end, state: entry.state });
  }
  return segments;
}

/**
 * The roster's spend over its window, kept whole or not at all: a bucket that is
 * not a figure, or a figure below nothing, is a series that cannot be drawn, and
 * a line drawn with that bucket as a zero would say the hour cost nothing.
 */
function spendSeriesOf(value: unknown): SpendSeries | null {
  if (!isObject(value) || !Array.isArray(value.buckets)) {
    return null;
  }
  const minutes = value.bucket_minutes;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes <= 0) {
    return null;
  }
  const buckets: number[] = [];
  for (const bucket of value.buckets) {
    if (typeof bucket !== "number" || !Number.isFinite(bucket) || bucket < 0) {
      return null;
    }
    buckets.push(bucket);
  }
  const total = value.total;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) {
    return null;
  }
  return { bucket_minutes: minutes, buckets, total, complete: value.complete === true,
           sessions: wholeCount(value.sessions) };
}

/**
 * A pull request's checks by name and state. An entry that is not a check is
 * dropped; one with no name keeps its dot under the empty name, as the reader
 * sends it, so the dots still add up to the checks it listed.
 */
function checkRunsOf(value: unknown[]): CheckRun[] {
  return value.filter((entry): entry is Record<string, unknown> =>
    isObject(entry) && typeof entry.name === "string" && typeof entry.state === "string")
    .map((entry) => ({ name: entry.name as string, state: entry.state as string }));
}

/** A moment the job's state file recorded, kept only when it is a finite number. */
function moment(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The subagent tasks a job's state file lists, each kept only with the two words
 * that name it: an entry without a kind or a label is no task a row can name.
 */
function fanOf(value: unknown): FanEntry[] {
  const entries: FanEntry[] = [];
  for (const entry of list(value)) {
    if (!isObject(entry) || typeof entry.kind !== "string" || typeof entry.label !== "string"
        || !entry.kind || !entry.label) {
      continue;
    }
    const startedAt = moment(entry.startedAt);
    const doneAt = moment(entry.doneAt);
    entries.push({ kind: entry.kind, label: entry.label,
                   ...(startedAt === undefined ? {} : { startedAt }),
                   ...(doneAt === undefined ? {} : { doneAt }) });
  }
  return entries;
}

/** Where a reply stands, kept only in the two states the helper writes and with a time. */
function replyOf(value: unknown): JobReply | null {
  if (isObject(value) && value.state === "unreadable") {
    // A marker that is there but does not read still holds the question.
    const id = typeof value.id === "string" && value.id.length > 0 && value.id.length <= 64 ? value.id : null;
    return { state: "unreadable", at: null, id };
  }
  if (!isObject(value) || (value.state !== "pending" && value.state !== "sent")) {
    return null;
  }
  const at = maybeCount(value.at);
  return at === null ? null : { state: value.state, at };
}

function jobsOf(document: unknown): Job[] {
  if (!isObject(document)) {
    return [];
  }
  return list(document.jobs).filter(isObject).map((entry) => ({
    id: text(entry.id),
    name: text(entry.name, "unnamed"),
    state: text(entry.state, "unknown"),
    cwd: text(entry.cwd),
    project: maybeText(entry.project),
    started_at: maybeCount(entry.started_at),
    provider: text(entry.provider),
    label: text(entry.label, text(entry.provider)),
    session_id: maybeText(entry.session_id),
    needs: maybeText(entry.needs),
    needs_hash: maybeText(entry.needs_hash),
    reply: replyOf(entry.reply),
    suggested_reply: maybeText(entry.suggested_reply),
    ...(typeof entry.suggested_reply_display === "string"
      ? { suggested_reply_display: entry.suggested_reply_display } : {}),
    activity: entry.activity === "busy" || entry.activity === "idle" ? entry.activity : null,
    reason: maybeText(entry.reason),
    detail: maybeText(entry.detail),
    fan: fanOf(entry.fan),
    since: maybeCount(entry.since),
    attach_command: maybeText(entry.attach_command),
    ...(entry.agent === undefined ? {} : { agent: agentOf(entry.agent) }),
  }));
}

function rosterFrom(document: unknown): Roster {
  const sources = isObject(document) && isObject(document.sources) ? document.sources : {};
  const counts: Record<string, number> = {};
  if (isObject(document) && isObject(document.interactive)) {
    for (const [name, value] of Object.entries(document.interactive)) {
      counts[name] = count(value);
    }
  }
  const providers: Roster["providers"] = {};
  if (isObject(document) && isObject(document.providers)) {
    for (const [name, value] of Object.entries(document.providers)) {
      const entry = isObject(value) ? value : {};
      providers[name] = {
        state: (typeof entry.state === "string" && PROVIDER_STATES.has(entry.state as SourceState)
          ? entry.state as SourceState : "unavailable"),
        reason: maybeText(entry.reason),
      };
    }
  }
  return {
    state: stateOf(document, "unavailable"),
    jobs: jobsOf(document),
    interactive: counts,
    errors: errorsOf(document),
    providers,
    sources: {
      jobs: sourceState(sources.jobs, "empty"),
      interactive: sourceState(sources.interactive, "empty"),
    },
    spend_series: isObject(document) ? spendSeriesOf(document.spend_series) : null,
  };
}

function pullRequestsFrom(document: unknown): PullRequests {
  const prs: PullRequest[] = list(isObject(document) ? document.prs : [])
    .filter(isObject)
    .map((entry) => ({
      repo: text(entry.repo),
      ...(typeof entry.repo_display === "string" ? { repo_display: entry.repo_display } : {}),
      number: maybeCount(entry.number),
      title: text(entry.title),
      branch: text(entry.branch),
      head: text(entry.head),
      is_draft: entry.is_draft === true,
      checks: entry.checks === "pass" || entry.checks === "fail" || entry.checks === "pending"
        ? entry.checks : "none",
      ...(Array.isArray(entry.check_runs) ? { check_runs: checkRunsOf(entry.check_runs) } : {}),
      check_runs_more: wholeCount(entry.check_runs_more) ?? 0,
      opened_at: isoSeconds(entry.opened_at),
      mine: entry.mine === true,
    }));
  return { state: stateOf(document, "unavailable"), prs, errors: errorsOf(document) };
}

function skillItems(value: unknown): SkillItem[] {
  return list(value).filter(isObject).map((entry) => ({
    name: text(entry.name, "unnamed"),
    target: text(entry.target),
    verdict: text(entry.verdict, "review"),
    score: maybeCount(entry.score),
    hash: text(entry.hash),
    issue: text(entry.issue),
    ...(typeof entry.scope === "string" ? { scope: entry.scope } : {}),
  }));
}

function skillScopes(value: unknown): Record<string, SkillScope> {
  const scopes: Record<string, SkillScope> = {};
  if (!isObject(value)) {
    return scopes;
  }
  for (const [name, counts] of Object.entries(value)) {
    if (!isObject(counts)) {
      continue;
    }
    scopes[name] = {
      targets: count(counts.targets),
      flagged: count(counts.flagged),
      review: count(counts.review),
      failed: count(counts.failed),
    };
  }
  return scopes;
}

function skillsFrom(document: unknown): Skills {
  const source = isObject(document) ? document : {};
  const running = isObject(source.running)
    ? { done: count(source.running.done), total: count(source.running.total) }
    : null;
  const counts: Record<string, number> = {};
  if (isObject(source.counts)) {
    for (const [name, value] of Object.entries(source.counts)) {
      counts[name] = count(value);
    }
  }
  return {
    state: stateOf(document, "unavailable"),
    generated_at: maybeCount(source.generated_at),
    counts,
    scopes: skillScopes(source.scopes),
    items: skillItems(source.items),
    new: skillItems(source.new),
    // A running scan without a total has no denominator to report.
    running: running && running.total > 0 ? running : null,
    report_command: maybeText(source.report_command),
    errors: errorsOf(document),
  };
}

/**
 * The figures and the words a session document may carry, by the name the pane
 * draws them under.
 *
 * The two lists are the shape of the reader's document, and they are here rather
 * than beside each field's use so that a field the reader stops sending stops
 * being read: a map written out twice drifts, and the half that drifts draws a
 * figure under a name nothing produces.
 */
const NUMBER_FIELDS: string[] = [
  "costUsd", "providerCostUsd", "durationMs", "apiDurationMs", "linesAdded", "linesRemoved", "inputTokens",
  "outputTokens", "remainingPercent", "windowSize", "cacheReadTokens", "cacheCreationTokens",
  "fiveHourUsedPercent", "fiveHourResetsAt", "sevenDayUsedPercent", "weekResetsAt",
  "spendUsedPercent", "spendWindowUsd", "spendWindowFiles", "spendWindowSkipped",
];
const TEXT_FIELDS: string[] = [
  "sessionId", "sessionName", "cwd", "version", "model", "modelName", "outputStyle",
  "costSource",
];

function worktreesFrom(document: unknown): Worktrees {
  const source = isObject(document) ? document : {};
  const worktrees: Worktree[] = list(source.worktrees).filter(isObject).map((entry) => {
    const named = typeof entry.state === "string" && WORKTREE_STATES.has(entry.state as Worktree["state"])
      ? entry.state as Worktree["state"]
      : "unknown";
    // Anything but a boolean is a fact nobody could tell.
    const merged = typeof entry.merged === "boolean" ? entry.merged : null;
    const archived = typeof entry.archived === "boolean" ? entry.archived : null;
    const held = typeof entry.held === "boolean" ? entry.held : null;
    const claimed = believed(named, merged, archived, held) ? named : "unknown";
    return {
      ...(maybeText(entry.id) ? { id: text(entry.id) } : {}),
      ...(maybeText(entry.merge_evidence) ? { merge_evidence: text(entry.merge_evidence) } : {}),
      ...(maybeText(entry.project_id) ? { project_id: text(entry.project_id) } : {}),
      name: text(entry.name, "unnamed"),
      path: text(entry.path),
      project: maybeText(entry.project) ?? undefined,
      project_root: maybeText(entry.project_root) ?? undefined,
      branch: text(entry.branch),
      state: claimed,
      merged,
      archived,
      held,
      error: maybeText(entry.error) ?? undefined,
      cleanup_command: text(entry.cleanup_command),
      cleanup_note: maybeText(entry.cleanup_note) ?? undefined,
      change_state: maybeText(entry.change_state),
      change_owner: maybeText(entry.change_owner),
      change_updated_at: maybeCount(entry.change_updated_at),
      checked_at: maybeCount(entry.checked_at) ?? undefined,
      recheck_error: maybeText(entry.recheck_error) ?? undefined,
    };
  });
  return {
    state: stateOf(document, "unavailable"),
    worktrees,
    errors: errorsOf(document),
  };
}

/**
 * The machine's own figures, read as untrusted input like every other document.
 *
 * Each figure is kept only as a number a meter can draw: a percentage inside
 * nought to a hundred, a non-negative byte count, and the three run-queue
 * averages when all three are there. A document naming figures that are none of
 * those draws no meter rather than a bar at an invented place.
 */
function loadSystemFrom(value: unknown): LoadSystem | null {
  if (!isObject(value)) {
    return null;
  }
  const percent = sourcePercent(value.cpuPercent);
  const averages = list(value.loadAverage).map(maybeCount);
  const used = wholeCount(value.memoryUsedBytes);
  const total = wholeCount(value.memoryTotalBytes);
  const average = averages.length === 3 && averages.every((entry) => entry !== null && entry >= 0)
    ? averages as number[] : null;
  const memory = used !== null && total !== null && total > 0 && used <= total ? { used, total } : null;
  if (percent === null && average === null && memory === null) {
    return null;
  }
  return {
    cpuPercent: percent,
    loadAverage: average,
    memoryUsedBytes: memory === null ? null : memory.used,
    memoryTotalBytes: memory === null ? null : memory.total,
  };
}

/** A percentage a meter can draw, or null for anything else. */
function sourcePercent(value: unknown): number | null {
  const percent = maybeCount(value);
  return percent === null || percent < 0 || percent > 100 ? null : percent;
}

/**
 * The processes under load, each kept only with the four figures a row draws.
 *
 * A process missing its pid, its command or one of its measurements is dropped
 * rather than drawn with a nought: a process at 0% CPU is a process this layer
 * measured, and one the listing did not describe is not. A project is kept only
 * as a non-empty name, with its root when the reader carried one.
 */
function loadFrom(document: unknown): Load {
  const source = isObject(document) ? document : {};
  const processes: LoadProcess[] = [];
  for (const entry of list(source.processes)) {
    if (!isObject(entry) || typeof entry.command !== "string" || !entry.command) {
      continue;
    }
    const pid = wholeCount(entry.pid);
    const cpu = maybeCount(entry.cpu_percent);
    const memory = maybeCount(entry.memory_bytes);
    const elapsed = maybeCount(entry.elapsed_seconds);
    if (pid === null || pid <= 0 || cpu === null || cpu < 0 || memory === null
        || memory < 0 || elapsed === null || elapsed < 0) {
      continue;
    }
    const project = maybeText(entry.project);
    const root = maybeText(entry.project_root);
    processes.push({
      pid,
      command: entry.command,
      cpu_percent: cpu,
      memory_bytes: memory,
      elapsed_seconds: elapsed,
      ...(project ? { project } : {}),
      ...(project && root ? { project_root: root } : {}),
    });
  }
  return {
    state: stateOf(document, "unavailable"),
    sampled_at: maybeCount(source.sampled_at),
    total: wholeCount(source.total) ?? 0,
    system: loadSystemFrom(source.system),
    processes,
    errors: errorsOf(document),
  };
}

/** A flag the reader published, kept only when it is a boolean. */
function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** A non-negative number the reader published, kept only when it is one. */
function seconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** The watchdog's classification of one held slot, or null when it sent none we know. */
function pacerLiveness(value: unknown): PacerLiveness | null {
  if (!isObject(value)) {
    return null;
  }
  const state = maybeText(value.state);
  if (state !== "finished" && state !== "healthy" && state !== "suspect" && state !== "wedge") {
    return null;
  }
  return { state, reason: maybeText(value.reason),
           ageSeconds: seconds(value.ageSeconds), unchangedSeconds: seconds(value.unchangedSeconds) };
}

function pacerSlot(value: unknown): PacerSlot | null {
  if (!isObject(value) || typeof value.busy !== "boolean" || wholeCount(value.slot) === null) {
    return null;
  }
  const liveness = pacerLiveness(value.liveness);
  return { slot: wholeCount(value.slot) as number, busy: value.busy,
           pid: wholeCount(value.pid), repo: maybeText(value.repo),
           name: maybeText(value.name), project: maybeText(value.project),
           startedAt: seconds(value.startedAt),
           ...(liveness === null ? {} : { liveness }) };
}

function pacerWaiter(value: unknown): PacerWaiter | null {
  if (!isObject(value) || seconds(value.since) === null) {
    return null;
  }
  return { pid: wholeCount(value.pid), repo: maybeText(value.repo),
           since: seconds(value.since) as number };
}

function pacerRun(value: unknown): PacerRun | null {
  if (!isObject(value) || seconds(value.at) === null || typeof value.exit !== "number"
      || !Number.isInteger(value.exit)) {
    return null;
  }
  return { at: seconds(value.at) as number, repo: maybeText(value.repo),
           waitSeconds: seconds(value.waitSeconds), runSeconds: seconds(value.runSeconds),
           exit: value.exit, slot: wholeCount(value.slot), mode: maybeText(value.mode),
           reason: maybeText(value.reason) };
}

/** Kept entries of a list the reader sent, or null when it sent none. */
function keptOrNull<T>(value: unknown, keep: (entry: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return value.map(keep).filter((entry): entry is T => entry !== null);
}

/** One process pacer found running outside its slots, checked field by field. */
function pacerOutside(value: unknown): PacerOutside | null {
  if (!isObject(value)) {
    return null;
  }
  return { pid: wholeCount(value.pid), pattern: maybeText(value.pattern),
           cpu: seconds(value.cpu), rssKb: wholeCount(value.rssKb) };
}

/**
 * Pacer's run slots, read as untrusted input.
 *
 * Waiting callers and recent runs stay null when the reader sent no list: the
 * first pacer does not record them, and drawing that as an empty list would
 * say nobody waits when nobody counted.
 */
function pacerFrom(document: unknown): Pacer {
  const source = isObject(document) ? document : {};
  return {
    state: stateOf(document, "disabled"),
    enabled: flag(source.enabled),
    switchSource: maybeText(source.switchSource),
    reason: maybeText(source.reason),
    version: wholeCount(source.version),
    slotCount: wholeCount(source.slotCount),
    workersPerRun: wholeCount(source.workersPerRun),
    qos: maybeText(source.qos),
    // A nice value is signed: a negative one raises priority and is read as it was sent.
    nice: typeof source.nice === "number" && Number.isInteger(source.nice) ? source.nice : null,
    slots: list(source.slots).map(pacerSlot).filter((slot): slot is PacerSlot => slot !== null),
    waiting: keptOrNull(source.waiting, pacerWaiter),
    recent: keptOrNull(source.recent, pacerRun),
    outside: keptOrNull(source.outside, pacerOutside),
    outsideCount: wholeCount(source.outsideCount),
    outsideCpu: seconds(source.outsideCpu),
    outsideRssKb: wholeCount(source.outsideRssKb),
    errors: errorsOf(document),
  };
}

/**
 * This session at API list price, grouped by provider, model and role.
 *
 * The card is built in session.ts from the reader's untrusted document: a
 * bucket the document did not carry is left out of the sum rather than counted
 * as nought, and the total every share is drawn against is the same total the
 * pane prints, so a bar and its figure cannot disagree.
 */

/**
 * This session's figures, read as untrusted input like every other document.
 *
 * A figure the payload did not carry is left out rather than set to zero, and
 * `absent` is what says which: the pane draws "not reported" from the absence
 * and never from a nought, because a session reported as having spent nothing
 * and one nobody measured are different claims.
 */
/**
 * The account windows the reader reported, or nothing when it reported none.
 *
 * A window is kept only when it names itself; a figure it did not report is
 * left absent rather than defaulted, because the pane draws a missing
 * percentage as no figure and a zero as none left.
 */
function limitsFrom(value: unknown): ProviderLimits | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const read = value as Record<string, unknown>;
  const windows: ProviderWindow[] = [];
  for (const entry of list(read.windows)) {
    if (!isObject(entry) || typeof entry.name !== "string" || !entry.name) {
      continue;
    }
    const window: ProviderWindow = { name: entry.name };
    const minutes = maybeCount(entry.windowMinutes);
    const used = maybeCount(entry.usedPercent);
    const resets = maybeCount(entry.resetsAt);
    if (minutes !== null) {
      window.windowMinutes = minutes;
    }
    if (used !== null) {
      window.usedPercent = used;
    }
    if (resets !== null) {
      window.resetsAt = resets;
    }
    windows.push(window);
  }
  const limits: ProviderLimits = { state: stateOf(value, "unavailable"), windows,
                                   errors: errorsOf(value) };
  const provider = maybeText(read.provider);
  const source = maybeText(read.source);
  const credits = maybeCount(read.credits);
  if (provider !== null) {
    limits.provider = provider;
  }
  if (source !== null) {
    limits.source = source;
  }
  if (credits !== null) {
    limits.credits = credits;
  }
  return limits;
}

function sessionFrom(document: unknown): SessionFigures {
  const source = isObject(document) ? document : {};
  const numbers = NUMBER_FIELDS.map((name) => [name, maybeCount(source[name])] as const)
    .filter((entry): entry is readonly [string, number] => entry[1] !== null);
  const words = TEXT_FIELDS.map((name) => [name, maybeText(source[name])] as const)
    .filter((entry): entry is readonly [string, string] => entry[1] !== null);
  const parameters: Record<string, string> = {};
  if (isObject(source.parameters)) {
    for (const [key, value] of Object.entries(source.parameters)) {
      if (typeof value === "string" || typeof value === "number") {
        parameters[key] = String(value);
      }
    }
  }
  return {
    state: stateOf(document, "unavailable"),
    absent: list(source.absent).filter((name): name is string => typeof name === "string"),
    ...Object.fromEntries(numbers),
    ...Object.fromEntries(words),
    ...(isObject(source.sessionUsage) ? { usageCard: usageCard(source.sessionUsage) ?? undefined } : {}),
    ...(isObject(source.limits) ? { limits: limitsFrom(source.limits) } : {}),
    parameters,
    errors: errorsOf(document),
  } as SessionFigures;
}

/**
 * One snapshot from the six documents a read produced.
 *
 * The clock the ages are read against is the reading's own, from its stamp or
 * from the moment the caller read it, rather than the moment of the paint: a
 * pane can open on a reading the last session left.
 */
/** A whole, non-negative figure, or null: a bar is never drawn from anything else. */
function wholeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function customRows(value: unknown): CustomRow[] {
  const rows: CustomRow[] = [];
  for (const entry of list(value)) {
    if (!isObject(entry) || typeof entry.title !== "string" || !entry.title) {
      continue;
    }
    rows.push({
      title: entry.title,
      state: maybeText(entry.state),
      detail: maybeText(entry.detail),
      slot: maybeText(entry.slot),
      done: wholeCount(entry.done),
      total: wholeCount(entry.total),
      failed: wholeCount(entry.failed),
    });
  }
  return rows;
}

/**
 * One declared section. A section that arrives as something other than an
 * object is one whose reading went wrong, so it keeps its place as failed.
 */
function customSection(key: string, value: unknown): CustomSection {
  const body = isObject(value) ? value : {};
  return {
    state: isObject(value) ? stateOf(value, "failed") : "failed",
    title: typeof body.title === "string" && body.title ? body.title : key,
    legend: typeof body.legend === "string" && body.legend ? body.legend : null,
    visible: body.visible !== false,
    collapsed: body.collapsed === true,
    hideWhenEmpty: body.hideWhenEmpty === true,
    ...(typeof body.maxRows === "number" && Number.isInteger(body.maxRows) && body.maxRows >= 1
      ? { maxRows: body.maxRows } : {}),
    summary: maybeText(body.summary),
    rows: customRows(body.rows),
    printed: count(body.printed),
    errors: errorsOf(value),
  };
}

/**
 * The sections a person added. A reading from before they existed carries no
 * document, and that is a switched-off source rather than a failed one.
 */
function customFrom(document: unknown): Custom {
  const sections: Record<string, CustomSection> = {};
  const declared = isObject(document) && isObject(document.sections) ? document.sections : {};
  for (const [key, value] of Object.entries(declared)) {
    sections[key] = customSection(key, value);
  }
  return { state: stateOf(document, "disabled"), sections, errors: errorsOf(document) };
}

function zoneCode(value: unknown): "P" | "V" | "R" | null {
  return value === "P" || value === "V" || value === "R" ? value : null;
}

function contextZoneFrom(value: unknown): ContextZone {
  const source = isObject(value) ? value : {};
  return {
    tokens: wholeCount(source.tokens) ?? 0,
    percent: sourcePercent(source.percent) ?? 0,
    items: wholeCount(source.items) ?? 0,
    codes: list(source.codes).filter((entry): entry is string => typeof entry === "string"),
  };
}

function contextValleyFrom(value: unknown): ContextValleyZone {
  const base = contextZoneFrom(value);
  const source = isObject(value) ? value : {};
  return {
    ...base,
    drifted_rules: wholeCount(source.drifted_rules) ?? 0,
    drifted_skills: wholeCount(source.drifted_skills) ?? 0,
    drifted_hooks: wholeCount(source.drifted_hooks) ?? 0,
  };
}

function contextZonesFrom(value: unknown): ContextZones {
  const source = isObject(value) ? value : {};
  return {
    primacy: contextZoneFrom(source.primacy),
    valley: contextValleyFrom(source.valley),
    recency: contextZoneFrom(source.recency),
  };
}

function contextItemsFrom(value: unknown): ContextItem[] {
  const items: ContextItem[] = [];
  for (const entry of list(value)) {
    if (!isObject(entry) || typeof entry.name !== "string" || !entry.name) {
      continue;
    }
    const zone = zoneCode(entry.zone) ?? "R";
    items.push({
      key: text(entry.key, entry.name),
      name: entry.name,
      path: maybeText(entry.path),
      tokens: wholeCount(entry.tokens) ?? 0,
      percent: sourcePercent(entry.percent) ?? 0,
      zone,
      pos_pct: sourcePercent(entry.pos_pct) ?? 0,
      turn: wholeCount(entry.turn) ?? 0,
      drifted: entry.drifted === true,
      hits: wholeCount(entry.hits) ?? 1,
    });
  }
  return items;
}

function contextCategoriesFrom(value: unknown): ContextCategory[] {
  const categories: ContextCategory[] = [];
  for (const entry of list(value)) {
    if (!isObject(entry) || typeof entry.id !== "string" || !entry.id
        || typeof entry.label !== "string" || !entry.label) {
      continue;
    }
    const items = contextItemsFrom(entry.items);
    const totalCount = wholeCount(entry.count) ?? items.length;
    categories.push({
      id: entry.id,
      label: entry.label,
      count: totalCount,
      count_label: text(entry.count_label, String(totalCount)),
      tokens: wholeCount(entry.tokens) ?? 0,
      percent: sourcePercent(entry.percent) ?? 0,
      zones: list(entry.zones).map(zoneCode).filter((z): z is "P" | "V" | "R" => z !== null),
      drifted_count: wholeCount(entry.drifted_count) ?? 0,
      items,
      more: wholeCount(entry.more) ?? 0,
    });
  }
  return categories;
}

function contextDriftedFrom(value: unknown): ContextDriftItem[] {
  const drifted: ContextDriftItem[] = [];
  for (const entry of list(value)) {
    if (!isObject(entry) || typeof entry.name !== "string" || !entry.name) {
      continue;
    }
    drifted.push({
      category: text(entry.category, "rules"),
      name: entry.name,
      path: maybeText(entry.path),
      pos_pct: sourcePercent(entry.pos_pct) ?? 0,
      turn: wholeCount(entry.turn) ?? 0,
      tokens: wholeCount(entry.tokens) ?? 0,
    });
  }
  return drifted;
}

function rotZoneFrom(value: unknown): ContextRotZone | null | undefined {
  if (value === null) {
    return null;
  }
  return value === "SAFE" || value === "DRIFT" || value === "DECAY" || value === "CRIT"
    ? value : undefined;
}

function nextZoneFrom(value: unknown): "DRIFT" | "DECAY" | "CRIT" | null | undefined {
  if (value === null) {
    return null;
  }
  return value === "DRIFT" || value === "DECAY" || value === "CRIT" ? value : undefined;
}

function sessionAgeSeverityFrom(value: unknown): SessionAgeSeverity | undefined {
  return value === "ok" || value === "warn" || value === "critical" ? value : undefined;
}

/**
 * Live Session Context breakdown, read as untrusted input like every other document.
 *
 * Missing token figures remain null rather than zero so a reading with no
 * provider usage or no context window never claims 0% usage. Older readings
 * that predate this document fall back to `empty` rather than failing the pane.
 */
function contextFrom(document: unknown): SessionContext {
  const source = isObject(document) ? document : {};
  const windowSize = wholeCount(source.window_size);
  const turns = wholeCount(source.turns) ?? 0;
  const rawTotalTurns = wholeCount(source.total_turns);
  const totalTurns = rawTotalTurns !== null ? Math.max(turns, rawTotalTurns) : null;
  const transcriptBytes = wholeCount(source.transcript_bytes);
  const sessionAgeSeverity = sessionAgeSeverityFrom(source.session_age_severity);
  const sessionAgeReason = typeof source.session_age_reason === "string"
    ? source.session_age_reason : undefined;
  const rotLevel = source.rot_level === "error" || source.rot_level === "warning"
    ? source.rot_level : "ok";
  const rotZone = rotZoneFrom(source.rot_zone);
  const recallPct = sourcePercent(source.recall_pct);
  const primacyTokens = wholeCount(source.primacy_tokens);
  const valleyTokens = wholeCount(source.valley_tokens);
  const recencyTokens = wholeCount(source.recency_tokens);
  const nextZone = nextZoneFrom(source.next_zone);
  const nextDelta = wholeCount(source.next_delta);
  const valleyGrowth = wholeCount(source.valley_growth);
  const turnsToNext = wholeCount(source.turns_to_next);
  const cacheHitPct = sourcePercent(source.cache_hit_pct);
  const preCompactTokens = wholeCount(source.pre_compact_tokens);
  return {
    state: stateOf(document, "empty"),
    harness: text(source.harness, "claude"),
    session_id: text(source.session_id),
    active_tokens: wholeCount(source.active_tokens),
    window_size: windowSize !== null && windowSize > 0 ? windowSize : null,
    used_percent: sourcePercent(source.used_percent),
    tokens_exact: source.tokens_exact === true,
    turns,
    ...(totalTurns !== null ? { total_turns: totalTurns } : {}),
    compactions: wholeCount(source.compactions) ?? 0,
    ...(transcriptBytes !== null ? { transcript_bytes: transcriptBytes } : {}),
    ...(sessionAgeSeverity !== undefined ? { session_age_severity: sessionAgeSeverity } : {}),
    ...(sessionAgeReason !== undefined ? { session_age_reason: sessionAgeReason } : {}),
    overhead_tokens: wholeCount(source.overhead_tokens) ?? 0,
    overhead_percent: sourcePercent(source.overhead_percent) ?? 0,
    chat_tokens: wholeCount(source.chat_tokens) ?? 0,
    chat_percent: sourcePercent(source.chat_percent) ?? 0,
    rot_score: sourcePercent(source.rot_score) ?? 0,
    rot_level: rotLevel,
    ...(rotZone !== undefined ? { rot_zone: rotZone } : {}),
    ...(source.recall_pct !== undefined ? { recall_pct: recallPct } : {}),
    ...(primacyTokens !== null ? { primacy_tokens: primacyTokens } : {}),
    ...(valleyTokens !== null ? { valley_tokens: valleyTokens } : {}),
    ...(recencyTokens !== null ? { recency_tokens: recencyTokens } : {}),
    ...(nextZone !== undefined ? { next_zone: nextZone } : {}),
    ...(source.next_delta !== undefined ? { next_delta: nextDelta } : {}),
    ...(valleyGrowth !== null ? { valley_growth: valleyGrowth } : {}),
    ...(source.turns_to_next !== undefined ? { turns_to_next: turnsToNext } : {}),
    ...(source.cache_hit_pct !== undefined ? { cache_hit_pct: cacheHitPct } : {}),
    ...(source.warm !== undefined ? { warm: flag(source.warm) } : {}),
    ...(typeof source.just_compacted === "boolean" ? { just_compacted: source.just_compacted } : {}),
    ...(preCompactTokens !== null ? { pre_compact_tokens: preCompactTokens } : {}),
    zones: contextZonesFrom(source.zones),
    drifted: contextDriftedFrom(source.drifted),
    categories: contextCategoriesFrom(source.categories),
    errors: errorsOf(document),
  };
}

export function snapshotFrom(documents: ReaderDocuments, generatedAt: number): Snapshot {
  return {
    generated_at: readingClock(documents, generatedAt),
    roster: rosterFrom(documents.roster),
    session: sessionFrom(documents.session),
    prs: pullRequestsFrom(documents.prs),
    context: contextFrom(documents.context),
    skills: skillsFrom(documents.skills),
    worktrees: worktreesFrom(documents.worktrees),
    load: loadFrom(documents.load),
    custom: customFrom(documents.custom),
    ...(documents.disk !== undefined ? { disk: customSection("disk", documents.disk) } : {}),
    pacer: pacerFrom(documents.pacer),
  };
}
