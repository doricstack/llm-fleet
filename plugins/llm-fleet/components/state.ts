/**
 * What the readers produce, as the pane reads it.
 *
 * These types describe the JSON the readers emit. They are declared here rather
 * than generated from the Python side so the view layer has one readable
 * contract, and a field name that drifts shows up as a type error in this
 * repository instead of as a blank row on screen.
 */

import type { UsageCard } from "./session.js";

export type SourceState = "disabled" | "unconfigured" | "unavailable" | "ready" | "paused";
export type ReaderState = SourceState | "empty" | "failed" | "stale";

export type ReaderError = {
  source: string;
  reason: string;
};

/** One rate-limit window a provider reported, as the reader wrote it. */
export type ProviderWindow = {
  name: string;
  windowMinutes?: number;
  usedPercent?: number;
  resetsAt?: number;
};

/**
 * The account's rate-limit windows, from the one evidence the reader chose.
 *
 * `source` names that evidence, because a figure drawn without it leaves the
 * person unable to tell this session's own report from a file written for the
 * whole account. A state other than `ready` carries the reason it failed in
 * `errors`, and no window: an unread account is not an account with nothing left.
 */
export type ProviderLimits = {
  state: ReaderState;
  provider?: string;
  source?: string;
  windows?: ProviderWindow[];
  credits?: number;
  errors?: ReaderError[];
};

export type FanEntry = {
  kind: string;
  label: string;
  startedAt?: number;
  doneAt?: number;
};

/**
 * What one session's own records say it has spent, and where it stands.
 *
 * Read from the session's own transcript, the subagent transcripts beside it and
 * the session's task list. A figure the records did not carry is absent rather
 * than nought, and `lowerBound` says the totals come from a transcript too long
 * to read whole, or from a subagent transcript nobody could read, so they are
 * less than the session spent, never more. `reason` names which.
 */
/** What a model was priced from, and when its card was read, in epoch seconds. */
export type RateAccount = {
  state: "live" | "cached" | "table";
  checkedAt: number | null;
  reason?: string;
};

/**
 * One model a session ran: its turns, and their cost at that model's own rate,
 * or null when no rate prices it. `model` is null for turns no record named.
 */
export type ModelSpend = {
  model: string | null;
  turns: number;
  costUsd: number | null;
  rates?: RateAccount;
};

export type AgentFigures = {
  state: ReaderState | "unavailable";
  reason?: string;
  title?: string | null;
  model?: string | null;
  effort?: string | null;
  turns?: number;
  contextTokens?: number;
  contextWindow?: number;
  tokens?: { input: number; cacheWrite: number; cacheRead: number; output: number };
  costUsd?: number;
  /**
   * "host" is the cost the host recorded and that covers the whole session;
   * "estimate" is usage at configured rates; "floor" is the larger of a host
   * record that covers part of the session and the estimate.
   */
  costSource?: "host" | "estimate" | "floor";
  /**
   * Where the model's rates came from: its provider's card read within the
   * allowed age, a card kept from an earlier read whose page failed since, or
   * the shipped table. Absent when the read carried no account.
   */
  rates?: RateAccount;
  /** Each model the session and its subagents ran, dearest first. */
  models?: ModelSpend[];
  lowerBound?: boolean;
  /** The session's first turn, when the transcript was read from its start. */
  firstActivity?: number | null;
  lastActivity?: number | null;
  /** The session's own task list: the only plan a step count may be drawn from. */
  steps?: { done: number; total: number; phase: string | null } | null;
  /** Its working and idle stretches over the window, oldest first; null when not read. */
  timeline?: TimelineSegment[] | null;
};

export type Job = {
  id: string;
  name: string;
  state: string;
  cwd: string;
  /** The project the job's folder belongs to, when the reader could read it. */
  project?: string | null;
  started_at: number | null;
  provider: string;
  label: string;
  /** The full session identifier a reply goes to, when the registry gave one. */
  session_id?: string | null;
  /** What a waiting job asks, and the reply it suggests, already printable. */
  needs?: string | null;
  suggested_reply?: string | null;
  suggested_reply_display?: string | null;
  /**
   * The SHA-256 of the whole question, as the reader read it: `needs` is cut to
   * fit a row, and a reply is remembered by, and sent only to, this question.
   */
  needs_hash?: string | null;
  /**
   * Where a reply to this question stands on this machine, as the helper's marker
   * records it: on its way since `at`, or sent. None when no pane has sent one.
   */
  reply?: JobReply | null;
  /** A working job mid-turn or between turns, when the registry says. */
  activity?: "busy" | "idle" | null;
  /** The registry's explanation of a failed job, when present. */
  reason?: string | null;
  detail?: string | null;
  fan?: FanEntry[];
  /** When the job entered its state, as far as any read has seen. */
  since?: number | null;
  /**
   * The line that opens the job in a terminal, quoted for a POSIX shell, as the
   * reader built it from the provider's home; absent from older readings.
   */
  attach_command?: string | null;
  /** The card's figures, when the agents source is on. */
  agent?: AgentFigures;
};

export type JobReply = { state: "pending" | "sent"; at: number }
  /** A record there that does not read; `id` names that very file when the reading says. */
  | { state: "unreadable"; at: null; id: string | null };

export type Roster = {
  state: ReaderState;
  jobs: Job[];
  interactive: Record<string, number>;
  errors: ReaderError[];
  providers: Record<string, { state: SourceState; reason: string | null }>;
  sources: { jobs: ReaderState; interactive: ReaderState };
  /**
   * What the roster's sessions spent per bucket of the window, oldest first.
   * Null where no provider answered with the agent source on: a row of zeros
   * from a roster nobody read would be a claim. Absent from older readings.
   */
  spend_series?: SpendSeries | null;
};

/**
 * Spend over a window, one figure per bucket, as the reader summed it.
 *
 * `complete` is false when a figure the series should hold could be missing, so
 * its total is a floor; `sessions` is how many cards it sums.
 */
export type SpendSeries = {
  bucket_minutes: number;
  buckets: number[];
  total: number;
  complete: boolean;
  sessions: number | null;
};

/** One stretch of a session's recent work, in epoch seconds: working or idle. */
export type TimelineSegment = { start: number; end: number; state: string };

/** One check run on a pull request, as the reader states it: pass, fail or pending. */
export type CheckRun = { name: string; state: string };

/**
 * This session's own figures, as the renderer last recorded them.
 *
 * Every field is optional but `absent` names each one the payload did not carry:
 * a session whose context window nobody reported is not a session at 0% of one,
 * and the only way the pane can tell those apart is if this layer keeps them
 * apart rather than filling them in.
 */
export type SessionFigures = {
  state: ReaderState;
  /** This session at API list price, provider by provider, from the reader's document. */
  usageCard?: UsageCard;
  /** The account windows the reader found: this session's provider, and no other. */
  limits?: ProviderLimits;
  absent: string[];
  costUsd?: number;
  /** A routed session's spend, priced by the status line from its transcript. */
  providerCostUsd?: number;
  /** Where the cost came from: the provider's own pricing, or the host's table. */
  costSource?: "provider" | "host" | "estimate";
  /** What every routed session spent inside the configured window, priced from the status line's files. */
  spendWindowUsd?: number;
  /** How many files contributed to the window spend. */
  spendWindowFiles?: number;
  /** How many files inside the window could not be read or priced. */
  spendWindowSkipped?: number;
  durationMs?: number;
  apiDurationMs?: number;
  linesAdded?: number;
  linesRemoved?: number;
  inputTokens?: number;
  outputTokens?: number;
  remainingPercent?: number;
  windowSize?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  fiveHourUsedPercent?: number;
  fiveHourResetsAt?: number;
  sevenDayUsedPercent?: number;
  weekResetsAt?: number;
  spendUsedPercent?: number;
  sessionId?: string;
  sessionName?: string;
  cwd?: string;
  version?: string;
  model?: string;
  modelName?: string;
  outputStyle?: string;
  parameters: Record<string, string>;
  errors: ReaderError[];
};
export type PullRequest = {
  repo: string;
  repo_display?: string;
  /** Absent when the command did not report one: a row shows no number rather than a zero. */
  number: number | null;
  title: string;
  branch: string;
  head: string;
  is_draft: boolean;
  checks: "pass" | "fail" | "pending" | "none";
  /** Each check by name, capped by the reader, failing ones kept first; absent from older readings. */
  check_runs?: CheckRun[];
  /** How many checks the cap left out of `check_runs`. */
  check_runs_more?: number;
  /** When the pull request was opened, in epoch seconds; null when not stated. */
  opened_at?: number | null;
  /**
   * True when the person's own search found this repository rather than the
   * configuration naming it. The owner is then the same on every such row, so
   * the pane draws the project alone and keeps the width for the name that
   * varies. Absent from a reading made before this was carried.
   */
  mine?: boolean;
};

export type PullRequests = {
  state: ReaderState;
  prs: PullRequest[];
  errors: ReaderError[];
};

export type SkillItem = {
  name: string;
  /** The folder, home-relative. */
  target: string;
  verdict: string;
  score: number | null;
  hash: string;
  /** Whose skill it is in: own, builtin, synced or installed; absent from older readings. */
  scope?: string;
  /** The worst finding as one line, empty when there is none. */
  issue: string;
};

/** What one scope of the scan holds, by verdict. */
export type SkillScope = {
  targets: number;
  flagged: number;
  review: number;
  failed: number;
};

export type Skills = {
  state: ReaderState;
  generated_at: number | null;
  counts: Record<string, number>;
  /**
   * The scan's findings by whose skill they are in, from the rows it wrote
   * rather than from the rows a reader kept; absent from an older reading.
   */
  scopes?: Record<string, SkillScope>;
  items: SkillItem[];
  new: SkillItem[];
  running: { done: number; total: number } | null;
  /** The line that prints every finding, as configured; null when none is. */
  report_command?: string | null;
  errors: ReaderError[];
};

export type Worktree = {
  /** Opaque identities survive collisions between masked display paths. */
  id?: string;
  project_id?: string;
  merge_evidence?: string;
  name: string;
  path: string;
  /** The project this worktree belongs to, as git names it; absent when git could not say. */
  project?: string;
  /** That project's root, carried to the hover card; absent with `project`. */
  project_root?: string;
  branch: string;
  state: "merged" | "held" | "active" | "unknown" | "preserved";
  /**
   * Whether the branch is in the base ref; null when that could not be told, as
   * for a cut-off probe or a comparison git failed. An unknown is never drawn as
   * merged or as not merged, and never offered for cleanup.
   */
  merged: boolean | null;
  /** Whether an archive ref keeps the branch; null when the lookup failed. */
  archived: boolean | null;
  /** Whether a live process has the folder open; null when that could not be checked. */
  held: boolean | null;
  error?: string;
  cleanup_command: string;
  /** Why no cleanup command is offered, when the reader refused to build one. */
  cleanup_note?: string;
  change_state?: string | null;
  change_owner?: string | null;
  change_updated_at?: number | null;
  /** When this row was last read successfully, kept across a failed recheck. */
  checked_at?: number;
  recheck_error?: string;
};

export type Worktrees = {
  state: ReaderState;
  worktrees: Worktree[];
  errors: ReaderError[];
};

/**
 * One process under load, as the platform's process table reported it.
 *
 * `cpu_percent` is the platform's own reading for the moment it was sampled,
 * never an average this layer computed. `project` is absent when nobody could
 * read the process's working directory, which is a fact about the read rather
 * than a process that belongs to no project.
 */
export type LoadProcess = {
  pid: number;
  command: string;
  cpu_percent: number;
  memory_bytes: number;
  elapsed_seconds: number;
  project?: string;
  project_root?: string;
  owner?: string;
};

/**
 * What the whole machine is doing, as the platform stated it.
 *
 * A figure the platform does not state is null, never a nought: a machine
 * nobody measured and an idle one are different answers, and the pane draws a
 * figure only where there is one.
 */
export type LoadSystem = {
  /** How much of every core was busy when the platform sampled it. */
  cpuPercent: number | null;
  /** The one, five and fifteen minute run-queue averages; Windows states none. */
  loadAverage: number[] | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
};

export type Load = {
  state: ReaderState;
  /** When the process table was sampled, in epoch seconds. */
  sampled_at: number | null;
  /** How many processes the machine reported, which is what the drawn ones were chosen from. */
  total: number;
  /** The machine's own figures; absent on a platform that states none. */
  system: LoadSystem | null;
  processes: LoadProcess[];
  errors: ReaderError[];
};

/** How pacer's watchdog classified a held slot. */
export type PacerLiveness = {
  /** finished, healthy, suspect or wedge, as the watchdog named it. */
  state: "finished" | "healthy" | "suspect" | "wedge";
  /** Why it classified the slot so, in its own words, when it gave any. */
  reason: string | null;
  /** How long the holder's run has been on this slot. */
  ageSeconds: number | null;
  /** How long the same suspect condition has stood, which is what makes it a wedge. */
  unchangedSeconds: number | null;
};

/** One of pacer's machine-wide run slots. */
export type PacerSlot = {
  slot: number;
  /** The lock decides this, so a busy slot may name nobody. */
  busy: boolean;
  pid: number | null;
  repo: string | null;
  /** What pacer calls this slot, such as "Long (reserved)"; null before it named one. */
  name?: string | null;
  /** The project the run's folder belongs to, when the reader could read it. */
  project?: string | null;
  /** Epoch seconds the holder took the slot, when it said. */
  startedAt: number | null;
  /**
   * The watchdog's reading of this held slot. Absent when the watchdog was not
   * asked, could not answer, or is a pacer too old to have one: that is a
   * missing extra, not a slot nobody checked.
   */
  liveness?: PacerLiveness | null;
};

/** A caller blocked on a slot. */
export type PacerWaiter = { pid: number | null; repo: string | null; since: number };

/** A run pacer recorded when it ended. */
export type PacerRun = {
  at: number;
  repo: string | null;
  waitSeconds: number | null;
  runSeconds: number | null;
  exit: number;
  slot: number | null;
  /** on, off, nested, refused, failopen or interrupted, as pacer wrote it. */
  mode: string | null;
  reason: string | null;
};

/** A heavy process running while pacer holds the machine's slots. */
export type PacerOutside = {
  pid: number | null;
  /** The program, as the process table named it; unnamed when pacer could not read it. */
  pattern: string | null;
  /** Percent of one core. */
  cpu: number | null;
  /** Peak resident memory, in kilobytes. */
  rssKb: number | null;
};

/** The machine's run slots, as pacer's own status reports them. */
export type Pacer = {
  state: ReaderState;
  /** Whether pacer is on; absent when nothing was read. */
  enabled: boolean | null;
  /** Where the switch's answer came from: missing, file, corrupt or env. */
  switchSource: string | null;
  reason: string | null;
  version: number | null;
  slotCount: number | null;
  workersPerRun: number | null;
  /** The scheduling class, as pacer's live configuration sets it. */
  qos: string | null;
  /** The nice value, signed: a negative one raises priority. */
  nice: number | null;
  slots: PacerSlot[];
  /** Null when pacer did not report its waiters, which is not nobody waiting. */
  waiting: PacerWaiter[] | null;
  /** Null when pacer did not report its runs. */
  recent: PacerRun[] | null;
  /** Heavy work running without a slot. Null when pacer did not report it. */
  outside: PacerOutside[] | null;
  outsideCount: number | null;
  /** Percent of one core, summed over the processes running outside. */
  outsideCpu: number | null;
  outsideRssKb: number | null;
  errors: ReaderError[];
};

/** One row a custom section's command printed, checked by the reader. */
export type CustomRow = {
  title: string;
  state: string | null;
  detail: string | null;
  slot: string | null;
  /** A bar's parts, both present or both null: the reader never fills one in. */
  done: number | null;
  total: number | null;
  failed: number | null;
};

/** A section a person added, with the settings it was declared with. */
export type CustomSection = {
  state: ReaderState;
  title: string;
  legend: string | null;
  visible: boolean;
  collapsed: boolean;
  hideWhenEmpty: boolean;
  /** The most rows drawn, as the section was declared with; absent from older readings. */
  maxRows?: number;
  summary: string | null;
  rows: CustomRow[];
  /** How many rows the command printed, which can be more than the rows carried. */
  printed: number;
  errors: ReaderError[];
};

export type Custom = {
  state: ReaderState;
  /** By the key the section was declared under, in the order it was declared. */
  sections: Record<string, CustomSection>;
  errors: ReaderError[];
};

/** One attention zone (Primacy or Recency) of the active post-compaction context. */
export type ContextZone = {
  tokens: number;
  percent: number;
  items: number;
  codes: string[];
};

/** The Valley attention zone (20-80%), with counts of guidance items that drifted into it. */
export type ContextValleyZone = ContextZone & {
  drifted_rules: number;
  drifted_skills: number;
  drifted_hooks: number;
};

/** The three LLM attention zones (Primacy 0-20%, Valley 20-80%, Recency 80-100%). */
export type ContextZones = {
  primacy: ContextZone;
  valley: ContextValleyZone;
  recency: ContextZone;
};

/** One context component item inside a category (file, rule, skill, hook, tool, or chat group). */
export type ContextItem = {
  key: string;
  name: string;
  path: string | null;
  tokens: number;
  percent: number;
  zone: "P" | "V" | "R";
  pos_pct: number;
  turn: number;
  drifted: boolean;
  hits: number;
};

/** One of the six top-level Session Context categories. */
export type ContextCategory = {
  id: string;
  label: string;
  count: number;
  count_label: string;
  tokens: number;
  percent: number;
  zones: ("P" | "V" | "R")[];
  drifted_count: number;
  items: ContextItem[];
  more: number;
};

/** One dynamically loaded rule, skill, or hook whose latest position sits in the Valley. */
export type ContextDriftItem = {
  category: string;
  name: string;
  path: string | null;
  pos_pct: number;
  turn: number;
  tokens: number;
};

/** Canonical ROT / attention zone label aligned with statusline_core math. */
export type ContextRotZone = "SAFE" | "DRIFT" | "DECAY" | "CRIT";

/** Session transcript-age advisory level derived from compactions, total turns, and size. */
export type SessionAgeSeverity = "ok" | "warn" | "critical";

/** Live Session Context breakdown across Primacy, Valley (rot), and Recency zones. */
export type SessionContext = {
  state: ReaderState;
  harness: string;
  session_id: string;
  active_tokens: number | null;
  window_size: number | null;
  used_percent: number | null;
  tokens_exact: boolean;
  turns: number;
  total_turns?: number;
  compactions: number;
  transcript_bytes?: number;
  session_age_severity?: SessionAgeSeverity;
  session_age_reason?: string;
  overhead_tokens: number;
  overhead_percent: number;
  chat_tokens: number;
  chat_percent: number;
  rot_score: number;
  rot_level: "ok" | "warning" | "error";
  rot_zone?: ContextRotZone | null;
  recall_pct?: number | null;
  primacy_tokens?: number;
  valley_tokens?: number;
  recency_tokens?: number;
  next_zone?: "DRIFT" | "DECAY" | "CRIT" | null;
  next_delta?: number | null;
  valley_growth?: number;
  turns_to_next?: number | null;
  cache_hit_pct?: number | null;
  warm?: boolean | null;
  just_compacted?: boolean;
  pre_compact_tokens?: number;
  zones: ContextZones;
  drifted: ContextDriftItem[];
  categories: ContextCategory[];
  errors: ReaderError[];
};

/** One actionable health alert shown in the Warnings section. */
export type ActionableWarning = {
  id: string;
  source: string;
  level: "warning" | "error";
  title: string;
  detail: string;
  action_kind: "refresh_drifted" | "compact" | "handoff" | "retry" | "ask";
  action_label: string;
  action_prompt: string;
};

/** Everything the pane reads, as one snapshot. */
export type Snapshot = {
  generated_at: number;
  roster: Roster;
  session: SessionFigures;
  prs: PullRequests;
  context: SessionContext;
  skills: Skills;
  worktrees: Worktrees;
  load: Load;
  custom: Custom;
  /** Built-in cross-platform Disk usage section; absent from older readings. */
  disk?: CustomSection;
  /** Pacer's run slots; absent from a reading taken before they were read. */
  pacer?: Pacer;
};
