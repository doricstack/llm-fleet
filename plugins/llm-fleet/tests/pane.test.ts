/**
 * The pane, mounted through the host's own test kit.
 *
 * The unit suite drives the entry with a stub, which proves the contract the
 * entry holds but says nothing about whether the surface draws what it returns.
 * This mounts the pane the way the host mounts it and reads the drawing back, so
 * a tree the surface will not draw fails here rather than in a session where the
 * only sign is an empty frame.
 *
 * The engine the test runs under answers only the nouns a test mocks, so the
 * clock is mocked here: without it the render hook is skipped, which is how the
 * kit reports a noun a plugin reached for and the test never provided. The read
 * command is not mocked, so what this can assert is the state the pane draws
 * when the machine did not answer. That is the point: the assertion names the
 * sentence the pane draws, so a pane that drew a title over nothing, or claimed
 * to be reading forever, would fail here.
 *
 * A populated drawing is proved through the store instead, which the kit does
 * answer. The pane opens on the reading the last session left, so seeding that
 * value is what puts rows, counts and their theme keys in front of the surface's
 * own table: a pane whose rows the terminal will not draw fails here.
 *
 * Run with: claude plugin test plugins/llm-fleet
 */

import { expect, mock, test } from "claude-code/testing";

import { HIDDEN_KEY, READING_KEY, REPLIED_KEY } from "../hooks/llm-fleet.js";

// Each case mounts the real plugin. Cold starts on a loaded host can exceed five seconds.
const HOST_CASE = { timeoutMs: 30_000 };

const PANE_PROPS = {
  title: "llm-fleet",
  isFocused: true,
  bodyColumns: 120,
  placement: "dock",
} as const;

const AT = 1790000000;

/** What the read command prints, as the readers print it. */
const READING = {
  generated_at: AT,
  roster: {
    state: "ready",
    providers: { one: { state: "ready", jobs: 1 } },
    jobs: [{
      provider: "one", id: "job-1", name: "Review adapter behavior", state: "working",
      label: "Working", started_at: AT - 600, last_seen_at: AT - 5, folder: "/tmp/p",
    }],
    sources: { jobs: "ready", interactive: "empty" },
    interactive: { one: 1 },
  },
  prs: { state: "empty" },
  skills: { state: "empty" },
  worktrees: { state: "empty" },
};

test("the pane draws what it could not read rather than an empty fleet", HOST_CASE, async ($, on) => {
  mock.clock(on);
  const pane = await $.ui.mount({
    plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
    props: PANE_PROPS as never,
  });
  const drawn = await pane.drawn();
  expect(drawn).toBeDefined();
  const text = JSON.stringify(drawn);
  expect(text).toContain("llm-fleet");
  // The read has no implementation under the kit, so the pane must say the
  // machine did not answer. A drawing that only carried the title would pass a
  // check for the title alone.
  expect(text).toContain("the read did not answer");
  expect(text).not.toContain("Reading the machine");
});

/**
 * The surfaces this pane is mounted on.
 *
 * The layout draws one view model for each, and a surface the pane cannot be
 * mounted on is one thing; a surface it is mounted on and quietly draws wrong is
 * another. Every case that presses or reads a row runs on each, so a fault
 * one surface alone has is a failure here rather than a report from whoever
 * opened it there.
 */
const SURFACES = ["terminal", "desktop", "vscode", "mobile"] as const;

test("the pane draws a reading, not just a sentence, through the surface's own table", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING } });
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({
      plugin: "llm-fleet", surface, component: "Pane", requestId: "fleet",
      props: PANE_PROPS as never,
    });
    const drawn = await pane.drawn();
    const text = JSON.stringify(drawn);
    // The parts a failed read never reaches, and the ones a host refuses when a
    // color or a prop is not in its table. Each is read off the node that should
    // carry it rather than off the whole drawing: searching everything would pass
    // on a count from a group summary and a color from an unrelated row.
    expect(text).not.toContain("Reading the machine");
    expect(texts(drawn).some((value) => value.startsWith("Updated"))).toBe(true);
    // The head carries the figures in its own block under the inbox and the
    // headroom table (0.4.34), and on the title's line only when neither is
    // drawn: the count on its card, and the words for what it counts.
    expect(texts(drawn)).toContain("Working sessions");
    expect(texts(drawn)).toContain("1");
    const row = rowHolding(drawn, "Review adapter behavior", "Working");
    expect(row).not.toBeNull();
    expect(texts(row)).toContain("Working");
    expect(colorsIn(row).length).toBeGreaterThan(0);
  }
});

type Drawn = { type?: string; props?: Record<string, unknown>; children?: unknown };

/** Every string the drawing holds, in the order the surface would draw them. */
function texts(node: unknown): string[] {
  if (typeof node === "string") {
    return [node];
  }
  if (node === null || typeof node !== "object") {
    return [];
  }
  const children = (node as Drawn).children;
  return (Array.isArray(children) ? children : [children]).flatMap(texts);
}

/** Every color the drawing paints with, under `node`. */
function colorsIn(node: unknown, found: string[] = []): string[] {
  if (node === null || typeof node !== "object") {
    return found;
  }
  const record = node as Drawn;
  const color = record.props?.color;
  if (typeof color === "string") {
    found.push(color);
  }
  const children = Array.isArray(record.children) ? record.children : [record.children];
  for (const child of children) {
    colorsIn(child, found);
  }
  return found;
}

/**
 * The innermost box holding both a row's title and its right slot.
 *
 * Innermost is the point: every box above the row holds the same two strings,
 * and the row is the one whose own direction decides whether they share a line.
 */
function rowHolding(node: unknown, title: string, slot: string): Drawn | null {
  if (node === null || typeof node !== "object") {
    return null;
  }
  const record = node as Drawn;
  const children = Array.isArray(record.children) ? record.children : [record.children];
  for (const child of children) {
    const inner = rowHolding(child, title, slot);
    if (inner !== null) {
      return inner;
    }
  }
  const inside = texts(record);
  return inside.includes(title) && inside.includes(slot) ? record : null;
}

test("pressing a section heading folds that section, through the host", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING } });
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({
      plugin: "llm-fleet", surface, component: "Pane", requestId: "fleet",
      props: PANE_PROPS as never,
    });
    expect(JSON.stringify(await pane.drawn())).toContain("Review adapter behavior");
    // A real press on the heading the pane drew, run by the host the way a
    // person's press is: the row goes, and the heading says which way it folded.
    await pane.press({ key: "fleet.section.sessions" });
    const folded = JSON.stringify(await pane.drawn());
    expect(folded).not.toContain("Review adapter behavior");
    expect(folded).toContain("\u25b8");
    expect(folded).toContain("Background sessions");
    await pane.press({ key: "fleet.section.sessions" });
    const open = JSON.stringify(await pane.drawn());
    expect(open).toContain("Review adapter behavior");
    expect(open).toContain("\u25be");
    expect(open).toContain("Background sessions");
  }
});

test("pressing Collapse all folds every section, through the host", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING } });
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({
      plugin: "llm-fleet", surface, component: "Pane", requestId: "fleet",
      props: PANE_PROPS as never,
    });
    await pane.press({ key: "fleet.all.collapse" });
    const folded = JSON.stringify(await pane.drawn());
    expect(folded).not.toContain("Review adapter behavior");
    expect(folded).toContain("\u25b8");
    expect(folded).toContain("Background sessions");
    await pane.press({ key: "fleet.all.expand" });
    const open = JSON.stringify(await pane.drawn());
    expect(open).toContain("Review adapter behavior");
    expect(open).toContain("\u25be");
    expect(open).toContain("Background sessions");
  }
});

test("a press puts a section away and the picker brings it back, through the host", HOST_CASE, async ($, on) => {
  const clock = mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING } });
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({
      plugin: "llm-fleet", surface, component: "Pane", requestId: "fleet",
      props: PANE_PROPS as never,
    });
    expect(JSON.stringify(await pane.drawn())).toContain("Review adapter behavior");
    // A real press on the picker's own control, run by the host the way a
    // person's press is: the name stays and goes dim at once, and the section
    // it names slides out with its rows.
    await pane.press({ key: "fleet.hide.sessions" });
    const pressed = await pane.drawn();
    expect(JSON.stringify(pressed)).toContain("Background sessions");
    const item = buttonWith(pressed, "fleet.hide.sessions");
    expect(item).not.toBeNull();
    expect(item?.props?.dimColor).toBe(true);
    await clock.advance(400);
    const drawn = await pane.drawn();
    const putAway = JSON.stringify(drawn);
    expect(putAway).not.toContain("Review adapter behavior");
    expect(putAway).toContain("Background sessions");
    expect(buttonWith(drawn, "fleet.hide.sessions")?.props?.dimColor).toBe(true);
    // The same press brings it back, and the picker says so.
    await pane.press({ key: "fleet.hide.sessions" });
    const back = await pane.drawn();
    expect(JSON.stringify(back)).toContain("Review adapter behavior");
    expect(buttonWith(back, "fleet.hide.sessions")?.props?.dimColor).not.toBe(true);
  }
});

/** The button a press is addressed to, wherever the surface drew it. */
function buttonWith(node: unknown, key: string):
    { props?: { key?: string; dimColor?: unknown }; children?: unknown[] } | null {
  if (node === null || typeof node !== "object") {
    return null;
  }
  const record = node as { type?: string; props?: { key?: string; dimColor?: unknown };
                           children?: unknown[] };
  if (record.type === "Button" && record.props?.key === key) {
    return record;
  }
  for (const child of record.children ?? []) {
    const found = buttonWith(child, key);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

test("a row the surface has room for keeps its title and its right slot on one line", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING } });
  const pane = await $.ui.mount({
    plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
    props: { ...PANE_PROPS, bodyColumns: 120 } as never,
  });
  const row = rowHolding(await pane.drawn(), "Review adapter behavior", "Working");
  expect(row).not.toBeNull();
  // The direction is asserted, not merely the absence of the other one: a row
  // that named no direction at all would pass a check for "not column", and a
  // row the pane went narrow over would stack here. A row that lost its right
  // slot would not be found at all.
  expect(row?.props?.flexDirection).toBe("row");
});

test("a row wider than the surface has room for stacks rather than dropping its right slot", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING } });
  const pane = await $.ui.mount({
    plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
    props: { ...PANE_PROPS, bodyColumns: 40 } as never,
  });
  const row = rowHolding(await pane.drawn(), "Review adapter behavior", "Working");
  // Both halves are still there, one above the other. A narrow row that dropped
  // the state, or one whose title was cut to fit, fails here.
  expect(row).not.toBeNull();
  expect(row?.props?.flexDirection).toBe("column");
});

/** What the band is handed: room for one line, no survey, a turn running. */
const BAND_PROPS = {
  hasSurvey: false,
  isWorking: true,
  maxRows: 10,
  bodyColumns: 140,
} as const;

/**
 * The band's switch, pressed through the host.
 *
 * The switch exists because a typed command waits behind a running turn and a
 * press does not, so the case runs with a turn running and proves the press
 * alone opens the pane, then closes it, and that the band says which way it
 * went each time. The engine's pane calls are answered here, beneath the
 * plugin, which is where a session answers them.
 */
/**
 * The band's figure is a look at what it counts, not a mode.
 *
 * A press opens the pane narrowed to the rows the figure counted; the same
 * press widens it again while the pane stays open. Without that second press a
 * band figure stranded the pane on one state, and nothing inside it said how to
 * get back.
 */
test("the band's figure narrows the pane it opens, and the same press widens it", HOST_CASE, async ($, on) => {
  const clock = mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const open: string[] = [];
  on("session.id", () => ({ value: "another-session" }) as never);
  on("ui.panes", () => ({ value: open.map((id) => ({ id })) }) as never);
  // The host opens a pane that is already open as a no-op, so the stand-in for
  // it does the same: a duplicate would make the second press look like a
  // second open.
  on("ui.open", (_engine, e) => {
    const id = (e as { id: string }).id;
    if (!open.includes(id)) {
      open.push(id);
    }
    return { value: { isPlaced: true } } as never;
  });
  on("ui.close", (_engine, e) => {
    const at = open.indexOf((e as { id: string }).id);
    if (at >= 0) {
      open.splice(at, 1);
    }
    return { value: undefined } as never;
  });
  const band = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal",
                                  component: "AbovePrompt", props: BAND_PROPS as never });
  // One mount, drawn again as the state changes: the kit refuses a second live
  // instance under the same requestId, and a drawing reads the state it lands on.
  const mounted = await $.ui.mount({
    plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
    props: WIDE as never });
  const pane = async () => texts(await mounted.drawn()).join("\n");
  expect(open).toEqual([]);
  await band.press({ key: "fleet.band.focus.working" });
  expect(open).toEqual(["fleet"]);
  // Narrowed: the working job is drawn, and the waiting row and the pull
  // request, which the figure did not count, are not. A dropped row slides out
  // rather than vanishing, so the pane is read once the slide has run.
  await pane();
  await clock.advance(400);
  const narrowed = await pane();
  expect(narrowed).toContain("Review adapter behavior");
  expect(narrowed).not.toContain("Draft the migration");
  expect(narrowed).not.toContain("Speed up the reader");
  // The same press widens it, and the pane stays open rather than closing: the
  // press is the figure's, and the switch above is the way to shut the pane.
  await band.press({ key: "fleet.band.focus.working" });
  expect(open).toEqual(["fleet"]);
  const widened = await pane();
  expect(widened).toContain("Speed up the reader");
  await band.press({ key: "fleet.band.focus.working" });
  expect(open).toEqual(["fleet"]);
});

test("the band's switch opens and closes the pane with a press, mid-turn", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING } });
  const open: string[] = [];
  on("session.id", () => ({ value: "another-session" }) as never);
  on("ui.panes", () => ({ value: open.map((id) => ({ id })) }) as never);
  on("ui.open", (_engine, e) => {
    open.push((e as { id: string }).id);
    return { value: { isPlaced: true } } as never;
  });
  on("ui.close", (_engine, e) => {
    const at = open.indexOf((e as { id: string }).id);
    if (at >= 0) {
      open.splice(at, 1);
    }
    return { value: undefined } as never;
  });
  for (const surface of SURFACES) {
    open.length = 0;
    const band = await $.ui.mount({ plugin: "llm-fleet", surface, component: "AbovePrompt",
                                    props: BAND_PROPS as never });
    expect(JSON.stringify(await band.drawn())).toContain("Open llm-fleet");
    // The figures beside the switch are the reading's, on the band as on the pane.
    expect(texts(await band.drawn())).toContain("1 working");
    await band.press({ key: "fleet.band.toggle" });
    expect(open).toEqual(["fleet"]);
    expect(JSON.stringify(await band.drawn())).toContain("Close llm-fleet");
    await band.press({ key: "fleet.band.toggle" });
    expect(open).toEqual([]);
    expect(JSON.stringify(await band.drawn())).toContain("Open llm-fleet");
  }
});

test("the band yields to a survey", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING } });
  // The engine's own band, beneath the plugin: what a session draws when the
  // fleet hands the band on.
  on("ui.render", { component: "AbovePrompt" }, () => ({
    type: "Text", props: {}, children: ["the engine's own band"],
  }) as never);
  for (const surface of SURFACES) {
    const band = await $.ui.mount({ plugin: "llm-fleet", surface, component: "AbovePrompt",
                                    props: { ...BAND_PROPS, hasSurvey: true } as never });
    const drawn = JSON.stringify(await band.drawn());
    expect(drawn).toContain("the engine's own band");
    expect(drawn).not.toContain("fleet.band.toggle");
  }
});

/**
 * A command's words, as the engine hands them over.
 *
 * The engine names what followed the command `args`. A plugin that read it
 * under any other name hears every `/llm-fleet unhide` as a bare `/llm-fleet`, and a
 * stub written from the same wrong name agrees with it, so this runs the
 * command through the engine's own call.
 */
test("/llm-fleet unhide brings back what was dismissed, through the engine's command", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING }, [HIDDEN_KEY]: ["job:x:blocked"] });
  on("session.id", () => ({ value: "another-session" }) as never);
  const opened: string[] = [];
  on("ui.panes", () => ({ value: [] }) as never);
  on("ui.open", (_engine, e) => {
    opened.push((e as { id: string }).id);
    return { value: { isPlaced: true } } as never;
  });
  // The dismissal is read at startup, which is where a session reads it.
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);
  const ran = await $.command.run({ command: "llm-fleet", args: "unhide" } as never);
  expect(JSON.stringify(ran)).toContain("shown again");
  expect(opened).toEqual([]);
});

/** What the alerts helper says about speech on a machine that has it. */
const VOICES = {
  state: "ready", reason: null, group: "female", voice: null,
  voices: { female: ["af_sky", "af_kore"], male: ["am_michael"] },
  speakMs: 93_200,
};

/**
 * `/speak` through the engine: the helper is asked for the voices, a line is
 * synthesized to a file, the engine reads its bytes and plays them, and the
 * file is discarded. Each of those is the engine's own call, answered beneath
 * the plugin, so a name or a shape the engine does not have fails here.
 */
test("/speak picks a voice, says hello in it, and keeps the pick", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  // Speech is on, since a pick chooses a voice and never the switch itself:
  // the store holds the time of the press that turned it on.
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING }, "speech.on": AT });
  on("session.id", () => ({ value: "another-session" }) as never);
  const runs: string[][] = [];
  on("process.run", (_engine, e) => {
    const argv = (e as { argv: string[] }).argv;
    runs.push(argv);
    const verb = argv[2];
    const stdout = verb === "voices" ? JSON.stringify(VOICES)
      : verb === "speak" ? JSON.stringify({ file: "/tmp/fleet-speak-abc.wav", reason: null })
      : JSON.stringify(READING);
    return { value: { exitCode: 0, stdout, stderr: "" } } as never;
  });
  const read: string[] = [];
  on("fs.read", (_engine, e) => {
    read.push((e as { path: string }).path);
    return { value: { base64: "UklGRg==" } } as never;
  });
  const played: unknown[] = [];
  on("audio.play", (_engine, e) => {
    played.push(e);
    return { value: undefined } as never;
  });
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);
  const ran = await $.command.run({ command: "speak", args: "male" } as never);
  expect(JSON.stringify(ran)).toContain("llm-fleet speaks as am_michael now.");
  const speakRun = runs.find((argv) => argv[2] === "speak");
  expect(speakRun?.includes("--voice=am_michael")).toBe(true);
  expect(read).toEqual(["/tmp/fleet-speak-abc.wav"]);
  expect(played.length).toBe(1);
  expect(runs.some((argv) => argv[2] === "discard" && argv[3] === "/tmp/fleet-speak-abc.wav"))
    .toBe(true);
  const status = await $.command.run({ command: "speak", args: "" } as never);
  expect(JSON.stringify(status)).toContain("llm-fleet speaks as am_michael.");
});

/**
 * This session's figures come from the engine's own session calls, answered
 * beneath the plugin, so a call the engine does not have fails here rather than
 * leaving the section empty in a session.
 */
test("this session's section draws the engine's cost and model", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING } });
  on("session.id", () => ({ value: "another-session" }) as never);
  on("session.usage", () => ({ value: { startedAt: AT * 1000 - 600000, cost: { usd: 3.75 },
    context: { window: 200000, percent: 40 }, rateLimits: [] } }) as never);
  on("session.model", () => ({ value: "claude-opus-5-5" }) as never);
  on("session.version", () => ({ value: { version: "2.1.296" } }) as never);
  on("process.run", () => ({ value: { exitCode: 0, stdout: JSON.stringify(READING), stderr: "" } }) as never);
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane",
                                  requestId: "fleet", props: { ...PANE_PROPS, bodyColumns: 140 } as never });
  let drawn = "";
  for (let attempt = 0; attempt < 20 && !drawn.includes("$3.75"); attempt += 1) {
    drawn = JSON.stringify(await pane.drawn());
  }
  expect(drawn).toContain("$3.75");
  // The model is said the way a person says it, and the section opens with tiles.
  expect(drawn).toContain("\"opus 5.5\"");
  expect(drawn).not.toContain("claude-opus-5-5");
  expect(drawn).toContain("\"Cost (API)\"");
});

/** Every node of a drawing of one element type, depth first. */
function ofType(node: unknown, type: string, found: Drawn[] = []): Drawn[] {
  if (node === null || typeof node !== "object") {
    return found;
  }
  const record = node as Drawn;
  if (record.type === type) {
    found.push(record);
  }
  const children = Array.isArray(record.children) ? record.children : [record.children];
  for (const child of children) {
    ofType(child, type, found);
  }
  return found;
}

/**
 * The desktop draws a tile as a vector and the terminal as a bordered box, from
 * the same reading. The drawing is mounted through the host on each surface, so
 * an Svg the desktop's table refuses, or one handed to the terminal, which has
 * no Svg at all, fails here rather than as a blank pane.
 */
test("the desktop draws this session's tiles as vectors, and the terminal as text", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: READING } });
  on("session.id", () => ({ value: "another-session" }) as never);
  on("session.usage", () => ({ value: { startedAt: AT * 1000 - 600000, cost: { usd: 3.75 },
    context: { window: 200000, percent: 40 }, rateLimits: [] } }) as never);
  on("session.model", () => ({ value: "claude-opus-5-5" }) as never);
  on("session.version", () => ({ value: { version: "2.1.296" } }) as never);
  on("process.run", () => ({ value: { exitCode: 0, stdout: JSON.stringify(READING), stderr: "" } }) as never);
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({ plugin: "llm-fleet", surface, component: "Pane", requestId: "fleet",
                                    props: { ...PANE_PROPS, bodyColumns: 140 } as never });
    let drawn: unknown = null;
    for (let attempt = 0; attempt < 20 && !JSON.stringify(drawn).includes("$3.75"); attempt += 1) {
      drawn = await pane.drawn();
    }
    const vectors = ofType(drawn, "Svg");
    if (surface !== "terminal") {
      const cost = vectors.find((node) => node.props?.alt === "Cost (API): $3.75");
      expect(cost).toBeDefined();
      expect(String(cost?.props?.source)).toContain("$3.75");
      expect(String(cost?.props?.source).startsWith("<svg ")).toBe(true);
    } else {
      // The tile's own words, which a terminal Svg would have drawn as nothing:
      // the engine completes the terminal's table with an Svg that is a fragment.
      expect(vectors.length).toBe(0);
      expect(texts(drawn)).toContain("Cost (API)");
      expect(texts(drawn)).toContain("$3.75");
    }
  }
});


/**
 * A reading with something to press on every kind of row: a waiting job with a
 * question and a suggested reply, a working job running subagent tasks, a job
 * that finished, a worktree with a cleanup line and one without, a pull request
 * with a page, a skill scan with its report command, and a branch tried again
 * after a failure.
 */
const ATTACH = "CLAUDE_CONFIG_DIR=/srv/provider-one claude attach job-2";
const WAITING = {
  provider: "one", id: "job-2", name: "Draft the migration", state: "blocked",
  label: "One", started_at: AT - 900, since: AT - 300, session_id: "job-2-session",
  needs: "Merge now or wait for review?", needs_hash: "hash-merge-or-wait",
  suggested_reply: "wait for review", attach_command: ATTACH,
};
/** What the helper says the waiting job asks now: the same question, in the same session. */
const STILL_ASKING = { state: "ready", needs: WAITING.needs, needsHash: WAITING.needs_hash,
                       sessionId: WAITING.session_id, held: true, reason: null };
const RICH = {
  ...READING,
  roster: {
    ...READING.roster,
    jobs: [
      WAITING,
      { provider: "one", id: "job-1", name: "Review adapter behavior", state: "working",
        label: "One", started_at: AT - 600, activity: "busy",
        attach_command: "CLAUDE_CONFIG_DIR=/srv/provider-one claude attach job-1",
        fan: [{ kind: "agent", label: "Read the adapter tests", startedAt: (AT - 120) * 1000 },
              { kind: "shell", label: "finished already", startedAt: (AT - 300) * 1000,
                doneAt: (AT - 200) * 1000 }] },
      { provider: "one", id: "job-3", name: "Tidy the changelog", state: "done", label: "One",
        started_at: AT - 7200, since: AT - 3600, detail: "Changelog trimmed to the release." },
    ],
    interactive: { one: 2 },
  },
  prs: { state: "ready", prs: [{ repo: "acme/app", number: 42, title: "Speed up the reader",
                                 branch: "speed", head: "abc", is_draft: false, checks: "pass" }] },
  skills: { state: "ready", generated_at: AT - 600, running: null, new: [], items: [],
            counts: { clean: 10, flagged: 2, review: 3, failed: 1, reviewed: 4 },
            report_command: "python3 \"$HOME\"/scan.py report" },
  worktrees: { state: "ready", worktrees: [
    { name: "lane-a", path: "/w/lane-a", branch: "feat/a", state: "merged", merged: true,
      archived: false, held: false, change_state: "PUSHED", change_owner: "codex",
      change_updated_at: AT - 7200, cleanup_command: "tool cleanup --worktree /w/lane-a" },
    { name: "lane-b", path: "/w/lane-b", branch: "", state: "unknown", merged: false,
      archived: false, held: null, error: "git timed out", cleanup_command: "" },
  ] },
  pane: {
    state: "ready",
    order: ["sessions", "session", "pacer", "prs", "skills", "worktrees", "warnings"],
    sections: Object.fromEntries(["sessions", "session", "pacer", "prs", "skills", "worktrees", "warnings"]
      .map((name) => [name, { visible: true, collapsed: false, maxRows: 8 }])),
    repliedLimit: 5,
  },
  alerts: { state: "ready", toast: true, notify: false, toastMs: 8000, copyToastMs: 4321,
            snapshotMs: 3000, snapshotSeconds: 20, liveMs: 1000, synthesisMs: 30000 },
};

/** The hooks a case registers beneath the plugin, as loosely as the kit takes them. */
type Beneath = (event: string, hook: (engine: unknown, e: unknown) => unknown) => void;

/** The props a pane is mounted with when it has room for every row of the rich reading. */
const WIDE = { ...PANE_PROPS, bodyColumns: 140 } as const;

/** The engine calls a press makes, answered beneath the plugin and recorded. */
function answerPresses(hooks: unknown,
                       options: { copies?: boolean; question?: unknown; delivered?: boolean;
                                  questionExit?: number } = {}) {
  const on = hooks as Beneath;
  const copied: { text: string; surface?: string }[] = [];
  const toasts: { text: string; timeoutMs?: number }[] = [];
  const sent: { to: unknown; text: string }[] = [];
  const asked: string[][] = [];
  const released: string[][] = [];
  const confirmed: string[][] = [];
  on("session.id", () => ({ value: "another-session" }) as never);
  // What a session's startup needs beneath the plugin, so the hook that reads
  // what was dismissed and replied runs rather than being skipped.
  on("command.register", () => ({ value: undefined }) as never);
  on("ui.copy", (_engine, e) => {
    copied.push(e as never);
    return { value: options.copies === false ? { isCopied: false, reason: "no-clipboard" }
      : { isCopied: true } } as never;
  });
  on("ui.toast", (_engine, e) => {
    toasts.push(e as never);
    return { value: undefined } as never;
  });
  on("session.send", (_engine, e) => {
    sent.push(e as never);
    // A send's hook answers with the result itself, as `next` resolves it.
    return (options.delivered === false ? { isDelivered: false, reason: "the session is gone" }
      : { isDelivered: true }) as never;
  });
  on("process.run", (_engine, e) => {
    const argv = (e as { argv: string[] }).argv;
    if (argv[2] === "release") {
      released.push(argv);
      return { value: { exitCode: 0, stdout: argv.includes("--prune-sent")
        ? JSON.stringify({ removed: 1 }) : "", stderr: "" } } as never;
    }
    if (argv[2] === "confirm") {
      confirmed.push(argv);
      return { value: { exitCode: 0, stdout: "", stderr: "" } } as never;
    }
    if (argv[2] === "question") {
      asked.push(argv);
      return { value: { exitCode: options.questionExit ?? 0, stderr: "",
                        stdout: JSON.stringify(options.question
                          ?? STILL_ASKING) } } as never;
    }
    return { value: { exitCode: 0, stdout: JSON.stringify(RICH), stderr: "" } } as never;
  });
  return { copied, toasts, sent, asked, released, confirmed };
}


test("pressing a background job copies the line that opens it, and says so", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const calls = answerPresses(on);
  for (const surface of ["terminal", "desktop"] as const) {
    calls.copied.length = 0;
    calls.toasts.length = 0;
    const pane = await $.ui.mount({ plugin: "llm-fleet", surface: surface, component: "Pane", requestId: "fleet", props: WIDE as never });
    await pane.drawn();
    await pane.press({ key: "fleet.job.one.job-2" });
    expect(calls.copied).toEqual([{ text: ATTACH, surface }]);
    expect(calls.toasts.length).toBe(1);
    expect(calls.toasts[0]?.text).toContain("copied");
    expect(calls.toasts[0]?.text).toContain(ATTACH);
    // The copy's own toast time, carried by the reading, not the alerts' one.
    expect(calls.toasts[0]?.timeoutMs).toBe(4321);
  }
});

test("a copy the surface refused says why and still shows the line", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const calls = answerPresses(on, { copies: false });
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet", props: WIDE as never });
  await pane.drawn();
  await pane.press({ key: "fleet.job.one.job-2" });
  expect(calls.toasts[0]?.text).toContain("could not copy");
  expect(calls.toasts[0]?.text).toContain("no-clipboard");
  expect(calls.toasts[0]?.text).toContain(ATTACH);
});

for (const surface of ["terminal", "desktop", "vscode"] as const) {
  test("a waiting job takes a reply in its field on the " + surface
       + ", sent to its session once its question still stands", HOST_CASE, async ($, on) => {
    mock.clock(on, { now: AT * 1000 });
    mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
    const calls = answerPresses(on);
    const pane = await $.ui.mount({ plugin: "llm-fleet", surface, component: "Pane", requestId: "fleet", props: WIDE as never });
    const before = await pane.drawn();
    expect(texts(before)).toContain("suggests:");
    expect(texts(before)).toContain(" wait for review");
    expect(ofType(before, "Input").length).toBe(1);
    await pane.input({ key: "fleet.reply.one.job-2", text: "merge it" });
    // Asked first, then sent, to the job's own session.
    expect(calls.asked.length).toBe(1);
    expect(calls.asked[0]?.slice(3, 5)).toEqual(["one", "job-2"]);
    expect(calls.sent.length).toBe(1);
    expect(calls.sent[0]?.text).toBe("merge it");
    expect(JSON.stringify(calls.sent[0]?.to)).toContain("job-2-session");
    // Marked answered by this pane, recorded as sent once it went, and never released.
    expect(calls.asked[0]).toContain("--holder");
    expect(calls.confirmed.length).toBe(1);
    expect(calls.released.length).toBe(0);
    expect(calls.toasts.some((toast) => toast.text.includes("sent to Draft the migration")))
      .toBe(true);
    // Answered here, the job is not offered the field again for that question.
    const after = await pane.drawn();
    expect(ofType(after, "Input").length).toBe(0);
    expect(texts(after).some((value) => value.startsWith("replied;"))).toBe(true);
  });
}

test("an empty reply sends the job's own suggestion", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const calls = answerPresses(on);
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet", props: WIDE as never });
  await pane.drawn();
  await pane.input({ key: "fleet.reply.one.job-2", text: "   " });
  expect(calls.sent.map((message) => message.text)).toEqual(["wait for review"]);
});

test("a reply to a question the job has moved past is not sent", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const calls = answerPresses(on, { question: { ...STILL_ASKING, needs: "Which branch?",
                                                needsHash: "hash-which-branch" } });
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet", props: WIDE as never });
  await pane.drawn();
  await pane.input({ key: "fleet.reply.one.job-2", text: "merge it" });
  expect(calls.sent.length).toBe(0);
  expect(calls.toasts.some((toast) => toast.text.includes("no longer asking that"))).toBe(true);
  // Nothing went, so the field stays.
  expect(ofType(await pane.drawn(), "Input").length).toBe(1);
});

test("a reply is not sent when the job's own file names another session", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const calls = answerPresses(on, { question: { ...STILL_ASKING, sessionId: "job-2-restarted" } });
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet", props: WIDE as never });
  await pane.drawn();
  await pane.input({ key: "fleet.reply.one.job-2", text: "merge it" });
  expect(calls.sent.length).toBe(0);
  expect(calls.toasts.map((toast) => toast.text))
    .toContain("fleet: Draft the migration: this job's session changed; nothing sent");
  expect(ofType(await pane.drawn(), "Input").length).toBe(1);
});

test("a reply over the configured length is refused with the limit named, and nothing is asked", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: { ...RICH, pane: { ...RICH.pane, replyMaxChars: 5 } } } });
  const calls = answerPresses(on);
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet", props: WIDE as never });
  await pane.drawn();
  await pane.input({ key: "fleet.reply.one.job-2", text: "merge it" });
  expect(calls.asked.length).toBe(0);
  expect(calls.sent.length).toBe(0);
  expect(calls.toasts.map((toast) => toast.text).join("\n")).toContain("over the limit of 5 (pane.replyMaxChars)");
});

test("a reply that could not reach the job says so and keeps the field", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const calls = answerPresses(on, { delivered: false });
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet", props: WIDE as never });
  await pane.drawn();
  await pane.input({ key: "fleet.reply.one.job-2", text: "merge it" });
  const said = calls.toasts.map((toast) => toast.text).join("\n");
  expect(said).toContain("could not reach Draft the migration (the session is gone)");
  expect(said).toContain(ATTACH);
  expect(ofType(await pane.drawn(), "Input").length).toBe(1);
});

test("a reply that may not have been sent says so, and its press clears it and offers the field", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  const pending = { ...RICH, roster: { ...RICH.roster, jobs: RICH.roster.jobs.map((job) =>
    job.id === "job-2" ? { ...job, reply: { state: "pending", at: AT - 600 } } : job) } };
  mock.store(on, { [READING_KEY]: { at: AT, documents: pending } });
  const calls = answerPresses(on);
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet", props: WIDE as never });
  const before = await pane.drawn();
  expect(texts(before)).toContain("your reply may not have been sent");
  expect(ofType(before, "Input").length).toBe(0);
  await pane.press({ key: "fleet.resend.one.job-2" });
  expect(calls.released.length).toBe(1);
  expect(calls.released[0]).toContain("--stale");
  expect(calls.toasts.some((toast) => toast.text.includes("cleared the reply to Draft the migration")))
    .toBe(true);
  let after: unknown = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    after = await pane.drawn();
    if (ofType(after, "Input").length === 1) {
      break;
    }
  }
  expect(ofType(after, "Input").length).toBe(1);
});

test("a reply whose record does not read says so, and its press clears it and offers the field", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  const unreadable = { ...RICH, roster: { ...RICH.roster, jobs: RICH.roster.jobs.map((job) =>
    job.id === "job-2" ? { ...job, reply: { state: "unreadable", at: null, id: "7-1" } } : job) } };
  mock.store(on, { [READING_KEY]: { at: AT, documents: unreadable } });
  const calls = answerPresses(on);
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet", props: WIDE as never });
  const before = await pane.drawn();
  expect(texts(before)).toContain("this reply's record could not be read");
  expect(ofType(before, "Input").length).toBe(0);
  await pane.press({ key: "fleet.unreadable.one.job-2" });
  expect(calls.released.length).toBe(1);
  expect(calls.released[0]).toContain("--unreadable");
  expect(calls.toasts.some((toast) => toast.text.includes("cleared the reply record for Draft the migration")))
    .toBe(true);
  let after: unknown = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    after = await pane.drawn();
    if (ofType(after, "Input").length === 1) {
      break;
    }
  }
  expect(ofType(after, "Input").length).toBe(1);
});

test("replies paused for too many held markers show on the row, and the press opens them again", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const calls = answerPresses(on, { questionExit: 1, question: {
    state: "full", needs: null, needsHash: null, sessionId: null, held: false,
    reason: "3 replies are held for jobs still waiting" } });
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet", props: WIDE as never });
  await pane.drawn();
  await pane.input({ key: "fleet.reply.one.job-2", text: "merge it" });
  expect(calls.sent.length).toBe(0);
  let paused: unknown = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    paused = await pane.drawn();
    if (texts(paused).includes("replies are paused: 3 replies are held for jobs still waiting")) {
      break;
    }
  }
  expect(texts(paused)).toContain("replies are paused: 3 replies are held for jobs still waiting");
  expect(ofType(paused, "Input").length).toBe(0);
  await pane.press({ key: "fleet.prune.one.job-2" });
  expect(calls.released.some((argv) => argv.includes("--prune-sent"))).toBe(true);
  let open: unknown = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    open = await pane.drawn();
    if (ofType(open, "Input").length === 1) {
      break;
    }
  }
  expect(ofType(open, "Input").length).toBe(1);
});

test("a job replied to in another session is not offered the field", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH },
                   [REPLIED_KEY]: ["one:job-2:job-2-session:hash-merge-or-wait"] });
  answerPresses(on);
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet", props: WIDE as never });
  let drawn: unknown = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    drawn = await pane.drawn();
    if (ofType(drawn, "Input").length === 0) {
      break;
    }
  }
  expect(ofType(drawn, "Input").length).toBe(0);
  expect(texts(drawn).some((value) => value.startsWith("replied;"))).toBe(true);
});

test("the phone draws no field, so a press on the suggestion copies it", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const calls = answerPresses(on);
  const pane = await $.ui.mount({ plugin: "llm-fleet", surface: "mobile", component: "Pane", requestId: "fleet", props: WIDE as never });
  const drawn = await pane.drawn();
  expect(ofType(drawn, "Input").length).toBe(0);
  await pane.press({ key: "fleet.suggest.one.job-2" });
  expect(calls.copied.map((copy) => copy.text)).toEqual(["wait for review"]);
});

test("a worktree copies its cleanup line, or says why it has none", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const calls = answerPresses(on);
  for (const surface of SURFACES) {
    calls.copied.length = 0;
    calls.toasts.length = 0;
    const pane = await $.ui.mount({ plugin: "llm-fleet", surface: surface, component: "Pane", requestId: "fleet", props: WIDE as never });
    const drawn = await pane.drawn();
    // The next step and who parked it, in the words the last pane used.
    expect(texts(drawn)).toContain("no changes yet; press to copy cleanup if unused");
    expect(texts(drawn)).toContain("parked 2h by codex");
    expect(texts(drawn)).toContain("could not check: git timed out");
    await pane.press({ key: "fleet.worktree./w/lane-a" });
    expect(calls.copied.map((copy) => copy.text)).toEqual(["tool cleanup --worktree /w/lane-a"]);
    await pane.press({ key: "fleet.worktree./w/lane-b" });
    expect(calls.copied.length).toBe(1);
    expect(calls.toasts.at(-1)?.text).toBe("fleet: no cleanup for lane-b: git timed out");
  }
});

test("the skills status line counts the scan and copies the report command", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  const calls = answerPresses(on);
  for (const surface of SURFACES) {
    calls.copied.length = 0;
    const pane = await $.ui.mount({ plugin: "llm-fleet", surface: surface, component: "Pane", requestId: "fleet", props: WIDE as never });
    const words = texts(await pane.drawn()).join("");
    expect(words).toContain("Last scan 10m ago");
    expect(words).toContain("20 checked · 10 clean · 2 flagged · 3 to read"
                            + " · 1 could not finish · 4 reviewed");
    await pane.press({ key: "fleet.skills.report" });
    expect(calls.copied.map((copy) => copy.text)).toEqual(["python3 \"$HOME\"/scan.py report"]);
  }
});

test("a pull request's title is a link to its page on every surface", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH } });
  answerPresses(on);
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({ plugin: "llm-fleet", surface: surface, component: "Pane", requestId: "fleet", props: WIDE as never });
    const links = ofType(await pane.drawn(), "Link");
    const link = links.find((node) => node.props?.href === "https://github.com/acme/app/pull/42");
    expect(link).toBeDefined();
    expect(texts(link)).toContain("#42 Speed up the reader");
  }
});

test("finished jobs, subagent tasks and interactive counts are drawn", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: RICH }, [HIDDEN_KEY]: ["job:job-2:blocked:" + (AT - 300)] });
  answerPresses(on);
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({ plugin: "llm-fleet", surface: surface, component: "Pane", requestId: "fleet", props: WIDE as never });
    const folded = texts(await pane.drawn()).join("\n");
    expect(folded).toContain("1 done");
    expect(folded).not.toContain("Tidy the changelog");
    await pane.press({ key: "fleet.subgroup.sessions.done" });
    const words = texts(await pane.drawn()).join("\n");
    // A job that finished is drawn quiet under the live ones, with its last word.
    expect(words).toContain("Tidy the changelog");
    expect(words).toContain(" · finished 1h ago");
    expect(words).toContain("Changelog trimmed to the release.");
    // A working job lists the subagent task it has open, and not the one it finished.
    expect(words).toContain("Read the adapter tests");
    expect(words).not.toContain("finished already");
    // The roster's interactive count, by the name the provider is shown under.
    expect(words).toContain("Interactive sessions:");
    expect(words).toContain("One 2");
    expect(words).toContain("Esc or x closes this pane");
    await pane.press({ key: "fleet.subgroup.sessions.done" });
  }
});

test("the pane drawn before any reading still has its close control", HOST_CASE, async ($, on) => {
  mock.clock(on);
  const closed: string[] = [];
  on("ui.close", (_engine, e) => {
    closed.push((e as { id: string }).id);
    return { value: undefined } as never;
  });
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({ plugin: "llm-fleet", surface, component: "Pane",
                                    requestId: "fleet", props: PANE_PROPS as never });
    const drawn = await pane.drawn();
    expect(texts(drawn)).toContain("Esc or x closes this pane");
    await pane.press({ key: "fleet.close" });
  }
  expect(closed).toEqual(SURFACES.map(() => "fleet"));
});

test("long session, project, checkout and branch names remain visible at rest", HOST_CASE, async ($, on) => {
  const prefix = "release-".repeat(24);
  const root = "/projects/" + prefix + "service";
  const job = prefix + "session";
  const trees = ["A", "B"].map(suffix => ({
    ...RICH.worktrees.worktrees[0], state: "active", name: prefix + "checkout-" + suffix,
    branch: "feat/" + prefix + suffix, path: root + "/" + suffix, project_root: root,
    project: prefix + "service", merged: false,
  }));
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, { [READING_KEY]: { at: AT, documents: { ...RICH,
    worktrees: { state: "ready", worktrees: trees },
    roster: { ...READING.roster, jobs: [{ ...READING.roster.jobs[0], name: job }] },
  } } });
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({ plugin: "llm-fleet", component: "Pane", requestId: "fleet",
      surface, props: { ...PANE_PROPS, bodyColumns: 44 } as never });
    const visible = (node: unknown): string[] => {
      if (typeof node === "string") return [node];
      if (!node || typeof node !== "object") return [];
      const item = node as Drawn;
      if (item.props?.display === "none") return [];
      return (Array.isArray(item.children) ? item.children : [item.children]).flatMap(visible);
    };
    const words = visible(await pane.drawn()).join("\n");
    expect(words).toContain(job);
    expect(words).toContain(prefix + "service");
    for (const tree of trees) {
      expect(words).toContain(tree.name);
      expect(words).toContain(tree.branch);
    }
  }
});

test("Session Context renders folded summary, expands 6 categories + subgroup toggle + drift action, and Warnings filters builtin skill noise", HOST_CASE, async ($, on) => {
  const ctxReading = {
    ...READING,
    context: {
      state: "ready",
      harness: "claude",
      session_id: "host-ses",
      active_tokens: 268000,
      window_size: 1000000,
      used_percent: 27,
      tokens_exact: true,
      turns: 34,
      compactions: 0,
      overhead_tokens: 94000,
      overhead_percent: 35,
      chat_tokens: 174000,
      chat_percent: 65,
      rot_score: 42,
      rot_level: "warning",
      zones: {
        primacy: { tokens: 48000, percent: 18, items: 3, codes: ["SYS", "R"] },
        valley: { tokens: 161000, percent: 60, items: 8, codes: ["R"],
                  drifted_rules: 1, drifted_skills: 0, drifted_hooks: 0 },
        recency: { tokens: 59000, percent: 22, items: 4, codes: ["NOW"] },
      },
      drifted: [
        { category: "rules", name: "parallel-worker.md", path: "~/.config/fleet/rules/parallel-worker.md",
          pos_pct: 36, turn: 4, tokens: 4000 },
      ],
      categories: [
        { id: "system", label: "System & Instructions", count: 1, count_label: "1", tokens: 20000,
          percent: 7, zones: ["P"], drifted_count: 0, items: [], more: 0 },
        { id: "rules", label: "Rules", count: 1, count_label: "1", tokens: 14000, percent: 5,
          zones: ["V"], drifted_count: 1, more: 0,
          items: [{ key: "rules:pw", name: "parallel-worker.md",
                    path: "~/.config/fleet/rules/parallel-worker.md",
                    tokens: 4000, percent: 1, zone: "V", pos_pct: 36, turn: 4, drifted: true, hits: 1 }] },
        { id: "skills", label: "Skills", count: 1, count_label: "105", tokens: 16000, percent: 6,
          zones: ["P"], drifted_count: 0, items: [], more: 0 },
        { id: "hooks", label: "Hooks & Autoload", count: 1, count_label: "1", tokens: 4000, percent: 1,
          zones: ["R"], drifted_count: 0, items: [], more: 0 },
        { id: "tools", label: "Tools & MCP", count: 2, count_label: "2", tokens: 40000, percent: 16,
          zones: ["P"], drifted_count: 0, items: [], more: 0 },
        { id: "chat", label: "Chat & Tool I/O", count: 2, count_label: "2", tokens: 174000, percent: 65,
          zones: ["V", "R"], drifted_count: 0, items: [], more: 0 },
      ],
      errors: [],
    },
    skills: {
      state: "ready",
      generated_at: AT - 60,
      counts: { flagged: 2 },
      items: [
        { name: "builtin-skip", target: "~/.claude/skills/.system/skip", verdict: "flagged",
          score: 80, hash: "b1", scope: "builtin", issue: "CRITICAL: builtin noise" },
        { name: "own-alert", target: "~/skills/own-alert", verdict: "flagged",
          score: 90, hash: "o1", scope: "own", issue: "HIGH: unsafe exec" },
      ],
      new: [],
      running: null,
      errors: [],
    },
    prs: { state: "failed", prs: [], errors: [{ source: "prs", reason: "gh auth expired" }] },
  };
  mock.clock(on, { now: AT * 1000 });
  mock.store(on, {});
  const beneath = on as Beneath;
  beneath("session.id", () => ({ value: "host-ses" }) as never);
  beneath("command.register", () => ({ value: undefined }) as never);
  beneath("process.run", () => ({ value: { exitCode: 0, stdout: JSON.stringify(ctxReading), stderr: "" } }) as never);
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);
  const pane = await $.ui.mount({
    plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
    props: PANE_PROPS as never,
  });

  // Folded Session Context still displays live fill + ROT score in its header.
  const foldedText = texts(await pane.drawn()).join("\n");
  expect(foldedText).toContain("Session Context");
  expect(foldedText).toContain("268k / 1.0M (27%)");
  expect(foldedText).toContain("ROT 42%");
  expect(foldedText).not.toContain("System & Instructions");

  // Open Session Context -> 6 categories, unified 3-row Attention Map, and [ Refresh drifted (1) ] appear.
  await pane.press({ key: "fleet.section.context" });
  const openDrawn = await pane.drawn();
  const openText = texts(openDrawn).join("\n");
  expect(openText).toContain("System & Instructions");
  expect(openText).toContain("Overhead ~94k (35% ctx)");
  expect(openText).toContain("Primacy 18%");
  expect(openText).not.toContain("0-20%");
  expect(openText).not.toContain("20-80%");
  expect(openText).not.toContain("80-100%");
  expect(openText).toContain("1 rule buried");
  expect(openText).toContain("[ Refresh drifted (1) ]");

  // Toggle Rules category subgroup -> child item parallel-worker.md appears.
  await pane.press({ key: "fleet.subgroup.ctx.rules" });
  const expandedText = texts(await pane.drawn()).join("\n");
  expect(expandedText).toContain("parallel-worker.md");

  // Open Warnings -> context drift, own skill alert, and prs error shown; builtin skill noise excluded.
  await pane.press({ key: "fleet.section.warnings" });
  const warnText = texts(await pane.drawn()).join("\n");
  expect(warnText).toContain("1 rule in Valley (ROT 42%)");
  expect(warnText).toContain("own-alert: flagged");
  expect(warnText).toContain("gh auth expired");
  expect(warnText).not.toContain("builtin-skip");
});

/** Extract the 3 boxed Attention Map ribbon row Boxes (header, bar, footer) from a drawn tree. */
function ribbonRowsFrom(drawn: unknown): { header: Drawn; bar: Drawn; footer: Drawn } {
  const boxes = ofType(drawn, "Box").filter((node) => {
    const kids = Array.isArray(node.children) ? node.children : [];
    return kids.length === 7 && kids.every((child) => (child as Drawn)?.type === "Text");
  });
  const lineOf = (node: Drawn) => texts(node).join("");
  const header = boxes.find((node) => {
    const line = lineOf(node);
    return line.startsWith("\u256d") && line.endsWith("\u256e");
  });
  const bar = boxes.find((node) => {
    const line = lineOf(node);
    return line.startsWith("\u2502") && line.endsWith("\u2502");
  });
  const footer = boxes.find((node) => {
    const line = lineOf(node);
    return line.startsWith("\u2570") && line.endsWith("\u256f");
  });
  expect(header).toBeDefined();
  expect(bar).toBeDefined();
  expect(footer).toBeDefined();
  return { header: header!, bar: bar!, footer: footer! };
}

/** Base Session Context reading for Attention Map responsive, proportion, and color checks. */
function contextReading(overrides: Record<string, unknown> = {}) {
  return {
    ...READING,
    pane: {
      state: "ready",
      order: ["context"],
      sections: { context: { visible: true, collapsed: false, maxRows: 12 } },
      repliedLimit: 5,
    },
    context: {
      state: "ready",
      harness: "claude",
      session_id: "host-ses",
      active_tokens: 157000,
      window_size: 1000000,
      used_percent: 16,
      tokens_exact: true,
      turns: 22,
      compactions: 0,
      overhead_tokens: 70000,
      overhead_percent: 45,
      chat_tokens: 87000,
      chat_percent: 55,
      rot_score: 28,
      rot_level: "warning",
      rot_zone: "DRIFT",
      recall_pct: 78,
      zones: {
        primacy: { tokens: 70000, percent: 45, items: 13, codes: ["SYS", "R"] },
        valley: { tokens: 67000, percent: 43, items: 5, codes: ["H"],
                  drifted_rules: 0, drifted_skills: 0, drifted_hooks: 1 },
        recency: { tokens: 20000, percent: 12, items: 34, codes: ["NOW"] },
      },
      drifted: [
        { category: "hooks", name: "context-autoload", path: null, pos_pct: 44, turn: 6, tokens: 3000 },
      ],
      categories: [],
      errors: [],
      ...overrides,
    },
  };
}

for (const width of [44, 76, 120] as const) {
  test("Attention Map ribbon scales edge-to-edge at " + width
       + " cols with real percentages and aligned borders", HOST_CASE, async ($, on) => {
    mock.clock(on, { now: AT * 1000 });
    const doc = contextReading();
    mock.store(on, {});
    const beneath = on as Beneath;
    beneath("session.id", () => ({ value: "host-ses" }) as never);
    beneath("command.register", () => ({ value: undefined }) as never);
    beneath("process.run", () => ({ value: { exitCode: 0, stdout: JSON.stringify(doc), stderr: "" } }) as never);
    await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);

    const pane = await $.ui.mount({
      plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
      props: { ...PANE_PROPS, bodyColumns: width } as never,
    });
    const drawn = await pane.drawn();
    const { header, bar, footer } = ribbonRowsFrom(drawn);
    const hdrLine = texts(header).join("");
    const barLine = texts(bar).join("");
    const ftrLine = texts(footer).join("");
    const expectedWidth = Math.max(8, width - 6) + 4;
    expect(hdrLine.length).toBe(expectedWidth);
    expect(barLine.length).toBe(expectedWidth);
    expect(ftrLine.length).toBe(expectedWidth);
    // All vertical dividers align column-for-column across all 3 rows.
    const topT1 = hdrLine.indexOf("\u252c");
    const topT2 = hdrLine.lastIndexOf("\u252c");
    expect(barLine[topT1]).toBe("\u2502");
    expect(barLine[topT2]).toBe("\u2502");
    expect(ftrLine[topT1]).toBe("\u2534");
    expect(ftrLine[topT2]).toBe("\u2534");
    // Real canonical percentages only, never hardcoded 0-20% / 20-80% / 80-100%.
    expect(hdrLine).not.toContain("0-20%");
    expect(hdrLine).not.toContain("20-80%");
    expect(hdrLine).not.toContain("80-100%");
    expect(hdrLine).toContain("45%");
    expect(hdrLine).toContain("12%");
    if (width === 120) {
      expect(hdrLine).toContain("Primacy 45% (<=15%)");
      expect(hdrLine).toContain("Valley 43% \u00b7 DRIFT");
      expect(hdrLine).toContain("12% (~5%)");
      expect(hdrLine).toContain("(~5%)");
      expect(barLine).toContain("1H \u00b7 67k");
      expect(ftrLine).toContain("P 70k \u00b7 13i");
      expect(ftrLine).toContain("1 hook buried");
      expect(ftrLine).toContain("34i \u00b7 20k R");
    }
  });
}

test("Attention Map ribbon never overflows on narrow <28 col panes (bodyColumns = 22)", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  const doc = contextReading();
  mock.store(on, {});
  const beneath = on as Beneath;
  beneath("session.id", () => ({ value: "host-ses" }) as never);
  beneath("command.register", () => ({ value: undefined }) as never);
  beneath("process.run", () => ({ value: { exitCode: 0, stdout: JSON.stringify(doc), stderr: "" } }) as never);
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);

  const pane = await $.ui.mount({
    plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
    props: { ...PANE_PROPS, bodyColumns: 22 } as never,
  });
  const drawn = await pane.drawn();
  const { header, bar, footer } = ribbonRowsFrom(drawn);
  const hdrLine = texts(header).join("");
  const barLine = texts(bar).join("");
  const ftrLine = texts(footer).join("");
  expect(hdrLine.length).toBe(20);
  expect(barLine.length).toBe(20);
  expect(ftrLine.length).toBe(20);
  expect(hdrLine.length).toBeLessThanOrEqual(22);
  const topT1 = hdrLine.indexOf("\u252c");
  const topT2 = hdrLine.lastIndexOf("\u252c");
  expect(barLine[topT1]).toBe("\u2502");
  expect(barLine[topT2]).toBe("\u2502");
  expect(ftrLine[topT1]).toBe("\u2534");
  expect(ftrLine[topT2]).toBe("\u2534");
});

test("Attention Map ribbon updates live when the same mounted pane resizes across 44 -> 120 -> 50 cols", HOST_CASE, async ($, on) => {
  mock.clock(on, { now: AT * 1000 });
  const doc = contextReading();
  mock.store(on, {});
  const beneath = on as Beneath;
  beneath("session.id", () => ({ value: "host-ses" }) as never);
  beneath("command.register", () => ({ value: undefined }) as never);
  beneath("process.run", () => ({ value: { exitCode: 0, stdout: JSON.stringify(doc), stderr: "" } }) as never);
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);

  const pane = await $.ui.mount({
    plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
    props: { ...PANE_PROPS, bodyColumns: 44 } as never,
  });
  const readRibbon = async () => {
    const drawn = await pane.drawn();
    const { header, bar, footer } = ribbonRowsFrom(drawn);
    return {
      hdr: texts(header).join(""),
      bar: texts(bar).join(""),
      ftr: texts(footer).join(""),
    };
  };

  const at44 = await readRibbon();
  expect(at44.hdr.length).toBe(42);
  expect(at44.bar.length).toBe(42);
  expect(at44.ftr.length).toBe(42);
  expect(at44.bar[at44.hdr.indexOf("\u252c")]).toBe("\u2502");
  expect(at44.ftr[at44.hdr.lastIndexOf("\u252c")]).toBe("\u2534");

  await pane.redraw({ ...PANE_PROPS, bodyColumns: 120 } as never);
  const at120 = await readRibbon();
  expect(at120.hdr.length).toBe(118);
  expect(at120.bar.length).toBe(118);
  expect(at120.ftr.length).toBe(118);
  expect(at120.hdr).toContain("(<=15%)");
  expect(at120.hdr).toContain("(~5%)");
  expect(at120.bar[at120.hdr.indexOf("\u252c")]).toBe("\u2502");
  expect(at120.ftr[at120.hdr.lastIndexOf("\u252c")]).toBe("\u2534");

  await pane.redraw({ ...PANE_PROPS, bodyColumns: 50 } as never);
  const at50 = await readRibbon();
  expect(at50.hdr.length).toBe(48);
  expect(at50.bar.length).toBe(48);
  expect(at50.ftr.length).toBe(48);
  expect(at50.bar[at50.hdr.indexOf("\u252c")]).toBe("\u2502");
  expect(at50.ftr[at50.hdr.lastIndexOf("\u252c")]).toBe("\u2534");
});

test("Attention Map bar proportions shift dynamically when zone token shares change", HOST_CASE, async ($, on) => {
  const clock = mock.clock(on, { now: AT * 1000 });
  mock.store(on, {});
  const heavyValley = contextReading({
    rot_zone: "DECAY",
    rot_level: "error",
    drifted: [],
    zones: {
      primacy: { tokens: 10000, percent: 8, items: 2, codes: ["SYS"] },
      valley: { tokens: 105000, percent: 84, items: 18, codes: ["R"],
                drifted_rules: 0, drifted_skills: 0, drifted_hooks: 0 },
      recency: { tokens: 10000, percent: 8, items: 3, codes: ["NOW"] },
    },
  });
  const heavyEdges = contextReading({
    rot_zone: "SAFE",
    rot_level: "ok",
    drifted: [],
    zones: {
      primacy: { tokens: 60000, percent: 50, items: 10, codes: ["SYS"] },
      valley: { tokens: 12000, percent: 10, items: 2, codes: [],
                drifted_rules: 0, drifted_skills: 0, drifted_hooks: 0 },
      recency: { tokens: 48000, percent: 40, items: 12, codes: ["NOW"] },
    },
  });

  let activeDoc = heavyValley;
  const beneath = on as Beneath;
  beneath("session.id", () => ({ value: "host-ses" }) as never);
  beneath("command.register", () => ({ value: undefined }) as never);
  beneath("process.run", () => ({ value: { exitCode: 0, stdout: JSON.stringify(activeDoc), stderr: "" } }) as never);
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);

  const pane = await $.ui.mount({
    plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
    props: { ...PANE_PROPS, bodyColumns: 120 } as never,
  });
  const readSegmentWidths = async (expectedToken: string) => {
    let drawn: unknown = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      drawn = await pane.drawn();
      if (texts(drawn).join("").includes(expectedToken)) {
        break;
      }
      await clock.advance(3000);
    }
    const { header } = ribbonRowsFrom(drawn);
    const segs = (header.children as Drawn[]).map((child) => texts(child).join(""));
    return { primacy: segs[1]!.length, valley: segs[3]!.length, recency: segs[5]!.length };
  };

  const wValley = await readSegmentWidths("84%");
  activeDoc = heavyEdges;
  await clock.advance(35_000);
  const wEdges = await readSegmentWidths("50%");

  expect(wValley.primacy + wValley.valley + wValley.recency).toBe(114);
  expect(wEdges.primacy + wEdges.valley + wEdges.recency).toBe(114);
  expect(wValley.valley).toBeGreaterThan(wEdges.valley + 60);
  expect(wEdges.primacy).toBeGreaterThan(wValley.primacy + 30);
  expect(wEdges.recency).toBeGreaterThan(wValley.recency + 20);
});

test("Attention Map uses accurate realtime zone colors for SAFE, DRIFT, DECAY, CRIT and distinct Recency color", HOST_CASE, async ($, on) => {
  const clock = mock.clock(on, { now: AT * 1000 });
  mock.store(on, {});
  const cleanZones = {
    primacy: { tokens: 20000, percent: 25, items: 3, codes: ["SYS"] },
    valley: { tokens: 40000, percent: 50, items: 4, codes: [],
              drifted_rules: 0, drifted_skills: 0, drifted_hooks: 0 },
    recency: { tokens: 20000, percent: 25, items: 5, codes: ["NOW"] },
  };
  const cases: { name: string; marker: string; doc: ReturnType<typeof contextReading>; expectedValley: string }[] = [
    {
      name: "SAFE clean",
      marker: "clear (40k)",
      doc: contextReading({ rot_zone: "SAFE", rot_level: "ok", drifted: [], zones: cleanZones }),
      expectedValley: "success",
    },
    {
      name: "SAFE zero tokens",
      marker: "clear (0)",
      doc: contextReading({
        rot_zone: "SAFE", rot_level: "ok", drifted: [],
        zones: { ...cleanZones, valley: { ...cleanZones.valley, tokens: 0, percent: 0, items: 0 } },
      }),
      expectedValley: "subtle",
    },
    {
      name: "SAFE drifted",
      marker: "1 hook buried",
      doc: contextReading({ rot_zone: "SAFE", rot_level: "ok" }),
      expectedValley: "warning",
    },
    {
      name: "DRIFT",
      marker: "Valley 50% \u00b7 DRIFT",
      doc: contextReading({ rot_zone: "DRIFT", rot_level: "warning", drifted: [], zones: cleanZones }),
      expectedValley: "warning",
    },
    {
      name: "DECAY",
      marker: "Valley 50% \u00b7 DECAY",
      doc: contextReading({ rot_zone: "DECAY", rot_level: "error", drifted: [], zones: cleanZones }),
      expectedValley: "error",
    },
    {
      name: "CRIT",
      marker: "Valley 50% \u00b7 CRIT",
      doc: contextReading({ rot_zone: "CRIT", rot_level: "error", drifted: [], zones: cleanZones }),
      expectedValley: "error",
    },
  ];

  let activeDoc = cases[0]!.doc;
  const beneath = on as Beneath;
  beneath("session.id", () => ({ value: "host-ses" }) as never);
  beneath("command.register", () => ({ value: undefined }) as never);
  beneath("process.run", () => ({ value: { exitCode: 0, stdout: JSON.stringify(activeDoc), stderr: "" } }) as never);
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);

  const pane = await $.ui.mount({
    plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
    props: { ...PANE_PROPS, bodyColumns: 120 } as never,
  });

  for (const scenario of cases) {
    activeDoc = scenario.doc;
    await clock.advance(35_000);
    let drawn: unknown = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      drawn = await pane.drawn();
      if (texts(drawn).join("").includes(scenario.marker)) {
        break;
      }
      await clock.advance(3000);
    }
    const { header, bar, footer } = ribbonRowsFrom(drawn);
    const hdrKids = header.children as Drawn[];
    const barKids = bar.children as Drawn[];
    const ftrKids = footer.children as Drawn[];
    // Primacy is always green ("success"); Recency is cyan/teal ("planMode"), distinct from Primacy.
    expect(hdrKids[1]?.props?.color).toBe("success");
    expect(barKids[1]?.props?.color).toBe("success");
    expect(hdrKids[5]?.props?.color).toBe("planMode");
    expect(barKids[5]?.props?.color).toBe("planMode");
    expect(hdrKids[5]?.props?.color).not.toBe(hdrKids[1]?.props?.color);
    // Valley color tracks realtime zone accurately across header, bar, and footer.
    expect(hdrKids[3]?.props?.color).toBe(scenario.expectedValley);
    expect(barKids[3]?.props?.color).toBe(scenario.expectedValley);
    expect(ftrKids[3]?.props?.color).toBe(scenario.expectedValley);
  }
});

test("Session Context draws Turn <post>/<total> (c<N>) and amber/red session-age advisories cleanly across narrow and wide widths", HOST_CASE, async ($, on) => {
  const clock = mock.clock(on, { now: AT * 1000 });
  mock.store(on, {});
  const warnDoc = contextReading({
    turns: 5,
    total_turns: 145,
    compactions: 11,
    transcript_bytes: 36 * 1024 * 1024,
    session_age_severity: "warn",
    session_age_reason: "11 compactions \u00b7 145 turns \u00b7 36 MB - consider /handoff + new session",
  });
  const critDoc = contextReading({
    turns: 2,
    total_turns: 180,
    compactions: 14,
    transcript_bytes: 55 * 1024 * 1024,
    session_age_severity: "critical",
    session_age_reason: "14 compactions \u00b7 180 turns \u00b7 55 MB - recommend /handoff + new session",
  });
  let activeDoc = warnDoc;
  const beneath = on as Beneath;
  beneath("session.id", () => ({ value: "host-ses" }) as never);
  beneath("command.register", () => ({ value: undefined }) as never);
  beneath("process.run", () => ({ value: { exitCode: 0, stdout: JSON.stringify(activeDoc), stderr: "" } }) as never);
  await $.session.start({ surface: "terminal", cwd: "/tmp" } as never).catch(() => undefined);

  const pane = await $.ui.mount({
    plugin: "llm-fleet", surface: "terminal", component: "Pane", requestId: "fleet",
    props: { ...PANE_PROPS, bodyColumns: 90 } as never,
  });
  const wideDrawn = await pane.drawn();
  const wideText = texts(wideDrawn).join("\n");
  expect(wideText).toContain("Turn 5/145 (c11)");
  expect(wideText).toContain("\u25b2 Session aging (36 MB \u00b7 c11 \u00b7 145t) - /handoff recommended");

  await pane.redraw({ ...PANE_PROPS, bodyColumns: 44 } as never);
  const narrowDrawn = await pane.drawn();
  const narrowText = texts(narrowDrawn).join("\n");
  expect(narrowText).toContain("Turn 5/145 (c11)");
  expect(narrowText).toContain("\u25b2 Session aging (36 MB \u00b7 c11) - /handoff");

  activeDoc = critDoc;
  await pane.redraw({ ...PANE_PROPS, bodyColumns: 90 } as never);
  await clock.advance(35_000);
  let critDrawn: unknown = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    critDrawn = await pane.drawn();
    if (texts(critDrawn).join("\n").includes("Turn 2/180 (c14)")) {
      break;
    }
    await clock.advance(3000);
  }
  const critText = texts(critDrawn).join("\n");
  expect(critText).toContain("Turn 2/180 (c14)");
  expect(critText).toContain("\u25b2 Session aging (55 MB \u00b7 c14 \u00b7 180t) - /handoff now");
});

