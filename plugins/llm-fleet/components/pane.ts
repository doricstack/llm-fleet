/**
 * The pane's view model: reader rows in, layout descriptions out.
 *
 * This is where the honesty rules of the design live, and it is a pure function
 * so each of them can be tested without a terminal: a group that was never read
 * is not an empty group, a stale row says how old it is, a count is never
 * invented, and the same entity is never counted twice under two headings.
 */

import type { Control, Group, Pane, PickerItem, Row, RowLine, GroupState, Slot,
              Spark } from "./layout.js";
import { ageText, durationText, fit } from "./layout.js";
import { stateColor } from "./cards.js";
import { DEFAULT_NAME_CHARACTERS, mask, MASK } from "./mask.js";
import { THEME, worktreeToken, type Theme } from "./palette.js";
import { money, pricedCost, shareOf, spendWindowTile, totalLabel,
         type UsageCard, type UsageRow } from "./session.js";
import { headroom, type Headroom } from "./session.js";
import { attentionCount, attentionItems, attentionState,
         type AttentionItem } from "./attention.js";
import { FOOTER_TEXT } from "./version.js";

// The money rule lives with the session figures it prices; this module drew it
// before the machine-wide spend tile needed the same rule in that module.
export { money };
import type {
  ActionableWarning, AgentFigures, ContextCategory, ContextItem, Job, Load, LoadProcess,
  PullRequest, PullRequests, Roster, SessionContext, SessionFigures, SkillItem, Skills,
  Snapshot, SpendSeries, Worktree, Worktrees, CustomRow, CustomSection, Pacer, PacerLiveness,
  PacerRun, PacerSlot } from "./state.js";

/** The prefix a section a person added is named by in the order. */
export const CUSTOM_PREFIX = "custom:";

/**
 * The keys the pane draws with, and the tips it shows beside them.
 *
 * Every binding here is one the pane's own controls carry, which is what makes
 * the keys section a description of this pane rather than a list of shortcuts a
 * person has to hope apply here.
 */
export type PaneKeys = {
  tipsEnabled: boolean;
  tips: string[];
  /**
   * The terminal multiplexer's bindings, drawn under their own label.
   *
   * The pane lives in a terminal, and on the machines that run tmux the keys
   * that split, zoom and move between panes are the ones a person wants beside
   * the pane's own. They are kept apart from `tips` because they belong to the
   * terminal rather than to this pane or the prompt, and a person who wants
   * only one of the two lists should not have to take both.
   */
  tmuxTips: string[];
  close: string;
  collapse: string;
  expand: string;
};

/** The label over the pane's own rows, and over the terminal's bindings. */
export const PANE_HEADING = "This pane";
export const TMUX_HEADING = "tmux";

/**
 * The packaged default, which is the schema's own, for a reading carrying none.
 *
 * It lives here rather than beside the schema defaults because the pane is what
 * has to draw something when a reading arrives without keys, and a pane that
 * throws on the one reading it cannot refuse would leave a blank panel.
 */
export const DEFAULT_KEYS: PaneKeys = {
  tipsEnabled: true,
  tips: [
    "Ctrl+U clears the line before the cursor.",
    "Ctrl+K clears the text after the cursor.",
    "Option+Delete, or Ctrl+W, deletes the previous word.",
    "Escape twice clears the draft; Ctrl+_ and Ctrl+Y undo and redo.",
    "/diff reviews the changes in this session.",
  ],
  // The tmux set, packaged so a machine that runs tmux gets the bindings that
  // split and move panes without anyone having to write them into a config.
  tmuxTips: [
    "Prefix is Ctrl-a. Ctrl-a ? lists every binding; Ctrl-a h opens the cheatsheet.",
    "Ctrl-a | splits side by side; Ctrl-a - splits top and bottom.",
    "Ctrl-arrow moves between panes; Ctrl-a z zooms the pane.",
    "Ctrl-a c starts a new window; Ctrl-a 1..9 switches windows; Ctrl-a x closes a pane.",
    "Ctrl-a d detaches; Ctrl-a L resets the layout; Ctrl-a X restarts the pane.",
    "Ctrl-a [ scrolls back (q quits); in scroll mode v then y copies.",
  ],
  close: "x",
  collapse: "c",
  expand: "e",
};

/**
 * The measurements the configuration declares, which decide what fits where.
 *
 * They are configuration rather than constants because each one is a choice a
 * person made about their own terminal: how narrow the pane may get, how much of
 * the width the surface keeps for itself, how long a bar is, and how many rows a
 * scan may take. A pane that drew at its own numbers would be one whose declared
 * settings are read, validated, and honoured by nobody.
 */
export type PaneGeometry = {
  minimumColumns: number;
  horizontalReserve: number;
  progressCells: number;
  skillRows: number;
  /** How many of a working job's unfinished subagent tasks are listed before the rest are counted. */
  fanLines: number;
};

/** The order the sections appear in, and what the person chose for each. */
export type SectionChoice = {
  /** What the section is called, when the configuration renamed it. */
  title?: string | null;
  visible: boolean;
  collapsed: boolean;
  /**
   * Whether the section starts switched off: not drawn, and named dim in the
   * section picker, where one press switches it on for this session. Absent is on.
   */
  off?: boolean;
  legend?: string | null;
  /** Leave the section out while it has nothing to show and nothing is wrong with it. */
  hideWhenEmpty?: boolean;
  /** The most rows the section draws; the rest are counted beside its heading. */
  maxRows?: number;
};

/**
 * Whether a section has nothing to show: no rows, and a state that says so
 * rather than one that says something went wrong. A section whose source failed,
 * is unavailable or has gone stale is never empty in this sense, because the
 * failure is the thing to show.
 */
export function emptyGroup(group: Group): boolean {
  return group.rows.length === 0 && !(group.notes?.length) && group.state !== "failed"
    && group.state !== "unavailable" && group.state !== "stale";
}

/**
 * What a press on a row asks of the entry, which is the one that holds the
 * engine: put a line on the clipboard, say why a row has nothing to copy, or
 * send a waiting job its reply. The view model only names the text and the job.
 */
export type PaneActions = {
  /** Copy `text`; `what` names it in the toast that says so. */
  copy: (text: string, what: string, display?: string) => void;
  /** Say why a press has nothing to act on. */
  refuse: (why: string) => void;
  /** Send a waiting job what was typed, or its suggestion when nothing was. */
  reply: (job: Job, typed: string) => void;
  /** Clear a reply that may not have been sent, so the question can take one again. */
  resend?: (job: Job) => void;
  /** Forget the sent replies that answer nothing any more, so replies are open again. */
  clearAnswered?: () => void;
  /** Clear a reply's record that does not read, so the question can take a reply. */
  clearUnreadable?: (job: Job) => void;
  /**
   * Narrow the pane to one state's rows, as a press on the band's figure does.
   *
   * An inbox row also names the section it came from, because its state is not
   * where it is drawn: a worktree that needs a decision waits for its person,
   * and no view of the rows that are waiting holds it.
   */
  focus?: (filter: Focus, section?: string) => void;
  /** Trigger an immediate fresh reread of all sources (used by Warnings Retry). */
  refresh?: () => void;
};

/**
 * Why replies are paused on this machine, as the helper last refused one: too
 * many held markers (`full`), cleared by a press, or a lock it will not use
 * (`lock`), which names the lock and its fix and ends when a retry succeeds.
 */
export type RepliesPaused = { kind: "full" | "lock"; reason: string };

export type PaneOptions = {
  width: number;
  narrowAt: number;
  now: number;
  /** Section order and per-section choices, as configuration resolved them. */
  sectionOrder: string[];
  sections: Record<string, SectionChoice>;
  /**
   * The pane's own keys and the tips it shows, as configuration resolved them.
   *
   * Every binding here is one the pane's own controls carry, which is what makes
   * the keys section a description of this pane rather than a list of shortcuts
   * a person has to guess apply.
   */
  keys: PaneKeys;
  /** The measurements the configuration declares, which decide what fits where. */
  geometry: PaneGeometry;
  /** The tones the configuration draws states in; the packaged theme when absent. */
  theme?: Theme;
  /**
   * The folds a person pressed in this session, by section: true folded, false
   * open. Presses only.
   *
   * A section's configured fold is where it starts, not where it stays: this is
   * what a press changes, and it lives for the session rather than on disk. A
   * press outranks a filter, the pane's own open on what failed and the
   * configuration; only a one-section view outranks it.
   */
  folded?: Record<string, boolean>;
  /**
   * The section a one-section view names, or null when there is none.
   *
   * The view draws its section open and whole, even when it is switched off,
   * and folds every other. It changes no fold and no switch, so the paint after
   * it ends draws what was drawn before it. A view on a section the
   * configuration does not draw is ignored.
   */
  viewSection?: string | null;
  /**
   * The sections a person pressed to draw in full, by section.
   *
   * A section's configured `maxRows` is where it starts, not where it stays: a
   * press on its control raises the ceiling for this session, the same way a
   * fold press outranks the configured fold.
   */
  shownAll?: Record<string, boolean>;
  /** Counted subgroups opened in this session, independent of section folds. */
  expandedGroups?: Record<string, boolean>;
  /**
   * The switches a person pressed in this session, by section name: true off,
   * false on. Presses only, which outrank the configuration's `off`.
   *
   * A section switched off is not drawn among the cards, but it keeps its name
   * in the picker, dim, so a press there switches it on. It lives beside the
   * folds because it is a preference about the pane, not a filter on the rows a
   * person is reading now.
   */
  putAway?: Record<string, boolean>;
  /**
   * What a press on one of the pane's controls does.
   *
   * The layout is pure and cannot press anything itself, so the pane hands each
   * control the action it carries, and the entry is the one that knows what to
   * do with it.
   */
  onPress?: (element: string) => void;
  /** Session counts are read from the same roster; they are not a second source. */
  titles?: Record<string, string>;
  /** What a press on a row does, when the caller answers; a pane without it draws inert rows. */
  actions?: PaneActions;
  /** The reply keys already sent from a pane, newest last, so a replied job is not asked again. */
  replied?: string[];
  /**
   * How long a reply recorded as on its way, and never recorded as sent, waits
   * before its row says it may not have been sent (`pane.replyPendingSeconds`).
   */
  replyPendingSeconds?: number;
  /**
   * The pending replies this pane cleared, each as its reply key and the time it
   * was recorded, so the row offers the field again before the next reading.
   */
  cleared?: string[];
  /** Why replies are paused, when the helper last refused one for the whole machine. */
  paused?: RepliesPaused | null;
  /** Whether the surface draws a text field, so a reply is typed rather than copied. */
  fields?: boolean;
  /**
   * The state a press on one of the headline figures narrowed the pane to.
   *
   * Absent or null is the whole fleet. A narrowed pane draws the same figures
   * and the same headings, so the numbers still count everything; only the rows
   * under them are the ones in that state, and a line says so.
   */
  focus?: Focus | null;
  /**
   * Whether the pane works out its own open, because the pane opened while
   * something failed and the person has not said otherwise.
   *
   * It opens the sections that hold a failure on those rows and folds the rest
   * where they are. Nothing leaves the pane: the section picker names every
   * section, and a heading the pane drops is a place the picker promises and
   * the pane does not draw. It is worked out on each paint from the reading
   * being drawn and never held, and a fold the person pressed outranks it: a
   * section the configuration folded opens itself for a failure, and a section
   * the person folded stays folded on the next paint.
   */
  focusAuto?: boolean;
  /** The rows a person pressed open, by the key the row carries. */
  details?: Record<string, true>;
  /** The item keys a person dismissed from the band, so the inbox hides the same ones. */
  dismissed?: readonly string[];
  /** This session's own id, so its own job is not counted as needing the person. */
  sessionId?: string;
  /** How long a blocked job waits before it is parked rather than waiting (`band.waitingJobSeconds`). */
  waitingJobSeconds?: number;
};

/** The three states a headline figure narrows the pane to. */
export type Focus = "working" | "waiting" | "failed";

/** The address of a press on one of the headline figures. */
export const FOCUS_PREFIX = "fleet.focus.";
/** The address of the press that widens a narrowed pane again. */
export const FOCUS_CLEAR = "fleet.focus.clear";
/** The address of a press that opens the rest of a row. */
export const DETAILS_PREFIX = "fleet.details.";
export const SUBGROUP_PREFIX = "fleet.subgroup.";

/**
 * Whether a row is one the focused figure counted.
 *
 * The test is the one the figure's own count makes, written against the state
 * word: a job that waits is the one its provider calls blocked, a job that
 * worked is one short of a terminal state, and a failure is failed or error.
 * A pull request carries the same failed word. Reading the words the same way
 * in both places is what keeps a figure and its press from disagreeing, and the
 * press draws one section's rows only, so a worktree's "active" or a pacer
 * slot's "working" is never mistaken for what the figure counted.
 */
export function focusMatches(state: string | undefined, focus: Focus): boolean {
  if (state === undefined) {
    return false;
  }
  if (focus === "failed") {
    // A job whose provider says error ended in failure the same way, and the
    // figure counts both, so the press must draw both.
    return state === "failed" || state === "error";
  }
  if (focus === "waiting") {
    // A job that waits on a person carries the word the roster counts.
    return state === "blocked";
  }
  return state !== "blocked" && !TERMINAL_STATES.has(state);
}

/**
 * The sections whose rows each headline figure counts.
 *
 * A figure counts one source's rows and says nothing about another's, so the
 * press that narrows the pane to it draws those rows and no others: a worktree
 * carries the word "active" for a fact the working figure never counted, and a
 * pacer slot carries "working" and "waiting" for its own. The failed figure
 * counts a job and a pull request alike, and those are the two it draws.
 */
const FOCUS_SECTIONS: Record<Focus, readonly string[]> = {
  working: ["sessions"],
  waiting: ["sessions"],
  failed: ["sessions", "prs"],
};

/** The section a group is drawn for, read from the key its own fold carries. */
function sectionOf(group: Group): string {
  const key = group.toggle?.key ?? "";
  return key.startsWith(TOGGLE_PREFIX) ? key.slice(TOGGLE_PREFIX.length) : "";
}

/** The fold each section of a pane was drawn with, by section name: true folded. */
export function drawnFolds(pane: Pane): Record<string, boolean> {
  const folds: Record<string, boolean> = {};
  for (const group of pane.groups) {
    const name = sectionOf(group);
    if (name !== "") {
      folds[name] = group.collapsed === true;
    }
  }
  return folds;
}

/** Everything that can decide whether a drawn section is folded. */
export type FoldInputs = {
  /** The one-section view: null when there is none, true on this section, false on another. */
  viewed: boolean | null;
  /** This session's fold press on the section: true folded, false open, undefined none. */
  pressed: boolean | undefined;
  /** Whether a filter is at work and holds rows in this section. */
  filtered: boolean;
  /**
   * The pane's own open on what failed: true when it is at work and this
   * section holds a failure. A failure elsewhere has no say here.
   */
  failed: boolean;
  /** The configuration's `collapsed`. */
  configured: boolean;
};

/**
 * Whether a drawn section is folded: the strongest input that has a say wins.
 *
 * A one-section view opens its section and folds every other. Under it, a fold
 * the person pressed in this session; under that, a filter, which opens the
 * sections holding its rows; under that, the pane's own open on what failed,
 * which opens the sections holding a failure and folds nothing; and the
 * configuration last, which is what every section without a failure keeps. The
 * order is docs/pane-design.md's, and this is the one place it is written as
 * code.
 */
export function sectionFolded(inputs: FoldInputs): boolean {
  if (inputs.viewed !== null) {
    return !inputs.viewed;
  }
  if (inputs.pressed !== undefined) {
    return inputs.pressed;
  }
  if (inputs.filtered) {
    return false;
  }
  if (inputs.failed) {
    return false;
  }
  return inputs.configured;
}

/** The address a press carries back for a job's attach command. */
export const JOB_PREFIX = "fleet.job.";
/** The address of a waiting job's reply field. */
export const REPLY_PREFIX = "fleet.reply.";
/** The address of a waiting job's suggestion, pressed to copy it where no field is drawn. */
export const SUGGEST_PREFIX = "fleet.suggest.";
/** The address of a reply that may not have been sent, pressed to clear it and send again. */
export const RESEND_PREFIX = "fleet.resend.";
/** The address of the press that clears answered replies when replies are paused. */
export const PRUNE_PREFIX = "fleet.prune.";
/** The address of a reply whose record does not read, pressed to clear that record. */
export const UNREADABLE_PREFIX = "fleet.unreadable.";
/** How long a pending reply waits before it reads as maybe not sent, until a reading says. */
export const REPLY_PENDING_SECONDS = 120;
/** The address of a worktree's cleanup press. */
export const WORKTREE_PREFIX = "fleet.worktree.";
/** The address of the skills section's status line, pressed to copy the report command. */
export const SKILL_REPORT = "fleet.skills.report";
/** The address of the Session Context drift refresh press. */
export const CONTEXT_REFRESH = "fleet.context.refresh";
/** The address prefix of an individual drifted context item refresh press. */
export const CONTEXT_ITEM_REFRESH_PREFIX = "fleet.context.item.";
/** The address of the Session Context /compact press. */
export const CONTEXT_COMPACT = "fleet.context.compact";
/** The address prefix of an actionable warning press. */
export const WARNING_PREFIX = "fleet.warn.";

/**
 * The key a reply is remembered by: this job, the session it runs in, and the
 * hash of the whole question it was sent for. The time a job began waiting is
 * not the question: a job answered and asking again between two readings never
 * seemed to stop waiting, and its new question would read as answered. The
 * session is: a job restarted into another session asking the same words is
 * asking again, and the reply sent to the old session never reached it.
 */
export function replyKey(job: Job): string {
  return job.provider + ":" + job.id + ":" + (job.session_id ?? "") + ":" + (job.needs_hash ?? "");
}

/** The pending reply a row draws, unless this pane already cleared that very one. */
function pendingReply(job: Job, options: PaneOptions): { at: number } | null {
  const reply = job.reply;
  if (!reply || reply.state !== "pending") {
    return null;
  }
  return options.cleared?.includes(replyKey(job) + "@" + reply.at) ? null : reply;
}

/** The key a pane keeps for an unreadable record it cleared: the question's and the file's. */
export function unreadableKey(job: Job, id: string): string {
  return replyKey(job) + "@unreadable:" + id;
}

/**
 * Whether this pane cleared that very unreadable record. Another record for the
 * same question that goes bad later is another file with another id, so it is
 * drawn; a reading that names no file hides nothing on a clearing's word.
 */
function clearedUnreadable(id: string | null, job: Job, options: PaneOptions): boolean {
  return id !== null && (options.cleared?.includes(unreadableKey(job, id)) ?? false);
}

/**
 * What a reply sends: what was typed, exactly as typed, or the suggestion for a
 * field left blank; null for neither. Spacing and line breaks are the person's
 * words, so nothing is trimmed from a reply that has any.
 */
export function replyText(typed: string, suggested: string | null | undefined): string | null {
  if (typed.trim() !== "") {
    return typed;
  }
  const offered = suggested ?? "";
  return offered.trim() === "" ? null : offered;
}

/** A pull request's page, or null for a repository that is not `owner/name` or a missing number. */
export function prUrl(pull: { repo: string; number: number | null }): string | null {
  return pull.number !== null && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(pull.repo)
    ? "https://github.com/" + pull.repo + "/pull/" + pull.number : null;
}

/** The address a press carries back for a section's own fold control. */
export const TOGGLE_PREFIX = "fleet.section.";
/**
 * The address a press carries back for a section's "show all rows" control.
 *
 * A section past its ceiling holds rows back, and hover is the only way to see
 * them: a pointer is not on every surface, so the section that withholds rows
 * carries a control, and pressing it raises that ceiling for the session.
 */
export const SHOW_ALL_PREFIX = "fleet.showall.";
/** The address a press carries back for the picker's control over one section. */
export const HIDE_PREFIX = "fleet.hide.";
/** The address a press carries back for the control that folds every section. */
export const TOGGLE_ALL = "fleet.all";
/** The address a press carries back for the control that closes the pane. */
export const CLOSE = "fleet.close";
/** The two folds that act on every section at once. */
export const ALL_CONTROLS: readonly [{ key: string; label: string },
                                     { key: string; label: string }] = [
  { key: TOGGLE_ALL + ".collapse", label: "Collapse all" },
  { key: TOGGLE_ALL + ".expand", label: "Expand all" },
];

/**
 * What each section is called when the configuration does not say.
 *
 * A fallback rather than the answer: the schema declares a title per section and
 * the reading carries them, so this is what a reading written before they
 * travelled draws instead of a section with no heading at all.
 */
const DEFAULT_TITLES: Record<string, string> = {
  sessions: "Background sessions",
  session: "This session",
  prs: "Pull requests",
  worktrees: "Worktrees",
  context: "Session Context",
  skills: "Skills",
  load: "Load",
  pacer: "Pacer",
  warnings: "Warnings",
  keys: "Keys",
};

const TERMINAL_STATES = new Set(["done", "failed", "cancelled", "error", "stopped"]);

export function titleOf(name: string, options: PaneOptions): string {
  return shown(options.titles?.[name] ?? options.sections[name]?.title
    ?? DEFAULT_TITLES[name] ?? name).text;
}

/** A reader's state, as a group state. */
function groupState(state: string): GroupState {
  switch (state) {
    case "paused":
    case "disabled":
    case "empty":
    case "failed":
    case "stale":
    case "unavailable":
      return state;
    case "unconfigured":
      return "unavailable";
    default:
      return "ready";
  }
}

/** The reading of a group that failed but still holds rows from an earlier read. */
function partial(rows: Row[], state: string): GroupState {
  if (state === "failed" && rows.length > 0) {
    return "stale";
  }
  return groupState(state);
}

/**
 * Every string that came from a session, masked before it is placed on a row.
 *
 * A session writes its own name, its own question and its own detail, and any of
 * them can carry an account identifier or a sign-in. The pane is a display
 * surface: it masks on the way in, so a row cannot show what it was never meant
 * to show, and it says on the row that something was hidden rather than hiding it
 * silently.
 */
function shown(value: string | null | undefined, limit = DEFAULT_NAME_CHARACTERS): { text: string; masked: boolean } {
  const result = mask(value, limit);
  return { text: result.text, masked: result.rules.length > 0 };
}

function projectLabel(project: string | null | undefined): string {
  return project?.trim() ? project : "no project";
}

export function waiting(job: Job): boolean {
  return job.state === "blocked";
}

export function working(job: Job): boolean {
  return job.state === "working";
}

export function active(job: Job): boolean {
  return !waiting(job) && !working(job) && !TERMINAL_STATES.has(job.state);
}

/** A session that ended in failure, which is an outcome a person has to read. */
export function failed(job: Job): boolean {
  return job.state === "failed" || job.state === "error";
}

/**
 * What a press on a live job's title does: copy the line that opens it, or say
 * why there is none. A reading from before the line travelled carries none, and
 * the press says so rather than copying a guess at the provider's home.
 */
function attachPress(job: Job, title: string, options: PaneOptions): Control {
  const key = JOB_PREFIX + job.provider + "." + job.id;
  const command = job.attach_command;
  return {
    key,
    label: title,
    onPress: () => command
      ? options.actions?.copy(command, "the command that opens " + title)
      : options.actions?.refuse("no attach command for " + title
                                + ": this reading carries none; the next one will"),
  };
}

/**
 * The lines a waiting job draws under its question: the reply it suggests and
 * a field to send one, or the word that it was answered from here.
 *
 * The field needs a surface that draws one and a session to send to. Without
 * either, the suggestion is the control, and a press copies it for the person to
 * paste where the job is open.
 */
function replyLines(job: Job, options: PaneOptions): { lines: RowLine[]; field?: Row["field"] } {
  if (job.reply?.state === "unreadable" && !clearedUnreadable(job.reply.id, job, options)) {
    // The record is there but does not read: it holds the question for every
    // pane, this one too, so nothing is typed, and the press clears only it.
    return { lines: [{
      slots: [{ text: "this reply's record could not be read", color: "warning" }],
      press: { key: UNREADABLE_PREFIX + job.provider + "." + job.id,
               label: "Clear the record so a reply can be sent",
               onPress: () => options.actions?.clearUnreadable?.(job) },
    }] };
  }
  if (options.replied?.includes(replyKey(job)) || job.reply?.state === "sent") {
    return { lines: [{ slots: [{ text: "replied; if it stays waiting, press the job to open it",
                                 dim: true }] }] };
  }
  const pending = pendingReply(job, options);
  if (pending !== null) {
    // A reply recorded as on its way holds the question: no second one is typed.
    // Past its time it may never have gone, and the person is told and offered
    // to send again, which clears it first.
    const waited = options.replyPendingSeconds ?? REPLY_PENDING_SECONDS;
    // One dated ahead of now would never come of age by waiting; it is offered
    // the press at once, as the helper's own stale release takes it.
    const age = options.now - pending.at;
    if (age >= 0 && age < waited) {
      return { lines: [{ slots: [{ text: "a reply is on its way", dim: true }] }] };
    }
    return { lines: [{
      slots: [{ text: "your reply may not have been sent", color: "warning" }],
      press: { key: RESEND_PREFIX + job.provider + "." + job.id, label: "Send again",
               onPress: () => options.actions?.resend?.(job) },
    }] };
  }
  const lines: RowLine[] = [];
  const paused = options.paused ?? null;
  if (paused !== null) {
    // The helper refused a reply for the whole machine: the row says why, masked.
    // Too many held markers is cleared by a press and draws no field until then;
    // an unsafe lock names its fix and keeps the field, since a retry once it is
    // fixed is what ends the pause.
    const why: RowLine = { slots: [{ text: "replies are paused: " + shown(paused.reason).text,
                                     color: "warning" }] };
    if (paused.kind === "full") {
      return { lines: [{ ...why, press: { key: PRUNE_PREFIX + job.provider + "." + job.id,
                                          label: "Clear answered replies",
                                          onPress: () => options.actions?.clearAnswered?.() } }] };
    }
    lines.push(why);
  }
  const suggested = (job.suggested_reply ?? "").trim();
  const canSend = options.fields === true && Boolean(job.session_id) && options.actions !== undefined;
  if (suggested) {
    const display = shown(job.suggested_reply_display ?? suggested).text;
    const words: Slot[] = [{ text: "suggests:", dim: true }, { text: display }];
    lines.push(canSend ? { slots: words, italic: true } : {
      slots: [...words, { text: " \u00b7 press to copy", dim: true }],
      italic: true,
      press: { key: SUGGEST_PREFIX + job.provider + "." + job.id,
               label: "Copy the suggested reply",
               onPress: () => options.actions?.copy(suggested, "the reply " + job.name + " suggests", display) },
    });
  }
  if (!canSend) {
    return { lines };
  }
  return {
    lines,
    field: {
      key: REPLY_PREFIX + job.provider + "." + job.id,
      label: "reply",
      placeholder: suggested ? "Enter alone sends the suggested reply" : "type a reply",
      submitLabel: "send",
      onSubmit: (value: string) => options.actions?.reply(job, value),
    },
  };
}

/** The last part of a path, which is what a program is called by. */
function baseName(word: string): string {
  // Both separators: a job on Windows records `C:\work\run.py`, and a name cut
  // at a backslash is the same name.
  const parts = word.split(/[\\/]/).filter((part) => part !== "");
  if (parts.length === 0) {
    return "";
  }
  const last = parts[parts.length - 1]!;
  // The state file cuts a long command line, and a name cut in two says
  // nothing: the folder above it is what is still readable.
  if (parts.length > 1 && /(…|\.\.\.)$/.test(last)) {
    return parts[parts.length - 2]!;
  }
  return last;
}

/**
 * Programs a command line puts in front of the work rather than doing it: a
 * shell, the environment one, a scripting host. The test is a shape rather than
 * a list, so a versioned or dotted name is read as what it is.
 */
const INTERPRETER = /^(?:(?:ba|z|da|k)?sh|env|node|py(?:thon)?[\d.]*)$/;
/** Words that start a shell's own control flow, which names no program. */
const SHELL_WORDS = new Set(["until", "while", "for", "if", "cd", "echo", "export", "test"]);

/**
 * What a shell entry in a job's state is doing, in the words a person reads.
 *
 * The state file records the whole command line, with its arguments,
 * redirections and log paths, and drawn as written it put a wall of text under
 * every session. What the line is for is the name of the work: the program a
 * shell was handed, or the command a pacer-wrapped run was asked to run. An
 * empty answer is a command line this cannot name, and the row says only that
 * a shell is running.
 */
export function shortCommand(label: string): string {
  let text = shown(label).text.trim();
  // A leading assignment configures the command rather than naming it, and a
  // value may be quoted with spaces in it.
  for (;;) {
    const assignment = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.exec(text);
    if (assignment === null) {
      break;
    }
    text = text.slice(assignment[0].length);
  }
  // A command a runner wrapped is known by what it was asked to run, after the
  // `--` that separates the runner's own flags from the command.
  const wrapped = /\brun\b.*?\s--\s(.+)$/s.exec(text);
  if (wrapped !== null) {
    text = wrapped[1]!.trim();
  }
  // A line that chains commands is known by the first one: what follows a
  // separator is another command's work, not this one's argument.
  const chained = [";", "|", "&&"].map((mark) => text.indexOf(mark))
    .filter((index) => index >= 0);
  if (chained.length > 0) {
    text = text.slice(0, Math.min(...chained));
  }
  const words = text.split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) {
    return "";
  }
  let first = baseName(words[0]!);
  let rest = words.slice(1);
  if (INTERPRETER.test(first)) {
    // A flag where a script would be says the host takes its input from the
    // command itself, and the interpreter is all there is to name.
    if (rest.length === 0 || rest[0]!.startsWith("-")) {
      return first;
    }
    first = baseName(rest[0]!);
    rest = rest.slice(1);
  }
  if (first === "" || SHELL_WORDS.has(first)) {
    return "";
  }
  // The arguments that say what the command works on: no flags, no paths, no
  // redirections, and nothing long enough to be a line of its own.
  const kept = rest
    .filter((word) => !/^[-\d<>|&;!"'`]/.test(word) && !word.includes("/") && word.length <= 14)
    .slice(0, 2);
  return [first, ...kept].join(" ").slice(0, 32);
}

/**
 * The subagent tasks a working job has started and not finished, one line each,
 * the rest counted. A job between turns lists none: what it started is not
 * running while it waits for its next turn.
 *
 * A shell entry is drawn by what it runs rather than by its command line, and
 * two entries that name the same work are drawn once: a session running the
 * same script twice is one thing to read, not two identical lines.
 */
function fanLines(job: Job, options: PaneOptions): RowLine[] {
  if (job.activity === "idle") {
    return [];
  }
  const open = (job.fan ?? []).filter((entry) => entry.startedAt !== undefined
                                                && entry.doneAt === undefined);
  const listed = Math.max(0, options.geometry.fanLines);
  const seen = new Set<string>();
  const lines: RowLine[] = [];
  for (const entry of open) {
    if (lines.length >= listed) {
      break;
    }
    const shelled = entry.kind === "shell";
    // A line naming no program is a shell's own control flow: a loop polling
    // for something to finish. That is worth saying in words of its own.
    const word = shelled ? shortCommand(entry.label) || "a shell loop" : shown(entry.label).text;
    const kind = shelled ? "running" : shown(entry.kind).text;
    const said = kind + " " + word;
    if (seen.has(said)) {
      continue;
    }
    seen.add(said);
    // The state file dates a task in milliseconds, and marks one it started
    // without a time with 0: that one is running, and its age is unknown.
    const started = entry.startedAt as number;
    const age = started > 0 ? [{ text: " \u00b7 " + durationText(Math.max(0, options.now - started / 1000)),
                                 dim: true }] : [];
    lines.push({ slots: [{ text: kind, color: "suggestion" }, { text: word }, ...age] });
  }
  if (open.length > lines.length) {
    lines.push({ slots: [{ text: (open.length - lines.length) + " more running", dim: true }] });
  }
  return lines;
}

/** A live job's press, reply lines and subagent tasks, added to the row it draws as. */
function withJobActions(row: Row, job: Job, options: PaneOptions): Row {
  const lines: RowLine[] = [...(row.lines ?? [])];
  let field: Row["field"];
  if (waiting(job)) {
    const reply = replyLines(job, options);
    lines.push(...reply.lines);
    field = reply.field;
  } else {
    lines.push(...fanLines(job, options));
  }
  return { ...row, press: attachPress(job, row.title, options),
           ...(lines.length ? { lines } : {}), ...(field ? { field } : {}) };
}

/**
 * A finished job, drawn quiet under the live ones: what it was, who ran it,
 * when it finished and what it left as its last word. It has no bar, since a
 * finished job's context share says nothing about anything still to do.
 */
function finishedRow(row: Row, job: Job, options: PaneOptions): Row {
  const meta = row.meta.filter((slot) => !/^ \u00b7 (\d|waiting|mid-turn|between)/.test(slot.text));
  const ended = job.since === null || job.since === undefined ? null : options.now - job.since;
  if (ended !== null) {
    meta.push({ text: " \u00b7 finished " + ageText(Math.max(0, ended)) });
  }
  return {
    ...row,
    key: sessionRowKey(job),
    ...(job.attach_command ? { press: attachPress(job, row.title, options) } : {}),
    dim: true,
    meta,
    slot: [{ text: shown(job.state).text, dim: true }],
    figures: row.figures?.map((slot) => ({ ...slot, dim: true })),
    bar: undefined,
  };
}

/**
 * The project a session works for, as the words a row opens with.
 *
 * It used to be a column of its own, drawn to the longest name in the reading:
 * a session that started or finished moved every row's state word, and the
 * column stood empty for every session whose folder no repository owns. It is
 * the first thing the row says instead, where a reader meets it before the
 * provider and the age.
 */
function withProject(job: Job, text: string): string {
  const project = job.project ? projectLabel(job.project) : "";
  return project === "" ? text : shown(project, project.length).text + " · " + text;
}

function jobRow(job: Job, options: PaneOptions): Row {
  const name = shown(job.name, job.name.length);
  const question = shown(job.needs);
  const detail = shown(job.detail);
  const meta: Slot[] = [{ text: withProject(job, shown(job.label).text) }];
  if (job.session_id) {
    meta.push({ text: " \u00b7 session " + shown(job.session_id, 8).text });
  }
  const age = job.since === null || job.since === undefined
    ? null
    : options.now - job.since;
  if (age !== null && age >= 60) {
    // A job waiting for an answer has been waiting that long; anything else in a
    // live state entered it that long ago.
    meta.push({ text: " \u00b7 " + (waiting(job) ? "waiting " + durationText(age)
                                            : ageText(age)) });
  }
  if (job.activity === "busy") {
    meta.push({ text: " \u00b7 mid-turn" });
  } else if (job.activity === "idle") {
    meta.push({ text: " \u00b7 between turns" });
  }
  const saying = waiting(job)
    ? [{ text: "Waiting for you", color: "warning" as const }]
    : working(job)
      ? [{ text: "Working", color: "success" as const }]
      : active(job)
        ? [{ text: shown(job.state).text, color: "success" as const }]
        : [{ text: shown(job.state).text, dim: true }];
  // The state word, where every row of the section ends: the project leads the
  // row's words instead of holding a column that was empty for most sessions.
  const slot: Slot[] = [...saying];
  // What a person opens the row for: where it runs, under which provider, for
  // how long, and the line that puts them in front of it. All of it was read
  // already; none of it earns a line on a row at rest.
  const opened: Slot[] = [];
  if (job.cwd) {
    opened.push({ text: "folder " + shown(job.cwd).text });
  }
  opened.push({ text: "provider " + shown(job.provider).text
                      + (job.session_id ? " \u00b7 session " + shown(job.session_id).text : "") });
  if (job.since !== null && job.since !== undefined) {
    opened.push({ text: "in this state for " + durationText(options.now - job.since) });
  }
  if (job.attach_command) {
    opened.push({ text: shown(job.attach_command).text });
  }
  return {
    // The row is named across readings, so a press that opens it survives a
    // filter or a fresh reading rather than landing on another row's place.
    key: sessionRowKey(job),
    wholeName: true,
    title: name.text,
    // The job's own state word, which is what the dot beside the name is for:
    // the slot at the right says the same thing in words for a reader who
    // wants them, and neither is a guess.
    state: job.state,
    meta,
    slot: name.masked || question.masked
      ? [...slot, { text: " \u00b7 " + MASK, dim: true }]
      : slot,
    detail: question.text || detail.text || undefined,
    ...(opened.length ? { details: opened } : {}),
  };
}

/** A model identifier the way a person says it: `claude-opus-5-5` as `opus 5.5`. */
export function modelName(model: string): string {
  return shown(model).text.replace(/^claude-/, "").replace(/-\d{8}$/, "").replace(/-(\d+)-(\d+)$/, " $1.$2")
    .replace(/-(\d+)$/, " $1");
}

/** Each effort word in a color of its own, always beside the word it repeats. */
const EFFORT_COLORS: Record<string, Slot["color"]> = {
  low: "subtle", medium: "text", high: "suggestion", xhigh: "planMode", max: "claude",
};

/**
 * What an agent spent, in the words its source allows.
 *
 * The host's own figure is drawn as it is. An estimate at configured rates is
 * drawn as one, and a total read from the end of a long transcript is drawn as
 * the floor it is: the session spent at least that, and a bare figure would say
 * it spent exactly that.
 */
export function spentText(agent: AgentFigures): string | null {
  if (agent.costUsd === undefined) {
    return null;
  }
  const figure = money(agent.costUsd);
  if (agent.lowerBound || agent.costSource === "floor") {
    return "at least " + figure.replace(/^~/, "");
  }
  return agent.costSource === "estimate" && !figure.startsWith("~") ? "~" + figure : figure;
}

/**
 * What a card's cost was priced from: the provider's card read now, one kept
 * from an earlier read with its age, or the shipped table. Null when the read
 * carried no account, which says nothing rather than guess.
 */
export function ratesText(agent: AgentFigures, now: number): string | null {
  const account = agent.rates;
  if (!account) {
    return null;
  }
  if (account.state === "live") {
    return "live rates";
  }
  if (account.state === "cached" && account.checkedAt !== null) {
    // The age in its largest whole unit: the card says how stale, not to the minute.
    const age = Math.max(0, now - account.checkedAt);
    const unit = age >= 86_400 ? Math.floor(age / 86_400) + "d"
      : age >= 3_600 ? Math.floor(age / 3_600) + "h" : Math.max(1, Math.floor(age / 60)) + "m";
    return "rates " + unit + " old";
  }
  return "table rates";
}

/**
 * What each model a session ran cost, when it ran more than one: each at its
 * own model's rate, dearest first, and a model no rate prices said to be so
 * rather than drawn as nothing. Null for a session on one model, whose card
 * figure already is that model's cost.
 */
export function modelSplitText(agent: AgentFigures): string | null {
  const rows = agent.models ?? [];
  if (rows.length < 2) {
    return null;
  }
  const parts = rows.map((row) => {
    const name = row.model ? modelName(row.model) : "unnamed model";
    if (row.costUsd === null) {
      return name + " not priced";
    }
    const figure = money(row.costUsd);
    return name + " " + (figure.startsWith("~") ? figure : "~" + figure);
  });
  return "by model: " + parts.join(" · ");
}

/** Every token a session's turns moved: what it sent, wrote and read from the cache, and wrote back. */
export function tokensOf(agent: AgentFigures): number | null {
  const counts = agent.tokens;
  if (!counts) {
    return null;
  }
  return counts.input + counts.cacheWrite + counts.cacheRead + counts.output;
}

/**
 * The share of its context window a session's last turn filled, when the
 * window is known and the turn fits it.
 *
 * A turn larger than the configured window says the window is wrong for this
 * session, not that it is full: drawn as a share it would read "100%" for a
 * session with room to spare, so it is drawn in tokens instead.
 */
function contextShare(agent: AgentFigures): number | null {
  if (agent.contextTokens === undefined || !agent.contextWindow
      || agent.contextTokens > agent.contextWindow) {
    return null;
  }
  return Math.max(0, (agent.contextTokens / agent.contextWindow) * 100);
}

/**
 * How long a session has run: to now while it lives, to its last turn once it
 * has ended.
 *
 * It starts at the earlier of the roster's start and the transcript's first
 * turn. The roster dates the process, and a session resumed into a new process
 * keeps its transcript: dated by the process alone, a session that has spent
 * for hours reads as minutes old.
 */
function elapsedOf(job: Job, agent: AgentFigures | undefined, now: number): number | null {
  const starts = [job.started_at, agent?.firstActivity].filter(
    (value): value is number => typeof value === "number");
  if (!starts.length) {
    return null;
  }
  const end = TERMINAL_STATES.has(job.state) ? agent?.lastActivity ?? job.since : now;
  return end == null ? null : Math.max(0, end - Math.min(...starts));
}

/**
 * A background session as a card: what it is, what it runs on, what it has
 * spent, and how far through its own plan it is.
 *
 * The step bar is drawn from the session's task list and from nothing else. A
 * session that keeps no list has no denominator, so its bar is the share of the
 * context window its last turn filled, labeled as that, because the two are
 * different measurements and a bar must say which one it is.
 */
function agentRow(job: Job, agent: AgentFigures, options: PaneOptions): Row {
  const base = jobRow(job, options);
  if (agent.state !== "ready") {
    const reason = agent.state === "empty" ? "No turns recorded yet."
      : "Figures unreadable: " + shown(agent.reason ?? agent.state).text + ".";
    return { ...base, note: { text: reason, color: agent.state === "failed" ? "warning" : undefined,
                              dim: agent.state !== "failed" || undefined } };
  }
  const title = agent.title ? shown(agent.title, agent.title.length) : null;
  // Who runs it, under the title: the provider, the model and the effort.
  const meta: Slot[] = [{ text: withProject(job, shown(job.label).text) }];
  if (agent.model) {
    meta.push({ text: " \u00b7 " + modelName(agent.model) });
  }
  if (agent.effort) {
    meta.push({ text: " \u00b7 " + shown(agent.effort).text, color: EFFORT_COLORS[agent.effort] ?? "text" });
  }
  const steps = agent.steps;
  const listed = steps !== null && steps !== undefined && steps.total > 0;
  const share = contextShare(agent);
  const details: Slot[] = [];
  const lines: RowLine[] = [];
  const phase = steps?.phase ? shown(steps.phase).text : "";
  const progress = listed && steps
    ? steps.done + " / " + steps.total + " steps" + (phase ? " · " + phase : "")
    : share !== null ? share.toFixed(0) + "% of the context window" : "";
  if (progress) lines.push({ slots: [{ text: progress, dim: true }] });
  if (!listed && phase) lines.push({ slots: [{ text: "Now: " + phase }] });
  if (share !== null && listed) {
    details.push({ text: share.toFixed(0) + "% context" });
  } else if (share === null && agent.contextTokens !== undefined) {
    details.push({ text: tokens(agent.contextTokens) + " in context" });
  }
  const moved = tokensOf(agent);
  if (moved !== null) {
    details.push({ text: (agent.lowerBound ? "at least " : "") + tokens(moved) + " tokens" });
  }
  const rates = ratesText(agent, options.now);
  if (rates !== null) details.push({ text: rates, dim: true });
  if (details.length) lines.push({ slots: details });
  const split = modelSplitText(agent);
  if (split !== null) lines.push({ slots: [{ text: split, dim: true }] });
  return {
    ...base,
    title: title ? title.text : base.title,
    meta,
    lines: lines.length ? lines : undefined,
    slot: title?.masked && !base.slot.some((slot) => slot.text.includes(MASK))
      ? [...base.slot, { text: " \u00b7 " + MASK, dim: true }] : base.slot,
    // Why the totals are a floor, in the reader's own words where it gave them:
    // a transcript longer than the bound and a subagent transcript nobody could
    // read are different reasons, and the sentence for one would name the wrong
    // cause for the other.
    note: agent.lowerBound
      ? { text: agent.reason
          ? "Totals are a floor: " + shown(agent.reason).text + "."
          : "Totals are from the end of a long transcript.", dim: true } : undefined,
  };
}

/**
 * The strip a sessions heading carries: what the shown sessions spent, the
 * tokens they moved, and the longest any of them has run.
 *
 * A sum is only as exact as its least exact part: one estimate makes the total
 * an estimate, and one floor, or one session nobody could price, makes it a
 * floor. Drawn as anything more certain, the strip would claim what no card does.
 */
export function agentStrip(jobs: Job[], now: number): Slot[] {
  const agents = jobs.map((job) => job.agent).filter(
    (agent): agent is AgentFigures => agent !== undefined && agent.state === "ready");
  if (!agents.length) {
    return [];
  }
  // A card that could not be read spent something nobody counted, so a sum
  // without it is a floor. An empty one has no turns and spent nothing.
  const unread = jobs.some((job) => job.agent !== undefined
    && job.agent.state !== "ready" && job.agent.state !== "empty");
  let cost = 0;
  let priced = 0;
  let floor = unread;
  let estimated = false;
  let moved = 0;
  for (const agent of agents) {
    if (agent.costUsd === undefined) {
      floor = true;
    } else {
      cost += agent.costUsd;
      priced += 1;
      estimated = estimated || agent.costSource === "estimate";
    }
    floor = floor || agent.lowerBound === true || agent.costSource === "floor";
    moved += tokensOf(agent) ?? 0;
  }
  const strip: Slot[] = [];
  // With nothing priced there is no sum to state: "at least $0.00" is true and
  // says nothing a reader can use.
  if (priced) {
    const figure = money(cost);
    strip.push({ text: floor ? "at least " + figure.replace(/^~/, "")
                   : estimated && !figure.startsWith("~") ? "~" + figure : figure,
                 color: "text", bold: true });
  }
  const anyFloor = unread || agents.some((agent) => agent.lowerBound);
  strip.push({ text: (strip.length ? "  " : "") + (anyFloor ? "at least " : "")
                 + tokens(moved) + " tokens", dim: true });
  let longest = 0;
  for (const job of jobs) {
    longest = Math.max(longest, elapsedOf(job, job.agent, now) ?? 0);
  }
  if (longest > 0) {
    strip.push({ text: "  " + durationOf(longest * 1000) + " longest", dim: true });
  }
  return strip;
}

/** The longest check name a row states, so a long one leaves room for the dots. */
const CHECK_NAME_CELLS = 32;

function pullRequestRow(pull: PullRequest): Row {
  const label = pull.checks === "pass" ? "checks passed"
    : pull.checks === "fail" ? "checks failed"
      : pull.checks === "pending" ? "checks pending"
        : "no checks";
  const color = pull.checks === "fail" ? "error"
    : pull.checks === "pass" ? "success"
      : pull.checks === "pending" ? "warning" : "subtle";
  // A failing check is named where the verdict would be, so what broke is read
  // without opening the page; a check the reader could not name is not guessed.
  const runs = pull.check_runs;
  const failing = (runs ?? []).filter((run) => run.state === "fail" && run.name);
  const named = failing.length
    ? fit(shown(failing[0]?.name).text, CHECK_NAME_CELLS)
      + (failing.length > 1 ? " and " + (failing.length - 1) + " more" : "") + " failed"
    : null;
  const slots: Slot[] = [named === null ? { text: label, color } : { text: named, color: "error" }];
  if (pull.is_draft) {
    slots.unshift({ text: "draft", dim: true });
  }
  const page = prUrl(pull);
  const repo = shown(pull.repo_display ?? pull.repo).text;
  return {
    key: "pr:" + pull.repo + "#" + String(pull.number),
    title: (pull.number === null ? "" : "#" + pull.number + " ") + shown(pull.title).text,
    ...(page ? { link: page } : {}),
    state: pull.checks === "pass" ? "passed"
      : pull.checks === "fail" ? "failed"
        : pull.checks === "pending" ? "pending" : "unknown",
    // The project the pull request belongs to is the root above it, drawn
    // once for its rows rather than repeated on every one.
    meta: [...(pull.branch ? [{ text: shown(pull.branch).text }] : [])],
    // The owner the row could not spend its width on is one hover away, so
    // nothing the repository states is lost.
    ...(pull.repo.includes("/") ? { note: { text: repo, dim: true } } : {}),
    slot: slots,
    // A reading from before checks were listed one by one has no dots to draw.
    ...(runs === undefined ? {}
      : { checks: { states: runs.map((run) => run.state), more: pull.check_runs_more ?? 0 } }),
    details: [
      ...(pull.repo ? [{ text: "repository " + repo }] : []),
      ...(pull.branch ? [{ text: "branch " + shown(pull.branch).text }] : []),
      ...(page ? [{ text: shown(page).text }] : []),
      ...(runs === undefined ? []
        : [{ text: runs.length + " check" + (runs.length === 1 ? "" : "s") + " read"
                  + (failing.length ? ", " + failing.length + " failing" : "")
                  + (pull.check_runs_more ? ", " + pull.check_runs_more + " not listed" : "") }]),
    ],
  };
}

/** How a finding's scope is said on its row; his own skills carry no label. */
const SKILL_SCOPES: Record<string, string> = {
  builtin: "built-in", synced: "synced copy", installed: "installed plugin", other: "other folder",
};

/** One skill finding: its target, its score, and whether a read found it new. */
function skillRow(item: SkillItem, isNew: boolean): Row {
  const meta: Slot[] = [{ text: shown(item.target).text }];
  if (item.score !== null) {
    meta.push({ text: " \u00b7 score " + item.score });
  }
  const scope = item.scope === undefined ? undefined : SKILL_SCOPES[item.scope];
  // A name the map does not hold, including one every object inherits, is no
  // label rather than the text of a function the object carries.
  if (typeof scope === "string") {
    meta.push({ text: " \u00b7 " + scope, dim: true });
  }
  return {
    title: (isNew ? "* " : "") + shown(item.name).text,
    meta,
    slot: [{ text: shown(item.verdict).text, color: item.verdict === "flagged" ? "error" : "warning" }],
    note: item.issue ? { text: shown(item.issue).text, color: "warning" } : undefined,
  };
}

/** What happens to a worktree next, by its state, in the words the last pane used. */
export function worktreeNextStep(tree: Worktree): string {
  switch (tree.state) {
    case "active":
      return "in use";
    case "held":
      return "a running process has it open; cleaned after it exits";
    case "merged":
      if (tree.merge_evidence === "local-changes") return "local changes remain in this checkout";
      if (tree.merge_evidence === "unconfirmed") return "could not confirm this checkout is finished";
      if (tree.merge_evidence === "finished" && !tree.change_state) return "branch changes are in the base branch";
      return tree.change_state === "MERGED"
        ? "cleaned automatically at the next daily prune"
        : "no changes yet; press to copy cleanup if unused";
    case "preserved":
      return "not merged; archived copy kept; press to copy cleanup if abandoned";
    case "unknown": {
      const why = tree.error ? shown(tree.error).text
        : cleanupWithheld(tree) ?? "probe unavailable";
      return why.startsWith("could not ") ? why : "could not check: " + why;
    }
  }
}

/** "4m", "2h", "3d": a short age, rounded down, as the owner note says it. */
function shortAge(seconds: number): string {
  if (seconds < 3600) {
    return Math.max(0, Math.floor(seconds / 60)) + "m";
  }
  if (seconds < 86_400) {
    return Math.floor(seconds / 3600) + "h";
  }
  return Math.floor(seconds / 86_400) + "d";
}

/**
 * Who last moved a worktree's change and how long ago, worded by what the tree
 * is doing: a live lane was last moved, a merged or preserved one is parked. A
 * change the controller recorded merged names no owner, since nobody holds it.
 */
export function worktreeOwnerNote(tree: Worktree, now: number): string {
  if (!tree.change_owner || tree.change_state === "MERGED") {
    return "";
  }
  // The controller records whoever moved the change, in their own words.
  const owner = shown(tree.change_owner).text;
  const at = tree.change_updated_at;
  if (at === undefined || at === null) {
    return " by " + owner;
  }
  if (tree.state !== "merged" && tree.state !== "preserved") {
    return " last moved " + shortAge(Math.max(0, now - at)) + " ago by " + owner;
  }
  return " parked " + shortAge(Math.max(0, now - at)) + " by " + owner;
}

/**
 * Why a worktree is offered no cleanup whatever line its document carried, or
 * null when nothing withholds one. A merge, an archive or a set of live holders
 * nobody could tell leaves nothing saying the work is safe to remove.
 */
function cleanupWithheld(tree: Worktree): string | null {
  if (tree.merge_evidence === "local-changes") return "local changes remain in this checkout";
  if (tree.merge_evidence === "unconfirmed") return "could not confirm this checkout is finished";
  if (tree.recheck_error) {
    return shown(tree.recheck_error).text;
  }
  if (tree.held || tree.state === "held") {
    return "a running process has it open";
  }
  if (tree.merged === null) {
    return "could not tell whether it is merged";
  }
  if (tree.archived === null) {
    return "could not tell whether a copy of it is archived";
  }
  if (tree.held === null) {
    return "could not check whether a process has it open";
  }
  return null;
}

/** Whether a press on this worktree would copy a cleanup line. */
function cleanupCopyable(tree: Worktree): boolean {
  return cleanupWithheld(tree) === null && !tree.cleanup_note && tree.cleanup_command !== "";
}

/** What a press on a worktree does: copy its cleanup line, or say why it has none. */
function cleanupPress(tree: Worktree, title: string, id: string, options: PaneOptions): Control {
  const withheld = cleanupWithheld(tree);
  const command = withheld === null ? tree.cleanup_command : "";
  const why = tree.error ? shown(tree.error).text
    : withheld !== null ? withheld
      : tree.branch ? "no cleanup command is configured (commands.cleanup)"
        : "its branch is unknown";
  return {
    key: WORKTREE_PREFIX + id,
    label: title,
    onPress: () => command
      ? options.actions?.copy(command, "cleanup for " + title)
      : options.actions?.refuse("no cleanup for " + title + ": " + why),
  };
}

/** The printable name in a bounded worktree record may exceed the default display limit. */
function worktreeName(value: string): string {
  return shown(value, Math.max(DEFAULT_NAME_CHARACTERS, value.length)).text;
}

/** Reader documents supply opaque identifiers. Older records have only paths. */
function worktreeIdentity(tree: Worktree): string {
  return tree.id ?? tree.path;
}

/** Old direct readings lack the reader's opaque IDs. Give colliding, unsafe
 * spellings distinct addresses without handing any of those spellings to the host. */
function worktreeAddresses(ids: string[]): Map<string, string> {
  const addresses = new Map<string, string>();
  const used = new Set(ids);
  let serial = 0;
  for (const id of [...used].sort()) {
    let address = id;
    if (worktreeName(id) !== id) {
      do { address = "masked-" + serial++; } while (used.has(address));
    }
    addresses.set(id, address);
  }
  return addresses;
}

function worktreeRow(tree: Worktree, id: string, options: PaneOptions): Row {
  const title = worktreeName(tree.name);
  const tone = worktreeToken(options.theme ?? THEME, tree.state);
  const withheld = cleanupWithheld(tree);
  const byHand = tree.cleanup_note ? shown(tree.cleanup_note).text : null;
  const reason = tree.recheck_error ? "Could not recheck: " + shown(tree.recheck_error).text
    : tree.error && tree.state !== "unknown" ? shown(tree.error).text : worktreeNextStep(tree);
  const step = byHand || withheld ? reason.replace(/; press to copy cleanup.*$/, "") : reason;
  const owner = worktreeOwnerNote(tree, options.now).trim();
  return {
    key: "worktree:" + id,
    title, wholeName: true, state: tree.state,
    meta: tree.branch ? [{ text: worktreeName(tree.branch) }] : [],
    before: [{ text: step + (byHand ? "; " + byHand : ""), color: tone,
               ...(tree.state === "merged" || tree.state === "preserved" ? { dim: true } : {}) }],
    ...(owner ? { lines: [{ slots: [{ text: owner, dim: true }] }] } : {}),
    ...(byHand === null ? { press: cleanupPress(tree, title, id, options) } : {}),
    slot: [{ text: tree.state, color: tone }],
    ...(byHand === null ? {
      details: [
        { text: "path " + worktreeName(tree.path) },
        ...(tree.project_root ? [{ text: "project root " + worktreeName(tree.project_root) }] : []),
        ...(tree.cleanup_command && !withheld ? [{ text: shown(tree.cleanup_command).text }] : []),
      ],
    } : {}),
    ...(tree.recheck_error && tree.checked_at !== undefined
      ? { note: { text: "not rechecked since " + ageText(options.now - tree.checked_at), color: "warning" } }
      : {}),
  };
}

/**
 * A group's summary: what it holds, counted once and named by what was observed.
 *
 * A group that failed does not report a count at all: the header says the count
 * is unknown, because a zero there would read as nothing running.
 */
function summary(slots: Slot[], group: GroupState, figuresFromRead = false): Slot[] {
  if (group === "paused" || group === "disabled") {
    return [];
  }
  // A source that did not answer has no figures: an unavailable group drawing
  // "0 open" or "none" states a fact about a machine nothing read. The figures
  // a reading did carry stay: a refused process list does not unread the
  // machine's CPU and memory, and stating them over the list it could not get
  // is what the heading is for. A builder says whether its slots are such a
  // reading, because a placeholder is shaped like a figure.
  if (group === "failed" || group === "unavailable") {
    return figuresFromRead ? slots : [{ text: "unknown", color: "error" }];
  }
  return slots;
}

function countSlot(count: number, label: string,
                   color?: Slot["color"]): Slot[] {
  return count > 0 ? [{ text: count + " " + label, ...(color ? { color } : {}) }] : [];
}

/**
 * A count that comes and goes, drawn as a quiet zero when there is none.
 *
 * Dropped at zero, every figure after it moved along the line each time it
 * came back, which on a pane that redraws every second reads as a jump.
 */
function primaryCount(count: number, label: string, color?: Slot["color"]): Slot[] {
  return [{ text: count + " " + label, ...(color ? { color } : {}) }];
}

function combine(parts: Slot[][]): Slot[] {
  const flat = parts.flat();
  return flat.map((slot, index) => index === 0 ? slot : { ...slot, text: "  " + slot.text });
}

/**
 * What each section says when it is switched off or has nothing to show.
 *
 * The layout knows how a failed source reads; only this layer knows that one
 * section holds running work and another holds open pull requests, so the wording
 * that names them belongs here.
 */
const SECTION_TEXT: Record<string, { disabled: string; empty: string }> = {
  sessions: { disabled: "Background jobs are disabled in configuration.",
              empty: "No background jobs in the configured sources." },
  // The engine reports this session's figures, so a document that says the old
  // payload source is off means only that the engine has not answered yet.
  session: { disabled: "Waiting for the engine to report this session's figures.",
             empty: "Waiting for the engine to report this session's figures." },
  prs: { disabled: "Pull requests are disabled in configuration.",
         empty: "No open pull requests in the configured repositories." },
  worktrees: { disabled: "Worktrees are disabled in configuration.",
               empty: "No worktrees under the configured roots." },
  context: { disabled: "Session Context is disabled in configuration.",
             empty: "No active session transcript read yet." },
  skills: { disabled: "Skills are disabled in configuration.",
            empty: "No findings in the configured scan folder." },
  load: { disabled: "The machine's load is switched off in configuration.",
          empty: "The process table held nothing to read." },
};

/**
 * The one digit that folds a section, by the place it holds in the order.
 *
 * Unique and stable within a pane, so a person learns it: the first section is
 * 1. Past the ninth there is no digit left, and a section without one is folded
 * by pressing its heading instead.
 */
function sectionHotkey(index: number): string | undefined {
  return index >= 0 && index < 9 ? String(index + 1) : undefined;
}

/**
 * What a control does when it is pressed: hand its address back to the caller.
 *
 * A pane built without a handler still draws its controls, and a press on one
 * then does nothing rather than throwing: the pane is a description, and what a
 * press means belongs to whoever drew it.
 */
function pressTo(options: PaneOptions, key: string): () => void {
  return () => options.onPress?.(key);
}

/** What a section a person added says when its command printed nothing. */
const CUSTOM_TEXT = { disabled: "This section is switched off in configuration.",
                      empty: "The command printed no rows." };

function sectionGroup(name: string, rows: Row[], state: GroupState, summarySlots: Slot[],
                      options: PaneOptions, extra: Partial<Group> = {},
                      figuresFromRead = false): Group {
  const choice = options.sections[name];
  const wording = SECTION_TEXT[name] ?? (name.startsWith(CUSTOM_PREFIX) ? CUSTOM_TEXT : undefined);
  const title = titleOf(name, options);
  // The configured fold is where a section starts. What outranks it, a press,
  // a filter, a failure or a view, is decided once for the whole pane, in
  // `paneFrom`, by `sectionFolded`.
  const collapsed = choice?.collapsed ?? false;
  // A section past its ceiling draws the first rows and says how many it held
  // back: one long section must not push every section after it off the pane.
  // A ceiling holds the rest of a long section back so one section cannot push
  // every section after it off the pane. A press on the section's control puts
  // that ceiling out of the way for the rest of the session. A pane narrowed to
  // one figure puts it out of the way too: the press asked for exactly the rows
  // that figure counted, and a failure a ceiling hid behind a passing row is a
  // figure whose row cannot be reached.
  const ceiling = options.focus
    ? undefined
    : options.shownAll?.[name] === true ? undefined : choice?.maxRows;
  const held = ceiling !== undefined && rows.length > ceiling ? rows.length - ceiling : 0;
  let withheld: Row[] = [];
  if (held > 0) {
    withheld = rows.slice(ceiling);
    rows = rows.slice(0, ceiling);
    summarySlots = [...summarySlots, { text: (summarySlots.length ? "  " : "") + held + " more",
                                       dim: true }];
    // The heading says how many are held back and the control is what opens
    // them: hover does it too, where there is a pointer and a surface that
    // draws one, and a row a person cannot open on their own surface is one
    // they have to take on trust.
    const key = SHOW_ALL_PREFIX + name;
    rows = [...rows, { key: "show-all", title: "show all rows", dim: true, meta: [], slot: [],
                       press: { key, label: "show all rows", onPress: pressTo(options, key) } }];
  }
  const stated = summary(summarySlots, state, figuresFromRead);
  return {
    name: title,
    title,
    summary: stated,
    // Rows are drawn whenever there are any. A state describes the read, and a
    // section can hold one thing that was read while another was not: Load's
    // meters are the machine's own answer, and on Windows there is no process
    // command by default, so the section is unavailable with two figures in
    // hand. A state word over an empty body hid them.
    rows,
    ...(withheld.length ? { held: withheld } : {}),
    state,
    collapsed,
    // The mark is the state, spelled out, so what is drawn is what is folded
    // rather than a word that has to be read against a legend.
    toggle: {
      key: TOGGLE_PREFIX + name,
      label: title,
      onPress: pressTo(options, TOGGLE_PREFIX + name),
      hotkey: sectionHotkey(options.sectionOrder.indexOf(name)),
    },
    disabledText: wording?.disabled,
    emptyText: wording?.empty,
    // Every section draws its own legend, in the one place that knows which
    // section it is: a legend configured and drawn by one section only is a
    // legend seven sections were promised and never got.
    legend: choice?.legend == null ? null : shown(choice.legend).text,
    // Every section whose rows end in a figure names that figure once, above
    // them: a word like "passed" or "merged" says what it is, and a bare
    // percentage or a check's verdict does not. The line is drawn at the rows'
    // own right edge, so the names sit over the figures they name.
    columns: COLUMN_NAMES[name] ?? (name.startsWith(CUSTOM_PREFIX) ? [{ text: "STATE" }] : undefined),
    ...extra,
  };
}

/** What a section's right-hand figures are, where the words beside them do not say. */
const COLUMN_NAMES: Record<string, Slot[]> = {
  // A session's right-hand cell is a state word ("working", "waiting on you"),
  // which names itself; a header for it only takes a line and, when the card is
  // narrow, draws as "S...".
  prs: [{ text: "CHECKS" }],
  worktrees: [{ text: "STATE" }],
  skills: [{ text: "VERDICT" }],
  warnings: [{ text: "REASON" }],
};

/** A token count in the unit a person reads it in, and never a rounded zero. */
export function tokens(value: number): string {
  if (Math.abs(value) >= 1_000_000) {
    return (value / 1_000_000).toFixed(1) + "M";
  }
  if (Math.abs(value) >= 1_000) {
    return Math.round(value / 1_000) + "k";
  }
  return String(Math.round(value));
}

/** A duration in milliseconds as the two units that say it best. */
export function durationOf(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) {
    return seconds + "s";
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return minutes + "m " + (seconds % 60) + "s";
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return hours + "h " + (minutes % 60) + "m";
  }
  return Math.floor(hours / 24) + "d " + (hours % 24) + "h";
}

/** A percentage at one precision, so two places cannot state it two ways. */
function percentOf(value: number): string {
  return value.toFixed(1);
}

/** The word a figure the payload did not carry is drawn with. */
const NOT_REPORTED: Slot = { text: "not reported", dim: true };

/** The token and call counts under a model row, at the precision the mockup draws. */
function usageCounts(row: UsageRow): string[] {
  const counts: string[] = [];
  if (row.calls !== null) {
    counts.push(row.calls + (row.calls === 1 ? " call" : " calls"));
  }
  const prefix = row.measured ? "" : "at least ";
  for (const [name, label] of [["newInput", "new"], ["cacheRead", "cached"],
                               ["output", "out"], ["cacheWrite", "written"],
                               ["reasoning", "reasoning"]] as const) {
    const count = row.tokens[name];
    if (count !== undefined) {
      counts.push(prefix + tokens(count) + " " + label);
    }
  }
  return counts;
}

/**
 * This session at API list price, grouped by provider, as the mockup draws it.
 *
 * Every provider the reader answered gets a subtotal, and every model-role
 * under it gets a row: a model used for two roles is two rows, because what the
 * main conversation cost and what it delegated are two figures a person acts on
 * differently. A provider nobody could read keeps its name and says why, and a
 * provider whose check found nothing says `no runs`, which is a result and not
 * the same claim as an empty section.
 */
function usageCardRows(card: UsageCard | undefined): Row[] {
  if (card === undefined) {
    return [];
  }
  if (card.state === "disabled") {
    return [{ title: "This session's models",
              meta: [{ text: "usage reading switched off", dim: true }], slot: [] }];
  }
  const rows: Row[] = [];
  for (const block of card.blocks) {
    if (block.state === "disabled") {
      continue;
    }
    const subtotal = block.subtotalUsd === null
      ? "unavailable"
      : (block.complete ? "" : "at least ") + money(block.subtotalUsd);
    rows.push({
      title: block.provider,
      meta: block.reason !== null ? [{ text: shown(block.reason).text, dim: true }] : [],
      slot: [{ text: subtotal, width: 9, align: "right",
               ...(block.subtotalUsd === null ? { dim: true } : {}) }],
    });
    for (const row of block.rows) {
      const share = shareOf(row.costUsd, card);
      const lead: Slot[] = [];
      if (row.role !== null) {
        lead.push({ text: shown(row.role).text, dim: true });
      }
      if (row.agents > 1) {
        lead.push({ text: " x" + row.agents, dim: true });
      }
      const cost = row.costUsd === null
        ? "unpriced"
        : (row.complete ? "" : "at least ") + money(row.costUsd);
      const counts = usageCounts(row);
      rows.push({
        key: "usage:" + JSON.stringify([row.provider, row.model, row.role]),
        title: shown(row.model).text,
        lead,
        meta: [],
        lines: counts.length ? [{ slots: [{ text: counts.join("   "), dim: true }] }] : [],
        slot: [
          ...(share === null ? [] : [{ text: share.label, width: 4, align: "right" as const,
                                       dim: true }]),
          { text: cost, width: 9, align: "right",
            ...(row.costUsd === null ? { dim: true } : {}) },
        ],
        ...(share === null ? {} : { bar: { done: share.percent, total: 100, label: null,
                                           cells: 10 } }),
      });
    }
    if (block.rows.length === 0 && block.state === "empty") {
      // The header row pushed above is the one that says nothing ran.
      const header = rows[rows.length - 1];
      if (header !== undefined) {
        header.slot = [{ text: "no runs", dim: true }];
      }
    }
  }
  if (card.reason !== null && card.blocks.length === 0) {
    rows.push({ title: "API list price",
                meta: [{ text: shown(card.reason).text, dim: true }], slot: [] });
  }
  return rows;
}


/**
 * This session's own figures: what it has spent, and the windows it runs in.
 *
 * The rows are the four things a person looks at their own session for, and each
 * one is built from a pair the payload actually carries rather than from a total
 * this layer worked out. A figure the payload did not carry is drawn as the
 * words for that, never as a zero: a session reported as having spent nothing
 * and one nobody measured are different claims, and only one of them is true.
 */
function sessionGroup(session: SessionFigures, options: PaneOptions,
                      readAt?: number | null): Group {
  const rows: Row[] = [];
  const model = session.modelName ? shown(session.modelName).text : modelName(session.model ?? "");
  if (model) {
    const meta: Slot[] = [];
    // The identifier is stated under a name the engine gave; a title made from
    // the identifier itself already says it.
    if (session.model && session.modelName) {
      meta.push({ text: shown(session.model).text });
    }
    if (session.parameters.effort) {
      meta.push({ text: (meta.length ? " \u00b7 " : "") + "effort " + shown(session.parameters.effort).text });
    }
    if (session.parameters.thinking) {
      meta.push({ text: (meta.length ? " \u00b7 " : "") + "thinking " + shown(session.parameters.thinking).text });
    }
    if (session.outputStyle) {
      meta.push({ text: (meta.length ? " \u00b7 " : "") + "style " + shown(session.outputStyle).text });
    }
    rows.push({ title: model, meta, slot: session.version
      ? [{ text: "v" + shown(session.version).text, dim: true }] : [] });
  }
  // The cost and the wall time are the section's tiles, so this row carries
  // only what the tiles do not: time in calls and lines changed, when reported.
  const spentMeta: Slot[] = [];
  if (session.apiDurationMs !== undefined) {
    spentMeta.push({ text: (spentMeta.length ? " \u00b7 " : "")
                      + durationOf(session.apiDurationMs) + " in calls" });
  }
  // Each half of the line count is drawn only when the payload carried it. A
  // missing count is not a count of nought: "40 lines added, removed not
  // reported" and "40 added, 0 removed" are different afternoons.
  const lines: string[] = [];
  if (session.linesAdded !== undefined) {
    lines.push("+" + session.linesAdded);
  }
  if (session.linesRemoved !== undefined) {
    lines.push("-" + session.linesRemoved);
  }
  if (lines.length) {
    spentMeta.push({ text: (spentMeta.length ? " \u00b7 " : "") + lines.join(" ")
                      + " lines" });
  }
  // A routed session's money is priced from its transcript rather than read off
  // a bill, so the row says which figure the person is looking at.
  if (session.costSource === "provider") {
    spentMeta.push({ text: (spentMeta.length ? " \u00b7 " : "") + "priced from the transcript" });
  }
  if (spentMeta.length) {
    rows.push({ title: "Spent on this session", meta: spentMeta, slot: [] });
  }
  const cache = (session.cacheReadTokens ?? 0) + (session.cacheCreationTokens ?? 0);
  if (cache > 0) {
    rows.push({
      title: "Through the cache",
      meta: [{ text: tokens(cache) + " tokens, read and written" }],
      slot: [],
    });
  }
  // The context window is drawn from the two numbers the host reports together:
  // what is left of the window and how big it is. A bar of input tokens against
  // the window would be a different measurement wearing this one's name.
  // The row is drawn from whichever of the window's figures the payload
  // carried. The bar needs the percentage and nothing else: what is left of a
  // window is a share of a whole by definition. The size and the token totals
  // are separate facts, and a payload carrying them without the percentage is
  // drawn as them, with the share named missing, rather than as nothing at all.
  const context: Slot[] = [];
  if (session.windowSize !== undefined) {
    context.push({ text: tokens(session.windowSize) + " tokens" });
  }
  const flows: string[] = [];
  if (session.inputTokens !== undefined) {
    flows.push(tokens(session.inputTokens) + " in");
  }
  if (session.outputTokens !== undefined) {
    flows.push(tokens(session.outputTokens) + " out");
  }
  if (flows.length) {
    context.push({ text: (context.length ? " \u00b7 " : "") + flows.join(", ") });
  }
  if (session.remainingPercent !== undefined) {
    rows.push({
      title: "Context window",
      meta: context,
      slot: [{ text: percentOf(session.remainingPercent) + "% left",
               color: session.remainingPercent <= 10 ? "warning" : "text" }],
      bar: { done: Math.max(0, Math.min(100, 100 - session.remainingPercent)), total: 100,
             label: null },
    });
  } else {
    rows.push({ title: "Context window", meta: context,
                slot: context.length ? [{ text: "share not reported", dim: true }]
                                     : [NOT_REPORTED] });
  }
  // The rate windows are spent-of-allowed, which is the one pair here whose
  // denominator is a hundred by definition rather than by report.
  const windows: [string, number | undefined, number | undefined][] = [
    ["Five-hour window", session.fiveHourUsedPercent, session.fiveHourResetsAt],
    ["Weekly window", session.sevenDayUsedPercent, session.weekResetsAt],
    ["Spend limit", session.spendUsedPercent, undefined],
  ];
  for (const [title, usedPercent, resetsAt] of windows) {
    if (usedPercent === undefined) {
      continue;
    }
    const meta: Slot[] = [];
    if (resetsAt !== undefined) {
      const left = resetsAt - options.now;
      meta.push({ text: left > 0 ? "resets in " + durationText(left)
                                 : "reset " + ageText(-left) });
    }
    rows.push({
      title,
      meta,
      slot: [{ text: usedPercent.toFixed(0) + "% used",
               color: usedPercent >= 90 ? "error"
                 : usedPercent >= 75 ? "warning" : "text" }],
      bar: { done: Math.max(0, Math.min(100, usedPercent)), total: 100, label: null },
    });
  }
  const summary: Slot[] = [];
  // A subscription session reports a cost of nought because the host bills the
  // person a flat fee, not because the session spent nothing. Drawing "$0.00"
  // there says a figure it does not have; the rate windows are what that person
  // watches instead, so they are what the heading states.
  const subscription = session.costUsd === 0
    && (session.fiveHourUsedPercent !== undefined || session.sevenDayUsedPercent !== undefined);
  // The reader's total covers every provider this session used, which the
  // host's own figure cannot: it prices the main conversation at Anthropic's
  // table and knows nothing of a routed worker. When the card has a total it is
  // the heading, labeled with what it is; the host figure stands otherwise.
  const cardTotal = totalLabel(session.usageCard ?? null);
  const spend = cardTotal === null ? pricedCost(session) : undefined;
  if (cardTotal !== null) {
    summary.push({ text: cardTotal, color: "text" });
    summary.push({ text: "API list price", dim: true });
  } else if (spend !== undefined && !subscription) {
    summary.push({ text: money(spend), color: "text" });
  }
  if (subscription) {
    if (session.fiveHourUsedPercent !== undefined) {
      summary.push({ text: Math.round(session.fiveHourUsedPercent) + "% 5h",
                     color: session.fiveHourUsedPercent >= 90 ? "error"
                       : session.fiveHourUsedPercent >= 75 ? "warning" : "text" });
    }
    if (session.sevenDayUsedPercent !== undefined) {
      summary.push({ text: (summary.length ? "  " : "")
                        + Math.round(session.sevenDayUsedPercent) + "% wk",
                     color: session.sevenDayUsedPercent >= 90 ? "error"
                       : session.sevenDayUsedPercent >= 75 ? "warning" : "text" });
    }
  }
  if (session.remainingPercent !== undefined) {
    // The heading states the same figure as the row, at the same precision: one
    // reading rounded and the other not looks like two figures that disagree.
    summary.push({ text: (summary.length ? "  " : "")
                      + percentOf(session.remainingPercent) + "% context left",
                   color: session.remainingPercent <= 10 ? "warning" : undefined });
  }
  // A session nobody could read has no rows, whatever this function built on
  // the way: every other section takes its rows from the document's own arrays,
  // so a failed one is empty. Rows kept here would make `partial` call a failed
  // read a stale one, drawn with an age and a claim that two things were
  // observed, and the reason it failed would never reach the pane. What is built
  // above is what a ready payload draws, and a stale one too: the figures it
  // still holds are the last ones a session reported, and blanking them would
  // hide the spend and the window the person keeps the pane open for.
  const stale = session.state === "stale";
  const readable = session.state === "ready" || stale ? rows : [];
  const cardRows = usageCardRows(session.usageCard);
  readable.push(...cardRows);
  const sectionState = cardRows.length && session.state === "disabled" ? "ready" : session.state;
  const group = sectionGroup("session", readable, partial(readable, sectionState),
                             summary.length ? summary : [{ text: "none", dim: true }],
                             options);
  if (stale) {
    // The figures are kept and named stale beside them, so the line can say how
    // old they are: a figure with no date reads as today's until the person
    // works out that the recording stopped.
    group.summary = [...group.summary, { text: "stale recording", color: "warning" }];
    const age = readAt === null || readAt === undefined
      ? null : ageText(Math.max(0, options.now - readAt));
    group.messageLines = [age === null
      ? "The status line recording is stale."
      : "The status line recording is stale; these figures are from " + age + "."];
  }
  group.observed = readable.length;
  // The three figures a person looks at their own session for, as tiles. One
  // nobody reported says so in the quiet color rather than drawing a nought.
  const unreported = { value: "not reported", color: "subtle" as const };
  if (session.state === "ready" || stale) {
    // A subscription session's tiles are its rate windows, which are what the
    // person is metered by, in place of a cost the host reports as nought.
    group.tiles = subscription
      ? [
        session.fiveHourUsedPercent !== undefined
          ? { label: "5-hour", value: Math.round(session.fiveHourUsedPercent) + "% used",
              ...(session.fiveHourUsedPercent >= 75 ? { color: "warning" as const } : {}) }
          : { label: "5-hour", ...unreported },
        session.sevenDayUsedPercent !== undefined
          ? { label: "Weekly", value: Math.round(session.sevenDayUsedPercent) + "% used",
              ...(session.sevenDayUsedPercent >= 75 ? { color: "warning" as const } : {}) }
          : { label: "Weekly", ...unreported },
        session.remainingPercent !== undefined
          ? { label: "Context", value: percentOf(session.remainingPercent) + "% left",
              ...(session.remainingPercent <= 10 ? { color: "warning" as const } : {}) }
          : { label: "Context", ...unreported },
      ]
      : [
        cardTotal !== null
          ? { label: "API list price", value: cardTotal }
          : spend !== undefined
            ? { label: "Cost (API)", value: money(spend) } : { label: "Cost (API)", ...unreported },
        // Real money spent on routed providers sits beside the host's own
        // API-list figure, and the two are labelled apart because they are not
        // the same currency: one is a subscription session priced at Anthropic's
        // rates, the other is what another provider actually charged.
        spendWindowTile(session),
        session.remainingPercent !== undefined
          ? { label: "Context", value: percentOf(session.remainingPercent) + "% left",
              ...(session.remainingPercent <= 10 ? { color: "warning" as const } : {}) }
          : { label: "Context", ...unreported },
        session.durationMs !== undefined
          ? { label: "Time", value: durationOf(session.durationMs) } : { label: "Time", ...unreported },
      ];
  }
  return group;
}

function sessionRowKey(job: Job): string {
  return "job:" + JSON.stringify([job.provider, job.id]);
}

function distinctSessions(jobs: Job[]): Job[] {
  const unique = new Map<string, Job>();
  for (const job of jobs) unique.set(sessionRowKey(job), job);
  return [...unique.values()];
}

function sessionMetrics(job: Job, now: number): Slot[] {
  const elapsed = elapsedOf(job, job.agent, now);
  const spend = job.agent?.state === "ready" ? spentText(job.agent) : null;
  return [
    { text: elapsed === null ? "--" : durationOf(elapsed * 1000) },
    { text: spend ?? "cost not priced", dim: spend === null || undefined },
  ];
}

/** Keep each reason with the rows it describes, independent of arrival order. */
function sessionStateRows(label: string | null, jobs: Job[], options: PaneOptions): Row[] {
  const byReason = new Map<string, Row[]>();
  for (const job of jobs) {
    const base = job.agent ? agentRow(job, job.agent, options) : jobRow(job, options);
    const row = TERMINAL_STATES.has(job.state) && !failed(job)
      ? finishedRow(base, job, options) : withJobActions(base, job, options);
    const reason = shown(job.reason || (failed(job) ? job.detail : "")).text || row.note?.text || "";
    if (row.note?.text === reason) row.note = undefined;
    if (reason && row.detail === reason && !job.needs) row.detail = undefined;
    const members = byReason.get(reason) ?? [];
    members.push({ ...row, figures: sessionMetrics(job, options.now) });
    byReason.set(reason, members);
  }
  const rows: Row[] = [];
  for (const [reason, members] of byReason) {
    const first = members[0];
    if (!first) continue;
    const before: Slot[] = [];
    if (!rows.length && label !== null) before.push({ text: label, bold: true });
    if (reason) before.push({ text: reason, dim: true });
    first.before = before;
    rows.push(...members);
  }
  return rows;
}

function sessionControl(key: string, title: string, options: PaneOptions): Row {
  return { key, title, meta: [], slot: [], dim: true,
           press: { key, label: title, onPress: pressTo(options, key) } };
}

function rosterGroups(roster: Roster, options: PaneOptions): Group[] {
  const jobs = distinctSessions(roster.jobs);
  const needs = jobs.filter(job => failed(job) || waiting(job));
  const busy = jobs.filter(working);
  const otherStates = new Map<string, Job[]>();
  for (const job of jobs.filter(active)) {
    const members = otherStates.get(job.state) ?? [];
    members.push(job);
    otherStates.set(job.state, members);
  }
  const done = jobs.filter(job => TERMINAL_STATES.has(job.state) && !failed(job))
    .sort((left, right) => (right.since ?? 0) - (left.since ?? 0));
  // A filter can remove the row that carried a reason. Choose the matching jobs
  // before attaching headings, so its next member still names what happened.
  const automatic = !options.focus && !options.viewSection && options.focusAuto
    && options.folded?.sessions === undefined && needs.some(failed);
  const focus = options.focus ?? (automatic ? "failed" : null);
  const visible = (members: Job[]) => focus
    ? members.filter(job => focusMatches(job.state, focus)) : members;
  const live = [...sessionStateRows("Needs you", visible(needs), options),
                ...sessionStateRows("Working", visible(busy), options)];
  for (const [state, members] of otherStates) {
    live.push(...sessionStateRows(shown(state).text, visible(members), options));
  }
  const ended = sessionStateRows(null, done, options);
  // Measure the columns on every observed row before folding or applying the budget.
  const all = [...live, ...ended];
  const widths = [8, 15];
  for (const row of all) {
    row.figures?.forEach((slot, i) => { widths[i] = Math.max(widths[i] ?? 0, slot.text.length); });
  }
  for (const row of all) {
    row.figures?.forEach((slot, i) => { slot.width = widths[i]; });
  }
  const showAll = options.shownAll?.sessions || options.focus || options.viewSection === "sessions";
  const budget = (showAll ? undefined : options.sections.sessions?.maxRows) ?? live.length;
  const rows = live.slice(0, budget);
  if (budget < live.length) {
    rows.push(sessionControl(SHOW_ALL_PREFIX + "sessions", (live.length - budget) + " more", options));
  }
  if (ended.length) {
    rows.push(sessionControl(SUBGROUP_PREFIX + "sessions.done", ended.length + " done", options));
    if (options.expandedGroups?.["sessions.done"]) rows.push(...ended);
  }
  const counts = combine([
    countSlot(needs.length, "needs you", "warning"),
    countSlot(busy.length, "working", "success"),
    ...[...otherStates].map(([state, list]) => countSlot(list.length, shown(state).text)),
    countSlot(done.length, "done"),
  ]).map(slot => slot.text.endsWith(" done") ? { ...slot, dim: true } : slot);
  const strip = agentStrip(jobs, options.now);
  const unpriced = jobs.filter(({ agent }) => agent?.state !== "empty" &&
    (agent?.state !== "ready" || agent.costUsd === undefined || agent.lowerBound
      || agent.costSource === "floor" || agent.models?.some(model => model.costUsd === null)));
  const measured = jobs.some(job => job.agent?.state === "ready" && job.agent.costUsd !== undefined);
  const missingSpend = measured && unpriced.length > 0;
  if (missingSpend && strip[0]) strip[0].text = strip[0].text.replace(/^at least /, "") + "+";
  const summarySlots = counts.length && strip.length
    ? [...counts, { text: "   " }, ...strip] : [...counts, ...strip];
  // The session budget counts jobs only. Headings never consume or disappear behind it.
  const group = sectionGroup("sessions", rows, partial(rows, roster.state),
    summarySlots.length ? summarySlots : [{ text: "none", dim: true }],
    { ...options, shownAll: { ...options.shownAll, sessions: true } });
  group.observed = jobs.length;
  if (live.length && options.actions) {
    group.notes = [[{ text: "Press a session to copy the command that opens it.", dim: true }]];
  }
  if (missingSpend) {
    group.wrapNotes = true;
    const names = unpriced.map(job => {
      const name = job.agent?.title || job.name;
      return shown(name, name.length).text;
    });
    (group.notes ??= []).push([{ text: "+ omits unpriced cost from " + names.join(", "), dim: true }]);
  }
  if (roster.state === "ready" || roster.state === "empty") {
    group.spark = sparkFrom(roster.spend_series ?? null);
  }
  group.attention = needs.length > 0;
  return [group];
}

/** A window of minutes as a person says it: whole hours in hours, the rest in minutes. */
function windowText(minutes: number): string {
  return minutes % 60 === 0 ? minutes / 60 + "h" : minutes + "m";
}

/**
 * The roster's spend over its window, with the words for what it adds up to.
 *
 * A series that is not complete is a floor: a bucket it could not fill is a
 * bucket that may have held spend, so its total is "at least" and it is marked
 * incomplete, the mark kept right after the figure so a narrow card cuts the
 * window and the session count first. The glyphs are scaled to the busiest bucket and to nothing
 * else: no budget is drawn against.
 */
function sparkFrom(series: SpendSeries | null): Spark | null {
  if (series === null || !series.buckets.length) {
    return null;
  }
  const figure = money(series.total);
  const label: Slot[] = [{ text: series.complete ? figure : "at least " + figure.replace(/^~/, ""),
                           color: "text", bold: true }];
  // The mark sits next to the figure it qualifies: a narrow card cuts from the
  // end, and a floor read without its mark reads as the whole spend.
  if (!series.complete) {
    label.push({ text: " · incomplete", color: "warning" });
  }
  label.push({ text: " over " + windowText(series.bucket_minutes * series.buckets.length), dim: true });
  if (series.sessions !== null) {
    label.push({ text: " · " + series.sessions + (series.sessions === 1 ? " session" : " sessions"),
                 dim: true });
  }
  // A floor keeps its mark beside it at any width; a complete figure keeps itself.
  return { values: series.buckets, label, keep: series.complete ? 1 : 2 };
}

/**
 * A section's items under the project each belongs to.
 *
 * The project root is a heading and its items hang under it one rail deeper,
 * so a pane holding four worktrees of one repository and one of another reads
 * as two groups rather than five rows nobody can attribute. An item whose
 * project nobody could read sits under its own heading rather than being
 * attached to another project or dropped. Projects are ordered by name and
 * items keep the order the reader gave, so a section does not reshuffle when an
 * item arrives.
 */
function byProject(entries: { project: string | null | undefined; label?: string; row: Row }[]): Row[] {
  const groups = new Map<string, { label: string; rows: Row[] }>();
  for (const entry of entries) {
    const name = projectLabel(entry.project);
    const bucket = groups.get(name);
    if (bucket) {
      bucket.rows.push(entry.row);
    } else {
      groups.set(name, { label: shown(projectLabel(entry.label ?? name)).text, rows: [entry.row] });
    }
  }
  const names = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  const rows: Row[] = [];
  names.forEach((name, index) => {
    const group = groups.get(name)!;
    for (const child of group.rows) {
      rows.push({ ...child,
                  project: { root: group.label, count: group.rows.length,
                             last: index === names.length - 1 } });
    }
  });
  return rows;
}

function pullRequestGroup(prs: PullRequests, options: PaneOptions): Group {
  const rows = byProject(prs.prs.map((pull) => ({ project: pull.repo, label: pull.repo_display, row: pullRequestRow(pull) })));
  const failing = prs.prs.filter((pull) => pull.checks === "fail").length;
  const group = sectionGroup(
    "prs", rows, partial(rows, prs.state),
    combine([primaryCount(prs.prs.length, "open"),
             countSlot(failing, "failing", "error")]),
    options);
  group.observed = prs.prs.length;
  group.attention = failing > 0;
  return group;
}

/**
 * The scan's own line: how long ago it ran and what it found, every count it
 * keeps, and a press that copies the command that prints every finding.
 *
 * Null before any scan has run: a line of noughts would say a scan found
 * nothing. A configuration with no report command draws the line without the
 * press and says so, rather than offering a copy of nothing.
 */
function skillStatusRow(skills: Skills, options: PaneOptions): Row | null {
  if (skills.generated_at === null && skills.running === null) {
    return null;
  }
  const counts = skills.counts;
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
  const found: Slot[] = [{ text: total + " checked" },
                         { text: " \u00b7 " + (counts.clean ?? 0) + " clean", color: "success" }];
  const tally = (count: number | undefined, words: string, color: Slot["color"], dim = false) => {
    if (count) {
      found.push({ text: " \u00b7 " + count + " " + words, color, ...(dim ? { dim: true } : {}) });
    }
  };
  tally(counts.flagged, "flagged", "error");
  tally(counts.review, "to read", "warning");
  tally(counts.failed, "could not finish", "warning");
  tally(counts.reviewed, "reviewed", undefined, true);
  const report = skills.report_command;
  return {
    key: "scan",
    title: skills.generated_at === null ? "No finished scan yet"
      : "Last scan " + ageText(Math.max(0, options.now - skills.generated_at)),
    meta: skills.running
      ? [{ text: "scanning " + skills.running.done + " of " + skills.running.total
                 + " changed folders" }] : [],
    slot: [{ text: report ? "press to copy the report command" : "report command not configured",
             dim: true }],
    lines: skills.generated_at === null ? [] : [{ slots: found }],
    ...(report ? { press: { key: SKILL_REPORT, label: "Copy the skill report command",
                            onPress: () => options.actions?.copy(report, "the skill report command") } }
      : {}),
  };
}

/**
 * What the heading says about the scan: how many findings are in the owner's own
 * skills, and how many are anywhere else.
 *
 * The count comes from the rows the scan wrote, not from the rows a reader kept
 * or the pane draws: ten rows fit, so ten was the number it said however many
 * the scan flagged. Findings under a plugin install, a synced copy or a built-in
 * are counted apart rather than dropped, because those rows still draw under it.
 * A reading written before the scan listed its scopes falls back to its rows.
 */
function skillHeading(skills: Skills): { slots: Slot[]; counted: number } {
  const scopes = skills.scopes ?? {};
  const names = Object.keys(scopes);
  const attention = (scope: string) => {
    const counts = scopes[scope];
    return counts === undefined ? 0
      : (counts.flagged ?? 0) + (counts.review ?? 0) + (counts.failed ?? 0);
  };
  if (names.length === 0) {
    return { slots: primaryCount(skills.items.length, "need attention", "warning"),
             counted: skills.items.length };
  }
  const counted = names.reduce((sum, name) => sum + attention(name), 0);
  const elsewhere = counted - attention("own");
  return {
    counted,
    slots: [...primaryCount(attention("own"), "need attention", "warning"),
            ...(elsewhere > 0 ? [{ text: elsewhere + " not yours", dim: true }] : [])],
  };
}

function skillGroup(skills: Skills, options: PaneOptions): Group {
  const fresh = new Set(skills.new.map((item) => item.hash + "|" + item.target));
  // The same press that raises a section's ceiling raises this one, which is a
  // measurement rather than a configured row count.
  const ceiling = options.shownAll?.skills === true ? skills.items.length
    : Math.max(0, options.geometry.skillRows);
  const shown = skills.items.slice(0, ceiling);
  const status = skillStatusRow(skills, options);
  const heading = skillHeading(skills);
  const rows = [...(status ? [status] : []), ...shown.map((item) =>
    skillRow(item, fresh.has(item.hash + "|" + item.target)))];
  // A scan with more findings than the pane will draw says how many it left out.
  // Cutting them silently draws a section that looks like the whole scan, and a
  // count beside a heading that no longer matches the rows under it is worse
  // than the extra line. The count is of every finding the heading counts, so
  // one the reading itself could not hand over is not lost between the two.
  const withheld = Math.max(0, heading.counted - shown.length);
  // A running scan says how far it is on its status row, which every running
  // scan has, so the heading does not say it a second time.
  // A scan that ran and left nothing to read is a reading, and its line says so.
  const state = status !== null && skills.state === "empty" ? "ready" : partial(rows, skills.state);
  const group = sectionGroup(
    "skills", rows, state,
    combine([heading.slots, countSlot(withheld, "not shown", "warning")]),
    options);
  group.observed = rows.length;
  // The findings the scan row ceiling held back are drawn under the section
  // while the pointer is on it, so "5 not shown" is a count a person can open,
  // and the control beside it opens them where no pointer is.
  const held = skills.items.slice(ceiling);
  if (held.length > 0) {
    group.held = held.map((item) =>
      skillRow(item, fresh.has(item.hash + "|" + item.target)));
    const key = SHOW_ALL_PREFIX + "skills";
    group.rows = [...group.rows, { key: "show-all", title: "show all rows", dim: true, meta: [],
                                   slot: [], press: { key, label: "show all rows",
                                                      onPress: pressTo(options, key) } }];
  }
  return group;
}

/**
 * The line under the worktrees: an invitation to press when a press copies a
 * cleanup line, and otherwise why none does. A machine that cannot check live
 * holders, as a Windows one without lsof, has every row in that state, and is
 * told so once rather than left with a section that refuses every press.
 */
function worktreePressNote(trees: Worktree[]): string {
  if (trees.some(cleanupCopyable)) {
    return "Press a worktree to copy its cleanup command.";
  }
  if (trees.every((tree) => tree.held === null)) {
    return "No cleanup is offered: this machine could not check which processes have a worktree open.";
  }
  return "No worktree here offers a cleanup command; press one to see why.";
}

/** A branch at the base tip may simply be new. The recorded merge distinguishes it. */
function finishedWorktree(tree: Worktree): boolean {
  return tree.state === "merged" && tree.merged === true
    && (tree.merge_evidence === undefined && tree.change_state === "MERGED"
        || tree.merge_evidence === "finished" && (!tree.change_state || tree.change_state === "MERGED"))
    && tree.held === false && tree.archived !== null && !tree.recheck_error && !tree.error
    && !tree.cleanup_note;
}

function worktreeRank(tree: Worktree): number {
  if (tree.recheck_error || tree.state === "unknown"
      || tree.state === "preserved" || tree.state === "merged" && !finishedWorktree(tree)
      || tree.error && (tree.state !== "held" || tree.archived === null || tree.merged === null)) return 0;
  if (tree.state === "active") return 1;
  if (tree.state === "held") return 2;
  return 3;
}

/** Group by the source identity before masking a label, folding or taking the row budget. */
function worktreeGroup(worktrees: Worktrees, options: PaneOptions): Group {
  const distinct = new Map<string, Worktree>();
  for (const tree of worktrees.worktrees) distinct.set(worktreeIdentity(tree), tree);
  const trees = [...distinct.values()];
  const rowKeys = worktreeAddresses([...distinct.keys()]);
  type Project = { id: string; root: string; trees: Worktree[]; actionable: boolean };
  const projects = new Map<string, Project>();
  for (const tree of trees) {
    const root = projectLabel(tree.project_root);
    const id = tree.project_id ?? (tree.project_root?.trim() ? tree.project_root : "");
    const project = projects.get(id) ?? { id, root: worktreeName(root), trees: [], actionable: false };
    project.trees.push(tree);
    if (worktreeRank(tree) === 0) project.actionable = true;
    projects.set(id, project);
  }
  const ordered = [...projects.values()].sort((a, b) =>
    Number(b.actionable) - Number(a.actionable) || a.root.localeCompare(b.root));
  // Merged groups have their own counted disclosure. Neither that control nor
  // its children consume the budget for the decisions and active checkouts.
  const projectKeys = worktreeAddresses([...projects.keys()]);
  const regular: Row[] = [];
  const all: Row[] = [];
  const outsideBudget = new Set<Row>();
  ordered.forEach((project, index) => {
    const projectKey = projectKeys.get(project.id)!;
    const address = "worktrees.merged." + projectKey;
    const press = SUBGROUP_PREFIX + address;
    const finish = project.trees.filter(finishedWorktree);
    const tag = { root: project.root, count: project.trees.length, last: index === ordered.length - 1,
                  ...(projectKey !== project.root ? { id: projectKey } : {}) };
    const addRows = (members: Worktree[], folded: boolean): void => {
      const reasons = new Map<string, Row[]>();
      for (const tree of members) {
        const row = worktreeRow(tree, rowKeys.get(worktreeIdentity(tree))!, options);
        row.project = tag;
        const reason = row.before![0]!.text;
        const peers = reasons.get(reason);
        if (peers) {
          delete row.before;
          peers.push(row);
        } else {
          reasons.set(reason, [row]);
        }
      }
      for (const peers of reasons.values()) {
        for (const row of peers) {
          all.push(row);
          if (folded) outsideBudget.add(row);
          else regular.push(row);
        }
      }
    };
    addRows(project.trees.filter(tree => !finishedWorktree(tree))
      .sort((a, b) => worktreeRank(a) - worktreeRank(b)), false);
    if (finish.length) {
      const label = finish.length + " merged";
      const control: Row = { key: press, title: label, project: tag, wholeName: true, meta: [], slot: [], dim: true,
                             press: { key: press, label, onPress: pressTo(options, press) } };
      all.push(control);
      outsideBudget.add(control);
      if (options.expandedGroups?.[address]) addRows(finish, true);
    }
  });
  const legend = (["active", "held", "merged", "preserved", "unknown"] as const)
    .map(state => ({ state, count: trees.filter(tree => tree.state === state).length }))
    .filter(entry => entry.count > 0)
    .map(entry => ({ text: entry.count + " " + entry.state, dim: true }));
  const state = partial(all, worktrees.state);
  const group = sectionGroup("worktrees", regular, state,
    combine([primaryCount(trees.length, "checked out"), legend]), options);
  const more = group.rows.find(row => row.key === "show-all");
  const visible = new Set(group.rows);
  const rows = all.filter(row => outsideBudget.has(row) || visible.has(row));
  if (more?.press && group.held?.length) {
    // The press is named for the rows it opens, and it sits above every merged
    // fold: every folded control below it belongs to one project, and a press
    // under one project's fold reads as that project's own. A merged fold that
    // follows its project's own rows cannot be split from them, so where any
    // fold exists the press goes above all the projects, where it belongs to
    // the section and to no project; with none it is the section's last row,
    // as every other section draws it.
    const title = group.held.length + " more";
    const row = { ...more, title, press: { ...more.press, label: title } };
    if (rows.some(entry => outsideBudget.has(entry))) {
      rows.unshift(row);
    } else {
      rows.push(row);
    }
  }
  group.rows = rows;
  group.observed = trees.length;
  if (state === "stale" && trees.some(tree => tree.recheck_error !== undefined)) {
    group.staleSeconds = Math.max(...trees.map(tree => options.now - (tree.checked_at ?? options.now)));
  }
  if (trees.length && options.actions) {
    group.notes = [[{ text: worktreePressNote(trees), dim: true }]];
  }
  return group;
}

/** A memory figure in the unit a person reads it in, and never a rounded zero. */
export function bytes(value: number): string {
  if (value >= 1024 ** 3) {
    return (value / 1024 ** 3).toFixed(1) + " GB";
  }
  if (value >= 1024 ** 2) {
    return Math.round(value / 1024 ** 2) + " MB";
  }
  if (value >= 1024) {
    return Math.round(value / 1024) + " KB";
  }
  return Math.round(value) + " B";
}

/** The name a process is read by: its command without the path that places it. */
function commandName(command: string): string {
  const trimmed = command.trim();
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return base.replace(/^\((.*)\)$/, "$1") || trimmed;
}

/** The tone a CPU figure is drawn in: only a figure that presses the machine is colored. */
function cpuTone(cpu: number): Slot["color"] {
  if (cpu >= 80) {
    return "error";
  }
  return cpu >= 40 ? "warning" : "text";
}

/**
 * How wide each of a load row's two figures is drawn, the space before it included.
 *
 * A percentage is drawn up to seven cells ("1000.0%", which is a core overloaded
 * ten times and is what a platform prints above a hundred) and a figure of
 * memory up to nine ("999.9 GB"). Each cell is written with the space that
 * separates it from the one before, so the column is the same width whatever
 * the figure: the layout joins two cells with a space unless the second already
 * starts with one, and a width that moved with the figure's length is what
 * walked the memory column out from under its own name.
 */
const CPU_COLUMN = 8;
const MEMORY_COLUMN = 11;

/** Where a meter changes tone: the points a person reading a bar expects to mean something. */
const METER_WARNING = 70;
const METER_ERROR = 90;

/** The tone a share of the machine is drawn in, which is what colours its bar. */
function meterState(percent: number): string {
  return percent >= METER_ERROR ? "failed" : percent >= METER_WARNING ? "waiting" : "working";
}

/**
 * One process under load: what it is, where it works, and what it costs the
 * machine now.
 *
 * The figures are the measurement, not a rank: a process drawn because it leads
 * the memory list says so with its own bytes, and one drawn because it leads
 * the CPU list says so with its own percentage. A process whose project nobody
 * could read draws no project rather than a folder guessed from its name.
 */
function loadRow(entry: LoadProcess): Row {
  const command = shown(entry.command).text;
  const project: Slot[] = entry.project?.trim()
    ? [{ text: shown(entry.project).text }]
    : [{ text: "no project", dim: true }];
  const owner: Slot[] = entry.owner?.trim()
    ? [{ text: shown(entry.owner).text }]
    : project;
  return {
    key: "load:" + entry.pid,
    title: commandName(command),
    meta: [...owner,
           { text: " \u00b7 pid " + entry.pid, dim: true },
           { text: " \u00b7 " + durationOf(entry.elapsed_seconds * 1000), dim: true }],
    // Two columns, each its own width and both right-aligned, which is what
    // puts a column's digits under its own name rather than beside it: a
    // percentage and a byte count are not the same length, and a leading space
    // inside the cell is what used to walk the memory column out of its header.
    slot: [
      { text: " " + entry.cpu_percent.toFixed(1) + "%", color: cpuTone(entry.cpu_percent),
        width: CPU_COLUMN, align: "right" },
      { text: " " + bytes(entry.memory_bytes), width: MEMORY_COLUMN, align: "right" },
    ],
    ...(entry.project_root ? { note: { text: shown(entry.project_root).text, dim: true } } : {}),
    // The row is read by a name; the command it was started from is what a
    // person acts on, and the pid is what a kill or a signal takes.
    details: [
      { text: "command " + command },
      { text: "pid " + entry.pid + " · running " + durationOf(entry.elapsed_seconds * 1000)
              + " · " + bytes(entry.memory_bytes) },
      ...(entry.project_root ? [{ text: "project root " + shown(entry.project_root).text }] : []),
    ],
  };
}

/**
 * The machine's load: what the whole machine is doing, then the processes at the
 * top of the CPU list and the top of the memory list, each drawn once.
 *
 * The heading states the machine's own figures rather than a process count: a
 * count of four hundred processes says nothing about whether the machine has
 * room for one more, and the share of the CPU and of the memory is what a person
 * looking at this section is asking. How many processes the drawn ones were
 * chosen from is kept as the quiet tail of that line.
 */
function loadGroup(load: Load, options: PaneOptions): Group {
  const processes = load.processes.map(loadRow);
  // The machine's figures are stated on the heading, once. A row for each of
  // them repeated the same percentage a line below it, above the rows that say
  // what is actually running.
  const rows = processes;
  // A reading from a build that carried no machine figures has none to draw.
  const system = load.system ?? null;
  const parts: Slot[][] = [];
  if (system !== null && system.cpuPercent !== null) {
    parts.push([{ text: "CPU " + Math.round(system.cpuPercent) + "%",
                  color: toneOf(meterState(system.cpuPercent)) }]);
  }
  if (system !== null && system.memoryUsedBytes !== null && system.memoryTotalBytes !== null
      && system.memoryTotalBytes > 0) {
    const share = (100 * system.memoryUsedBytes) / system.memoryTotalBytes;
    parts.push([{ text: "MEM " + Math.round(share) + "%", color: toneOf(meterState(share)) }]);
  }
  parts.push(countSlot(processes.length, "of " + load.total + " shown", "subtle"));
  const summary = combine(parts);
  const group = sectionGroup("load", rows, partial(rows, load.state), summary, options, {},
                             system !== null);
  // The two figures are the section's only meaning that a shape does not tell
  // on its own: a percentage and a byte count, in columns wide enough to hold
  // them. The names are drawn in the same cells the rows draw: same width, same
  // alignment, so a name sits over its own column instead of beside it.
  group.columns = [
    { text: " CPU", width: CPU_COLUMN, align: "right" },
    { text: " MEM", width: MEMORY_COLUMN, align: "right" },
  ];
  group.observed = processes.length;
  return group;
}

/** The colour a tone is drawn in, for a summary slot that is not a row's own. */
function toneOf(state: string): Slot["color"] {
  const tone = stateColor(state);
  return tone === "subtle" ? "text" : tone as Slot["color"];
}

/**
 * The interactive sessions each provider runs, by the name the provider is
 * shown under, or null when the roster counted none: a provider the roster
 * could not read has no count, and is named in the warnings instead.
 */
function interactiveLine(roster: Roster): Slot[] | null {
  const labels = new Map(roster.jobs.map((job) => [job.provider, job.label || job.provider]));
  const counted = Object.entries(roster.interactive).filter(([, count]) => count > 0);
  if (!counted.length) {
    return null;
  }
  return [{ text: "Interactive sessions:", dim: true },
          ...counted.map(([provider, count], index): Slot => ({
            text: (index ? " \u00b7 " : "") + shown(labels.get(provider) ?? provider).text + " " + count,
          }))];
}

/** Locked right-hand column widths for Session Context rows (including leading space). */
const CTX_ITEMS_COLUMN = 7;
const CTX_TOKENS_COLUMN = 7;
const CTX_PERCENT_COLUMN = 6;
const CTX_ZONE_COLUMN = 7;

/** Format a token count compactly (e.g. 268k, 1.0M, 420). */
function formatContextTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return "0";
  }
  if (tokens >= 1_000_000) {
    return (tokens / 1_000_000).toFixed(1) + "M";
  }
  if (tokens >= 1_000) {
    return Math.round(tokens / 1_000) + "k";
  }
  return String(Math.max(0, Math.round(tokens)));
}

/** Coerce a numeric metric to a finite non-negative integer (0 when non-finite or negative). */
function finiteNonNegInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/** Tone for the Session Context rot / zone indicator. */
function rotTone(level: SessionContext["rot_level"]): Slot["color"] {
  return level === "error" ? "error" : level === "warning" ? "warning" : "success";
}

/** Combined tone for a Session Context reading using canonical rot_zone and rot_level. */
function contextZoneTone(context: SessionContext): Slot["color"] {
  const zone = context.rot_zone ? context.rot_zone.toUpperCase() : null;
  if (context.rot_level === "error" || zone === "DECAY" || zone === "CRIT") {
    return "error";
  }
  if (context.rot_level === "warning" || zone === "DRIFT") {
    return "warning";
  }
  return "success";
}

/**
 * Recency ribbon tone: host cyan/teal token (`planMode`, `#006666`/`#48968c` in
 * Claude Code light/dark themes) chosen for 1:1 visual parity with OpenCode's
 * `#29b8db` cyan Recency segment and clear distinction from green Primacy (`success`).
 */
const RECENCY_COLOR: Slot["color"] = "planMode";

/**
 * Accurate realtime Valley tone for the Session Context Attention Map ribbon.
 * Aligned with `contextZoneTone` so DECAY and CRIT never disagree with the
 * Session Context header tone (`error`), while SAFE with drift warns (`warning`)
 * and clean SAFE distinguishes populated (`success`) vs empty (`subtle`) tokens.
 */
function attentionValleyColor(context: SessionContext, hasDrift: boolean): Slot["color"] {
  const tone = contextZoneTone(context);
  if (tone === "error") {
    return "error";
  }
  if (tone === "warning" || hasDrift) {
    return "warning";
  }
  const valleyTokens = Number.isFinite(context.zones.valley.tokens) ? context.zones.valley.tokens : 0;
  return valleyTokens > 0 ? "success" : "subtle";
}

/** Center the first fitting candidate inside `width` cells filled with `fillCh`. */
function centerFillSegment(width: number, fillCh: string, candidates: readonly string[],
                           minMargin = 0): string {
  const cols = Math.max(1, width);
  for (const cand of candidates) {
    if (cand.length > 0 && cand.length + minMargin * 2 <= cols) {
      const left = Math.floor((cols - cand.length) / 2);
      const right = cols - cand.length - left;
      return fillCh.repeat(left) + cand + fillCh.repeat(right);
    }
  }
  return fillCh.repeat(cols);
}

/** Fit the first candidate within `width` cells and pad to exact column alignment. */
function alignTextSegment(width: number, candidates: readonly string[],
                          align: "left" | "center" | "right" = "left"): string {
  const cols = Math.max(1, width);
  let picked = "";
  for (const cand of candidates) {
    if (cand.length > 0 && cand.length <= cols) {
      picked = cand;
      break;
    }
  }
  if (!picked) {
    const fallback = candidates[candidates.length - 1] ?? "";
    picked = cols > 1 && fallback.length > cols
      ? fallback.slice(0, cols - 1) + "\u2026"
      : fallback.slice(0, cols);
  }
  const pad = Math.max(0, cols - picked.length);
  if (align === "right") {
    return " ".repeat(pad) + picked;
  }
  if (align === "center") {
    const left = Math.floor(pad / 2);
    return " ".repeat(left) + picked + " ".repeat(pad - left);
  }
  return picked + " ".repeat(pad);
}

/** Column-aligned 3-row Session Context Attention Map ribbon (1:1 parity with OpenCode fleet). */
export type AttentionRibbon = {
  innerCols: number;
  primacyWidth: number;
  valleyWidth: number;
  recencyWidth: number;
  totalRenderedWidth: number;
  headerPrimacy: string;
  headerValley: string;
  headerRecency: string;
  primacyBar: string;
  valleyBar: string;
  recencyBar: string;
  footerPrimacy: string;
  footerValley: string;
  footerRecency: string;
  primacyColor: Slot["color"];
  valleyColor: Slot["color"];
  recencyColor: Slot["color"];
  hasDrift: boolean;
  headerRow: Slot[];
  barRow: Slot[];
  footerRow: Slot[];
};

/**
 * Build the responsive, real-percentage, 3-row boxed Attention Map ribbon.
 *
 * Scales edge-to-edge with `paneWidth` (`innerCols = max(8, width - 6)` so the
 * 4 box-drawing vertical borders plus `innerCols` equal `width - 2` terminal
 * inner columns without overflowing even on narrow `<28`-col panes), sizes
 * Primacy / Valley / Recency proportionally to their live percentages with
 * readable minimum widths, and degrades labels smoothly.
 */
export function buildAttentionRibbon(context: SessionContext, paneWidth = 76): AttentionRibbon {
  const resolvedWidth = typeof paneWidth === "number" && Number.isFinite(paneWidth)
    ? Math.floor(paneWidth)
    : 76;
  const innerCols = Math.max(8, resolvedWidth - 6);

  const { primacy, valley, recency } = context.zones;
  const pPct = finiteNonNegInt(primacy.percent);
  const vPct = finiteNonNegInt(valley.percent);
  const rPct = finiteNonNegInt(recency.percent);
  const totalPct = pPct + vPct + rPct;
  const pShare = Number.isFinite(totalPct) && totalPct > 0 ? pPct / totalPct : 0.2;
  const rShare = Number.isFinite(totalPct) && totalPct > 0 ? rPct / totalPct : 0.2;

  // Enforce readable minimums proportionally so `2 * minEdge + minValley <= innerCols`
  // holds at every width down to `innerCols = 8`, preventing narrow-pane overflow.
  const minEdge = innerCols >= 40 ? 8 : innerCols >= 28 ? 7 : Math.max(2, Math.floor(innerCols / 5));
  const minValley = innerCols >= 40 ? 12 : innerCols >= 28 ? 10 : Math.max(3, Math.floor(innerCols / 3));
  const pRaw = Math.round(innerCols * pShare);
  const rRaw = Math.round(innerCols * rShare);
  const vRaw = innerCols - pRaw - rRaw;

  let pCells = Math.max(minEdge, pRaw);
  let rCells = Math.max(minEdge, rRaw);
  let vCells = Math.max(minValley, vRaw);
  let overflow = pCells + vCells + rCells - innerCols;
  if (overflow > 0) {
    const pSurplus = pCells - minEdge;
    const vSurplus = vCells - minValley;
    const rSurplus = rCells - minEdge;
    const totalSurplus = pSurplus + vSurplus + rSurplus;
    if (totalSurplus > 0) {
      const pCut = Math.min(pSurplus, Math.floor((overflow * pSurplus) / totalSurplus));
      const vCut = Math.min(vSurplus, Math.floor((overflow * vSurplus) / totalSurplus));
      const rCut = Math.min(rSurplus, Math.floor((overflow * rSurplus) / totalSurplus));
      pCells -= pCut;
      vCells -= vCut;
      rCells -= rCut;
      overflow -= pCut + vCut + rCut;
    }
    if (overflow > 0 && vCells > minValley) {
      const cut = Math.min(overflow, vCells - minValley);
      vCells -= cut;
      overflow -= cut;
    }
    if (overflow > 0 && pCells > minEdge) {
      const cut = Math.min(overflow, pCells - minEdge);
      pCells -= cut;
      overflow -= cut;
    }
    if (overflow > 0 && rCells > minEdge) {
      const cut = Math.min(overflow, rCells - minEdge);
      rCells -= cut;
      overflow -= cut;
    }
  }

  const pTokStr = formatContextTokens(primacy.tokens);
  const vTokStr = formatContextTokens(valley.tokens);
  const rTokStr = formatContextTokens(recency.tokens);
  const pItems = finiteNonNegInt(primacy.items);
  const vItems = finiteNonNegInt(valley.items);
  const rItems = finiteNonNegInt(recency.items);
  const zoneTag = context.rot_zone ? context.rot_zone.toUpperCase() : "";

  const driftedRules = finiteNonNegInt(valley.drifted_rules);
  const driftedSkills = finiteNonNegInt(valley.drifted_skills);
  const driftedHooks = finiteNonNegInt(valley.drifted_hooks);
  const driftedTokens: string[] = [];
  const driftedParts: string[] = [];
  if (driftedRules > 0) {
    driftedTokens.push(driftedRules + "R");
    driftedParts.push(driftedRules + " rule" + (driftedRules === 1 ? "" : "s"));
  }
  if (driftedSkills > 0) {
    driftedTokens.push(driftedSkills + "S");
    driftedParts.push(driftedSkills + " skill" + (driftedSkills === 1 ? "" : "s"));
  }
  if (driftedHooks > 0) {
    driftedTokens.push(driftedHooks + "H");
    driftedParts.push(driftedHooks + " hook" + (driftedHooks === 1 ? "" : "s"));
  }
  if (driftedParts.length === 0 && context.drifted.length > 0) {
    driftedTokens.push(context.drifted.length + "D");
    driftedParts.push(context.drifted.length + " item" + (context.drifted.length === 1 ? "" : "s"));
  }
  const hasDrift = driftedTokens.length > 0;

  const primacyColor: Slot["color"] = "success";
  const valleyColor = attentionValleyColor(context, hasDrift);
  const recencyColor: Slot["color"] = RECENCY_COLOR;
  const valleyBold = hasDrift || valleyColor === "warning" || valleyColor === "error";

  const headerPrimacy = centerFillSegment(
    pCells,
    "\u2500",
    [
      " Primacy " + pPct + "% (<=15%) ",
      " P " + pPct + "% (<=15%) ",
      "P " + pPct + "% (<=15%)",
      " Primacy " + pPct + "% ",
      " P " + pPct + "% ",
      "P " + pPct + "%",
      "P" + pPct + "%",
      " P ",
    ],
    0,
  );
  const headerValley = centerFillSegment(
    vCells,
    "\u2500",
    zoneTag
      ? [
        " Valley " + vPct + "% \u00b7 " + zoneTag + " ",
        " Valley \u00b7 " + zoneTag + " ",
        " V " + vPct + "% \u00b7 " + zoneTag + " ",
        " V \u00b7 " + zoneTag + " ",
        " " + vPct + "% \u00b7 " + zoneTag + " ",
        " " + zoneTag + " ",
        " Valley ",
        " Val ",
      ]
      : [
        " Valley " + vPct + "% ",
        " V " + vPct + "% ",
        "V " + vPct + "%",
        " Valley ",
        " Val ",
      ],
    0,
  );
  const headerRecency = centerFillSegment(
    rCells,
    "\u2500",
    [
      " Recency " + rPct + "% (~5%) ",
      " R " + rPct + "% (~5%) ",
      "R " + rPct + "% (~5%)",
      " Recency " + rPct + "% ",
      " R " + rPct + "% ",
      "R " + rPct + "%",
      "R" + rPct + "%",
      " R ",
    ],
    0,
  );

  const vBarCandidates = hasDrift
    ? [
      " " + driftedTokens.join(" \u00b7 ") + " \u00b7 " + vTokStr + " ",
      " " + driftedTokens.join(" ") + " \u00b7 " + vTokStr + " ",
      " " + vTokStr + " ",
    ]
    : zoneTag
      ? [" " + zoneTag + " \u00b7 " + vTokStr + " ", " " + vTokStr + " "]
      : [" " + vTokStr + " "];
  const primacyBar = centerFillSegment(pCells, "\u2588", [" CORE ", " P "], 2);
  const valleyBar = centerFillSegment(vCells, hasDrift ? "\u2593" : "\u2592", vBarCandidates, 1);
  const recencyBar = centerFillSegment(rCells, "\u2588", [" NOW ", " R "], 2);

  const valleySummary = hasDrift
    ? driftedParts.join(", ") + " buried"
    : "clear (" + vTokStr + ")";
  const footerPrimacy = alignTextSegment(
    pCells,
    [
      pItems > 0 ? " P " + pTokStr + " \u00b7 " + pItems + "i" : " P " + pTokStr,
      " P " + pTokStr,
      "P " + pTokStr,
      "P:" + pTokStr,
      pTokStr,
    ],
    "left",
  );
  const footerValley = alignTextSegment(
    vCells,
    [
      vItems > 0 && !hasDrift ? valleySummary + " \u00b7 " + vItems + "i" : valleySummary,
      valleySummary,
      "V " + vTokStr,
      vTokStr,
    ],
    "center",
  );
  const footerRecency = alignTextSegment(
    rCells,
    [
      rItems > 0 ? rItems + "i \u00b7 " + rTokStr + " R " : rTokStr + " R ",
      rTokStr + " R ",
      rTokStr + " R",
      "R:" + rTokStr,
      rTokStr,
    ],
    "right",
  );

  const headerRow: Slot[] = [
    { text: "\u256d", dim: true },
    { text: headerPrimacy, color: primacyColor, bold: true, tight: true },
    { text: "\u252c", dim: true, tight: true },
    { text: headerValley, color: valleyColor, ...(valleyBold ? { bold: true } : {}), tight: true },
    { text: "\u252c", dim: true, tight: true },
    { text: headerRecency, color: recencyColor, bold: true, tight: true },
    { text: "\u256e", dim: true, tight: true },
  ];
  const barRow: Slot[] = [
    { text: "\u2502", dim: true },
    { text: primacyBar, color: primacyColor, tight: true },
    { text: "\u2502", dim: true, tight: true },
    { text: valleyBar, color: valleyColor, tight: true },
    { text: "\u2502", dim: true, tight: true },
    { text: recencyBar, color: recencyColor, tight: true },
    { text: "\u2502", dim: true, tight: true },
  ];
  const footerRow: Slot[] = [
    { text: "\u2570", dim: true },
    { text: footerPrimacy, dim: true, tight: true },
    { text: "\u2534", dim: true, tight: true },
    { text: footerValley, color: valleyColor, tight: true },
    { text: "\u2534", dim: true, tight: true },
    { text: footerRecency, dim: true, tight: true },
    { text: "\u256f", dim: true, tight: true },
  ];

  return {
    innerCols,
    primacyWidth: pCells,
    valleyWidth: vCells,
    recencyWidth: rCells,
    totalRenderedWidth: innerCols + 4,
    headerPrimacy,
    headerValley,
    headerRecency,
    primacyBar,
    valleyBar,
    recencyBar,
    footerPrimacy,
    footerValley,
    footerRecency,
    primacyColor,
    valleyColor,
    recencyColor,
    hasDrift,
    headerRow,
    barRow,
    footerRow,
  };
}

/** Format Turn display: `Turn <post>/<total> (c<N>)` after compaction, or `Turn <turns>` before. */
export function formatContextTurns(
  context: Pick<SessionContext, "turns" | "total_turns" | "compactions">,
): string {
  const post = finiteNonNegInt(context.turns);
  const compactions = finiteNonNegInt(context.compactions);
  if (compactions > 0) {
    const total = context.total_turns !== undefined ? finiteNonNegInt(context.total_turns) : post;
    return total > post
      ? "Turn " + post + "/" + total + " (c" + compactions + ")"
      : "Turn " + post + " (c" + compactions + ")";
  }
  return "Turn " + post;
}

function formatTranscriptBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return mb >= 10 ? Math.round(mb) + " MB" : mb.toFixed(1) + " MB";
  }
  if (bytes >= 1024) {
    return Math.round(bytes / 1024) + " KB";
  }
  return bytes + " B";
}

const SESSION_AGE_WARN_COMPACTIONS = 8;
const SESSION_AGE_CRIT_COMPACTIONS = 12;
const SESSION_AGE_WARN_TURNS = 100;
const SESSION_AGE_CRIT_TURNS = 150;
const SESSION_AGE_WARN_BYTES = 25 * 1024 * 1024;
const SESSION_AGE_CRIT_BYTES = 50 * 1024 * 1024;

/**
 * Build a compact, non-squished session-age advisory line when `session_age_severity`
 * is `"warn"` (amber) or `"critical"` (red), adapting cleanly to narrow and wide panes
 * while prioritizing whichever metric(s) actually crossed the warn/critical threshold.
 */
export function buildSessionAgeNote(context: SessionContext, paneWidth = 76): Slot[] | null {
  const severity = context.session_age_severity;
  if (severity !== "warn" && severity !== "critical") {
    return null;
  }
  const resolvedWidth = typeof paneWidth === "number" && Number.isFinite(paneWidth)
    ? Math.floor(paneWidth)
    : 76;
  const maxCols = Math.max(18, resolvedWidth - 2);
  const sizeBytes = context.transcript_bytes !== undefined
    ? finiteNonNegInt(context.transcript_bytes)
    : 0;
  const compactions = finiteNonNegInt(context.compactions);
  const totalTurns = Math.max(
    finiteNonNegInt(context.turns),
    context.total_turns !== undefined ? finiteNonNegInt(context.total_turns) : 0,
  );

  type RankedAgeMetric = { label: string; rank: number; order: number };
  const metrics: RankedAgeMetric[] = [];
  if (sizeBytes > 0) {
    const rank = sizeBytes >= SESSION_AGE_CRIT_BYTES ? 2
      : sizeBytes >= SESSION_AGE_WARN_BYTES ? 1 : 0;
    metrics.push({ label: formatTranscriptBytes(sizeBytes), rank, order: 0 });
  }
  if (compactions > 0) {
    const rank = compactions >= SESSION_AGE_CRIT_COMPACTIONS ? 2
      : compactions >= SESSION_AGE_WARN_COMPACTIONS ? 1 : 0;
    metrics.push({ label: "c" + compactions, rank, order: 1 });
  }
  if (totalTurns > 0) {
    const rank = totalTurns >= SESSION_AGE_CRIT_TURNS ? 2
      : totalTurns >= SESSION_AGE_WARN_TURNS ? 1 : 0;
    metrics.push({ label: totalTurns + "t", rank, order: 2 });
  }

  const fullDetail = metrics.map((metric) => metric.label).join(" \u00b7 ");
  const prioritized = [...metrics].sort((left, right) =>
    (right.rank - left.rank) || (left.order - right.order));
  const triggered = prioritized.filter((metric) => metric.rank > 0);
  const pairDetail = (triggered.length > 0 ? triggered : prioritized)
    .slice(0, 2)
    .map((metric) => metric.label)
    .join(" \u00b7 ");
  const primaryDetail = prioritized[0]?.label ?? "";
  const action = severity === "critical" ? "/handoff now" : "/handoff recommended";
  const reason = context.session_age_reason ? shown(context.session_age_reason).text.trim() : "";

  const candidates: string[] = [];
  if (fullDetail) {
    candidates.push("\u25b2 Session aging (" + fullDetail + ") - " + action);
    if (pairDetail && pairDetail !== fullDetail) {
      candidates.push("\u25b2 Session aging (" + pairDetail + ") - " + action);
    }
    candidates.push("\u25b2 Session aging (" + (pairDetail || fullDetail) + ") - /handoff");
    if (primaryDetail) {
      candidates.push("\u25b2 Aging (" + primaryDetail + ") - /handoff");
    }
  } else {
    if (reason) {
      candidates.push("\u25b2 " + reason);
    }
    candidates.push("\u25b2 Session aging - " + action);
  }
  candidates.push("\u25b2 Aging - /handoff");

  const text = candidates.find((cand) => cand.length <= maxCols)
    ?? candidates[candidates.length - 1]!;
  return [{
    text,
    color: severity === "critical" ? "error" : "warning",
    ...(severity === "critical" ? { bold: true } : {}),
  }];
}

/** Compact attention-zone badge for a category row (e.g. "P", "P·V·R", "V▲"). */
function zoneBadge(zones: readonly ("P" | "V" | "R")[], drifted: boolean): string {
  if (zones.length === 0) {
    return "-";
  }
  return zones.join("\u00b7") + (drifted ? "\u25b2" : "");
}

/** One child item row drawn when a Session Context category is expanded. */
function contextItemRow(categoryId: string, item: ContextItem, options: PaneOptions): Row {
  const itemName = shown(item.name).text;
  const meta: Slot[] = item.turn > 0
    ? [{ text: "turn " + item.turn + (item.drifted ? " \u00b7 drifted \u00b7 press to refresh" : ""),
         ...(item.drifted ? { color: "warning" as const } : { dim: true }) }]
    : [{ text: item.drifted ? "drifted \u00b7 press to refresh" : "startup",
         ...(item.drifted ? { color: "warning" as const } : { dim: true }) }];
  const zoneColor: Slot["color"] = item.drifted ? "warning"
    : item.zone === "P" || item.zone === "R" ? "success" : "subtle";
  const target = item.path || item.name;
  const noun = categoryId === "skills" ? "skill" : categoryId === "hooks" ? "hook" : "rule";
  const refreshPrompt = "Re-read this drifted context " + noun
    + " to bring it back into Recency: " + target;
  return {
    key: "ctx:" + categoryId + ":" + item.key,
    title: "  " + itemName,
    ...(item.drifted ? { state: "waiting" } : {}),
    meta,
    slot: [
      { text: item.hits > 1 ? " \u00d7" + item.hits : " ", width: CTX_ITEMS_COLUMN,
        align: "right", dim: true },
      { text: " ~" + formatContextTokens(item.tokens), width: CTX_TOKENS_COLUMN,
        align: "right", dim: !item.drifted },
      { text: " " + item.percent + "%", width: CTX_PERCENT_COLUMN,
        align: "right", dim: !item.drifted },
      { text: " " + item.zone + (item.drifted ? "\u25b2" : ""), width: CTX_ZONE_COLUMN,
        align: "right", color: zoneColor },
    ],
    ...(item.drifted ? {
      press: {
        key: CONTEXT_ITEM_REFRESH_PREFIX + categoryId + "." + item.key,
        label: "Refresh " + itemName,
        onPress: () => options.actions?.copy(refreshPrompt, "refresh " + itemName),
      },
    } : {}),
    ...(item.path ? { details: [
      { text: "path " + shown(item.path).text },
      { text: "position " + item.pos_pct + "% \u00b7 zone " + item.zone },
    ] } : {}),
  };
}

/** One top-level Session Context category row, clickable via SUBGROUP_PREFIX to toggle its children. */
function contextCategoryRow(category: ContextCategory, rotLevel: SessionContext["rot_level"],
                            expanded: boolean, options: PaneOptions): Row {
  const address = "ctx." + category.id;
  const pressKey = SUBGROUP_PREFIX + address;
  const drifted = category.drifted_count > 0;
  const label = shown(category.label).text;
  return {
    key: "ctx:" + category.id,
    title: (expanded ? "\u25be " : "\u25b8 ") + label,
    ...(drifted ? { state: rotLevel === "error" ? "failed" : "waiting" } : {}),
    dim: category.count === 0 && category.tokens === 0,
    meta: [],
    slot: [
      { text: " " + category.count_label, width: CTX_ITEMS_COLUMN, align: "right",
        dim: category.count === 0 },
      { text: " ~" + formatContextTokens(category.tokens), width: CTX_TOKENS_COLUMN, align: "right",
        dim: category.tokens === 0 },
      { text: " " + category.percent + "%", width: CTX_PERCENT_COLUMN, align: "right",
        dim: category.percent === 0 },
      { text: " " + zoneBadge(category.zones, drifted), width: CTX_ZONE_COLUMN, align: "right",
        color: drifted ? rotTone(rotLevel) : "subtle" },
    ],
    press: { key: pressKey, label, onPress: pressTo(options, pressKey) },
  };
}

/**
 * Section 8: Session Context (Smart 1.5-level live breakdown & Attention Map).
 *
 * The heading states live token usage and rot score even while folded. Expanded,
 * it renders the 6 top-level categories with locked right-aligned columns (each
 * toggleable to show its top 8 items + overflow), Valley Drift / compact actions,
 * and spacious summary (`Turn <post>/<total> (c<N>)` after compaction), 3-zone
 * Attention Map, and adaptive amber/red session-age advisory note lines.
 */
function contextGroup(context: SessionContext, options: PaneOptions): Group {
  const state = groupState(context.state);
  const ageSeverity = context.session_age_severity;
  const ageBadge: Slot | null = ageSeverity === "warn" || ageSeverity === "critical"
    ? {
        text: ageSeverity === "critical" ? "\u25b2 age!" : "\u25b2 aging",
        color: ageSeverity === "critical" ? "error" : "warning",
        ...(ageSeverity === "critical" ? { bold: true } : {}),
      }
    : null;
  if (state !== "ready") {
    if (state === "empty" && ageBadge !== null) {
      const group = sectionGroup("context", [], state, [ageBadge], options);
      const ageNote = buildSessionAgeNote(context, options.width);
      if (ageNote) {
        group.notes = [ageNote];
        group.wrapNotes = true;
      }
      group.attention = true;
      return group;
    }
    return sectionGroup("context", [], state, [], options);
  }
  const summarySlots: Slot[] = [];
  if (ageBadge !== null) {
    // Most-important-first: fitSlots cuts from the end, so placing the age badge
    // first keeps it visible even on narrow folded panes (<75 cols).
    summarySlots.push(ageBadge);
  }
  const approx = context.tokens_exact ? "" : "~";
  if (context.active_tokens !== null) {
    if (summarySlots.length > 0) {
      summarySlots.push({ text: "  \u00b7  ", dim: true });
    }
    const active = approx + formatContextTokens(context.active_tokens);
    const usage = context.window_size !== null && context.window_size > 0
      ? active + " / " + formatContextTokens(context.window_size)
        + (context.used_percent !== null ? " (" + context.used_percent + "%)" : "")
      : active + " tok";
    summarySlots.push({ text: usage });
  }
  if (summarySlots.length > 0) {
    summarySlots.push({ text: "  \u00b7  ", dim: true });
  }
  const zoneTone = contextZoneTone(context);
  const rotGlyph = zoneTone === "success" ? "\u25cf" : "\u25b2";
  const rotLabel = context.rot_zone !== undefined && context.rot_zone !== null
      && context.recall_pct !== undefined && context.recall_pct !== null
    ? rotGlyph + " " + context.rot_zone + " ~" + context.recall_pct + "%"
    : rotGlyph + " ROT " + context.rot_score + "%";
  summarySlots.push({
    text: rotLabel,
    color: zoneTone,
  });

  const rows: Row[] = [];
  for (const category of context.categories) {
    const address = "ctx." + category.id;
    const expanded = options.expandedGroups?.[address] === true;
    rows.push(contextCategoryRow(category, context.rot_level, expanded, options));
    if (expanded) {
      const topItems = category.items.slice(0, 8);
      for (const item of topItems) {
        rows.push(contextItemRow(category.id, item, options));
      }
      const overflow = Math.max(0, category.items.length - topItems.length) + category.more;
      if (overflow > 0) {
        rows.push({
          key: "ctx:" + category.id + ":more",
          title: "  +" + overflow + " more",
          dim: true,
          meta: [],
          slot: [],
        });
      }
    }
  }

  if (context.drifted.length > 0) {
    const paths = context.drifted.map((item) => item.path || item.name).filter(Boolean);
    const preview = context.drifted.slice(0, 3).map((item) => shown(item.name).text).join(", ")
      + (context.drifted.length > 3 ? ", +" + (context.drifted.length - 3) + " more" : "");
    const prompt = "Re-read these drifted context rules/skills to bring them back into Recency: "
      + paths.join(", ");
    rows.push({
      key: "ctx:action:drift",
      title: "[ Refresh drifted (" + context.drifted.length + ") ]",
      state: context.rot_level === "error" ? "failed" : "waiting",
      meta: [{ text: context.drifted.length + " in Valley: " + preview, color: "warning" }],
      slot: [{ text: "press to copy", dim: true }],
      press: {
        key: CONTEXT_REFRESH,
        label: "Refresh drifted",
        onPress: () => options.actions?.copy(prompt, "refresh drifted context prompt"),
      },
    });
  } else {
    const guidanceCats = context.categories.filter(
      (cat) => (cat.id === "rules" || cat.id === "skills")
        && (cat.count > 0 || cat.items.length > 0),
    );
    if (guidanceCats.length > 0) {
      const uniqueTargets = [...new Set(
        guidanceCats.flatMap((cat) => cat.items).map((item) => item.path || item.name).filter(Boolean),
      )].slice(0, 6);
      const rereadPrompt = uniqueTargets.length > 0
        ? "Re-read active session rules/skills to keep them sharp in Recency: " + uniqueTargets.join(", ")
        : "Re-read active session rules and skills to keep them sharp in Recency.";
      const totalGuidance = guidanceCats.reduce((sum, cat) => sum + cat.count, 0);
      rows.push({
        key: "ctx:action:reread",
        title: "[ Re-read rules ]",
        meta: [{
          text: totalGuidance + " active rule/skill item"
            + (totalGuidance === 1 ? "" : "s") + " \u2014 refresh into Recency",
          dim: true,
        }],
        slot: [{ text: "press to copy", dim: true }],
        press: {
          key: CONTEXT_REFRESH,
          label: "Re-read rules",
          onPress: () => options.actions?.copy(rereadPrompt, "re-read rules prompt"),
        },
      });
    }
  }

  const highFill = context.used_percent !== null && context.used_percent >= 80;
  const critFill = context.used_percent !== null && context.used_percent >= 90;
  const compactSevere = critFill || context.rot_zone === "DECAY" || context.rot_zone === "CRIT"
    || context.rot_score >= 60;
  const compactWarn = !compactSevere
    && (highFill || context.rot_zone === "DRIFT" || context.rot_level === "warning");
  const compactReason = highFill
    ? "window " + context.used_percent + "% full"
    : context.rot_zone !== undefined && context.rot_zone !== null
      ? context.rot_zone + (context.recall_pct !== undefined && context.recall_pct !== null
        ? " ~" + context.recall_pct + "%" : "")
      : "ROT " + context.rot_score + "%";
  rows.push({
    key: "ctx:action:compact",
    title: "[ /compact ]",
    ...(compactSevere ? { state: "failed" } : compactWarn ? { state: "waiting" } : {}),
    meta: compactSevere
      ? [{ text: compactReason + " \u2014 flush old tool outputs", color: "error" }]
      : compactWarn
        ? [{ text: compactReason + " \u2014 compact to restore sharpness", color: "warning" }]
        : [{ text: "compact session context when ready", dim: true }],
    slot: [{ text: "press to copy", dim: true }],
    press: {
      key: CONTEXT_COMPACT,
      label: "/compact",
      onPress: () => options.actions?.copy("/compact", "/compact command"),
    },
  });

  // Category rows are bounded (6 top-level + at most 2 actions), and child items
  // open only when clicked, so expanding a category should never truncate its children.
  const group = sectionGroup("context", rows, state, summarySlots,
                             { ...options, shownAll: { ...options.shownAll, context: true } });
  group.columns = [
    { text: " ITEMS", width: CTX_ITEMS_COLUMN, align: "right" },
    { text: " ~TOK", width: CTX_TOKENS_COLUMN, align: "right" },
    { text: " %CTX", width: CTX_PERCENT_COLUMN, align: "right" },
    { text: " ZONE", width: CTX_ZONE_COLUMN, align: "right" },
  ];

  const nextNote = context.next_zone
    ? (context.turns_to_next !== null && context.turns_to_next !== undefined && context.turns_to_next >= 1
      ? " \u00b7 next " + context.next_zone + " in ~" + context.turns_to_next
        + " turn" + (context.turns_to_next === 1 ? "" : "s")
      : context.next_delta !== null && context.next_delta !== undefined
        ? " \u00b7 next " + context.next_zone + " in +" + formatContextTokens(context.next_delta)
        : "")
    : "";
  const summaryNote: Slot[] = [{
    text: "Overhead ~" + formatContextTokens(context.overhead_tokens) + " ("
      + context.overhead_percent + "% ctx) \u00b7 Chat & Tools ~"
      + formatContextTokens(context.chat_tokens) + " (" + context.chat_percent + "%) \u00b7 "
      + formatContextTurns(context)
      + nextNote,
    dim: true,
  }];
  const ribbon = buildAttentionRibbon(context, options.width);
  const ageNote = buildSessionAgeNote(context, options.width);
  group.notes = ageNote
    ? [summaryNote, ribbon.headerRow, ribbon.barRow, ribbon.footerRow, ageNote]
    : [summaryNote, ribbon.headerRow, ribbon.barRow, ribbon.footerRow];
  group.wrapNotes = true;
  group.observed = context.categories.length;
  group.attention = zoneTone !== "success" || highFill || ageNote !== null;
  return group;
}

/**
 * Build unified actionable health alerts for the Warnings section:
 * 1. Context rot / Valley drift and high-fill / DECAY / CRIT compact recommendations.
 * 2. Own skill security alerts only (`scope === "own"`, flagged / HIGH / CRITICAL).
 * 3. Collector / source errors.
 */
export function actionableWarnings(snapshot: Snapshot): ActionableWarning[] {
  const alerts: ActionableWarning[] = [];
  const context = snapshot.context;
  if (context.state === "ready") {
    const rotZone = context.rot_zone;
    const isSevereZone = rotZone === "DECAY" || rotZone === "CRIT";
    const isDriftZone = rotZone === "DRIFT";
    if (context.drifted.length > 0 && (context.rot_score >= 30 || isDriftZone || isSevereZone)) {
      const names = context.drifted.slice(0, 4).map((item) => item.name).filter(Boolean);
      const paths = context.drifted.slice(0, 6).map((item) => item.path || item.name).filter(Boolean);
      const valley = context.zones.valley;
      const rulesCount = Math.max(valley.drifted_rules, context.drifted.filter((item) => item.category === "rules").length);
      const skillsCount = Math.max(valley.drifted_skills, context.drifted.filter((item) => item.category === "skills").length);
      const hooksCount = Math.max(valley.drifted_hooks, context.drifted.filter((item) => item.category === "hooks").length);
      const parts: string[] = [];
      if (rulesCount > 0) {
        parts.push(rulesCount + " rule" + (rulesCount === 1 ? "" : "s"));
      }
      if (skillsCount > 0) {
        parts.push(skillsCount + " skill" + (skillsCount === 1 ? "" : "s"));
      }
      if (hooksCount > 0) {
        parts.push(hooksCount + " hook" + (hooksCount === 1 ? "" : "s"));
      }
      if (parts.length === 0) {
        parts.push(context.drifted.length + " guidance item"
                   + (context.drifted.length === 1 ? "" : "s"));
      }
      const badge = rotZone !== undefined && rotZone !== null
          && context.recall_pct !== undefined && context.recall_pct !== null
        ? rotZone + " ~" + context.recall_pct + "%"
        : "ROT " + context.rot_score + "%";
      alerts.push({
        id: "context:drift",
        source: "Context",
        level: (context.rot_score >= 60 || isSevereZone) ? "error" : "warning",
        title: parts.join(", ") + " in Valley (" + badge + ")",
        detail: names.join(", "),
        action_kind: "refresh_drifted",
        action_label: "Refresh",
        action_prompt: "Re-read these drifted context rules/skills to bring them back into Recency: "
          + paths.join(", "),
      });
    }
    const highFill = context.used_percent !== null && context.used_percent >= 80;
    if (highFill || isSevereZone || context.rot_score >= 60) {
      const zoneLabel = rotZone !== undefined && rotZone !== null
        ? rotZone + (context.recall_pct !== undefined && context.recall_pct !== null
          ? " ~" + context.recall_pct + "%" : "")
        : "ROT " + context.rot_score + "%";
      const title = highFill && context.used_percent !== null
        ? "Context window " + context.used_percent + "% full -- compact recommended"
        : isSevereZone
          ? "Context " + zoneLabel
            + (context.used_percent !== null ? " (" + context.used_percent + "% full)" : "")
            + " -- compact recommended"
          : context.used_percent !== null
            ? "Context window " + context.used_percent + "% full -- compact recommended"
            : "Context window ROT " + context.rot_score + "% -- compact recommended";
      alerts.push({
        id: "context:compact",
        source: "Context",
        level: (context.used_percent !== null && context.used_percent >= 90) || isSevereZone
          ? "error" : "warning",
        title,
        detail: "Flush old tool outputs to restore Primacy/Recency sharpness",
        action_kind: "compact",
        action_label: "/compact",
        action_prompt: "/compact",
      });
    }
  }
  if (context.state === "ready" || context.state === "empty") {
    const ageSeverity = context.session_age_severity;
    if (ageSeverity === "warn" || ageSeverity === "critical") {
      const reason = context.session_age_reason?.trim() ?? "";
      alerts.push({
        id: "context:age",
        source: "Context",
        level: ageSeverity === "critical" ? "error" : "warning",
        title: ageSeverity === "critical"
          ? "Session aging (critical)"
          : "Session aging",
        detail: reason || "Start a fresh session via /handoff to keep responses crisp",
        action_kind: "handoff",
        action_label: "/handoff",
        action_prompt: "/handoff",
      });
    }
  }

  for (const item of snapshot.skills.items) {
    if (item.scope !== "own") {
      continue;
    }
    const verdict = item.verdict.toLowerCase();
    const issue = item.issue ?? "";
    if (verdict !== "flagged" && !/\b(?:HIGH|CRITICAL)\b/i.test(issue)) {
      continue;
    }
    const name = item.name || item.target || "skill";
    const target = item.target || name;
    alerts.push({
      id: "skill:" + name,
      source: "Skill",
      level: verdict === "flagged" ? "error" : "warning",
      title: name + ": " + (item.verdict || "flagged"),
      detail: issue || target,
      action_kind: "ask",
      action_label: "Ask",
      action_prompt: "Audit security finding in my skill " + target + ": " + (issue || item.verdict),
    });
  }

  const errors = allErrors(snapshot);
  errors.forEach((error, index) => {
    alerts.push({
      id: "source:" + error.source + ":" + index,
      source: error.source,
      level: "error",
      title: error.reason,
      detail: "",
      action_kind: "retry",
      action_label: "Retry",
      action_prompt: "Investigate why fleet source '" + error.source + "' failed: " + error.reason,
    });
  });

  return alerts;
}

/** One actionable warning row with category badge, stable motion key, and clickable action. */
function warningRow(alert: ActionableWarning, options: PaneOptions): Row {
  const tone: Slot["color"] = alert.level === "error" ? "error" : "warning";
  return {
    key: "warn:" + alert.id,
    title: shown(alert.title).text,
    state: alert.level === "error" ? "failed" : "waiting",
    lead: [{ text: shown(alert.source).text, color: tone, bold: true }],
    meta: alert.detail ? [{ text: shown(alert.detail).text, dim: true }] : [],
    slot: [{ text: "[" + alert.action_label + "]", color: tone }],
    press: {
      key: WARNING_PREFIX + alert.id,
      label: alert.action_label,
      onPress: () => {
        if (alert.action_kind === "retry" && options.actions?.refresh) {
          options.actions.refresh();
        } else {
          options.actions?.copy(alert.action_prompt, alert.action_label + " (" + alert.source + ")");
        }
      },
    },
  };
}

function warningGroup(snapshot: Snapshot, options: PaneOptions): Group {
  const alerts = actionableWarnings(snapshot);
  const rows = alerts.map((alert) => warningRow(alert, options));
  const interactive = interactiveLine(snapshot.roster);
  const sessions = Object.values(snapshot.roster.interactive).reduce((sum, count) => sum + count, 0);
  const onlySourceErrors = alerts.length > 0
    && alerts.every((alert) => alert.action_kind === "retry");
  const hasError = alerts.some((alert) => alert.level === "error");
  const summary: Slot[] = rows.length === 0
    ? [{ text: "none", dim: true }]
    : onlySourceErrors
      ? [{ text: rows.length + " source" + (rows.length === 1 ? "" : "s"), color: "error" }]
      : [{ text: rows.length + " alert" + (rows.length === 1 ? "" : "s"),
           color: hasError ? "error" : "warning" }];
  if (sessions > 0) {
    summary.push({ text: "  " + sessions + " interactive", dim: true });
  }
  const group = sectionGroup("warnings", rows, "ready", summary, options);
  group.attention = rows.length > 0;
  const notes: Slot[][] = [];
  if (interactive) {
    notes.push(interactive);
  }
  if (notes.length) {
    group.notes = notes;
  }
  return group;
}

/**
 * One binding: the key, and what pressing it does.
 *
 * The key is the title and the action is the quiet line under it, which is the
 * same shape every other row on the pane uses, so a shortcut reads as a thing
 * with a name rather than as a sentence a person has to parse.
 */
/**
 * One row a person's command printed. Every string came from someone else's
 * program, so it is masked on the way in like a session's own text, and a bar is
 * drawn only from the two figures the command gave.
 */
function customRow(row: CustomRow, options: PaneOptions): Row {
  const bar = row.done !== null && row.total !== null && row.total > 0 && row.done <= row.total
    ? { done: row.done, total: row.total, failed: row.failed ?? undefined,
        cells: options.geometry.progressCells }
    : undefined;
  return {
    title: shown(row.title).text,
    state: row.state ?? undefined,
    meta: row.detail ? [{ text: shown(row.detail).text }] : [],
    slot: row.slot ? [{ text: shown(row.slot).text, dim: true }] : [],
    bar,
  };
}

/** A section a person added, drawn from the rows its command printed. */
function customGroup(name: string, section: CustomSection | undefined,
                     options: PaneOptions): Group {
  if (section === undefined) {
    // The order names it and the reading carries nothing for it: the custom
    // reader itself went wrong, which the warnings name.
    return sectionGroup(name, [], "failed", [], options);
  }
  const rows = section.rows.map((row) => customRow(row, options));
  const counted: Slot[] = section.summary
    ? [{ text: shown(section.summary).text }]
    : primaryCount(section.printed, "row" + (section.printed === 1 ? "" : "s"));
  const held: Slot[] = section.printed > rows.length
    ? [{ text: rows.length + " shown", dim: true }]
    : [];
  const group = sectionGroup(name, rows, partial(rows, section.state),
                             combine([counted, held]), options);
  group.observed = rows.length;
  // A person's own command decides its rows' states, so a row it calls failed
  // or waiting is read as the pane reads its own.
  group.attention = section.rows.some((row) => ["failed", "error", "blocked", "waiting"]
    .includes(row.state ?? ""));
  return group;
}

function keyRow(key: string, does: string): Row {
  return { title: key, meta: [{ text: does }], slot: [] };
}


/** The key a pacer row is addressed by. */
export const PACER_PREFIX = "pacer.";
/** How many of pacer's recent runs the section draws, which are its failures. */
const PACER_RUNS = 3;

/**
 * Pacer's live configuration, as its own status reports it.
 *
 * Pacer's slots, its worker count and its scheduling class are tunable while
 * the machine runs, from pacer's own command or from a dashboard driving it, so
 * this row is drawn from each read rather than from what the configuration said
 * when the session started. A field pacer did not report is left out of the
 * row instead of being filled with a default it never sent.
 */
function pacerSettingsRow(document: Pacer): Row | null {
  const said: string[] = [];
  if (document.slotCount !== null) {
    const workers = document.workersPerRun === null ? ""
      : ", " + document.workersPerRun + " per run";
    said.push(document.slotCount + (document.slotCount === 1 ? " slot" : " slots") + workers);
  } else if (document.workersPerRun !== null) {
    said.push(document.workersPerRun + " per run");
  }
  const scheduling: string[] = [];
  if (document.qos !== null && document.qos !== undefined && document.qos !== "") {
    scheduling.push("qos " + shown(document.qos).text);
  }
  if (typeof document.nice === "number") {
    scheduling.push("nice " + document.nice);
  }
  if (said.length === 0 && scheduling.length === 0) {
    return null;
  }
  const meta: Slot[] = [];
  if (said.length > 0) {
    meta.push({ text: said.join("") });
  }
  if (scheduling.length > 0) {
    meta.push({ text: (meta.length > 0 ? "  " : "") + scheduling.join(", "), dim: true });
  }
  return { key: PACER_PREFIX + "settings", title: "Settings", slot: [], meta };
}

/**
 * Heavy work running while pacer's slots sit idle.
 *
 * Drawn only when pacer counted something: a machine with nothing outside is
 * the ordinary case, and a row saying so on every read is noise.
 */
function pacerOutsideRow(document: Pacer): Row | null {
  const counted = document.outsideCount ?? document.outside?.length ?? null;
  if (counted === null || counted === 0) {
    return null;
  }
  const said: string[] = [];
  if (document.outsideCpu !== null) {
    said.push(Math.round(document.outsideCpu * 10) / 10 + "% cpu");
  }
  const named = (document.outside ?? []).map((entry) => entry.pattern)
    .filter((pattern): pattern is string => pattern !== null && pattern !== "");
  if (named.length > 0) {
    said.push(named.slice(0, 3).map((pattern) => shown(pattern).text).join(", "));
  }
  return { key: PACER_PREFIX + "outside", title: "Outside pacer",
           meta: said.length > 0 ? [{ text: said.join(", "), dim: true }] : [],
           slot: [{ text: counted + (counted === 1 ? " process" : " processes") }] };
}

/**
 * What a run's folder name says to a person.
 *
 * Pacer names a run by the folder it started in: the git root, or the folder
 * itself where there is no repository. A session an agent launched runs from a
 * temporary worktree, which has no useful name, so its folder is said for what
 * it is with as much of its identity as still tells two of them apart. Pacer
 * publishes no command text, so this is what is known.
 */
function runLabel(repo: string | null): string | null {
  if (repo === null || repo === "") {
    return null;
  }
  const name = shown(repo).text;
  const agent = /^(?:agent|worktree)-([0-9a-f]{6,})(-.+)?$/i.exec(name);
  if (agent !== null) {
    return "agent " + agent[1]!.slice(0, 8) + (agent[2] ?? "");
  }
  // A post-merge check runs in a scratch tree named for the repository and the
  // commit; the tree suffix says nothing a reader needs and the whole name
  // would be cut to an ellipsis in its column.
  const postMerge = /^post-merge-(.+)\.tree$/.exec(name);
  if (postMerge !== null) {
    return shown(postMerge[1]).text;
  }
  return name;
}

/** One slot: what is running in it and for how long, or free. */
/**
 * The columns the slot rows share, the gap before each included.
 *
 * They are fixed rather than measured from what the slots hold. A column drawn
 * to its widest cell moved every time a run started, finished or changed folder,
 * and a pane that re-reads pacer every second while a slot is busy never showed
 * the same table twice: the headers and the values jumped under each other on
 * every read. A fixed table is the same table at every read, and a value too
 * long for its cell is cut to it instead of moving the cells after it.
 *
 * The label is a column too, so the repo starts at the same cell after it on
 * every row: left-anchored beside the label, not carried to the right edge with
 * the figures. The worktree stays right-anchored and the elapsed cell holds the
 * row's last cells, so only the space between them moves as a slot changes.
 */
const SLOT_LABEL = 20;
const SLOT_PROJECT = 20;
const SLOT_WORKTREE = 18;
// Wide enough for "ELAPSED", the word above the column, and for "23h 59m".
const SLOT_ELAPSED = 7;

/** The row above the slots, drawn through the same cells so it cannot sit off them. */
function pacerHeaderRow(): Row {
  const cells: Slot[] = [
    { text: " WORKTREE", width: SLOT_WORKTREE + 1, align: "right", dim: true },
    { text: " ELAPSED", width: SLOT_ELAPSED + 1, align: "right", dim: true },
  ];
  return { key: PACER_PREFIX + "header", title: "", titleWidth: SLOT_LABEL, meta: [],
           header: true,
           lead: [{ text: "REPO", width: SLOT_PROJECT, align: "left", dim: true }],
           slot: cells };
}

/**
 * The watchdog's mark for a held slot, or nothing when there is none to draw.
 *
 * A healthy run and a lock whose run just ended are the ordinary case, and a
 * row saying so on every read is noise. A suspect run is one the watchdog is
 * watching; a wedge is the same condition it has watched for long enough to
 * call it stuck. The label fits in the slot column and the watchdog's reason
 * stays on hover.
 */
function pacerLiveness(liveness: PacerLiveness | null | undefined): {
  state: "waiting" | "failed"; label: "suspect" | "wedge"; cell: Slot } | null {
  if (liveness === null || liveness === undefined
      || (liveness.state !== "suspect" && liveness.state !== "wedge")) {
    return null;
  }
  let detail: string = liveness.state;
  if (liveness.unchangedSeconds !== null && liveness.unchangedSeconds > 0) {
    detail += ", unchanged " + durationText(liveness.unchangedSeconds);
  }
  if (liveness.reason !== null && liveness.reason !== "") {
    detail += ": " + shown(liveness.reason).text;
  }
  return { state: liveness.state === "wedge" ? "failed" : "waiting",
           label: liveness.state,
           cell: { text: detail,
                   color: liveness.state === "wedge" ? "error" : "warning" } };
}

/** One slot as a row of four columns: its number, project, worktree and elapsed. */
function pacerSlotRow(slot: PacerSlot, now: number): Row {
  const key = PACER_PREFIX + "slot:" + slot.slot;
  // Pacer's own name for the slot, once it sends one: the reserved slot says so
  // rather than being counted in with the ordinary ones.
  // Slot 0 is the one a long run reserves, and it is drawn every read: pacer's own
  // name says so when it sends one, and the slot number says so when it does not, so
  // the first row never changes its name between two reads.
  const title = slot.slot === 0 ? "Long" : shown(slot.name ?? "Slot " + (slot.slot + 1)).text;
  const project = slot.busy ? shown(slot.project).text : "";
  // The lock says busy; the text inside it says who, in the only terms pacer
  // keeps. A slot held by somebody pacer could not name is still held.
  const run = slot.busy ? runLabel(slot.repo) ?? "held" : "free";
  // A run in a folder that is no repository is named by its own folder, which
  // is also what the project cell then holds: one name, drawn once.
  const worktree = run === project ? "" : run;
  const elapsed = slot.busy && slot.startedAt !== null
    ? durationText(now - slot.startedAt) : "";
  const quiet = slot.busy ? undefined : true;
  // A column after the first carries its own leading gap, so the row and the
  // names above it measure the same line.
  const cells: Slot[] = [
    { text: " " + worktree, width: SLOT_WORKTREE + 1, align: "right", dim: quiet },
    { text: " " + elapsed, width: SLOT_ELAPSED + 1, align: "right", dim: quiet },
  ];
  const row: Row = { key, title, titleWidth: SLOT_LABEL, meta: [],
                     lead: [{ text: project, width: SLOT_PROJECT, align: "left",
                              dim: quiet, bold: true }],
                     slot: cells };
  // A slot the watchdog doubts is the one thing on this table a person has to
  // act on, so its mark and state win over the ordinary "working" dot. A free
  // slot is never marked: nothing holds it for a run to be stuck in.
  const marked = slot.busy ? pacerLiveness(slot.liveness) : null;
  if (marked !== null) {
    return { ...row, title: marked.label + " " + title, state: marked.state, meta: [marked.cell] };
  }
  return slot.busy ? { ...row, state: "working" } : row;
}

/** One finished run: passed, refused, stopped by a signal, or the exit it failed with. */
function pacerRunRow(run: PacerRun, index: number, now: number): Row {
  // Only what went wrong reaches this row: a refusal, or the exit it came back
  // with. A pass and a run the person stopped are not drawn at all.
  const refused = run.mode === "refused";
  const word = refused ? "refused" : "exit " + run.exit;
  const said: string[] = [];
  if (run.reason !== null) {
    said.push(shown(run.reason).text);
  } else {
    if (run.waitSeconds !== null) {
      said.push("waited " + durationText(run.waitSeconds));
    }
    if (run.runSeconds !== null) {
      said.push("ran " + durationText(run.runSeconds));
    }
  }
  said.push(ageText(now - run.at));
  return {
    key: PACER_PREFIX + "run:" + index + ":" + run.at,
    title: runLabel(run.repo) ?? "a run",
    state: "failed",
    meta: [{ text: said.join(", "), dim: true }],
    slot: [{ text: word, color: "error" }],
  };
}

/**
 * The machine's run slots, as pacer reports them, drawn below this session.
 *
 * A machine whose configuration names no pacer draws no section: the tooling
 * is the owner's. A field pacer did not report draws nothing rather than a
 * nought, because nobody waiting and nobody counted are different answers.
 */
function pacerGroup(document: Pacer | undefined, options: PaneOptions): Group | undefined {
  if (document === undefined || document.state === "disabled"
      || document.state === "unconfigured") {
    return undefined;
  }
  const state = groupState(document.state);
  if (state !== "ready") {
    return sectionGroup("pacer", [], state, [], options);
  }
  // The slots come first: they are the section's live state, and the column
  // names above them are theirs. The switch's own settings follow, then what
  // waits and what went wrong.
  const rows: Row[] = [pacerHeaderRow(),
                       ...document.slots
                         .filter((slot) => document.slotCount === null
                           || slot.slot < document.slotCount || slot.busy)
                         .map((slot) => pacerSlotRow(slot, options.now))];
  const settings = pacerSettingsRow(document);
  if (settings !== null) {
    // An off the environment holds says why: no press here or on the band's
    // gear can undo it, and the gear alone does not carry the reason. A switch
    // reading that is merely missing is not that, and says nothing here.
    if (document.enabled === false && document.switchSource === "env"
        && document.reason !== null) {
      const why = { text: "off: " + shown(document.reason).text, dim: true };
      settings.meta = [...(settings.meta ?? []), why];
    }
    rows.push(settings);
  }
  const outside = pacerOutsideRow(document);
  if (outside !== null) {
    rows.push(outside);
  }
  const waiting = document.waiting;
  if (waiting !== null && waiting.length > 0) {
    const longest = waiting.reduce((first, caller) => caller.since < first.since ? caller : first);
    rows.push({ key: PACER_PREFIX + "waiting", title: "Waiting", state: "waiting",
                meta: [{ text: (longest.repo === null ? "" : shown(longest.repo).text + " ")
                         + "waiting " + durationText(options.now - longest.since), dim: true }],
                slot: [{ text: waiting.length + (waiting.length === 1 ? " caller" : " callers") }] });
  }
  // A run that passed says nothing a person has to act on, and pacer's recent
  // list is mostly passes. The section keeps what went wrong: a refusal, or a
  // run that came back with anything but zero. A run the person stopped is
  // neither: it was ended on purpose, and it is not drawn as a failure.
  const runs = [...(document.recent ?? [])]
    .filter((run) => run.mode === "refused"
      || (run.exit !== 0 && run.mode !== "interrupted"))
    .sort((first, second) => second.at - first.at)
    .slice(0, PACER_RUNS);
  rows.push(...runs.map((run, index) => pacerRunRow(run, index, options.now)));
  const summary: Slot[] = [];
  if (document.enabled === false) {
    summary.push({ text: "off" });
  } else {
    // Pacer lists the slot files on disk, which can outnumber the pool after
    // `config set slots` shrinks it. Only a slot in the pool is counted, since
    // one above it is a file no run can be given; the heading names how many
    // are above it so a held one drawn below is not read as spare capacity.
    const pool = document.slotCount;
    const held = document.slots.filter((slot) => slot.busy);
    const busy = pool === null
      ? held.length
      : held.filter((slot) => slot.slot < pool).length;
    summary.push({ text: busy + " of " + (pool ?? document.slots.length) + " busy" });
    const above = pool === null
      ? 0 : document.slots.filter((slot) => slot.slot >= pool).length;
    if (above > 0) {
      summary.push({ text: "  +" + above + " above the pool", dim: true });
    }
    if (waiting !== null) {
      summary.push({ text: "  " + (waiting.length === 0 ? "none" : waiting.length) + " waiting",
                     dim: waiting.length === 0 });
    }
  }
  // Suspect and wedge counts stay visible while pacer is off because held slots can still need attention.
  const suspect = document.slots.filter((slot) => slot.busy
    && slot.liveness?.state === "suspect").length;
  const wedge = document.slots.filter((slot) => slot.busy
    && slot.liveness?.state === "wedge").length;
  const alarms: Slot[] = [];
  if (suspect > 0) {
    alarms.push({ text: "  " + suspect + " suspect", color: "warning" });
  }
  if (wedge > 0) {
    alarms.push({ text: "  " + wedge + " wedge", color: "error" });
  }
  const heading = options.width < options.narrowAt
    ? [...alarms.reverse(), ...summary] : [...summary, ...alarms];
  return sectionGroup("pacer", rows, state, heading, options);
}

/**
 * What this pane's keys do, and the tips the configuration carries with them.
 *
 * The bindings come first, because they are this pane's own: every one is
 * carried by a control the pane actually draws, so the list describes the pane
 * a person is looking at rather than a set of shortcuts they have to hope
 * apply here. The tips follow, and they are advice about the prompt rather than
 * about this pane, which is why turning them off leaves the keys standing.
 */
function keyGroup(options: PaneOptions): Group {
  const keys = options.keys;
  const bindings: Row[] = [
    keyRow(keys.close, "close this pane"),
    keyRow(keys.collapse, "fold every section"),
    keyRow(keys.expand, "open every section"),
    keyRow("1-9", "fold one section, by its place in the pane"),
  ];
  const tipRows = (list: string[]): Row[] => list.map((tip) => ({ title: tip, meta: [], slot: [] }));
  const tips = keys.tipsEnabled ? tipRows(keys.tips ?? []) : [];
  const tmux = keys.tipsEnabled ? tipRows(keys.tmuxTips ?? []) : [];
  // One section, two parts: this pane's own keys with the prompt tips, and the
  // terminal's bindings. Each part is named by a heading over its first row
  // rather than by a section of its own, so the picker stays one line shorter
  // and `/keys` still opens one thing.
  const part = (heading: string, list: Row[]): Row[] => {
    const first = list[0];
    if (first === undefined) {
      return [];
    }
    return [{ ...first, before: headingSlot(heading) }, ...list.slice(1)];
  };
  const rows = [...part(PANE_HEADING, [...bindings, ...tips]), ...part(TMUX_HEADING, tmux)];
  const summary: Slot[] = [{ text: bindings.length + " keys" }];
  if (!keys.tipsEnabled) {
    summary.push({ text: "  tips off", dim: true });
  } else {
    if (tips.length) {
      summary.push({ text: "  " + tips.length + " tips", dim: true });
    }
    if (tmux.length) {
      summary.push({ text: "  " + tmux.length + " tmux", dim: true });
    }
  }
  // A section with no rows at all is not a reading: the pane's own keys are
  // always there to be listed, so an empty list would mean this build draws no
  // controls, which it does.
  return sectionGroup("keys", rows, "ready", summary, options);
}

/** The label over one part of a section, in the tone a section's own name uses. */
function headingSlot(heading: string): Slot[] {
  return [{ text: heading, color: "subtle", bold: true }];
}

/** Every section's groups, by section name, before the pane decides which are drawn. */
function builtGroups(snapshot: Snapshot, options: PaneOptions): Record<string, Group[]> {
  const built: Record<string, Group[]> = {
    sessions: rosterGroups(snapshot.roster, options),
    session: [sessionGroup(snapshot.session, options, snapshot.generated_at)],
    prs: [pullRequestGroup(snapshot.prs, options)],
    context: [contextGroup(snapshot.context, options)],
    skills: [skillGroup(snapshot.skills, options)],
    worktrees: [worktreeGroup(snapshot.worktrees, options)],
    load: [loadGroup(snapshot.load, options)],
    warnings: [warningGroup(snapshot, options)],
    keys: [keyGroup(options)],
  };
  const paced = pacerGroup(snapshot.pacer, options);
  if (paced !== undefined) {
    built.pacer = [paced];
  }
  if (snapshot.disk !== undefined) {
    built.disk = [customGroup("disk", snapshot.disk, options)];
  }
  for (const name of options.sectionOrder) {
    if (name.startsWith(CUSTOM_PREFIX)) {
      built[name] = [customGroup(name, snapshot.custom.sections[name.slice(CUSTOM_PREFIX.length)],
                                 options)];
    }
  }
  return built;
}

/**
 * Whether a section is switched off: this session's press on its name in the
 * picker when there is one, and the configuration's `off` when there is none.
 */
export function switchedOff(name: string, options: PaneOptions): boolean {
  return options.putAway?.[name] ?? options.sections[name]?.off ?? false;
}

/**
 * The whole pane: the groups the configuration asks for, in the order it asks for
 * them, and a header that says what was observed and what could not be read.
 */
/**
 * The rows the needs-you inbox draws: the band's own items, in its own order.
 *
 * The text is masked like every other name in the pane, and the reading that
 * produced the item is drawn beside it, so a failing pull request and a job
 * that stopped waiting are told apart before anything is opened. The item keys
 * are the band's, so a dismissal hides the same item on both surfaces.
 */
/** The pane section each attention source's rows are drawn in. */
const ATTENTION_SECTIONS: Record<string, string> = {
  roster: "sessions", prs: "prs", skills: "skills", worktrees: "worktrees", pacer: "pacer",
};

function inboxRows(items: AttentionItem[],
                   focus?: (filter: Focus, section?: string) => void): Row[] {
  return items.map((item) => {
    const state = item.level === "error" ? "failed" : "waiting";
    return {
      key: "inbox:" + item.key,
      title: shown(item.text).text,
      state,
      lead: [{ text: item.source, dim: true }],
      meta: [],
      // The state word sits beside its dot in the same tone, so the line says
      // "failed" or "waiting" and not only shades it, and the band's figure
      // names the same state in the same tone.
      slot: [{ text: state, width: 7, align: "right", color: toneOf(state) }],
      // A press shows the row it came from: the item names a source, and the
      // state alone is not enough, since a worktree or a refused run is drawn
      // in its own section and never among the rows that are waiting. The
      // section is the pane's, which is named apart from the reader's.
      ...(focus === undefined ? {} : {
        press: { key: "inbox." + item.key, label: item.text,
                 onPress: () => focus(state, ATTENTION_SECTIONS[item.source]) },
      }),
    };
  });
}

/**
 * The headroom table's rows: one provider, one window, what is left and where
 * the figure came from.
 *
 * The remaining share is the provider's own used percentage subtracted from a
 * hundred, and it is drawn only where the reading stated one: a missing quota
 * drawn as a nought left is the strongest claim a table can make about a
 * machine nobody measured. The window's reset is stated when it has passed,
 * since the percentage beside it is the last word of a window that ended.
 */
function headroomRows(entries: Headroom[]): Row[] {
  return entries.map((entry) => {
    const remaining = entry.remainingPercent;
    const value = entry.credits !== undefined && remaining === null
      ? money(entry.credits) + " credit"
      : remaining === null ? "unavailable" : Math.round(remaining) + "%";
    const source = entry.source + (entry.reset ? ", window reset" : "");
    return {
      key: "headroom:" + entry.provider + ":" + entry.window + ":" + entry.source,
      title: shown(entry.provider).text,
      titleWidth: 14,
      lead: [{ text: entry.window, dim: true }],
      meta: [],
      slot: [{ text: value, width: 12, align: "right",
               color: remaining === null ? "subtle" : remaining <= 10 ? "error" : "text" },
             { text: source, dim: true }],
    };
  });
}

export function paneFrom(snapshot: Snapshot, options: PaneOptions): Pane {
  // A one-section view names a section, and it counts only when that section is
  // one the configuration draws: in the order, not hidden, and built. A view on
  // any other is ignored, so the pane is drawn as if nobody asked. While a view
  // stands the filter is not read: the view draws its section whole, and the
  // filter is there again, untouched, on the paint after the view ends.
  const asked = options.viewSection ?? null;
  let view = asked !== null && options.sectionOrder.includes(asked)
    && options.sections[asked]?.visible !== false ? asked : null;
  let built = builtGroups(snapshot, view === null ? options : { ...options, focus: null });
  if (view !== null && !built[view]?.length) {
    view = null;
    built = builtGroups(snapshot, options);
  }
  // The picker lists every section the configuration made visible, in the order
  // it asked for, whether or not it is switched off: a section missing from the
  // picker is one that was hidden with no press left to bring it back. A
  // section the configuration itself hid is not listed, because no press made
  // it go and no press should pretend to return it. A switched-off name is dim
  // even while a view draws its section, because the view moved no switch.
  const picker: PickerItem[] = options.sectionOrder
    .filter((name) => built[name] !== undefined && options.sections[name]?.visible !== false)
    .map((name): PickerItem => {
      const title = titleOf(name, options);
      return { name, title, hidden: switchedOff(name, options),
               press: { key: HIDE_PREFIX + name, label: title,
                        onPress: pressTo(options, HIDE_PREFIX + name) } };
    });
  const groups: Group[] = [];
  for (const name of options.sectionOrder) {
    const choice = options.sections[name];
    if (choice && choice.visible === false) {
      continue;
    }
    // A section switched off draws no card; its name in the picker is what the
    // press acts on. The section a view names is drawn whatever its switch
    // says, and whether or not it has anything to show: the person asked for it.
    if (name !== view && switchedOff(name, options)) {
      continue;
    }
    // A press in the picker that switched the section on in this session is
    // the person asking for it too, so one press on a dim name always draws
    // its card, empty or not. Nobody asked for a section that is merely on.
    const wanted = name === view || options.putAway?.[name] === false;
    const found = built[name];
    if (found) {
      groups.push(...found.filter((group) => group !== undefined
        && (wanted || !(choice?.hideWhenEmpty === true && emptyGroup(group)))));
    }
  }
  // The order is the one the configuration asks for, and nothing moves out of
  // it. A section used to jump above the calm ones while it held something that
  // needs the person, which also moved every digit below it: the hotkey a person
  // learned for a section became another section's on a reading they did not
  // ask for. What needs the person is said where it is instead, by the heading's
  // tone and count and by the band above the prompt, and the order is set once
  // in configuration. A failing reader kept its section aloft even while the
  // section was folded, which moved the digit below it for a reason the person
  // could not see; the heading's tone says the same thing in place. Found by
  // review, 2026-11-23.
  // A press on a figure narrows the pane to the rows that figure counted. A
  // section left with nothing to say leaves the pane rather than drawing an
  // empty card: the filter is a deliberate mode, and a heading over no rows is
  // a place a person presses and finds nothing.
  // The pane opens on what failed when something did and the person has not
  // said otherwise: a pane opened while something is wrong is opened for that.
  // The choice is theirs from then on, and it is what the figures, Show all and
  // the band record, not this.
  const focus = view === null ? options.focus ?? null : null;
  const automatic = view === null && focus === null && options.focusAuto === true
    && failedOutcomes(snapshot) > 0;
  /** The rows a narrowed pane draws, across every section. */
  const focusedRows = (built: Group[]): number =>
    built.reduce((count, group) => count + group.rows.length, 0);
  // A press on a figure is the person asking for one state and nothing else, so
  // a section left with no such row leaves the pane rather than drawing an
  // empty card.
  if (focus !== null) {
    const counted = FOCUS_SECTIONS[focus];
    for (let index = groups.length - 1; index >= 0; index -= 1) {
      const group = groups[index];
      if (group === undefined) {
        continue;
      }
      // A row a section's ceiling held back cannot reach here: a focused pane
      // draws its sections without a ceiling, so every row the figure counted
      // is a row the press can draw.
      const kept = counted.includes(sectionOf(group))
        ? group.rows.filter((row) => focusMatches(row.state, focus))
        : [];
      if (kept.length === 0) {
        groups.splice(index, 1);
        continue;
      }
      group.rows = kept;
    }
  }
  // Every fold is decided here, once, from what stands on this paint, and
  // nothing decided is kept. A section left in a narrowed pane holds the
  // filter's rows, so the filter opens it: folded, it would count its row on
  // the heading and draw none of it. The pane's own open leaves every section
  // where it stands, because the section picker names them all and a heading
  // the pane drops is a place the picker promises and the pane does not draw:
  // a section holding a failure is drawn open on its failed rows, and every
  // other keeps the fold the configuration gives it, because the open only
  // opens. A fold the person pressed outranks both, and its section keeps its
  // rows: the next paint must not undo a press.
  const pressed = options.folded ?? {};
  for (const group of groups) {
    const name = sectionOf(group);
    const press = name === "" ? undefined : pressed[name];
    // Only the sections the failed figure counts hold a failure the open is
    // for. A pacer run with a non-zero exit and a source error row carry the
    // word "failed" too, and neither is what the person opened the pane for:
    // narrowing those to their failed rows would take the live slots, the
    // waiting callers and the press that widens them off the section.
    const failing = automatic && FOCUS_SECTIONS.failed.includes(name)
      ? group.rows.filter((row) => focusMatches(row.state, "failed")) : [];
    group.collapsed = sectionFolded({
      viewed: view === null ? null : name === view,
      pressed: press,
      filtered: focus !== null,
      failed: failing.length > 0,
      configured: group.collapsed === true,
    });
    if (press === undefined && failing.length > 0) {
      group.rows = failing;
    }
  }
  // A row that holds more than its two lines gets the press that opens them,
  // keyed by what names the row across readings, and is drawn open when the
  // person left it open.
  const details = options.details ?? {};
  for (const group of groups) {
    group.rows = group.rows.map((row, index) => {
      if (!row.details?.length) {
        return row;
      }
      const id = row.key ?? (group.toggle?.key ?? group.title) + ":" + index;
      return {
        ...row,
        key: row.key ?? id,
        detailsPress: { key: DETAILS_PREFIX + id, label: "details",
                        onPress: pressTo(options, DETAILS_PREFIX + id) },
        expanded: details[id] === true,
      };
    });
  }
  const jobs = distinctSessions(snapshot.roster.jobs);
  const workingNow = jobs.filter((job) => working(job) || active(job)).length;
  const waitingNow = jobs.filter(waiting).length;
  const failedNow = failedOutcomes(snapshot);
  // The working and waiting figures come from a roster that answered, or from
  // rows a refused read still holds: those are a reading. A failed or
  // unavailable read with no rows leaves the array empty, and counting it drew
  // "0 working" over a question nothing asked. Found by review, 2026-11-23.
  const rosterAnswered = snapshot.roster.state === "ready"
    || snapshot.roster.state === "empty" || jobs.length > 0;
  // The failed figure spans two sources, so each half stands on its own read. A
  // failing check the pull-request reader did report is a failed outcome
  // whatever the roster did, and a failed job stands while the pull requests
  // went unread: dropping either hides the one thing the pane knew. A zero is
  // drawn only when both halves were read, because a nought against an unread
  // half is the figure claiming what nobody asked.
  const pulls = snapshot.prs.prs;
  const pullsAnswered = snapshot.prs.state === "ready" || snapshot.prs.state === "empty"
    || pulls.length > 0;
  const failedAnswered = (rosterAnswered && pullsAnswered) || failedNow > 0;
  const counts = combine([
    rosterAnswered ? primaryCount(workingNow, "working", "text") : [],
    rosterAnswered ? countSlot(waitingNow, "waiting", "warning") : [],
    failedAnswered ? countSlot(failedNow, "failed", "error") : [],
  ]);
  // Each label names what its figure counts, because the three do not count the
  // same thing. Two of them are background sessions and the third is every
  // failed outcome, a job and a pull request alike, and a row of bare "Working / Waiting
  // / Failed" reads as three states of one subject, which is a claim none of
  // them makes. "Outcomes" is the word that holds both, and it is short enough
  // to be drawn whole at the width the three figures share.
  //
  // A reading that failed draws no cards for the figures it could not read: the
  // pane does not have those counts, and a card is the loudest place to be
  // wrong. The failed figure stands on its own, because a failure the other
  // reader reported is a count the pane does have, and its card is the press
  // that reaches the row.
  const readable = snapshot.roster.state === "ready";
  // Each figure is also the way in to what it counted: pressing it narrows the
  // pane to those rows, and the line under the controls says so and offers the
  // press that widens it again.
  const card = (label: string, value: number, tone: "success" | "warning" | "error",
                which: Focus): { label: string; value: string; color: "success" | "warning"
                                 | "error" | "subtle"; press: Control } => ({
    label,
    value: String(value),
    color: value > 0 ? tone : "subtle",
    press: { key: FOCUS_PREFIX + which, label: label,
             onPress: pressTo(options, FOCUS_PREFIX + which) },
  });
  const cards = [
    ...(readable
      ? [card("Working sessions", workingNow, "success", "working"),
         card("Waiting on you", waitingNow, "warning", "waiting")]
      : []),
    ...(failedAnswered
      ? [card("Failed outcomes", failedNow, "error", "failed")]
      : []),
  ];
  const unreadable = unreadableSources(snapshot);
  const shownRows = focus === null ? 0 : focusedRows(groups);
  // The two blocks above the figures. A narrowed pane and a one-section view
  // draw neither: both count the whole machine, and a view asks for one
  // section's rows, so a block stating the fleet over them would be a figure
  // the person did not ask for and cannot act on there.
  const items = attentionItems(snapshot, options.dismissed ?? [], options.sessionId ?? "",
                               options.waitingJobSeconds === undefined
                                 ? { now: options.now }
                                 : { now: options.now,
                                     waitingJobSeconds: options.waitingJobSeconds });
  const inboxReading = attentionState(snapshot, options.now);
  const inboxNote = inboxReading.reason !== undefined
    ? { text: inboxReading.reason, color: "warning" as const }
    : inboxReading.age !== undefined
      ? { text: "as of " + ageText(Math.max(0, inboxReading.age)), dim: true }
      : undefined;
  const inbox = view === null && focus === null
    ? { count: attentionCount(items), state: inboxReading.state,
        rows: inboxRows(items, options.actions?.focus),
        ...(inboxNote === undefined ? {} : { note: inboxNote }) }
    : undefined;
  const headRows = headroomRows(headroom(snapshot.session, options.now));
  /**
   * The headroom table, drawn even when no provider reports a window: four
   * `unavailable` rows are the answer to "how much is left", and a table that
   * vanishes leaves the person to guess whether nothing is left or nothing was
   * read.
   */
  const head = view === null && focus === null && headRows.length
    ? { rows: headRows } : undefined;
  return {
    title: "llm-fleet",
    cards,
    counts,
    updated: { text: "Updated " + ageText(Math.max(0, options.now - snapshot.generated_at)),
               dim: true },
    warning: unreadable.length
      ? { text: unreadable.length + " source" + (unreadable.length === 1 ? "" : "s")
          + " unavailable", color: "warning" }
      : undefined,
    // Every control here carries the key the configuration bound to it, which is
    // what the keys section promises: a binding listed there and not on the
    // control is a shortcut the pane advertises and does not honour. Close is
    // always offered, because it is the one action that does not need a section
    // to act on; the two folds are offered only when there is something to fold.
    controls: [
      { key: CLOSE, label: "Close", hotkey: options.keys.close,
        onPress: pressTo(options, CLOSE), dim: true },
      ...(groups.length
        ? [{ ...ALL_CONTROLS[0], hotkey: options.keys.collapse,
             onPress: pressTo(options, ALL_CONTROLS[0].key) },
           { ...ALL_CONTROLS[1], hotkey: options.keys.expand,
             onPress: pressTo(options, ALL_CONTROLS[1].key) }]
        : []),
    ],
    // Escape closes the pane as well as its key: the engine opens it with
    // `closeOnEscape`, and a key nobody is told about is a key nobody presses.
    hint: "Esc or " + options.keys.close + " closes this pane",
    ...(focus === null ? {} : {
      focus: {
        // The count says how much the pane is hiding, so a narrowed pane is
        // never mistaken for a small fleet.
        text: "Showing " + shownRows + " " + focus + (shownRows === 1 ? " row" : " rows") + ".",
        clear: { key: FOCUS_CLEAR, label: "Show all",
                 onPress: pressTo(options, FOCUS_CLEAR) },
      },
    }),
    footer: { text: FOOTER_TEXT, dim: true },
    ...(picker.length ? { picker } : {}),
    ...(inbox === undefined ? {} : { inbox }),
    ...(head === undefined ? {} : { headroom: head }),
    groups,
    width: options.width,
    narrowAt: options.narrowAt,
  };
}

/** Every error any reader reported, in one list, for the warnings group. */
export function allErrors(snapshot: Snapshot): { source: string; reason: string }[] {
  const errors = [
    ...snapshot.roster.errors,
    ...snapshot.session.errors,
    ...snapshot.prs.errors,
    ...snapshot.context.errors,
    ...snapshot.skills.errors,
    ...snapshot.worktrees.errors,
    ...snapshot.load.errors,
    ...snapshot.custom.errors,
    ...(snapshot.disk?.errors ?? []),
  ];
  const seen = new Set<string>();
  return errors.filter((error) => {
    const key = error.source + "|" + error.reason;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/** The sources a read could not reach, by their own names. */
export function unreadableSources(snapshot: Snapshot): string[] {
  const named: [string, string][] = [
    // The roster answers for both job rows and session counts: one read, one
    // source, so a failure there is one unreadable source and not two.
    ["roster", snapshot.roster.state],
    ["session", snapshot.session.state],
    ["prs", snapshot.prs.state],
    ["context", snapshot.context.state],
    ["skills", snapshot.skills.state],
    ["worktrees", snapshot.worktrees.state],
    ["load", snapshot.load.state],
    ["custom", snapshot.custom.state],
    ...Object.entries(snapshot.custom.sections).map(
      ([key, section]): [string, string] => [CUSTOM_PREFIX + key, section.state]),
  ];
  return named.filter(([, state]) => state === "failed" || state === "unavailable")
    .map(([name]) => name);
}

/**
 * What failed, counted once.
 *
 * A background session that ended in failure and a pull request whose checks
 * fail are the two outcomes a person acts on, and each is counted where it is
 * drawn rather than twice: a session pacer also recorded is one failed session.
 */
export function failedOutcomes(snapshot: Snapshot): number {
  const sessions = distinctSessions(snapshot.roster.jobs).filter(failed).length;
  const pulls = snapshot.prs.prs.filter((pull) => pull.checks === "fail").length;
  return sessions + pulls;
}
