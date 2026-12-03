/**
 * This session's figures, from the engine rather than from a file.
 *
 * The session section once read a payload the status line was to write, and on
 * a machine whose status line writes none it was always empty. The engine hands
 * a plugin the same figures directly: what the session has cost, when it began,
 * its context window, its rate-limit windows, and its model. This turns them
 * into the document the section already draws, with every field the engine does
 * not report named as absent rather than drawn as nought.
 */

/** What the engine's usage call answers, as far as this module reads it. */
export type EngineUsage = {
  startedAt?: unknown;
  context?: { tokens?: unknown; window?: unknown; percent?: unknown } | null;
  rateLimits?: unknown;
  cost?: { usd?: unknown } | null;
};

/** The fields the section draws that the engine never reports. */
const NOT_FROM_ENGINE = ["apiDurationMs", "linesAdded", "linesRemoved", "inputTokens",
                         "outputTokens", "cacheReadTokens", "cacheCreationTokens",
                         "outputStyle", "modelName"];

/** Each rate-limit window the engine names, and the fields it fills. */
const WINDOWS: Record<string, { used: string; resets?: string }> = {
  five_hour: { used: "fiveHourUsedPercent", resets: "fiveHourResetsAt" },
  seven_day: { used: "sevenDayUsedPercent", resets: "weekResetsAt" },
  spend_limit: { used: "spendUsedPercent" },
};

/**
 * A money figure, to the cent, and never rounded to a nought.
 *
 * A cost below half a cent is not nothing, and `toFixed(2)` draws it as
 * "$0.00": a session that has spent something, drawn as one that has spent
 * none. Below a cent the figure is stated in the words that carry its size, as
 * the statusline already does for the same case.
 */
export function money(usd: number): string {
  if (usd !== 0 && Math.abs(usd) < 0.01) {
    return "~<$0.01";
  }
  return "$" + usd.toFixed(2);
}

/**
 * The money a session's figures price it at: the reader's own price where it
 * took one, the host's figure otherwise.
 *
 * A routed session is priced from its own transcript, and the host's cost is an
 * Anthropic-table figure that is not that provider's money. Both can reach this
 * layer in one document, so the drawn figure is the reader's whenever it
 * reported a usable one. The pane's Cost tile and the band's chip both name
 * this, so two surfaces cannot state different money for one session.
 */
export function pricedCost(
  figures: { providerCostUsd?: number; costUsd?: number; model?: string } | null | undefined,
): number | undefined {
  const priced = figures?.providerCostUsd;
  if (typeof priced === "number" && Number.isFinite(priced) && priced >= 0) {
    return priced;
  }
  if (/(?:^|[/.:_-])deepseek(?:$|[/.:_-])/i.test(figures?.model ?? "")) {
    return undefined;
  }
  return figures?.costUsd;
}

/** One headline figure of the session section. */
export type SpendTile = { label: string; value: string; color?: "subtle" };

/**
 * The machine-wide spend tile, drawn beside this session's own cost.
 *
 * The figure is what every routed session wrote inside the configured window.
 * A reader that could not price it leaves it out, and the tile says so in the
 * quiet color: a machine nobody could measure is not a machine that spent
 * nothing, and "$0.00" would state the second claim from the first one's data.
 */
export function spendWindowTile(figures: { spendWindowUsd?: unknown }): SpendTile {
  const usd = figures.spendWindowUsd;
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) {
    return { label: "24h routed", value: "not reported", color: "subtle" };
  }
  return { label: "24h routed", value: money(usd) };
}

/** The figures the reader priced across the machine, kept over the engine's document. */
const SPEND_FIELDS = ["spendWindowUsd", "spendWindowFiles", "spendWindowSkipped"] as const;

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** A time the engine wrote as text, in seconds since the epoch, or null. */
function seconds(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const at = Date.parse(value);
  return Number.isFinite(at) ? at / 1000 : null;
}

/**
 * The windows the reader reports for this session's own provider, filling the
 * rows a subscription session's five-hour and weekly windows fill.
 *
 * The reader is the only layer that can read a rollout or the status line's
 * own file, and it names each window by the length of time it spans: five
 * hours and a week are the two a person watches, and they are drawn under
 * those names. A window of another length is left out rather than drawn under
 * a name it does not have, and a limit that is not a ready reading of a
 * provider that reports windows contributes nothing.
 */
const WINDOW_PROVIDERS = new Set(["codex", "claude"]);

/**
 * The fields each window fills, by the length it spans.
 *
 * Two fields make one window: its share and when it resets. A window is
 * reported when either of them arrived, because a reset is the host's own word
 * about that window as much as a percentage is.
 */
const WINDOW_FIELDS: [number, string[]][] = [
  [300, ["fiveHourUsedPercent", "fiveHourResetsAt"]],
  [10080, ["sevenDayUsedPercent", "weekResetsAt"]],
];

/** The fields a window's fill may set, never one the engine itself reported. */
function windowsTheEngineDidNotReport(fill: Record<string, number>,
                                      engine: Record<string, unknown> | null): Record<string, number> {
  if (engine === null) {
    return fill;
  }
  const reported = new Set<string>();
  for (const [, fields] of WINDOW_FIELDS) {
    if (fields.some((field) => Object.hasOwn(engine, field))) {
      for (const field of fields) {
        reported.add(field);
      }
    }
  }
  const kept: Record<string, number> = {};
  for (const [field, value] of Object.entries(fill)) {
    if (!reported.has(field)) {
      kept[field] = value;
    }
  }
  return kept;
}

/**
 * The account's windows the engine did not report, as the document a consumer
 * reads.
 *
 * A window's field is dropped above, but the account's own row for it would
 * still be drawn from the document: the fill is graded by field and the
 * document by window, and the engine's reset for a window is as much its word
 * about that window as its share is.
 */
function limitsTheEngineDidNotReport(limits: unknown,
                                     engine: Record<string, unknown> | null): unknown {
  if (engine === null || typeof limits !== "object" || limits === null) {
    return limits;
  }
  const read = limits as { windows?: unknown };
  if (!Array.isArray(read.windows)) {
    return limits;
  }
  const reported = new Set<number>();
  for (const [minutes, fields] of WINDOW_FIELDS) {
    if (fields.some((field) => Object.hasOwn(engine, field))) {
      reported.add(minutes);
    }
  }
  if (reported.size === 0) {
    return limits;
  }
  const windows = read.windows.filter((entry) => {
    if (typeof entry !== "object" || entry === null) {
      return true;
    }
    const minutes = (entry as { windowMinutes?: unknown }).windowMinutes;
    return typeof minutes !== "number" || !reported.has(minutes);
  });
  return { ...(limits as Record<string, unknown>), windows };
}

function providerWindows(limits: unknown): Record<string, number> {
  if (typeof limits !== "object" || limits === null) {
    return {};
  }
  const read = limits as { state?: unknown; provider?: unknown; windows?: unknown };
  if (read.state !== "ready" || typeof read.provider !== "string"
      || !WINDOW_PROVIDERS.has(read.provider) || !Array.isArray(read.windows)) {
    return {};
  }
  const rows: Record<string, number> = {};
  for (const entry of read.windows) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const window = entry as { windowMinutes?: unknown; usedPercent?: unknown;
                              resetsAt?: unknown };
    const used = finite(window.usedPercent);
    const resets = finite(window.resetsAt);
    if (window.windowMinutes === 300) {
      if (used !== null && used <= 100) {
        rows.fiveHourUsedPercent = used;
      }
      if (resets !== null) {
        rows.fiveHourResetsAt = resets;
      }
    } else if (window.windowMinutes === 10080) {
      if (used !== null && used <= 100) {
        rows.sevenDayUsedPercent = used;
      }
      if (resets !== null) {
        rows.weekResetsAt = resets;
      }
    }
  }
  return rows;
}

/** One window's headroom as the pane draws it: one provider, one window. */
export type Headroom = {
  provider: string;
  /** What the window spans, in the words the pane prints: `5h`, `1w`, or `-`. */
  window: string;
  usedPercent: number | null;
  /** What is left of the window, or null when the reading cannot say. */
  remainingPercent: number | null;
  resetsAt: number | null;
  /** Which evidence the figure came from, printed beside it. */
  source: string;
  /** True when a window's reset has passed: what is left is not a fresh window. */
  reset: boolean;
  /** A credit balance in place of a percentage, when the provider reports only one. */
  credits?: number;
  /** Why there is no figure, when there is none. */
  reason?: string;
};

/** The order the headroom table names providers in, and their spelled names. */
const HEADROOM_PROVIDERS: [string, string][] = [
  ["claude", "Claude"], ["codex", "Codex"], ["gemini", "Gemini (agy)"], ["deepseek", "DeepSeek"],
];

/** The window a length of time is drawn under, in the table's short words. */
function windowLabel(minutes: number | null): string {
  if (minutes === null) {
    return "-";
  }
  if (minutes === 300) {
    return "5h";
  }
  if (minutes === 10080) {
    return "1w";
  }
  return Math.round(minutes) + "m";
}

/**
 * One window's row, from whatever of its figures the reading carried.
 *
 * A percentage outside nought to a hundred, or a figure that is not finite, is
 * no figure: the remaining share is stated only from a used share the provider
 * actually reported, because a missing quota drawn as 100 percent left is the
 * machine claiming a fresh window it never measured. A window whose reset has
 * already passed is marked as one: the percentage in it is the last thing that
 * window reported, not what the next one holds.
 */
function windowRow(provider: string, window: string, used: number | null,
                   resetsAt: number | null, source: string, now: number): Headroom {
  const usable = used !== null && used >= 0 && used <= 100;
  const reset = resetsAt !== null && resetsAt <= now;
  return {
    provider,
    window,
    usedPercent: usable ? used : null,
    remainingPercent: usable && !reset ? 100 - used : null,
    resetsAt,
    source,
    reset,
  };
}

/** The windows a limits document holds, in the reading's own order. */
function documentedWindows(limits: Record<string, unknown>): {
  windows: { name: string; minutes: number | null; used: number | null; resets: number | null }[];
} {
  const windows = Array.isArray(limits.windows) ? limits.windows : [];
  const found: { name: string; minutes: number | null; used: number | null;
                 resets: number | null }[] = [];
  for (const entry of windows) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const window = entry as { name?: unknown; windowMinutes?: unknown; usedPercent?: unknown;
                              resetsAt?: unknown };
    found.push({
      name: typeof window.name === "string" ? window.name : "",
      minutes: finite(window.windowMinutes),
      used: finite(window.usedPercent),
      resets: finite(window.resetsAt),
    });
  }
  return { windows: found };
}

/**
 * Every provider's rate-limit headroom, as one table.
 *
 * `now` is in seconds, the unit every reset time and reading age here uses.
 *
 * This session's own provider is read from what its card already carries: the
 * engine's windows stand over the status line's payload, and the reader's
 * document fills in the account's windows only when neither reported them, so
 * the figure here is the same one the session card draws. Codex's windows come
 * from its rollout. DeepSeek and Gemini record no limit with their usage, so
 * their row says `unavailable` rather than leaving a row a person has to
 * interpret as a machine with nothing left.
 */
export function headroom(figures: {
  fiveHourUsedPercent?: number; fiveHourResetsAt?: number;
  sevenDayUsedPercent?: number; weekResetsAt?: number;
  limits?: unknown;
} | null | undefined, now: number): Headroom[] {
  const limits = typeof figures?.limits === "object" && figures.limits !== null
    ? figures.limits as Record<string, unknown> : null;
  const ready = limits !== null && limits.state === "ready";
  const provider = ready && typeof limits.provider === "string" ? limits.provider : null;
  /** The document a ready reading holds, which is what a matched provider reads. */
  const document = provider !== null ? limits as Record<string, unknown> : null;
  const rows: Headroom[] = [];
  for (const [id, name] of HEADROOM_PROVIDERS) {
    if (id === "claude") {
      // Per window, not per provider: the host's own report stands over the
      // account's file for the window it reported, and the file fills the
      // other one rather than being dropped because one of them came back.
      const file = provider === "claude" ? documentedWindows(document ?? {}).windows : [];
      const fileSource = typeof document?.source === "string" && document.source
        ? document.source : "Status line limits file";
      // The session's own five-hour and weekly fields are Claude's when the
      // engine or the statusline payload reported them. A ready limits reading
      // for another provider filled the same fields from that provider's
      // windows, so they are not Claude's and are not drawn under its name.
      const hostIsClaude = provider === null || provider === "claude";
      const host: [string, number | undefined, number | undefined, number][] = [
        ["5h", figures?.fiveHourUsedPercent, figures?.fiveHourResetsAt, 300],
        ["1w", figures?.sevenDayUsedPercent, figures?.weekResetsAt, 10080],
      ];
      const found: Headroom[] = [];
      for (const [window, used, resets, minutes] of host) {
        // The file window exists only for a window neither the engine nor the
        // payload reported, so it names the source of the field it filled.
        const written = file.find((entry) => entry.minutes === minutes);
        if (written !== undefined) {
          found.push(windowRow(name, window, written.used, written.resets, fileSource, now));
          continue;
        }
        if (hostIsClaude && finite(used) !== null) {
          found.push(windowRow(name, window, finite(used), finite(resets),
                               "Host session usage", now));
        }
      }
      // A file window of another length is drawn under the length it spans.
      for (const written of file) {
        if (written.minutes !== 300 && written.minutes !== 10080) {
          found.push(windowRow(name, windowLabel(written.minutes), written.used,
                               written.resets, fileSource, now));
        }
      }
      if (found.length === 0) {
        found.push(unavailableRow(name, sourceReason(limits, provider, "claude")));
      }
      rows.push(...found);
      continue;
    }
    if (id === "codex") {
      if (provider === "codex") {
        const source = typeof document?.source === "string" && document.source
          ? document.source : "Codex rollout";
        const windows = documentedWindows(document ?? {}).windows;
        if (windows.length === 0) {
          const credits = finite(document?.credits);
          rows.push({ provider: name, window: "-", usedPercent: null, remainingPercent: null,
                      resetsAt: null, source, reset: false,
                      ...(credits !== null ? { credits } : { reason: "no window recorded" }) });
        }
        for (const window of windows) {
          // The rollout names its two windows primary and secondary; what is
          // drawn is what each spans, which is the fact a person reads.
          rows.push(windowRow(name, windowLabel(window.minutes), window.used,
                              window.resets, source, now));
        }
        continue;
      }
      rows.push(unavailableRow(name, sourceReason(limits, provider, "codex")));
      continue;
    }
    // DeepSeek and Gemini record tokens and money with their usage, and no
    // quota with either, so there is nothing to compute a headroom from.
    rows.push(unavailableRow(name, "No limit source"));
  }
  return rows;
}

/** Why a provider has no figure: the reading's own reason when it names one. */
function sourceReason(limits: Record<string, unknown> | null, provider: string | null,
                      wanted: string): string {
  if (provider === null) {
    const errors = Array.isArray(limits?.errors) ? limits.errors : [];
    for (const error of errors) {
      if (typeof error === "object" && error !== null
          && typeof (error as { reason?: unknown }).reason === "string") {
        return (error as { reason: string }).reason;
      }
    }
    return "No limit source";
  }
  return provider === wanted ? "No limit source"
    : "This session is metered by " + provider + ", not " + wanted;
}

function unavailableRow(provider: string, reason: string): Headroom {
  return { provider, window: "-", usedPercent: null, remainingPercent: null,
           resetsAt: null, source: reason, reset: false };
}

/**
 * The session section's document from what the engine reported.
 *
 * `now` is in milliseconds, the engine clock's own unit, and so is the usage's
 * `startedAt`. Null when the usage is not a usage at all, so a caller keeps
 * whatever document it had rather than drawing an empty session.
 */
export function sessionDocument(usage: unknown, model: unknown, version: unknown,
                                sessionId: string, now: number): Record<string, unknown> | null {
  if (typeof usage !== "object" || usage === null) {
    return null;
  }
  const read = usage as EngineUsage;
  const document: Record<string, unknown> = { state: "ready", errors: [], parameters: {} };
  const absent: string[] = [...NOT_FROM_ENGINE];
  const put = (name: string, value: number | string | null) => {
    if (value === null) {
      absent.push(name);
    } else {
      document[name] = value;
    }
  };
  put("costUsd", finite(read.cost?.usd));
  const started = finite(read.startedAt);
  put("durationMs", started !== null && now >= started ? now - started : null);
  put("windowSize", finite(read.context?.window));
  const percent = finite(read.context?.percent);
  put("remainingPercent", percent !== null && percent <= 100 ? 100 - percent : null);
  const limits = Array.isArray(read.rateLimits) ? read.rateLimits : [];
  for (const [kind, fields] of Object.entries(WINDOWS)) {
    const found = limits.find((limit) => typeof limit === "object" && limit !== null
      && (limit as { kind?: unknown }).kind === kind) as
      { percentUsed?: unknown; resetsAt?: unknown } | undefined;
    put(fields.used, finite(found?.percentUsed));
    if (fields.resets) {
      put(fields.resets, seconds(found?.resetsAt));
    }
  }
  put("model", typeof model === "string" && model ? model : null);
  const named = typeof version === "object" && version !== null
    ? (version as { version?: unknown }).version : null;
  put("version", typeof named === "string" && named ? named : null);
  put("sessionId", sessionId || null);
  document.absent = absent;
  return document;
}

import { mask } from "./mask.js";

/** The provider documents this module reads, as the readers emit them. */
export const PROVIDER_NAMES: Record<string, string> = {
  claude: "Claude", codex: "Codex", gemini: "Gemini (agy)", deepseek: "DeepSeek",
};

/** The token buckets one request measured, each left out when it was not. */
export type UsageTokens = {
  newInput?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
  reasoning?: number;
};

/** One provider, model and role, merged across the distinct runs that shared it. */
export type UsageRow = {
  provider: string;
  model: string;
  role: string | null;
  /** How many distinct invocations ran this model in this role. */
  agents: number;
  calls: number | null;
  tokens: UsageTokens;
  /** Every bucket every request measured. False draws the counts as a floor. */
  measured: boolean;
  /** What the priced requests cost, unrounded; null when none of them was priced. */
  costUsd: number | null;
  /** False when a call is unpriced or unmeasured, so this row's cost is a floor. */
  complete: boolean;
};

/** One provider's block: its own state and subtotal over its rows. */
export type UsageBlock = {
  provider: string;
  state: string;
  reason: string | null;
  subtotalUsd: number | null;
  complete: boolean;
  rows: UsageRow[];
};

/**
 * This session at API list price, as the section draws it.
 *
 * The total is the sum of every priced request across providers, and `complete`
 * says whether that sum is the whole bill: an observed launch nobody recorded
 * usage for, a cut transcript or a model no card prices each make it a floor,
 * which the pane draws as `at least` rather than as the figure.
 */
export type UsageCard = {
  state: string;
  totalUsd: number | null;
  complete: boolean;
  reason: string | null;
  blocks: UsageBlock[];
};

/** A model-role's share of the total: whole percent, or `<1%` below one. */
export type Share = { percent: number; label: string };

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function word(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The requests a run holds, as objects, ignoring anything else. */
function requestsOf(run: Record<string, unknown>): Record<string, unknown>[] {
  const list = Array.isArray(run.requests) ? run.requests : [];
  return list.filter((item): item is Record<string, unknown> =>
    typeof item === "object" && item !== null);
}

const BUCKET_FIELDS: [keyof UsageTokens, string][] = [
  ["newInput", "newInput"], ["cacheRead", "cacheRead"], ["cacheWrite", "cacheWrite"],
  ["output", "output"], ["reasoning", "reasoning"],
];

/**
 * The buckets a row's counts must record to be whole.
 *
 * The reader prices a request on its new input, cached reads and output, and
 * treats a missing cache write as none. Cache writes and reasoning are detail
 * beside those three: agy records no cache write at all, a non-reasoning turn
 * records no reasoning, and neither is a measurement the row failed to take.
 * So only these three cap the counts with `at least`.
 */
const REQUIRED_BUCKETS = new Set<keyof UsageTokens>(["newInput", "cacheRead", "output"]);

/**
 * One bucket across a run's requests: its sum, a count of the requests that
 * measured it, and whether every request did.
 *
 * A request that did not record a bucket leaves the sum a floor, never a zero:
 * a run whose output nobody wrote and a run that wrote zero output are different
 * claims, and only one of them is a measurement.
 */
function bucket(requests: Record<string, unknown>[], field: string): { total: number | null;
  measured: number; complete: boolean } {
  let total = 0;
  let measured = 0;
  for (const request of requests) {
    const found = count(request[field]);
    if (found !== null) {
      total += found;
      measured += 1;
    }
  }
  return { total: measured ? total : null, measured,
           complete: requests.length > 0 && measured === requests.length };
}

/** One run's row facts, before runs are merged by model and role. */
function rowOf(provider: string, run: Record<string, unknown>):
  { key: string; row: UsageRow; priced: number | null; requestKey: string | null } {
  const runs = requestsOf(run);
  const model = word(run.model) ?? "model not recorded";
  const role = word(run.role);
  const tokens: UsageTokens = {};
  let measured = runs.length > 0;
  for (const [name, field] of BUCKET_FIELDS) {
    const sum = bucket(runs, field);
    if (sum.total !== null) {
      tokens[name] = sum.total;
    }
    if (REQUIRED_BUCKETS.has(name) && !sum.complete) {
      measured = false;
    }
  }
  let priced = 0;
  let pricedCount = 0;
  for (const request of runs) {
    const cost = count(request.costUsd);
    if (cost !== null) {
      priced += cost;
      pricedCount += 1;
    }
  }
  const calls = count(run.calls);
  // A key per run so a row can count distinct agents: the same model in the
  // same role in two agents is one row saying `x2`, which is what a person
  // reading a bill wants, not two rows that look like two separate models.
  const requestKey = word(run.runId);
  const complete = run.complete === true
    || (run.complete === undefined && runs.length > 0 && pricedCount === runs.length
        && requestsOf(run).every((request) => count(request.output) !== null));
  return {
    key: model + "\u0000" + (role ?? ""),
    requestKey,
    priced: pricedCount ? priced : null,
    row: {
      provider, model, role,
      agents: 1,
      calls,
      tokens,
      measured,
      costUsd: pricedCount ? priced : null,
      complete,
    },
  };
}

/** A provider document's block, with runs merged into rows by model and role. */
function blockOf(source: Record<string, unknown>): UsageBlock {
  const provider = PROVIDER_NAMES[String(source.provider)] ?? String(source.provider ?? "");
  const state = typeof source.state === "string" ? source.state : "unavailable";
  const rows: UsageRow[] = [];
  const merged = new Map<string, UsageRow>();
  const agents = new Map<string, Set<string>>();
  for (const run of Array.isArray(source.runs) ? source.runs : []) {
    if (typeof run !== "object" || run === null) {
      continue;
    }
    const { key, row, requestKey } = rowOf(provider, run as Record<string, unknown>);
    const held = merged.get(key);
    if (held === undefined) {
      merged.set(key, row);
      agents.set(key, new Set(requestKey === null ? [String(merged.size)] : [requestKey]));
      rows.push(row);
      continue;
    }
    const seen = agents.get(key) as Set<string>;
    if (requestKey !== null) {
      seen.add(requestKey);
    }
    held.agents = seen.size;
    held.calls = held.calls === null || row.calls === null ? null : held.calls + row.calls;
    for (const [name] of BUCKET_FIELDS) {
      const added = row.tokens[name];
      if (added === undefined) {
        held.measured = false;
      } else {
        held.tokens[name] = (held.tokens[name] ?? 0) + added;
      }
    }
    // A run whose counts were whole and one whose counts were not make a floor
    // between them, even when the second did record every bucket somewhere.
    held.measured = held.measured && row.measured;
    // An unpriced run does not erase what a priced sibling cost: the row keeps
    // the sum it can prove and `complete` says that sum is a floor.
    held.costUsd = held.costUsd === null ? row.costUsd
      : row.costUsd === null ? held.costUsd : held.costUsd + row.costUsd;
    held.complete = held.complete && row.complete;
  }
  let subtotal: number | null = null;
  for (const row of rows) {
    if (row.costUsd !== null) {
      subtotal = (subtotal ?? 0) + row.costUsd;
    }
  }
  const invoked = rows.length > 0;
  // A provider that was never asked, or was never configured and never invoked,
  // is not part of what this machine measured: it adds nothing to the total and
  // takes nothing from it. Its own reason is not a gap, because no spend went
  // unread. A provider that was invoked is read, and anything it could not read
  // is a gap.
  const notAsked = state === "unconfigured" || state === "disabled";
  const gaps = (Array.isArray(source.incomplete) ? source.incomplete.length > 0 : false)
    && !(notAsked && !invoked);
  const priced = invoked && rows.every((row) => row.costUsd !== null);
  // A completed check that found no run is a complete answer, not a gap: the
  // provider has nothing to bill, so it adds nothing to the total. Only a
  // provider nobody could read leaves the total a floor.
  const answered = invoked ? priced && rows.every((row) => row.complete)
                           : state === "empty" || notAsked;
  return {
    provider, state,
    reason: word(source.reason),
    subtotalUsd: subtotal,
    complete: !gaps && answered,
    rows,
  };
}

/**
 * This session at API list price, from the reader's own document.
 *
 * The reader prices each request; this layer only adds the rows up, so that a
 * provider subtotal and the session total cannot disagree with the rows drawn
 * under them. Null when there is no usage document at all, so a caller keeps
 * whatever it held rather than drawing an empty session as a spent-nothing one.
 */
export function usageCard(usage: unknown): UsageCard | null {
  if (typeof usage !== "object" || usage === null) {
    return null;
  }
  const source = usage as Record<string, unknown>;
  const blocks = (Array.isArray(source.providers) ? source.providers : [])
    .filter((item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null && typeof item.provider === "string")
    .map(blockOf);
  let total: number | null = null;
  for (const block of blocks) {
    if (block.subtotalUsd !== null) {
      total = (total ?? 0) + block.subtotalUsd;
    }
  }
  const gaps = Array.isArray(source.incomplete) ? source.incomplete.length > 0 : false;
  const priced = total !== null;
  return {
    state: typeof source.state === "string" ? source.state : "unavailable",
    totalUsd: total,
    complete: priced && !gaps && blocks.every((block) => block.complete),
    reason: word(source.reason),
    blocks,
  };
}

/**
 * A model-role's share of the session total.
 *
 * Drawn only against a complete, positive total: a share of a floor is a share
 * of the wrong number, and a share of nothing is undefined. A positive share
 * below one percent reads `<1%` rather than as a rounded nought, which would say
 * the row was free.
 */
export function shareOf(costUsd: number | null, card: UsageCard | null): Share | null {
  if (card === null || !card.complete || card.totalUsd === null || card.totalUsd <= 0
      || costUsd === null || costUsd <= 0) {
    return null;
  }
  const percent = (costUsd / card.totalUsd) * 100;
  return { percent, label: percent < 1 ? "<1%" : Math.round(percent) + "%" };
}

/** A model's name as the band has room for it: the generation, not the vendor. */
export function shortModel(model: string): string {
  const name = model.replace(/^(?:claude|deepseek|openai|google)[-/]/i, "")
    .replace(/\[[^\]]*\]$/, "").trim();
  // A generation reads as a name on the band: the vendor's own spelling is
  // lower case, and `Flash` is what the mockup draws.
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * The band's cost chip: the session total, the model that spent most of it, and
 * what the figure is.
 *
 * The chip is a claim about the whole session, so it is drawn only from the
 * reader's card: a host cost alone is Anthropic's table applied to a session
 * that may have routed everything elsewhere, and a figure of nothing is no news
 * for a width this scarce. Null in either case, and the band leaves the whole
 * chip out rather than cutting a label that would stop saying what it is.
 */
export function bandSpend(card: UsageCard | null): string | null {
  if (card === null || card.totalUsd === null || card.totalUsd <= 0) {
    return null;
  }
  const rows = card.blocks.flatMap((block) => block.rows)
    .filter((row) => row.costUsd !== null && row.costUsd > 0);
  if (rows.length === 0) {
    return null;
  }
  const largest = rows.reduce((best, row) =>
    (row.costUsd as number) > (best.costUsd as number) ? row : best);
  const models = new Set(rows.map((row) => row.model));
  const more = models.size - 1;
  const floor = card.complete ? "" : "at least ";
  // The model name came out of a transcript, so it is masked before it is
  // placed, as every other recorded string is.
  return floor + mask(shortModel(largest.model)).text + " " + money(card.totalUsd)
    + (more > 0 ? " +" + more + (more === 1 ? " model" : " models") : "")
    + " API list price";
}

/** The total as the heading states it, or the words for why it cannot. */
export function totalLabel(card: UsageCard | null): string | null {
  if (card === null || card.totalUsd === null) {
    return null;
  }
  return (card.complete ? "" : "at least ") + money(card.totalUsd);
}

/**
 * The documents a paint draws from: the reading's, with this session's figures
 * taken from the engine when the engine has answered.
 *
 * The engine's figures are this session's own and current, so they stand over
 * a payload file, which may be another session's and is as old as its last
 * write. A reading that is not an object is handed back untouched.
 */
export function withSession(documents: unknown, usage: Record<string, unknown> | null,
                            activeId = ""): unknown {
  if (typeof documents !== "object" || documents === null) {
    return documents;
  }
  const reading = documents as Record<string, unknown>;
  const recorded = typeof reading.session === "object" && reading.session !== null
    ? reading.session as Record<string, unknown> : {};
  const engine = activeId && typeof usage?.sessionId === "string" && activeId !== usage.sessionId
    ? null : usage;
  const expectedId = activeId || engine?.sessionId;
  const otherSession = typeof expectedId === "string" && expectedId !== ""
    && typeof recorded.sessionId === "string" && recorded.sessionId !== expectedId;
  const fromReader = otherSession ? {} : recorded;
  // A Codex session's windows are read from its rollout, and a Claude
  // session's from the file the status line writes, not from the engine, which
  // reports no rate limits on either. They fill the rows the subscription
  // session already draws, and stand over a reading's own fields because they
  // are this session's current figures.
  const limits = limitsTheEngineDidNotReport(fromReader.limits, engine);
  const windows = windowsTheEngineDidNotReport(providerWindows(limits), engine);
  const provider = typeof fromReader.providerCostUsd === "number"
    && Number.isFinite(fromReader.providerCostUsd) ? fromReader.providerCostUsd : null;
  // The window spend is the machine's, read from files the engine never sees,
  // so it is carried over the engine's document rather than dropped with the
  // payload figures it replaces.
  const spend: Record<string, unknown> = {};
  for (const name of SPEND_FIELDS) {
    const value = recorded[name];
    if (typeof value === "number" && Number.isFinite(value)) {
      spend[name] = value;
    }
  }
  // Usage is this session's own and never travels in the shared reading: what
  // is attached to the reading is the current session's own card, keyed to its
  // identifier, and it is kept only when that identifier is the engine's. The
  // reading's other figures may belong to another session and are dropped; this
  // one is this session's answer to a session-only read.
  const sessionUsage = recorded.sessionUsage as { sessionId?: unknown } | undefined;
  const owned = engine !== null && typeof engine.sessionId === "string" && engine.sessionId
    && sessionUsage?.sessionId === engine.sessionId ? { sessionUsage } : {};
  if (engine === null) {
    if (otherSession) {
      return { ...reading, session: { ...spend, state: "unavailable",
        errors: [{ source: "session", reason: "the recording does not identify this session" }] } };
    }
    if (Object.keys(windows).length === 0) {
      return documents;
    }
    return { ...reading, session: { ...fromReader, ...windows } };
  }
  // A routed session's money is the figure the status line priced from that
  // session's own transcript. The engine's cost is an Anthropic-table number,
  // and on a session routed to another provider it is not that provider's
  // spend; every other engine field still stands over the reading.
  const payload = fromReader.state === "ready" ? fromReader : {};
  const parameters = {
    ...(typeof payload.parameters === "object" ? payload.parameters : {}),
    ...(typeof engine.parameters === "object" ? engine.parameters : {}),
  };
  const session: Record<string, unknown> = { ...payload, ...engine, ...spend, ...windows,
                                            ...owned, parameters };
  // The limits document is the provider's own reading of its account windows,
  // and it keeps its meaning even when the payload beside it is not ready: a
  // Codex session writes no payload, and its rollout is still the account's
  // quota. Only a limits document the engine itself carries stands over it.
  if (typeof limits === "object" && limits !== null && !Object.hasOwn(engine, "limits")) {
    session.limits = limits;
  }
  if ((fromReader.state === "failed" || fromReader.state === "stale")
      && Array.isArray(fromReader.errors)) {
    session.errors = [...(Array.isArray(engine.errors) ? engine.errors : []), ...fromReader.errors];
  }
  if (provider !== null) {
    session.costUsd = provider;
    session.providerCostUsd = provider;
    session.costSource = "provider";
  }
  const missing = new Set([
    ...(Array.isArray(payload.absent) ? payload.absent : []),
    ...(Array.isArray(engine.absent) ? engine.absent : []),
  ]);
  session.absent = [...missing].filter((name) => typeof name === "string"
    && !Object.hasOwn(session, name) && !Object.hasOwn(parameters, name));
  return { ...reading, session };
}
