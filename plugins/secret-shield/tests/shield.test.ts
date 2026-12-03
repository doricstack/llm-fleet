import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const VALUE = "sample-stored-value-123";
const ROTATED = "sample-rotated-value-456";
const REVISION = "a".repeat(64);

function machine(hook: On, world: {
  enabled?: boolean; output?: string; values?: string[]; failed?: boolean; truncated?: boolean;
  revision?: string; read?: string; tool?: () => unknown;
} = {}) {
  const calls = { collect: 0, tools: 0, proposed: [] as string[] };
  hook("env.get", () => ({ value: "" }));
  hook("process.run", (_engine, e) => {
    const settings = e.argv.at(-1) === "--settings";
    if (!settings) calls.collect++;
    const payload = settings
      ? { enabled: world.enabled ?? true, retryMs: 30_000, refreshMs: 600_000, collectTimeoutMs: 20_000,
          storePaths: ["/fixture/store.json"], revision: REVISION }
      : { minimumLengths: 6, values: world.values ?? [VALUE], revision: world.revision ?? REVISION,
          ...(e.argv.includes("--also") ? { snapshots: e.argv.filter(arg => arg === "--also").map(() => world.output ?? ROTATED) } : {}) };
    return { value: {
      exitCode: !settings && world.failed ? 1 : 0,
      stdout: JSON.stringify(payload), stderr: !settings && world.failed ? VALUE : "",
      isStdoutTruncated: !settings && !!world.truncated, isStderrTruncated: false,
    } };
  });
  hook("tool.call", () => {
    calls.tools++;
    return (world.tool ? world.tool() : { text: world.output ?? VALUE, result: {}, ref: 1 }) as never;
  });
  hook("prompt.submit", (_engine, e) => {
    calls.proposed.push(e.text);
    return { text: e.text };
  });
  hook("prompt.attachment", (_engine, e) => ({ text: `${e.text} ${VALUE}` }));
  hook("prompt.mention", () => ({ type: "file" }));
  hook("fs.read", () => ({ value: world.read ?? ROTATED }) as never);
  hook("ui.toast", () => ({ value: undefined }));
  return calls;
}

test("opt-out passes through without collecting credentials", async ($, on) => {
  mock.clock(on);
  const session = mock.session(on);
  const calls = machine(on, { enabled: false });
  const answer = await $.prompt.submit({ text: VALUE } as never);
  expect(answer.text).toBe(VALUE);
  const tool = await $.tool.call({ tool: "Bash", command: "echo '[secret:x]'" } as never);
  expect(tool.text).toBe(VALUE);
  expect(calls.tools).toBe(1);
  const mention = await $.prompt.mention({ mention: "/fixture/store.json", path: "/fixture/store.json" } as never);
  expect(mention.type).toBe("file");
  const attachment = await $.prompt.attachment({ type: "file", text: VALUE } as never);
  expect(attachment.text).toBe(VALUE + " " + VALUE);
  const content = [{ type: "text", text: VALUE }];
  await $.session.append({ message: { type: "user", content } } as never);
  expect(session.appended().at(-1)?.message.content).toEqual(content);
  expect(calls.collect).toBe(0);
});

test("redacts a prompt, tool result, attachment, and stored row", async ($, on) => {
  mock.clock(on);
  const session = mock.session(on);
  const calls = machine(on);
  const prompt = await $.prompt.submit({ text: VALUE } as never);
  expect(prompt.text).toBe("[secret:stored-value]");
  expect(calls.proposed).toEqual(["[secret:stored-value]"]);
  const tool = await $.tool.call({ tool: "Bash", command: "true" } as never) as { deny?: string };
  expect(tool.deny).toContain("[secret:stored-value]");
  expect(tool.deny?.includes(VALUE)).toBe(false);
  const attachment = await $.prompt.attachment({ type: "file", text: VALUE } as never);
  expect(attachment.text).toBe("[secret:stored-value] [secret:stored-value]");
  await $.session.append({ message: { type: "user", content: [{ type: "text", text: VALUE }] } } as never);
  expect(session.appended().at(-1)?.message.content).toEqual([{ type: "text", text: "[secret:stored-value]" }]);
});

test("withholds all text boundaries when collection fails", async ($, on) => {
  mock.clock(on);
  const session = mock.session(on);
  const calls = machine(on, { failed: true });
  const prompt = await $.prompt.submit({ text: VALUE } as never) as { drop?: string };
  expect(prompt.drop).toContain("withheld");
  expect(calls.proposed).toEqual([]);
  const tool = await $.tool.call({ tool: "Bash", command: "true" } as never) as { deny?: string };
  expect(tool.deny).toContain("withheld");
  expect(tool.deny?.includes(VALUE)).toBe(false);
  expect(calls.tools).toBe(0);
  const mention = await $.prompt.mention({ mention: "/fixture/store.json", path: "/fixture/store.json" } as never);
  expect(mention.deny).toContain("withheld");
  const attachment = await $.prompt.attachment({ type: "file", text: VALUE } as never);
  expect(attachment.text).toContain("withheld");
  expect(attachment.text?.includes(VALUE)).toBe(false);
  await $.session.append({ message: { type: "user", content: [{ type: "text", text: VALUE }] } } as never);
  const stored = JSON.stringify(session.appended().at(-1)?.message.content);
  expect(stored).toContain("withheld");
  expect(stored.includes(VALUE)).toBe(false);
});

test("a partial collector response with a successful exit still blocks", async ($, on) => {
  mock.clock(on);
  const calls = machine(on, { truncated: true });
  const answer = await $.prompt.submit({ text: VALUE } as never) as { drop?: string };
  expect(answer.drop).toContain("withheld");
  expect(calls.proposed).toEqual([]);
});

test("a changed config revision invalidates the collector result", async ($, on) => {
  mock.clock(on);
  machine(on, { revision: "b".repeat(64) });
  const result = await $.prompt.submit({ text: VALUE } as never) as { drop?: string };
  expect(result.drop).toContain("withheld");
});

test("refreshes before attaching a configured store and blocks placeholder writes", async ($, on) => {
  mock.clock(on);
  const world = { values: [VALUE] };
  const calls = machine(on, world);
  on("fs.stat", (_engine, e) => ({ value: {
    kind: "file", size: 0, mtimeMs: 0, isLink: false, realPath: e.resolve ? e.path : undefined,
  } }));
  await $.prompt.submit({ text: "hello" } as never);
  world.values = [ROTATED];
  const mention = await $.prompt.mention({ mention: "/fixture/store.json", path: "/fixture/store.json" } as never);
  expect(mention.deny).toContain("masked");
  const marker = "[secret:stored-value]";
  const file_path = "/fixture/store.json";
  for (const input of [
    { tool: "Write", file_path, content: marker },
    { tool: "Edit", file_path, old_string: "original", new_string: marker },
    { tool: "MultiEdit", file_path, edits: [{ new_string: "ordinary" }, { new_string: marker }] },
    { tool: "NotebookEdit", notebook_path: file_path, new_source: marker },
  ]) {
    const write = await $.tool.call(input as never) as { deny?: string };
    expect(write.deny).toContain("blocked a write");
  }
  expect(calls.tools).toBe(0);
  await $.tool.call({ tool: "Edit", file_path, old_string: marker, new_string: "ordinary" } as never);
  await $.tool.call({ tool: "Write", file_path: "/fixture/notes.txt", content: marker } as never);
  expect(calls.tools).toBe(2);
});

test("withholds tool output when refreshing a store fails after a tool runs", async ($, on) => {
  mock.clock(on);
  const world = { failed: false };
  const calls = machine(on, world);
  await $.prompt.submit({ text: "hello" } as never);
  world.failed = true;
  const answer = await $.tool.call({ tool: "Read", file_path: "/fixture/store.json" } as never) as { deny?: string };
  expect(answer.deny).toContain("withheld");
  expect(answer.deny?.includes(VALUE)).toBe(false);
  expect(calls.tools).toBe(1);
});

test("masks a verified native read, including one that keeps a byte order mark", async ($, on) => {
  mock.clock(on);
  let content = VALUE;
  let extra: Record<string, unknown> = {};
  const calls = machine(on, { values: [VALUE], output: VALUE, tool: () => ({
    text: content,
    result: { type: "text", file: { content, startLine: 1, numLines: 1, totalLines: 1, ...extra } },
    ref: 1,
  }) });
  const masked = await $.tool.call({ tool: "Read", file_path: "/fixture/store.json" } as never) as { deny?: string };
  expect(masked.deny).toContain("[secret:stored-value]");
  expect(masked.deny?.includes(VALUE)).toBe(false);
  content = String.fromCharCode(0xfeff) + VALUE;
  const marked = await $.tool.call({ tool: "Read", file_path: "/fixture/store.json" } as never) as { deny?: string };
  expect(marked.deny).toContain("[secret:stored-value]");
  expect(marked.deny?.includes(VALUE)).toBe(false);
  content = VALUE;
  extra = { numLines: 2, totalLines: 5 };
  const partial = await $.tool.call({ tool: "Read", file_path: "/fixture/store.json" } as never) as { deny?: string };
  expect(partial.deny).toContain("withheld");
  expect(calls.tools).toBe(3);
});

test("withholds a mention whose own read no longer matches the snapshots", async ($, on) => {
  mock.clock(on);
  machine(on, { values: [VALUE], output: VALUE, read: ROTATED });
  const answer = await $.prompt.mention({ mention: "/fixture/store.json", path: "/fixture/store.json" } as never) as { deny?: string };
  expect(answer.deny).toContain("withheld");
  expect(JSON.stringify(answer).includes(ROTATED)).toBe(false);
});

test("withholds brace-expanded store output and passes ordinary globs", async ($, on) => {
  mock.clock(on);
  const calls = machine(on, { values: [] });
  const localSuffix = ".local";
  for (const command of [
    "cat /fixture/.{e,x}nv" + localSuffix,
    "cat /fixture/.e{n..n}v" + localSuffix,
    'cat /fixture/.e$"n"v' + localSuffix,
  ]) {
    const answer = await $.tool.call({ tool: "Bash", command } as never);
    expect(answer.deny).toContain("withheld");
    expect(JSON.stringify(answer).includes(VALUE)).toBe(false);
  }
  const ordinary = await $.tool.call({ tool: "Bash", command: "ls *.{ts,js}" } as never);
  expect(ordinary.text).toBe(VALUE);
  expect(calls.tools).toBe(4);
  expect(calls.collect).toBe(1);
});

test("uses the host missing-file error to resolve the parent", async ($, on) => {
  mock.clock(on);
  const calls = machine(on, { output: "ordinary" });
  const file_path = "/fixture/new-notes.txt";
  const inspected: string[] = [];
  on("fs.stat", (_engine, e) => {
    inspected.push(e.path);
    if (e.path === file_path) return { deny: `stat ${e.path} failed: ENOENT` };
    // The host normalizes a parent ending in a separator before the hook sees it.
    const folder = e.path === "/fixture";
    return { value: { kind: folder ? "dir" : "file", size: 0, mtimeMs: 0, isLink: false,
      realPath: folder ? "/fixture" : e.path } };
  });
  const answer = await $.tool.call({ tool: "Write", file_path, content: "[secret:x]" } as never);
  expect(answer.text).toBe("ordinary");
  expect(inspected).toEqual([file_path, "/fixture", "/fixture/store.json"]);
  expect(calls.tools).toBe(1);
});
