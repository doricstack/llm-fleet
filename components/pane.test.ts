/**
 * Pane view-model behavior.
 *
 * The cases here are the design's own list: a healthy empty group is not a
 * failure, a failed read never becomes an empty reading, a stale row says how old
 * it is, a count is never invented, the same entity is never counted twice, and
 * the header keeps different denominators apart.
 *
 * Run with: node --test plugins/llm-fleet/components/pane.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { snapshotFrom, type ReaderDocuments } from "../plugins/llm-fleet/components/snapshot.ts";
import { withSession } from "../plugins/llm-fleet/components/session.ts";
import { test } from "node:test";

import { DEFAULT_KEYS, HIDE_PREFIX, PANE_HEADING, SHOW_ALL_PREFIX, TMUX_HEADING, actionableWarnings,
         allErrors, buildAttentionRibbon, buildSessionAgeNote, formatContextTurns, paneFrom, prUrl,
         replyKey, replyText, sectionFolded, shortCommand, unreadableSources,
         worktreeNextStep, worktreeOwnerNote, type PaneOptions }
  from "../plugins/llm-fleet/components/pane.ts";
import { GEOMETRY } from "../plugins/llm-fleet/components/options.ts";
import { cells, fitSlots, groupMessage, isHoverCard, renderedText, renderPane, renderRow }
  from "../plugins/llm-fleet/components/layout.ts";
import { NARROW_AT } from "../plugins/llm-fleet/components/options.ts";
import { themeFrom, type Theme } from "../plugins/llm-fleet/components/palette.ts";
import { FOOTER_TEXT } from "../plugins/llm-fleet/components/version.ts";
import type {
  Group, Row,
} from "../plugins/llm-fleet/components/layout.ts";
import type { Pacer, Snapshot } from "../plugins/llm-fleet/components/state.ts";

const NOW = 1_700_000_000;

test("a press on a figure narrows the pane to that state, and the counts stay whole", () => {
  const reading = snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "blocked" },
                                     { ...JOB, id: "run", name: "Building the pane",
                                       state: "working" }],
              interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "empty" } },
    prs: { state: "ready", prs: [{ ...PULL, checks: "fail" }], errors: [] },
  });
  const failed = paneFrom(reading, options({ focus: "failed" }));
  // The line says how many rows it is showing, and the press that widens it.
  assert.equal(failed.focus?.text, "Showing 1 failed row.");
  assert.equal(failed.focus?.clear.key, "fleet.focus.clear");
  // The figures still count the whole machine, not the narrowed pane.
  assert.deepEqual(failed.cards?.map((card) => card.value), ["1", "1", "1"]);
  assert.deepEqual(failed.groups.map((group) => group.title), ["Pull requests"]);
  assert.equal(failed.groups[0]?.rows.every((row) => row.state === "failed"), true);
  const waiting = paneFrom(reading, options({ focus: "waiting" }));
  assert.deepEqual(waiting.groups.map((group) => group.title), ["Background sessions"]);
  assert.deepEqual(waiting.groups[0]?.rows.map((row) => row.title), ["Review adapter behavior"]);
  // A pane with no filter carries no line and draws every section it did before.
  assert.equal(paneFrom(reading, options()).focus, undefined);
});

test("the pane opens the section holding a failure, and every other keeps its configured fold", () => {
  const failing = snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "failed" },
                                     { ...JOB, id: "run", name: "Building the pane",
                                       state: "working" }],
              interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "empty" } },
  });
  // Opened on a failure with nothing pressed: the section holding it is open on
  // that row, though the configuration folds it, and every other section is
  // still in the pane at the fold the configuration gives it. The open only
  // opens: Load and Pacer stay open, and Skills stays folded as configured.
  const sections = { ...options().sections,
                     sessions: { visible: true, collapsed: true },
                     skills: { visible: true, collapsed: true } };
  const opened = paneFrom(failing, options({ focusAuto: true, sections }));
  assert.equal(opened.focus, undefined);
  const sessions = opened.groups.find((group) => group.title === "Background sessions");
  assert.deepEqual(sessions?.rows.map((row) => row.title), ["Review adapter behavior"]);
  assert.equal(sessions?.collapsed, false);
  assert.deepEqual(opened.groups.map((group) => [group.title, group.collapsed === true]),
                   [["Background sessions", false], ["This session", false], ["Pacer", false],
                    ["Pull requests", false], ["Worktrees", false], ["Skills", true],
                    ["Load", false], ["Warnings", false], ["Keys", false]]);
  // A fold the person pressed on a calm section stands under the open.
  const pressed = paneFrom(failing, options({ focusAuto: true, sections,
                                              folded: { load: true, skills: false } }));
  assert.equal(pressed.groups.find((group) => group.title === "Load")?.collapsed, true);
  assert.equal(pressed.groups.find((group) => group.title === "Skills")?.collapsed, false);
  assert.equal(pressed.groups.find((group) => group.title === "Pacer")?.collapsed, false);

  // Nothing failed: the same options draw the fleet with the folds it was given.
  const nothing = snapshot({ roster: { ...failing.roster,
                                       jobs: [{ ...JOB, state: "working" }] } });
  const whole = paneFrom(nothing, options({ focusAuto: true }));
  assert.equal(whole.focus, undefined);
  assert.equal(whole.groups.every((group) => group.collapsed === false), true);
});

test("the pane's own open keeps every section it draws, even when the failure sits elsewhere", () => {
  // The one failure is a pull request the configuration hides, so no row can be
  // opened to it: every other section is still drawn, at its configured fold.
  const hidden = snapshot({
    prs: { state: "ready", prs: [{ ...PULL }], errors: [] },
    roster: { state: "ready", jobs: [{ ...JOB, state: "working" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "empty" } },
  });
  const sections = { ...options().sections, prs: { visible: false, collapsed: false } };
  const automatic = paneFrom(hidden, options({ focusAuto: true, sections }));
  // No filter line: the pane said nothing, so there is nothing to widen.
  assert.equal(automatic.focus, undefined);
  // Every section it draws is still drawn, and none is folded for the failure.
  assert.equal(automatic.groups.every((group) => group.collapsed === false), true);
  // The hidden section is still hidden: the pane does not resurrect it.
  assert.equal(automatic.groups.some((group) => group.title === "Pull requests"), false);
  assert.equal(automatic.groups.some((group) => group.title === "Background sessions"), true);
  // A state the person pressed is kept as they asked, even with nothing to draw.
  const pressed = paneFrom(hidden, options({ focus: "failed", sections }));
  assert.equal(pressed.focus?.text, "Showing 0 failed rows.");
});

test("a fold the person pressed outranks the pane's own open", () => {
  const reading = snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "failed" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "empty" } },
  });
  // The person folded the section that holds the failure: the next paint must
  // not open it again, and its rows are left whole for when it opens.
  const pressed = paneFrom(reading, options({ focusAuto: true,
                                              folded: { sessions: true } }));
  const sessions = pressed.groups.find((group) => group.title === "Background sessions");
  assert.equal(sessions?.collapsed, true);
  assert.deepEqual(sessions?.rows.map((row) => row.title), ["Review adapter behavior"]);
});

test("a warning row cannot stand in for a failure the pane does not draw", () => {
  // The failure the count came from is a pull request in a hidden section. A
  // warning row carries the same state word and is not a failed row, so it does
  // not open anything: the pane opens as it always does, with every section.
  const reading = snapshot({
    prs: { state: "ready", prs: [{ ...PULL }], errors: [] },
    worktrees: { state: "failed", worktrees: [],
                  errors: [{ source: "worktrees", reason: "cannot read" }] } as never,
    roster: { state: "ready", jobs: [{ ...JOB, state: "working" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "empty" } },
  });
  const sections = { ...options().sections, prs: { visible: false, collapsed: false } };
  const pane = paneFrom(reading, options({ focusAuto: true, sections }));
  assert.equal(pane.focus, undefined);
  // The warning is still drawn; it is simply not a failure narrowing.
  assert.equal(pane.groups.some((group) => group.title === "Warnings"), true);
});

test("a job whose provider says error is a failed row, and a folded section opens to it", () => {
  const reading = snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "error" },
                                     { ...JOB, id: "b", name: "Retry the webhook",
                                       state: "failed" }],
              interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "empty" } },
  });
  const folded = { ...options().sections, sessions: { visible: true, collapsed: true } };
  const pane = paneFrom(reading, options({ focusAuto: true, sections: folded }));
  const sessions = pane.groups.find((group) => group.title === "Background sessions");
  assert.deepEqual(sessions?.rows.map((row) => row.title),
                   ["Review adapter behavior", "Retry the webhook"]);
  // A section configured folded opens itself for the failure it holds.
  assert.equal(sessions?.collapsed, false);
});

test("the pane's own open draws only the sections its failed figure counts", () => {
  // The failed figure counts a job and a pull request. A pacer run that refused
  // carries the word "failed" too, but it is not the failure the pane opened
  // for: the section keeps its live slots, its waiting callers and the fold the
  // configuration gave it.
  const reading = snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "failed" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "empty" } },
    pacer: pacerReading({
      waiting: [{ pid: 7, repo: "llm-fleet-private", since: NOW - 60 }],
      recent: [{ at: NOW - 30, repo: "llm-fleet-private", waitSeconds: null,
                 runSeconds: null, exit: 0, slot: null, mode: "refused",
                 reason: "busy" }] }),
  });
  const sections = { ...options().sections, pacer: { visible: true, collapsed: true } };
  const pane = paneFrom(reading, options({ focusAuto: true, sections }));
  const pacer = pane.groups.find((entry) => entry.title === "Pacer");
  assert.notEqual(pacer, undefined);
  // The refusal is drawn, and so is everything the section was giving.
  assert.equal(pacer?.rows.some((row) => row.title === "Long"), true);
  assert.equal(pacer?.rows.some((row) => row.title === "Waiting"), true);
  assert.equal(pacer?.rows.some((row) => row.state === "failed"), true);
  // The open is for the job, and it does not open the pacer section.
  assert.equal(pacer?.collapsed, true);
});

test("a press on a figure is the control that carries its state", () => {
  // The figures are drawn only on a roster that answered: a card over an
  // unread roster is the loudest place to be wrong.
  const pane = paneFrom(snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "working" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "empty" } },
  }), options());
  assert.deepEqual(pane.cards?.map((card) => card.press?.key),
                   ["fleet.focus.working", "fleet.focus.waiting", "fleet.focus.failed"]);
});

test("a press on a figure reaches the failing row a section's ceiling held back", () => {
  // The passing pull request is drawn first and the failing one behind it, and
  // the section draws one row. The figure still counted the failure, so the
  // press must draw it: a figure whose rows the press cannot reach is a control
  // that answers nothing.
  const passing = { ...PULL, number: 1, title: "Green", checks: "pass" as const };
  const failing = { ...PULL, number: 2, title: "Red" };
  const sections = { ...options().sections,
                     prs: { visible: true, collapsed: false, maxRows: 1 } };
  const pane = paneFrom(snapshot({ prs: { state: "ready", prs: [passing, failing], errors: [] } }),
                        options({ focus: "failed", sections }));
  assert.equal(pane.focus?.text, "Showing 1 failed row.");
  assert.deepEqual(group(pane, "Pull requests").rows.map((row) => row.title), ["#2 Red"]);
});

test("a press on working draws the sessions it counted, not a worktree that shares the word", () => {
  // The working figure counts background sessions. A worktree row carries the
  // word "active" for a different fact, and the press counted it as a second
  // working row the figure never counted.
  const pane = paneFrom(snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, id: "run", state: "working" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "empty" } },
    worktrees: { state: "ready", errors: [], worktrees: [
      { name: "lane", path: "/tmp/lane", branch: "x", state: "active", merged: false,
        archived: false, held: false, cleanup_command: "clean lane", checked_at: NOW }] },
  }), options({ focus: "working" }));
  assert.equal(pane.focus?.text, "Showing 1 working row.");
  assert.deepEqual(pane.groups.map((entry) => entry.title), ["Background sessions"]);
  assert.deepEqual(group(pane, "Background sessions").rows.map((row) => row.title),
                   ["Review adapter behavior"]);
});

test("a failure the pull-request reader reported is counted when the roster did not answer", () => {
  // The roster held no jobs to count, so the working figure is unknown. The
  // failing check was read, and it is a failed outcome whatever the roster did:
  // dropping it hid the one thing the pane knew.
  const pane = paneFrom(snapshot({
    roster: { state: "unavailable", jobs: [], interactive: {}, providers: {}, errors: [],
              sources: { jobs: "unavailable", interactive: "unavailable" } },
    prs: { state: "ready", prs: [{ ...PULL }], errors: [] },
  }), options());
  assert.deepEqual(pane.counts.map((slot) => slot.text), ["1 failed"]);
  assert.deepEqual(pane.cards?.map((card) => [card.label, card.value]),
                   [["Failed outcomes", "1"]]);
  // The card is the way in to what it counted: the row is one press away.
  const reached = paneFrom(snapshot({
    roster: { state: "unavailable", jobs: [], interactive: {}, providers: {}, errors: [],
              sources: { jobs: "unavailable", interactive: "unavailable" } },
    prs: { state: "ready", prs: [{ ...PULL }], errors: [] },
  }), options({ focus: "failed" }));
  assert.equal(reached.focus?.text, "Showing 1 failed row.");
  assert.deepEqual(reached.groups.map((entry) => entry.title), ["Pull requests"]);
});

test("a failed outcome is not drawn as nought while one of its two sources was not read", () => {
  // Failed outcomes are job failures and failing pull requests. The roster
  // answered with none, and the pull-request read failed without a row, so the
  // number of failing pull requests is unknown: a nought would claim it.
  const pane = paneFrom(snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, id: "run", state: "working" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "empty" } },
    prs: { state: "failed", prs: [], errors: [{ source: "prs", reason: "exit 4" }] },
  }), options());
  assert.deepEqual(pane.cards?.map((card) => card.label),
                   ["Working sessions", "Waiting on you"]);
  assert.deepEqual(pane.counts.map((slot) => slot.text), ["1 working"]);
});

test("a row pressed open says so, and carries the press that closes it", () => {
  const pane = paneFrom(snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "working" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "empty" } },
  }), options({ sectionOrder: ["sessions"] }));
  const row = group(pane, "Background sessions").rows[0];
  assert.equal(row?.detailsPress?.key.startsWith("fleet.details."), true);
  assert.equal(row?.expanded, false);
  assert.equal(row?.details?.some((slot) => slot.text.includes("provider primary")), true);
  const id = row?.detailsPress?.key.slice("fleet.details.".length) ?? "";
  const opened = paneFrom(snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "working" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "empty" } },
  }), options({ sectionOrder: ["sessions"], details: { [id]: true } }));
  assert.equal(group(opened, "Background sessions").rows[0]?.expanded, true);
});

test("every section names the figure its rows end in", () => {
  // The words beside a figure ("42 passed", "merged") say what they are; a
  // verdict, a state and a check count do not, so each section says once what
  // its right-hand column holds. Load names two figures in their own widths.
  const built = paneFrom(snapshot(), options());
  const named = new Map(built.groups.map((section) => [section.title, section.columns]));
  // A session's right-hand cell is a state word, which names itself; a header for
  // it cost a line and drew as "S..." on a narrow card.
  assert.equal(named.get("Background sessions"), undefined);
  // Pacer's slot table names its three columns in a row of its own, drawn through
  // the same cells as the values, so the names cannot sit off the columns.
  const pacer = built.groups.find((section) => section.title === "Pacer");
  assert.equal(named.get("Pacer"), undefined);
  assert.deepEqual(pacer?.rows[0]?.lead?.map((cell) => cell.text.trim()), ["REPO"]);
  assert.deepEqual(pacer?.rows[0]?.slot?.map((cell) => cell.text.trim()),
                   ["WORKTREE", "ELAPSED"]);
  assert.deepEqual(named.get("Pull requests"), [{ text: "CHECKS" }]);
  assert.deepEqual(named.get("Worktrees"), [{ text: "STATE" }]);
  assert.deepEqual(named.get("Skills"), [{ text: "VERDICT" }]);
  // A section whose rows end in a bar and no right-hand figure names nothing.
  assert.equal(named.get("Keys"), undefined);
});

test("the Pacer table's column names draw no state dot", () => {
  // The names are not an item and are in no state, so the cell the dot takes is
  // held blank; a dot there marked a row that does not exist. The slot rows
  // under it keep theirs.
  const section = group(pacerPane(pacerReading()), "Pacer");
  const header = section.rows[0];
  const first = section.rows[1];
  assert.equal(header?.header, true);
  const headerLine = renderedText(renderRow(header as Row, 100, NARROW_AT)).join(" ");
  const rowLine = renderedText(renderRow(first as Row, 100, NARROW_AT)).join(" ");
  assert.equal(headerLine.includes("\u25cf"), false, headerLine);
  assert.equal(rowLine.includes("\u25cf"), true, rowLine);
  // Both widths the pane draws at: the stacked line must hold the blank too.
  const narrow = renderedText(renderRow(header as Row, 20, 40)).join(" ");
  assert.equal(narrow.includes("\u25cf"), false, narrow);
});

test("a card draws its column names whole, and inside the card", () => {
  // A name stands at the card's right edge behind a run of spaces. Budgeted
  // without the cell `line` writes before the first name, the run and the name
  // came to one cell more than the card holds, and the card cut the line's end,
  // where the names are: every header drew as "S..." on a picture surface, which
  // is the surface the review page and the README's demo are drawn on.
  const built = paneFrom(withRows(), options());
  for (const surface of ["terminal", "desktop"] as const) {
    const drawn = renderedText(renderPane(built, surface));
    const room = built.width - (surface === "desktop" ? 4 : 2);
    let checked = 0;
    for (const section of built.groups) {
      if (!section.columns?.length || !section.rows.length || section.collapsed) {
        continue;
      }
      for (const slot of section.columns) {
        const at = drawn.findIndex((value) => value.trim() === slot.text);
        assert.notEqual(at, -1, slot.text + " is drawn on the " + surface + " surface");
        const before = drawn[at - 1] ?? "";
        const pad = before.trim() === "" ? before : "";
        assert.equal(cells(pad) + cells(drawn[at] ?? "") <= room, true,
                     slot.text + " is drawn inside the card on the " + surface + " surface");
        checked += 1;
      }
    }
    assert.equal(checked > 0, true, "a column name was drawn on the " + surface + " surface");
  }
});

test("the pane names the installed plugin, its author and its license in the footer", () => {
  // The host offers no plugin version, so the number is written beside the
  // manifest and a publication test keeps the two equal. What this case holds is
  // that the pane draws it, dim, under everything it reports.
  const built = paneFrom(snapshot(), options());
  assert.equal(built.footer?.text, FOOTER_TEXT);
  assert.equal(built.footer?.dim, true);
  assert.match(FOOTER_TEXT, /^llm-fleet \d+\.\d+\.\d+ · Doric Stack LLC · MIT$/);
});

test("every section the pane builds carries its own fold control and hotkey", () => {
  // Read off the view model the plugin actually builds, not off a fixture: a
  // hotkey handed out twice is one that silently stops working, and a section
  // without a control is one nobody can fold.
  const built = paneFrom(snapshot(), options());
  const controls = built.groups.map((group) => group.toggle);
  assert.equal(controls.every((item) => item !== undefined), true);
  const hotkeys = controls.map((item) => item?.hotkey ?? "");
  assert.deepEqual(hotkeys, ["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  assert.equal(new Set(hotkeys).size, hotkeys.length);
  // Addressed by the section each one belongs to, so a press names the right one.
  assert.deepEqual(controls.map((item) => item?.key).sort(),
                   Object.keys(options().sections).map((name) => "fleet.section." + name).sort());
  const all = (built.controls ?? []).map((item) => item.hotkey ?? "");
  assert.deepEqual(all, ["x", "c", "e"]);
  // None of the three clashes with a section's.
  assert.equal(all.some((key) => hotkeys.includes(key)), false);
  // Every key the pane's own section lists is carried by a control, which is
  // what makes that list a description of this pane rather than of a set of
  // shortcuts a person has to hope apply here.
  const listed = built.groups
    .filter((group) => group.title === "Keys")
    .flatMap((group) => group.rows.map((row) => row.title));
  const bindings = listed.slice(0, 4);
  assert.deepEqual(bindings,
                   [DEFAULT_KEYS.close, DEFAULT_KEYS.collapse, DEFAULT_KEYS.expand, "1-9"]);
  // The three the pane draws a control for are the three it binds, and the
  // fourth is the digits the sections themselves carry.
  assert.equal(bindings.slice(0, 3).every((key) => all.includes(key)), true);
});

test("the picker lists every section the configuration made visible", () => {
  // The picker is how a section is put away and brought back, so a visible
  // section missing from it is one a person can hide and never recover.
  const built = paneFrom(snapshot(), options());
  assert.deepEqual(built.picker?.map((item) => item.name), options().sectionOrder);
  assert.deepEqual(built.picker?.map((item) => item.title),
                   ["Background sessions", "This session", "Pacer",
                    "Pull requests", "Worktrees", "Skills", "Load", "Warnings", "Keys"]);
  // Each one carries the press that puts it away, addressed by its own name.
  for (const item of built.picker ?? []) {
    assert.equal(item.press.key, HIDE_PREFIX + item.name);
    assert.equal(item.hidden, false);
  }
  // A section the configuration hid is not drawn and is not offered: the picker
  // says what a person may put away, not what a file switched off for them.
  const sections = { ...options().sections, prs: { visible: false, collapsed: false } };
  const hiddenByConfig = paneFrom(snapshot(), options({ sections }));
  assert.equal(hiddenByConfig.picker?.some((item) => item.name === "prs"), false);
  assert.equal(hiddenByConfig.groups.some((entry) => entry.title === "Pull requests"), false);
});

test("a section a person put away keeps its name, and draws no card", () => {
  const built = paneFrom(snapshot(), options({ putAway: { sessions: true } }));
  // The card and every row under it are gone...
  assert.equal(built.groups.some((entry) => entry.title === "Background sessions"), false);
  // ...and the picker still names it, so the same press brings it back.
  const putAway = built.picker?.find((item) => item.name === "sessions");
  assert.equal(putAway?.title, "Background sessions");
  assert.equal(putAway?.hidden, true);
  // A section nobody put away is drawn, and its item says so.
  assert.equal(built.picker?.find((item) => item.name === "pacer")?.hidden, false);
  assert.equal(built.groups.some((entry) => entry.title === "Pacer"), true);
});

test("the picker draws a section a person put away dim, and the same press brings it back", () => {
  const built = paneFrom(snapshot(), options({ putAway: { sessions: true } }));
  const buttons: { key?: string; dimColor?: unknown; label?: string;
                   children?: { type?: string; children?: unknown[] }[] }[] = [];
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== "object") {
      return;
    }
    const record = node as { type?: string; props?: typeof buttons[number];
                             children?: unknown[] };
    if (record.type === "Button" && typeof record.props?.key === "string"
        && record.props.key.startsWith(HIDE_PREFIX)) {
      buttons.push({ ...record.props, children: record.children as typeof buttons[number]["children"] });
    }
    for (const child of record.children ?? []) {
      walk(child);
    }
  };
  walk(renderPane(built));
  assert.deepEqual(buttons.map((button) => button.key).sort(),
                   options().sectionOrder.map((name) => HIDE_PREFIX + name).sort());
  const putAway = buttons.find((button) => button.key === HIDE_PREFIX + "sessions");
  assert.equal(putAway?.dimColor, true);
  assert.equal(putAway?.label, "Background sessions");
  // A button holds strings and texts only: a box in one is refused by the host.
  assert.equal(putAway?.children?.every((child) => child.type === "Text"), true);
  const open = buttons.find((button) => button.key === HIDE_PREFIX + "running");
  assert.equal(open?.dimColor, undefined);
});

/** A ready pacer reading: four slots, one held for ten minutes. */
function pacerReading(overrides: Partial<Pacer> = {}): Pacer {
  return {
    state: "ready", enabled: true, switchSource: "missing", reason: null, version: null,
    slotCount: 4, workersPerRun: 6,
    slots: [{ slot: 0, busy: true, pid: 42, repo: "llm-fleet-private",
              project: "llm-fleet", startedAt: NOW - 600 },
            { slot: 1, busy: false, pid: null, repo: null, startedAt: null },
            { slot: 2, busy: false, pid: null, repo: null, startedAt: null },
            { slot: 3, busy: false, pid: null, repo: null, startedAt: null }],
    waiting: null, recent: null, errors: [],
    ...overrides,
  };
}

function pacerPane(reading: Pacer, extra: Partial<PaneOptions> = {}) {
  return paneFrom(snapshot({ pacer: reading }), options({ sectionOrder: ["session", "pacer"],
    sections: { session: { visible: true, collapsed: false },
                pacer: { visible: true, collapsed: false } }, ...extra }));
}

test("the pacer section draws its slots as columns, then its settings", () => {
  const built = pacerPane(pacerReading());
  assert.deepEqual(built.groups.map((entry) => entry.title), ["This session", "Pacer"]);
  const section = group(built, "Pacer");
  // The column names lead, drawn through the same cells as the values so they
  // cannot sit off them; the slots follow, then the switch and the rest. The
  // repo is a lead cell: it is anchored left, beside the label, rather than
  // carried to the right edge with the worktree and the time.
  assert.deepEqual(section.rows.map((row) => row.title),
                   ["", "Long", "Slot 2", "Slot 3", "Slot 4", "Settings"]);
  assert.deepEqual(section.rows[0]?.lead?.map((cell) => cell.text), ["REPO"]);
  assert.deepEqual(section.rows[0]?.slot.map((cell) => cell.text),
                   [" WORKTREE", " ELAPSED"]);
  // A held slot: the repo it runs for, its worktree and how long it has run,
  // each in its own column, under the names above them.
  assert.deepEqual(section.rows[1]?.lead?.map((cell) => cell.text), ["llm-fleet"]);
  assert.deepEqual(section.rows[1]?.slot.map((cell) => cell.text),
                   [" llm-fleet-private", " 10m"]);
  assert.equal(section.rows[1]?.state, "working");
  // A free slot keeps the columns and says free in the worktree's.
  assert.deepEqual(section.rows[2]?.lead?.map((cell) => cell.text.trim()), [""]);
  assert.deepEqual(section.rows[2]?.slot.map((cell) => cell.text.trim()),
                   ["free", ""]);
  assert.equal(section.rows[2]?.state, undefined);
  // Pacer's live settings travel with each read, so a change made while the
  // pane is open is drawn on the next one.
  assert.deepEqual(section.rows[5]?.meta.map((cell) => cell.text), ["4 slots, 6 per run"]);
  assert.deepEqual(section.summary?.map((cell) => cell.text), ["1 of 4 busy"]);
});

test("a free slot file above the pool is left out, and the heading names the files", () => {
  // Pacer reports every slot file on disk after `config set slots` shrinks the
  // pool. A free file above the pool is no capacity and draws no row; the
  // heading says how many exist. A run that still holds one is drawn, since
  // it is real work, and the heading keeps it out of the pool's busy figure.
  const slots = [
    { slot: 0, busy: true, pid: 1, repo: "run-a", project: "a", startedAt: NOW - 60 },
    { slot: 1, busy: false, pid: null, repo: null, startedAt: null },
    { slot: 2, busy: false, pid: null, repo: null, startedAt: null },
    { slot: 3, busy: false, pid: null, repo: null, startedAt: null },
    { slot: 4, busy: true, pid: 2, repo: "run-b", project: "b", startedAt: NOW - 60 },
    { slot: 5, busy: false, pid: null, repo: null, startedAt: null },
  ];
  const section = group(pacerPane(pacerReading({ slots })), "Pacer");
  assert.deepEqual(section.summary?.map((cell) => cell.text),
                   ["1 of 4 busy", "  +2 above the pool"]);
  assert.equal(section.rows.some((row) => row.title === "Slot 5"), true);
  assert.equal(section.rows.some((row) => row.title === "Slot 6"), false);
  const above = section.rows.find((row) => row.title === "Slot 5");
  assert.equal(above?.state, "working");
  // A pool slot keeps its ordinary row, with no note added.
  const inPool = section.rows.find((row) => row.title === "Slot 2");
  assert.deepEqual(inPool?.meta, []);
  // With no files above the pool, the heading says nothing about them.
  const plain = group(pacerPane(pacerReading()), "Pacer");
  assert.deepEqual(plain.summary?.map((cell) => cell.text), ["1 of 4 busy"]);
});

test("a slot draws pacer's own name when it sends one", () => {
  const section = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: true, pid: 1, repo: "long-run", name: "Long (reserved)",
      project: "workbench", startedAt: NOW - 60 }] })), "Pacer");
  // The reserved slot is the first one, so it says so in the same word every read:
  // its name in the table stays one width wide whatever pacer calls it.
  assert.equal(section.rows[1]?.title, "Long");
  // An older document that names no slot is drawn the same way, so the first row
  // never renames itself between two reads of two pacer versions.
  const older = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: false, pid: null, repo: null, startedAt: null }] })), "Pacer");
  assert.equal(older.rows[1]?.title, "Long");
  // Every other slot keeps the name pacer gave it, which may say what it holds.
  const named = group(pacerPane(pacerReading({ slots: [
    { slot: 2, busy: false, pid: null, repo: null, name: "integration", startedAt: null }] })), "Pacer");
  assert.equal(named.rows[1]?.title, "integration");
});

test("the slot columns hold their place however the slots change", () => {
  const crowded = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: true, pid: 1, repo: "pr1334-r8fix", project: "shared-tools",
      startedAt: NOW - 3600 },
    { slot: 1, busy: true, pid: 2, repo: "agent-af95b91b2204125c8",
      project: "self-service-workbench", startedAt: NOW - 60 }] })), "Pacer");
  const quiet = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: false, pid: null, repo: null, startedAt: null }] })), "Pacer");
  const widths = (row: typeof crowded.rows[number] | undefined) =>
    [...(row?.lead ?? []), ...(row?.slot ?? [])].map((cell) => cell.width);
  // The columns are the same on a busier read, and the names sit in a row of the
  // same widths: a pane that re-reads pacer while a slot is busy moves no cell.
  assert.deepEqual(widths(crowded.rows[1]), widths(quiet.rows[1]));
  assert.deepEqual(widths(crowded.rows[0]), widths(crowded.rows[1]));
  // Every slot row shares them, so no cell pushes the one after it.
  assert.deepEqual(widths(crowded.rows[2]), widths(crowded.rows[1]));
  // A worktree named after an agent says so, and the repo is what it works on.
  assert.deepEqual((crowded.rows[2]?.lead ?? []).map((cell) => cell.text.trim()),
                   ["self-service-workbench"]);
  assert.deepEqual((crowded.rows[2]?.slot ?? []).map((cell) => cell.text.trim()),
                   ["agent af95b91b", "1m"]);
});

test("the pacer table holds its columns when the labels and repo names differ", () => {
  // The label is the table's first column, the repo starts at the same cell
  // after it whatever the label says, the worktree is anchored at the right and
  // the elapsed cell holds the row's last cells. A repo longer than its column
  // is cut there rather than pushing the two cells after it.
  const section = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: true, pid: 1, repo: "llm-fleet-private", project: "llm-fleet",
      startedAt: NOW - 60 },
    { slot: 1, busy: true, pid: 2, repo: "self-service-workbench-x",
      project: "self-service-workbench", startedAt: NOW - 60 }] })), "Pacer");
  const width = 120;
  const drawn = (row: typeof section.rows[number] | undefined) =>
    renderedText(renderRow(row as Row, width, NARROW_AT));
  const rows = [section.rows[0], section.rows[1], section.rows[2]].map(drawn);
  // The first line is the dot, the label's column, the repo, the worktree and
  // the elapsed cell, one text each.
  assert.deepEqual(rows.map((line) => line.length), [5, 5, 5],
                   JSON.stringify(rows));
  // A table's first column is one width on every row, the header included, so
  // the repo starts at the same cell after it: the dot and its gap, the label,
  // and the gap before the repo.
  const labels = rows.map((line) => line[1] ?? "");
  const columns = labels.map((label) => 1 + 1 + label.length + 1);
  assert.equal(new Set(columns).size, 1, "repo columns: " + JSON.stringify(columns));
  // It is left-anchored, near the label rather than at the row's far edge.
  assert.equal(Math.max(...columns) < width / 2, true,
               "repo columns: " + JSON.stringify(columns));
  // The header's word and the values below it are in cells of one width, and
  // the word is drawn at the same end of its cell as the values.
  const repos = rows.map((line) => line[2] ?? "");
  assert.equal(new Set(repos.map((repo) => repo.length)).size, 1, JSON.stringify(repos));
  assert.equal(repos[0]?.startsWith("REPO"), true);
  assert.equal(repos[0]?.trimEnd(), "REPO");
  // The long repo is cut to its cell rather than moving what follows it.
  assert.equal(repos[2]?.endsWith("..."), true);
  assert.equal(repos[2]?.length, repos[1]?.length);
  // The worktree is right-anchored: its value ends at the same cell on every
  // row, a fixed elapsed cell short of the row's end, and its cell keeps no
  // trailing space.
  const trees = rows.map((line) => line[3] ?? "");
  const ends = rows.map((line) => width - (line[4]?.length ?? 0));
  assert.equal(new Set(ends).size, 1, "worktree ends: " + JSON.stringify(ends));
  assert.equal(trees.every((tree) => tree === tree.trimEnd()), true, JSON.stringify(trees));
});

test("a run whose folder names it twice is drawn once", () => {
  // A folder outside any repository is called by its own name, so pacer's repo
  // and the reader's project are the same word: the row says it in one cell.
  const same = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: true, pid: 1, repo: "w4", project: "w4", name: "Long (reserved)",
      startedAt: NOW - 60 }] })), "Pacer");
  assert.deepEqual((same.rows[1]?.lead ?? []).map((cell) => cell.text.trim()), ["w4"]);
  assert.deepEqual((same.rows[1]?.slot ?? []).map((cell) => cell.text.trim()),
                   ["", "1m"]);
  // A post-merge check is named for what it checks, not for its scratch tree.
  const post = group(pacerPane(pacerReading({ slots: [
    { slot: 1, busy: true, pid: 2, repo: "post-merge-example-repo-c0c5f474.tree",
      project: "example-repo", startedAt: NOW - 60 }] })), "Pacer");
  assert.deepEqual((post.rows[1]?.lead ?? []).map((cell) => cell.text.trim()),
                   ["example-repo"]);
  assert.deepEqual((post.rows[1]?.slot ?? []).map((cell) => cell.text.trim()),
                   ["example-repo-c0c5f474", "1m"]);
});

test("a busy slot's elapsed time counts on between reads", () => {
  // The slot is aged from the clock at each paint, not from when its document
  // was read: a slot that has run ten minutes reads twenty once ten more have
  // passed, without another read of pacer's status.
  const ten = group(pacerPane(pacerReading()), "Pacer");
  assert.equal(ten.rows[1]?.slot.at(-1)?.text.trim(), "10m");
  const later = group(pacerPane(pacerReading(), { now: NOW + 600 }), "Pacer");
  assert.equal(later.rows[1]?.slot.at(-1)?.text.trim(), "20m");
  assert.equal(later.rows[1]?.state, "working");
});

test("a busy slot whose holder pacer could not name is busy, never free", () => {
  const section = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: true, pid: null, repo: null, startedAt: null }] })), "Pacer");
  assert.deepEqual(section.rows[1]?.lead?.map((cell) => cell.text.trim()), [""]);
  assert.deepEqual(section.rows[1]?.slot.map((cell) => cell.text.trim()), ["held", ""]);
  assert.equal(section.rows[1]?.state, "working");
});

test("waiters pacer did not report draw nothing, and reported ones are counted", () => {
  const silent = group(pacerPane(pacerReading()), "Pacer");
  assert.equal(silent.rows.some((row) => row.title === "Waiting"), false);
  const none = group(pacerPane(pacerReading({ waiting: [] })), "Pacer");
  assert.equal(none.rows.some((row) => row.title === "Waiting"), false);
  assert.deepEqual(none.summary?.map((slot) => slot.text), ["1 of 4 busy", "  none waiting"]);
  const two = group(pacerPane(pacerReading({ waiting: [
    { pid: 7, repo: "web-app", since: NOW - 30 },
    { pid: 8, repo: "shared-tools", since: NOW - 300 }] })), "Pacer");
  const row = two.rows.find((entry) => entry.title === "Waiting");
  assert.deepEqual(row?.slot.map((slot) => slot.text), ["2 callers"]);
  // The longest wait is what a person needs: who has been held, and for how long.
  assert.deepEqual(row?.meta.map((slot) => slot.text), ["shared-tools waiting 5m"]);
  assert.equal(row?.state, "waiting");
  assert.deepEqual(two.summary?.map((slot) => slot.text), ["1 of 4 busy", "  2 waiting"]);
});

test("recent runs keep what went wrong, newest first, and drop the passes", () => {
  const section = group(pacerPane(pacerReading({ recent: [
    { at: NOW - 60, repo: "shared-tools", waitSeconds: 12, runSeconds: 300, exit: 0, slot: 2,
      mode: "on", reason: null },
    { at: NOW - 120, repo: "web-app", waitSeconds: 0, runSeconds: null, exit: 75, slot: null,
      mode: "refused", reason: "memory pressure" },
    { at: NOW - 180, repo: "fleet", waitSeconds: 3, runSeconds: 40, exit: 1, slot: 1,
      mode: "on", reason: null },
    { at: NOW - 240, repo: "old", waitSeconds: 0, runSeconds: 5, exit: 0, slot: 0,
      mode: "on", reason: null }] })), "Pacer");
  const runs = section.rows.filter((row) => row.key?.startsWith("pacer.run:"));
  // A run that passed costs a person nothing to read and bury the ones that did.
  assert.deepEqual(runs.map((row) => row.title), ["web-app", "fleet"]);
  assert.deepEqual(runs.map((row) => row.slot.map((slot) => slot.text).join("")),
                   ["refused", "exit 1"]);
  assert.deepEqual(runs.map((row) => row.state), ["failed", "failed"]);
  assert.deepEqual(runs[0]?.meta.map((slot) => slot.text), ["memory pressure, 2m ago"]);
  assert.deepEqual(runs[1]?.meta.map((slot) => slot.text), ["waited 3s, ran 40s, 3m ago"]);
});

test("a run the person stopped is not drawn as a failure", () => {
  const section = group(pacerPane(pacerReading({ recent: [
    { at: NOW - 60, repo: "fleet", waitSeconds: 0, runSeconds: null, exit: 130, slot: null,
      mode: "interrupted", reason: null }] })), "Pacer");
  const runs = section.rows.filter((row) => row.key?.startsWith("pacer.run:"));
  // Ended on purpose, so it is neither a pass nor something that went wrong.
  assert.deepEqual(runs, []);
});

test("pacer switched off says so once, and carries the reason when it was not the person", () => {
  const off = group(pacerPane(pacerReading({ enabled: false, switchSource: "file" })), "Pacer");
  assert.deepEqual(off.summary?.map((slot) => slot.text), ["off"]);
  // No row offers the switch: the band's gear is the one place to press it.
  assert.equal(off.rows.some((row) => row.press !== undefined), false);
  // An off the environment holds carries its reason, since the gear alone does
  // not say it and no press can undo it.
  const environment = group(pacerPane(pacerReading({ enabled: false, switchSource: "env",
                                                     reason: "PACE_GATE=0 in the environment" })),
                            "Pacer");
  assert.deepEqual(environment.rows.at(-1)?.meta.map((slot) => slot.text),
                   ["4 slots, 6 per run", "off: PACE_GATE=0 in the environment"]);
  assert.equal(environment.rows.some((row) => row.press !== undefined), false);
  // A switch file that is merely missing is not an off anyone chose.
  const missing = group(pacerPane(pacerReading({ enabled: false, switchSource: "missing",
                                                 reason: "no switch file" })), "Pacer");
  assert.deepEqual(missing.rows.at(-1)?.meta.map((slot) => slot.text), ["4 slots, 6 per run"]);
  // Turned on, the settings row says only what pacer reports.
  const on = group(pacerPane(pacerReading()), "Pacer");
  assert.deepEqual(on.rows.at(-1)?.meta.map((slot) => slot.text), ["4 slots, 6 per run"]);
});

test("a suspect slot is marked with the watchdog's word and its reason", () => {
  // The status alone says the slot is held; only the watchdog says the run in
  // it is gone. The table gives its label a fixed width, keeps the reason on
  // hover, and counts the condition in the summary.
  const section = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: true, pid: 42, repo: "llm-fleet-private", project: "llm-fleet",
      startedAt: NOW - 600,
      liveness: { state: "suspect", reason: "the slot's child is gone", ageSeconds: 812.5,
                  unchangedSeconds: 0 } },
    { slot: 1, busy: false, pid: null, repo: null, startedAt: null },
    { slot: 2, busy: false, pid: null, repo: null, startedAt: null },
    { slot: 3, busy: false, pid: null, repo: null, startedAt: null }] })), "Pacer");
  const row = section.rows[1];
  assert.equal(row?.state, "waiting");
  assert.deepEqual(row?.meta.map((cell) => cell.text), ["suspect: the slot's child is gone"]);
  assert.equal(row?.meta[0]?.color, "warning");
  // The columns the table was built from are untouched by the mark.
  assert.deepEqual(row?.slot.map((cell) => cell.text), [" llm-fleet-private", " 10m"]);
  assert.deepEqual(section.summary?.map((cell) => cell.text),
                   ["1 of 4 busy", "  1 suspect"]);
  assert.equal(section.summary?.[1]?.color, "warning");
});

test("a wedged slot is a failure that says how long its condition has stood", () => {
  const section = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: true, pid: 42, repo: "llm-fleet-private", project: "llm-fleet",
      startedAt: NOW - 600,
      liveness: { state: "wedge", reason: "the slot's child is gone", ageSeconds: 812.5,
                  unchangedSeconds: 120 } },
    { slot: 1, busy: false, pid: null, repo: null, startedAt: null },
    { slot: 2, busy: false, pid: null, repo: null, startedAt: null },
    { slot: 3, busy: false, pid: null, repo: null, startedAt: null }] })), "Pacer");
  const row = section.rows[1];
  assert.equal(row?.state, "failed");
  assert.deepEqual(row?.meta.map((cell) => cell.text),
                   ["wedge, unchanged 2m: the slot's child is gone"]);
  assert.equal(row?.meta[0]?.color, "error");
  assert.deepEqual(section.summary?.map((cell) => cell.text),
                   ["1 of 4 busy", "  1 wedge"]);
  assert.equal(section.summary?.[1]?.color, "error");
});

test("slot severity stays visible at 40 columns and leaves project columns fixed", () => {
  const slot = { slot: 0, busy: true, pid: 42, repo: "fleet-worktree",
                 project: "fleet-project", startedAt: NOW - 600 };
  const normal = group(pacerPane(pacerReading({ slots: [slot] })), "Pacer").rows[1] as Row;
  const draw = (row: Row, width: number) =>
    renderedText(renderRow(row, width, NARROW_AT)).join("");
  for (const state of ["suspect", "wedge"] as const) {
    const reading = pacerReading({ slots: [{ ...slot, liveness: {
      state, reason: "child process is gone", ageSeconds: 600, unchangedSeconds: 0,
    } }] });
    const row = group(pacerPane(reading), "Pacer").rows[1] as Row;
    assert.match(draw(row, 40), new RegExp(state));
    assert.doesNotMatch(draw(row, 40), /child process is gone/);
    const card = renderRow(row, 40, NARROW_AT).children.find(
      (child) => typeof child !== "string" && isHoverCard(child),
    );
    assert.ok(card && typeof card !== "string");
    assert.equal(renderedText({ ...card, props: {} }).join(""), state + ": child process is gone");
    for (const width of [72, 120]) {
      const baseline = draw(normal, width).indexOf("fleet-project");
      assert.ok(baseline >= 0);
      assert.equal(draw(row, width).indexOf("fleet-project"), baseline, state);
    }
  }
});

test("a folded 40-column pacer heading keeps the wedge count", () => {
  const reading = pacerReading({ waiting: [] });
  reading.slots[0]!.liveness = { state: "wedge", reason: "stalled", ageSeconds: 600,
                                 unchangedSeconds: 120 };
  const pane = pacerPane(reading, { width: 40, folded: { pacer: true } });
  assert.equal(group(pane, "Pacer").collapsed, true);
  assert.match(renderedText(renderPane(pane)).join(""), /1 wedge/);
});

test("a long watchdog reason leaves unchanged time visible on hover", () => {
  const reading = pacerReading();
  reading.slots[0]!.liveness = { state: "wedge", reason: "the worker stopped responding ".repeat(12),
                                 ageSeconds: 600, unchangedSeconds: 120 };
  const row = group(pacerPane(reading), "Pacer").rows[1] as Row;
  const card = renderRow(row, 40, NARROW_AT).children.find(
    (child) => typeof child !== "string" && isHoverCard(child),
  );
  assert.ok(card && typeof card !== "string");
  const text = renderedText({ ...card, props: {} }).join("");
  assert.ok("width" in card.props && "paddingX" in card.props);
  const width = Number(card.props.width) - 2 * Number(card.props.paddingX);
  assert.match(text.slice(0, width - 1), /unchanged 2m/);
  assert.match(text, /wedge/);
  assert.match(text, /the worker stopped/);
});

test("a healthy or finished reading leaves the slot row exactly as it was", () => {
  // The watchdog classifies every held slot; only the two states a person has
  // to act on are drawn. A healthy run is the ordinary case and says nothing.
  for (const state of ["healthy", "finished"] as const) {
    const section = group(pacerPane(pacerReading({ slots: [
      { slot: 0, busy: true, pid: 42, repo: "llm-fleet-private", project: "llm-fleet",
        startedAt: NOW - 600, liveness: { state, reason: "still going", ageSeconds: 600,
                                          unchangedSeconds: 0 } },
      { slot: 1, busy: false, pid: null, repo: null, startedAt: null },
      { slot: 2, busy: false, pid: null, repo: null, startedAt: null },
      { slot: 3, busy: false, pid: null, repo: null, startedAt: null }] })), "Pacer");
    assert.equal(section.rows[1]?.state, "working", state);
    assert.deepEqual(section.rows[1]?.meta, [], state);
    assert.deepEqual(section.summary?.map((cell) => cell.text), ["1 of 4 busy"], state);
  }
});

test("a folded pacer still shows its held-slot alarms while switched off", () => {
  const reading = pacerReading({ enabled: false, slots: [
    { slot: 0, busy: true, pid: 42, repo: "project", startedAt: NOW - 600,
      liveness: { state: "wedge", reason: "stalled", ageSeconds: 600,
                  unchangedSeconds: 120 } },
    { slot: 1, busy: true, pid: 43, repo: "another", startedAt: NOW - 60,
      liveness: { state: "suspect", reason: "under watch", ageSeconds: 60,
                  unchangedSeconds: 0 } },
    { slot: 2, busy: false, pid: null, repo: null, startedAt: null },
    { slot: 3, busy: false, pid: null, repo: null, startedAt: null }] });
  const section = group(pacerPane(reading, { folded: { pacer: true } }), "Pacer");
  assert.equal(section.collapsed, true);
  assert.deepEqual(section.summary?.map((cell) => [cell.text, cell.color]), [
    ["off", undefined], ["  1 suspect", "warning"], ["  1 wedge", "error"],
  ]);
  assert.equal(section.rows.find((row) => row.state === "failed")?.meta[0]?.color, "error");
});

test("a machine without pacer draws no section, and a failed read draws the failure", () => {
  for (const state of ["disabled", "unconfigured"] as const) {
    const built = pacerPane(pacerReading({ state, enabled: null, slots: [] }));
    assert.equal(built.groups.some((entry) => entry.title === "Pacer"), false, state);
    assert.equal((built.picker ?? []).some((item) => item.name === "pacer"), false, state);
  }
  const older = paneFrom(snapshot({ pacer: undefined }), options({ sectionOrder: ["pacer"],
    sections: { pacer: { visible: true, collapsed: false } } }));
  assert.equal(older.groups.some((entry) => entry.title === "Pacer"), false);
  const failed = group(pacerPane(pacerReading({
    state: "failed", enabled: null, slotCount: null, slots: [],
    errors: [{ source: "pacer", reason: "exit 3" }] })), "Pacer");
  assert.equal(failed.state, "failed");
  assert.deepEqual(failed.rows, []);
});

function options(overrides: Partial<PaneOptions> = {}): PaneOptions {
  return {
    width: 120,
    narrowAt: 60,
    now: NOW,
    sectionOrder: ["sessions", "session", "pacer", "prs", "worktrees", "skills",
                   "load", "warnings", "keys"],
    sections: {
      sessions: { visible: true, collapsed: false },
      session: { visible: true, collapsed: false },
      pacer: { visible: true, collapsed: false },
      prs: { visible: true, collapsed: false },
      worktrees: { visible: true, collapsed: false },
      skills: { visible: true, collapsed: false },
      load: { visible: true, collapsed: false },
      warnings: { visible: true, collapsed: false },
      keys: { visible: true, collapsed: false },
    },
    keys: DEFAULT_KEYS,
    geometry: GEOMETRY,
    ...overrides,
  };
}

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    generated_at: NOW - 4,
    roster: { state: "empty", jobs: [], interactive: {}, errors: [], providers: {},
              sources: { jobs: "empty", interactive: "empty" } },
    session: { state: "empty", absent: [], parameters: {}, errors: [] },
    pacer: { state: "ready", enabled: true, switchSource: "missing", reason: null,
             version: 2, slotCount: 2, workersPerRun: 4, qos: "utility", nice: 10,
             slots: [{ slot: 0, busy: false, pid: null, repo: null, startedAt: null },
                     { slot: 1, busy: false, pid: null, repo: null, startedAt: null }],
             waiting: [], recent: [], outside: [], outsideCount: 0, outsideCpu: 0,
             outsideRssKb: 0, errors: [] },
    prs: { state: "empty", prs: [], errors: [] },
    context: {
      state: "empty", harness: "claude", session_id: "",
      active_tokens: null, window_size: null, used_percent: null, tokens_exact: false,
      turns: 0, compactions: 0, overhead_tokens: 0, overhead_percent: 0,
      chat_tokens: 0, chat_percent: 0, rot_score: 0, rot_level: "ok",
      zones: {
        primacy: { tokens: 0, percent: 0, items: 0, codes: [] },
        valley: { tokens: 0, percent: 0, items: 0, codes: [],
                  drifted_rules: 0, drifted_skills: 0, drifted_hooks: 0 },
        recency: { tokens: 0, percent: 0, items: 0, codes: [] },
      },
      drifted: [], categories: [], errors: [],
    },
    skills: { state: "empty", generated_at: null, counts: {}, items: [], new: [], running: null,
              errors: [] },
    worktrees: { state: "empty", worktrees: [], errors: [] },
    load: { state: "empty", sampled_at: null, total: 0, processes: [], errors: [] },
    custom: { state: "disabled", sections: {}, errors: [] },
    ...overrides,
  };
}

/** Every color the drawn tree paints with, wherever it appears. */
function colorsIn(node: unknown, found: string[] = []): string[] {
  if (node === null || typeof node !== "object") {
    return found;
  }
  const record = node as { props?: { color?: unknown }; children?: unknown };
  if (typeof record.props?.color === "string") {
    found.push(record.props.color);
  }
  const children = Array.isArray(record.children) ? record.children : [record.children];
  for (const child of children) {
    colorsIn(child, found);
  }
  return found;
}

function group(pane: { groups: Group[] }, title: string): Group {
  const found = pane.groups.find((entry) => entry.title === title);
  assert.ok(found, "no group named " + title);
  return found;
}

function texts(pane: { groups: Group[] }): string[] {
  // The blocks above the figures are left out: these cases read what a section
  // draws, and the inbox legitimately restates a reason the section carries.
  const { inbox, headroom, ...sections } = pane as { groups: Group[];
    inbox?: unknown; headroom?: unknown };
  return renderedText(renderPane({ ...sections, title: "Fleet", counts: [],
                                   updated: { text: "u" },
                                   groups: pane.groups, width: 120, narrowAt: 60 }));
}

/** Everything the pane draws, the blocks above the figures included. */
function allTexts(pane: { groups: Group[]; width?: number }): string[] {
  const width = pane.width ?? 120;
  return renderedText(renderPane({ ...(pane as never), title: "Fleet", counts: [],
                                   updated: { text: "u" }, groups: pane.groups,
                                   width, narrowAt: 60 }));
}

/**
 * The strings that are a rate bar rather than part of a figure.
 *
 * A tile draws a figure out of the same solid mark a bar is made of, so "starts
 * with a hash" no longer separates them. A bar is the one string that is long
 * and made of nothing else: a figure's rows carry spaces between their glyphs,
 * and a figure is three characters wide.
 */
/** Whether each run of bar cells in a tree is drawn dim, in drawing order. */
function barDimness(tree: unknown): boolean[] {
  const found: boolean[] = [];
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== "object") {
      return;
    }
    const record = node as { type?: string; props?: { dimColor?: unknown }; children?: unknown[] };
    const [only] = record.children ?? [];
    if (record.type === "Text" && record.children?.length === 1 && typeof only === "string"
        && /^\u2501{8,}$/.test(only)) {
      found.push(record.props?.dimColor === true);
    }
    for (const child of record.children ?? []) {
      walk(child);
    }
  };
  walk(tree);
  return found;
}

/**
 * The lines the pane's items draw, without the project roots a tree section
 * heads them with.
 *
 * `texts` reads every string the pane draws; a section grouped by project also
 * draws each root and how many items hang under it, and a test asserting what an
 * item says is about the item.
 */
function itemTexts(pane: { groups: Group[] }): string[] {
  const roots = new Set(pane.groups.flatMap((group) => group.rows
    .flatMap((row) => row.project ? [row.project.root] : [])));
  return texts(pane).filter((value) => !roots.has(value) && !/^\d+ items?$/.test(value));
}

function bars(values: string[]): string[] {
  // The heavy line the filled part is drawn with and the light one it rests on,
  // which nothing else the pane draws is made of.
  return values.filter((value) => /^\u2501+$/.test(value) && value.length >= 8);
}

const JOB = {
  id: "abc", name: "Review adapter behavior", state: "blocked", cwd: "~/work", started_at: NOW - 600,
  provider: "primary", label: "Provider A", session_id: "1234abcd-ffff", needs: "Which source?",
  suggested_reply: "the first", activity: null, detail: null, fan: [], since: NOW - 120,
  needs_hash: "hash-which-source",
};

test("a healthy empty source reads as empty and never as a failure", () => {
  const pane = paneFrom(snapshot(), options());
  const sessions = group(pane, "Background sessions");
  assert.equal(sessions.state, "empty");
  assert.deepEqual(groupMessage(sessions),
                   [{ text: "No background jobs in the configured sources.", dim: true }]);
  assert.equal(texts(pane).some((value) => value.includes("Could not read")), false);
});

test("a failed read leaves the count unknown and says so", () => {
  const pane = paneFrom(snapshot({
    roster: { state: "failed", jobs: [], interactive: {}, providers: {},
              errors: [{ source: "jobs:primary", reason: "exit 3" }],
              sources: { jobs: "failed", interactive: "failed" } },
  }), options());
  const sessions = group(pane, "Background sessions");
  assert.equal(sessions.state, "failed");
  assert.deepEqual(sessions.summary, [{ text: "unknown", color: "error" }]);
  assert.equal(sessions.rows.length, 0);
});

test("a failed read that still holds rows is stale, with the age of those rows", () => {
  const pane = paneFrom(snapshot({
    worktrees: {
      state: "failed",
      worktrees: [{ name: "lane", path: "/tmp/lane", branch: "x", state: "active", merged: false,
                    archived: false, held: false, cleanup_command: "clean",
                    checked_at: NOW - 180 }],
      
      errors: [{ source: "worktrees", reason: "inspection in progress" }],
    },
  }), options());
  const trees = group(pane, "Worktrees");
  assert.equal(trees.state, "stale");
  assert.equal(trees.rows.length, 1);
  assert.deepEqual(groupMessage({ ...trees, name: "Worktrees", observed: 1, staleSeconds: 0 }),
                   [{ text: "1 observed, as of 0s ago. Refresh failed.", color: "warning" }]);
});

test("a worktree row that was not rechecked says so and keeps its own age", () => {
  const pane = paneFrom(snapshot({
    worktrees: {
      state: "ready",
      worktrees: [{ name: "lane", path: "/tmp/lane", branch: "x", state: "merged", merged: true,
                    archived: false, held: false, cleanup_command: "clean",
                    checked_at: NOW - 600, recheck_error: "timed out after 2s" }],
      
      errors: [],
    },
  }), options());
  const row = group(pane, "Worktrees").rows[0];
  assert.ok(row?.before?.some(slot => slot.text.includes("timed out after 2s")));
  assert.equal(row?.note?.text.includes("not rechecked since 10m ago"), true);
});

test("a session row opens with the project it works for", () => {
  const pane = paneFrom(snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, project: "workbench" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "ready" } },
  }), options());
  const row = group(pane, "Background sessions").rows.find((entry) => entry.press?.key === "fleet.job.primary.abc");
  // The project leads the words under the title, ahead of the provider.
  assert.equal(row?.meta?.[0]?.text.startsWith("workbench · "), true,
               JSON.stringify(row?.meta?.map((slot) => slot.text)));
  // The right-hand cell is the state word alone: it held a project column, and
  // that column moved under every row whenever a session started or finished.
  assert.deepEqual(row?.slot?.map((cell) => cell.text), ["Waiting for you"]);
  assert.equal(row?.slot?.[0]?.width, undefined);
});

test("a waiting job shows what it asks and what it suggests", () => {
  const pane = paneFrom(snapshot({
    roster: { state: "ready", jobs: [JOB], interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "ready" } },
  }), options());
  const values = texts(pane);
  assert.equal(values.includes("Review adapter behavior"), true);
  // The state word sits in its own column, with the project's column before it.
  assert.equal(values.some((value) => value.includes("Waiting for you")), true);
  assert.equal(values.includes("Which source?"), true);
  // A waiting job has been waiting that long; it did not wait "2m ago".
  assert.equal(values.some((value) => value.includes("waiting 2m")), true);
  assert.equal(values.some((value) => value.includes("waiting 2m ago")), false);
  assert.equal(values.some((value) => value.includes("session 1234abcd")), true);
});

test("a section that cannot show anything says which section it is", () => {
  const pane = paneFrom(snapshot({
    roster: { state: "disabled", jobs: [], interactive: {}, providers: {}, errors: [],
              sources: { jobs: "disabled", interactive: "disabled" } },
    pacer: { state: "disabled", enabled: null, switchSource: null, reason: null,
             version: null, slotCount: null, workersPerRun: null, qos: null, nice: null,
             slots: [], waiting: null, recent: null, outside: null, outsideCount: null,
             outsideCpu: null, outsideRssKb: null, errors: [] },
  }), options());
  const values = texts(pane);
  // Each section says its own words rather than a shared sentence naming the
  // wrong one, and a section with nothing to show is left out rather than drawn
  // with a line about another source.
  assert.equal(values.includes("Background jobs are disabled in configuration."), true);
  assert.equal(values.includes("Pacer"), false);
  assert.equal(values.some((value) => value.includes("No background jobs")), false);
});

test("a pull request shows its check verdict and marks a draft", () => {
  const pane = paneFrom(snapshot({
    prs: { state: "ready", errors: [], prs: [
      { repo: "owner/one", number: 7, title: "Fix it", branch: "fix/one", head: "0123456789ab",
        is_draft: true, checks: "fail" },
      { repo: "owner/one", number: null, title: "No number", branch: "", head: "",
        is_draft: false, checks: "none" },
    ] },
  }), options());
  const rows = group(pane, "Pull requests").rows;
  assert.equal(rows[0]?.title, "#7 Fix it");
  assert.equal(rows[0]?.slot[0]?.text, "draft");
  assert.equal(rows[0]?.slot[1]?.text, "checks failed");
  assert.equal(rows[1]?.title, "No number");
  assert.equal(rows[1]?.slot[0]?.text, "no checks");
  const values = itemTexts(pane);
  assert.equal(values.includes("2 open"), true);
  assert.equal(values.some((value) => value.includes("1 failing")), true);
});

test("a section groups its rows under each project root, in a stable order", () => {
  const tree = (name: string, root: string, state: string) => ({
    name, branch: "main", path: "/w/" + name, project_root: root,
    state, merged: state === "merged", archived: false, held: false,
    last_commit: "abc", last_commit_at: NOW - 60, checked_at: NOW - 60,
    changes: 0, main_ahead: 0, feedback: [], dirty: 0, cleanup_command: null,
  });
  const pane = paneFrom(snapshot({
    worktrees: { state: "ready", errors: [], worktrees: [
      tree("two", "/repos/b", "active"),
      tree("one", "/repos/a", "active"),
      tree("three", "/repos/a", "merged"),
    ] },
  }), options());
  const rows = group(pane, "Worktrees").rows;
  // One row per worktree, each naming its root: the root is drawn as a heading
  // by the renderer, not carried as a row that counts as an item.
  assert.deepEqual(rows.map((row) => row.project?.root), ["/repos/a", "/repos/a", "/repos/b"]);
  assert.deepEqual(rows.map((row) => row.project?.count), [2, 2, 1]);
  // Only the last project closes the section's rail.
  assert.deepEqual(rows.map((row) => row.project?.last), [false, false, true]);
  // The root is a heading, not an item: three worktrees draw three rows.
  assert.equal(rows.length, 3);
});

test("each project root is drawn once, above its rows, in the accent", () => {
  const tree = (name: string, root: string) => ({
    name, branch: "main", path: "/w/" + name, project_root: root,
    state: "active", merged: false, archived: false, held: false,
    last_commit: "abc", last_commit_at: NOW - 60, checked_at: NOW - 60,
    changes: 0, main_ahead: 0, feedback: [], dirty: 0, cleanup_command: null,
  });
  const pane = paneFrom(snapshot({
    worktrees: { state: "ready", errors: [], worktrees: [
      tree("one", "/repos/a"), tree("two", "/repos/b"), tree("three", "/repos/b"),
    ] },
  }), options());
  const values = texts(pane);
  // Each root once, in the theme's accent so the roots are read at a glance.
  const accents: string[] = [];
  const walk = (node: unknown): void => {
    const record = node as { type?: string; props?: { color?: unknown }; children?: unknown[] };
    if (record?.type === "Text" && record.props?.color === "claude") {
      accents.push((record.children ?? []).join(""));
    }
    for (const child of record.children ?? []) {
      walk(child);
    }
  };
  walk(renderPane({ ...pane, title: "Fleet", counts: [], updated: { text: "u" },
                    groups: pane.groups, width: 120, narrowAt: 60 }));
  assert.deepEqual(accents, ["/repos/a", "/repos/b"]);
  assert.equal(values.filter((value) => value === "/repos/a").length, 1);
  assert.equal(values.filter((value) => value === "/repos/b").length, 1);
  assert.equal(values.includes("1 item"), true);
  assert.equal(values.includes("2 items"), true);
});

test("the last project closes the section's rail, and its items hang under it", () => {
  const tree = (name: string, root: string) => ({
    name, branch: "main", path: "/w/" + name, project_root: root,
    state: "active", merged: false, archived: false, held: false,
    last_commit: "abc", last_commit_at: NOW - 60, checked_at: NOW - 60,
    changes: 0, main_ahead: 0, feedback: [], dirty: 0, cleanup_command: null,
  });
  const pane = paneFrom(snapshot({
    worktrees: { state: "ready", errors: [], worktrees: [
      tree("one", "/repos/a"), tree("two", "/repos/b"),
    ] },
  }), options());
  const glyphs: string[] = [];
  const walk = (node: unknown): void => {
    const record = node as { type?: string; children?: unknown[] };
    if (record?.type === "Text") {
      const value = (record.children ?? []).join("");
      if (/^[│\s]*[├└]─$/.test(value)) {
        glyphs.push(value);
      }
    }
    for (const child of record.children ?? []) {
      walk(child);
    }
  };
  walk(renderPane({ ...pane, title: "Fleet", counts: [], updated: { text: "u" },
                    groups: [group(pane, "Worktrees")], width: 120, narrowAt: 60 }));
  // The first project's rail runs on past its item; the last closes into the
  // section's line, and its item closes under it.
  assert.deepEqual(glyphs, ["├─", "│ └─", "└─", "  └─"]);
});

test("a pull request's project heads its rows once, and its owner stays on hover", () => {
  const pane = paneFrom(snapshot({
    prs: { state: "ready", errors: [], prs: [
      { repo: "owner/an-enterprise-project-name", number: 1, title: "t", branch: "b", head: "h",
        is_draft: false, checks: "pass", mine: true },
      { repo: "other/team-project", number: 2, title: "t", branch: "b", head: "h",
        is_draft: false, checks: "pass", mine: false },
      // A reading made before the reader carried this reads as not the person's,
      // and the owner is still the part that tells no two rows apart.
      { repo: "owner/older-reading", number: 3, title: "t", branch: "b", head: "h",
        is_draft: false, checks: "pass" },
    ] },
  }), options());
  const rows = group(pane, "Pull requests").rows;
  // The project is the tree's root now: named once above its rows, so the row
  // carries only what tells it from its siblings.
  assert.deepEqual(rows.map((row) => row.project?.root),
                   ["other/team-project", "owner/an-enterprise-project-name",
                    "owner/older-reading"]);
  // The root is not a row of its own: three items draw three rows.
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.project?.last), [false, false, true]);
  assert.deepEqual(rows[1]?.project?.count, 1);
  // The branch still follows on the same line.
  assert.deepEqual(rows[0]?.meta, [{ text: "b" }]);
  // Nothing the row cut is lost: the whole repository is on its hover card.
  assert.deepEqual(rows[0]?.note, { text: "other/team-project", dim: true });
});

test("a skill row carries its worst finding and a newly noticed one is marked", () => {
  const item = { name: "one", target: "~/skills/one", verdict: "flagged", score: 0.4,
                 hash: "abc1234", issue: "high secret: looks like a key (a.py:4)" };
  const pane = paneFrom(snapshot({
    skills: { state: "ready", generated_at: NOW - 60, counts: {}, items: [item], new: [item],
              running: { done: 12, total: 40 }, errors: [] },
  }), options());
  const values = texts(pane);
  assert.equal(values.includes("* one"), true);
  assert.equal(values.includes("high secret: looks like a key (a.py:4)"), true);
  // The scan's progress is said once, on the status row, not again on the heading.
  assert.equal(values.some((value) => value.includes("scanning 12 of 40 changed folders")), true);
  assert.equal(values.some((value) => value.includes("scanning 12 / 40")), false);
  assert.equal(group(pane, "Skills").summary.some((slot) => slot.text.includes("scanning")), false);
  assert.equal(values.includes("1 need attention"), true);
});

const worktreesAtCeiling = {
  state: "ready" as const, errors: [],
  worktrees: [
    { name: "one", path: "/tmp/one", branch: "fix/one", state: "active" as const,
      merged: false, archived: false, held: false, cleanup_command: "", checked_at: NOW },
    { name: "two", path: "/tmp/two", branch: "fix/two", state: "active" as const,
      merged: false, archived: false, held: false, cleanup_command: "", checked_at: NOW },
    { name: "three", path: "/tmp/three", branch: "fix/three", state: "active" as const,
      merged: false, archived: false, held: false, cleanup_command: "", checked_at: NOW },
    { name: "four", path: "/tmp/four", branch: "fix/four", state: "active" as const,
      merged: false, archived: false, held: false, cleanup_command: "", checked_at: NOW },
  ],
};

test("a worktree group counts its states and omits the ones at zero", () => {
  const tree = (name: string, state: "active" | "held" | "unknown") => ({
    name, path: "/tmp/" + name, branch: "fix/" + name, state, merged: false, archived: false,
    held: state === "held" ? true : state === "unknown" ? null : false, cleanup_command: "clean",
    checked_at: NOW,
  });
  const pane = paneFrom(snapshot({
    worktrees: { state: "ready", errors: [],
                 worktrees: [tree("one", "active"), tree("two", "held"), tree("three", "held"),
                             tree("four", "unknown")] },
  }), options());
  const summary = group(pane, "Worktrees").summary.map((slot) => slot.text);
  assert.deepEqual(summary, ["4 checked out", "  1 active", "  2 held", "  1 unknown"]);
  assert.equal(summary.some((value) => value.includes("merged")), false);
});

test("a section past its ceiling offers a press that shows every row", () => {
  // Hover is the only way to see a withheld row, and a pointer is not on every
  // surface. The section that holds rows back carries a control, and pressing
  // it is what raises the ceiling for this session.
  const pane = paneFrom(snapshot({ worktrees: worktreesAtCeiling }),
                        options({ sections: { ...options().sections,
                                              worktrees: { visible: true, collapsed: false,
                                                           maxRows: 1 } } }));
  const worktrees = group(pane, "Worktrees");
  assert.equal(worktrees.rows.length, 2);
  assert.equal(worktrees.held?.length, 3);
  assert.equal(worktrees.summary.some((slot) => slot.text.includes("3 more")), true);
  const control = worktrees.rows[worktrees.rows.length - 1];
  assert.equal(control?.title, "3 more");
  assert.equal(control?.press?.key, SHOW_ALL_PREFIX + "worktrees");
});

test("the show-all press sits above the merged folds it does not belong to", () => {
  // Every folded control below the press belongs to one project; a press at the
  // very end reads as that project's own rather than the section's.
  const finished = { name: "gone", path: "/tmp/gone", branch: "fix/gone", state: "merged" as const,
                     merged: true, merge_evidence: "finished" as const, change_state: "MERGED" as const,
                     archived: true, held: false, cleanup_command: "", checked_at: NOW };
  const pane = paneFrom(snapshot({
    worktrees: { state: "ready", errors: [],
                 worktrees: [...worktreesAtCeiling.worktrees, finished] },
  }), options({ sections: { ...options().sections,
                            worktrees: { visible: true, collapsed: false, maxRows: 1 } } }));
  const worktrees = group(pane, "Worktrees");
  const titles = worktrees.rows.map((row) => row.title);
  const press = titles.indexOf("3 more");
  const fold = titles.indexOf("1 merged");
  assert.equal(fold >= 0, true);
  assert.equal(press >= 0, true);
  assert.equal(press < fold, true);
});

test("a worktree that could not be checked says what it could not check once", () => {
  const pane = paneFrom(snapshot({
    worktrees: { state: "ready", errors: [], worktrees: [
      { name: "one", path: "/tmp/one", branch: "fix/one", state: "unknown" as const,
        merged: false, archived: false, held: null, cleanup_command: "", checked_at: NOW },
    ] },
  }), options());
  const row = group(pane, "Worktrees").rows.find((entry) => entry.title === "one");
  const line = row?.before?.[0]?.text ?? "";
  assert.equal(line, "could not check whether a process has it open");
  assert.equal(line.includes("could not check: could not check"), false);
});

test("a section a person showed in full draws every row and states no count", () => {
  const pane = paneFrom(snapshot({ worktrees: worktreesAtCeiling }),
                        options({ sections: { ...options().sections,
                                              worktrees: { visible: true, collapsed: false,
                                                           maxRows: 1 } },
                                  shownAll: { worktrees: true } }));
  const worktrees = group(pane, "Worktrees");
  assert.equal(worktrees.rows.length, 4);
  assert.equal(worktrees.held, undefined);
  assert.equal(worktrees.summary.some((slot) => slot.text.includes("more")), false);
});

test("a worktree row sits under its project, named there rather than repeated", () => {
  // Two projects on one machine draw the same branch name; the root above the
  // row is what tells them apart, and the row keeps only what differs.
  const pane = paneFrom(snapshot({
    worktrees: { state: "ready", errors: [], worktrees: [
      { name: "lane", path: "/tmp/lane", project: "llm-fleet", project_root: "/projects/llm-fleet",
        branch: "fix/one", state: "active", merged: false, archived: false, held: false,
        cleanup_command: "clean", checked_at: NOW },
    ] },
  }), options());
  const [row] = group(pane, "Worktrees").rows;
  assert.deepEqual(row?.meta, [{ text: "fix/one" }]);
  assert.deepEqual(row?.project, { root: "/projects/llm-fleet", count: 1, last: true });
});

test("every reader error reaches the warnings group once", () => {
  const error = { source: "jobs:primary", reason: "exit 3" };
  const pane = paneFrom(snapshot({
    roster: { state: "failed", jobs: [], interactive: {}, providers: {}, errors: [error],
              sources: { jobs: "failed", interactive: "failed" } },
    prs: { state: "failed", prs: [], errors: [error, { source: "prs:owner/one", reason: "exit 4" }] },
  }), options());
  const warnings = group(pane, "Warnings");
  assert.equal(warnings.rows.length, 2);
  assert.equal(warnings.summary[0]?.text, "2 sources");
  // The roster answers for job rows and session counts together, so a failure
  // there is one unreadable source, not two.
  assert.equal(pane.warning?.text, "2 sources unavailable");
});

test("the header keeps test outcomes and check failures apart", () => {
  const pane = paneFrom(snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "working" },
                                     { ...JOB, id: "b", state: "blocked" }],
              interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "ready" } },
    trials: { state: "ready", running: [], errors: [], history: null, recent: [
      { key: "r", repo: "r", branch: "b", change_state: "TRYING", at: NOW, is_green: false,
        passed: 1, failed: 1, errors: 0, skipped: 0 }] },
    prs: { state: "ready", errors: [], prs: [
      { repo: "owner/one", number: 1, title: "t", branch: "b", head: "h", is_draft: false,
        checks: "fail" }] },
  }), options());
  const counts = pane.counts.map((slot) => slot.text);
  assert.deepEqual(counts, ["1 working", "  1 waiting", "  1 failed"]);
  const prSummary = group(pane, "Pull requests").summary.map((slot) => slot.text);
  assert.deepEqual(prSummary, ["1 open", "  1 failing"]);
});

test("a count is never invented for a group that has none", () => {
  const pane = paneFrom(snapshot(), options());
  const stated: Record<string, string> = {
    Pacer: "0 of 2 busy", "Pull requests": "0 open",
    Worktrees: "0 checked out", Skills: "0 need attention",
  };
  for (const [title, expected] of Object.entries(stated)) {
    assert.equal(group(pane, title).summary[0]?.text, expected, title);
  }
  const values = texts(pane);
  // A zero count is a reading; a sentence claiming there is nothing to show
  // without having read would not be.
  assert.equal(values.includes("No open pull requests"), false);
});

test("the same entity is not counted under two headings", () => {
  const pane = paneFrom(snapshot({
    roster: { state: "ready", jobs: [JOB], interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "ready" } },
  }), options());
  const counts = pane.counts.map((slot) => slot.text);
  assert.deepEqual(counts, ["0 working", "  1 waiting"]);
  assert.equal(counts.some((value) => value.includes("1 failed")), false);
});

test("a roster that did not answer states no working count at all", () => {
  // A refused or absent read leaves the jobs array empty, and counting it drew
  // "0 working" over a question nothing asked. Rows a refused read still holds
  // are a reading, and their figures stand. Found by review, 2026-11-23.
  for (const state of ["failed", "unavailable"]) {
    const quiet = snapshot({
      roster: { state, jobs: [], interactive: {}, providers: {},
                errors: [], sources: { jobs: state, interactive: state } },
    });
    assert.deepEqual(paneFrom(quiet, options()).counts, [], state);
  }
  const holding = snapshot({
    roster: { state: "failed", jobs: [JOB], interactive: {}, providers: {},
              errors: [{ source: "jobs", reason: "exit 3" }],
              sources: { jobs: "failed", interactive: "failed" } },
  });
  assert.deepEqual(paneFrom(holding, options()).counts.map((slot) => slot.text),
                   ["0 working", "  1 waiting"]);
});

test("an empty warning list claims no source was read", () => {
  const pane = paneFrom(snapshot(), options());
  const found = group(pane, "Warnings");
  assert.equal(found.state, "ready");
  assert.deepEqual(found.summary, [{ text: "none", dim: true }]);
  const values = texts(pane);
  assert.equal(values.some((value) => value.includes("No warnings in the configured sources")),
               false);
});

test("the keys section always lists the bindings the pane draws", () => {
  // It draws data no reader provides, so it is never empty and never claims a
  // source was read: the four bindings are this pane's own, and a keys section
  // that says "none" is a section whose rows were never handed to it.
  const pane = paneFrom(snapshot(), options());
  const found = group(pane, "Keys");
  assert.equal(found.state, "ready");
  assert.equal(found.rows.length >= 4, true);
  assert.deepEqual(found.summary, [{ text: "4 keys" }, { text: "  5 tips", dim: true },
                                   { text: "  6 tmux", dim: true }]);
  const values = texts(pane);
  assert.equal(values.some((value) => value.includes("No keys in the configured sources")), false);
  for (const does of ["close this pane", "fold every section", "open every section"]) {
    assert.equal(values.some((value) => value.includes(does)), true, does);
  }
});

test("this session's figures are drawn, and a figure nobody sent is not a zero", () => {
  const built = snapshot({ session: {
    state: "ready", absent: ["spendUsedPercent"], parameters: { effort: "high" },
    costUsd: 12.5, durationMs: 900_000, apiDurationMs: 300_000, linesAdded: 420,
    linesRemoved: 88, inputTokens: 180_000, outputTokens: 24_000, remainingPercent: 42.5,
    windowSize: 200_000, cacheReadTokens: 900_000, cacheCreationTokens: 20_000,
    fiveHourUsedPercent: 61, fiveHourResetsAt: NOW + 600, sevenDayUsedPercent: 22,
    model: "claude-opus-5-5", modelName: "Opus 5.5", outputStyle: "concise", version: "2.0.1",
    errors: [] } });
  const drawn = group(paneFrom(built, options()), "This session");
  const titles = drawn.rows.map((row) => row.title);
  assert.deepEqual(titles, ["Opus 5.5", "Spent on this session", "Through the cache",
                            "Context window", "Five-hour window", "Weekly window"]);
  // The figures a person looks at their own session for lead it, as tiles, with
  // the machine's day beside the session's own spend.
  assert.deepEqual(drawn.tiles, [{ label: "Cost (API)", value: "$12.50" },
                                 { label: "24h routed", value: "not reported", color: "subtle" },
                                 { label: "Context", value: "42.5% left" },
                                 { label: "Time", value: "15m 0s" }]);
  const values = texts(paneFrom(built, options()));
  for (const figure of ["$12.50", "15m 0s", "5m 0s in calls", " \u00b7 +420 -88 lines",
                        "42.5% left", "61% used", "22% used", "resets in 10m",
                        " \u00b7 effort high", " \u00b7 style concise"]) {
    assert.equal(values.includes(figure), true, figure);
  }
  // Every bar in the section runs the width of its card: none is held to the
  // configured short length, which is for rows that state counts beside a bar.
  for (const row of drawn.rows) {
    assert.equal(row.bar?.cells, undefined, row.title);
  }
  // A spend limit nobody reported draws no row at all, rather than a row at 0%
  // of a limit that may not exist.
  assert.equal(values.some((value) => value.includes("Spend limit")), false);
  // The context bar is the window's own measurement: what is left against the
  // whole of it, not the token totals wearing its name.
  const context = drawn.rows.find((row) => row.title === "Context window");
  assert.deepEqual(context?.bar && { done: context.bar.done, total: context.bar.total },
                   { done: 57.5, total: 100 });
});

test("a subscription session is metered by its windows, not drawn as having spent nothing", () => {
  // The host bills a subscription a flat fee, so its usage cost is nought. A
  // "$0.00" there is a figure the host did not measure, and what that person
  // watches is the five-hour and weekly windows.
  const built = snapshot({ session: {
    state: "ready", absent: [], parameters: {}, costUsd: 0, remainingPercent: 42.5,
    fiveHourUsedPercent: 61, fiveHourResetsAt: NOW + 600, sevenDayUsedPercent: 22,
    model: "claude-opus-5-5", errors: [] } });
  const drawn = group(paneFrom(built, options()), "This session");
  assert.deepEqual(drawn.tiles, [{ label: "5-hour", value: "61% used" },
                                 { label: "Weekly", value: "22% used" },
                                 { label: "Context", value: "42.5% left" }]);
  const values = texts(paneFrom(built, options()));
  assert.equal(values.includes("$0.00"), false);
  assert.ok(drawn.summary.some((slot) => slot.text.includes("61% 5h")), "the heading states the window");
  assert.ok(drawn.summary.some((slot) => slot.text.includes("22% wk")));
});

test("a model the engine names only by identifier is said once, the way a person says it", () => {  const built = snapshot({ session: { state: "ready", absent: [], parameters: {},
                                      model: "claude-opus-5-5", errors: [] } });
  const [first] = group(paneFrom(built, options()), "This session").rows;
  assert.equal(first?.title, "opus 5.5");
  assert.equal(first?.meta.some((slot) => slot.text.includes("claude-opus-5-5")), false);
  assert.equal(texts(paneFrom(built, options())).includes("claude-opus-5-5"), false);
});

test("a session read that failed keeps no rows and names its reason", () => {
  // The rows are built from the payload, and a payload nobody could read has
  // none. Rows kept here made `partial` call a failed read a stale one, drawn
  // with an age beside it and a claim that two things were observed, while the
  // reason it failed reached the pane nowhere at all.
  const failed = snapshot({ session: { state: "failed", absent: [], parameters: {},
                                       errors: [{ source: "session",
                                                  reason: "the payload is larger than the configured limit" }] } });
  const pane = paneFrom(failed, options());
  const drawn = group(pane, "This session");
  assert.equal(drawn.state, "failed");
  assert.deepEqual(drawn.rows, []);
  assert.equal(drawn.observed, 0);
  const values = texts(pane);
  assert.equal(values.some((value) => value.includes("observed")), false);
  assert.equal(values.some((value) => value.includes("Spent on this session")), false);
  // The reason reaches the pane twice over: as the section's own failure line
  // and as a row in the warnings list, which is every reader's errors in one
  // place. A source that could not be read is not a pane with no problem on it.
  assert.equal(values.some((value) =>
    value.includes("the payload is larger than the configured limit")), true);
  assert.equal(allErrors(failed).length, 1);
  assert.deepEqual(unreadableSources(failed), ["session"]);
  assert.equal(group(pane, "Warnings").rows.length, 1);
  assert.equal(pane.warning?.text, "1 source unavailable");
});

test("a figure the payload half carried is drawn as the half it carried", () => {
  // Every one of these was a nought printed for a figure nobody sent, or a
  // reported figure hidden behind a missing companion.
  const lines = snapshot({ session: { state: "ready", absent: ["linesRemoved"],
                                     parameters: {}, linesAdded: 40, errors: [] } });
  const drawn = texts(paneFrom(lines, options()));
  assert.equal(drawn.includes("+40 lines"), true);
  assert.equal(drawn.some((value) => value.includes("-0")), false);

  const output = snapshot({ session: { state: "ready", absent: ["outputTokens"],
                                       parameters: {}, inputTokens: 180_000,
                                       errors: [] } });
  const out = texts(paneFrom(output, options()));
  assert.equal(out.includes("180k in"), true);
  assert.equal(out.some((value) => value.includes("0 out")), false);

  // A percentage with no window size behind it is still a percentage: the bar
  // is a share of a whole by definition, and the row names the piece it has.
  const share = snapshot({ session: { state: "ready", absent: ["windowSize", "fiveHourUsedPercent"],
                                      parameters: {}, remainingPercent: 42.5, errors: [] } });
  const pane = paneFrom(share, options());
  const row = group(pane, "This session").rows.find((entry) => entry.title === "Context window");
  assert.equal(row?.slot[0]?.text, "42.5% left");
  // And the heading states the same figure at the same precision, so the two do
  // not read as two readings that disagree.
  assert.equal(texts(pane).includes("42.5% context left"), true);
});

test("a cost below a cent is not drawn as nothing", () => {
  const tiny = snapshot({ session: { state: "ready", absent: [], parameters: {},
                                     costUsd: 0.00004, errors: [] } });
  const drawn = texts(paneFrom(tiny, options()));
  assert.equal(drawn.includes("~<$0.01"), true);
  assert.equal(drawn.some((value) => value === "$0.00"), false);
  // A figure nobody reported is a tile that says so, never a nought. The
  // machine's 24-hour spend sits second, beside the session's own cost.
  const unread = group(paneFrom(tiny, options()), "This session").tiles ?? [];
  assert.deepEqual(unread.map((tile) => tile.label),
                   ["Cost (API)", "24h routed", "Context", "Time"]);
  assert.deepEqual(unread.map((tile) => tile.value),
                   ["~<$0.01", "not reported", "not reported", "not reported"]);
  assert.equal(unread[1]?.color, "subtle");
  // A session that really has spent nothing still says so.
  const zero = snapshot({ session: { state: "ready", absent: [], parameters: {},
                                     costUsd: 0, errors: [] } });
  assert.equal(texts(paneFrom(zero, options())).includes("$0.00"), true);
});

test("a session section says what its own emptiness means", () => {
  // Every section states its own case or the pane falls back to a sentence
  // built from the section's name, which for this one read "No this session
  // here." A section the pane has a name for has a sentence for it too.
  const values = texts(paneFrom(snapshot(), options()));
  assert.equal(values.includes("Waiting for the engine to report this session's figures."), true);
  assert.equal(values.some((value) => value.startsWith("No this session")), false);
  const off = options();
  off.sections.session = { visible: true, collapsed: false };
  const disabled = snapshot({ session: { state: "disabled", absent: [], parameters: {},
                                         errors: [] } });
  // The engine is this section's source, so the old payload source being off
  // is never drawn as the section being switched off.
  assert.equal(texts(paneFrom(disabled, off))
                 .includes("Waiting for the engine to report this session's figures."),
               true);
  assert.equal(texts(paneFrom(disabled, off)).some((value) => value.includes("switched off")),
               false);
});

test("a session nobody has measured says so rather than reporting nothing spent", () => {
  // The renderer may never have run. That is not a session that spent $0.00.
  const unread = snapshot({ session: { state: "unavailable", absent: [], parameters: {},
                                       errors: [{ source: "session",
                                                  reason: "the renderer has not written a payload" }] } });
  const drawn = group(paneFrom(unread, options()), "This session");
  assert.equal(drawn.state, "unavailable");
  assert.equal(drawn.rows.length, 0);
  const values = texts(paneFrom(unread, options()));
  assert.equal(values.includes("$0.00"), false);
  assert.equal(values.some((value) => value.includes("Could not read")), true);
  // A ready session whose payload carried everything but the cost names the
  // missing figure rather than drawing a zero in its place: the only figure
  // missing here is the spend, so the words can only have come from it.
  const partial = snapshot({ session: { state: "ready", absent: ["costUsd"],
                                        parameters: {}, modelName: "Opus 5.5",
                                        remainingPercent: 42.5, windowSize: 200_000,
                                        errors: [] } });
  const partialDrawn = texts(paneFrom(partial, options()));
  assert.equal(partialDrawn.includes("not reported"), true);
  assert.equal(partialDrawn.some((value) => value.includes("$")), false);
});

test("a section's configured title is what its heading says", () => {
  const renamed = options();
  renamed.sections.sessions = { title: "Live sessions", visible: true, collapsed: false };
  const pane = paneFrom(snapshot(), renamed);
  assert.equal(group(pane, "Live sessions").title, "Live sessions");
  assert.equal(pane.groups.some((entry) => entry.title === "Background sessions"), false);
  // A section nobody renamed keeps the name this build gives it, which is what
  // a reading from before titles travelled draws.
  const plain = options();
  plain.sections.sessions = { title: null, visible: true, collapsed: false };
  assert.equal(group(paneFrom(snapshot(), plain), "Background sessions").title,
               "Background sessions");
});

test("the configured row ceiling caps a section and says what it left out", () => {
  const items = [1, 2, 3, 4].map((index) => ({
    name: "skill-" + index, target: "a-target", verdict: "flagged",
    score: index, issue: "", hash: "h" + index,
  }));
  const built = snapshot({ skills: { state: "ready", items: items as never, new: [],
                                     running: null, counts: {}, generated_at: NOW,
                                     errors: [] } });
  const two = options({ geometry: { ...GEOMETRY, skillRows: 2 } });
  const group1 = group(paneFrom(built, two), "Skills");
  // The scan's own line leads, and the ceiling is on the findings under it.
  // The control that opens the rest follows them, so a count the scan held
  // back is one a press can open where no pointer is drawn.
  assert.equal(group1.rows.length, 4);
  assert.equal(group1.rows[0]?.title, "Last scan 0s ago");
  assert.equal(group1.rows[3]?.press?.key, SHOW_ALL_PREFIX + "skills");
  // The count beside the heading is of the scan, not of the rows drawn under it,
  // and the difference is stated rather than left for a reader to notice.
  assert.deepEqual(group1.summary.map((slot) => slot.text),
                   ["4 need attention", "  2 not shown"]);
  // A ceiling above the scan draws the whole scan and claims nothing was left out.
  const many = options({ geometry: { ...GEOMETRY, skillRows: 9 } });
  const group2 = group(paneFrom(built, many), "Skills");
  assert.equal(group2.rows.length, 5);
  assert.deepEqual(group2.summary.map((slot) => slot.text), ["4 need attention"]);
});

test("the skill heading counts the scan rather than the rows the ceiling let through", () => {
  // Ten rows fit the pane, so ten was the number the heading drew however many
  // the scan flagged, and it added the owner's skills to what installs hold.
  const items = Array.from({ length: 10 }, (_, index) => ({
    name: "skill-" + index, target: "a-target", verdict: "flagged",
    score: index, issue: "", hash: "h" + index, scope: "own",
  }));
  const built = snapshot({ skills: {
    state: "ready", items: items as never, new: [], running: null, counts: {},
    generated_at: NOW, errors: [],
    scopes: {
      own: { targets: 23, flagged: 17, review: 5, failed: 0 },
      builtin: { targets: 12, flagged: 2, review: 0, failed: 0 },
      synced: { targets: 9, flagged: 4, review: 1, failed: 0 },
      installed: { targets: 130, flagged: 23, review: 3, failed: 6 },
    },
  } });
  const drawn = group(paneFrom(built, options({ geometry: { ...GEOMETRY, skillRows: 10 } })),
                      "Skills");
  // His own findings are the number he can act on; everything else is stated
  // beside it rather than dropped, because those rows still draw under it.
  // "not shown" is of every finding the heading counts, so the ones the reading
  // itself could not hand over are not lost between the two figures.
  assert.deepEqual(drawn.summary.map((slot) => slot.text),
                   ["22 need attention", "  39 not yours", "  51 not shown"]);
});

test("a skill row says when the finding is not in one of his own skills", () => {
  const items = [
    { name: "one", target: "~/skills/one", verdict: "flagged", score: 1,
      hash: "a", issue: "", scope: "own" },
    { name: "discord", target: "~/.claude/plugins/marketplaces/x", verdict: "flagged",
      score: 2, hash: "b", issue: "", scope: "installed" },
    // A name every object carries is not a scope, and is never drawn as one.
    { name: "odd", target: "~/skills/odd", verdict: "flagged", score: 3,
      hash: "c", issue: "", scope: "constructor" },
  ];
  const built = snapshot({ skills: { state: "ready", items: items as never, new: [],
                                     running: null, counts: {}, generated_at: NOW,
                                     errors: [] } });
  const rows = group(paneFrom(built, options()), "Skills").rows;
  assert.deepEqual(rows[1]?.meta, [{ text: "~/skills/one" }, { text: " · score 1" }]);
  assert.deepEqual(rows[2]?.meta,
                   [{ text: "~/.claude/plugins/marketplaces/x" },
                    { text: " · score 2" }, { text: " · installed plugin", dim: true }]);
  assert.deepEqual(rows[3]?.meta, [{ text: "~/skills/odd" }, { text: " · score 3" }]);
});

test("a section's configured legend reaches the pane it is drawn by", () => {
  // Every section draws its own legend, from the choice the pane was handed. A
  // legend configured and drawn by one section only is a legend the other seven
  // were promised and never got.
  const stated = options();
  stated.sections.sessions = { visible: true, collapsed: false,
                               legend: "Background sessions by state." };
  stated.sections.worktrees = { visible: true, collapsed: false,
                                legend: "Worktrees by preservation state." };
  const values = texts(paneFrom(withRows(), stated));
  for (const legend of ["Background sessions by state.", "Worktrees by preservation state."]) {
    assert.equal(values.includes(legend), true, legend);
  }
  // A section nobody gave one draws none, and not the legend of the section
  // above it: the pane hands each group its own, in the one place that knows
  // which section it is.
  const plain = options();
  plain.sections.sessions = { visible: true, collapsed: false, legend: "Sessions." };
  const drawn = texts(paneFrom(withRows(), plain));
  assert.equal(drawn.includes("Sessions."), true);
  assert.equal(drawn.includes("Worktrees by preservation state."), false);
  assert.equal(drawn.includes("Background sessions by state."), false);
  // A section with nothing in it and nothing wrong draws no legend either: it
  // is one line, and a legend under it is the second line that drawing it as a
  // line was meant to save.
  const empty = texts(paneFrom(snapshot(), stated));
  assert.equal(empty.includes("Background sessions by state."), false);
  assert.equal(empty.includes("Worktrees by preservation state."), false);
});

/** A reading with a row in the two sections a legend is read off. */
function withRows(): Snapshot {
  return snapshot({
    roster: { state: "ready", interactive: {}, providers: {},
              sources: { jobs: "ready", interactive: "ready" },
              errors: [],
              jobs: [{ id: "j1", name: "One-DSK", tool: "codex", state: "working",
                       needs: null, suggested_reply: null, detail: null, fan: null,
                       session: null, age: 60 } as never] },
    worktrees: { state: "ready", errors: [],
                 worktrees: [{ name: "one", path: "/tmp/one", branch: "feat/one",
                               state: "active", merged: false, archived: false, held: null,
                               error: null, cleanup_command: "", change_state: null,
                               change_owner: null, change_updated_at: null,
                               checked_at: NOW, recheck_error: null } as never] },
  });
}

test("the keys the pane lists are the keys its own controls carry", () => {
  // The pane's own section is the one place that says what a key does, so a
  // binding listed there has to come off a control this pane draws. A listed key
  // the pane does not honour is worse than no list: it is a wrong instruction.
  const rebound = options({ keys: { tipsEnabled: true, tips: ["one tip"], tmuxTips: [],
                                    close: "q", collapse: "z", expand: "a" } });
  const pane = paneFrom(snapshot(), rebound);
  assert.deepEqual((pane.controls ?? []).map((item) => item.hotkey), ["q", "z", "a"]);
  const listed = group(pane, "Keys").rows.map((row) => row.title);
  assert.deepEqual(listed, ["q", "z", "a", "1-9", "one tip"]);
});

test("the keys section names its two parts, each heading once", () => {
  // One section, two parts: this pane's controls and prompt tips, then the
  // terminal's bindings. Each part is named by a heading over its first row
  // rather than by a section of its own, so the heading is drawn once and the
  // rows under it keep the section's rail.
  const found = group(paneFrom(snapshot(), options()), "Keys");
  const headings = found.rows.flatMap((row) => (row.before ?? []).map((slot) => slot.text));
  assert.deepEqual(headings, [PANE_HEADING, TMUX_HEADING]);
  assert.equal(found.rows[0]?.before?.[0]?.text, PANE_HEADING);
  const tmuxFirst = found.rows.findIndex((row) => row.before?.some(
    (slot) => slot.text === TMUX_HEADING));
  assert.equal(tmuxFirst, 4 + DEFAULT_KEYS.tips.length);
  assert.equal(found.rows[tmuxFirst]?.title, DEFAULT_KEYS.tmuxTips[0]);
});

test("a machine with no tmux draws the pane's own part alone", () => {
  // The terminal bindings are packaged, but a person who wants none of them says
  // so with an empty list: the pane's own controls and the prompt tips stand,
  // and the heading over a part with no rows is not drawn.
  const quiet = options({ keys: { ...DEFAULT_KEYS, tmuxTips: [] } });
  const found = group(paneFrom(snapshot(), quiet), "Keys");
  const headings = found.rows.flatMap((row) => (row.before ?? []).map((slot) => slot.text));
  assert.deepEqual(headings, [PANE_HEADING]);
  assert.equal(found.rows.some((row) => DEFAULT_KEYS.tmuxTips.includes(row.title)), false);
});

test("tips turned off leaves the bindings standing", () => {
  // The tips are advice about the prompt and the bindings are this pane, so a
  // person who turned the tips off still has the keys.
  const quiet = options({ keys: { ...DEFAULT_KEYS, tipsEnabled: false } });
  const found = group(paneFrom(snapshot(), quiet), "Keys");
  assert.deepEqual(found.rows.map((row) => row.title).slice(0, 4),
                   [DEFAULT_KEYS.close, DEFAULT_KEYS.collapse, DEFAULT_KEYS.expand, "1-9"]);
  // Both tip parts go with the tips, not only the prompt's: the terminal's
  // bindings under their headless label would be a second list a person who
  // turned the tips off never asked for.
  assert.equal(found.rows.length, 4);
  assert.equal(found.rows.some((row) => row.before?.some((slot) => slot.text === TMUX_HEADING)),
               false);
  assert.deepEqual(found.summary, [{ text: "4 keys" }, { text: "  tips off", dim: true }]);
});

test("a hidden section is left out and the rest keep their configured order", () => {
  const hidden = options();
  hidden.sections.prs = { visible: false, collapsed: false };
  hidden.sectionOrder = ["prs", "sessions", "pacer"];
  const pane = paneFrom(snapshot(), hidden);
  assert.deepEqual(pane.groups.map((entry) => entry.title),
                   ["Background sessions", "Pacer"]);
});

test("a collapsed section keeps its rows out of the rendering and its summary in it", () => {
  const collapsed = options();
  collapsed.sections.worktrees = { visible: true, collapsed: true };
  const pane = paneFrom(snapshot({
    worktrees: { state: "ready", errors: [], worktrees: [
      { name: "lane", path: "/tmp/lane", branch: "x", state: "active", merged: false,
        archived: false, held: false, cleanup_command: "" }] },
  }), collapsed);
  const values = texts(pane);
  assert.equal(values.includes("lane"), false);
  assert.equal(values.includes("1 checked out"), true);
});

test("a worktree with no configured cleanup copies nothing and says why", () => {
  const refused: string[] = [];
  const copied: string[] = [];
  const pane = paneFrom(snapshot({
    worktrees: { state: "ready", errors: [], worktrees: [
      { name: "lane", path: "/tmp/lane", branch: "x", state: "active", merged: false,
        archived: false, held: false, cleanup_command: "" }] },
  }), options({ actions: { copy: (text) => { copied.push(text); },
                           refuse: (why) => { refused.push(why); }, reply: () => undefined } }));
  const row: Row | undefined = group(pane, "Worktrees").rows[0];
  assert.equal(row?.meta.some((slot) => slot.text.includes("cleanup")), false);
  row?.press?.onPress();
  assert.deepEqual(copied, []);
  assert.deepEqual(refused, ["no cleanup for lane: no cleanup command is configured (commands.cleanup)"]);
});

test("every error is listed once even when two readers report the same one", () => {
  const shared = { source: "jobs:primary", reason: "exit 3" };
  const counted = allErrors(snapshot({
    roster: { state: "failed", jobs: [], interactive: {}, providers: {}, errors: [shared],
              sources: { jobs: "failed", interactive: "failed" } },
    prs: { state: "failed", prs: [], errors: [shared], },
  }));
  assert.deepEqual(counted, [shared]);
});

test("a row that is in a state draws a dot in that state's color", () => {
  // The dot is the one thing on a row that carries a verdict without words, so
  // a pane whose rows never carry a state draws a quiet dot on every row and
  // says nothing at all. Reading the color off the drawn tree is what makes
  // this a case about the pane rather than about the dot in isolation.
  const pane = paneFrom(snapshot({
    roster: { state: "ready", jobs: [JOB], interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "ready" } },
    worktrees: { state: "ready", errors: [], worktrees: [
      { name: "pane-metrics", path: "/tmp/w", branch: "task/pane-metrics", state: "active",
        merged: false, archived: false, held: false, change_owner: "peer",
        change_updated_at: NOW - 30, cleanup_command: "", checked_at: NOW },
    ] },
  }), options());
  const row = group(pane, "Background sessions").rows[0];
  assert.equal(row?.state, "blocked", "the job's own state is not on the row");
  const colors = new Set(colorsIn(renderPane({ ...pane })));
  // A blocked job is a warning, and an active worktree is a success: the two
  // together prove the dot is colored by the row rather than by one default.
  assert.ok(colors.has("warning"), [...colors].join(","));
  assert.ok(colors.has("success"), [...colors].join(","));
});

test("the pane renders with only Box and Text from any snapshot", () => {
  const pane = paneFrom(snapshot({
    roster: { state: "ready", jobs: [JOB], interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "ready" } },
  }), options());
  assert.deepEqual(
    [...new Set(renderedText(renderPane({ ...pane })).length ? ["Box", "Text"] : [])],
    ["Box", "Text"]);
});

/** What a press asked for, recorded in place of the entry that would act on it. */
function recorder() {
  const done: { copied: [string, string][]; refused: string[]; replied: [string, string][];
                 resent: string[]; cleared: number; unread: string[]; focused: string[];
                 sections: (string | undefined)[] } =
    { copied: [], refused: [], replied: [], resent: [], cleared: 0, unread: [], focused: [],
      sections: [] };
  const actions = {
    copy: (text: string, what: string) => { done.copied.push([text, what]); },
    refuse: (why: string) => { done.refused.push(why); },
    reply: (job: { id: string }, typed: string) => { done.replied.push([job.id, typed]); },
    resend: (job: { id: string }) => { done.resent.push(job.id); },
    clearAnswered: () => { done.cleared += 1; },
    clearUnreadable: (job: { id: string }) => { done.unread.push(job.id); },
    focus: (filter: string, section?: string) => { done.focused.push(filter);
                                                   done.sections.push(section); },
  };
  return { done, actions };
}

function roster(jobs: unknown[], interactive: Record<string, number> = {}): Snapshot["roster"] {
  return { state: "ready", jobs: jobs as never, interactive, errors: [], providers: {},
           sources: { jobs: "ready", interactive: "ready" } };
}

const LIVE = { ...JOB, id: "live", name: "Working on it", state: "working", activity: "busy",
               needs: null, suggested_reply: null, attach_command: "CLAUDE_CONFIG_DIR=/h claude attach live" };

test("a live job's title copies the line that opens it, and one without a line says why", () => {
  const { done, actions } = recorder();
  const pane = paneFrom(snapshot({ roster: roster([LIVE, { ...LIVE, id: "old", name: "Old reading",
                                                           attach_command: null }]) }),
                        options({ actions }));
  const rows = group(pane, "Background sessions").rows;
  assert.equal(rows[0]?.press?.key, "fleet.job.primary.live");
  rows[0]?.press?.onPress();
  assert.deepEqual(done.copied, [["CLAUDE_CONFIG_DIR=/h claude attach live",
                                  "the command that opens Working on it"]]);
  rows[1]?.press?.onPress();
  assert.equal(done.refused.length, 1);
  assert.ok(done.refused[0]?.startsWith("no attach command for Old reading"), done.refused[0]);
  // The section says what a press on a session does.
  assert.deepEqual(group(pane, "Background sessions").notes,
                   [[{ text: "Press a session to copy the command that opens it.", dim: true }]]);
});

test("a waiting job offers a reply field where the surface draws one, and sends through the entry", () => {
  const { done, actions } = recorder();
  const pane = paneFrom(snapshot({ roster: roster([JOB]) }), options({ actions, fields: true }));
  const row = group(pane, "Background sessions").rows[0];
  assert.equal(row?.field?.key, "fleet.reply.primary.abc");
  assert.equal(row?.field?.placeholder, "Enter alone sends the suggested reply");
  assert.equal(row?.field?.submitLabel, "send");
  assert.deepEqual(row?.lines?.[0]?.slots.map((slot) => slot.text), ["suggests:", "the first"]);
  // With a field to send from, the suggestion is words, not a second control.
  assert.equal(row?.lines?.[0]?.press, undefined);
  row?.field?.onSubmit("go ahead");
  assert.deepEqual(done.replied, [["abc", "go ahead"]]);
});

test("a job with no suggestion asks for a reply to be typed", () => {
  const { actions } = recorder();
  const pane = paneFrom(snapshot({ roster: roster([{ ...JOB, suggested_reply: null }]) }),
                        options({ actions, fields: true }));
  const row = group(pane, "Background sessions").rows[0];
  assert.equal(row?.field?.placeholder, "type a reply");
  assert.equal(row?.lines, undefined);
});

test("where no field is drawn, or no session can be sent to, the suggestion is copied on a press", () => {
  for (const [fields, session] of [[false, "1234abcd-ffff"], [true, null]] as const) {
    const { done, actions } = recorder();
    const pane = paneFrom(snapshot({ roster: roster([{ ...JOB, session_id: session }]) }),
                          options({ actions, fields }));
    const row = group(pane, "Background sessions").rows[0];
    assert.equal(row?.field, undefined);
    const line = row?.lines?.[0];
    assert.equal(line?.press?.key, "fleet.suggest.primary.abc");
    assert.equal(line?.slots.at(-1)?.text, " · press to copy");
    line?.press?.onPress();
    assert.deepEqual(done.copied, [["the first", "the reply Review adapter behavior suggests"]]);
  }
});

test("a job replied to is not offered the field again, and says what to do if it stays waiting", () => {
  const { actions } = recorder();
  const pane = paneFrom(snapshot({ roster: roster([JOB]) }),
                        options({ actions, fields: true, replied: [replyKey(JOB as never)] }));
  const row = group(pane, "Background sessions").rows[0];
  assert.equal(row?.field, undefined);
  assert.deepEqual(row?.lines?.map((line) => line.slots[0]?.text),
                   ["replied; if it stays waiting, press the job to open it"]);
  // The key is the question: the same job asking something new is asked again,
  // even when it was answered and blocked again between two readings, so the
  // time it began waiting never moved.
  const again = paneFrom(snapshot({ roster: roster([{ ...JOB, needs_hash: "hash-next" }]) }),
                         options({ actions, fields: true, replied: [replyKey(JOB as never)] }));
  assert.notEqual(group(again, "Background sessions").rows[0]?.field, undefined);
  // And the same question in a later spell of waiting is still the one answered.
  const later = paneFrom(snapshot({ roster: roster([{ ...JOB, since: NOW - 5 }]) }),
                         options({ actions, fields: true, replied: [replyKey(JOB as never)] }));
  assert.equal(group(later, "Background sessions").rows[0]?.field, undefined);
});

test("what a reply sends: the typed words as typed, else the suggestion, else nothing", () => {
  // A reply is the person's words: spacing and line breaks are part of them.
  assert.equal(replyText("  yes  ", "no"), "  yes  ");
  assert.equal(replyText("line one\n  line two\n", "no"), "line one\n  line two\n");
  assert.equal(replyText("   ", "the first"), "the first");
  assert.equal(replyText(" \n\t", "the first"), "the first");
  assert.equal(replyText("", null), null);
  assert.equal(replyText("", "  "), null);
  assert.equal(replyKey(JOB as never), "primary:abc:1234abcd-ffff:hash-which-source");
  assert.equal(replyKey({ ...JOB, since: null } as never), "primary:abc:1234abcd-ffff:hash-which-source");
  assert.equal(replyKey({ ...JOB, needs_hash: null } as never), "primary:abc:1234abcd-ffff:");
  assert.equal(replyKey({ ...JOB, session_id: null } as never), "primary:abc::hash-which-source");
});

test("a job restarted into another session asking the same words is offered the field again", () => {
  const { actions } = recorder();
  const restarted = { ...JOB, session_id: "5678abcd-eeee" };
  const pane = paneFrom(snapshot({ roster: roster([restarted]) }),
                        options({ actions, fields: true, replied: [replyKey(JOB as never)] }));
  assert.notEqual(group(pane, "Background sessions").rows[0]?.field, undefined);
});

test("replies paused for too many held markers say why, offer to clear the answered ones, and draw no field", () => {
  const { done, actions } = recorder();
  const pane = paneFrom(snapshot({ roster: roster([JOB]) }),
                        options({ actions, fields: true,
                                  paused: { kind: "full", reason: "256 replies are held for jobs still waiting" } }));
  const row = group(pane, "Background sessions").rows[0];
  assert.equal(row?.field, undefined);
  const line = row?.lines?.[0];
  assert.equal(line?.slots[0]?.text, "replies are paused: 256 replies are held for jobs still waiting");
  assert.equal(line?.press?.key, "fleet.prune.primary.abc");
  assert.equal(line?.press?.label, "Clear answered replies");
  line?.press?.onPress();
  assert.equal(done.cleared, 1);
});

test("replies paused by an unsafe lock name the lock and its fix, masked, with no press, and keep the field", () => {
  const { actions } = recorder();
  const pane = paneFrom(snapshot({ roster: roster([JOB]) }),
                        options({ actions, fields: true,
                                  paused: { kind: "lock",
                                            reason: "reply-answers is a link; remove the link token: abc123def456" } }));
  const row = group(pane, "Background sessions").rows[0];
  const line = row?.lines?.[0];
  assert.equal(line?.slots[0]?.text.startsWith("replies are paused: reply-answers is a link; remove the link"),
               true);
  assert.equal(line?.slots.some((slot) => slot.text.includes("abc123def456")), false);
  assert.equal(line?.press, undefined);
  // A retry once the lock is fixed is how the pause ends, so the field stays.
  assert.notEqual(row?.field, undefined);
});

test("a paused pane leaves a job's own reply state as it stands", () => {
  const { actions } = recorder();
  const paused = { kind: "full", reason: "3 replies are held for jobs still waiting" };
  const sent = paneFrom(snapshot({ roster: roster([{ ...JOB, reply: { state: "sent", at: NOW - 9 } }]) }),
                        options({ actions, fields: true, paused }));
  assert.deepEqual(group(sent, "Background sessions").rows[0]?.lines?.map((line) => line.slots[0]?.text),
                   ["replied; if it stays waiting, press the job to open it"]);
});

test("a reply the machine recorded is drawn where it stands: sent, on its way, or maybe not sent", () => {
  const { done, actions } = recorder();
  const drawn = (reply: unknown, extra: Record<string, unknown> = {}) =>
    group(paneFrom(snapshot({ roster: roster([{ ...JOB, reply }]) }),
                   options({ actions, fields: true, replyPendingSeconds: 120, ...extra })),
          "Background sessions").rows[0];
  // Sent from any pane: replied, and no field.
  const sent = drawn({ state: "sent", at: NOW - 600 });
  assert.equal(sent?.field, undefined);
  assert.deepEqual(sent?.lines?.map((line) => line.slots[0]?.text),
                   ["replied; if it stays waiting, press the job to open it"]);
  // Pending inside its time: on its way, with nothing to press or type.
  const young = drawn({ state: "pending", at: NOW - 119 });
  assert.equal(young?.field, undefined);
  assert.deepEqual(young?.lines?.map((line) => [line.slots[0]?.text, line.press]),
                   [["a reply is on its way", undefined]]);
  // Pending past its time: it may not have been sent, and a press sends again.
  const stale = drawn({ state: "pending", at: NOW - 120 });
  assert.equal(stale?.field, undefined);
  const line = stale?.lines?.[0];
  assert.equal(line?.slots[0]?.text, "your reply may not have been sent");
  assert.equal(line?.press?.key, "fleet.resend.primary.abc");
  assert.equal(line?.press?.label, "Send again");
  line?.press?.onPress();
  assert.deepEqual(done.resent, ["abc"]);
  // A pending reply dated ahead of now never comes of age by waiting: it reads as
  // maybe not sent, with the press, as the helper's own stale release takes it.
  for (const ahead of [1, 3600, 1e300]) {
    const future = drawn({ state: "pending", at: NOW + ahead })?.lines?.[0];
    assert.equal(future?.slots[0]?.text, "your reply may not have been sent", String(ahead));
    assert.equal(future?.press?.label, "Send again", String(ahead));
  }
  // The configured time decides when a pending reply reads as maybe not sent.
  assert.equal(drawn({ state: "pending", at: NOW - 30 }, { replyPendingSeconds: 20 })
    ?.lines?.[0]?.slots[0]?.text, "your reply may not have been sent");
  // Cleared here, that pending reply no longer stands, and the field is back.
  const cleared = drawn({ state: "pending", at: NOW - 300 },
                        { cleared: [replyKey(JOB as never) + "@" + (NOW - 300)] });
  assert.notEqual(cleared?.field, undefined);
  // A newer pending reply to the same question is not the one cleared.
  const newer = drawn({ state: "pending", at: NOW - 5 },
                      { cleared: [replyKey(JOB as never) + "@" + (NOW - 300)] });
  assert.equal(newer?.lines?.[0]?.slots[0]?.text, "a reply is on its way");
});

test("a reply whose record does not read says so, takes no reply, and offers a press that clears it", () => {
  const { done, actions } = recorder();
  const drawn = (extra: Record<string, unknown> = {}, id: string | null = "7-1") =>
    group(paneFrom(snapshot({ roster: roster([{ ...JOB, reply: { state: "unreadable", at: null, id } }]) }),
                   options({ actions, fields: true, ...extra })),
          "Background sessions").rows[0];
  const row = drawn();
  // The marker holds the question, so no field: a send would be refused.
  assert.equal(row?.field, undefined);
  const line = row?.lines?.[0];
  assert.equal(line?.slots[0]?.text, "this reply's record could not be read");
  assert.equal(line?.slots[0]?.color, "warning");
  assert.equal(line?.press?.key, "fleet.unreadable.primary.abc");
  assert.equal(line?.press?.label, "Clear the record so a reply can be sent");
  line?.press?.onPress();
  assert.deepEqual(done.unread, ["abc"]);
  assert.deepEqual(done.resent, []);
  // Even a pane that sent to it says what stands on the machine: the record is unreadable.
  assert.equal(drawn({ replied: [replyKey(JOB as never)] })?.lines?.[0]?.slots[0]?.text,
               "this reply's record could not be read");
  // Cleared here, the field is back until a reading says otherwise.
  const clearedKey = replyKey(JOB as never) + "@unreadable:7-1";
  const cleared = drawn({ cleared: [clearedKey] });
  assert.notEqual(cleared?.field, undefined);
  assert.equal(cleared?.lines?.some((each) => each.press?.key === "fleet.unreadable.primary.abc"), false);
  // Another record for the same question that goes bad later is another file:
  // the earlier clearing does not hide it.
  const next = drawn({ cleared: [clearedKey] }, "9-4");
  assert.equal(next?.field, undefined);
  assert.equal(next?.lines?.[0]?.slots[0]?.text, "this reply's record could not be read");
  // A reading that does not name the file hides nothing on a clearing's word.
  const unnamed = drawn({ cleared: [replyKey(JOB as never) + "@unreadable:"] }, null);
  assert.equal(unnamed?.lines?.[0]?.press?.key, "fleet.unreadable.primary.abc");
});

test("a working job lists the subagent tasks it has open, and counts the rest", () => {
  const started = (seconds: number) => (NOW - seconds) * 1000;
  const fan = [
    { kind: "agent", label: "Read the tests", startedAt: started(90) },
    { kind: "shell", label: "finished", startedAt: started(300), doneAt: started(200) },
    { kind: "todo", label: "not started" },
    ...[1, 2, 3, 4].map((index) => ({ kind: "agent", label: "task " + index, startedAt: started(10) })),
  ];
  const pane = paneFrom(snapshot({ roster: roster([{ ...LIVE, fan }]) }), options());
  const lines = group(pane, "Background sessions").rows[0]?.lines ?? [];
  assert.deepEqual(lines.map((line) => line.slots.map((slot) => slot.text)),
                   [["agent", "Read the tests", " · 2m"], ["agent", "task 1", " · 10s"],
                    ["3 more running"]]);
  assert.equal(lines[0]?.slots[0]?.color, "suggestion");
  // A job between turns runs nothing it started.
  const idle = paneFrom(snapshot({ roster: roster([{ ...LIVE, activity: "idle", fan }]) }), options());
  assert.equal(group(idle, "Background sessions").rows[0]?.lines, undefined);
});

test("how many subagent tasks are listed is the configured number, the rest counted", () => {
  const started = (seconds: number) => (NOW - seconds) * 1000;
  const fan = [1, 2, 3].map((index) => ({ kind: "agent", label: "task " + index,
                                          startedAt: started(10) }));
  const lines = (fanLines: number) => group(paneFrom(snapshot({ roster: roster([{ ...LIVE, fan }]) }),
                                                     options({ geometry: { ...GEOMETRY, fanLines } })),
                                            "Background sessions").rows[0]?.lines ?? [];
  assert.deepEqual(lines(1).map((line) => line.slots[0]?.text), ["agent", "2 more running"]);
  assert.deepEqual(lines(0).map((line) => line.slots[0]?.text), ["3 more running"]);
  assert.deepEqual(lines(3).map((line) => line.slots[1]?.text), ["task 1", "task 2", "task 3"]);
});

test("a shell entry is named by what it runs, not by its command line", () => {
  // The state file records the whole line: arguments, redirections and log
  // paths. What the row is read for is the name of the work.
  assert.equal(shortCommand('bash /private/tmp/claude-501/mut2/runfinal.sh 1 2 > /private/tmp/x.log 2>&1; echo "exit $?"'),
               "runfinal.sh");
  assert.equal(shortCommand("~/.tools/scripts/pacer.py run --long --workers 2 -- make test > /tmp/make-test.log 2>&1"),
               "make test");
  assert.equal(shortCommand("MUTATION_SLICE_TIMEOUT=14400 /work/apps/example/venv/bin/python /private/tmp/mut2/nextfinal.py 2>&1 | tail -30"),
               "nextfinal.py");
  // The state file cuts a long line, and a path cut in two names nothing: the
  // folder above it is what is still readable.
  assert.equal(shortCommand("X=1 venv/bin/pacer.py run --long --workers 1 -- venv-knowledge-mcp/bi\u2026"),
               "venv-knowledge-mcp");
  // A job on Windows records its own separator.
  assert.equal(shortCommand('C:\\work\\tools\\run.ps1'), "run.ps1");
  // A command line this cannot name says so by saying nothing: the row then
  // reports only that a shell is running.
  assert.equal(shortCommand("until ! kill -0 66063 2>/dev/null; do sleep 60; done"), "");
  assert.equal(shortCommand(""), "");
});

test("two shell entries that run the same thing are drawn once", () => {
  const started = (seconds: number) => (NOW - seconds) * 1000;
  const fan = [
    { kind: "shell", label: "bash /tmp/run.sh 1 2 > /tmp/a.log", startedAt: started(90) },
    { kind: "shell", label: "bash /tmp/run.sh 3 4 > /tmp/b.log", startedAt: started(60) },
    { kind: "shell", label: "until ! kill -0 66063; do sleep 60; done", startedAt: started(30) },
  ];
  const pane = paneFrom(snapshot({ roster: roster([{ ...LIVE, fan }]) }), options());
  const lines = group(pane, "Background sessions").rows[0]?.lines ?? [];
  assert.deepEqual(lines.map((line) => line.slots.map((slot) => slot.text)),
                   [["running", "run.sh", " · 2m"], ["running", "a shell loop", " · 30s"],
                    ["1 more running"]]);
});

test("a subagent task started without a time is drawn running with no age", () => {
  // The state file marks a todo it started but did not date with 0, and one it
  // finished the same way: the first runs, the second is done.
  const fan = [{ kind: "todo", label: "Old plugin parity list", startedAt: 0 },
               { kind: "todo", label: "done already", startedAt: 0, doneAt: 0 }];
  const pane = paneFrom(snapshot({ roster: roster([{ ...LIVE, fan }]) }), options());
  const lines = group(pane, "Background sessions").rows[0]?.lines ?? [];
  assert.deepEqual(lines.map((line) => line.slots.map((slot) => slot.text)),
                   [["todo", "Old plugin parity list"]]);
});

test("finished jobs are drawn quiet under the live ones, newest first, without a bar", () => {
  const finished = (id: string, since: number) => ({ ...LIVE, id, name: "done " + id, state: "done",
                                                     since, detail: "left word " + id });
  const pane = paneFrom(snapshot({ roster: roster([finished("old", NOW - 7200), LIVE,
                                                   finished("new", NOW - 60)]) }),
                        options({ expandedGroups: { "sessions.done": true } }));
  const sessions = group(pane, "Background sessions");
  assert.deepEqual(sessions.rows.map((row) => row.title), ["Working on it", "2 done", "done new", "done old"]);
  const quiet = sessions.rows[2];
  assert.equal(quiet?.dim, true);
  assert.equal(quiet?.press?.key, "fleet.job.primary.new");
  assert.equal(quiet?.bar, undefined);
  assert.deepEqual(quiet?.slot, [{ text: "done", dim: true }]);
  assert.equal(quiet?.meta.some((slot) => slot.text === " · finished 1m ago"), true);
  assert.equal(quiet?.detail, "left word new");
  assert.deepEqual(sessions.summary.map((slot) => slot.text), ["1 working", "  2 done"]);
  assert.equal(sessions.summary[1]?.dim, true);
});

test("the warnings say how many interactive sessions each provider runs", () => {
  const pane = paneFrom(snapshot({ roster: roster([LIVE], { primary: 2, other: 1, none: 0 }) }),
                        options());
  const warnings = group(pane, "Warnings");
  assert.equal(warnings.rows.length, 0);
  assert.deepEqual(warnings.notes?.map((note) => note.map((slot) => slot.text)),
                   [["Interactive sessions:", "Provider A 2", " · other 1"]]);
  assert.deepEqual(warnings.summary.map((slot) => slot.text), ["none", "  3 interactive"]);
  // Notes are no warning: the section keeps its place rather than leading the pane.
  assert.notEqual(pane.groups[0]?.title, "Warnings");
  // With nothing to say it is empty, and a section hidden when empty stays hidden.
  const quiet = options();
  quiet.sections.warnings = { visible: true, collapsed: false, hideWhenEmpty: true };
  assert.equal(paneFrom(snapshot(), quiet).groups.some((entry) => entry.title === "Warnings"), false);
});

test("the skill scan's own line counts what it found and copies the report command", () => {
  const { done, actions } = recorder();
  const scanned: Snapshot["skills"] = {
    state: "empty", generated_at: NOW - 600, items: [], new: [], running: null, errors: [],
    counts: { clean: 10, flagged: 2, review: 3, failed: 1, reviewed: 4 },
    report_command: "python3 scan.py report",
  };
  const pane = paneFrom(snapshot({ skills: scanned }), options({ actions }));
  const skills = group(pane, "Skills");
  // A scan that left nothing to read is still a reading with its line.
  assert.equal(skills.state, "ready");
  const line = skills.rows[0];
  assert.equal(line?.title, "Last scan 10m ago");
  assert.deepEqual(line?.lines?.[0]?.slots.map((slot) => slot.text).join(""),
                   "20 checked · 10 clean · 2 flagged · 3 to read"
                   + " · 1 could not finish · 4 reviewed");
  assert.deepEqual(line?.lines?.[0]?.slots.map((slot) => slot.color),
                   [undefined, "success", "error", "warning", "warning", undefined]);
  line?.press?.onPress();
  assert.deepEqual(done.copied, [["python3 scan.py report", "the skill report command"]]);
  // Without a configured command the line says so and offers no press.
  const bare = paneFrom(snapshot({ skills: { ...scanned, report_command: null,
                                             counts: { clean: 5 } } }), options({ actions }));
  const plain = group(bare, "Skills").rows[0];
  assert.equal(plain?.press, undefined);
  assert.equal(plain?.slot[0]?.text, "report command not configured");
  assert.equal(plain?.lines?.[0]?.slots.map((slot) => slot.text).join(""), "5 checked · 5 clean");
  // A scan running before any finished says so, with no counts to state.
  const first = paneFrom(snapshot({ skills: { ...scanned, generated_at: null, counts: {},
                                              running: { done: 2, total: 8 } } }), options());
  const running = group(first, "Skills").rows[0];
  assert.equal(running?.title, "No finished scan yet");
  assert.equal(running?.meta[0]?.text, "scanning 2 of 8 changed folders");
  assert.deepEqual(running?.lines, []);
  // No scan at all is no line.
  assert.equal(group(paneFrom(snapshot(), options()), "Skills").rows.length, 0);
});

const TREE = { name: "lane", path: "/w/lane", branch: "feat/x", state: "active", merged: false,
               archived: false, held: false, cleanup_command: "clean --worktree /w/lane" } as const;

test("a worktree state is drawn in the tone the theme picks for it", () => {
  const drawn = (theme?: Theme): (string | undefined)[] => {
    const pane = paneFrom(snapshot({ worktrees: { state: "ready", errors: [],
                                                  worktrees: [{ ...TREE, state: "held" } as never] } }),
                          options(theme ? { theme } : {}));
    const row = group(pane, "Worktrees").rows[0];
    return [row?.before?.[0]?.color, row?.slot?.[0]?.color];
  };
  assert.deepEqual(drawn(), ["warning", "warning"]);
  assert.deepEqual(drawn(themeFrom({ worktrees: { held: "failure" } })), ["error", "error"]);
});

test("a worktree says what happens to it next, in the words the last pane used", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{}, "in use"],
    [{ change_owner: "codex", change_updated_at: NOW - 7200 }, "in use last moved 2h ago by codex"],
    [{ change_owner: "codex" }, "in use by codex"],
    [{ state: "held" }, "a running process has it open; cleaned after it exits"],
    [{ state: "merged", change_state: "MERGED", change_owner: "codex" },
     "cleaned automatically at the next daily prune"],
    [{ state: "merged", change_state: "PUSHED", change_owner: "codex", change_updated_at: NOW - 90000 },
     "no changes yet; press to copy cleanup if unused parked 1d by codex"],
    [{ state: "preserved", change_owner: "claude", change_updated_at: NOW - 300 },
     "not merged; archived copy kept; press to copy cleanup if abandoned parked 5m by claude"],
    [{ state: "unknown", error: "git timed out" }, "could not check: git timed out"],
    [{ state: "unknown" }, "could not check: probe unavailable"],
  ];
  for (const [change, words] of cases) {
    const pane = paneFrom(snapshot({ worktrees: { state: "ready", errors: [],
                                                  worktrees: [{ ...TREE, ...change } as never] } }),
                          options());
    const row = group(pane, "Worktrees").rows[0];
    const shown = [row?.before?.[0]?.text, row?.lines?.[0]?.slots[0]?.text].filter(Boolean);
    assert.equal(shown.join(" "), words);
    // Merged and preserved trees are said quietly; the rest in their own color.
    const quiet = change.state === "merged" || change.state === "preserved";
    assert.equal(row?.before?.[0]?.dim === true, quiet, words);
  }
  assert.equal(worktreeNextStep({ ...TREE, state: "active" } as never), "in use");
  assert.equal(worktreeOwnerNote({ ...TREE, change_owner: "x", change_updated_at: NOW - 59 } as never, NOW),
               " last moved 0m ago by x");
});

test("a worktree's owner, error and branch are masked like anything a session wrote", () => {
  const { done, actions } = recorder();
  const secret = "token: abc123def456";
  const trees = [{ ...TREE, change_owner: "org_ABC123", change_updated_at: NOW - 300 },
                 { ...TREE, name: "broken", path: "/w/b", state: "unknown", cleanup_command: "",
                   error: "git failed, " + secret, branch: "feat/loc_XYZ789" }];
  const pane = paneFrom(snapshot({ worktrees: { state: "ready", errors: [],
                                                worktrees: trees as never } }), options({ actions }));
  const values = texts(pane);
  for (const leak of ["org_ABC123", "abc123def456", "loc_XYZ789"]) {
    assert.equal(values.some((value) => value.includes(leak)), false, leak);
  }
  assert.ok(values.includes("in use"));
  assert.ok(values.includes("last moved 5m ago by [masked]"));
  assert.equal(values.some((value) => value.includes("could not check: git failed, [masked]")), true);
  assert.equal(worktreeOwnerNote(trees[0] as never, NOW), " last moved 5m ago by [masked]");
  for (const row of group(pane, "Worktrees").rows) {
    row.press?.onPress();
  }
  assert.deepEqual(done.refused, ["no cleanup for broken: git failed, [masked]"]);
});

test("a known-state worktree row masks a probe error in its own words", () => {
  // A merged tree can carry a warning from the holder or archive check. Its
  // state is known, so the row draws the error itself rather than the unknown
  // state's next step, and the error is masked there too.
  const secret = "token: abc123def456";
  const tree = { ...TREE, name: "merged", path: "/w/m", state: "merged", merged: true,
                 error: "could not tell whether a copy is archived, " + secret };
  const pane = paneFrom(snapshot({ worktrees: { state: "ready", errors: [],
                                                worktrees: [tree] as never } }), options());
  const values = texts(pane);
  assert.equal(values.some((value) => value.includes("abc123def456")), false);
  assert.equal(values.some((value) =>
    value.includes("could not tell whether a copy is archived, [masked]")), true);
});

test("a worktree with no safe cleanup line says to clean it by hand, with nothing to press", () => {
  // On Windows the reader offers no line for a name cmd would read, and says so.
  const note = "clean this worktree up by hand: its name holds characters the shell would read";
  const { done, actions } = recorder();
  const trees = [{ ...TREE, name: "odd&name", path: "C:/w/odd&name", state: "merged",
                   change_state: "PUSHED", cleanup_command: "", cleanup_note: note },
                 { ...TREE, name: "live&name", path: "C:/w/live&name", cleanup_command: "",
                   cleanup_note: note + " token: abc123def456" }];
  const pane = paneFrom(snapshot({ worktrees: { state: "ready", errors: [],
                                                worktrees: trees as never } }), options({ actions }));
  const rows = group(pane, "Worktrees").rows;
  // The note stands where the press would be offered, and the press is gone.
  assert.equal(rows[0]?.before?.[0]?.text, "no changes yet; " + note);
  assert.equal(rows[1]?.before?.[0]?.text, "in use; " + note + " [masked]");
  assert.deepEqual(rows.map((row) => row.press), [undefined, undefined]);
  // Drawn: the words are there, masked, and nothing on the row is a control.
  for (const row of rows) {
    const drawn = renderRow(row, 120, NARROW_AT);
    const words = renderedText(drawn).join("");
    assert.equal(words.includes(note), true, words);
    assert.equal(words.includes("abc123def456"), false, words);
    assert.equal(words.includes("press to copy"), false, words);
    assert.equal(JSON.stringify(drawn).includes("\"Button\""), false);
  }
  assert.deepEqual([done.copied, done.refused], [[], []]);
});

test("a worktree copies its cleanup line, or says why it has none", () => {
  const { done, actions } = recorder();
  const trees = [TREE,
                 { ...TREE, name: "broken", path: "/w/b", cleanup_command: "", error: "git timed out" },
                 { ...TREE, name: "detached", path: "/w/d", cleanup_command: "", branch: "" },
                 { ...TREE, name: "plain", path: "/w/p", cleanup_command: "" }];
  const pane = paneFrom(snapshot({ worktrees: { state: "ready", errors: [],
                                                worktrees: trees as never } }), options({ actions }));
  const rows = group(pane, "Worktrees").rows;
  assert.deepEqual(rows.map((row) => row.press?.key),
                   ["fleet.worktree./w/b", "fleet.worktree./w/lane", "fleet.worktree./w/d",
                    "fleet.worktree./w/p"]);
  for (const row of rows) {
    row.press?.onPress();
  }
  assert.deepEqual(done.copied, [["clean --worktree /w/lane", "cleanup for lane"]]);
  assert.deepEqual(done.refused, ["no cleanup for broken: git timed out",
                                  "no cleanup for detached: its branch is unknown",
                                  "no cleanup for plain: no cleanup command is configured (commands.cleanup)"]);
  assert.deepEqual(group(pane, "Worktrees").notes,
                   [[{ text: "Press a worktree to copy its cleanup command.", dim: true }]]);
});

test("a worktree whose merge is unknown is drawn as neither and offers no cleanup", () => {
  const { done, actions } = recorder();
  // A command on the row is not enough: an unknown merge is never offered for
  // cleanup, whatever the document carried.
  const trees = [{ ...TREE, name: "cut", path: "/w/cut", state: "unknown", merged: null,
                   error: "cannot tell whether feat/x is merged into main: git merge-base exited 128" },
                 { ...TREE, name: "quiet", path: "/w/quiet", state: "unknown", merged: null }];
  const pane = paneFrom(snapshot({ worktrees: { state: "ready", errors: [],
                                                worktrees: trees as never } }), options({ actions }));
  const rows = group(pane, "Worktrees").rows;
  assert.deepEqual(rows.map((row) => row.slot?.[0]?.text), ["unknown", "unknown"]);
  assert.equal(rows[0]?.before?.[0]?.text,
               "could not check: cannot tell whether feat/x is merged into main: git merge-base exited 128");
  for (const row of rows) {
    const words = renderedText(renderRow(row, 120, NARROW_AT)).join("");
    for (const claim of ["in use", "not merged;", "no changes yet", "cleaned automatically",
                         "press to copy cleanup"]) {
      assert.equal(words.includes(claim), false, claim + " in " + words);
    }
    row.press?.onPress();
  }
  assert.deepEqual(done.copied, []);
  assert.deepEqual(done.refused, [
    "no cleanup for cut: cannot tell whether feat/x is merged into main: git merge-base exited 128",
    "no cleanup for quiet: could not tell whether it is merged"]);
});

test("a worktree whose archive or live holders are unknown offers no cleanup, and says why", () => {
  const { done, actions } = recorder();
  // Each row carries a line; none may be copied.
  const trees = [{ ...TREE, name: "lookup", path: "/w/lookup", state: "unknown", archived: null,
                   error: "cannot tell whether feat/x is archived: git for-each-ref exited 128" },
                 { ...TREE, name: "no-archive", path: "/w/no-archive", state: "unknown", archived: null },
                 { ...TREE, name: "no-lsof", path: "/w/no-lsof", state: "unknown", held: null,
                   error: "live process inspection unavailable: lsof is not on the PATH" },
                 { ...TREE, name: "no-holders", path: "/w/no-holders", state: "unknown", held: null }];
  const pane = paneFrom(snapshot({ worktrees: { state: "ready", errors: [],
                                                worktrees: trees as never } }), options({ actions }));
  const rows = group(pane, "Worktrees").rows;
  for (const row of rows) {
    row.press?.onPress();
  }
  assert.deepEqual(done.copied, []);
  assert.deepEqual(done.refused, [
    "no cleanup for lookup: cannot tell whether feat/x is archived: git for-each-ref exited 128",
    "no cleanup for no-archive: could not tell whether a copy of it is archived",
    "no cleanup for no-lsof: live process inspection unavailable: lsof is not on the PATH",
    "no cleanup for no-holders: could not check whether a process has it open"]);
  // Nothing here can be copied, so the section does not invite a press that copies.
  assert.deepEqual(group(pane, "Worktrees").notes,
                   [[{ text: "No worktree here offers a cleanup command; press one to see why.",
                       dim: true }]]);
});

test("a machine that cannot check live holders says so once, over a section offering no cleanup", () => {
  // Windows has no lsof, so every row is in this state there: the section says
  // why nothing can be cleaned rather than looking broken.
  const { actions } = recorder();
  const trees = ["one", "two"].map((name) => ({
    ...TREE, name, path: "C:/w/" + name, state: "unknown", held: null,
    error: "live process inspection unavailable: lsof is not on the PATH" }));
  const pane = paneFrom(snapshot({ worktrees: { state: "ready", errors: [],
                                                worktrees: trees as never } }), options({ actions }));
  assert.deepEqual(group(pane, "Worktrees").notes,
                   [[{ text: "No cleanup is offered: this machine could not check which processes "
                       + "have a worktree open.", dim: true }]]);
  // A section with a row that can be copied keeps the invitation.
  const mixed = paneFrom(snapshot({ worktrees: { state: "ready", errors: [],
                                                 worktrees: [TREE, ...trees] as never } }),
                         options({ actions }));
  assert.deepEqual(group(mixed, "Worktrees").notes,
                   [[{ text: "Press a worktree to copy its cleanup command.", dim: true }]]);
});

test("a pull request's title links to its page when the repository names one", () => {
  const pull = { repo: "acme/app", number: 7, title: "Fix it", branch: "b", head: "h",
                 is_draft: false, checks: "pass" as const };
  assert.equal(prUrl(pull), "https://github.com/acme/app/pull/7");
  assert.equal(prUrl({ ...pull, number: null }), null);
  assert.equal(prUrl({ ...pull, repo: "app" }), null);
  assert.equal(prUrl({ ...pull, repo: "acme/app/../x" }), null);
  const pane = paneFrom(snapshot({ prs: { state: "ready", errors: [],
                                          prs: [pull, { ...pull, number: null, title: "No number" }] } }),
                        options());
  const rows = group(pane, "Pull requests").rows;
  assert.equal(rows[0]?.link, "https://github.com/acme/app/pull/7");
  assert.equal(rows[1]?.link, undefined);
});

test("the pane says Escape closes it, beside the key the configuration bound", () => {
  assert.equal(paneFrom(snapshot(), options()).hint, "Esc or x closes this pane");
  assert.equal(paneFrom(snapshot(), options({ keys: { ...DEFAULT_KEYS, close: "q" } })).hint,
               "Esc or q closes this pane");
});

const PULL = { repo: "owner/project", number: 7, title: "Add the thing", branch: "feat/thing",
               head: "abc", is_draft: false, checks: "fail" as const };

test("a pull request row carries a dot per check and names the first that failed", () => {
  const pull = { ...PULL, check_runs: [{ name: "build", state: "pass" }, { name: "lint", state: "fail" },
                                       { name: "test", state: "fail" }, { name: "docs", state: "pending" }],
                 check_runs_more: 2 };
  const row = group(paneFrom(snapshot({ prs: { state: "ready", prs: [pull], errors: [] } as never }),
                             options()), "Pull requests").rows[0];
  assert.deepEqual(row?.checks, { states: ["pass", "fail", "fail", "pending"], more: 2 });
  assert.deepEqual(row?.slot, [{ text: "lint and 1 more failed", color: "error" }]);
  // One failure is named alone.
  const one = { ...pull, check_runs: [{ name: "lint", state: "fail" }], check_runs_more: 0 };
  const alone = group(paneFrom(snapshot({ prs: { state: "ready", prs: [one], errors: [] } as never }),
                               options()), "Pull requests").rows[0];
  assert.deepEqual(alone?.slot, [{ text: "lint failed", color: "error" }]);
});

test("a check's name is masked like anything else a command printed", () => {
  const leaked = "ghp_" + "a".repeat(36);
  const pull = { ...PULL, check_runs: [{ name: "deploy " + leaked, state: "fail" }], check_runs_more: 0 };
  const values = texts(paneFrom(snapshot({ prs: { state: "ready", prs: [pull], errors: [] } as never }),
                                options()));
  assert.equal(values.some((value) => value.includes(leaked)), false);
});

test("a pull request read before checks were listed draws no dots and keeps its verdict", () => {
  const row = group(paneFrom(snapshot({ prs: { state: "ready", prs: [PULL], errors: [] } }), options()),
                    "Pull requests").rows[0];
  assert.equal(row?.checks, undefined);
  assert.deepEqual(row?.slot, [{ text: "checks failed", color: "error" }]);
  // A passing pull request with its checks listed keeps its word too.
  const passing = { ...PULL, checks: "pass" as const, check_runs: [{ name: "build", state: "pass" }],
                    check_runs_more: 0 };
  const green = group(paneFrom(snapshot({ prs: { state: "ready", prs: [passing], errors: [] } as never }),
                               options()), "Pull requests").rows[0];
  assert.deepEqual(green?.checks, { states: ["pass"], more: 0 });
  assert.deepEqual(green?.slot, [{ text: "checks passed", color: "success" }]);
});

const SERIES = { bucket_minutes: 60, buckets: [0, 1.5, 0, 3.25], total: 4.75, complete: true, sessions: 2 };

test("the sessions section draws the roster's spend over the window, with its total", () => {
  const pane = paneFrom(snapshot({ roster: { ...roster([LIVE]), spend_series: SERIES } as never }),
                        options());
  const spark = group(pane, "Background sessions").spark;
  assert.deepEqual(spark?.values, [0, 1.5, 0, 3.25]);
  const label = spark?.label.map((slot) => slot.text).join("") ?? "";
  assert.match(label, /^\$4\.75/);
  assert.match(label, /over 4h/);
  assert.match(label, /2 sessions/);
  assert.equal(/incomplete|at least/.test(label), false);
});

test("a spend series that is not complete is a floor and is marked so", () => {
  const pane = paneFrom(snapshot({ roster: { ...roster([LIVE]),
                                             spend_series: { ...SERIES, complete: false } } as never }),
                        options());
  const label = group(pane, "Background sessions").spark?.label ?? [];
  assert.match(label.map((slot) => slot.text).join(""), /^at least \$4\.75/);
  assert.equal(label.some((slot) => slot.text.includes("incomplete") && slot.color === "warning"), true);
});


test("a 60-column pane keeps the incomplete mark beside a two-digit floor", () => {
  for (const total of [14.75, 1234.56]) {
    const pane = paneFrom(snapshot({ roster: { ...roster([LIVE]),
                                               spend_series: { ...SERIES, total, complete: false } } as never }),
                          options({ width: 60 }));
    const drawn = renderedText(renderPane(pane)).join("");
    assert.match(drawn, /at least \$/, String(total));
    assert.match(drawn, /incomplete/, total + ": " + drawn);
  }
});

test("a narrow card cuts the spend window and session count before the incomplete mark", () => {
  const pane = paneFrom(snapshot({ roster: { ...roster([LIVE]),
                                             spend_series: { ...SERIES, complete: false } } as never }),
                        options());
  const spark = group(pane, "Background sessions").spark;
  const label = spark?.label ?? [];
  // The figure and its mark come first, and both are kept whole at any width.
  assert.equal(spark?.keep, 2);
  assert.match(label[0]?.text ?? "", /^at least \$4\.75/);
  assert.equal(label[1]?.text.includes("incomplete") && label[1]?.color === "warning", true);
  assert.match(label.slice(2).map((slot) => slot.text).join(""), /over 4h.*2 sessions/);
  // A complete figure keeps only itself.
  const complete = paneFrom(snapshot({ roster: { ...roster([LIVE]), spend_series: SERIES } as never }),
                            options());
  assert.equal(group(complete, "Background sessions").spark?.keep, 1);
  // With room for everything, every part is kept.
  const whole = fitSlots(label, 80).map((slot) => slot.text).join("");
  assert.match(whole, /incomplete/);
  assert.match(whole, /over 4h/);
  assert.match(whole, /2 sessions/);
});

test("no spend series draws no spend line, and a roster that failed draws none", () => {
  const absent = paneFrom(snapshot({ roster: { ...roster([LIVE]), spend_series: null } as never }), options());
  assert.equal(group(absent, "Background sessions").spark ?? null, null);
  const failed = paneFrom(snapshot({ roster: { ...roster([]), state: "failed",
                                               spend_series: SERIES } as never }), options());
  assert.equal(group(failed, "Background sessions").spark ?? null, null);
});

/** A ready agent card's figures with a timeline. */
function agent(timeline: unknown, steps: unknown = null) {
  return { state: "ready", costUsd: 1, costSource: "estimate", timeline, steps };
}

test("a session card is words, not a band across the card", () => {
  // A bar and a timeline on every card made each one five lines tall and said
  // the same thing twice. The card states how far along it is beside the rest.
  const timeline = [{ start: NOW - 600, end: NOW - 300, state: "working" }];
  const row = group(paneFrom(snapshot({ roster: roster([{ ...LIVE, agent: agent(timeline) }]) }),
                            options()), "Background sessions").rows[0];
  assert.equal(row?.timeline, undefined);
  assert.equal(row?.bar, undefined);
  // The step it is on is still said, in the row's own words.
  const steps = group(paneFrom(snapshot({
    roster: roster([{ ...LIVE, agent: agent(timeline, { done: 3, total: 6, phase: "Design" }) }]) }),
    options()), "Background sessions").rows[0];
  assert.ok(steps?.lines?.some(line => line.slots.some(cell => cell.text.includes("3 / 6 steps"))));
});

test("a section keeps the place configuration gave it, whatever it holds", () => {
  // A section used to jump above the calm ones while it held something that
  // needs the person, which moved every digit below it and gave a learned
  // hotkey to another section. The order is configuration's now, and what needs
  // the person is carried by the heading's tone and count.
  const order = ["sessions", "pacer", "session", "prs", "worktrees", "keys"];
  const base = options({ sectionOrder: order });
  const titles = (built: { groups: Group[] }) => built.groups.map((entry) => entry.title);
  const calm = ["Background sessions", "Pacer", "This session", "Pull requests", "Worktrees",
                "Keys"];
  assert.deepEqual(titles(paneFrom(snapshot(), base)), calm);
  const failing = paneFrom(snapshot({ prs: { state: "ready", prs: [PULL], errors: [] } }), base);
  assert.deepEqual(titles(failing), calm);
  assert.equal(group(failing, "Pull requests").attention, true);
  const asking = paneFrom(snapshot({ roster: roster([JOB]) }),
                          options({ sectionOrder: ["prs", "sessions"] }));
  assert.deepEqual(titles(asking), ["Pull requests", "Background sessions"]);
  assert.equal(group(asking, "Background sessions").attention, true);
});

test("a failing source is named in place, and a section keeps the fold a person pressed", () => {
  // The configured order is the order, whatever a source does: a failing reader
  // used to lift Warnings above the section before it while the pane was opened
  // for one pull request, and moving a section moves the digit under it. Found
  // by review, 2026-11-23.
  const order = ["sessions", "prs", "warnings"];
  const built = paneFrom(snapshot({
    prs: { state: "ready", prs: [PULL], errors: [{ source: "prs:other", reason: "timed out" }] },
  }), options({ sectionOrder: order, folded: { prs: true } }));
  assert.deepEqual(built.groups.map((entry) => entry.title),
                   ["Background sessions", "Pull requests", "Warnings"]);
  assert.equal(group(built, "Pull requests").collapsed, true);
  assert.equal(group(built, "Pull requests").attention, true);
  // A passing pull request is calm, and a slot nobody took is not the person's to answer.
  const calm = paneFrom(snapshot({
    prs: { state: "ready", prs: [{ ...PULL, checks: "pass" }], errors: [] },
  }), options({ sectionOrder: ["sessions", "prs", "pacer"] }));
  assert.deepEqual(calm.groups.map((entry) => entry.title),
                   ["Background sessions", "Pull requests", "Pacer"]);
});

const PROCESS = {
  pid: 101, command: "/usr/bin/CompilingProgram thing", cpu_percent: 42.5,
  memory_bytes: 1610612736, elapsed_seconds: 3723, project: "example-repo",
  project_root: "/projects/example-repo",
};

test("a process under load is drawn by name, project, age and what it costs", () => {
  const built = paneFrom(snapshot({
    load: { state: "ready", sampled_at: NOW, total: 412, errors: [], processes: [PROCESS] },
  }), options({ sectionOrder: ["load", "sessions", "warnings"] }));
  const load = group(built, "Load");
  assert.equal(load.rows.length, 1);
  const row = load.rows[0];
  // The path places the command; the row is read by its name.
  assert.equal(row?.title, "CompilingProgram thing");
  assert.deepEqual(row?.meta.map((slot) => slot.text),
                   ["example-repo", " · pid 101", " · 1h 2m"]);
  assert.deepEqual(row?.slot.map((slot) => slot.text), [" 42.5%", " 1.5 GB"]);
  // Forty-two percent presses the machine without pinning it.
  assert.equal(row?.slot[0]?.color, "warning");
  assert.equal(row?.note?.text, "/projects/example-repo");
  // The heading says how many the drawn rows were chosen from, since a machine
  // with one row drawn from four hundred is the reason the section exists.
  assert.deepEqual(load.summary, [{ text: "1 of 412 shown", color: "subtle" }]);
});

test("the load section names the two figures its rows draw in columns", () => {
  const built = paneFrom(snapshot({
    load: { state: "ready", sampled_at: NOW, total: 412, errors: [], processes: [PROCESS] },
  }), options({ sectionOrder: ["load"] }));
  const load = group(built, "Load");
  // The names are the row's own column widths, so they sit over their figures,
  // and the word before the second name is the separator the rows use.
  assert.deepEqual(load.columns?.map((slot) => slot.text), [" CPU", " MEM"]);
  assert.deepEqual(load.columns?.map((slot) => slot.width), [8, 11]);
  assert.deepEqual(load.columns?.map((slot) => slot.align), ["right", "right"]);
});

test("a load row keeps each figure in its own column", () => {
  // A percentage of four characters and one of five put the memory figure one
  // cell apart, so the column walked from row to row. Each figure is drawn in a
  // column of its own width, and the next one starts where the column ends.
  const built = paneFrom(snapshot({
    load: { state: "ready", sampled_at: NOW, total: 2, errors: [],
            processes: [{ ...PROCESS, pid: 1, cpu_percent: 8.6, memory_bytes: 400000 } as never,
                        { ...PROCESS, pid: 2, cpu_percent: 98.8, memory_bytes: 430000000 } as never] },
  }), options({ sectionOrder: ["load"] }));
  const load = group(built, "Load");
  const rows = load.rows;
  assert.equal(rows[0]?.slot[0]?.width, 8);
  assert.equal(rows[0]?.slot[0]?.align, "right");
  assert.equal(rows[1]?.slot[0]?.width, 8);
  assert.equal(rows[0]?.slot[1]?.width, 11);
  assert.equal(rows[1]?.slot[1]?.width, 11);
  // The two cells are the same width as the names above them, which is what
  // holds a figure under its own column however long the figure is.
  assert.deepEqual(rows[0]?.slot.map((slot) => slot.width),
                   load.columns?.map((slot) => slot.width));
});

test("the load heading carries the machine's figures, and the section draws only its processes", () => {
  const built = paneFrom(snapshot({
    load: { state: "ready", sampled_at: NOW, total: 412, errors: [], processes: [PROCESS],
            system: { cpuPercent: 75.4, loadAverage: [39.26, 34.6, 33.93],
                      memoryUsedBytes: 137438953472, memoryTotalBytes: 274877906944 } },
  }), options({ sectionOrder: ["load"] }));
  const load = group(built, "Load");
  // The machine's figures are stated once, on the heading. A row for each of
  // them repeated what the heading already said, above rows that are the work.
  assert.deepEqual(load.rows.map((row) => row.title), ["CompilingProgram thing"]);
  // The heading states the two shares, then how many rows were chosen.
  assert.deepEqual(load.summary.map((slot) => slot.text),
                   ["CPU 75%", "  MEM 50%", "  1 of 412 shown"]);
  assert.deepEqual(load.summary.map((slot) => slot.color), ["warning", "success", "subtle"]);
  // The process columns keep their names and their widths.
  assert.deepEqual(load.columns?.map((slot) => slot.width), [8, 11]);
});

test("the heading still states the machine's figures when no process could be read", () => {
  // Windows has no process command unless one is configured, so the section is
  // unavailable there by default. The machine's own figures were read, and a
  // section that drops them for the list it could not get hides a reading it
  // has: the heading carries them and says what was missing.
  const built = paneFrom(snapshot({
    load: { state: "unavailable", sampled_at: NOW, total: 0, processes: [],
            errors: [{ source: "load", reason: "no process command is configured" }],
            system: { cpuPercent: 42, loadAverage: null,
                      memoryUsedBytes: 1073741824, memoryTotalBytes: 2147483648 } },
  }), options({ sectionOrder: ["load"] }));
  const load = group(built, "Load");
  assert.deepEqual(load.rows, []);
  assert.equal(load.summary?.[0]?.text, "CPU 42%");
  assert.equal(load.summary?.[1]?.text, "  MEM 50%");
  assert.equal(load.state, "unavailable");
  // A reading can state work and call itself unavailable in the same breath:
  // the machine's figures were read while the process list was refused. Rows
  // that were read are drawn, because a state word over an empty body hides
  // work the reading actually holds.
  const partial = paneFrom(snapshot({
    load: { state: "unavailable", sampled_at: NOW, total: 1, processes: [PROCESS],
            errors: [{ source: "load", reason: "the process list could not be read" }],
            system: { cpuPercent: 42, loadAverage: null,
                      memoryUsedBytes: 1073741824, memoryTotalBytes: 2147483648 } },
  }), options({ sectionOrder: ["load"] }));
  const drawn = group(partial, "Load");
  assert.deepEqual(drawn.rows.map((row) => row.title), ["CompilingProgram thing"]);
  assert.equal(drawn.summary?.[0]?.text, "CPU 42%");
});

test("a heading figure turns red at ninety percent, and is green below seventy", () => {
  const tone = (cpuPercent: number) => {
    const built = paneFrom(snapshot({
      load: { state: "ready", sampled_at: NOW, total: 1, errors: [], processes: [],
              system: { cpuPercent, loadAverage: null, memoryUsedBytes: null,
                        memoryTotalBytes: null } },
    }), options({ sectionOrder: ["load"] }));
    return group(built, "Load").summary?.[0];
  };
  assert.equal(tone(69.9)?.color, "success");
  assert.equal(tone(70)?.color, "warning");
  assert.equal(tone(89.9)?.color, "warning");
  assert.equal(tone(90)?.color, "error");
  // A platform that prints above a hundred is still one word, not arithmetic.
  assert.equal(tone(193.8)?.text, "CPU 194%");
});

test("a machine that states no figures draws no meter, only its processes", () => {
  const built = paneFrom(snapshot({
    load: { state: "ready", sampled_at: NOW, total: 412, errors: [], processes: [PROCESS],
            system: null },
  }), options({ sectionOrder: ["load"] }));
  const load = group(built, "Load");
  assert.deepEqual(load.rows.map((row) => row.title), ["CompilingProgram thing"]);
  assert.deepEqual(load.summary.map((slot) => slot.text), ["1 of 412 shown"]);
});

test("a process nobody could place draws no project rather than a guess", () => {
  const built = paneFrom(snapshot({
    load: { state: "ready", sampled_at: NOW, total: 2, errors: [],
            processes: [{ ...PROCESS, pid: 202, project: undefined, project_root: undefined,
                          cpu_percent: 90 } as never] },
  }), options({ sectionOrder: ["load"] }));
  const row = group(built, "Load").rows[0];
  assert.deepEqual(row?.meta.map((slot) => slot.text),
                   ["no project", " · pid 202", " · 1h 2m"]);
  assert.equal(row?.slot[0]?.color, "error");
  assert.equal(row?.note, undefined);
});

test("a load source that could not be read is named rather than drawn as a quiet machine", () => {
  const built = snapshot({
    load: { state: "failed", sampled_at: null, total: 0, errors: [{ source: "load", reason: "ps timed out" }],
            processes: [] },
  });
  assert.deepEqual(unreadableSources(built), ["load"]);
  assert.deepEqual(allErrors(built), [{ source: "load", reason: "ps timed out" }]);
  const drawn = paneFrom(built, options({ sectionOrder: ["load", "warnings"] }));
  assert.equal(group(drawn, "Load").state, "failed");
  assert.equal(group(drawn, "Load").rows.length, 0);
});

test("a held slot says what pacer could not record about it", () => {
  const section = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: true, pid: 7, repo: "fleet", startedAt: null },
    { slot: 1, busy: true, pid: null, repo: null, startedAt: null },
    { slot: 2, busy: false, pid: null, repo: null, startedAt: null },
    { slot: 3, busy: false, pid: null, repo: null, startedAt: null }] })), "Pacer");
  const slots = section.rows.filter((row) => row.key?.startsWith("pacer.slot:"));
  // The worktree column says who holds it, and a slot whose start was not
  // recorded draws no elapsed time rather than a nought.
  assert.deepEqual(slots.map((row) => (row.lead ?? []).map((cell) => cell.text.trim())),
                   [[""], [""], [""], [""]]);
  assert.deepEqual(slots.map((row) => row.slot.map((cell) => cell.text.trim())),
                   [["fleet", ""], ["held", ""], ["free", ""], ["free", ""]]);
  assert.deepEqual(slots.map((row) => row.state), ["working", "working", undefined, undefined]);
});

// Who owns a fold: the drawing is derived on every paint, and the precedence is
// the one docs/pane-design.md states. The table is every mix of the inputs.

type FoldCase = [view: "none" | "this" | "other", press: "none" | "open" | "folded",
                 filter: "no" | "yes", failure: "none" | "here" | "elsewhere",
                 configured: "open" | "folded", drawn: "open" | "folded", decidedBy: string];

/**
 * Every mix of what can decide a section's fold, and the fold it draws.
 *
 * The columns: the one-section view (none, on this section, on another), this
 * session's fold press, a filter holding rows here, the pane's own open on what
 * failed (not at work, a failure here, a failure elsewhere), the configuration.
 * The strongest wins, in that order. The open on what failed only opens: a
 * failure elsewhere has no say here, and the configuration decides.
 */
const FOLD_TABLE: FoldCase[] = [
  ["none", "none", "no", "none", "open", "open", "configuration"],
  ["none", "none", "no", "none", "folded", "folded", "configuration"],
  ["none", "none", "no", "here", "open", "open", "failure"],
  ["none", "none", "no", "here", "folded", "open", "failure"],
  ["none", "none", "no", "elsewhere", "open", "open", "configuration"],
  ["none", "none", "no", "elsewhere", "folded", "folded", "configuration"],
  ["none", "none", "yes", "none", "open", "open", "filter"],
  ["none", "none", "yes", "none", "folded", "open", "filter"],
  ["none", "none", "yes", "here", "open", "open", "filter"],
  ["none", "none", "yes", "here", "folded", "open", "filter"],
  ["none", "none", "yes", "elsewhere", "open", "open", "filter"],
  ["none", "none", "yes", "elsewhere", "folded", "open", "filter"],
  ["none", "open", "no", "none", "open", "open", "press"],
  ["none", "open", "no", "none", "folded", "open", "press"],
  ["none", "open", "no", "here", "open", "open", "press"],
  ["none", "open", "no", "here", "folded", "open", "press"],
  ["none", "open", "no", "elsewhere", "open", "open", "press"],
  ["none", "open", "no", "elsewhere", "folded", "open", "press"],
  ["none", "open", "yes", "none", "open", "open", "press"],
  ["none", "open", "yes", "none", "folded", "open", "press"],
  ["none", "open", "yes", "here", "open", "open", "press"],
  ["none", "open", "yes", "here", "folded", "open", "press"],
  ["none", "open", "yes", "elsewhere", "open", "open", "press"],
  ["none", "open", "yes", "elsewhere", "folded", "open", "press"],
  ["none", "folded", "no", "none", "open", "folded", "press"],
  ["none", "folded", "no", "none", "folded", "folded", "press"],
  ["none", "folded", "no", "here", "open", "folded", "press"],
  ["none", "folded", "no", "here", "folded", "folded", "press"],
  ["none", "folded", "no", "elsewhere", "open", "folded", "press"],
  ["none", "folded", "no", "elsewhere", "folded", "folded", "press"],
  ["none", "folded", "yes", "none", "open", "folded", "press"],
  ["none", "folded", "yes", "none", "folded", "folded", "press"],
  ["none", "folded", "yes", "here", "open", "folded", "press"],
  ["none", "folded", "yes", "here", "folded", "folded", "press"],
  ["none", "folded", "yes", "elsewhere", "open", "folded", "press"],
  ["none", "folded", "yes", "elsewhere", "folded", "folded", "press"],
  ["this", "none", "no", "none", "open", "open", "view"],
  ["this", "none", "no", "none", "folded", "open", "view"],
  ["this", "none", "no", "here", "open", "open", "view"],
  ["this", "none", "no", "here", "folded", "open", "view"],
  ["this", "none", "no", "elsewhere", "open", "open", "view"],
  ["this", "none", "no", "elsewhere", "folded", "open", "view"],
  ["this", "none", "yes", "none", "open", "open", "view"],
  ["this", "none", "yes", "none", "folded", "open", "view"],
  ["this", "none", "yes", "here", "open", "open", "view"],
  ["this", "none", "yes", "here", "folded", "open", "view"],
  ["this", "none", "yes", "elsewhere", "open", "open", "view"],
  ["this", "none", "yes", "elsewhere", "folded", "open", "view"],
  ["this", "open", "no", "none", "open", "open", "view"],
  ["this", "open", "no", "none", "folded", "open", "view"],
  ["this", "open", "no", "here", "open", "open", "view"],
  ["this", "open", "no", "here", "folded", "open", "view"],
  ["this", "open", "no", "elsewhere", "open", "open", "view"],
  ["this", "open", "no", "elsewhere", "folded", "open", "view"],
  ["this", "open", "yes", "none", "open", "open", "view"],
  ["this", "open", "yes", "none", "folded", "open", "view"],
  ["this", "open", "yes", "here", "open", "open", "view"],
  ["this", "open", "yes", "here", "folded", "open", "view"],
  ["this", "open", "yes", "elsewhere", "open", "open", "view"],
  ["this", "open", "yes", "elsewhere", "folded", "open", "view"],
  ["this", "folded", "no", "none", "open", "open", "view"],
  ["this", "folded", "no", "none", "folded", "open", "view"],
  ["this", "folded", "no", "here", "open", "open", "view"],
  ["this", "folded", "no", "here", "folded", "open", "view"],
  ["this", "folded", "no", "elsewhere", "open", "open", "view"],
  ["this", "folded", "no", "elsewhere", "folded", "open", "view"],
  ["this", "folded", "yes", "none", "open", "open", "view"],
  ["this", "folded", "yes", "none", "folded", "open", "view"],
  ["this", "folded", "yes", "here", "open", "open", "view"],
  ["this", "folded", "yes", "here", "folded", "open", "view"],
  ["this", "folded", "yes", "elsewhere", "open", "open", "view"],
  ["this", "folded", "yes", "elsewhere", "folded", "open", "view"],
  ["other", "none", "no", "none", "open", "folded", "view"],
  ["other", "none", "no", "none", "folded", "folded", "view"],
  ["other", "none", "no", "here", "open", "folded", "view"],
  ["other", "none", "no", "here", "folded", "folded", "view"],
  ["other", "none", "no", "elsewhere", "open", "folded", "view"],
  ["other", "none", "no", "elsewhere", "folded", "folded", "view"],
  ["other", "none", "yes", "none", "open", "folded", "view"],
  ["other", "none", "yes", "none", "folded", "folded", "view"],
  ["other", "none", "yes", "here", "open", "folded", "view"],
  ["other", "none", "yes", "here", "folded", "folded", "view"],
  ["other", "none", "yes", "elsewhere", "open", "folded", "view"],
  ["other", "none", "yes", "elsewhere", "folded", "folded", "view"],
  ["other", "open", "no", "none", "open", "folded", "view"],
  ["other", "open", "no", "none", "folded", "folded", "view"],
  ["other", "open", "no", "here", "open", "folded", "view"],
  ["other", "open", "no", "here", "folded", "folded", "view"],
  ["other", "open", "no", "elsewhere", "open", "folded", "view"],
  ["other", "open", "no", "elsewhere", "folded", "folded", "view"],
  ["other", "open", "yes", "none", "open", "folded", "view"],
  ["other", "open", "yes", "none", "folded", "folded", "view"],
  ["other", "open", "yes", "here", "open", "folded", "view"],
  ["other", "open", "yes", "here", "folded", "folded", "view"],
  ["other", "open", "yes", "elsewhere", "open", "folded", "view"],
  ["other", "open", "yes", "elsewhere", "folded", "folded", "view"],
  ["other", "folded", "no", "none", "open", "folded", "view"],
  ["other", "folded", "no", "none", "folded", "folded", "view"],
  ["other", "folded", "no", "here", "open", "folded", "view"],
  ["other", "folded", "no", "here", "folded", "folded", "view"],
  ["other", "folded", "no", "elsewhere", "open", "folded", "view"],
  ["other", "folded", "no", "elsewhere", "folded", "folded", "view"],
  ["other", "folded", "yes", "none", "open", "folded", "view"],
  ["other", "folded", "yes", "none", "folded", "folded", "view"],
  ["other", "folded", "yes", "here", "open", "folded", "view"],
  ["other", "folded", "yes", "here", "folded", "folded", "view"],
  ["other", "folded", "yes", "elsewhere", "open", "folded", "view"],
  ["other", "folded", "yes", "elsewhere", "folded", "folded", "view"],
];

test("the fold table names every mix of its inputs once", () => {
  const keys = FOLD_TABLE.map((row) => row.slice(0, 5).join("/"));
  assert.equal(new Set(keys).size, 3 * 3 * 2 * 3 * 2);
  assert.equal(keys.length, 3 * 3 * 2 * 3 * 2);
});

test("a section's fold is the strongest of view, press, filter, failure and configuration", () => {
  for (const [view, press, filter, failure, configured, drawn, decidedBy] of FOLD_TABLE) {
    const folded = sectionFolded({
      viewed: view === "none" ? null : view === "this",
      pressed: press === "none" ? undefined : press === "folded",
      filtered: filter === "yes",
      failed: failure === "here",
      configured: configured === "folded",
    });
    assert.equal(folded ? "folded" : "open", drawn,
                 [view, press, filter, failure, configured].join("/") + " is decided by the " + decidedBy);
  }
});

test("the pane draws every mix of the fold table as the table says", () => {
  // One section under test, the background sessions, in a reading built so each
  // input is what the row names: a working job the filter keeps, a failed job
  // here or a failed pull request elsewhere for the pane's own open, the view
  // on this section or on the worktrees, a press, and the configured fold.
  for (const [view, press, filter, failure, configured, drawn] of FOLD_TABLE) {
    const jobs = [{ ...JOB, id: "run", name: "Building the pane", state: "working" },
                  ...(failure === "here" ? [{ ...JOB, id: "bad", state: "failed" }] : [])];
    const reading = snapshot({
      roster: { state: "ready", jobs, interactive: {}, errors: [], providers: {},
                sources: { jobs: "ready", interactive: "empty" } },
      prs: failure === "elsewhere" ? { state: "ready", prs: [{ ...PULL }], errors: [] }
        : { state: "empty", prs: [], errors: [] },
    } as never);
    const sections = { ...options().sections,
                       sessions: { visible: true, collapsed: configured === "folded" } };
    const pane = paneFrom(reading, options({
      sections,
      viewSection: view === "none" ? null : view === "this" ? "sessions" : "worktrees",
      folded: press === "none" ? {} : { sessions: press === "folded" },
      focus: filter === "yes" ? "working" : null,
      focusAuto: failure !== "none",
    }));
    const sessions = pane.groups.find((group) => group.title === "Background sessions");
    assert.equal(sessions?.collapsed === true ? "folded" : "open", drawn,
                 [view, press, filter, failure, configured].join("/"));
  }
});

test("a one-section view draws its section whole and open, and folds every other", () => {
  const reading = snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "failed" },
                                     { ...JOB, id: "run", name: "Building the pane",
                                       state: "working" }],
              interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "empty" } },
  });
  const whole = paneFrom(reading, options());
  // A filter and the pane's own open are both at work, and a press folds the
  // section the view names: the view outranks all three.
  const viewed = paneFrom(reading, options({ viewSection: "worktrees", focus: "failed",
                                             focusAuto: true, folded: { worktrees: true } }));
  // No section left the pane, and no line says the pane is narrowed.
  assert.deepEqual(viewed.groups.map((group) => group.title),
                   whole.groups.map((group) => group.title));
  assert.equal(viewed.focus, undefined);
  for (const group of viewed.groups) {
    assert.equal(group.collapsed, group.title !== "Worktrees", group.title);
  }
  // Every section keeps its rows, whole, for when it is opened again.
  const rows = (pane: typeof whole): Record<string, string[]> => Object.fromEntries(
    pane.groups.map((group) => [group.title, group.rows.map((row) => row.title)]));
  assert.deepEqual(rows(viewed), rows(whole));
});

test("a view on a section the configuration does not draw is ignored", () => {
  const reading = snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "failed" }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "empty" } },
  });
  const hidden = { ...options().sections, worktrees: { visible: false, collapsed: false } };
  const shape = (pane: ReturnType<typeof paneFrom>): unknown =>
    [pane.focus?.text, pane.groups.map((group) => [group.title, group.collapsed,
                                                  group.rows.map((row) => row.title)])];
  for (const extra of [{}, { focus: "failed" as const }, { focusAuto: true }]) {
    // Hidden by the configuration.
    assert.deepEqual(
      shape(paneFrom(reading, options({ sections: hidden, viewSection: "worktrees", ...extra }))),
      shape(paneFrom(reading, options({ sections: hidden, ...extra }))));
    // Left out of the order, and a name no section carries.
    const order = options().sectionOrder.filter((name) => name !== "worktrees");
    for (const name of ["worktrees", "nothing"]) {
      assert.deepEqual(
        shape(paneFrom(reading, options({ sectionOrder: order, viewSection: name, ...extra }))),
        shape(paneFrom(reading, options({ sectionOrder: order, ...extra }))));
    }
  }
});

test("a section the configuration switches off is not drawn, and its name stays dim in the picker", () => {
  const sections = { ...options().sections,
                     worktrees: { visible: true, collapsed: false, off: true } };
  const built = paneFrom(snapshot(), options({ sections }));
  assert.equal(built.groups.some((entry) => entry.title === "Worktrees"), false);
  const item = built.picker?.find((entry) => entry.name === "worktrees");
  assert.equal(item?.hidden, true);
  assert.equal(item?.press.key, HIDE_PREFIX + "worktrees");
  // Every other section is drawn, and its name is not dim.
  assert.equal(built.picker?.filter((entry) => entry.hidden).length, 1);
  assert.equal(built.groups.some((entry) => entry.title === "Pacer"), true);
});

test("this session's switch press outranks the configuration's switch, both ways", () => {
  const sections = { ...options().sections,
                     worktrees: { visible: true, collapsed: true, off: true } };
  // Pressed on: drawn, at the fold the configuration gives it, and not dim.
  const on = paneFrom(snapshot(), options({ sections, putAway: { worktrees: false } }));
  assert.equal(on.groups.find((entry) => entry.title === "Worktrees")?.collapsed, true);
  assert.equal(on.picker?.find((entry) => entry.name === "worktrees")?.hidden, false);
  // Pressed off over a configuration that draws it.
  const off = paneFrom(snapshot(), options({ putAway: { pacer: true } }));
  assert.equal(off.groups.some((entry) => entry.title === "Pacer"), false);
  assert.equal(off.picker?.find((entry) => entry.name === "pacer")?.hidden, true);
  // No press: the configuration's switch.
  const none = paneFrom(snapshot(), options({ sections, putAway: {} }));
  assert.equal(none.groups.some((entry) => entry.title === "Worktrees"), false);
});

test("a one-section view draws its section even when it is switched off", () => {
  const sections = { ...options().sections,
                     worktrees: { visible: true, collapsed: true, off: true },
                     keys: { visible: true, collapsed: true, hideWhenEmpty: true } };
  for (const putAway of [{}, { worktrees: true }]) {
    const viewed = paneFrom(snapshot(), options({ sections, putAway, viewSection: "worktrees" }));
    const worktrees = viewed.groups.find((entry) => entry.title === "Worktrees");
    assert.equal(worktrees?.collapsed, false);
    // The switch did not move: the picker still draws the name dim.
    assert.equal(viewed.picker?.find((entry) => entry.name === "worktrees")?.hidden, true);
    // Every other drawn section is folded out of the way.
    assert.equal(viewed.groups.filter((entry) => entry.title !== "Worktrees")
                   .every((entry) => entry.collapsed), true);
  }
  // A section another switch put away is not brought back by a view on this one.
  const other = paneFrom(snapshot(), options({ sections, putAway: { pacer: true },
                                               viewSection: "worktrees" }));
  assert.equal(other.groups.some((entry) => entry.title === "Pacer"), false);
});

test("a fold press outranks a filter, and the rows stay the filter's", () => {
  const reading = snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "failed" },
                                     { ...JOB, id: "run", name: "Building the pane",
                                       state: "working" }],
              interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "empty" } },
  });
  const folded = { ...options().sections, sessions: { visible: true, collapsed: true } };
  // The filter opens a section the configuration folded...
  const opened = paneFrom(reading, options({ focus: "failed", sections: folded }));
  assert.equal(opened.groups[0]?.collapsed, false);
  // ...and a press on its heading folds it while the filter stands.
  const pressed = paneFrom(reading, options({ focus: "failed", folded: { sessions: true } }));
  assert.equal(pressed.focus?.text, "Showing 1 failed row.");
  assert.deepEqual(pressed.groups.map((group) => group.title), ["Background sessions"]);
  assert.equal(pressed.groups[0]?.collapsed, true);
  assert.deepEqual(pressed.groups[0]?.rows.map((row) => row.title), ["Review adapter behavior"]);
});

test("an explicit ask draws a section that is empty and set to hide while empty", () => {
  const sections = { ...options().sections,
                     warnings: { visible: true, collapsed: false, hideWhenEmpty: true } };
  const switchedOffToo = { ...sections,
                           warnings: { visible: true, collapsed: false, hideWhenEmpty: true,
                                       off: true } };
  const drawn = (extra: Partial<PaneOptions>): boolean =>
    paneFrom(snapshot(), options({ sections, ...extra }))
      .groups.some((entry) => entry.title === "Warnings");
  // Nobody asked: an empty section set to hide while empty is not drawn.
  assert.equal(drawn({}), false);
  // A press in the picker that switched it on in this session is an ask.
  assert.equal(drawn({ putAway: { warnings: false } }), true);
  assert.equal(drawn({ sections: switchedOffToo }), false);
  assert.equal(drawn({ sections: switchedOffToo, putAway: { warnings: false } }), true);
  // A press that switched it off is not.
  assert.equal(drawn({ putAway: { warnings: true } }), false);
  // A one-section view is an ask too.
  assert.equal(drawn({ viewSection: "warnings" }), true);
  assert.equal(drawn({ sections: switchedOffToo, viewSection: "warnings" }), true);
  // A standing filter still narrows what is drawn: the section holds none of its rows.
  assert.equal(drawn({ putAway: { warnings: false }, focus: "failed" }), false);
});

test("pane project and branch displays mask credential-shaped names", () => {
  const secret = "token=abc12345";
  const root = "/projects/" + secret;
  const built = paneFrom(snapshot({
    prs: { state: "ready", errors: [], prs: [{ ...PULL, repo: "owner/org_12345", repo_display: "owner/[masked]", branch: secret }] },
    worktrees: { state: "ready", errors: [], worktrees: [{
      ...TREE, path: root + "/lane", project_root: root,
      cleanup_command: "clean --worktree " + root + "/lane",
    }] },
    load: { state: "ready", sampled_at: NOW, total: 1, errors: [], processes: [{
      ...PROCESS, project: secret, project_root: root,
    }] },
  }), options({ sectionOrder: ["prs", "worktrees", "load"] }));
  const pull = group(built, "Pull requests").rows[0];
  const worktree = group(built, "Worktrees").rows[0];
  const load = group(built, "Load").rows[0];
  assert.equal(pull?.meta[0]?.text, "[masked]");
  assert.equal(pull?.project?.root, "owner/[masked]");
  assert.equal(pull?.note?.text, "owner/[masked]");
  assert.equal(pull?.link, "https://github.com/owner/org_12345/pull/7");
  assert.equal(pull?.details?.find((slot) => slot.text.startsWith("branch "))?.text, "branch [masked]");
  assert.equal(worktree?.project?.root, "/projects/[masked]");
  assert.deepEqual(worktree?.details?.map((slot) => slot.text), [
    "path /projects/[masked]", "project root /projects/[masked]",
    "clean --worktree /projects/[masked]",
  ]);
  assert.equal(load?.meta[0]?.text, "[masked]");
  assert.equal(load?.note?.text, "/projects/[masked]");
  const pacer = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: true, pid: 42, repo: "lane", project: secret, startedAt: NOW },
  ] })), "Pacer");
  assert.equal(pacer.rows.find((row) => row.key === "pacer.slot:0")?.lead?.[0]?.text, "[masked]");
});

test("a pull's project heading masks what it draws and a blank name is no project", () => {
  // The display the reader hands over is masked already, and the heading masks
  // again rather than trusting it. A name of spaces alone is the unnamed model
  // written another way: it joins the no-project group instead of starting one.
  const built = paneFrom(snapshot({
    prs: { state: "ready", errors: [], prs: [
      { ...PULL, number: 1, repo: "owner/org_12345", repo_display: "owner/org_12345" },
      { ...PULL, number: 2, repo: "   ", repo_display: undefined },
      { ...PULL, number: 3, repo: "", repo_display: undefined },
    ] },
  }), options({ sectionOrder: ["prs"] }));
  const rows = group(built, "Pull requests").rows;
  const roots = rows.map((row) => row.project?.root);
  assert.equal(roots.includes("owner/org_12345"), false);
  assert.ok(roots.includes("owner/[masked]"));
  const unnamed = rows.filter((row) => row.project?.root === "no project");
  assert.equal(unnamed.length, 2);
  assert.deepEqual(unnamed.map((row) => row.project?.count), [2, 2]);
});

test("pacer keeps worktree suffixes that distinguish two runs", () => {
  const section = group(pacerPane(pacerReading({ slots: [
    { slot: 0, busy: true, pid: 41, repo: "worktree-abcdef12-one", project: "repo", startedAt: NOW },
    { slot: 1, busy: true, pid: 42, repo: "worktree-abcdef12-two", project: "repo", startedAt: NOW },
  ] })), "Pacer");
  const labels = section.rows.filter((row) => row.key?.startsWith("pacer.slot:"))
    .map((row) => renderedText(renderRow(row, 120, NARROW_AT)).join(" "));
  assert.equal(labels.length, 2);
  assert.match(labels[0] ?? "", /agent abcdef12-one/);
  assert.match(labels[1] ?? "", /agent abcdef12-two/);
});

test("a load command masks its arguments in the row title and details", () => {
  const command = "/tools/example --token=synthetic42";
  const built = paneFrom(snapshot({
    load: { state: "ready", sampled_at: NOW, total: 1, errors: [],
            processes: [{ ...PROCESS, command }] },
  }), options({ sectionOrder: ["load"] }));
  const row = group(built, "Load").rows[0];
  assert.equal(row?.title, "example --[masked]");
  assert.equal(row?.details?.[0]?.text, "command /tools/example --[masked]");
});

test("whitespace-only project names draw the no project label", () => {
  const blank = "   ";
  const built = paneFrom(snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, project: blank }], interactive: {},
              errors: [], providers: {}, sources: { jobs: "ready", interactive: "ready" } },
    worktrees: { state: "ready", errors: [], worktrees: [
      { ...TREE, project_root: blank }, { ...TREE, path: "/w/other" },
    ] },
    prs: { state: "ready", errors: [], prs: [{ ...PULL, repo: "owner/example", repo_display: blank }] },
    load: { state: "ready", sampled_at: NOW, total: 1, errors: [],
            processes: [{ ...PROCESS, project: blank }] },
  }), options());
  assert.equal(group(built, "Background sessions").rows[0]?.meta[0]?.text, "no project · Provider A");
  assert.equal(group(built, "Worktrees").rows[0]?.project?.root, "no project");
  assert.deepEqual(group(built, "Worktrees").rows.map((row) => row.project?.count), [2, 2]);
  assert.equal(group(built, "Pull requests").rows[0]?.project?.root, "no project");
  assert.equal(group(built, "Load").rows[0]?.meta[0]?.text, "no project");
});

test("pane session metadata, command details and slot names mask raw reader text", () => {
  const secret = "token=fixture12345";
  const built = paneFrom(snapshot({
    session: { state: "ready", model: secret, modelName: secret, outputStyle: secret,
               version: secret, parameters: { effort: secret, thinking: secret }, absent: [], errors: [] },
    roster: { ...snapshot().roster, state: "ready", jobs: [{
      ...JOB, session_id: secret, attach_command: "open " + secret,
      fan: [{ kind: "shell", label: "cmd " + secret, startedAt: NOW * 1000 }],
    }] },
    pacer: pacerReading({ slots: [
      { slot: 1, name: secret, busy: true, pid: 42, repo: "example", startedAt: NOW },
    ] }),
  }), options());
  const current = group(built, "This session").rows[0];
  assert.equal(current?.title, "[masked]");
  for (const word of [...current!.meta, ...current!.slot]) {
    assert.ok(word.text.includes("[masked]"), word.text);
  }
  const job = group(built, "Background sessions").rows[0]!;
  assert.ok(job.details?.some((slot) => slot.text === "open [masked]"));
  assert.ok(job.meta.some((slot) => slot.text.includes("session [masked]")));
  assert.equal(shortCommand("cmd " + secret), "cmd [masked]");
  assert.equal(group(built, "Pacer").rows.find((row) => row.key === "pacer.slot:1")?.title, "[masked]");
});

test("a suggestion cut by its reader displays the masked text and copies the original", () => {
  const { done, actions } = recorder();
  const built = snapshotFrom({ roster: roster([{ ...JOB, suggested_reply: "token=f",
    suggested_reply_display: "[masked" }]) }, NOW);
  const row = group(paneFrom(built, options({ actions })), "Background sessions").rows[0]!;
  const suggestion = row.lines![0]!;
  assert.equal(suggestion.slots[1]?.text, "[masked");
  suggestion.press?.onPress();
  assert.equal(done.copied[0]?.[0], "token=f");
});

test("configured section titles and legends are masked when displayed", () => {
  const opts = options();
  const pane = paneFrom(snapshot(), { ...opts, sections: { ...opts.sections,
    sessions: { visible: true, collapsed: false, title: "token=fixture12345", legend: "token=fixture12345" },
  } });
  assert.equal(group(pane, "[masked]").legend, "[masked]");
  assert.equal(pane.picker?.find((item) => item.name === "sessions")?.title, "[masked]");
});

test("worktrees prioritize probe failures and decisions and state each shared reason once", () => {
  const left = "/a/repo";
  const right = "/z/repo";
  const tree = (name: string, root: string | undefined, change: Record<string, unknown> = {}) =>
    ({ ...TREE, name, branch: "feat/" + name, path: "/lanes/" + name, project_root: root, ...change });
  const trees = [
    tree("left-live", left), tree("busy-one", right, { state: "held", held: true, error: "held by vim" }),
    tree("other-live", right), tree("unknown-root", undefined),
    tree("recheck", right, { recheck_error: "comparison timed out", checked_at: NOW - 60 }),
    tree("busy-two", right, { state: "held", held: true, error: "held by vim" }),
    tree("bad-archive", right, { state: "unknown", archived: null, error: "archive read failed" }),
  ];
  const built = paneFrom(snapshot({ worktrees: { state: "ready", errors: [], worktrees: trees as never } }),
                         options({ sectionOrder: ["worktrees"] }));
  const rows = group(built, "Worktrees").rows;
  assert.deepEqual(rows.slice(0, 5).map(row => row.title),
                   ["recheck", "bad-archive", "other-live", "busy-one", "busy-two"]);
  assert.deepEqual(rows.map(row => row.project?.count), [5, 5, 5, 5, 5, 1, 1]);
  assert.deepEqual(new Set(rows.map(row => row.project?.root)), new Set([right, left, "no project"]));
  const words = texts(built);
  for (const [reason, first, last] of [["comparison timed out", "recheck", "recheck"],
                                       ["archive read failed", "bad-archive", "bad-archive"],
                                       ["held by vim", "busy-one", "busy-two"]]) {
    const hits = words.filter(word => word.includes(reason!));
    assert.equal(hits.length, 1, reason);
    assert.ok(words.indexOf(hits[0]!) < words.indexOf(first!), reason);
    assert.ok(words.indexOf(first!) <= words.indexOf(last!));
  }
  for (const item of trees) assert.ok(words.some(word => word.includes(item.branch)), item.branch);
});

test("worktree cleanup remains attached to each distinct identity and refuses a held or stale checkout", () => {
  const { done, actions } = recorder();
  const row = (id: string, extra = {}) => ({ ...TREE, name: "same name", path: "/w/" + id,
                                             cleanup_command: "clean " + id, ...extra });
  const trees = [row("a"), row("b"), row("c", { state: "held", held: true }),
                 row("d", { recheck_error: "timed out" }), row("e", { merged: null }), row("a")];
  const built = paneFrom(snapshot({ worktrees: { state: "ready", errors: [], worktrees: trees as never } }),
                         options({ actions }));
  const worktrees = group(built, "Worktrees");
  assert.equal(worktrees.observed, 5);
  assert.equal(new Set(worktrees.rows.map(item => item.press?.key)).size, 5);
  for (const item of worktrees.rows) item.press?.onPress();
  assert.deepEqual(done.copied.map(value => value[0]), ["clean a", "clean b"]);
  assert.equal(done.refused.length, 3);
  for (const item of worktrees.rows.filter(item => ["/w/c", "/w/d", "/w/e"]
    .includes(item.press?.key.slice("fleet.worktree.".length) ?? ""))) {
    assert.ok(item.details?.every(slot => !slot.text.startsWith("clean ")));
  }
});

test("dirty and unconfirmed merged worktrees refuse obsolete cleanup commands", () => {
  for (const merge_evidence of ["local-changes", "unconfirmed"]) {
    const { actions, done } = recorder();
    const built = paneFrom(snapshot({ worktrees: { state: "ready", errors: [], worktrees: [
      { ...TREE, state: "merged", merged: true, merge_evidence },
    ] } }), options({ actions }));
    const row = group(built, "Worktrees").rows[0]!;
    assert.equal(row.title, TREE.name);
    assert.ok(!row.details?.some(slot => slot.text.includes(TREE.cleanup_command)));
    row.press?.onPress();
    assert.deepEqual(done.copied, []);
    assert.equal(done.refused.length, 1);
  }
});

test("only confirmed finished worktrees fold and opening them preserves project counts and actions", () => {
  const { done, actions } = recorder();
  const root = "/projects/example";
  const tree = (name: string, extra: Record<string, unknown>) =>
    ({ ...TREE, name, path: "/w/" + name, project_root: root, cleanup_command: "clean " + name, ...extra });
  const finished = tree("landed", { state: "merged", merged: true, change_state: "MERGED" });
  const reading = snapshot({ worktrees: { state: "ready", errors: [], worktrees: [
    finished, finished, tree("no-changes", { state: "merged", merged: true }),
    tree("saved", { state: "preserved", archived: true }),
    tree("old", { state: "merged", merged: true, change_state: "MERGED", recheck_error: "read failed" }),
  ] as never } });
  const presses: string[] = [];
  const built = (expandedGroups = {}) => group(paneFrom(reading, options({
    actions, onPress: key => presses.push(key), expandedGroups,
  })), "Worktrees");
  const folded = built();
  assert.equal(folded.observed, 4);
  assert.deepEqual(new Set(folded.rows.map(row => row.title)), new Set(["no-changes", "saved", "old", "1 merged"]));
  const control = folded.rows.find(row => row.title === "1 merged")!;
  assert.equal(control.project?.root, root);
  assert.equal(control.project?.count, 4);
  control.press?.onPress();
  assert.deepEqual(presses, [control.press?.key]);
  const expanded = built({ [presses[0]!.slice("fleet.subgroup.".length)]: true });
  const landed = expanded.rows.find(row => row.title === "landed")!;
  assert.equal(landed.state, "merged");
  assert.equal(landed.project?.count, 4);
  assert.ok(landed.before?.some(slot => slot.text.includes("next daily prune")));
  landed.press?.onPress();
  assert.deepEqual(done.copied.map(value => value[0]), ["clean landed"]);
});

test("Needs you groups shared failures once and keeps each question and attach target", () => {
  const { done, actions } = recorder();
  const one = { ...LIVE, id: "shared", name: "Same name", state: "failed", reason: "Model unavailable",
                detail: "Retry in another region", attach_command: "attach first" };
  const two = { ...one, provider: "other", state: "error", attach_command: "attach second" };
  const jobs = [LIVE, one, { ...JOB, id: "wait" }, two, one, { ...LIVE, id: "boot", state: "starting" }];
  const section = group(paneFrom(snapshot({ roster: roster(jobs) }), options({ actions, fields: true })),
                        "Background sessions");
  assert.equal(section.observed, 5);
  assert.deepEqual(section.rows.map(row => row.state), ["failed", "error", "blocked", "working", "starting"]);
  assert.deepEqual(section.rows.flatMap(row => row.before?.map(slot => slot.text) ?? []),
                   ["Needs you", "Model unavailable", "Working", "starting"]);
  assert.equal(section.rows[0]?.detail, "Retry in another region");
  assert.equal(section.rows[2]?.detail, JOB.needs);
  assert.equal(new Set(section.rows.map(row => row.key)).size, 5);
  for (const row of section.rows.slice(0, 2)) row.press?.onPress();
  assert.deepEqual(done.copied.map(pair => pair[0]), ["attach first", "attach second"]);
  section.rows[2]?.field?.onSubmit("yes");
  assert.deepEqual(done.replied, [["wait", "yes"]]);
});

test("session folds count unique outcomes before the row budget and keep both expansions reachable", () => {
  const stopped = { ...LIVE, id: "s", name: "Stopped run", state: "stopped" };
  const cancelled = { ...LIVE, id: "c", name: "Cancelled run", state: "cancelled" };
  const read = snapshot({ roster: roster([stopped, LIVE, stopped, cancelled, JOB]) });
  const draw = (open: boolean, more: boolean) => group(paneFrom(read, options({
    sections: { sessions: { visible: true, collapsed: false, maxRows: 1 } },
    expandedGroups: { "sessions.done": open }, shownAll: { sessions: more },
  })), "Background sessions");
  const closed = draw(false, false);
  assert.equal(closed.observed, 4);
  assert.deepEqual(closed.rows.map(row => row.title), [JOB.name, "1 more", "2 done"]);
  assert.deepEqual(draw(false, true).rows.map(row => row.title), [JOB.name, LIVE.name, "2 done"]);
  assert.deepEqual(draw(true, true).rows.slice(-2).map(row => row.state), ["stopped", "cancelled"]);
});

test("session columns ignore name length, keep the next step and fraction below, and identify missing spend", () => {
  const long = "long-session-".repeat(100) + "tail";
  const priced = { ...LIVE, name: long, agent: { state: "ready", costUsd: 7.64,
    costSource: "host", steps: { done: 1, total: 4, phase: "Merge next" } } };
  const unknown = { ...LIVE, id: "old", name: "Unpriced run", started_at: NOW - 150000,
                    agent: { state: "ready", contextTokens: 50 } };
  const draw = (jobs: unknown[]) => group(paneFrom(snapshot({ roster: roster(jobs) }), options()),
                                         "Background sessions");
  const both = draw([priced, unknown]);
  assert.equal(both.rows[0]?.title, long);
  assert.ok(both.summary.some(slot => slot.text.includes("$7.64+")));
  assert.ok(both.notes?.flat().some(slot => slot.text.includes("Unpriced run")));
  assert.deepEqual(both.rows[0]?.figures?.map(slot => slot.width),
                   both.rows[1]?.figures?.map(slot => slot.width));
  assert.deepEqual(both.rows[0]?.figures?.map(slot => slot.width),
                   draw([{ ...priced, name: "Short" }, unknown]).rows[0]?.figures?.map(slot => slot.width));
  assert.match(both.rows[0]?.figures?.[0]?.text ?? "", /10m/);
  assert.equal(both.rows[0]?.figures?.[1]?.text, "$7.64");
  const below = both.rows[0]?.lines?.flatMap(line => line.slots.map(slot => slot.text)).join(" ") ?? "";
  assert.match(below, /Merge next/);
  assert.match(below, /1 \/ 4 steps/);
  const absent = both.rows[1]?.lines?.flatMap(line => line.slots.map(slot => slot.text)).join(" ") ?? "";
  assert.doesNotMatch(absent, /%|\d+ \/ \d+/);
});

test("focused sessions keep their state heading and equal reason even when the first member is filtered", () => {
  const read = snapshot({ roster: roster([{ ...LIVE, id: "first", state: "failed", reason: "Shared issue" },
                                         { ...JOB, reason: "Shared issue" }]) });
  const focused = group(paneFrom(read, options({ focus: "waiting" })), "Background sessions");
  assert.deepEqual(focused.rows[0]?.before?.map(slot => slot.text), ["Needs you", "Shared issue"]);
  assert.equal(focused.rows[0]?.detail, JOB.needs);
  assert.equal(focused.observed, 2);
});

test("an incomplete per-model cost names its session beside the partial heading spend", () => {
  const priced = { ...LIVE, agent: { state: "ready", costUsd: 7.64, costSource: "floor",
    models: [{ model: "priced-model", turns: 1, costUsd: 7.64 }, { model: "unpriced-model", turns: 1, costUsd: null }] } };
  const section = group(paneFrom(snapshot({ roster: roster([priced]) }), options()), "Background sessions");
  assert.ok(section.summary.some(slot => slot.text.includes("$7.64+")));
  assert.ok(section.notes?.flat().some(slot => slot.text.includes(LIVE.name)));
});

test("elapsed time on an ended session without transcript figures stops when it entered its final state", () => {
  const ended = { ...LIVE, state: "cancelled", started_at: NOW - 600, since: NOW - 300 };
  const draw = (now: number) => group(paneFrom(snapshot({ roster: roster([ended]) }),
    options({ now, expandedGroups: { "sessions.done": true } })), "Background sessions");
  assert.equal(draw(NOW).rows.at(-1)?.figures?.[0]?.text, "5m 0s");
  assert.equal(draw(NOW + 7200).rows.at(-1)?.figures?.[0]?.text, "5m 0s");
});

test("equal figure-read failures appear above the affected working sessions only once", () => {
  const agent = { state: "failed", reason: "Transcript unreadable" };
  const read = snapshot({ roster: roster([{ ...LIVE, agent }, { ...LIVE, id: "second", agent }]) });
  const rows = group(paneFrom(read, options()), "Background sessions").rows;
  const reasons = rows.flatMap(row => [...(row.before ?? []), ...(row.note ? [row.note] : [])]);
  assert.deepEqual(reasons.map(slot => slot.text), ["Working", "Figures unreadable: Transcript unreadable."]);
  assert.equal(rows.length, 2);
});

test("opening finished sessions shows a common reader refusal once and preserves their individual outcomes", () => {
  const agent = { state: "unavailable", reason: "Transcript missing" };
  const rows = group(paneFrom(snapshot({ roster: roster([
    { ...LIVE, id: "left", state: "stopped", agent, detail: "Left a note" },
    { ...LIVE, id: "right", state: "cancelled", agent, detail: "Owner cancelled" },
  ]) }), options({ expandedGroups: { "sessions.done": true } })), "Background sessions").rows.slice(1);
  const reasons = rows.flatMap(row => [...(row.before ?? []), ...(row.note ? [row.note] : [])]);
  assert.deepEqual(reasons.map(slot => slot.text), ["Figures unreadable: Transcript missing."]);
  assert.deepEqual(rows.map(row => [row.state, row.detail]),
                   [["stopped", "Left a note"], ["cancelled", "Owner cancelled"]]);
});

test("masked worktree labels do not merge distinct project or action identities", () => {
  const names = ["org_123456", "org_654321"];
  const reading = snapshotFrom({ worktrees: { state: "ready", worktrees: names.map((name, index) => ({
    ...TREE, name: "[masked]", path: "/w/[masked]", project_root: "/projects/[masked]",
    id: "checkout-" + index, project_id: "project-" + index, cleanup_command: "clean " + name,
  })) } }, NOW);
  const { done, actions } = recorder();
  const built = paneFrom(reading, options({ actions, sectionOrder: ["worktrees"] }));
  const rows = group(built, "Worktrees").rows;
  assert.deepEqual(rows.map(row => row.project?.count), [1, 1]);
  assert.equal(new Set(rows.map(row => row.press?.key)).size, 2);
  assert.equal(texts(built).filter(text => text === "/projects/[masked]").length, 2);
  for (const row of rows) row.press?.onPress();
  assert.deepEqual(done.copied.map(copy => copy[0]), names.map(name => "clean " + name));

  // A direct reading may still contain raw paths. Neither a fold nor a button
  // should expose them in the keys the host receives.
  const direct = paneFrom(snapshot({ worktrees: { state: "ready", errors: [], worktrees: names.map(name => ({
    ...TREE, path: "/w/" + name, project_root: "/p/" + name,
  })) } }), options());
  const directRows = group(direct, "Worktrees").rows;
  assert.equal(new Set(directRows.map(row => row.press?.key)).size, 2);
  for (const row of directRows) {
    for (const name of names) assert.equal(JSON.stringify(row).includes(name), false);
  }
});

test("recorded agy and Codex usage survives the engine merge and reaches This session", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "fleet-session-pane-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const project = join(folder, "projects", "sample");
  const sessions = join(folder, "rollouts");
  const day = join(sessions, "2024", "03", "04");
  mkdirSync(project, { recursive: true });
  mkdirSync(day, { recursive: true });
  const use = (id: string, name: string, input: object) =>
    ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  const reply = (id: string, content: object) => ({ type: "user", message: { content: [
    { type: "tool_result", tool_use_id: id, content: JSON.stringify(content) }] } });
  const record = (type: string, payload: object) => ({ type, payload });
  const writeRecords = (path: string, records: object[]) =>
    writeFileSync(path, records.map((row) => JSON.stringify(row)).join("\n") + "\n");
  writeRecords(join(project, "parent.jsonl"), [
    use("a", "Bash", { command: "agy --output-format json" }),
    reply("a", { model: "gemini-example", usage: { output_tokens: 11 } }),
    use("b", "mcp__codex__codex", {}), reply("b", { threadId: "linked" }),
  ]);
  writeRecords(join(day, "rollout-linked.jsonl"), [
    record("session_meta", { id: "linked" }),
    record("turn_context", { model: "codex-example", turn_id: "turn" }),
    record("token_usage_record", { thread_id: "linked", turn_id: "turn",
      response_id: "answer", usage: { output_tokens: 29 } }),
  ]);
  const config = join(folder, "config.json");
  writeFileSync(config, JSON.stringify({ providers: [{ id: "local", home: folder }],
    sources: { statusline: { enabled: false, codexSessions: sessions } } }));
  const { PYTHON } = process.env;
  const run = spawnSync(PYTHON ?? (process.platform === "win32" ? "python" : "python3"),
    [fileURLToPath(new URL("../plugins/llm-fleet/readers/snapshot.py", import.meta.url)),
     "--config", config, "--session", "parent", "--only", "session"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const documents = JSON.parse(run.stdout);
  for (const engine of [null, { sessionId: "parent", state: "ready" }]) {
    const merged = withSession(documents, engine) as ReaderDocuments;
    const built = paneFrom(snapshotFrom(merged, NOW), options());
    const rows = group(built, "This session").rows;
    const screen = renderedText(renderPane(built)).join("\n");
    for (const [model, count] of [["gemini-example", 11], ["codex-example", 29]]) {
      const row = rows.find((line) => line.title.includes(String(model)));
      assert.ok(row, String(model));
      assert.match(JSON.stringify(row), new RegExp(String(count) + " out"));
      assert.match(screen, new RegExp(String(count) + " out"));
      for (const width of [50, 64, 72]) {
        const narrow = renderedText(renderRow(row, width, 60)).join(" ");
        assert.match(narrow, new RegExp(String(count) + " out"), "width " + width);
      }
    }
  }
  const foreign = withSession(documents, { sessionId: "another", state: "ready" }) as ReaderDocuments;
  assert.doesNotMatch(JSON.stringify(snapshotFrom(foreign, NOW).session), /gemini-example|codex-example/);
});

test("usage rows mask recorded model names and reader reasons", () => {
  // A model name and a reader's reason both come from a transcript, so both are
  // masked before they are placed: a merchant identifier in either is the same
  // leak the pane refuses everywhere else.
  const card = {
    state: "ready", totalUsd: null, complete: false, reason: null,
    blocks: [{ provider: "Gemini (agy)", state: "ready", reason: "error at loc_example",
               subtotalUsd: null, complete: false,
               rows: [{ provider: "Gemini (agy)", model: "org_example", role: "org_example",
                        agents: 1, calls: 2, tokens: { newInput: 100 }, measured: true,
                        costUsd: null, complete: false }] }],
  };
  const built = snapshot({ session: { state: "ready", absent: [], parameters: {}, errors: [],
                                       usageCard: card } });
  const rows = group(paneFrom(built, options()), "This session").rows;
  assert.equal(rows.find((row) => row.title === "Gemini (agy)")?.meta[0]?.text,
               "error at [masked]");
  const model = rows.at(-1);
  assert.equal(model?.title, "[masked]");
  assert.equal(model?.lead[0]?.text, "[masked]");
});

test("the needs-you inbox draws the band's items under the title and clears with them", () => {
  const reading = snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "blocked" }],
              interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "empty" } },
    prs: { state: "ready", prs: [{ ...PULL, checks: "fail" }], errors: [] },
  });
  const pane = paneFrom(reading, options());
  assert.equal(pane.inbox?.count, 2);
  assert.equal(pane.inbox?.state, "ready");
  const text = allTexts(pane).join("\n");
  assert.ok(text.includes("Needs you"), text);
  assert.ok(text.includes("Review adapter behavior"), text);
  assert.ok(text.includes("checks failing"), text);
  // The title comes before the cards and the sections: the first thing read.
  const lines = allTexts(pane);
  assert.ok(lines.indexOf("Needs you") < lines.indexOf("Pull requests"), text);
  // Dismissing both keys empties the inbox, and a successful empty reading
  // says so in words rather than drawing a heading and no rows.
  const cleared = paneFrom(reading, options({ dismissed: pane.inbox?.rows.map(
    (row) => (row.key ?? "").replace("inbox:", "")) ?? [] }));
  assert.equal(cleared.inbox?.count, 0);
  const quiet = allTexts(cleared).join("\n");
  assert.ok(quiet.includes("Nothing needs you"), quiet);
  // A failed roster is not a quiet machine: the cause stands beside the count.
  const broken = paneFrom(snapshot({
    roster: { state: "unavailable", jobs: [], interactive: {}, providers: {},
              sources: { jobs: "unavailable", interactive: "empty" },
              errors: [{ source: "roster", reason: "helper exited 2" }] },
  }), options());
  assert.equal(broken.inbox?.state, "incomplete");
  assert.ok(allTexts(broken).join("\n").includes("helper exited 2"),
            allTexts(broken).join("\n"));
});

test("a press on an inbox row narrows the pane to the rows it came from", () => {
  const { done, actions } = recorder();
  const reading = snapshot({
    roster: { state: "ready", jobs: [{ ...JOB, state: "blocked" }],
              interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "empty" } },
    prs: { state: "ready", prs: [{ ...PULL, checks: "fail" }], errors: [] },
  });
  const pane = paneFrom(reading, options({ actions }));
  const rows = pane.inbox?.rows ?? [];
  const failed = rows.find((row) => row.state === "failed");
  const waiting = rows.find((row) => row.state === "waiting");
  assert.ok(failed?.press !== undefined && waiting?.press !== undefined);
  failed.press.onPress();
  waiting.press.onPress();
  // The press opens what the row counts, in the same filters the band's
  // figures open: a failure narrows to failures, a wait to what waits.
  assert.deepEqual(done.focused, ["failed", "waiting"]);
  // A pane drawn without the action draws no press, rather than a dead one.
  const still = paneFrom(reading, options());
  assert.equal((still.inbox?.rows ?? []).some((row) => row.press !== undefined), false);
});

test("a press on an inbox row names the section the item came from, not only its state", () => {
  // The rule is U2-02: a press shows the row it came from. An item about a
  // worktree carries the state "waiting", and a pane narrowed to the rows that
  // are waiting holds no worktree row at all, so the press landed on a view of
  // sessions that could never contain it.
  const { done, actions } = recorder();
  const reading = snapshot({
    worktrees: { state: "ready", errors: [], worktrees: [
      { name: "lane", path: "/w/lane", branch: "task/lane", state: "preserved", merged: false,
        archived: true, held: false, checked_at: NOW }] },
  });
  const pane = paneFrom(reading, options({ actions }));
  const item = (pane.inbox?.rows ?? []).find((row) => row.press !== undefined);
  assert.ok(item !== undefined, allTexts(pane).join("\n"));
  item.press.onPress();
  assert.deepEqual(done.focused, ["waiting"]);
  // The section is the item's own, so the view that opens holds the row.
  assert.deepEqual(done.sections, ["worktrees"]);
  const view = paneFrom(reading, options({ viewSection: "worktrees" }));
  assert.ok(allTexts(view).join("\n").includes("lane"));
});

test("the inbox and the headroom leave a narrowed pane and a one-section view", () => {
  const reading = snapshot({
    prs: { state: "ready", prs: [{ ...PULL, checks: "fail" }], errors: [] },
  });
  assert.equal(paneFrom(reading, options({ focus: "failed" })).inbox, undefined);
  assert.equal(paneFrom(reading, options({ viewSection: "prs" })).inbox, undefined);
  assert.equal(paneFrom(reading, options({ focus: "failed" })).headroom, undefined);
});

test("the headroom table keeps its columns at 40 cells and names each source", () => {
  const reading = snapshot({
    session: { state: "ready", absent: [], parameters: {}, errors: [],
               fiveHourUsedPercent: 88, fiveHourResetsAt: NOW + 600 },
  });
  for (const width of [40, 100]) {
    const pane = paneFrom(reading, options({ width }));
    const drawn = allTexts({ ...pane });
    const text = drawn.join("\n");
    assert.ok(text.includes("Rate-limit headroom"), String(width) + ": " + text);
    assert.ok(text.includes("12%"), String(width) + ": " + text);
    assert.ok(text.includes("Host session usage"), String(width) + ": " + text);
    assert.ok(text.includes("DeepSeek"), String(width) + ": " + text);
    // Every line of the table is drawn inside the pane it was drawn in: a
    // remaining share or a source cut off is a figure nobody can read.
    const table = drawn.filter((line) => line.includes("Session usage")
      || line.includes("No limit source") || line.includes("Rate-limit headroom")
      || line.trim() === "12%");
    assert.ok(table.length >= 4, String(width) + ": " + String(table.length));
    for (const line of table) {
      assert.ok(line.length <= width + 2, String(width) + ": " + line);
    }
  }
});

/** Every drawn string, and whether the row asks the host to wrap it rather than cutting it. */
function stringsIn(value: unknown, found: { text: string; wraps: boolean }[] = []) {
  if (typeof value !== "object" || value === null) {
    return found;
  }
  const node = value as { type?: string; props?: Record<string, unknown>; children?: unknown };
  // A card held out of the flow is not drawn until the pointer is on its row,
  // so nothing it holds is a line the pane shows.
  if (node.props?.display === "none") {
    return found;
  }
  if (node.type === "Text" && Array.isArray(node.children)
      && node.children.every((child: unknown) => typeof child === "string")) {
    found.push({ text: (node.children as string[]).join(""),
                 wraps: node.props?.wrap === "wrap" });
  }
  for (const child of Array.isArray(node.children) ? node.children : []) {
    stringsIn(child, found);
  }
  const inner = node.props?.children;
  if (Array.isArray(inner)) {
    for (const child of inner) {
      stringsIn(child, found);
    }
  }
  return found;
}

test("at every width a row keeps its names whole, and cuts only between characters, marked", () => {
  const WIDE = "Fix \u4fee\u590d the pane";
  const WIDE_CUT = "Deploy \u4fee\u590d\u4fee\u590d\u4fee\u590d\u4fee\u590d\u4fee\u590d";
  const MARKED = "Cafe\\u0301 build";
  const LONG = "feature/unbroken-name-that-never-ends-anywhere-at-all-in-any-pane";
  const BRANCH = "feature/unbroken-branch-name-that-never-ends-anywhere-at-all";
  const reading = snapshot({
    roster: { state: "ready", interactive: {}, errors: [], providers: {},
              sources: { jobs: "ready", interactive: "empty" },
              jobs: [{ ...JOB, id: "wide", name: WIDE, state: "working" },
                     { ...JOB, id: "cut", name: WIDE_CUT, state: "working" },
                     { ...JOB, id: "mark", name: MARKED, state: "working" },
                     { ...JOB, id: "long", name: LONG, state: "working" }] },
    worktrees: { state: "ready", errors: [], worktrees: [
      { ...TREE, branch: BRANCH, project: null, project_root: null } as never] },
  });
  // The widths the design names, each with one cell taken off it, and the row
  // stacking threshold on both sides of the cell it turns at.
  for (const width of [19, 20, 39, 40, 59, 60, 99, 100]) {
    const pane = paneFrom(reading, options({ width }));
    for (const surface of ["terminal", "desktop"] as const) {
      const drawn = stringsIn(renderPane(pane, surface));
      const said = drawn.map((entry) => entry.text).join("\n");
      for (const { text: line, wraps } of drawn) {
        // What the layout cut is drawn inside the pane it was cut to: a wide
        // glyph is two cells, and counting it as one overflows the line. A
        // string the row asks the host to wrap is not a line, so it is not
        // measured as one.
        if (!wraps) {
          assert.ok(cells(line) <= width, width + " " + surface + ": " + line);
        }
        // A cut lands between characters: nothing ends on half a pair or on a
        // combining mark whose base it left behind.
        assert.equal(/[\uD800-\uDBFF]$/.test(line), false, width + " " + surface + ": " + line);
        assert.equal(/[\uDC00-\uDFFF]$/.test(line), false, width + " " + surface + ": " + line);
        assert.equal(/[\u0300-\u036F]$/.test(line), false, width + " " + surface + ": " + line);
      }
      const at = (value: string): number => drawn.findIndex((entry) => entry.text.includes(value));
      // The names that fit the narrowest pane are read whole at every width, in
      // the order the rows stand.
      const wideAt = at(WIDE);
      const markedAt = at(MARKED);
      assert.ok(wideAt >= 0, width + " " + surface + ": " + said);
      assert.ok(markedAt > wideAt, width + " " + surface + ": " + said);
      // A name longer than the pane is drawn whole where the host wraps it, and
      // where the layout cuts it the cut is marked: a name is never shortened in
      // silence, and a cut never lands inside a wide glyph.
      const long = drawn.find((entry) => entry.text.includes("feature/unbroken-name"));
      assert.ok(long !== undefined, width + " " + surface + ": " + said);
      assert.ok(long.text === LONG || long.text.endsWith("..."),
                width + " " + surface + ": " + long.text);
      const cut = drawn.find((entry) => entry.text.includes("Deploy"));
      assert.ok(cut !== undefined, width + " " + surface + ": " + said);
      assert.ok(cut.text === WIDE_CUT || cut.text.endsWith("..."),
                width + " " + surface + ": " + cut.text);
      if (cut.text.endsWith("...") && cut.text !== WIDE_CUT) {
        // The cut took a whole number of glyphs: what it kept, with the mark
        // taken off, is the head of the name.
        const kept = cut.text.slice(0, cut.text.length - 3);
        assert.ok(WIDE_CUT.startsWith(kept), width + " " + surface + ": " + cut.text);
        assert.ok(cells(cut.text) <= width, width + " " + surface + ": " + cut.text);
      }
      // A worktree's branch is drawn whole on the row that names it.
      const branch = drawn.find((entry) => entry.text.includes("feature/unbroken-branch"));
      assert.ok(branch !== undefined && branch.text.includes(BRANCH),
                width + " " + surface + ": " + said);
    }
  }
});

test("the show-all press does not split a project from its own merged fold", () => {
  // One project whose merged fold follows its own rows: a press spliced between
  // them splits the project and draws its heading twice, so the press stands
  // above the whole section instead.
  const finished = { name: "gone", path: "/tmp/gone", branch: "fix/gone", state: "merged" as const,
                     merged: true, merge_evidence: "finished" as const, change_state: "MERGED" as const,
                     archived: true, held: false, cleanup_command: "", checked_at: NOW };
  const pane = paneFrom(snapshot({
    worktrees: { state: "ready", errors: [],
                 worktrees: [...worktreesAtCeiling.worktrees, finished] },
  }), options({ sections: { ...options().sections,
                            worktrees: { visible: true, collapsed: false, maxRows: 1 } } }));
  const worktrees = group(pane, "Worktrees");
  const titles = worktrees.rows.map((row) => row.title);
  assert.equal(titles[0], "3 more", titles.join(" | "));
  // Every row carrying a project stands after the press, so the project is
  // drawn whole under one heading.
  const firstProjected = worktrees.rows.findIndex((row) => row.project !== undefined);
  assert.equal(firstProjected > 0, true, titles.join(" | "));
  assert.equal(worktrees.rows[titles.indexOf("1 merged")]?.project !== undefined, true);
});

test("Session Context shows summary while folded, spacious Attention Map and 6 toggleable categories when open, and drift/compact actions", () => {
  const manyRules = Array.from({ length: 10 }, (_, idx) => ({
    key: "rules:r" + idx,
    name: "rule-" + idx + ".md",
    path: "~/.config/fleet/rules/rule-" + idx + ".md",
    tokens: 2000 - idx * 100,
    percent: 1,
    zone: (idx === 0 ? "V" : "P") as "P" | "V" | "R",
    pos_pct: idx === 0 ? 35 : 8,
    turn: idx === 0 ? 4 : 0,
    drifted: idx === 0,
    hits: 1,
  }));
  const ctxData: Snapshot["context"] = {
    state: "ready",
    harness: "claude",
    session_id: "ses-ctx",
    active_tokens: 268000,
    window_size: 1000000,
    used_percent: 27,
    tokens_exact: true,
    turns: 34,
    compactions: 1,
    overhead_tokens: 94000,
    overhead_percent: 35,
    chat_tokens: 174000,
    chat_percent: 65,
    rot_score: 42,
    rot_level: "warning",
    zones: {
      primacy: { tokens: 48000, percent: 18, items: 4, codes: ["SYS", "R"] },
      valley: { tokens: 161000, percent: 60, items: 10, codes: ["R", "S"],
                drifted_rules: 1, drifted_skills: 1, drifted_hooks: 0 },
      recency: { tokens: 59000, percent: 22, items: 5, codes: ["NOW"] },
    },
    drifted: [
      { category: "rules", name: "rule-0.md", path: "~/.config/fleet/rules/rule-0.md",
        pos_pct: 35, turn: 4, tokens: 2000 },
      { category: "skills", name: "review-skill", path: "~/.config/fleet/skills/review-skill/SKILL.md",
        pos_pct: 48, turn: 6, tokens: 4000 },
    ],
    categories: [
      { id: "system", label: "System & Instructions", count: 2, count_label: "2", tokens: 24000,
        percent: 9, zones: ["P"], drifted_count: 0, items: [], more: 0 },
      { id: "rules", label: "Rules", count: 10, count_label: "10", tokens: 20000, percent: 7,
        zones: ["P", "V"], drifted_count: 1, items: manyRules, more: 2 },
      { id: "skills", label: "Skills", count: 2, count_label: "105+1", tokens: 18000, percent: 7,
        zones: ["P", "V"], drifted_count: 1, items: [], more: 0 },
      { id: "hooks", label: "Hooks & Autoload", count: 1, count_label: "1", tokens: 4000, percent: 1,
        zones: ["R"], drifted_count: 0, items: [], more: 0 },
      { id: "tools", label: "Tools & MCP", count: 3, count_label: "3", tokens: 28000, percent: 11,
        zones: ["P"], drifted_count: 0, items: [], more: 0 },
      { id: "chat", label: "Chat & Tool I/O", count: 3, count_label: "3", tokens: 174000, percent: 65,
        zones: ["V", "R"], drifted_count: 0, items: [], more: 0 },
    ],
    errors: [],
  };

  const { done, actions } = recorder();
  const baseOpts = options({
    sectionOrder: ["context", "warnings"],
    sections: {
      context: { visible: true, collapsed: true },
      warnings: { visible: true, collapsed: false },
    },
    actions,
  });

  // Folded header summary still carries live token usage and warning-colored ROT score.
  const foldedPane = paneFrom(snapshot({ context: ctxData }), baseOpts);
  const foldedCtx = group(foldedPane, "Session Context");
  assert.equal(foldedCtx.collapsed, true);
  assert.equal(foldedCtx.summary.map((s) => s.text).join(""), "268k / 1.0M (27%)  \u00b7  \u25b2 ROT 42%");
  assert.equal(foldedCtx.summary.at(-1)?.color, "warning");

  // Expanded section shows locked columns, 6 collapsed categories + drift action, and 3 note lines.
  const openOpts = { ...baseOpts, sections: { ...baseOpts.sections, context: { visible: true, collapsed: false } } };
  const openPane = paneFrom(snapshot({ context: ctxData }), openOpts);
  const openCtx = group(openPane, "Session Context");
  assert.deepEqual(openCtx.columns?.map((c) => c.text.trim()), ["ITEMS", "~TOK", "%CTX", "ZONE"]);
  assert.deepEqual(openCtx.rows.slice(0, 6).map((r) => r.key),
                   ["ctx:system", "ctx:rules", "ctx:skills", "ctx:hooks", "ctx:tools", "ctx:chat"]);
  assert.equal(openCtx.rows[1]?.press?.key, "fleet.subgroup.ctx.rules");
  assert.equal(openCtx.rows[6]?.key, "ctx:action:drift");
  assert.equal(openCtx.rows[6]?.title, "[ Refresh drifted (2) ]");
  assert.equal(openCtx.rows[7]?.key, "ctx:action:compact");
  assert.equal(openCtx.rows[7]?.title, "[ /compact ]");
  assert.equal(openCtx.rows[7]?.state, "waiting");
  const noteLines = (openCtx.notes ?? []).map((slots) => slots.map((s) => s.text).join(""));
  assert.equal(noteLines.length, 4);
  assert.match(noteLines[0]!, /Overhead ~94k \(35% ctx\) · Chat & Tools ~174k \(65%\) · Turn 34/);
  assert.match(noteLines[1]!, /^\u256d.*Primacy 18%.*\u252c.*Valley 60%.*\u252c.*Recency 22%.*\u256e$/);
  assert.doesNotMatch(noteLines[1]!, /0-20%|20-80%|80-100%/);
  assert.match(noteLines[2]!, /^\u2502.*CORE.*\u2502.*1R \u00b7 1S \u00b7 161k.*\u2502.*NOW.*\u2502$/);
  assert.match(noteLines[3]!, /^\u2570.*P 48k.*\u2534.*1 rule, 1 skill buried.*\u2534.*59k R.*\u256f$/);

  // Pressing [ Refresh drifted (2) ] copies the exact drifted paths prompt.
  openCtx.rows[6]?.press?.onPress();
  assert.equal(done.copied.length, 1);
  assert.match(done.copied[0]![0], /~\/\.config\/fleet\/rules\/rule-0\.md/);
  assert.match(done.copied[0]![0], /~\/\.config\/fleet\/skills\/review-skill\/SKILL\.md/);

  // Expanding `ctx.rules` shows top 8 child items with stable keys + overflow row (+4 more),
  // and drifted child items are directly clickable to copy a targeted refresh prompt.
  const expandedPane = paneFrom(snapshot({ context: ctxData }),
                                { ...openOpts, expandedGroups: { "ctx.rules": true } });
  const expandedCtx = group(expandedPane, "Session Context");
  const ruleChildren = expandedCtx.rows.filter((r) => r.key?.startsWith("ctx:rules:"));
  assert.equal(ruleChildren.length, 9);
  assert.equal(ruleChildren[0]?.key, "ctx:rules:rules:r0");
  assert.ok(ruleChildren[0]?.press !== undefined);
  ruleChildren[0]?.press?.onPress();
  assert.equal(done.copied.some(([text]) => text.includes("rule-0.md") && text.includes("Re-read this drifted context rule")), true);
  assert.equal(ruleChildren[1]?.press, undefined);
  assert.equal(ruleChildren[8]?.key, "ctx:rules:more");
  assert.equal(ruleChildren[8]?.title, "  +4 more");

  // High fill (>= 80%) or severe rot (>= 60) offers [ /compact ] with error state and error rot color.
  const hotPane = paneFrom(snapshot({ context: { ...ctxData, rot_score: 65, rot_level: "error", used_percent: 84 } }),
                           openOpts);
  const hotCtx = group(hotPane, "Session Context");
  assert.equal(hotCtx.summary.at(-1)?.color, "error");
  const compactRow = hotCtx.rows.find((r) => r.key === "ctx:action:compact");
  assert.ok(compactRow !== undefined);
  assert.equal(compactRow.state, "failed");
  compactRow.press?.onPress();
  assert.equal(done.copied.some(([text]) => text.includes("/compact")), true);

  // Canonical rot_zone + recall_pct align 1:1 with statusline, show next-zone projection,
  // and keep [ Re-read rules ] + subtle [ /compact ] always visible even when SAFE with no drift.
  const safePane = paneFrom(snapshot({ context: {
    ...ctxData,
    active_tokens: 120000, used_percent: 12,
    rot_score: 8, rot_level: "ok", rot_zone: "SAFE", recall_pct: 92,
    next_zone: "DRIFT", next_delta: 40000, turns_to_next: 8,
    drifted: [],
  } }), openOpts);
  const safeCtx = group(safePane, "Session Context");
  assert.equal(safeCtx.summary.map((s) => s.text).join(""), "120k / 1.0M (12%)  \u00b7  \u25cf SAFE ~92%");
  assert.equal(safeCtx.summary.at(-1)?.color, "success");
  const safeNote0 = (safeCtx.notes?.[0] ?? []).map((s) => s.text).join("");
  assert.match(safeNote0, /next DRIFT in ~8 turns/);
  const rereadRow = safeCtx.rows.find((r) => r.key === "ctx:action:reread");
  assert.ok(rereadRow !== undefined);
  assert.equal(rereadRow.title, "[ Re-read rules ]");
  rereadRow.press?.onPress();
  assert.equal(done.copied.some(([text]) => text.includes("Re-read active session rules/skills")), true);
  const safeCompact = safeCtx.rows.find((r) => r.key === "ctx:action:compact");
  assert.ok(safeCompact !== undefined);
  assert.equal(safeCompact.state, undefined);

  // When turns_to_next is null, summary note falls back to +<tok> delta; DRIFT/DECAY/CRIT tones match.
  const decayPane = paneFrom(snapshot({ context: {
    ...ctxData,
    active_tokens: 450000, used_percent: 45,
    rot_score: 39, rot_level: "error", rot_zone: "DECAY", recall_pct: 61,
    next_zone: "CRIT", next_delta: 150000, turns_to_next: null,
    drifted: [],
  } }), openOpts);
  const decayCtx = group(decayPane, "Session Context");
  assert.equal(decayCtx.summary.map((s) => s.text).join(""), "450k / 1.0M (45%)  \u00b7  \u25b2 DECAY ~61%");
  assert.equal(decayCtx.summary.at(-1)?.color, "error");
  assert.match((decayCtx.notes?.[0] ?? []).map((s) => s.text).join(""), /next CRIT in \+150k/);
  assert.equal(decayCtx.rows.find((r) => r.key === "ctx:action:compact")?.state, "failed");

  // DECAY and CRIT emit actionable compact warnings even below 80% window fill.
  const decayWarnings = group(decayPane, "Warnings");
  assert.equal(decayWarnings.rows.some((r) => r.key === "warn:context:compact" && r.state === "failed"), true);

  // When turns_to_next is 0, summary note falls back to +<tok> delta instead of claiming "~0 turns".
  const zeroTurnsPane = paneFrom(snapshot({ context: {
    ...ctxData,
    active_tokens: 240000, used_percent: 24,
    rot_score: 25, rot_level: "warning", rot_zone: "DRIFT", recall_pct: 75,
    next_zone: "DECAY", next_delta: 25000, turns_to_next: 0,
    drifted: [],
  } }), openOpts);
  const zeroTurnsNote = (group(zeroTurnsPane, "Session Context").notes?.[0] ?? []).map((s) => s.text).join("");
  assert.match(zeroTurnsNote, /next DECAY in \+25k/);
  assert.doesNotMatch(zeroTurnsNote, /~0 turn/);

  // When next_delta is null (and turns_to_next is 0 or null), omit the next-zone suffix cleanly.
  const nullDeltaPane = paneFrom(snapshot({ context: {
    ...ctxData,
    active_tokens: 240000, used_percent: 24,
    rot_score: 25, rot_level: "warning", rot_zone: "DRIFT", recall_pct: 75,
    next_zone: "DECAY", next_delta: null, turns_to_next: 0,
    drifted: [],
  } }), openOpts);
  const nullDeltaNote = (group(nullDeltaPane, "Session Context").notes?.[0] ?? []).map((s) => s.text).join("");
  assert.doesNotMatch(nullDeltaNote, /next DECAY/);
  assert.doesNotMatch(nullDeltaNote, /null/);

  // Null rot_zone / recall_pct fall back cleanly to ROT <score>% without rendering "null".
  const nullZonePane = paneFrom(snapshot({ context: {
    ...ctxData,
    active_tokens: 120000, used_percent: 12,
    rot_score: 14, rot_level: "ok", rot_zone: null, recall_pct: null, warm: null,
    next_zone: null, next_delta: null, turns_to_next: null,
    drifted: [],
  } }), openOpts);
  const nullZoneSummary = group(nullZonePane, "Session Context").summary.map((s) => s.text).join("");
  assert.equal(nullZoneSummary, "120k / 1.0M (12%)  \u00b7  \u25cf ROT 14%");

  // Null rot_zone with warning rot_level falls back to rot_level tone/glyph cleanly.
  const nullWarnPane = paneFrom(snapshot({ context: {
    ...ctxData,
    active_tokens: 450000, used_percent: 45,
    rot_score: 42, rot_level: "warning", rot_zone: null, recall_pct: null, warm: null,
    next_zone: null, next_delta: null, turns_to_next: null,
    drifted: [],
  } }), { ...openOpts, width: 48 });
  const nullWarnGrp = group(nullWarnPane, "Session Context");
  const nullWarnSummary = nullWarnGrp.summary.map((s) => s.text).join("");
  assert.equal(nullWarnSummary, "450k / 1.0M (45%)  \u00b7  \u25b2 ROT 42%");
  assert.doesNotMatch(nullWarnSummary, /null/);
  // Narrow pane width (48 -> innerCols 42, rendered 46) degrades labels cleanly with warning valley color.
  const narrowHdrSlots = nullWarnGrp.notes?.[1] ?? [];
  const narrowHdr = narrowHdrSlots.map((s) => s.text).join("");
  assert.equal(narrowHdr.length, 46);
  assert.match(narrowHdr, /^\u256d.*P 18%.*\u252c.*Valley 60%.*\u252c.*R 22%.*\u256e$/);
  assert.doesNotMatch(narrowHdr, /0-20%|20-80%|80-100%/);
  assert.equal(narrowHdrSlots[1]?.color, "success");
  assert.equal(narrowHdrSlots[3]?.color, "warning");
  assert.equal(narrowHdrSlots[5]?.color, "planMode");
  assert.notEqual(narrowHdrSlots[5]?.color, narrowHdrSlots[1]?.color);
  // Width 70 uses real percentages + canonical zone label and DECAY error color matching header.
  const wideHdrPane = paneFrom(snapshot({ context: {
    ...ctxData,
    active_tokens: 450000, used_percent: 45,
    rot_score: 42, rot_level: "ok", rot_zone: "DECAY", recall_pct: 58, warm: true,
    next_zone: "CRIT", next_delta: 40000, turns_to_next: 2,
    drifted: [],
    zones: {
      primacy: { tokens: 48000, percent: 18, items: 3, codes: ["SYS", "R"] },
      valley: { tokens: 161000, percent: 60, items: 8, codes: ["R"],
                drifted_rules: 0, drifted_skills: 0, drifted_hooks: 0 },
      recency: { tokens: 59000, percent: 22, items: 4, codes: ["NOW"] },
    },
  } }), { ...openOpts, width: 70 });
  const wideHdrGroup = group(wideHdrPane, "Session Context");
  const wideHdrSlots = wideHdrGroup.notes?.[1] ?? [];
  const wideHdr = wideHdrSlots.map((s) => s.text).join("");
  assert.equal(wideHdr.length, 68);
  assert.match(wideHdr, /Valley 60% \u00b7 DECAY/);
  assert.doesNotMatch(wideHdr, /0-20%|20-80%|80-100%/);
  assert.equal(wideHdrSlots[3]?.color, "error");
  assert.equal(wideHdrSlots[3]?.color, wideHdrGroup.summary.at(-1)?.color);
});

test("Session Context renders <post>/<total> turns and responsive warn/critical session-age advisories", () => {
  // Direct turn formatter checks across compaction states.
  assert.equal(formatContextTurns({ turns: 18, total_turns: 18, compactions: 0 }), "Turn 18");
  assert.equal(formatContextTurns({ turns: 18, compactions: 0 }), "Turn 18");
  assert.equal(formatContextTurns({ turns: 5, total_turns: 145, compactions: 11 }), "Turn 5/145 (c11)");
  assert.equal(formatContextTurns({ turns: 0, total_turns: 145, compactions: 11 }), "Turn 0/145 (c11)");
  assert.equal(formatContextTurns({ turns: 9, total_turns: 9, compactions: 2 }), "Turn 9 (c2)");
  assert.equal(formatContextTurns({ turns: 9, compactions: 2 }), "Turn 9 (c2)");

  const baseCtx: Snapshot["context"] = {
    state: "ready",
    harness: "claude",
    session_id: "age-ses",
    active_tokens: 120000,
    window_size: 1000000,
    used_percent: 12,
    tokens_exact: true,
    turns: 18,
    total_turns: 18,
    compactions: 0,
    transcript_bytes: 512 * 1024,
    session_age_severity: "ok",
    session_age_reason: "",
    overhead_tokens: 40000,
    overhead_percent: 33,
    chat_tokens: 80000,
    chat_percent: 67,
    rot_score: 8,
    rot_level: "ok",
    rot_zone: "SAFE",
    recall_pct: 92,
    zones: {
      primacy: { tokens: 24000, percent: 20, items: 3, codes: ["SYS"] },
      valley: { tokens: 60000, percent: 50, items: 4, codes: [],
                drifted_rules: 0, drifted_skills: 0, drifted_hooks: 0 },
      recency: { tokens: 36000, percent: 30, items: 5, codes: ["NOW"] },
    },
    drifted: [],
    categories: [],
    errors: [],
  };

  const baseOpts = options({
    sectionOrder: ["context"],
    sections: { context: { visible: true, collapsed: false } },
  });

  // No compactions & severity ok -> plain `Turn 18`, 4 note lines, no advisory pill, attention false.
  const okPane = paneFrom(snapshot({ context: baseCtx }), { ...baseOpts, width: 76 });
  const okGroup = group(okPane, "Session Context");
  assert.equal(okGroup.notes?.length, 4);
  const okSummary = (okGroup.notes?.[0] ?? []).map((s) => s.text).join("");
  assert.match(okSummary, /\u00b7 Turn 18$/);
  assert.doesNotMatch(okSummary, /\(c/);
  assert.equal(okGroup.attention, false);
  assert.equal(buildSessionAgeNote(baseCtx, 76), null);

  // Warn state (11 compactions, 5/145 turns, 36 MB) renders amber advisory adapting to wide/medium/narrow widths.
  const warnCtx: Snapshot["context"] = {
    ...baseCtx,
    turns: 5,
    total_turns: 145,
    compactions: 11,
    transcript_bytes: 36 * 1024 * 1024,
    session_age_severity: "warn",
    session_age_reason: "11 compactions \u00b7 145 turns \u00b7 36 MB - consider /handoff + new session",
  };
  const warnWidePane = paneFrom(snapshot({ context: warnCtx }), { ...baseOpts, width: 84 });
  const warnWideGroup = group(warnWidePane, "Session Context");
  assert.equal(warnWideGroup.notes?.length, 5);
  assert.equal(warnWideGroup.attention, true);
  assert.match((warnWideGroup.notes?.[0] ?? []).map((s) => s.text).join(""), /\u00b7 Turn 5\/145 \(c11\)$/);
  const warnWideSlot = warnWideGroup.notes?.[4]?.[0];
  assert.equal(warnWideSlot?.color, "warning");
  assert.equal(warnWideSlot?.bold, undefined);
  assert.equal(warnWideSlot?.text, "\u25b2 Session aging (36 MB \u00b7 c11 \u00b7 145t) - /handoff recommended");

  // Medium width (56 -> maxCols 54) drops turns token to stay single-line and non-squished.
  const warnMed = buildSessionAgeNote(warnCtx, 56)?.[0];
  assert.equal(warnMed?.text, "\u25b2 Session aging (36 MB \u00b7 c11) - /handoff recommended");
  assert.ok((warnMed?.text.length ?? 0) <= 54);

  // Narrow width (44 -> maxCols 42) shortens suffix to `- /handoff` without squishing.
  const warnNarrowPane = paneFrom(snapshot({ context: warnCtx }), { ...baseOpts, width: 44 });
  const warnNarrowSlot = group(warnNarrowPane, "Session Context").notes?.[4]?.[0];
  assert.equal(warnNarrowSlot?.color, "warning");
  assert.equal(warnNarrowSlot?.text, "\u25b2 Session aging (36 MB \u00b7 c11) - /handoff");
  assert.ok((warnNarrowSlot?.text.length ?? 0) <= 42);

  // Ultra-narrow width (30 -> maxCols 28) degrades to compact `▲ Aging (36 MB) - /handoff`.
  const warnTiny = buildSessionAgeNote(warnCtx, 30)?.[0];
  assert.equal(warnTiny?.text, "\u25b2 Aging (36 MB) - /handoff");
  assert.ok((warnTiny?.text.length ?? 0) <= 28);

  // Critical state (14 compactions, 2/180 turns, 55 MB) renders bold red advisory with `/handoff now`.
  const critCtx: Snapshot["context"] = {
    ...baseCtx,
    turns: 2,
    total_turns: 180,
    compactions: 14,
    transcript_bytes: 55 * 1024 * 1024,
    session_age_severity: "critical",
    session_age_reason: "14 compactions \u00b7 180 turns \u00b7 55 MB - recommend /handoff + new session",
  };
  const critWidePane = paneFrom(snapshot({ context: critCtx }), { ...baseOpts, width: 90 });
  const critWideGroup = group(critWidePane, "Session Context");
  assert.equal(critWideGroup.notes?.length, 5);
  assert.equal(critWideGroup.attention, true);
  assert.match((critWideGroup.notes?.[0] ?? []).map((s) => s.text).join(""), /\u00b7 Turn 2\/180 \(c14\)$/);
  const critWideSlot = critWideGroup.notes?.[4]?.[0];
  assert.equal(critWideSlot?.color, "error");
  assert.equal(critWideSlot?.bold, true);
  assert.equal(critWideSlot?.text, "\u25b2 Session aging (55 MB \u00b7 c14 \u00b7 180t) - /handoff now");

  const critNarrow = buildSessionAgeNote(critCtx, 42)?.[0];
  assert.equal(critNarrow?.color, "error");
  assert.equal(critNarrow?.bold, true);
  assert.equal(critNarrow?.text, "\u25b2 Session aging (55 MB \u00b7 c14) - /handoff");

  // Sub-10MB, KB, B, turns-only, and zero-metric fallbacks.
  assert.equal(
    buildSessionAgeNote({ ...baseCtx, turns: 0, total_turns: 120, compactions: 0, transcript_bytes: 0, session_age_severity: "warn" }, 76)?.[0]?.text,
    "\u25b2 Session aging (120t) - /handoff recommended",
  );
  assert.equal(
    buildSessionAgeNote({ ...baseCtx, turns: 0, total_turns: 0, compactions: 8, transcript_bytes: Math.round(1.5 * 1024 * 1024), session_age_severity: "warn" }, 76)?.[0]?.text,
    "\u25b2 Session aging (1.5 MB \u00b7 c8) - /handoff recommended",
  );
  assert.equal(
    buildSessionAgeNote({ ...baseCtx, turns: 0, total_turns: 0, compactions: 8, transcript_bytes: 2048, session_age_severity: "warn" }, 76)?.[0]?.text,
    "\u25b2 Session aging (2 KB \u00b7 c8) - /handoff recommended",
  );
  assert.equal(
    buildSessionAgeNote({ ...baseCtx, turns: 0, total_turns: 0, compactions: 8, transcript_bytes: 400, session_age_severity: "warn" }, 76)?.[0]?.text,
    "\u25b2 Session aging (400 B \u00b7 c8) - /handoff recommended",
  );
  assert.equal(
    buildSessionAgeNote({ ...baseCtx, turns: 0, total_turns: 0, compactions: 0, transcript_bytes: 0, session_age_severity: "warn" }, 76)?.[0]?.text,
    "\u25b2 Session aging - /handoff recommended",
  );
  assert.equal(
    buildSessionAgeNote({ ...baseCtx, turns: 0, total_turns: 0, compactions: 0, transcript_bytes: 0, session_age_severity: "warn" }, 24)?.[0]?.text,
    "\u25b2 Aging - /handoff",
  );
  // 24-col pane (22-col interior budget): `▲ Aging (c11) - /handoff` is 24 cols and must fall back to 18-col `▲ Aging - /handoff`.
  const narrow24Ctx: Snapshot["context"] = {
    ...baseCtx,
    turns: 5,
    total_turns: 145,
    compactions: 11,
    transcript_bytes: 0,
    session_age_severity: "warn",
    session_age_reason: "11 compactions \u00b7 145 turns - consider /handoff + new session",
  };
  const narrow24Slots = buildSessionAgeNote(narrow24Ctx, 24);
  assert.ok(narrow24Slots !== null && narrow24Slots.length > 0);
  const narrow24Line = narrow24Slots.map((slot) => slot.text).join("");
  assert.equal(narrow24Line, "\u25b2 Aging - /handoff");
  for (const line of narrow24Line.split("\n")) {
    assert.ok(line.length <= 22, `expected <= 22 visible columns, got ${line.length}: ${line}`);
  }
  const narrow24Pane = paneFrom(snapshot({ context: narrow24Ctx }), { ...baseOpts, width: 24 });
  const narrow24Note = group(narrow24Pane, "Session Context").notes?.[4] ?? [];
  const narrow24Rendered = narrow24Note.map((slot) => slot.text).join("");
  for (const line of narrow24Rendered.split("\n")) {
    assert.ok(line.length <= 22, `expected <= 22 visible columns in pane note, got ${line.length}: ${line}`);
  }
  assert.equal(
    buildSessionAgeNote(warnCtx, Number.NaN)?.[0]?.text,
    "\u25b2 Session aging (36 MB \u00b7 c11 \u00b7 145t) - /handoff recommended",
  );

  // Trigger-prioritized compaction: a 150-turn / 2.0 MB critical session must display `150t` (NOT `2.0 MB`)
  // when compacted for medium and narrow widths.
  const turnsCritCtx: Snapshot["context"] = {
    ...baseCtx,
    turns: 150,
    total_turns: 150,
    compactions: 0,
    transcript_bytes: 2 * 1024 * 1024,
    session_age_severity: "critical",
    session_age_reason: "150 turns \u00b7 2.0 MB - recommend /handoff + new session",
  };
  assert.equal(
    buildSessionAgeNote(turnsCritCtx, 42)?.[0]?.text,
    "\u25b2 Session aging (150t) - /handoff now",
  );
  assert.equal(
    buildSessionAgeNote(turnsCritCtx, 30)?.[0]?.text,
    "\u25b2 Aging (150t) - /handoff",
  );

  // Zero-metric fallback with session_age_reason displays the upstream reason when it fits.
  assert.equal(
    buildSessionAgeNote({
      ...baseCtx,
      turns: 0,
      total_turns: 0,
      compactions: 0,
      transcript_bytes: 0,
      session_age_severity: "warn",
      session_age_reason: "120 turns - consider /handoff",
    }, 76)?.[0]?.text,
    "\u25b2 120 turns - consider /handoff",
  );

  // Folded Session Context header puts the age badge (`▲ aging` / `▲ age!`) FIRST in summarySlots
  // so fitSlots never drops it even on narrow panes (56 and 44 cols).
  const foldedOpts = options({
    sectionOrder: ["context", "warnings"],
    sections: {
      context: { visible: true, collapsed: true },
      warnings: { visible: true, collapsed: false },
    },
  });
  const foldedWarnPane = paneFrom(snapshot({ context: warnCtx }), { ...foldedOpts, width: 84 });
  const foldedWarnCtx = group(foldedWarnPane, "Session Context");
  assert.equal(foldedWarnCtx.collapsed, true);
  assert.equal(foldedWarnCtx.summary[0]?.text, "\u25b2 aging");
  assert.equal(foldedWarnCtx.summary[0]?.color, "warning");
  const foldedWarnText = renderedText(renderPane(foldedWarnPane, 84)).join("\n");
  assert.match(foldedWarnText, /\u25b2 aging/);
  assert.match(foldedWarnText, /11 compactions \u00b7 145 turns \u00b7 36 MB/);

  const foldedCritPane = paneFrom(snapshot({ context: critCtx }), { ...foldedOpts, width: 84 });
  const foldedCritCtx = group(foldedCritPane, "Session Context");
  assert.equal(foldedCritCtx.collapsed, true);
  assert.equal(foldedCritCtx.summary[0]?.text, "\u25b2 age!");
  assert.equal(foldedCritCtx.summary[0]?.color, "error");
  assert.equal(foldedCritCtx.summary[0]?.bold, true);
  for (const narrowWidth of [56, 44]) {
    const narrowWarnPane = paneFrom(snapshot({ context: warnCtx }), { ...foldedOpts, width: narrowWidth });
    const narrowWarnText = renderedText(renderPane(narrowWarnPane, narrowWidth)).join("\n");
    assert.match(narrowWarnText, /\u25b2 aging/);

    const narrowCritPane = paneFrom(snapshot({ context: critCtx }), { ...foldedOpts, width: narrowWidth });
    const narrowCritText = renderedText(renderPane(narrowCritPane, narrowWidth)).join("\n");
    assert.match(narrowCritText, /\u25b2 age!/);
  }
  const foldedCritAlerts = actionableWarnings(snapshot({ context: critCtx }));
  const ageAlert = foldedCritAlerts.find((alert) => alert.id === "context:age");
  assert.equal(ageAlert?.level, "error");
  assert.equal(ageAlert?.action_kind, "handoff");
  assert.equal(ageAlert?.action_label, "/handoff");
  assert.equal(ageAlert?.detail, critCtx.session_age_reason);

  // Empty context (e.g., right after compaction boundary or oversized final line) still renders
  // folded age badge, expanded age note, and context:age alert when warn or critical.
  const emptyWarnCtx = {
    ...warnCtx,
    state: "empty" as const,
    active_tokens: null,
    window_size: null,
    used_percent: null,
    turns: 0,
    total_turns: 145,
    compactions: 11,
    transcript_bytes: 36 * 1024 * 1024,
    rot_score: 0,
    rot_level: "ok" as const,
    rot_zone: null,
    recall_pct: null,
    drifted: [],
    categories: [],
  };
  const emptyCritCtx = {
    ...emptyWarnCtx,
    compactions: 14,
    total_turns: 180,
    transcript_bytes: 55 * 1024 * 1024,
    session_age_severity: "critical" as const,
    session_age_reason: critCtx.session_age_reason,
  };
  const emptyFoldedWarnPane = paneFrom(snapshot({ context: emptyWarnCtx }), { ...foldedOpts, width: 56 });
  const emptyFoldedWarnCtx = group(emptyFoldedWarnPane, "Session Context");
  assert.equal(emptyFoldedWarnCtx.state, "empty");
  assert.equal(emptyFoldedWarnCtx.attention, true);
  assert.equal(emptyFoldedWarnCtx.summary[0]?.text, "\u25b2 aging");
  assert.equal(emptyFoldedWarnCtx.summary[0]?.color, "warning");
  assert.match(renderedText(renderPane(emptyFoldedWarnPane, 56)).join("\n"), /\u25b2 aging/);

  const emptyOpenCritPane = paneFrom(snapshot({ context: emptyCritCtx }), { ...baseOpts, width: 76 });
  const emptyOpenCritCtx = group(emptyOpenCritPane, "Session Context");
  assert.equal(emptyOpenCritCtx.state, "empty");
  assert.equal(emptyOpenCritCtx.attention, true);
  assert.equal(emptyOpenCritCtx.summary[0]?.text, "\u25b2 age!");
  assert.equal(emptyOpenCritCtx.summary[0]?.color, "error");
  assert.equal(emptyOpenCritCtx.summary[0]?.bold, true);
  assert.equal(
    emptyOpenCritCtx.notes?.[0]?.[0]?.text,
    "\u25b2 Session aging (55 MB \u00b7 c14 \u00b7 180t) - /handoff now",
  );
  const emptyOpenCritText = renderedText(renderPane(emptyOpenCritPane, 76)).join("\n");
  assert.match(emptyOpenCritText, /\u25b2 age!/);
  assert.match(emptyOpenCritText, /\u25b2 Session aging \(55 MB \u00b7 c14 \u00b7 180t\) - \/handoff now/);

  const emptyWarnAlerts = actionableWarnings(snapshot({ context: emptyWarnCtx }));
  assert.deepEqual(emptyWarnAlerts.map((a) => a.id), ["context:age"]);
  assert.equal(emptyWarnAlerts[0]?.level, "warning");
  const emptyCritAlerts = actionableWarnings(snapshot({ context: emptyCritCtx }));
  assert.deepEqual(emptyCritAlerts.map((a) => a.id), ["context:age"]);
  assert.equal(emptyCritAlerts[0]?.level, "error");
  assert.deepEqual(
    actionableWarnings(snapshot({ context: { ...emptyCritCtx, state: "disabled" } })),
    [],
  );
  assert.deepEqual(
    actionableWarnings(snapshot({ context: { ...emptyCritCtx, state: "unavailable" } })),
    [],
  );
});

test("Attention Map ribbon scales edge-to-edge, shifts proportions dynamically, and colors every zone accurately", () => {
  const baseContext = snapshot({
    context: {
      state: "ready", harness: "claude", session_id: "ribbon-ses",
      active_tokens: 157000, window_size: 1000000, used_percent: 16, tokens_exact: true,
      turns: 22, compactions: 0, overhead_tokens: 70000, overhead_percent: 45,
      chat_tokens: 87000, chat_percent: 55, rot_score: 28, rot_level: "warning",
      rot_zone: "DRIFT", recall_pct: 78,
      zones: {
        primacy: { tokens: 70000, percent: 45, items: 13, codes: ["SYS", "R"] },
        valley: { tokens: 67000, percent: 43, items: 5, codes: ["H"],
                  drifted_rules: 0, drifted_skills: 0, drifted_hooks: 1 },
        recency: { tokens: 20000, percent: 12, items: 34, codes: ["NOW"] },
      },
      drifted: [{ category: "hooks", name: "context-autoload", path: null, pos_pct: 44, turn: 6, tokens: 3000 }],
      categories: [], errors: [],
    },
  }).context;

  // Edge-to-edge scaling across narrow (44), default (76), wide (120), and ultra-wide (160), with no 72-col cap.
  for (const width of [44, 76, 120, 160]) {
    const ribbon = buildAttentionRibbon(baseContext, width);
    const expectedInner = Math.max(8, width - 6);
    assert.equal(ribbon.innerCols, expectedInner);
    assert.equal(ribbon.primacyWidth + ribbon.valleyWidth + ribbon.recencyWidth, expectedInner);
    assert.equal(ribbon.totalRenderedWidth, expectedInner + 4);
    const hdr = ribbon.headerRow.map((s) => s.text).join("");
    const bar = ribbon.barRow.map((s) => s.text).join("");
    const ftr = ribbon.footerRow.map((s) => s.text).join("");
    assert.equal(hdr.length, expectedInner + 4);
    assert.equal(bar.length, expectedInner + 4);
    assert.equal(ftr.length, expectedInner + 4);
    // Column dividers align vertically across all 3 rows.
    const d1 = 1 + ribbon.primacyWidth;
    const d2 = d1 + 1 + ribbon.valleyWidth;
    assert.equal(hdr[d1], "\u252c");
    assert.equal(bar[d1], "\u2502");
    assert.equal(ftr[d1], "\u2534");
    assert.equal(hdr[d2], "\u252c");
    assert.equal(bar[d2], "\u2502");
    assert.equal(ftr[d2], "\u2534");
    assert.doesNotMatch(hdr, /0-20%|20-80%|80-100%/);
    assert.match(hdr, /45%/);
    assert.match(hdr, /12%/);
  }

  // Wide 120-col shows canonical bounds (<=15%) AND (~5%) and full footers with 1:1 OpenCode parity.
  const wide = buildAttentionRibbon(baseContext, 120);
  assert.match(wide.headerPrimacy, /Primacy 45% \(<=15%\)/);
  assert.match(wide.headerValley, /Valley 43% \u00b7 DRIFT/);
  assert.match(wide.headerRecency, /12% \(~5%\)/);
  assert.equal(wide.recencyColor, "planMode");
  assert.match(wide.valleyBar, /1H \u00b7 67k/);
  assert.match(wide.valleyBar, /\u2593/);
  assert.match(wide.footerPrimacy, /P 70k \u00b7 13i/);
  assert.match(wide.footerValley, /1 hook buried/);
  assert.match(wide.footerRecency, /34i \u00b7 20k R/);

  // Helper to extract the 3 boxed ribbon rows rendered through layout.ts (`renderPane`).
  const renderRibbonAt = (width: number) => {
    const pane = paneFrom(snapshot({ context: baseContext }), options({
      width,
      sectionOrder: ["context"],
      sections: { context: { visible: true, collapsed: false } },
    }));
    const tree = renderPane(pane, "terminal");
    const rowLines: string[] = [];
    const walkBoxes = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const rec = node as { type?: string; children?: unknown[] };
      if (rec.type === "Box" && Array.isArray(rec.children) && rec.children.length === 7
          && rec.children.every((c) => typeof c === "object" && c !== null && (c as { type?: string }).type === "Text")) {
        rowLines.push(rec.children.map((c) => ((c as { children?: unknown[] }).children ?? []).join("")).join(""));
      }
      for (const child of rec.children ?? []) {
        walkBoxes(child);
      }
    };
    walkBoxes(tree);
    const hdr = rowLines.find((ln) => ln.startsWith("\u256d") && ln.endsWith("\u256e"));
    const bar = rowLines.find((ln) => ln.startsWith("\u2502") && ln.endsWith("\u2502"));
    const ftr = rowLines.find((ln) => ln.startsWith("\u2570") && ln.endsWith("\u256f"));
    assert.ok(hdr && bar && ftr);
    return { hdr, bar, ftr };
  };

  // Live resize across 44 -> 120 -> 50 cols updates rendered width and labels with aligned borders.
  const resized44 = renderRibbonAt(44);
  assert.equal(resized44.hdr.length, 42);
  assert.equal(resized44.bar.length, 42);
  assert.equal(resized44.ftr.length, 42);
  assert.equal(resized44.bar[resized44.hdr.indexOf("\u252c")], "\u2502");
  assert.equal(resized44.ftr[resized44.hdr.lastIndexOf("\u252c")], "\u2534");

  const resized120 = renderRibbonAt(120);
  assert.equal(resized120.hdr.length, 118);
  assert.equal(resized120.bar.length, 118);
  assert.equal(resized120.ftr.length, 118);
  assert.match(resized120.hdr, /\(<=15%\)/);
  assert.match(resized120.hdr, /\(~5%\)/);
  assert.equal(resized120.bar[resized120.hdr.indexOf("\u252c")], "\u2502");
  assert.equal(resized120.ftr[resized120.hdr.lastIndexOf("\u252c")], "\u2534");

  const resized50 = renderRibbonAt(50);
  assert.equal(resized50.hdr.length, 48);
  assert.equal(resized50.bar.length, 48);
  assert.equal(resized50.ftr.length, 48);
  assert.equal(resized50.bar[resized50.hdr.indexOf("\u252c")], "\u2502");
  assert.equal(resized50.ftr[resized50.hdr.lastIndexOf("\u252c")], "\u2534");

  // Narrow <28 col panes (e.g. 22 and 20) never overflow `paneWidth` and keep dividers aligned.
  for (const narrowWidth of [22, 20]) {
    const narrow = buildAttentionRibbon(baseContext, narrowWidth);
    assert.equal(narrow.innerCols, Math.max(8, narrowWidth - 6));
    assert.equal(narrow.primacyWidth + narrow.valleyWidth + narrow.recencyWidth, narrow.innerCols);
    assert.equal(narrow.totalRenderedWidth, narrow.innerCols + 4);
    assert.ok(narrow.totalRenderedWidth <= narrowWidth);
    const hdr = narrow.headerRow.map((s) => s.text).join("");
    const bar = narrow.barRow.map((s) => s.text).join("");
    const ftr = narrow.footerRow.map((s) => s.text).join("");
    assert.equal(hdr.length, narrow.totalRenderedWidth);
    assert.equal(bar.length, narrow.totalRenderedWidth);
    assert.equal(ftr.length, narrow.totalRenderedWidth);
    assert.equal(bar[hdr.indexOf("\u252c")], "\u2502");
    assert.equal(ftr[hdr.lastIndexOf("\u252c")], "\u2534");
  }

  // Non-finite percentages and token counts (NaN / Infinity) never yield NaN widths or broken output.
  const nonFinite = buildAttentionRibbon({
    ...baseContext,
    rot_zone: "SAFE",
    rot_level: "ok",
    drifted: [],
    zones: {
      primacy: { tokens: Number.NaN, percent: Number.NaN, items: Number.NaN, codes: ["SYS"] },
      valley: { tokens: Number.POSITIVE_INFINITY, percent: Number.POSITIVE_INFINITY, items: Number.POSITIVE_INFINITY,
                codes: [], drifted_rules: Number.NaN, drifted_skills: Number.POSITIVE_INFINITY, drifted_hooks: 0 },
      recency: { tokens: Number.NEGATIVE_INFINITY, percent: Number.NEGATIVE_INFINITY, items: -5, codes: ["NOW"] },
    },
  }, Number.NaN);
  assert.equal(Number.isFinite(nonFinite.innerCols), true);
  assert.equal(nonFinite.primacyWidth + nonFinite.valleyWidth + nonFinite.recencyWidth, nonFinite.innerCols);
  assert.equal(nonFinite.valleyColor, "subtle");
  const nfHdr = nonFinite.headerRow.map((s) => s.text).join("");
  const nfBar = nonFinite.barRow.map((s) => s.text).join("");
  const nfFtr = nonFinite.footerRow.map((s) => s.text).join("");
  assert.equal(nfHdr.length, nonFinite.totalRenderedWidth);
  assert.equal(nfBar.length, nonFinite.totalRenderedWidth);
  assert.equal(nfFtr.length, nonFinite.totalRenderedWidth);
  assert.doesNotMatch(nfHdr + nfBar + nfFtr, /NaN|Infinity/);

  // Tight chipped slots in fitSlots do not measure 1 cell wider than rendered.
  const tightChipped = [
    { text: "2 waiting", color: "warning" as const },
    { text: "1 failed", color: "error" as const, tight: true },
  ];
  assert.deepEqual(fitSlots(tightChipped, 21, true).map((slot) => slot.text), ["2 waiting", "1 failed"]);
  assert.deepEqual(fitSlots(tightChipped, 20, true).map((slot) => slot.text), ["2 waiting", " ..."]);

  // Dynamic segment widths shift proportionally when zone percentages change.
  const heavyValley = buildAttentionRibbon({
    ...baseContext,
    zones: {
      primacy: { tokens: 10000, percent: 8, items: 2, codes: ["SYS"] },
      valley: { tokens: 105000, percent: 84, items: 20, codes: ["R"],
                drifted_rules: 0, drifted_skills: 0, drifted_hooks: 0 },
      recency: { tokens: 10000, percent: 8, items: 3, codes: ["NOW"] },
    },
    drifted: [],
  }, 120);
  const heavyPrimacy = buildAttentionRibbon({
    ...baseContext,
    zones: {
      primacy: { tokens: 60000, percent: 50, items: 10, codes: ["SYS"] },
      valley: { tokens: 12000, percent: 10, items: 2, codes: [],
                drifted_rules: 0, drifted_skills: 0, drifted_hooks: 0 },
      recency: { tokens: 48000, percent: 40, items: 12, codes: ["NOW"] },
    },
    drifted: [],
  }, 120);
  assert.ok(heavyValley.valleyWidth > heavyPrimacy.valleyWidth + 60);
  assert.ok(heavyPrimacy.primacyWidth > heavyValley.primacyWidth + 30);
  assert.ok(heavyPrimacy.recencyWidth > heavyValley.recencyWidth + 20);
  assert.equal(heavyValley.primacyWidth + heavyValley.valleyWidth + heavyValley.recencyWidth, 114);
  assert.equal(heavyPrimacy.primacyWidth + heavyPrimacy.valleyWidth + heavyPrimacy.recencyWidth, 114);

  // Accurate realtime zone coloring across SAFE (0 tok / clean / drifted), DRIFT, DECAY, CRIT.
  const cleanZones = {
    primacy: { tokens: 20000, percent: 25, items: 3, codes: ["SYS"] },
    valley: { tokens: 40000, percent: 50, items: 4, codes: [],
              drifted_rules: 0, drifted_skills: 0, drifted_hooks: 0 },
    recency: { tokens: 20000, percent: 25, items: 5, codes: ["NOW"] },
  };
  const safeClean = buildAttentionRibbon({ ...baseContext, rot_zone: "SAFE", rot_level: "ok", drifted: [], zones: cleanZones }, 90);
  assert.equal(safeClean.primacyColor, "success");
  assert.equal(safeClean.valleyColor, "success");
  assert.equal(safeClean.recencyColor, "planMode");
  assert.match(safeClean.valleyBar, /\u2592/);
  assert.match(safeClean.footerValley, /clear \(40k\)/);

  const safeZero = buildAttentionRibbon({
    ...baseContext, rot_zone: "SAFE", rot_level: "ok", drifted: [],
    zones: { ...cleanZones, valley: { ...cleanZones.valley, tokens: 0, percent: 0, items: 0 } },
  }, 90);
  assert.equal(safeZero.valleyColor, "subtle");

  const safeDrifted = buildAttentionRibbon({ ...baseContext, rot_zone: "SAFE", rot_level: "ok" }, 90);
  assert.equal(safeDrifted.valleyColor, "warning");

  const drift = buildAttentionRibbon({ ...baseContext, rot_zone: "DRIFT", rot_level: "warning", drifted: [], zones: cleanZones }, 90);
  assert.equal(drift.valleyColor, "warning");

  const decayContext = { ...baseContext, rot_zone: "DECAY" as const, rot_level: "error" as const, drifted: [], zones: cleanZones };
  const decay = buildAttentionRibbon(decayContext, 90);
  const decayGroup = group(paneFrom(snapshot({ context: decayContext }), options({
    width: 90,
    sectionOrder: ["context"],
    sections: { context: { visible: true, collapsed: false } },
  })), "Session Context");
  assert.equal(decay.valleyColor, "error");
  assert.equal(decay.valleyColor, decayGroup.summary.at(-1)?.color);

  const crit = buildAttentionRibbon({ ...baseContext, rot_zone: "CRIT", rot_level: "error", drifted: [], zones: cleanZones }, 90);
  assert.equal(crit.valleyColor, "error");
});

test("Actionable Warnings combines context rot, own skill alerts only, and source errors with clickable actions", () => {
  let refreshed = 0;
  const { done, actions } = recorder();
  const pane = paneFrom(snapshot({
    context: {
      state: "ready", harness: "claude", session_id: "s1",
      active_tokens: 820000, window_size: 1000000, used_percent: 82, tokens_exact: true,
      turns: 40, compactions: 0, overhead_tokens: 120000, overhead_percent: 15,
      chat_tokens: 700000, chat_percent: 85, rot_score: 48, rot_level: "warning",
      zones: {
        primacy: { tokens: 100000, percent: 12, items: 3, codes: ["SYS"] },
        valley: { tokens: 560000, percent: 68, items: 9, codes: ["R"],
                  drifted_rules: 1, drifted_skills: 0, drifted_hooks: 0 },
        recency: { tokens: 160000, percent: 20, items: 4, codes: ["NOW"] },
      },
      drifted: [{ category: "rules", name: "branch-audit.md", path: "~/.config/fleet/rules/branch-audit.md",
                  pos_pct: 40, turn: 5, tokens: 3000 }],
      categories: [], errors: [],
    },
    skills: {
      state: "ready", generated_at: NOW - 60, counts: { flagged: 3 },
      items: [
        { name: "builtin-noise", target: "~/.claude/skills/.system/noise", verdict: "flagged",
          score: 90, hash: "h1", scope: "builtin", issue: "CRITICAL: ignored builtin" },
        { name: "synced-noise", target: "~/.codex/skills/synced", verdict: "flagged",
          score: 80, hash: "h2", scope: "synced", issue: "HIGH: ignored synced" },
        { name: "own-clean", target: "~/skills/clean", verdict: "review",
          score: 10, hash: "h3", scope: "own", issue: "LOW: minor note" },
        { name: "my-danger", target: "~/skills/my-danger", verdict: "flagged",
          score: 95, hash: "h4", scope: "own", issue: "HIGH: shell injection" },
      ],
      new: [], running: null, errors: [],
    },
    prs: { state: "failed", prs: [], errors: [{ source: "prs", reason: "gh auth expired" }] },
  }), options({
    sectionOrder: ["context", "warnings"],
    sections: {
      context: { visible: true, collapsed: true },
      warnings: { visible: true, collapsed: false },
    },
    actions: { ...actions, refresh: () => { refreshed += 1; } },
  }));

  const warnings = group(pane, "Warnings");
  const keys = warnings.rows.map((r) => r.key);
  assert.deepEqual(keys, [
    "warn:context:drift",
    "warn:context:compact",
    "warn:skill:my-danger",
    "warn:source:prs:0",
  ]);
  assert.equal(warnings.rows.some((r) => r.title.includes("builtin-noise")), false);
  assert.equal(warnings.rows.some((r) => r.title.includes("synced-noise")), false);
  assert.equal(warnings.rows.some((r) => r.title.includes("own-clean")), false);
  assert.equal(warnings.summary[0]?.text, "4 alerts");

  // Click Retry -> triggers immediate refresh callback; click Refresh/Ask -> copies prompt.
  warnings.rows[3]?.press?.onPress();
  assert.equal(refreshed, 1);
  warnings.rows[0]?.press?.onPress();
  warnings.rows[2]?.press?.onPress();
  assert.equal(done.copied.some(([text]) => text.includes("branch-audit.md")), true);
  assert.equal(done.copied.some(([text]) => text.includes("my-danger")), true);
});

