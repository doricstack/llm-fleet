/**
 * What needs a person: the one model the band's count and the pane's inbox read.
 *
 * The band and the pane must never disagree about how much needs answering, so
 * the items are derived once, here, and both surfaces count the same list. An
 * item names the reading that produced it and the stable entity inside that
 * reading, so two readings of one job are one item and a dismissal holds until
 * the condition itself changes.
 *
 * Failures lead requests for input. An error is a run pacer refused, a pull
 * request whose checks fail, a slot the watchdog calls a wedge, or a newly
 * flagged skill; a wait is a suspect slot, a skill to read or a scan that could
 * not finish, a session waiting on its person, or a worktree that needs a
 * decision. A command that failed inside a run already said so where it ran, so
 * it is not repeated here.
 */

import { DEFAULT_NAME_CHARACTERS, mask } from "./mask.js";
import type { Job, Snapshot, Worktree } from "./state.js";

/**
 * Whether a job waits on its person: the word the roster counts, which the pane
 * reads the same way. It is written here rather than imported from the pane so
 * the model does not depend on the surface that draws it.
 */
function waitsOnPerson(job: Job): boolean {
  return job.state === "blocked";
}

/** One thing that needs a person, under a key that names it across readings. */
export type AttentionItem = {
  /** `source`, `entity` and the discriminator the item already uses, joined by colons. */
  key: string;
  level: "error" | "warning";
  text: string;
  /** The reading that produced it: pacer, prs, roster, skills or worktrees. */
  source: string;
  /** The stable identity inside that reading: repository, PR number, job id, skill name, slot. */
  entity: string;
};

/** The health of the readings behind the inbox. */
export type AttentionState = {
  state: "ready" | "incomplete" | "stale";
  /** Why a participating source could not be read, worded for a person. */
  reason?: string;
  /** How old the reading is, in seconds, when it is stale. */
  age?: number;
};

/** The settings an inbox read takes, each one falling back to the packaged default. */
export type AttentionSettings = {
  /** The clock the item ages are read against; the reading's own clock without it. */
  now?: number;
  /** How long a blocked job still counts as waiting; past it the pane shows it parked. */
  waitingJobSeconds?: number;
  /**
   * How many dismissals the caller keeps. The items are filtered by key and the
   * caller owns the store's limit, so this read carries the setting without
   * acting on it.
   */
  hiddenLimit?: number;
};

/** The settings the band's schema declares, for a reading that carries no band document. */
export const ATTENTION_DEFAULTS = { hiddenLimit: 200, waitingJobSeconds: 86_400 };

/**
 * How old a reading may stand before the inbox calls it stale. It matches the
 * tab's default staleness so the two fleet surfaces age the same reading alike.
 */
export const ATTENTION_STALE_SECONDS = 120;

/** What a value says once anything secret in it is masked. */
function said(value: string | null | undefined): string {
  return mask(value, DEFAULT_NAME_CHARACTERS).text;
}

/**
 * Whether a job is this session's own.
 *
 * A job's id is the head of its session's identifier, and a job may carry the
 * whole identifier too; either one matching is the same session.
 */
export function isOwnJob(job: Job, sessionId: string): boolean {
  if (!sessionId) {
    return false;
  }
  if (job.session_id && job.session_id === sessionId) {
    return true;
  }
  return job.id !== "" && sessionId.startsWith(job.id);
}

/**
 * Whether a finding is in the owner's own skills.
 *
 * A row under a plugin install, a synced copy or a built-in is other people's
 * code: the pane shows it and neither the band nor an alert interrupts for it.
 * A reading written before rows carried a scope is his, because there was
 * nothing else for it to be.
 */
export function hisSkill(scope: string | undefined): boolean {
  return scope === undefined || scope === "own";
}

/** What a new skill finding says on the band, and whether it is an error or a wait. */
function skillItem(skill: Snapshot["skills"]["new"][number]): AttentionItem {
  const key = "skill:" + skill.target + ":" + skill.verdict + ":" + skill.hash;
  if (skill.verdict === "flagged") {
    return { key, level: "error",
             text: "Skill flagged: " + said(skill.name) + ", " + said(skill.issue),
             source: "skills", entity: skill.target };
  }
  if (skill.verdict === "failed") {
    return { key, level: "warning", text: "Skill scan could not finish: " + said(skill.name),
             source: "skills", entity: skill.target };
  }
  return { key, level: "warning",
           text: "Skill to read: " + said(skill.name) + ", " + said(skill.issue),
           source: "skills", entity: skill.target };
}

/** Whether a worktree's branch is merged with nothing left to decide about it. */
function finishedWorktree(tree: Worktree): boolean {
  return tree.state === "merged" && tree.merged === true
    && (tree.merge_evidence === undefined && tree.change_state === "MERGED"
        || tree.merge_evidence === "finished" && (!tree.change_state || tree.change_state === "MERGED"))
    && tree.held === false && tree.archived !== null && !tree.recheck_error && !tree.error
    && !tree.cleanup_note;
}

/**
 * Whether a worktree row asks its person for a decision.
 *
 * This is the rank the pane's worktree order puts first: a probe that failed, a
 * state a read could not believe, a preserved branch, a merge the reader could
 * not finish, or an error on the facts a cleanup offer needs. A live or
 * finished checkout needs nobody, and a held checkout on its own is not a
 * decision, so neither is an item.
 */
function needsDecision(tree: Worktree): boolean {
  if (tree.recheck_error || tree.state === "unknown" || tree.state === "preserved") {
    return true;
  }
  if (tree.state === "merged" && !finishedWorktree(tree)) {
    return true;
  }
  return Boolean(tree.error)
    && (tree.state !== "held" || tree.archived === null || tree.merged === null);
}

/** Why a worktree needs a decision, in the words its row uses. */
function worktreeDecision(tree: Worktree): string {
  if (tree.recheck_error) {
    return tree.recheck_error;
  }
  if (tree.error) {
    return tree.error;
  }
  if (tree.state === "preserved") {
    return "not merged; an archived copy is kept";
  }
  if (tree.state === "unknown") {
    return "could not be checked";
  }
  if (tree.merge_evidence === "local-changes") {
    return "local changes remain in this checkout";
  }
  if (tree.merge_evidence === "unconfirmed") {
    return "could not confirm this checkout is finished";
  }
  return "its merge is not confirmed";
}

/** One worktree that needs a decision, under its stable identity. */
function worktreeItem(tree: Worktree): AttentionItem {
  const why = worktreeDecision(tree);
  const entity = tree.id ?? tree.path;
  return { key: "worktrees:" + entity + ":" + tree.state + ":" + why,
           level: "warning",
           text: "Worktree " + said(tree.name) + " needs you: " + said(why),
           source: "worktrees", entity };
}

/**
 * Everything in a reading that needs a person, worst first.
 *
 * A run pacer refused, a pull request whose checks fail and a newly flagged
 * skill are errors; a session waiting on its person, a worktree that needs a
 * decision, and a new skill finding to read or a scan that could not finish are
 * waits. The key of each carries what makes it the same item next time, so a
 * dismissed item stays hidden until it changes: a session that waits a second
 * time is a new item.
 *
 * A job that blocked longer ago than `waitingJobSeconds` is parked rather than
 * waiting on its person now, so it is no item at all and the tab holds no level
 * for it; the age is read against `now`, or against the reading's own clock
 * without one. A job no read has dated is kept, since nothing shows it parked.
 *
 * The list is deduplicated by key, first occurrence winning, so a job two
 * readings both carry asks its person once and a refusal repeated all afternoon
 * is one line that says how often it happened.
 */
export function attentionItems(snapshot: Snapshot, dismissed: readonly string[],
                               sessionId: string,
                               settings: AttentionSettings = {}): AttentionItem[] {
  const hidden = new Set(dismissed);
  const errors: AttentionItem[] = [];
  const waits: AttentionItem[] = [];
  const now = settings.now ?? snapshot.generated_at;
  const waitingJobSeconds = settings.waitingJobSeconds ?? ATTENTION_DEFAULTS.waitingJobSeconds;
  // A run pacer refused, and that alone. A refusal is one item per repository
  // and reason, however many times it repeats. Its key carries those two and
  // never the time, so dismissing it once holds: a machine that refuses the
  // same run all afternoon asks its person once, and says how many times.
  const refusals = new Map<string, { repo: string | null; reason: string | null;
                                     count: number; at: number }>();
  for (const run of snapshot.pacer?.recent ?? []) {
    if (run.mode !== "refused") {
      continue;
    }
    const key = "pacer:" + (run.repo ?? "") + ":" + (run.reason ?? "");
    const held = refusals.get(key);
    if (held === undefined) {
      refusals.set(key, { repo: run.repo, reason: run.reason, count: 1, at: run.at });
    } else {
      held.count += 1;
      held.at = Math.max(held.at, run.at);
    }
  }
  const refused = [...refusals].sort((first, second) => second[1].at - first[1].at);
  for (const [key, held] of refused) {
    errors.push({ key, level: "error",
                  text: "Pacer refused " + (held.count === 1 ? "a run" : held.count + " runs")
                    + " in " + said(held.repo ?? "a repository")
                    + (held.reason ? ": " + said(held.reason) : ""),
                  source: "pacer", entity: held.repo ?? "" });
  }
  for (const pull of snapshot.prs.prs) {
    if (pull.checks === "fail") {
      errors.push({ key: "pr:" + pull.repo + "#" + (pull.number ?? "") + ":" + pull.head,
                    level: "error",
                    text: "PR " + (pull.number === null ? "" : pull.number + " ")
                      + "checks failing: " + said(pull.title),
                    source: "prs", entity: pull.repo + "#" + (pull.number ?? "") });
    }
  }
  // A held slot the watchdog marks suspect or wedge is a need the Pacer section
  // states on its own row and in its summary. The band carries the worst of it:
  // a wedge is an error and a suspect is a wait, the tones the row draws. A
  // healthy or just-finished run is the ordinary case and no item, and a slot
  // with no liveness was never classified.
  for (const slot of snapshot.pacer?.slots ?? []) {
    const state = slot.liveness?.state;
    if (!slot.busy || (state !== "suspect" && state !== "wedge")) {
      continue;
    }
    const reason = slot.liveness?.reason ? ": " + said(slot.liveness.reason) : "";
    const item: AttentionItem = {
      key: "pacer:slot:" + slot.slot + ":" + state,
      level: state === "wedge" ? "error" : "warning",
      text: "Pacer slot " + slot.slot + (state === "wedge" ? " is wedged" : " is suspect")
        + reason,
      source: "pacer", entity: "slot:" + slot.slot,
    };
    (item.level === "error" ? errors : waits).push(item);
  }
  for (const skill of snapshot.skills.new) {
    if (!hisSkill(skill.scope)) {
      continue;
    }
    const item = skillItem(skill);
    (item.level === "error" ? errors : waits).push(item);
  }
  for (const job of snapshot.roster.jobs) {
    const dated = job.since !== null && job.since !== undefined;
    if (dated && now - (job.since as number) > waitingJobSeconds) {
      continue;
    }
    if (waitsOnPerson(job) && !isOwnJob(job, sessionId)) {
      const since = dated ? ":" + Math.trunc(job.since as number) : "";
      waits.push({ key: "job:" + job.id + ":blocked" + since, level: "warning",
                   text: said(job.name) + " is waiting for you",
                   source: "roster", entity: job.id });
    }
  }
  for (const tree of snapshot.worktrees.worktrees) {
    if (needsDecision(tree)) {
      waits.push(worktreeItem(tree));
    }
  }
  // A job or refusal one reading carries twice, or two readings both carry, is
  // one item: the first sighting is the one kept, so an error still leads the
  // wait it duplicates and the order each list already had stands.
  const seen = new Set<string>();
  const items: AttentionItem[] = [];
  for (const item of [...errors, ...waits]) {
    if (seen.has(item.key)) {
      continue;
    }
    seen.add(item.key);
    items.push(item);
  }
  return items.filter((item) => !hidden.has(item.key));
}

/** How many items need the person after their own dismissals. */
export function attentionCount(items: readonly AttentionItem[]): number {
  return items.length;
}

/** The sources whose failure leaves the inbox unable to say what needs a person. */
const PARTICIPATING = ["roster", "prs", "pacer", "skills", "worktrees"] as const;

/**
 * How far the inbox can be trusted, and why not.
 *
 * A participating source that failed or was unavailable makes the reading
 * incomplete: an empty inbox over it would reserve "Nothing needs you" for a
 * reading that never saw the rows. A reading older than the caller allows is
 * stale, and its age travels with it. Only a reading whose sources were all
 * read, and which is current enough, is ready; an inbox that is ready and holds
 * nothing is the one case a surface may say nothing needs the person.
 */
export function attentionState(snapshot: Snapshot, now?: number): AttentionState {
  const sources: Record<(typeof PARTICIPATING)[number],
                         { state: string; errors: { reason: string }[] }> = {
    roster: snapshot.roster,
    prs: snapshot.prs,
    pacer: snapshot.pacer ?? { state: "disabled", errors: [] },
    skills: snapshot.skills,
    worktrees: snapshot.worktrees,
  };
  for (const name of PARTICIPATING) {
    const source = sources[name];
    if (source.state !== "failed" && source.state !== "unavailable") {
      continue;
    }
    const detail = source.errors.find((error) => error.reason)?.reason;
    // A reader's reason can carry a path, an organization id or a credentialed
    // URL, and this line is drawn at the top of the pane, so it is masked like
    // every other name the pane shows.
    return {
      state: "incomplete",
      reason: (name === "prs" ? "pull requests" : name) + " "
        + (source.state === "failed" ? "failed" : "unavailable")
        + (detail ? ": " + said(detail) : ""),
    };
  }
  const age = Math.max(0, (now ?? snapshot.generated_at) - snapshot.generated_at);
  return age > ATTENTION_STALE_SECONDS ? { state: "stale", age } : { state: "ready" };
}
