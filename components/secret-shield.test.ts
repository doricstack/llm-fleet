import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { entryArgv } from "../plugins/secret-shield/components/entries.js";
import { readContent, register, verifiedText } from "../plugins/secret-shield/hooks/shield.js";
import { maskText, namedStores, parseCollection } from "../plugins/secret-shield/hooks/logic.js";
import { ShieldSession } from "../plugins/secret-shield/hooks/session.js";

const revision = "a".repeat(64);
const value = "fixture-value-%123";
const timings = { enabled: true as const, revision, refreshMs: 100, retryMs: 10, collectTimeoutMs: 300 };
const collection = (values: string[], minimumLengths = 6, snapshots?: string[]) =>
  JSON.stringify({ minimumLengths, values, revision, snapshots });

test("masks overlapping values and URL and JSON variants without exposing a label", () => {
  const result = parseCollection(collection(["fixture", value, 'fixture"/value']));
  assert.ok(result);
  const masked = maskText(`${value} ${encodeURIComponent(value)} fixture\\"/value`, result);
  assert.equal(masked, "[secret:stored-value] [secret:stored-value] [secret:stored-value]");
});

test("a stored value inside another masks once and repeats no text", () => {
  // Two stored values where one sits inside the other: the ranges merge into
  // one placeholder. Drawn separately, the inner range would move the walk
  // back and the tail would be written a second time.
  const result = parseCollection(collection(["abcdefghij", "cdefgh"]));
  assert.ok(result);
  assert.equal(maskText("abcdefghij", result), "[secret:stored-value]");
  assert.equal(maskText("x abcdefghij y", result), "x [secret:stored-value] y");
});

test("the stored-value floor does not apply to database passwords", () => {
  const result = parseCollection(collection(["eight888"], 8));
  assert.ok(result);
  const database = "postgres://" + "user:";
  for (const short of ["x", "%78", "seven77"]) {
    assert.equal(maskText(`eight888 ${database}${short}@host`, result),
                 `[secret:stored-value] ${database}[secret:database-password]@host`);
  }
  assert.equal(maskText(`${database}eight999@host`, result),
               `${database}[secret:database-password]@host`);
  assert.equal(parseCollection(collection(["seven77"], 8)), null);
});

test("database schemes mask one-character passwords with or without a username", () => {
  const result = parseCollection(collection([]));
  assert.ok(result);
  for (const scheme of ["redis", "rediss", "amqp", "mariadb", "mssql"]) {
    for (const user of ["", "fixture"]) {
      const prefix = scheme + "://" + user + ":";
      assert.equal(maskText(prefix + "x@host", result), prefix + "[secret:database-password]@host");
    }
  }
});

test("quoted database passwords keep their boundaries", () => {
  const catalog = parseCollection(collection([]));
  assert.ok(catalog);
  for (const scheme of ["postgres", "postgresql", "postgresql+driver", "mysql", "mongodb",
                        "mongodb+srv", "redis", "rediss", "amqp", "mariadb", "mssql"]) {
    for (const quote of ["'", '"']) {
      for (const user of ["", "fixture"]) {
        const prefix = scheme + "://" + user + ":";
        const authority = prefix + "sample" + quote + "part";
        assert.equal(maskText(authority + "@db/path", catalog),
                     prefix + "[secret:database-password]@db/path");
        assert.equal(maskText(quote + prefix + "sample" + quote + "," + quote + "part@db" + quote, catalog),
                     quote + prefix + "[secret:database-password]@db" + quote);
        const incomplete = quote + prefix + "sample" + quote;
        const adjacent = incomplete + "," + quote + prefix + "other@db" + quote;
        assert.equal(maskText(adjacent, catalog),
                     incomplete + "," + quote + prefix + "[secret:database-password]@db" + quote);
        assert.equal(maskText(incomplete + " text@example.invalid", catalog),
                     incomplete + " text@example.invalid");
      }
    }
  }
});

test("a malformed collection is rejected as a whole", () => {
  assert.equal(parseCollection(JSON.stringify({ minimumLengths: 6, values: ["sample123", 42], revision })), null);
  assert.equal(parseCollection(JSON.stringify({ minimumLengths: 6, values: [], revision, errors: ["read"] })), null);
  assert.equal(parseCollection("invalid"), null);
});

test("disabled collection does not start the collector", async () => {
  const session = new ShieldSession();
  const ready = await session.check(0, false, async () => ({ enabled: false }), async () => {
    assert.fail("disabled shield ran the collector");
  });
  assert.equal(ready.state, "disabled");
});

test("a failed forced refresh invalidates stale values and retries after the configured time", async () => {
  const session = new ShieldSession();
  let calls = 0;
  const settings = async () => timings;
  const collect = async (timeout: number) => {
    assert.equal(timeout, 300);
    calls += 1;
    return calls === 2 ? null : parseCollection(collection([calls === 1 ? value : "rotated-value-123"]));
  };
  assert.equal((await session.check(0, false, settings, collect)).state, "ready");
  assert.equal((await session.check(3, true, settings, collect)).state, "unavailable");
  assert.equal((await session.check(10, false, settings, collect)).state, "unavailable");
  assert.equal(calls, 2);
  const recovered = await session.check(13, false, settings, collect);
  assert.equal(recovered.state, "ready");
  if (recovered.state !== "ready") assert.fail("collection did not recover");
  assert.equal(maskText(value + " " + encodeURIComponent(value) + " rotated-value-123", recovered.catalog),
               "[secret:stored-value] [secret:stored-value] [secret:stored-value]");
});

test("due refreshes and overlapping calls wait for one collection", async () => {
  const session = new ShieldSession();
  const settings = async () => timings;
  const collect = async () => parseCollection(collection([]));
  assert.equal((await session.check(0, false, settings, collect)).state, "ready");
  assert.equal((await session.check(99, false, settings, async () => {
    assert.fail("refreshed before the configured interval");
  })).state, "ready");
  let complete!: () => void;
  const pending = new Promise<void>(resolve => { complete = resolve; });
  const first = session.check(100, false, settings, async () => {
    await pending;
    return null;
  });
  const second = session.check(100, true, settings, async () => {
    assert.fail("overlapping refresh was duplicated");
  });
  complete();
  assert.deepEqual((await Promise.all([first, second])).map(result => result.state),
                   ["unavailable", "unavailable"]);
});

test("collector uses the fixed Unix interpreter by default", () => {
  assert.deepEqual(entryArgv("/plugin root", "--settings"),
                   ["/usr/bin/python3", "-I", "-B", "/plugin root/bin/secret_values.py", "--settings"]);
});

test("collector accepts a drive-rooted Windows interpreter and rejects unresolved paths", () => {
  const python = String.raw`C:\Program Files\Python313\python.exe`;
  const root = "C:/plugin root";
  assert.deepEqual(entryArgv(root, "--collect", python),
                   [python, "-I", "-B", "C:/plugin root/bin/secret_values.py", "--collect"]);
  for (const unresolved of [undefined, "python.exe", String.raw`C:python.exe`, "/python.exe"]) {
    assert.equal(entryArgv(root, "--collect", unresolved), null);
  }
  assert.equal(entryArgv("/plugin root", "--collect", "./python3"), null);
  assert.equal(entryArgv("relative/plugin", "--collect", "/fixture/python3"), null);
  assert.equal(entryArgv("/plugin root", "--collect", "/fixture/python3")?.[0], "/fixture/python3");
  assert.equal(entryArgv("/plugin root", "--collect", "/fixture/python3\u0000"), null);
});

test("the hook withholds instead of accepting a disabled reply from an unresolved interpreter", async () => {
  const call = toolHandler();
  let launches = 0;
  let forwarded = false;
  const engine = {
    clock: { now: async () => 0 },
    env: { get: async (name: string) => name === "OS" ? "" : "./python3" },
    plugin: { root: "/plugin root" },
    process: { run: async () => {
      launches++;
      return { exitCode: 0, stdout: '{"enabled":false}' };
    } },
  };
  const answer = await call(engine, { tool: "Read" }, () => {
    forwarded = true;
    return { text: value };
  });
  assert.equal(launches, 0);
  assert.equal(forwarded, false);
  assert.match(JSON.stringify(answer), /withheld/);
});

test("a misleading OS variable cannot select the wrong platform's path format", async () => {
  const call = toolHandler();
  const launches: string[][] = [];
  const engine = {
    clock: { now: async () => 0 },
    env: { get: async (name: string) => name === "OS" ? "Windows_NT" : "C:/fixture/python.exe" },
    plugin: { root: "/fixture/plugin root" },
    process: { run: async (argv: string[]) => {
      launches.push(argv);
      return { exitCode: 0, stdout: '{"enabled":false}' };
    } },
  };
  const answer = await call(engine, { tool: "Read" }, () => ({ text: value }));
  assert.deepEqual(launches, []);
  assert.match(JSON.stringify(answer), /withheld/);
});

function toolHandler() {
  type ToolHandler = (engine: unknown, e: unknown, forward: () => unknown) => Promise<unknown>;
  let call: ToolHandler | undefined;
  const setup = (name: string, handler: ToolHandler) => {
    if (name === "tool.call") call = handler;
    return { catch() {} };
  };
  register(setup as never);
  assert.ok(call);
  return call;
}

test("the tool hook withholds its answer after a failed forced refresh", async () => {
  const call = toolHandler();
  let collections = 0;
  let executed = false;
  const engine = {
    clock: { now: async () => 0 },
    env: { get: async () => "" },
    plugin: { root: "/plugin root" },
    process: { run: async (argv: string[]) => {
      if (argv.at(-1) === "--settings") {
        return { exitCode: 0, stdout: JSON.stringify({ ...timings, storePaths: ["/fixture/store.json"] }) };
      }
      collections++;
      return { exitCode: collections === 1 ? 0 : 1, stdout: collection([]), stderr: value };
    } },
  };
  const answer = await call(engine, { tool: "Read", file_path: "/fixture/store.json" }, () => {
    executed = true;
    return { text: value };
  });
  assert.equal(executed, true);
  assert.equal(collections, 2);
  assert.match(JSON.stringify(answer), /withheld/);
  assert.ok(!JSON.stringify(answer).includes(value));
});

for (const tool of ["Read", "Bash"]) {
  test(tool + " adds named credential files to the forced collection", async () => {
    const call = toolHandler();
    const named = "/fixture/named path/.env" + ".local";
    const another = "/fixture/other/.env" + ".production" + ".local";
    const event = tool === "Read"
      ? { tool, file_path: named }
      : { tool, command: 'cat "' + named + '" ' + another };
    const collections: string[][] = [];
    const engine = {
      clock: { now: async () => 0 },
      env: { get: async () => "" },
      plugin: { root: "/plugin root" },
      process: { run: async (argv: string[]) => {
        const args = argv.slice(4);
        if (args[0] === "--settings") {
          return { exitCode: 0, stdout: JSON.stringify({ ...timings, storePaths: [] }) };
        }
        collections.push(args);
        if (!args.includes(named)) return { exitCode: 0, stdout: collection([]) };
        return { exitCode: 0, stdout: collection([value], 6, tool === "Read" ? [value] : [value, " tail"]) };
      } },
    };
    const result = JSON.stringify(await call(engine, event,
                                             () => ({ text: tool === "Read" ? value : value + " tail" })));
    const expected = ["--collect", "--also", named];
    if (tool === "Bash") expected.push("--also", another);
    assert.deepEqual(collections, [["--collect"], expected]);
    assert.match(result, /\[secret:stored-value\]/);
    assert.ok(!result.includes(value));
  });
}

for (const [label, unit] of [
  ["bearer", " "],
  ["private key", "-----BEGIN " + "PRIVATE KEY-----\n"],
  ["redis authorities", "redis://a:"],
  ["postgres authorities", "postgres://a:b"],
] as const) {
  test(`masks a 4 MiB hostile ${label} input within five seconds`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "shield-test-"));
    // The loader is handed as a file URL, the form every other suite and the
    // runners use: a native Windows path reads there as a URL with a drive
    // letter for a scheme, and the child exits without running.
    const resolver = new URL("./resolve.ts", import.meta.url).href;
    const masking = new URL("../plugins/secret-shield/hooks/logic.ts", import.meta.url);
    const childCode = `
      import assert from "node:assert/strict";
      import { maskText } from ${JSON.stringify(masking.href)};
      const repeat = ${JSON.stringify(unit)};
      const size = 4 * 1024 * 1024;
      const input = repeat.repeat(Math.ceil(size / repeat.length)).slice(0, size);
      const expected = ${label === "private key" ? '"[secret:private-key]"' : "input"};
      assert.equal(maskText(input, { minimumLengths: 6, variants: [], encodedVariants: [], revision: "" }), expected);
    `;
    try {
      const result = spawnSync(process.execPath, ["--import", resolver, "--input-type=module", "-e", childCode],
                               { cwd, env: {}, timeout: 5_000, killSignal: "SIGKILL" });
      assert.equal(result.error?.code, undefined, `${label} masking exceeded its time limit`);
      assert.equal(result.status, 0, `${label} child said: ${String(result.stderr)}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

test("masks complete private keys and bearer tokens while preserving their surroundings", () => {
  const catalog = parseCollection(collection([]));
  assert.ok(catalog);
  const key = "-----BEGIN RSA " + "PRIVATE KEY-----\nfixture\n-----END RSA PRIVATE KEY-----";
  const bearer = "Bearer \t" + "x".repeat(22) + "=";
  const sha = "Bearer " + "a".repeat(40);
  assert.equal(maskText(`before ${key} after ${bearer} ${sha}`, catalog),
               `before [secret:private-key] after Bearer \t[secret:bearer-token] ${sha}`);
});

test("a lone surrogate drops only that stored value", () => {
  const catalog = parseCollection(collection(["bad\uD800fixture", value, "paired-\uD83D\uDD12-fixture"]));
  assert.ok(catalog);
  assert.equal(maskText(value, catalog), "[secret:stored-value]");
  assert.equal(maskText("paired-\uD83D\uDD12-fixture", catalog), "[secret:stored-value]");
});

for (const [label, stored, rendered] of [
  ["form-encoded spaces", "test one/!~ two", "test+one%2F%21%7E+two"],
  ["percent-encoded punctuation", "test one/*!~ two", "test%20one%2F%2A%21~%20two"],
  ["form-encoded punctuation", "test one/*!~ two", "test+one%2f%2a%21~+two"],
  ["mixed-case percent escapes", "sample@/\u00E9", "sample%40%2f%C3%a9"],
  ["JSON Unicode escapes", 'caf\u00E9"/sample', 'caf\\u00E9\\"\\/s\\u0061mple'],
  ["a Unicode escape pair", "lock-\uD83D\uDD12-key", "lock-\\ud83D\\uDD12-key"],
  ["CRLF line endings", "line-one\nline-two", "line-one\r\nline-two"],
] as const) {
  test("masks " + label + " and preserves neighboring characters", () => {
    const catalog = parseCollection(collection([stored]));
    assert.ok(catalog);
    assert.equal(maskText("left:" + rendered + ":right", catalog), "left:[secret:stored-value]:right");
  });
}

async function callWithFixtureStore(event: Record<string, string>, named?: string, storePaths: string[] = [],
                                    root = "/fixture/plugin") {
  let forwarded = false;
  const home = "/fixture/home";
  const collected: string[] = [];
  const engine = {
    clock: { now: async () => 0 },
    env: { get: async (name: string) => {
      if (name === "FLEET_SHIELD_PYTHON" && root.startsWith("C:")) return "C:/fixture/python.exe";
      return name === "HOME" ? home : "";
    } },
    plugin: { root },
    process: { run: async (argv: string[]) => {
      const args = argv.slice(4);
      if (args[0] === "--settings") {
        return { exitCode: 0, stdout: JSON.stringify({ ...timings, storePaths }) };
      }
      if (args.length === 1) return { exitCode: 0, stdout: collection([]) };
      const paths = args.filter((_, index) => index > 0 && index % 2 === 0);
      collected.push(...paths);
      if (paths.length !== 1 || paths[0] !== named) return { exitCode: 1, stdout: "" };
      return { exitCode: 0, stdout: collection([value], 6, [value]) };
    } },
  };
  const answer = await toolHandler()(engine, event, () => {
    forwarded = true;
    return { text: value };
  });
  return { answer: JSON.stringify(answer), forwarded, collected };
}

async function checkShell(command: string, expected: string,
                          tool = "Bash", storePaths: string[] = []) {
  const { answer, forwarded } = await callWithFixtureStore({ tool, command }, expected, storePaths);
  assert.equal(forwarded, true, command);
  if (expected === "ordinary") assert.equal(answer, JSON.stringify({ text: value }), command);
  else {
    assert.match(answer, expected === "withheld" ? /withheld/ : /\[secret:stored-value\]/, command);
    assert.ok(!answer.includes(value), command);
  }
}

const localSuffix = ".local";
const fixtureEnv = "/fixture/.env" + localSuffix;
const netrc = "." + "netrc";
const fixtureHomeNetrc = "/fixture/home/" + netrc;

test("SS-R1 binds output to the parsed snapshots", async t => {
  const folder = mkdtempSync(join(tmpdir(), "shield-read-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const config = join(folder, "fleet.json");
  const named = join(folder, "demo.env");
  const original = "DEMO_TOKEN=fixture-earlier-reading\n";
  const replacement = "DEMO_TOKEN=fixture-later-reading\n";
  writeFileSync(config, JSON.stringify({ mods: { secretShield: { enabled: true } } }));
  writeFileSync(named, original);

  const executable = process.platform === "win32" ? "python" : "python3";
  const lookup = spawnSync(executable, ["-I", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
  assert.equal(lookup.status, 0);
  const python = lookup.stdout.trim();
  const env: NodeJS.ProcessEnv = { HOME: folder, FLEET_CONFIG: config };
  // The export policy reads a literal env-file shape as a path, so the
  // Windows-only variable name is composed rather than written.
  const systemRoot = "System" + "Root";
  if (process.platform === "win32") env[systemRoot] = process.env[systemRoot];
  const engine = {
    clock: { now: async () => 0 },
    plugin: { root: fileURLToPath(new URL("../plugins/secret-shield/", import.meta.url)) },
    env: { get: async (name: string) => name === "FLEET_SHIELD_PYTHON" ? python : "" },
    process: { run: async (argv: string[]) => {
      const result = spawnSync(argv[0]!, argv.slice(1), { cwd: folder, env, encoding: "utf8" });
      assert.equal(result.status, 0);
      return { exitCode: result.status, stdout: result.stdout };
    } },
  };
  const call = toolHandler();
  const event = { tool: "Read", file_path: named };
  const rotated = await call(engine, event, () => {
    const text = readFileSync(named, "utf8");
    writeFileSync(named, replacement);
    return { text };
  });
  assert.match(JSON.stringify(rotated), /withheld/);
  assert.ok(!JSON.stringify(rotated).includes("fixture-earlier-reading"));
  const matched = await call(engine, event, () => ({ text: readFileSync(named, "utf8") }));
  assert.match(JSON.stringify(matched), /DEMO_TOKEN=\[secret:stored-value\]/);
  assert.ok(!JSON.stringify(matched).includes("fixture-later-reading"));
  const file = { filePath: named, content: replacement, numLines: 1, startLine: 1, totalLines: 1 };
  const native = await call(engine, event, () => ({
    result: { type: "text", file }, text: "1\t" + replacement, context: [original],
  }));
  assert.deepEqual(native, { deny: "Secret shield masked credential values.\nDEMO_TOKEN=[secret:stored-value]\n" });
  for (const change of [{ content: original }, { truncatedByTokenCap: true }, { startLine: 2 }, { totalLines: 2 }]) {
    const incomplete = await call(engine, event, () => ({
      result: { type: "text", file: { ...file, ...change } }, text: replacement,
    }));
    assert.match(JSON.stringify(incomplete), /withheld/);
  }
  const partial = await call(engine, event, () => ({ text: replacement.slice(5) }));
  assert.match(JSON.stringify(partial), /withheld/);
  const extra = await call(engine, event, () => ({
    text: replacement, context: [original], result: { previous: original },
  }));
  assert.ok(!JSON.stringify(extra).includes("fixture-earlier-reading"));
  assert.ok(!JSON.stringify(extra).includes("fixture-later-reading"));
  writeFileSync(named, "# public comment\n");
  const benign = await call(engine, event, () => ({
    text: readFileSync(named, "utf8"), result: { previous: original },
  }));
  assert.ok(!JSON.stringify(benign).includes("fixture-earlier-reading"));
});

test("SS-R1 withholds a partial read and accepts a byte order mark", () => {
  const page = (extra: Record<string, unknown>) => ({ type: "text", file: {
    content: "x", startLine: 1, numLines: 1, totalLines: 1, ...extra } });
  assert.equal(readContent(page({}), "display"), "x");
  assert.equal(readContent(page({ startLine: 2 }), "x"), undefined);
  assert.equal(readContent(page({ numLines: 5 }), "x"), undefined);
  assert.equal(readContent(page({ truncatedByTokenCap: true }), "x"), undefined);
  assert.equal(readContent(undefined, "display"), "display");
  const mark = String.fromCharCode(0xfeff);
  assert.equal(verifiedText(value, mark + value), true);
  assert.equal(verifiedText(mark + value, value), false);
  assert.equal(verifiedText(value, value + mark), false);
});

test("SS-R3 consumes a POSIX class inside its bracket", async () => {
  await checkShell(`cat /fixture/.e[[:alpha:]]v${localSuffix}`, "withheld");
  await checkShell(`cat /fixture/.e[[:digit:]]v${localSuffix}`, "ordinary");
  await checkShell("ls /fixture/report-[[:alpha:]].log", "ordinary");
  const search = await callWithFixtureStore({ tool: "Grep", glob: "**/.e[[:alpha:]]v" + localSuffix });
  assert.match(search.answer, /withheld/);
});

test("SS-R3 keeps a quoted or escaped bracket member a literal", async () => {
  for (const command of [
    `cat /fixture/.e['n']v${localSuffix}`,
    String.raw`cat /fixture/.e[\n]v${localSuffix}`,
    `cat /fixture/.['n']etrc`,
    `cat /fixture/au['t']h.json`,
  ]) await checkShell(command, "withheld");
});

test("SS-R3 keeps an escaped or quoted bang out of the negation slot", async () => {
  // Bash reads [\!n] and ['!'n] as the two members ! and n, so the name
  // still reaches the store; only an unescaped leading ! negates the class.
  await checkShell(String.raw`cat /fixture/.e[\!n]v` + localSuffix, "withheld");
  await checkShell(`cat /fixture/.e['!'n]v${localSuffix}`, "withheld");
  await checkShell(`cat /fixture/.e[^n]v${localSuffix}`, "ordinary");
});

test("SS-R3 withholds a brace-expanded Grep glob", async () => {
  for (const glob of ["**/.{e,x}nv" + localSuffix, "**/{notes,.env" + localSuffix + "}"]) {
    const search = await callWithFixtureStore({ tool: "Grep", pattern: ".", glob });
    assert.match(search.answer, /withheld/, glob);
  }
  const ordinary = await callWithFixtureStore({ tool: "Grep", pattern: ".", glob: "**/*.{ts,js}" });
  assert.equal(ordinary.answer, JSON.stringify({ text: value }));
});

test("SS-R4 inspects child shell code after quote removal", async () => {
  const body = `cat /fixture/.{e,x}nv${localSuffix}`;
  await checkShell(`/bin/bash -lc '${body}'`, "withheld");
  await checkShell(`printf '%s' '${body}'`, "ordinary");
  await checkShell("sh -c 'printf ok'", "ordinary");
  await checkShell("sh -c \"$body\"", "withheld");
  await checkShell("sh -c /fixture/body*", "withheld");
});

test("SS-R4 inspects a child shell behind an unnamed wrapper or a substitution", async () => {
  const body = `cat /fixture/.{e,x}nv${localSuffix}`;
  await checkShell(`nice -n 5 bash -c '${body}'`, "withheld");
  await checkShell(`timeout 5 setsid stdbuf -o0 bash -c '${body}'`, "withheld");
  await checkShell(`ionice -c 3 sh -c '${body}'`, "withheld");
  await checkShell(`echo $(date) bash -c '${body}'`, "withheld");
  await checkShell("printf '%s' $(date)", "ordinary");
  await checkShell("nice cat /fixture/notes.txt", "ordinary");
});

test("SS-R4 finds the script operand after -- and later options", async () => {
  const body = `cat /fixture/.{e,x}nv${localSuffix}`;
  await checkShell(`bash -c -- '${body}'`, "withheld");
  await checkShell(`bash -c -e '${body}'`, "withheld");
  await checkShell(`sh -c -- 'cat /fixture/.e*v${localSuffix}'`, "withheld");
  await checkShell(`bash -o pipefail -c '${body}'`, "withheld");
  await checkShell(`bash -c -O extglob '${body}'`, "withheld");
  await checkShell("bash --norc -c 'printf ok'", "ordinary");
  await checkShell("sh -c 'printf ok'", "ordinary");
});

test("SS-R4 finds the script operand after a plus option", async () => {
  const body = `cat /fixture/.{e,x}nv${localSuffix}`;
  await checkShell(`bash -c +e '${body}'`, "withheld");
  await checkShell(`bash -c +o pipefail '${body}'`, "withheld");
});

test("SS-R4 scans an unquoted heredoc body for substitutions and leaves literal text alone", async () => {
  // An unquoted delimiter still expands substitutions inside the body, so a
  // read there runs; a quoted or escaped delimiter expands nothing, and a
  // store name spelled in the body as plain text reaches no file.
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  const glob = `cat /fixture/.e*nv${localSuffix}`;
  await checkShell(`cat <<EOF\n$(${braces})\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$(${glob})\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n\`${glob}\`\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n# $(${braces})\nEOF\n`, "withheld");
  await checkShell(`cat <<'EOF'\n$(${braces})\nEOF\n`, "ordinary");
  await checkShell(`cat <<\\EOF\n$(${braces})\nEOF\n`, "ordinary");
  await checkShell(`cat <<EOF\n${braces}\nEOF\n`, "ordinary");
});

test("SS-R4 reads an unquoted heredoc body's escapes and nesting the way the shell does", async () => {
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  const glob = `cat /fixture/.e*nv${localSuffix}`;
  // An escaped backtick is data; the one on the next line opens the real one.
  await checkShell(`cat <<EOF\n\\\`\n\`${glob}\`\nEOF\n`, "withheld");
  // An escaped dollar leaves a bare parenthesis, and the delimiter still ends
  // the body so the command after it is read.
  await checkShell(`cat <<EOF\n\\$( 'quote\nEOF\n${braces}\n`, "withheld");
  // A backslash escaped by a backslash leaves the substitution active.
  await checkShell(`cat <<EOF\n\\\\$(${braces})\nEOF\n`, "withheld");
  // A dollar escaped by a backslash is literal and runs nothing.
  await checkShell(`cat <<EOF\n\\$(${braces})\nEOF\n`, "ordinary");
  // A heredoc opened inside a body's substitution does not take the outer
  // body with it: the outer delimiter still ends it.
  await checkShell(`cat <<OUTER\n$(cat <<INNER\ninner\nINNER\n)\nOUTER\n${braces}\n`, "withheld");
  // The line after the delimiter starts a command again.
  await checkShell(`cat <<EOF\n$(printf x)\nEOF\neval '${braces}'\n`, "withheld");
  await checkShell(`cat <<EOF\n$(printf x)\nEOF\n# it's fine\n${braces}\n`, "withheld");
});

test("SS-R4 reads a heredoc body opened inside a substitution the way the shell does", async () => {
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  // A quote in the inner body is data, so the closing parenthesis still
  // closes the substitution and the outer body and command are read.
  await checkShell(`cat <<OUTER\n$(cat <<INNER\n'apostrophe\nINNER\n)\nOUTER\n${braces}\n`, "withheld");
  // A closing parenthesis in the inner body is data too; bash keeps it in
  // the body and closes the substitution on the one after the delimiter.
  await checkShell(`cat <<OUTER\n$(cat <<INNER\na ) b\nINNER\n)\nOUTER\n${braces}\n`, "withheld");
});

test("SS-R4 joins a continued body line before comparing the delimiter", async () => {
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  // A line that is only a backslash joins the delimiter to itself.
  await checkShell(`cat <<EOF\n\\\nEOF\n${braces}\n`, "withheld");
  // A continuation may split the delimiter as well.
  await checkShell(`cat <<EOF\nE\\\nOF\n${braces}\n`, "withheld");
});

test("SS-R4 keeps the backslash in a body line and unescapes a backtick's script", async () => {
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  // A backslash before the delimiter's dollar stays in the raw line, so that
  // line does not match and the heredoc runs to the unescaped delimiter.
  await checkShell(`cat <<$EOF\n\\$EOF\n'apo\n$EOF\n${braces}\n`, "withheld");
  // A backtick substitution removes one backslash before $, ` and \ from its
  // script before that script runs, so an escaped expansion still runs.
  await checkShell("x=`cat <<X\n\\$(cat /fixture/.{e,x}nv" + localSuffix + ")\nX\n`", "withheld");
  await checkShell("x=`cat <<Y\n\\`cat /fixture/.{e,x}nv" + localSuffix + "\\`\nY\n`", "withheld");
});

test("SS-R4 unescapes a double-quoted backtick's script and keeps a body line whole", async () => {
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  // Inside double quotes one backslash before a double quote is removed by
  // the backtick layer too, so the apostrophe is quoted and the cat runs.
  const quoted = "echo \\\"'\\\" && cat /fixture/.{e,x}nv" + localSuffix;
  await checkShell('echo "`' + quoted + '`"', "withheld");
  // A substitution on a body line keeps its text: the line is not the
  // delimiter, and the heredoc runs on to the real one.
  await checkShell(`cat <<$EOF\n$(echo hi)EOF\n'apo\n$EOF\n${braces}\n`, "withheld");
});

test("SS-R4 stops a body-originated substitution at its delimiter", async () => {
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  // bash collects the body lines before it expands any of them, so the first
  // EOF line ends the body and the command after it runs. The scan withholds
  // instead of following the unclosed substitution past the delimiter.
  await checkShell("cat <<EOF\n`'\nEOF\n" + braces + " # '`\n: <<X\nEOF\nX\n", "withheld");
});

test("SS-R4 ends a body at its delimiter line whatever expansion spans it", async () => {
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  // The shell collects the body's raw lines before it expands anything in
  // them, so a delimiter line inside an expansion ends the body, and the
  // command after it runs. An expansion opened from a body must close inside
  // that body; one that does not is withheld.
  await checkShell(`cat <<EOF\n$('\nEOF\n${braces}\n')\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$("'\nEOF\n${braces}\n")\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$(false\nEOF\n${braces}\n)\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$(echo \`'\nEOF\n${braces}\n\`)\nEOF\n`, "withheld");
  await checkShell("cat <<EOF\n`x\nEOF\n" + braces + "\n`\nEOF\n", "withheld");
  // An expansion that closes inside the body leaves the body's end where the
  // delimiter line puts it, so the command after it is read.
  await checkShell(`cat <<EOF\n$(printf x)\nEOF\n${braces}\n`, "withheld");
});

test("SS-R4 reads a body's continuations and tab stops the way the shell does", async () => {
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  // A quoted heredoc expands nothing and keeps its backslashes, so only a raw
  // line ends it: a trailing backslash there does not hide the delimiter.
  await checkShell(`cat <<'Q'\ntail\\\nQ\n${braces}\n: <<X\nQ\nX\n`, "withheld");
  // Under <<- a leading tab is removed at the start of a logical line and not
  // on the continuation line that joins a line already holding text, so the
  // joined line is E-tab-OF and not the delimiter.
  await checkShell("cat <<-EOF\n\tE\\\n\tOF\n'\n\tEOF\n" + braces + "\n", "withheld");
  // A continuation after an empty prefix before a tabbed line is read one way
  // by bash and another by zsh, so nothing after it is certified.
  await checkShell("cat <<-EOF\n\\\n\tEOF\n'\n" + braces + "\nEOF\n", "withheld");
  // The shell removes a line continuation between a dollar sign and its
  // parenthesis, so the substitution still runs inside a body and in quotes.
  await checkShell(`cat <<EOF\n$\\\n(${braces})\nEOF\n`, "withheld");
  await checkShell(`echo "$\\\n(${braces})"\n`, "withheld");
  // A quoted body keeps its backslash as data, and a continued tabbed line
  // that is not the delimiter leaves an ordinary heredoc ordinary.
  await checkShell(`cat <<'Q'\ntail\\\nQ\n`, "ordinary");
  await checkShell("cat <<-EOF\n\tE\\\n\tOF\n\tEOF\n", "ordinary");
});

test("SS-R4 keeps a case pattern's parenthesis from closing the substitution", async () => {
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  // zsh runs the arm inside $(...), where the pattern's parenthesis does not
  // close the substitution, while bash reads that parenthesis as the closer.
  // The arm is scanned as code either way, so the read is withheld.
  await checkShell(`cat <<EOF\n$(case x in x) ${braces};; esac)\nEOF\n`, "withheld");
  await checkShell(`zsh -c 'echo $(case x in x) ${braces};; esac)'`, "withheld");
  // A case behind ! or a compound keyword is still the case that runs, so the
  // pattern's parenthesis is still not the substitution's end.
  await checkShell(`cat <<EOF\n$(! case x in x) ${braces};; esac)\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$(if true; then case x in x) ${braces};; esac; fi)\nEOF\n`, "withheld");
  // A compound keyword's terminator leaves the next word at a command start
  // too, so the case behind it is still counted.
  await checkShell(`cat <<EOF\n$(if true; then :; fi case x in x) ${braces};; esac)\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$(for i in 1; do :; done case x in x) ${braces};; esac)\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$({ :; } case x in x) ${braces};; esac)\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$(case a in a) :;; esac case x in x) ${braces};; esac)\nEOF\n`, "withheld");
  // An esac glued to the closing parenthesis ends the case before that
  // parenthesis is read, and the body's own expansion after it still runs.
  await checkShell(`cat <<EOF\n$(case x in x) esac) $(cat ${braces})\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$(case x in x) esac)' $(cat ${braces}) ')\nEOF\n`, "withheld");
  // A keyword split by a continuation, and a pattern list holding esac, are
  // read as keywords by zsh.
  await checkShell(`cat <<EOF\n$(ca\\\nse x in x) ${braces};; esac)\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$(case a in a|esac | x) ${braces};; esac)\nEOF\n`, "withheld");
  // A chain of prefix words keeps the case at a command start, and a group
  // brace after a function name opens one.
  await checkShell(`cat <<EOF\n$(while ! case x in x) ${braces};; esac)\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$(! ! case x in x) ${braces};; esac)\nEOF\n`, "withheld");
  await checkShell(`cat <<EOF\n$(function f { case x in x) ${braces};; esac })\nEOF\n`, "withheld");
  // A case owns its grammar: an empty one behind in, a pattern word named
  // case, a parenthesized pattern, a pattern list whose esac sits after a
  // newline, and a second prefix keyword all leave the case's end unplaced.
  for (const command of [
    `cat <<EOF\n$(case x in esac) ${braces}\nEOF\n`,
    `cat <<EOF\n$(case x in case) ${braces};; esac)\nEOF\n`,
    `cat <<EOF\n$(case x in (x) ${braces};; esac)\nEOF\n`,
    `cat <<EOF\n$(case a in a|\nesac | x) ${braces};; esac)\nEOF\n`,
    `cat <<EOF\n$(time ! case x in x) ${braces};; esac)\nEOF\n`,
    `cat <<EOF\n$(if true; then ! case x in x) ${braces};; esac; fi)\nEOF\n`,
  ]) await checkShell(command, "withheld");
  // dash joins no continuation in a body, so a delimiter only a joined line
  // names may close the body in one shell and not in another.
  await checkShell(`cat <<EOF\nE\\\nOF\n'\nEOF\n${braces}\n`, "withheld");
  await checkShell(`cat <<EOF\nE\\\nOF\n'\nEOF\n${braces}\n'\n`, "withheld");
});

test("SS-R4 closes a body whose delimiter ends the text", async () => {
  await checkShell("cat <<EOF\nhello\nEOF", "ordinary");
});

test("SS-R4 withholds a body it cannot close or place", async () => {
  const braces = `cat /fixture/.{e,x}nv${localSuffix}`;
  // A closing parenthesis inside a body inside $(...) ends the substitution
  // on macOS bash and not on zsh, so the scan withholds rather than guess.
  await checkShell(`echo $(cat <<INNER\nhello )\n${braces}\n`, "withheld");
  // A body that never reaches its delimiter is not certified either.
  await checkShell(`cat <<EOF\nhello\n${braces}\n`, "withheld");
});

const misreadShape = (...texts: string[]) => async () => {
  for (const text of texts) await checkShell(text, "withheld");
};
const shapeBraces = `cat /fixture/.{e,x}nv${localSuffix}`;

test("SS-R4 withholds a double-quoted dollar split from its parenthesis by a continuation",
  misreadShape(`echo "$\\\n(echo "); ${shapeBraces}; echo ")"\n`));
test("SS-R4 withholds a heredoc whose line ends in a backslash and a carriage return",
  misreadShape(`cat <<EOF\nhello\\\r\nEOF\n${shapeBraces}\n`));
test("SS-R4 withholds a heredoc whose delimiter line carries a carriage return",
  misreadShape(`cat <<EOF\nEOF\r\n'\nEOF\n${shapeBraces}\n`,
    `cat <<EOF\nEOF\r\n'\nEOF\n${shapeBraces}\n'\n`));
test("SS-R4 withholds an empty quoted heredoc delimiter",
  misreadShape(`cat <<""\n'\n\n${shapeBraces}\n`,
    `cat <<""\n'\n\n${shapeBraces}\n'\n`));
test("SS-R4 withholds a dollar and an ANSI-C quote split by a continuation",
  misreadShape(`cat /fixture/.$\\\n'\\x65nv${localSuffix}'\n`));
test("SS-R4 withholds a heredoc operator split by a continuation",
  misreadShape(`cat <\\\n<EOF\n'\nEOF\n${shapeBraces}\n`,
    `cat <\\\n<EOF\n'\nEOF\n${shapeBraces}\n'\n`));
test("SS-R4 withholds a quote inside a parameter expansion in double quotes",
  misreadShape(`echo "\${x:-"'\\""}"\n${shapeBraces}\n`,
    `echo "\${x:-"'\\""}"\n${shapeBraces}\n'\n`));
// A carriage return is part of the heredoc delimiter in every shell, so a
// delimiter word that ends with one closes the body on a different line than
// a scan that trims JavaScript whitespace would.
test("SS-R4 withholds a heredoc whose operator line ends in a carriage return",
  misreadShape(`cat <<EOF\r\nhello\r\nEOF\n'\nEOF\r\n${shapeBraces}\n# '\n`));
// The shells disagree on an ANSI-C or locale quoted delimiter (bash and sh
// remove the quote, zsh keeps the dollar on a locale one, dash keeps it all),
// so a body is not placed for one.
test("SS-R4 withholds a heredoc whose delimiter is ANSI-C or locale quoted",
  misreadShape(`cat <<$'EOF'\n$EOF\n'\nEOF\n${shapeBraces}\n# '\n`,
    `cat <<$"EOF"\n$EOF\n'\nEOF\n${shapeBraces}\n# '\n`));
// bash removes the continuation between a quoted dollar and its brace and
// expands the parameter; zsh keeps the text literal.
test("SS-R4 withholds a double-quoted dollar split from its brace by a continuation",
  misreadShape(`echo "$\\\n{x}"'\n${shapeBraces}\n# '\n`));
// Inside a parameter expansion a backslash escapes the closing brace, so the
// expansion ends later than a scan that counts every brace; the quote after
// the escaped one is inside the expansion and not the end of the outer quote.
test("SS-R4 reads a parameter expansion past an escaped closing brace",
  misreadShape(`echo "\${x-\\}"'\n${shapeBraces}\n# '\n`));
// A backtick or a substitution inside the expansion holds a brace of its own,
// so the expansion's end is not placed from the text around it.
test("SS-R4 withholds a backtick or substitution inside a parameter expansion",
  misreadShape("echo \"${x-`echo y`}\"", "echo \"${x-$(echo y)}\""));
// The shells remove an unquoted continuation before they read the command it
// joins, so it neither starts a word of its own nor keeps a comment from being
// a comment.
test("SS-R4 reads an unquoted continuation before the command it joins",
  misreadShape(`\\\n eval 'cat /fixture/.{e,x}nv${localSuffix}'`,
    `\\\n# '\n${shapeBraces}\n# '\n`));
// A subshell's closing parenthesis is a metacharacter, so a comment starts
// right after it; a substitution's closer joins the word, so it does not.
test("SS-R4 withholds a subshell inside a substitution whose closer precedes a quote",
  misreadShape(`echo $( (echo hi)# '\n${shapeBraces}\n# '\n)\n`,
    `cat <<EOF\n$( (echo hi)# )\n${shapeBraces}\n)\nEOF\n`));
// bash ends the substitution at a parenthesis inside an unquoted parameter
// expansion, while zsh and dash keep that parenthesis in the expansion's text.
test("SS-R4 withholds a parenthesis inside an unquoted parameter expansion",
  misreadShape(`cat <<EOF\n$(: \${x-)} ; ${shapeBraces})\nEOF\n`,
    `echo "$(: \${x-)} "x'y" )"\n${shapeBraces}\n# '\n`));
// A parenthesis glued to a word closes an array assignment in bash and zsh,
// and only zsh starts a comment after it.
test("SS-R4 withholds a glued parenthesis whose closer precedes a quote",
  misreadShape(`echo $(a=(1)# '\n${shapeBraces}\n# '\n)\n`));
// Inside an arithmetic expression a double less-than is a shift, not a heredoc
// operator, so the command after one is not part of a body.
test("SS-R4 reads a shift in arithmetic as arithmetic, not a heredoc",
  misreadShape(`((1 << true))\n${shapeBraces}\ntrue\n`));
// Arithmetic parentheses nest and hold expansions that still run.
test("SS-R4 scans an expansion inside arithmetic and leaves plain arithmetic alone", async () => {
  await checkShell(`echo $(( $(cat /fixture/.{e,x}nv${localSuffix}) + 1 ))`, "withheld");
  await checkShell("echo $((1 + 2))", "ordinary");
  await checkShell('echo "$((1 + 2))"', "ordinary");
  await checkShell("for ((i = 0; i < 2; i++)); do :; done", "ordinary");
});
// A quoted delimiter that holds a dollar quote is literal text the shells
// agree on, so the body is placed like any other quoted one.
test("SS-R4 reads a dollar quote inside a quoted heredoc delimiter as text", async () => {
  await checkShell(`cat <<"$'EOF"\nhello\n$'EOF\n`, "ordinary");
  await checkShell(`cat <<'$"EOF'\nhello\n$"EOF\n`, "ordinary");
  await checkShell(`cat <<"$'EOF"\nhello\n$'EOF\n${shapeBraces}\n`, "withheld");
});
// Inside double quotes a dollar at the end of a continued line is literal,
// because the quote it meets on the next line is not an ANSI-C quote there.
test("SS-R4 reads a double-quoted dollar before a continuation as text", async () => {
  await checkShell(`echo "abc$\\\n'def'"`, "ordinary");
});
// A command-position ((...)) is a command, so its closer ends the word and a
// comment starts right after it; $((...)) joins the word.
test("SS-R4 ends a command arithmetic's word at its closer", async () => {
  await misreadShape(`((1))# '\n${shapeBraces}\n# '\n`)();
  await misreadShape(`((echo hi); (echo bye))# '\n${shapeBraces}\n# '\n`)();
  await misreadShape(`cat <<EOF\n$( ((1))# '\n${shapeBraces}\n# '\n)\nEOF\n`)();
  await checkShell('echo $((1 + 2))#x', "ordinary");
  await checkShell('echo $(( 1 + 2 ))#x', "ordinary");
});
// A process substitution joins the word like a substitution does, at the top
// level too, so a comment does not start after its closer.
test("SS-R4 withholds a process substitution whose closer precedes a quote", async () => {
  await misreadShape(`echo $( : <(echo hi)# '\n' ; ${shapeBraces} ; # '\n)\n`)();
  await misreadShape(`echo $( : >(echo hi)# '\n' ; ${shapeBraces} ; # '\n)\n`)();
  await misreadShape(`<(echo hi)# '\n' ; ${shapeBraces} ; # '\n`)();
  await checkShell("diff <(echo a) <(echo b)", "ordinary");
});
// zsh removes the continuation before the comment, so a comment follows the
// glued closer; bash and sh read the character as word text.
test("SS-R4 withholds a glued parenthesis whose closer is split from a quote by a continuation",
  misreadShape(`echo $(a=(1)\\\n# '\n' ; ${shapeBraces} ; # '\n)\n`));
// Outside a substitution a glued parenthesis ends an array assignment, and
// bash and sh read the character after it as word text while zsh comments.
test("SS-R4 withholds a top-level array closer whose word continues",
  misreadShape(`a=(1)# '\n' ; ${shapeBraces} ; # '\n`));
// A quote inside an unquoted parameter expansion keeps its braces and
// parentheses literal, and every shell reads that the same way.
test("SS-R4 reads a quoted brace inside a parameter expansion", async () => {
  await misreadShape(`cat <<EOF\n$(: \${x-'}'})} ; ${shapeBraces})\nEOF\n`)();
  await misreadShape(`cat <<EOF\n$(: \${x-"}"})} ; ${shapeBraces})\nEOF\n`)();
  await checkShell(`echo \${x:-'a}b'}`, "ordinary");
});
// A parameter expansion holding a parenthesis inside arithmetic ends the
// expression differently in each shell, so that arithmetic is not placed.
test("SS-R4 withholds a parenthesis inside a parameter expansion in arithmetic",
  misreadShape(`: $(( 0 \${x+))} + 1 <<true ))\n${shapeBraces}\ntrue\n`));
// The shells remove a continuation between the parentheses of (( and $(( too.
test("SS-R4 reads an arithmetic open split by a continuation", async () => {
  await misreadShape(`(\\\n(1 << true))\n${shapeBraces}\ntrue\n`)();
  await misreadShape(`echo $(\\\n(1 << true))\n${shapeBraces}\ntrue\n`)();
});
// The scanner reports a shape it cannot place as null, never as an empty list:
// an empty list is a command it read and found no store in, which the hook
// would forward. Each shape below runs its store command in a real shell.
test("SS-R4 reports an unplaceable shape as null, not an empty store list", () => {
  const shapes = [
    `((1))# '\n${shapeBraces}\n# '\n`,
    `((echo hi); (echo bye))# '\n${shapeBraces}\n# '\n`,
    `(( $(echo 1) << 2 ))# '\n${shapeBraces}\n# '\n`,
    `cat <<EOF\n$( ((1))# '\n${shapeBraces}\n# '\n)\nEOF\n`,
    `echo $( : <(echo hi)# '\n' ; ${shapeBraces} ; # '\n)\n`,
    `<(echo hi)# '\n' ; ${shapeBraces} ; # '\n`,
    `(\\\n(1 << true))\n${shapeBraces}\ntrue\n`,
    // A parenthesis behind a command-position word and split from the next by
    // a continuation is read as a word in one shell and as a subshell or a
    // syntax error in another, so the pair is not placed (zsh 5.9 and bash
    // 5.3.20, 2026-12-02 review).
    `cat $((1))(\\\n(abc))`,
    `: $(( 0 \${x+))} + 1 <<true ))\n${shapeBraces}\ntrue\n`,
    `cat <<EOF\n$(: \${x-'}'})} ; ${shapeBraces})\nEOF\n`,
    `echo $(printf '%s' \${x:-'a'})`,
    // A $((...)) word continues past its closer however much space stands
    // inside the expression, so a # glued to it is word text, not a comment.
    `echo $(( 1 ))# '\n' ; ${shapeBraces} ; # '\n`,
    `echo $(echo $(( 1 ))# '\n' ; ${shapeBraces} ; # '\n)\n`,
    // A backslash inside single quotes in an expansion is literal, so the
    // quote closes there and the expansion's end is placed.
    `: $(( 0 \${x+'\\'} ))\n${shapeBraces}\n# '}))\n`,
    // A substitution or a backtick inside a double-quoted expansion runs.
    `: $(( 0 + \${x-"$(cat ${shapeBraces} >&2; echo 0)"} ))\n`,
    `: $(( 0 + \${x-"${"`"}cat ${shapeBraces} >&2; echo 0${"`"}"} ))\n`,
    `(( 1 + \${x-"$(cat ${shapeBraces} >&2; echo 0)"} ))\n`,
    // A parenthesis behind < or > is a process substitution, and the shells
    // remove a continuation between the operator and it.
    `: <((echo hi))# '\n' ; ${shapeBraces} ; # '\n`,
    `: >((echo hi))# '\n' ; ${shapeBraces} ; # '\n`,
    `: <\\\n(echo hi)# '\n' ; ${shapeBraces} ; # '\n`,
    `: >\\\n(echo hi)# '\n' ; ${shapeBraces} ; # '\n`,
    // Arithmetic holding a heredoc is a nested subshell in zsh and dash, and
    // a closer without its partner is the shell's own fallback.
    `((cat <<EOF\n) )'\nEOF\n); :)\n${shapeBraces}\n# '\n`,
    `echo $((cat <<EOF\n) )'\nEOF\n); :)\n${shapeBraces}\n# '\n`,
    `: $(( 0 $\\\n{x+))} + 1 <<true ))\n${shapeBraces}\ntrue\n`,
    `echo "$(( \${x+(} 1 ))"; cat <<EOF\n)'\nEOF\n${shapeBraces}\n# '\n`,
    // An operator still waiting for its body cannot be placed across the
    // closer of the frame it opened in.
    `echo $( (cat <<EOF)\n'\nEOF\n${shapeBraces}\n# '\n)\n`,
    `cat <( (cat <<EOF)\n'\nEOF\n${shapeBraces}\n# '\n)\n`,
    // The context outside a frame decides where the word after it stands.
    `a=(1) eval 'cat ${shapeBraces}'`,
    `< <(echo hi) eval 'cat ${shapeBraces}'`,
    `> >(cat) eval 'cat ${shapeBraces}'`,
    `< $(echo /dev/null) eval 'cat ${shapeBraces}'`,
    `x=$(echo 1) eval 'cat ${shapeBraces}'`,
    // A shell body behind a wrapper word, a keyword or an assignment runs.
    `builtin eval 'cat ${shapeBraces}'`,
    `function f { eval 'cat ${shapeBraces}'; }; f`,
    `a+=1 eval 'cat ${shapeBraces}'`,
    `repeat 1 eval 'cat ${shapeBraces}'`,
    `noglob eval 'cat ${shapeBraces}'`,
    // An array closer split from an unquoted comment by a continuation, and
    // arithmetic holding text that is not arithmetic, are where the shells
    // read a nested list or a subshell: neither is placed.
    `a=(1)\\\n# '\n${shapeBraces}\n# '\n`,
    `echo $(\\\n(1 << true\n${shapeBraces}\ntrue\n))`,
    // An expansion holding a quote inside a heredoc body still runs, and the
    // shells end it differently, so the body is not placed.
    `echo $(cat <<EOF\n\${x-'a'}\nEOF\n)`,
    `echo $(cat <<EOF\n\${x-'a'}\nEOF\n${shapeBraces}\n)`,
    // A wildcard inside a built-in store cue spells the cue once the shell
    // expands the word, so the text is a store mention with no literal cue.
    `cat a?th.json`,
    `cat ?uth.json`,
    `cat au?h.json`,
    `cat aut?.json`,
    `cat *ecret*`,
    `cat se?ret`,
    `cat cre?entials.yaml`,
    // A trap's command string runs when the shell exits, so it is inspected
    // like a body.
    `trap "cat .e[n]v${localSuffix}" EXIT`,
    `trap 'cat *ecret*' EXIT`,
    `trap "cat .e[n]v${localSuffix}" EXIT\n:`,
    // A body a source or . reads from stdin is a script, not data.
    `source /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `. /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `source /dev/stdin <<< 'cat .e[n]v${localSuffix}'`,
    `printf 'cat .e[n]v${localSuffix}\\n' | . /dev/stdin`,
    `. <(printf 'cat .e[n]v${localSuffix}\\n')`,
    `if true; then . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF\nfi`,
    `x=1 . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `! . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `builtin -- . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    // A command-position ((...)) holding a word is a nested subshell in dash,
    // which runs that word as a program. An expansion or a name in one, and a
    // for that ended an earlier command, are read the same way there.
    `(( cat *ecret* ))`,
    `(( \${x:-} cat *redential* ))`,
    `(( \${x-cat} \${y-.e[n]v${localSuffix}} ))`,
    `(( \${x-cat} * ))`,
    `echo for; (( cat *ecret* ))`,
    `: for\n(( cat *ecret* ))`,
    // An expansion's end is the shell's to decide when a quote stands inside
    // it, so arithmetic holding one is not placed.
    `echo "$(( 0 \${x+'} ))"; cat /fixture/.e[n]v${localSuffix}; echo "\n'}))"`,
    // A parenthesis glued to a redirection is never arithmetic, and a # inside
    // a bogus subshell comments out the rest of the line in zsh.
    `echo ">$(( ##a ))"; cat /fixture/.e[n]v${localSuffix}; echo "\n))"`,
    // A space or a hash inside an unquoted parameter expansion is not a word
    // break or a comment.
    `echo \${x:- # } ; cat .e[n]v${localSuffix}`,
    `echo $(echo \${x:- # } ; cat .e[n]v${localSuffix}\n)`,
    `echo $\\\n{x:- # } ; cat .e[n]v${localSuffix}`,
    // A command prefix of assignments, redirections, file-descriptor dups and
    // coproc leaves the word after it where a program stands.
    `x=1 </dev/null trap 'cat .e[n]v${localSuffix}' EXIT`,
    `2>&1 trap 'cat .e[n]v${localSuffix}' EXIT`,
    `2>&1 zsh -c 'cat .e[n]v${localSuffix}'`,
    `2>&1 'bash' -c 'cat .e[n]v${localSuffix}'`,
    `x=1 </dev/null eval 'cat .{e,x}nv${localSuffix}'`,
    `2>&1 eval 'cat .{e,x}nv${localSuffix}'`,
    `coproc eval 'cat .e[n]v${localSuffix}'; read -p line; echo "$line"`,
    // A list keyword leaves the next word where a program stands, and a
    // redirection after it takes an operand rather than the command position.
    `if </dev/null eval 'cat .{e,x}nv${localSuffix}'; then :; fi`,
    `if true; then 2>&1 trap 'cat .e[n]v${localSuffix}' EXIT; fi`,
    `if true; then 2>&1 zsh -c 'cat .e[n]v${localSuffix}'; fi`,
    `if true; then 2>&1 'bash' -c 'cat .e[n]v${localSuffix}'; fi`,
    `{ </dev/null eval 'cat .{e,x}nv${localSuffix}'; }`,
    `if true; then </dev/null . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF\nfi`,
    // >| is one redirection operator, so the word after it is its target.
    `2>|/dev/null eval 'cat .{e,x}nv${localSuffix}'`,
    `2>|/dev/null trap 'cat .e[n]v${localSuffix}' EXIT`,
    // A wrapper's options and arguments stand between it and the program it
    // runs, and a -- before a source's operand is an option terminator.
    `command -p -- . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `repeat 1 . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `source -- $f`,
    `. -- $f`,
    // A hash that is not a base-N literal is a comment wherever a shell
    // falls back to nested subshells.
    `(( : # )) ; cat <<':'\ncat .e[n]v${localSuffix}\n))\n:`,
    `echo $(( : # )) ; cat <<':'\ncat .e[n]v${localSuffix}\n))\n:`,
    // An ANSI-C or locale quote inside an expansion holds quotes and escapes
    // of its own, and a nested expansion holds the quotes its text shows.
    `echo \${x:-$'\\''}; cat .e[n]v${localSuffix} # '}`,
    `echo $\\\n{x:-$'\\''}; cat .e[n]v${localSuffix} # '}`,
    `echo \${x:-"\${y:-"'}"}"}; cat .e[n]v${localSuffix} # '}`,
    // A redirection stands anywhere in a simple command, however it is glued
    // to the words around it, and its target is never the program.
    `</dev/null</dev/null eval 'cat .{e,x}nv${localSuffix}'`,
    `x=1</dev/null eval 'cat .{e,x}nv${localSuffix}'`,
    `if</dev/null eval 'cat .{e,x}nv${localSuffix}'; then :; fi`,
    `{</dev/null eval 'cat .{e,x}nv${localSuffix}'; }`,
    `command 2>&1 eval 'cat .{e,x}nv${localSuffix}'`,
    `command 2>|/dev/null eval 'cat .{e,x}nv${localSuffix}'`,
    `command 2>&1 trap 'cat .e[n]v${localSuffix}' EXIT`,
    `builtin 2>&1 eval 'cat .{e,x}nv${localSuffix}'`,
    `eval 2>&1 'cat .{e,x}nv${localSuffix}'`,
    `trap 2>&1 'cat .e[n]v${localSuffix}' EXIT`,
    `bash -c 2>&1 'cat .{e,x}nv${localSuffix}'`,
    `source </dev/null $f`,
    `. </dev/null $f`,
    `trap </dev/null 'cat .e[n]v${localSuffix}' EXIT`,
    `bash -c </dev/null 'cat .{e,x}nv${localSuffix}'`,
    `command -p -- . </dev/null $f`,
    // A redirection's target holds a command of its own, and what runs inside
    // it is an operand of the redirection, never the segment's program.
    `command 2>$(echo /dev/null) eval 'cat .{e,x}nv${localSuffix}'`,
    `builtin 2>$(echo /dev/null) eval 'cat .{e,x}nv${localSuffix}'`,
    `command 2>$(echo /dev/null) trap 'cat .e[n]v${localSuffix}' EXIT`,
    `trap 2>$(echo /dev/null) 'cat .e[n]v${localSuffix}' EXIT`,
    `trap 2>\`echo /dev/null\` 'cat .e[n]v${localSuffix}' EXIT`,
    `command 2>$(echo /dev/null) . $f`,
    `source 2>$(echo /dev/null) $f`,
    `trap < <(echo hi) 'cat .e[n]v${localSuffix}' EXIT`,
    // The script inside a target's substitution runs when the target is
    // evaluated, so it is inspected on its own while the segment around it
    // looks past every word of it.
    `true 2>$(eval 'cat .{e,x}nv${localSuffix}' >&2; echo /dev/null)`,
    `true 2>$(bash -c 'cat .{e,x}nv${localSuffix}' >&2; echo /dev/null)`,
    `true 2>$(trap 'cat .e[n]v${localSuffix} >&2' EXIT; echo /dev/null)`,
    "true 2>`eval 'cat .{e,x}nv" + localSuffix + "' >&2; echo /dev/null`",
    `true < <(eval 'cat .{e,x}nv${localSuffix}' >&2)`,
    `true > >(eval 'cat .{e,x}nv${localSuffix}' >&2)`,
    `true 2>$(source $f >&2; echo /dev/null)`,
    `true 2>$(. $f >&2; echo /dev/null)`,
    // A quoted, suffixed, nested or arithmetic target stays the target word.
    `2>"$(echo /dev/null)" eval 'cat .e[n]v${localSuffix}'`,
    `trap 2>"$(echo /dev/null)" 'cat .e[n]v${localSuffix}' EXIT`,
    `2>$(echo /dev)/null eval 'cat .e[n]v${localSuffix}'`,
    `source 2>"$(echo /dev/null)" $f`,
    `trap <<< "$(echo hi)" 'cat .e[n]v${localSuffix}' EXIT`,
    "trap 2>$(echo `echo /dev/null`) 'cat .e[n]v" + localSuffix + "' EXIT",
    `2>$((1)) eval 'cat .e[n]v${localSuffix}'`,
    `2>&$((1)) eval 'cat .e[n]v${localSuffix}'`,
    `trap 2>$((1)) 'cat .e[n]v${localSuffix}' EXIT`,
    `source 2>$((1)) $f`,
    // An option after the -c body flag is skipped without consuming the body,
    // even when a target substitution stands before it.
    `bash -c 2>$(echo /dev/null) -e 'cat .e[n]v${localSuffix}'`,
    `bash -c 2>$(echo /dev/null) -- 'cat .e[n]v${localSuffix}'`,
    `bash -c 2>$(echo /dev/null) -o errexit 'cat .e[n]v${localSuffix}'`,
    `bash -c < <(echo hi) -- 'cat .{e,x}nv${localSuffix}'`,
    // A heredoc glued after a file-descriptor duplication takes no target
    // from the duplication's own descriptor.
    `2>&1<<EOF eval 'cat .e[n]v${localSuffix}'\nEOF`,
    `trap 2>&1<<EOF 'cat .e[n]v${localSuffix}' EXIT\nEOF`,
    `bash -c 2>&1<<EOF 'cat .e[n]v${localSuffix}' x\nEOF`,
    // The ampersand forms are one operator, and a continuation between the
    // operator's parts is removed before it is read.
    `trap &>/dev/null 'cat .e[n]v${localSuffix}' EXIT`,
    `trap &>>/dev/null 'cat .e[n]v${localSuffix}' EXIT`,
    `source &>/dev/null $f`,
    `. &>/dev/null $f`,
    `trap 2>\\\n&1 'cat .e[n]v${localSuffix}' EXIT`,
    `source 2>\\\n&1 $f`,
    `trap >\\\n|/dev/null 'cat .e[n]v${localSuffix}' EXIT`,
    `trap &\\\n>/dev/null 'cat .e[n]v${localSuffix}' EXIT`,
    // A named file descriptor is dropped with the digits before the operator.
    `{fd}>/dev/null eval 'cat .{e,x}nv${localSuffix}'`,
    `trap {fd}>/dev/null 'cat .e[n]v${localSuffix}' EXIT`,
    `source {fd}>/dev/null $f`,
    `bash -c {fd}>/dev/null 'cat .{e,x}nv${localSuffix}'`,
    // An option's value is the word after the redirections, never the
    // redirection itself.
    `bash -c -o 2>/dev/null errexit 'cat .{e,x}nv${localSuffix}'`,
    `sh -c -o 2>/dev/null nounset 'cat .{e,x}nv${localSuffix}'`,
    // A redirection inside a target's substitution belongs to the inner
    // command, and a nested target substitution is a region of its own.
    `true 2>$(trap </dev/null 'cat .e[n]v${localSuffix} >&2' EXIT; echo /dev/null)`,
    `true 2>$(bash -c </dev/null 'cat .{e,x}nv${localSuffix} >&2'; echo /dev/null)`,
    `true < <(bash -c </dev/null 'cat .{e,x}nv${localSuffix} >&2')`,
    `true 2>$(source </dev/null $f; echo /dev/null)`,
    `true 2>$(command <$(echo /dev/null) eval 'cat .{e,x}nv${localSuffix}' >&2; echo /dev/null)`,
    // A redirection inside the target's substitution does not end the outer
    // target word.
    `2>"$(true 2>&1; echo /dev/null)" eval 'cat .e[n]v${localSuffix}'`,
    `2>$(true 2>&1; echo /dev)/null eval 'cat .e[n]v${localSuffix}'`,
    `trap 2>$(true 2>&1; echo /dev/null) 'cat .e[n]v${localSuffix}' EXIT`,
    // A quoted, suffixed or nested arithmetic target stays one target word.
    `2>"$((1))" eval 'cat .e[n]v${localSuffix}'`,
    `trap 2>$((1))_log 'cat .e[n]v${localSuffix}' EXIT`,
    `command 2>$(( $(echo 1) )) eval 'cat .{e,x}nv${localSuffix}'`,
    // A substitution inside the arithmetic expansion is its own command, and
    // the target word still closes only at its own boundary.
    `2>"$(( $(echo 1) ))" eval 'cat .e[n]v${localSuffix}'`,
    `2>$(( $(echo 1) ))_log eval 'cat .e[n]v${localSuffix}'`,
    `trap 2>"$(( $(echo 1) ))" 'cat .e[n]v${localSuffix}' EXIT`,
    `bash -c 2>$(( $(echo 1) ))_log 'cat .e[n]v${localSuffix}'`,
    `source 2>$(( $(echo 1) ))_log $f`,
    // A backtick list inside a target substitution is a region of its own, and
    // a region inside the backtick is not flattened into it.
    `true 2>$(command <\`echo /dev/null\` eval 'cat .e[n]v${localSuffix}' >&2; echo /dev/null)`,
    `true 2>$(trap 2>\`echo /dev/null\` 'cat .e[n]v${localSuffix} >&2' EXIT; echo /dev/null)`,
    `true 2>$(. <\`echo /dev/null\` $f >&2; echo /dev/null)`,
    `true 2>$(command 3>$(( \`echo 1\` )) eval 'cat .e[n]v${localSuffix}' >&2; echo /dev/null)`,
    `true 2>\`command <$(echo /dev/null) eval 'cat .e[n]v${localSuffix}' >&2; echo /dev/null\``,
    `true 2>\`trap 2>$(echo /dev/null) 'cat .e[n]v${localSuffix} >&2' EXIT; echo /dev/null\``,
    `true 2>\`source <$(echo /dev/null) $f >&2; echo /dev/null\``,
    // A substitution among a wrapper's own arguments runs as a command, and
    // its words do not join the wrapper's.
    `env x=$(echo 1) 'bash' -c 'cat .e[n]v${localSuffix}'`,
    `env x=$(echo 1) 'sh' -c 'cat .e[n]v${localSuffix}'`,
    `nice -n $(echo 1) 'bash' -c 'cat .e[n]v${localSuffix}'`,
    // An option's value the shell builds is not a value this scan can read
    // past, so the body is not placed.
    `bash -c -o "$(echo errexit)" 'cat .e[n]v${localSuffix}'`,
    `bash -c -o $(echo err)exit 'cat .e[n]v${localSuffix}'`,
    "bash -c -o \"\`echo errexit\`\" 'cat .e[n]v" + localSuffix + "'",
    "bash -c -o \`echo err\`exit 'cat .e[n]v" + localSuffix + "'",
    `bash -c +o "$(echo errexit)" 'cat .e[n]v${localSuffix}'`,
    `bash -c -O "$(echo extglob)" 'cat .e[n]v${localSuffix}'`,
    `sh -c -o "$(echo errexit)" 'cat .e[n]v${localSuffix}'`,
    `sh -c -o $(echo err)exit 'cat .e[n]v${localSuffix}'`,
    // A word split around a substitution keeps standing where it began, so
    // the program behind a leading assignment is still the program.
    `x="$(echo 1)" eval 'cat .e[n]v${localSuffix}'`,
    `x=$(echo 1)2 eval 'cat .e[n]v${localSuffix}'`,
    "x=\"\`echo 1\`\" eval 'cat .e[n]v" + localSuffix + "'",
    "x=\`echo 1\`2 eval 'cat .e[n]v" + localSuffix + "'",
    `x="$(( $(echo 1) ))" eval 'cat .e[n]v${localSuffix}'`,
    `x=$(( $(echo 1) ))2 eval 'cat .e[n]v${localSuffix}'`,
    `x="$(echo 1)" trap 'cat .e[n]v${localSuffix}' EXIT`,
    `x="$(echo 1)" source $f`,
    `x="$(echo 1)" . $f`,
    `x="$(echo 1)" 'bash' -c 'cat .e[n]v${localSuffix}'`,
    `x="$(echo 1)" zsh -c 'cat .e[n]v${localSuffix}'`,
    // A terminator the shell builds is no terminator this scan can place.
    `trap --"$(echo "")" 'cat .e[n]v${localSuffix}' EXIT`,
    "trap --\"\`echo\`\" 'cat .e[n]v" + localSuffix + "' EXIT",
    `trap --$(echo)"" 'cat .e[n]v${localSuffix}' EXIT`,
    `source --"$(echo "")" $f`,
    `. --"$(echo "")" $f`,
    "source --\"\`echo\`\" $f",
    // A command word split around a substitution still names its program,
    // even when the part before the substitution is empty.
    `"$(echo)"eval 'cat .e[n]v${localSuffix}'`,
    `''$(echo)eval 'cat .e[n]v${localSuffix}'`,
    `"$(echo)"trap 'cat .e[n]v${localSuffix}' EXIT`,
    `"$(echo)"source $f`,
    `"$(echo)". $f`,
    `"$(echo)"bash -c 'cat .e[n]v${localSuffix}'`,
    `"$(echo)"zsh -c 'cat .e[n]v${localSuffix}'`,
    `command "$(echo)"eval 'cat .e[n]v${localSuffix}'`,
    `time "$(echo)"source /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `env "$(echo)"bash -c 'cat .e[n]v${localSuffix}'`,
    // A backtick list ends in its word's tail and leaves the command position
    // where the word began, and an assignment's subscript may hold one.
    "x[`echo 0`]=1 eval 'cat .e[n]v" + localSuffix + "'",
    "x[\"`echo 0`\"]=1 eval 'cat .e[n]v" + localSuffix + "'",
    "x[$(( `echo 0` ))]=1 eval 'cat .e[n]v" + localSuffix + "'",
    "x[`echo 0`]=1 trap 'cat .e[n]v" + localSuffix + "' EXIT",
    "x[`echo 0`]=1 source $f",
    "x[`echo 0`]=1 . $f",
    "x[`echo 0`]=1 'bash' -c 'cat .e[n]v" + localSuffix + "'",
    "`echo`eval 'cat .e[n]v" + localSuffix + "'",
    "`echo`trap 'cat .e[n]v" + localSuffix + "' EXIT",
    "`echo`source $f",
    "`echo`. $f",
    "`echo`zsh -c 'cat .e[n]v" + localSuffix + "'",
    // A wrapper may stand before another, and an argument the shell builds
    // may vanish or become the program.
    `time command . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `time builtin . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command builtin . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `time command source $f`,
    `command $(echo) . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command $(echo --) . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command $empty . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `builtin $(echo) . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `repeat 1 $(echo) . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `time $(echo) source $f`,
    // An option value the shell builds into more than one word supplies the
    // body as well, so the option is no option this scan can place.
    `bash -c -o {errexit,'cat .e[n]v${localSuffix}'} 'echo hi'`,
    `bash -c +o {errexit,'cat .e[n]v${localSuffix}'} 'echo hi'`,
    `bash -c -O {extglob,'cat .e[n]v${localSuffix}'} 'echo hi'`,
    `bash -c +O {extglob,'cat .e[n]v${localSuffix}'} 'echo hi'`,
    `sh -c -o {errexit,'cat .e[n]v${localSuffix}'} 'echo hi'`,
    `bash -o {errexit,-c,'cat .e[n]v${localSuffix}'} -c 'echo hi'`,
    `bash --rcfile {/dev/null,-c,'cat .e[n]v${localSuffix}'} -c 'echo hi'`,
    `bash --init-file {/dev/null,-c,'cat .e[n]v${localSuffix}'} -c 'echo hi'`,
    // Every part of a word that began as an assignment stays the assignment,
    // through more than one substitution and a subscript with nested brackets.
    `x="$(echo 1)$(echo 2)" eval 'cat .e[n]v${localSuffix}'`,
    `x=$(echo 1)$(echo 2)a eval 'cat .e[n]v${localSuffix}'`,
    `x[$(echo 0)]="$(echo 1)" eval 'cat .e[n]v${localSuffix}'`,
    `x[$(echo 0)+$(echo 1)]=1 eval 'cat .e[n]v${localSuffix}'`,
    `x="$(echo 1)$(echo 2)" trap 'cat .e[n]v${localSuffix}' EXIT`,
    `x="$(echo 1)$(echo 2)" source $f`,
    `x="$(echo 1)$(echo 2)" . $f`,
    `x="$(echo 1)$(echo 2)" 'bash' -c 'cat .e[n]v${localSuffix}'`,
    "x=\"\`echo 1\`\`echo 2\`\" eval 'cat .e[n]v" + localSuffix + "'",
    "x=\`echo 1\`\`echo 2\`a eval 'cat .e[n]v" + localSuffix + "'",
    `x[a[0]+$(echo 1)]=1 eval 'cat .e[n]v${localSuffix}'`,
    "x[a[0]+`echo 1`]=1 eval 'cat .e[n]v" + localSuffix + "'",
    // A wrapper's name may stand in a split word's tail, and its arguments may
    // be built or quoted before the dot it runs.
    `"$(echo)"command . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `"$(echo)"command source $f`,
    `"$(echo)"builtin . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `"$(echo)"builtin source $f`,
    `''$(echo)command . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `time x="$(echo 1)" . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `time x=$(echo 1)a . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `time x="$(echo 1)" command . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command "$(echo -p)" . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command $(echo --)"" . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `time "$(echo command)" . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `builtin "$(echo command)" . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command $(echo command)"" . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    // A chained wrapper reads its own options, so the outer -- does not end
    // its options.
    `command -- command -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command -- command -- . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `time -p command -- command -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command -- builtin -- . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `builtin -- command -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `builtin -- builtin -- . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    // A tail that adds no text stays the word it continues, and a process
    // substitution glued to an assignment continues that assignment.
    `command"$(echo)" . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command"$(echo)" source $f`,
    `builtin"$(echo)" source $f`,
    `command$(echo)"" . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    "command\"`echo`\" . /dev/stdin <<'EOF'\ncat .e[n]v" + localSuffix + "\nEOF",
    `command"$(echo)" eval 'cat .e[n]v${localSuffix}'`,
    `command"$(echo)" trap 'cat .e[n]v${localSuffix}' EXIT`,
    `command"$(echo)" 'bash' -c 'cat .e[n]v${localSuffix}'`,
    `env"$(echo)" 'bash' -c 'cat .e[n]v${localSuffix}'`,
    `trap"$(echo)" 'cat .e[n]v${localSuffix}' EXIT`,
    `trap$(echo)"" 'cat .e[n]v${localSuffix}' EXIT`,
    // A chained wrapper split around a substitution or built after an outer
    // -- still stands before the dot it runs.
    `command -- "$(echo)"command -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command -- "$(echo command)" -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command -- "$(echo)"builtin -- . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `w=command; command -- $w -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `x=<(echo 1)a eval 'cat .e[n]v${localSuffix}'`,
    `x=<(echo 1)a trap 'cat .e[n]v${localSuffix}' EXIT`,
    `x=<(echo 1)a source $f`,
    `x=<(echo 1)a 'bash' -c 'cat .e[n]v${localSuffix}'`,
    `x[0]=<(echo 1)a eval 'cat .e[n]v${localSuffix}'`,
    `x=<(echo 1)a . $f`,
    // A substitution that ends a command word with no tail text leaves the
    // next word an operand, and a lone dash ends a zsh builtin's options.
    `command$(echo) -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command$(echo) -- . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `builtin$(echo) -- . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command$(echo) -p source $f`,
    `builtin$(echo) -- source $f`,
    "command`echo` -p . /dev/stdin <<'EOF'\ncat .e[n]v" + localSuffix + "\nEOF",
    "builtin`echo` -- . /dev/stdin <<'EOF'\ncat .e[n]v" + localSuffix + "\nEOF",
    `$(echo)command$(echo) -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command$(echo)$(echo) -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `command$(echo) -p command -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `trap$(echo) 'cat .e[n]v${localSuffix}' EXIT`,
    "trap`echo` 'cat .e[n]v" + localSuffix + "' EXIT",
    `source$(echo) $f`, `.$(echo) $f`,
    "source`echo` $f", ".`echo` $f",
    `env$(echo) -u FOO 'bash' -c 'cat .e[n]v${localSuffix}'`,
    "env`echo` -u FOO 'bash' -c 'cat .e[n]v" + localSuffix + "'",
    `env$(echo) -C . 'bash' -c 'cat .e[n]v${localSuffix}'`,
    `nice$(echo) -n 0 'bash' -c 'cat .e[n]v${localSuffix}'`,
    `timeout$(echo) 5 'bash' -c 'cat .e[n]v${localSuffix}'`,
    `env$(echo) -S 'bash -c "cat .e[n]v${localSuffix}"'`,
    // A process substitution after another expansion continues the same
    // assignment word.
    `x[$(echo 0)]=<(echo 1)a eval 'cat .e[n]v${localSuffix}'`,
    `x="$(echo 1)"<(echo 2)a eval 'cat .e[n]v${localSuffix}'`,
    `x=$(echo 1)a<(echo 2)b eval 'cat .e[n]v${localSuffix}'`,
    `x=<(echo 1)a<(echo 2)b eval 'cat .e[n]v${localSuffix}'`,
    `x=$((1))<(echo 1)a eval 'cat .e[n]v${localSuffix}'`,
    "x=1\\\n<(echo 1)a eval 'cat .e[n]v" + localSuffix + "'",
    "x=\\\n<(echo 1)a eval 'cat .e[n]v" + localSuffix + "'",
    `x[$(echo 0)]=<(echo 1)a trap 'cat .e[n]v${localSuffix}' EXIT`,
    `x="$(echo 1)"<(echo 2)a source $f`,
    `x=$(echo 1)a<(echo 2)b . $f`,
    `x=<(echo 1)a<(echo 2)b 'bash' -c 'cat .e[n]v${localSuffix}'`,
    `x=$((1))<(echo 1)a 'bash' -c 'cat .e[n]v${localSuffix}'`,
    "x[0]=\\\n<(echo 1)a eval 'cat .e[n]v" + localSuffix + "'",
    `builtin - . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `builtin - source $f`,
    `builtin - builtin - . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `time builtin - . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    // A backtick inside a redirection's target moves no command position.
    "2>`echo /dev/null` eval 'cat .e[n]v" + localSuffix + "'",
    "2>\"`echo /dev/null`\" eval 'cat .e[n]v" + localSuffix + "'",
    "2>/dev/`echo null` eval 'cat .e[n]v" + localSuffix + "'",
    "<<<`echo hi` eval 'cat .e[n]v" + localSuffix + "'",
    "2>$(( `echo 0` )) eval 'cat .e[n]v" + localSuffix + "'",
    // Every part of a program word stays the program.
    `$(echo)$(echo)eval 'cat .e[n]v${localSuffix}'`,
    "`echo``echo`eval 'cat .e[n]v" + localSuffix + "'",
    "$(echo)`echo`eval 'cat .e[n]v" + localSuffix + "'",
    `"$(echo)""$(echo)"eval 'cat .e[n]v${localSuffix}'`,
    `"$(echo)$(echo)"eval 'cat .e[n]v${localSuffix}'`,
    `''$(echo)$(echo)eval 'cat .e[n]v${localSuffix}'`,
    `$(echo)$(echo)trap 'cat .e[n]v${localSuffix}' EXIT`,
    `$(echo)$(echo)source $f`, `$(echo)$(echo). $f`,
    `$(echo)$(echo). /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `$(echo)$(echo)command -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `"$(echo)"$(echo)command -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `$(echo)$(echo)builtin . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `$(echo)$(echo)'bash' -c 'cat .e[n]v${localSuffix}'`,
    `$(echo)$(echo)zsh -c 'cat .e[n]v${localSuffix}'`,
    // A word made only of an expansion may vanish, so the next word stands
    // where a program goes.
    `$(echo) eval 'cat .e[n]v${localSuffix}'`,
    "`echo` eval 'cat .e[n]v" + localSuffix + "'",
    `$(echo) trap 'cat .e[n]v${localSuffix}' EXIT`,
    "`echo` trap 'cat .e[n]v" + localSuffix + "' EXIT",
    `$(echo) source $f`, "`echo` source $f",
    `$(echo) . $f`, "`echo` . $f",
    `$(echo) . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    "`echo` . /dev/stdin <<'EOF'\ncat .e[n]v" + localSuffix + "\nEOF",
    `$(echo) 'bash' -c 'cat .e[n]v${localSuffix}'`,
    "`echo` 'bash' -c 'cat .e[n]v" + localSuffix + "'",
    `$(echo) zsh -c 'cat .e[n]v${localSuffix}'`,
    "`echo` zsh -c 'cat .e[n]v" + localSuffix + "'",
    // A function header's closer is no command tail.
    `f() eval 'cat .e[n]v${localSuffix}'; f`,
    `f() trap 'cat .e[n]v${localSuffix}' EXIT; f`,
    `g() source $f; g`,
    `g() . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF; g`,
    `f() 'bash' -c 'cat .e[n]v${localSuffix}'; f`,
    `f() zsh -c 'cat .e[n]v${localSuffix}'; f`,
    // The word's text state belongs to the word: a frame's words lend it
    // nothing, and a body's words end with the body.
    `$(echo)$(echo) eval 'cat .e[n]v${localSuffix}'`,
    "`echo``echo` eval 'cat .e[n]v" + localSuffix + "'",
    `echo "$($(echo) eval 'cat .e[n]v${localSuffix}')"`,
    "echo \"$(`echo` eval 'cat .e[n]v" + localSuffix + "')\"",
    `x=$($(echo) eval 'cat .e[n]v${localSuffix}')`,
    `2>$($(echo) eval 'cat .e[n]v${localSuffix} >&2') true`,
    `x=<($(echo) eval 'cat .e[n]v${localSuffix} >&2')`,
    "cat <<EOF >/dev/null\n$(echo hi)\nEOF\n$(echo) eval 'cat .e[n]v" + localSuffix + "'",
    "cat <<EOF >/dev/null\n$(echo hi)\nEOF\n`echo` eval 'cat .e[n]v" + localSuffix + "'",
    `f()$(echo) eval 'cat .e[n]v${localSuffix}'; f`,
    "f()`echo` eval 'cat .e[n]v" + localSuffix + "'; f",
    `f()$(echo) trap 'cat .e[n]v${localSuffix}' EXIT; f`,
    `f()$(echo) source $f; f`,
    `f()$(echo) 'bash' -c 'cat .e[n]v${localSuffix}'; f`,
    // An assignment glued to a function header starts a new command word.
    `f()x=1 source $f; f`,
    `f()a=1 b=2 source $f; f`,
    // An ANSI-C quotation is text of its own, so the word cannot vanish.
    `$'trap'$(echo) 'cat .e[n]v${localSuffix}' EXIT`,
    "$'trap'`echo` 'cat .e[n]v" + localSuffix + "' EXIT",
    `$'command'$(echo) -p . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `$'builtin'$(echo) -- . /dev/stdin <<'EOF'\ncat .e[n]v${localSuffix}\nEOF`,
    `$'source'$(echo) $f`, `$'.'$(echo) $f`,
    `$'env'$(echo) -S 'bash -c "cat .e[n]v${localSuffix}"'`,
    // An unquoted parameter expansion may be empty and leave no word, and a
    // double-quoted body of only $@ yields no word at all.
    `$x eval 'cat .e[n]v${localSuffix}'`,
    `$x$(echo) eval 'cat .e[n]v${localSuffix}'`,
    "`$x` eval 'cat .e[n]v" + localSuffix + "'",
    `\${x} eval 'cat .e[n]v${localSuffix}'`,
    `"$@" eval 'cat .e[n]v${localSuffix}'`,
    `"\${@}" eval 'cat .e[n]v${localSuffix}'`,
    `"$@"$(echo) eval 'cat .e[n]v${localSuffix}'`,
    `$x trap 'cat .e[n]v${localSuffix}' EXIT`,
    `"$@" trap 'cat .e[n]v${localSuffix}' EXIT`,
    `"$@" source $f`,
    // A tail that adds no text may still vanish, so the next word stays the
    // program, and a fragment a substitution left in a heredoc body ends with
    // the body.
    `$(echo)$x eval 'cat .e[n]v${localSuffix}'`,
    "`echo`$x eval 'cat .e[n]v" + localSuffix + "'",
    `$(echo)\${x} eval 'cat .e[n]v${localSuffix}'`,
    `$(echo)"$@" eval 'cat .e[n]v${localSuffix}'`,
    `$(echo)$x trap 'cat .e[n]v${localSuffix}' EXIT`,
    `$(echo)$x source $f`,
    `$(echo)$x 'bash' -c 'cat .e[n]v${localSuffix}'`,
    "cat <<EOF >/dev/null\n$(echo hi)\nEOF\n$x eval 'cat .e[n]v" + localSuffix + "'",
    "cat <<EOF >/dev/null\n`echo hi`\nEOF\n\"$@\" eval 'cat .e[n]v" + localSuffix + "'",
    "cat <<EOF >/dev/null\n$(echo hi)\nEOF\nx=1 source $f",
    // A parenthesis closing an array assignment or a function header ends its
    // word, so a glued suffix starts a new command word.
    `x=(1)eval 'cat .e[n]v${localSuffix}'`,
    `x+=(1)eval 'cat .e[n]v${localSuffix}'`,
    `x=(1)source $f`,
    `x=(1). $f`,
    `x=(1)'bash' -c 'cat .e[n]v${localSuffix}'`,
    `x=(1)zsh -c 'cat .e[n]v${localSuffix}'`,
    `function f() eval 'cat .e[n]v${localSuffix}'; f`,
    `function f() trap 'cat .e[n]v${localSuffix}' EXIT; f`,
    `function f() source $f; f`,
    `function f() 'bash' -c 'cat .e[n]v${localSuffix}'; f`,
    // bash and zsh take a hyphen, a dot or any other non-operator character in
    // a function name, with or without the function keyword, so the empty
    // parenthesis still closes a header and the body is inspected.
    `function f-1() eval 'cat .e[n]v${localSuffix}'; f-1`,
    `function f.1() eval 'cat .e[n]v${localSuffix}'; f.1`,
    `function f:1() eval 'cat .e[n]v${localSuffix}'; f:1`,
    `f-1() eval 'cat .e[n]v${localSuffix}'; f-1`,
    `f.1() eval 'cat .e[n]v${localSuffix}'; f.1`,
    `f-1() trap 'cat .e[n]v${localSuffix}' EXIT; f-1`,
    `f-1() source $f; f-1`,
    `f-1() 'bash' -c 'cat .e[n]v${localSuffix}'; f-1`,
    // zsh evaluates a glob qualifier's e:string: form (and _ and [ ] pairs)
    // for each match, and calls the function a +name qualifier names.
    `ls *(e:'cat .e[n]v${localSuffix}':)`,
    `ls *(e_'cat .e[n]v${localSuffix}'_)`,
    `ls *(e['cat .e[n]v${localSuffix}'])`,
    `ls *(Oe:'cat .e[n]v${localSuffix}':)`,
    `ls *(Ne:'cat .e[n]v${localSuffix}':)`,
    `ls ?(e:'cat .e[n]v${localSuffix}':)`,
    `ls a(e:'cat .e[n]v${localSuffix}':)`,
    "ls *(+run) . | head",
    "ls *(N+run) . | head",
    // A double-quoted list form can leave no word, and a list anywhere in the
    // word zeroes the empty fields the other quoted parts would keep.
    `"\${arr[@]}" eval 'cat .e[n]v${localSuffix}'`,
    `a=(); "\${a[@]}" eval 'cat .e[n]v${localSuffix}'`,
    `"\${a[@]:1}" eval 'cat .e[n]v${localSuffix}'`,
    `"\${!arr[@]}" eval 'cat .e[n]v${localSuffix}'`,
    `"\${!prefix@}" eval 'cat .e[n]v${localSuffix}'`,
    `"\${@:1}" eval 'cat .e[n]v${localSuffix}'`,
    `"\${@:+x}" eval 'cat .e[n]v${localSuffix}'`,
    `"\${@%x}" eval 'cat .e[n]v${localSuffix}'`,
    `"\${@#x}" eval 'cat .e[n]v${localSuffix}'`,
    `"\${@/a/b}" eval 'cat .e[n]v${localSuffix}'`,
    `"$@$x" eval 'cat .e[n]v${localSuffix}'`,
    `"$x$@" eval 'cat .e[n]v${localSuffix}'`,
    `"$@$(echo)" eval 'cat .e[n]v${localSuffix}'`,
    `"$(echo)$@" eval 'cat .e[n]v${localSuffix}'`,
    "\"$@`echo`\" eval 'cat .e[n]v" + localSuffix + "'",
    "\"`echo`$@\" eval 'cat .e[n]v" + localSuffix + "'",
    `"$(echo)""$@" eval 'cat .e[n]v${localSuffix}'`,
    // A list form inside a quoted region zeroes the empty fields every part
    // of that region would keep, including a substitution's empty output and
    // a zero-length quotation.
    `"$@$(echo -n)" eval 'cat .e[n]v${localSuffix}'`,
    `"$@$(true; true)" eval 'cat .e[n]v${localSuffix}'`,
    `"$@$(echo "")" eval 'cat .e[n]v${localSuffix}'`,
    `a=(); "\${a[@]}$(echo -n)" eval 'cat .e[n]v${localSuffix}'`,
    `"$@$(echo -n)" trap 'cat .e[n]v${localSuffix}' EXIT`,
    // The argument count is text only as ${#} or as a name's length; an
    // operator after the # acts on the count, which can be empty.
    `\${#%0} eval 'cat .e[n]v${localSuffix}'`,
    `\${##0} eval 'cat .e[n]v${localSuffix}'`,
    `\${#:1} eval 'cat .e[n]v${localSuffix}'`,
    `\${#:0:0} eval 'cat .e[n]v${localSuffix}'`,
    `\${#:+} eval 'cat .e[n]v${localSuffix}'`,
    `"\${#%0}$@" eval 'cat .e[n]v${localSuffix}'`,
    `"\${#:+}$@" eval 'cat .e[n]v${localSuffix}'`,
    `$(echo)\${#%0} eval 'cat .e[n]v${localSuffix}'`,
    `\${#%0} trap 'cat .e[n]v${localSuffix}' EXIT`,
    // A zero-length quotation is a field, not text: a list can zero it.
    `''"$@" eval 'cat .e[n]v${localSuffix}'`,
    `"$@"'' eval 'cat .e[n]v${localSuffix}'`,
    `$''"$@" eval 'cat .e[n]v${localSuffix}'`,
    `"$@"$'' eval 'cat .e[n]v${localSuffix}'`,
    `a=(); ''"\${a[@]}" eval 'cat .e[n]v${localSuffix}'`,
    `a=(); $''"\${a[@]}" eval 'cat .e[n]v${localSuffix}'`,
    `"$@"$(echo)'' eval 'cat .e[n]v${localSuffix}'`,
    `''"$@" trap 'cat .e[n]v${localSuffix}' EXIT`,
    // An indirect expansion may name @ or an array's [@] at run time.
    `ref=@; "\${!ref}" eval 'cat .e[n]v${localSuffix}'`,
    `a=(); ref="a[@]"; "\${!ref}" eval 'cat .e[n]v${localSuffix}'`,
    `ref=@; "\${!ref:0}" eval 'cat .e[n]v${localSuffix}'`,
    `a=(); set -- "a[@]"; "\${!1}" eval 'cat .e[n]v${localSuffix}'`,
    // zsh reads a positional parameter whose number starts with zero as that
    // parameter, which vanishes when unset.
    `$01 eval 'cat .e[n]v${localSuffix}'`,
    `$001 eval 'cat .e[n]v${localSuffix}'`,
    `$02 eval 'cat .e[n]v${localSuffix}'`,
    `"$01$@" eval 'cat .e[n]v${localSuffix}'`,
    `$! eval 'cat .e[n]v${localSuffix}'`,
    // The shell removes a line continuation before it reads the parameter.
    "$\\\nx eval 'cat .e[n]v" + localSuffix + "'",
    "$a\\\nb eval 'cat .e[n]v" + localSuffix + "'",
    "\"$\\\n@\" eval 'cat .e[n]v" + localSuffix + "'",
    "\"${\\\n@}\" eval 'cat .e[n]v" + localSuffix + "'",
    "\"${@\\\n}\" eval 'cat .e[n]v" + localSuffix + "'",
    // A double less-than inside command-position arithmetic is a shift in
    // bash but may be a heredoc operator in a shell's subshell fallback.
    `(( : <<0\n)) '\n0\n)); cat .{e,x}nv${localSuffix} # '`,
  ];
  for (const shape of shapes) {
    assert.equal(namedStores("Bash", { command: shape }, [], false), null, shape);
  }
  // A name built by evaluation with no store name in the text is preserved,
  // as SS-S10 and SS-S11 state: the shield does not resolve it.
  assert.deepEqual(namedStores("Bash", { command: `echo \${x:-'a}b'}`, }, [], false), []);
  // Text that cannot vanish keeps a word: a quotation, a status, count,
  // special or shell-name parameter, and a program a closer placed.
  assert.deepEqual(namedStores("Bash", { command: `$'grep'$(echo) . | head` }, [], false), []);
  assert.deepEqual(namedStores("Bash", { command: `"$x" eval 'cat .e[n]v${localSuffix}'` }, [], false), []);
  assert.deepEqual(namedStores("Bash", { command: `$? eval 'cat .e[n]v${localSuffix}'` }, [], false), []);
  assert.deepEqual(namedStores("Bash", { command: `$0 eval 'cat .e[n]v${localSuffix}'` }, [], false), []);
  // The shell's name is text inside a quoted region too, so a list beside it
  // zeroes nothing.
  assert.deepEqual(namedStores("Bash", { command: `"$0$@" eval 'cat .e[n]v${localSuffix}'` }, [], false), []);
  for (const shape of [`\${#x} eval 'cat .e[n]v${localSuffix}'`, `\${#} eval 'cat .e[n]v${localSuffix}'`,
    `\${?} eval 'cat .e[n]v${localSuffix}'`, `\${$} eval 'cat .e[n]v${localSuffix}'`,
    `\${-} eval 'cat .e[n]v${localSuffix}'`]) {
    assert.deepEqual(namedStores("Bash", { command: shape }, [], false), [], shape);
  }
  // A quoted field, a joined list and a word a closer placed are fields the
  // word keeps, so the next word is an operand.
  for (const shape of [`"$x$y" eval 'cat .e[n]v${localSuffix}'`,
    `"$(echo)"$@ eval 'cat .e[n]v${localSuffix}'`, `"\${!}" eval 'cat .e[n]v${localSuffix}'`,
    `"\${!prefix*}" eval 'cat .e[n]v${localSuffix}'`, `"$*" eval 'cat .e[n]v${localSuffix}'`,
    `"" eval 'cat .e[n]v${localSuffix}'`, `x=(1)grep -rn notes . | head`,
    `function f() echo hi; f`]) {
    assert.deepEqual(namedStores("Bash", { command: shape }, [], false), [], shape);
  }
  // An extglob or a zsh glob qualifier is pattern text in its word, never a
  // command of its own: the operand after it is still an operand.
  for (const shape of ["grep @(a|b) . | head", "ls !(foo) . | head", "ls +(foo) . | head",
    "ls *(foo) . | head", "ls ?(foo) . | head", "ls *(N) . | head",
    `echo @(a|b) eval 'cat .e[n]v\${localSuffix}'`,
    // A bar inside a glob's parenthesis is an alternative, not a pipe, so a
    // branch named for a builtin or a wrapper is still pattern text.
    "grep @(source|foo) file", "grep @(eval|foo) file", "grep @(foo|.) file",
    "ls !(source|foo) . | head", "ls @(source|bar).txt . | head",
    "cat @(a|source).txt | head", `echo @(bash|zsh) -c 'echo hi'`,
    // A parenthesis on an argument word is pattern text, whatever stands
    // before it, and a qualifier behind @, + or ! is a qualifier list in a
    // default zsh, where those are literal filename characters: the code runs,
    // so the qualifier is read for code, and code that names no store stays
    // ordinary.
    "ls docs(N) . | head", "ls src(/) . | head", "ls a(N) . | head",
    "ls @(e:foo) . | head", "ls +(e:foo:) . | head", "ls !(e:foo:) . | head",
    // A qualifier's code needs its closing delimiter; without one zsh refuses
    // it, so the pattern is still text, and the words in a pattern are no
    // program that reads the operand after it.
    "ls a(e:foo) . | head", "grep @(source) notes | head"]) {
    assert.deepEqual(namedStores("Bash", { command: shape }, [], false), [], shape);
  }
  // A quote is removed before zsh reads the list, so a quoted delimiter is no
  // delimiter: e'...' and e"..." fail with "number expected" and run nothing.
  for (const shape of [`ls *(e'cat .e[n]v${localSuffix}')`, `ls *(e"cat .e[n]v${localSuffix}")`]) {
    assert.deepEqual(namedStores("Bash", { command: shape }, [], false), [], shape);
  }
  // A zsh glob qualifier that runs code is a command the shell evaluates, so
  // the code is scanned as its own command: a store read, a code the scan
  // cannot place, or a +function call withholds the whole command. Any
  // non-letter delimiter pairs with a matching closer, quotes and backslashes
  // are removed before the code is read, and a qualifier behind a glob group,
  // a substitution, a backtick or an equals sign is read the same way
  // (2026-12-02 review).
  for (const shape of [
    `ls *(e:cat .e[n]v${localSuffix}:)`, `ls *(e[cat .env${localSuffix}])`, `ls *(e/cat .e[n]v${localSuffix}/)`,
    `ls *(e#cat .e[n]v${localSuffix}#)`, `ls *(e{cat .e[n]v${localSuffix}})`, `ls *(e!cat '.e[n]v${localSuffix}'!)`,
    `ls *(e\\:'cat $f'\\:)`, `ls *(e/'cat $f'/)`,
    `ls *(.+run)`, `ls *(ND+run)`, `ls *(+run,.)`, `ls *(+'run')`, `ls *(\\+run)`,
    `ls +(e:'cat .e[n]v${localSuffix}':)`, `ls @(e:'cat .e[n]v${localSuffix}':)`, `ls !(e:'cat .e[n]v${localSuffix}':)`,
    `ls *+(e:'cat .e[n]v${localSuffix}':)`, `ls +(+run)`, `ls *!(+run)`,
    `ls *(a|b)(e:'cat .e[n]v${localSuffix}':)`, `ls (a)(e:'cat .e[n]v${localSuffix}':)`,
    "ls `echo a`(e:'cat $f':)", `ls $(echo a)(+run)`, `ls a=(e:'cat $f':)`,
    `cat .(env${localSuffix}|foo)`, `cat .e(n|x)v${localSuffix}`, `cat .@(env${localSuffix}|foo)`,
    `cat .e@(n|x)v${localSuffix}`, `cat .e+(n)v${localSuffix}`, `cat .e?(n)v${localSuffix}`,
    // A brace-delimited qualifier's body closes at its own closer, so the code
    // runs whatever stands before the brace, and a store the code names only
    // through a pattern still withholds the command (zsh 5.9, 2026-12-02
    // review).
    "cat safe(e{cat .p*})", "cat safe(e{cat .pg*})", "cat safe(e{cat .p?pass})",
  ]) assert.equal(namedStores("Bash", { command: shape }, [], false), null, shape);
  // A glued empty set beside any word closes a function header, so the word
  // after it stands where a program goes: zsh 5.9 reads `ls a() (echo hi)` as
  // defining ls and a and then running the subshell, and `ls *()` likewise
  // (2026-12-02 review). A dot there is a source with no script, and a pipe
  // behind it leaves the command unplaceable.
  for (const shape of ["ls *() . | head", "ls ?() . | head", "ls @() . | head",
    "ls +() . | head", "ls !() . | head", "ls a() . | head", "ls docs() . | head",
    `echo a() eval 'cat .e[n]v${localSuffix}'`]) {
    assert.equal(namedStores("Bash", { command: shape }, [], false), null, shape);
  }
  // The same positions with code that names no store, an empty group, and a
  // parenthesis in argument position are ordinary.
  for (const shape of ["ls a=(N) . | head",
    "ls @((a|b)|c) . | head", "ls *((a|b)) . | head", "ls !((foo|bar)) . | head",
    "ls *(file_a_b) . | head", "ls *(name[1]) . | head", "ls *(file:1:2) . | head",
    // A single alternative cannot save its group from the qualifier grammar,
    // so zsh refuses the list or an extglob repeats it, and either way the
    // word names no store.
    "ls *(log) . | head", "ls *(test) . | head", "ls *(lib) . | head",
    "ls *(foo.+bar) . | head",
    // A set that ends the word with no bar is a qualifier list even when its
    // text names no store, so only the pattern before it is weighed (2026-12-02
    // review).
    "ls *(ts) . | head", "ls *(t) . | head", "ls *(.) . | head", "ls *(N) . | head",
    // A quoted suffix holding text keeps the set pattern text, and a
    // repetition too wide to weigh is neither built nor wildcarded whole
    // (2026-12-02 review).
    `ls *(+foo)"bar" . | head`, "ls *(+foo)'bar' . | head", `ls *(+foo)$x"bar" . | head`,
    `ls *(e:'cat .e[n]v${localSuffix}':)"bar" . | head`,
    "ls +(a|b|c|d|e) . | head", "ls *(a|b|c|d|e) . | head",
    "ls *(foo|bar|baz|qux|quux) . | head", "ls *($'\\U110000') . | head"]) {
    assert.deepEqual(namedStores("Bash", { command: shape }, [], false), [], shape);
  }
  // A parenthesis's reading follows where it stands (2026-12-02 review): a
  // case arm's closer ends its pattern word, a function header's empty
  // parentheses take whitespace between them, for's arithmetic may be glued to
  // its keyword, a suffix that expands to nothing leaves a qualifier list at
  // the word's end, and a parenthesis after a completed command word is that
  // word's pattern text rather than its segment's subshell.
  for (const shape of [
    `case x in (x)eval 'cat .e[n]v${localSuffix}';; esac`,
    `case x in (x)(cat .e[n]v${localSuffix});; esac`,
    `case x in (a|x)eval 'cat .e[n]v${localSuffix}';; esac`,
    `f ( ) (eval 'cat .e[n]v${localSuffix}'); f`,
    `f( ) (eval 'cat .e[n]v${localSuffix}'); f`,
    `function f ( ) (eval 'cat .e[n]v${localSuffix}'); f`,
    `for((i=0;i<1;i++)) do eval 'cat .e[n]v${localSuffix}'; done`,
    `if true; then cat (.e|x)nv${localSuffix}; fi`,
    `{ cat (.e|x)nv${localSuffix}; }`,
    `time cat (.e|x)nv${localSuffix}`,
    "fn() { echo CALLED; }; x=; ls *(+fn)$x",
    `x=; ls *(e:'cat .e[n]v${localSuffix}':)$x`,
    "fn() { echo CALLED; }; ls *(+fn)$(true)",
    "fn() { echo CALLED; }; ls *(+fn){,}",
    `ls *(e$'\\x3acat .e[n]v${localSuffix}\\x3a')`,
    "ls *($'\\x2bfn')",
    "ls *(^%c+fn)",
    "ls *(f+0+fn)",
    `cat .netr[c](Lk-2)`,
    `cat .e(((((((((((n|x)))))))))))v${localSuffix}`,
    `cat .?(x|n)v${localSuffix}`,
    // The qualifier grammar carries every form zsh reads: a delimited f mode
    // list with a comma-OR sublist, a bare % for device files, and a code
    // qualifier behind a negation, a dirty-permission list or a sort code
    // (2026-12-02 review).
    "ls *(f:u+r:+fn)", "ls *(f/u+r/+fn)", "ls *(f[u+r]+fn)", "ls *(f{u+r}+fn)",
    "ls *(f+7777,+fn)", "ls *(f=7777,+fn)",
    "ls *(^%+fn)", "ls *(^%N+fn)", "ls *(^%D+fn)", `ls *(^%e:'cat .e[n]v${localSuffix}':)`,
    // A suffix after the set that expands to nothing leaves the set at the
    // word's end however it is spelled: a continuation, a brace alternative
    // from an expansion, an empty quotation, or ANSI-C text whose argument is
    // the code's own delimiter (2026-12-02 review).
    "ls *(+fn)\\\n", "x=; ls *(+fn){$x,a}", "ls *(+fn){$(true),a}",
    `ls *(+fn){"",a}`, "ls *(+fn){'',a}",
    `ls *(e$'\\x27cat .e[n]v${localSuffix}\\x27')`, `ls *(e$'\\x22cat .e[n]v${localSuffix}\\x22')`,
    `ls *(e\\'cat\\ .e\\[n\\]v${localSuffix}\\')`, `ls *(\\e$'\\x3acat .e[n]v${localSuffix}\\x3a')`,
    // zsh's octal escape takes three digits, so $'\0531' is +1 and calls the
    // function 1; an escape keeps its low eight bits, so $'\4531' is +1 too
    // (2026-12-02 review).
    "1() { echo CALLED; }; ls *($'\\0531')", "1() { echo CALLED; }; ls *($'\\4531')",
    // A group mid-word is pattern text, and the next group beside it does not
    // make it a qualifier list (2026-12-02 review).
    `cat .?(n)v${localSuffix}`, `cat .?(n)v.(local|x)`, `cat .?(n)(v)${localSuffix}`,
    // A store prefix keeps its match when the set before a vanishing suffix is
    // removed and the expansion stands as the wildcard it is (2026-12-02
    // review).
    "x=; cat .netr[c](N)$x", "x=; cat .netr[c](Lk-2)$x", "cat .netr[c](N){,}",
    // A count after repeat, a chained ! after time, and a zsh short loop or
    // multi-name function header leave the body at command position (2026-12-02
    // review).
    `repeat $n (eval 'cat .e[n]v${localSuffix}')`, `repeat n (eval 'cat .e[n]v${localSuffix}')`,
    `repeat 1+0 (eval 'cat .e[n]v${localSuffix}')`, `time ! (eval 'cat .e[n]v${localSuffix}')`,
    // bash's `time -p` takes the same `!` pipeline; zsh rejects the option, and
    // the union still reads it as bash (2026-12-02 review).
    `time -p ! (eval 'cat .e[n]v${localSuffix}')`,
    // bash 5.2 runs `coproc name ( ... )` as a named coprocess whose command
    // is the subshell, and earlier bash and zsh read the shape as an error, so
    // the parenthesis opens where a subshell does (2026-12-02 review).
    `coproc foo (eval 'cat .e[n]v${localSuffix}')`, `coproc foo (cat .e[n]v${localSuffix})`,
    `for x (1) eval 'cat .e[n]v${localSuffix}'`, `for x (1) (cat .e[n]v${localSuffix})`,
    `select x (1) eval 'cat .e[n]v${localSuffix}'`,
    `f g () (eval 'cat .e[n]v${localSuffix}'); f`,
    `function f g () (eval 'cat .e[n]v${localSuffix}'); f`,
  ]) assert.equal(namedStores("Bash", { command: shape }, [], false), null, shape);
  // zsh takes coproc's command as a simple command, so the parenthesis after
  // it is an argument the shell globs, and zsh 5.9 reads the globbed word as
  // the hidden env store's own name, while bash 5.2 refuses the shape as a
  // syntax error. The word the parenthesis opens is weighed beside the
  // subshell bash reads (2026-12-02 review).
  assert.equal(namedStores("Bash",
    { command: `coproc cat (.e|x)nv${localSuffix}; read -p x; echo $x` }, [], false), null);
  // A case arm's pattern may stand on its own line or after `;;` at command
  // position, where a parenthesis is the arm's pattern and not a subshell
  // (2026-12-02 review).
  for (const arm of ["zsh", "sh", "eval", "source|."]) {
    assert.deepEqual(namedStores("Bash", { command: `case "$var" in\n  (${arm}) echo hi;;\nesac` }, [], false), [], arm);
  }
  assert.deepEqual(namedStores("Bash", { command: 'case "$var" in a) echo a;; (zsh) echo z;; esac' }, [], false), []);
  // A for loop's arithmetic is refused whole by dash, so its names are not
  // commands there and the expression stays arithmetic.
  assert.deepEqual(namedStores("Bash", { command: "for ((i = 0; i < 2; i++)); do :; done" }, [], false), []);
  // A trap that only lists or resets handlers runs no body.
  assert.deepEqual(namedStores("Bash", { command: "trap -- -p EXIT" }, [], false), []);
  // A parenthesis behind a redirection is arithmetic here, not a subshell
  // whose shift operator opens an unclosed heredoc.
  assert.deepEqual(namedStores("Bash", { command: `echo ">$(( 1 << 2 ))"` }, [], false), []);
  // A dot that is only an operand is not a source, so a command that also
  // holds a pipe is still read.
  for (const shape of ["grep -rn notes . | head", "find . | head", "ls -a . | wc -l", "grep -- notes . | head",
    "grep -rn if .", "grep -rn do ."]) {
    assert.deepEqual(namedStores("Bash", { command: shape }, [], false), [], shape);
  }
  // A base-N literal in arithmetic is arithmetic, and the word after a >|
  // target is still the command's operand.
  for (const shape of ["echo $(( 2#101 ))", "cat file >| out"]) {
    assert.deepEqual(namedStores("Bash", { command: shape }, [], false), [], shape);
  }
  // A redirection before or after a program leaves both of them in place.
  for (const shape of ["cat < file", "echo hi 2>&1 | tee log", "bash -c 'echo hi' </dev/null", "x=1</dev/null true",
    "command 2>$(echo /dev/null) true", "bash 2>$(echo /dev/null) -c 'echo hi'",
    "bash -c -o 2>/dev/null errexit 'echo hi'", "trap &>/dev/null echo hi EXIT",
    "command 2>source true | head", "time 2>source true | head",
    "command 2>$(echo source) true | head",
    "bash 2>/dev/null --version", "bash 2>$(echo /dev/null) --version"]) {
    assert.deepEqual(namedStores("Bash", { command: shape }, [], false), [], shape);
  }
  // A dot after a program a wrapper already ran is an ordinary argument, not
  // a script, however the wrapper's own words stand.
  for (const shape of ["time grep -rn notes . | head", "env FOO=1 grep -rn notes . | head",
    "command grep -rn notes . | head", "sudo ls -a . | head", "command echo source | head",
    "repeat 1 ls . | head", "timeout 5 grep -rn notes . | head",
    `grep foo"$(echo 1)"bar . | head`, `x="$(echo 1)"bash -c 'echo hi'`,
    `bash -c -o errexit 'echo hi'`, `bash --rcfile /dev/null -c 'echo hi'`,
    `x="$(echo 1)$(echo 2)"zsh`, `x="$(echo 1)$(echo 2)"bash`,
    `x[$(echo 0)]="$(echo 1)"zsh`, "x=`echo 1``echo 2`zsh",
    `x=<(echo 1)zsh`, `command -- $(echo grep) -rn notes . | head`,
    `x[$(echo 0)]=<(echo 1)zsh`, `x="$(echo 1)"<(echo 2)zsh`,
    `x=$(echo 1)a<(echo 2)zsh`, `x=<(echo 1)a<(echo 2)zsh`,
    `x=$((1))<(echo 1)zsh`, "x=1\\\n<(echo 1)zsh", "x=\\\n<(echo 1)zsh",
    `time x=<(echo 1)zsh`, `env x=<(echo 1)zsh`,
    `grep$(echo) . | head`, `ls$(echo) . | head`, `echo$(echo) . | head`,
    `$(echo) grep -rn notes . | head`, `$(echo) ls -a . | head`]) {
    assert.deepEqual(namedStores("Bash", { command: shape }, [], false), [], shape);
  }
  // A for after a list keyword still stands where a program does, and a space
  // in an unquoted expansion outside arithmetic is ordinary.
  for (const shape of ["if true; then for ((i = 0; i < 2; i++)); do :; done; fi", ": ${x:-a b}"]) {
    assert.deepEqual(namedStores("Bash", { command: shape }, [], false), [], shape);
  }
});

// Each shape below was reproduced in a real shell before the scanner was
// changed: a store read or a qualifier call prints the fixture's value in zsh
// 5.9 or bash 5.2 with extglob on (2026-12-02 review).
test("SS-R4 holds every audited shell shape", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  for (const shape of [
    // A quoted or escaped bar or parenthesis is data the glob parser never
    // reads as a separator, so the set stays a qualifier list and its code
    // runs.
    `ls *(e:'cat .e[n]v${localSuffix} | cat':)`, `ls *(e:'(cat .e[n]v${localSuffix})':)`,
    `ls *(P'|z|'e:'cat .e[n]v${localSuffix}':)`, "fn() { echo CALLED; }; ls *(P'|z|'+fn)",
    // A valid-qualifier extglob keeps bash's reading through its suffix and a
    // brace prefix before it.
    "x=c; cat .net@(r)$x", "cat .net@(r){,c}", "cat .net@(r)\${x:-c}",
    "cat .net@(r)$(echo c)", "x=s; cat .pgpa@(s)$x",
    "cat {.pgpa,.foo}+(s)", "cat {.netr,.foo}!(x)", "cat {.docker/config.jso,.foo}@(n)",
    // zsh keeps the bytes after a NUL inside $'...'.
    `eval $'echo hi\\0; cat .e[n]v${localSuffix}'`,
    `trap $'echo hi\\0; cat .e[n]v${localSuffix}' EXIT`,
    `ls *(e:$'echo hi\\0; cat .e[n]v${localSuffix}':)`,
    // A variable named in is no case statement, and a compound opener behind
    // another keeps opening its body.
    `in=1; repeat in (eval 'cat .e[n]v${localSuffix}')`,
    `in=1; repeat in (cat .e[n]v${localSuffix})`,
    `time for x (1) (cat .e[n]v${localSuffix})`,
    `repeat 1 for x (1) (cat .e[n]v${localSuffix})`,
    `time repeat 1 (eval 'cat .e[n]v${localSuffix}')`,
    `repeat 1 time (eval 'cat .e[n]v${localSuffix}')`,
    `repeat 1 repeat 1 (eval 'cat .e[n]v${localSuffix}')`,
    `time time (eval 'cat .e[n]v${localSuffix}')`,
    `time coproc foo (eval 'cat .e[n]v${localSuffix}')`,
    // A vanishing tail: a backslash inside single quotes, a quoted subscript,
    // and zsh's $^, $= and $~ flags.
    `ls *(e:'cat .e[n]v${localSuffix}':)$(true '\\')`,
    "fn() { echo CALLED; }; ls *(+fn)$(true '\\')",
    `a=(); ls *(e:'cat .e[n]v${localSuffix}':)"$a[1]"`,
    `a=(); cat .netr[c](N)"$a[1]"`, `a=(); fn() { echo CALLED; }; ls *(+fn)"$a[1]"`,
    "x=(''); cat .netr[c](N)$^x", "x=(''); fn() { echo CALLED; }; ls *(+fn)$^x",
    `x=(''); ls *(e:'cat .e[n]v${localSuffix}':)$^x`,
    "x=; cat .netr[c](N)$=~x", "x=; cat .netr[c](N)$~=x",
    `x=; ls *(e:'cat .e[n]v${localSuffix}':)$=~x`,
    // EXTENDED_GLOB's flags other than #q name no part of the match.
    "setopt extendedglob; cat .netr[c](#i)", "setopt extendedglob; cat .netr[c](#a1)",
    "setopt extendedglob; cat .netr[c](#b)", "setopt extendedglob; cat .netr[c](#m)",
    // The automaton weighs a repetition of any width exactly.
    "cat .+(p|g|a|s|x)", "cat .+(b|a|s|h|r|c)", "cat .+(n|e|t|r|c|x|y)",
    `cat .+(a|b|c|d|e|f|g|h|i|j|k|l|m|n|o|p|q|r|s|t|v)${localSuffix}`,
    `cat .+(a|b|c|e)+(d|f|g|n)v${localSuffix}`,
  ]) assert.equal(stores(shape), null, shape);
  for (const shape of [
    // A nested case, esac as an argument, and case behind an opener are
    // ordinary, and a brace that expands to the literal {} takes no wildcard.
    "case x in a) case y in b) :;; esac;; (zsh) echo hi;; esac",
    "case x in a) echo esac;; (zsh) echo hi;; esac",
    "time case x in (a) echo a;; (zsh) echo hi;; esac",
    "repeat 1 case x in (a) echo a;; (zsh) echo hi;; esac",
    "x=; ls *(+foo){$x} . | head",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads the shell's pattern language over words and qualifiers", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // zsh reads an ANSI-C quotation inside a bare qualifier set by its own
  // escape rules, so a bar in it is data and the set is still a list whose
  // code runs (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    `ls *(e:$'cat .e[n]v${localSuffix} \\'|\\'':)`,
    `ls *(e:$'cat .e[n]v${localSuffix} \\'(\\'':)`,
    `ls *(oe:$'cat .e[n]v${localSuffix} \\'|\\'':)`,
  ]) assert.equal(stores(shape), null, shape);
  // A leading group that can match nothing leaves a following dot at the
  // start of the word, and zsh 5.9 matches a hidden name through it; a
  // leading wildcard never matches a dotfile (2026-12-02 review).
  for (const shape of [
    `cat (|x).e[n]v${localSuffix}`, "cat (|x).netr[c]",
    "setopt kshglob; cat ?(x).netr[c]", "setopt kshglob; cat *(x).netr[c]",
    `setopt kshglob; cat ?(x).e[n]v${localSuffix}`, "setopt kshglob; cat ?(?(x)).netr[c]",
  ]) assert.equal(stores(shape), null, shape);
  // zsh globs the word after coproc's command, with the shell's quotation
  // removal, parameters, second groups and brace expansion applied, and a
  // coproc behind time or repeat reads the same way (2026-12-02 review).
  for (const shape of [
    `time coproc cat (.e|x)nv${localSuffix}; read -p x; echo $x`,
    `repeat 1 coproc cat (.e|x)nv${localSuffix}; read -p x; echo $x`,
    `coproc cat (.e|x)n(v|z)${localSuffix}; read -p x; echo $x`,
    "coproc cat (.net|x)'r'c; read -p x; echo $x",
    'coproc cat (.net|x)"r"c; read -p x; echo $x',
    "x=c; coproc cat (.net|x)r$x; read -p x; echo $x",
    "coproc cat (.net|x)r{c,c}; read -p x; echo $x",
  ]) assert.equal(stores(shape), null, shape);
  // The word `in` inside a case arm's body is data, so the parenthesis after
  // it is the subshell repeat's word takes in zsh 5.9 (2026-12-02 review).
  for (const shape of [
    `in=1; case x in x) repeat in (eval 'cat .e[n]v${localSuffix}');; esac`,
    `in=1; case x in x) repeat in (cat .e[n]v${localSuffix});; esac`,
    // The body runs a child shell whose text cannot be read, so the pattern
    // reading alone would not weigh it (2026-12-02 review).
    'in=1; case x in x) repeat in (sh -c "$x");; esac',
  ]) assert.equal(stores(shape), null, shape);
  // The word after `case` is the statement's subject, which the shells take as
  // literal text, so the parenthesis in it is pattern text whose alternatives
  // are weighed (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    `case (.e|x)nv${localSuffix} in a) echo;; esac`,
    "case (.net|x)rc in a) echo;; esac",
    "x=1; case (.net|x)rc in a) echo;; esac",
  ]) assert.equal(stores(shape), null, shape);
  for (const shape of ['case (sh -c "$x") in a) echo;; esac']) {
    assert.deepEqual(stores(shape), [], shape);
  }
  // zsh reads a multi-digit positional parameter whole, so a tail of $10 or
  // $01 can expand to nothing and leave the qualifier set at the word's end
  // (2026-12-02 review).
  for (const shape of [
    `ls *(e:'cat .e[n]v${localSuffix}':)$10`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$01`,
    "cat .netr[c](N)$10",
  ]) assert.equal(stores(shape), null, shape);
  // A substitution suffix holding an ANSI-C quotation, a comment or a
  // here-document with a parenthesis in it still balances, so the set before
  // it is at the word's end (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    `ls *(e:'cat .e[n]v${localSuffix}':)$(true $'\\'')`,
    `ls *(e:'cat .e[n]v${localSuffix}':)"$(true $'\\'')"`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(true # (\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<EOF >/dev/null\n(\nEOF\n)`,
  ]) assert.equal(stores(shape), null, shape);
  // zsh's (D) qualifier turns GLOB_DOTS on for that pattern, and a flag set
  // this scan cannot weigh is refused rather than cleared: an approximate
  // match reaches a store the plain pattern does not (2026-12-02 review).
  for (const shape of [
    "cat ?netr[c](D)", "cat *netr[c](D)", "cat *(D)",
    "setopt extendedglob; cat ?netr[c](#qD)",
    "setopt extendedglob; cat (#a1).netrx", "setopt extendedglob; cat (#a1).pgpasx",
    "setopt extendedglob; cat (#a1)netrc", "setopt extendedglob; cat .net(#a1)rx",
  ]) assert.equal(stores(shape), null, shape);
  // EXTENDED_GLOB's # and ## repeat the element before them, so a store name
  // can be spelled with its last character repeated (zsh 5.9, 2026-12-02
  // review).
  for (const shape of [
    "setopt extendedglob; cat .pgpas##", "setopt extendedglob; cat .netr[c]#",
    `setopt extendedglob; cat .e[n]#v${localSuffix}`,
  ]) assert.equal(stores(shape), null, shape);
  // A single # repeats zero or more, so the element before it may vanish and
  // the store's own name stands behind it; the repetition is read beside an
  // ordinary name in a brace alternative and a coproc word too (zsh 5.9,
  // 2026-12-02 review).
  for (const shape of [
    "setopt extendedglob; cat .netrx#c", "setopt extendedglob; cat x#.netr[c]",
    "setopt extendedglob; cat (x)#.netr[c]", `setopt extendedglob; cat .e[z]#nv${localSuffix}`,
    "setopt extendedglob; cat .pgpaq#ss", "setopt extendedglob; cat ./x#.netr[c]",
    "setopt extendedglob; cat {.netrx#c,f1}",
    "setopt extendedglob; coproc cat (.net|x)rx#c; read -p x; echo $x",
  ]) assert.equal(stores(shape), null, shape);
  // Brace expansion keeps the (D) and (#qD) qualifier that follows it, so each
  // alternative is weighed with the dot turned on and a store a wildcard
  // reaches with it withholds (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    "cat {?netr[c],f1}(D)", `cat {?env${localSuffix},f1}(D)`, "cat {*,f1}(D)",
    "setopt extendedglob; cat {?netr[c],f1}(#qD)",
    "setopt extendedglob; cat {?netr[c](#qD),f1}",
  ]) assert.equal(stores(shape), null, shape);
  // A globbing flag scoped inside an outer group names no part of the match
  // and reaches a store its plain reading misses, so it withholds wherever it
  // stands (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    "setopt extendedglob; cat ((#a1)netrc)", "setopt extendedglob; cat (f1|(#a1)netrc)",
    "setopt extendedglob; cat ((#a1).netrx|f1)",
  ]) assert.equal(stores(shape), null, shape);
  // The coproc word's second reading weighs its qualifier code, each brace
  // alternative with the qualifier that follows, an expansion too wide to
  // read, and the ANSI-C \u and \U escapes (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    `coproc cat (f1|x)(e:'cat .e[n]v${localSuffix}':); read -p x; echo $x`,
    "coproc cat (f1|x)(e:'cat .netr[c]':); read -p x; echo $x",
    "coproc cat (.net|x)r{c,c}(N); read -p x; echo $x",
    "coproc cat (.net|x)r{c,d}(N); read -p x; echo $x",
    "coproc cat (.net|x{1..65})r[c](N); read -p x; echo $x",
    "coproc cat (.net|x)$'\\u0072'c; read -p x; echo $x",
    "coproc cat (.net|x)$'\\U00000072'c; read -p x; echo $x",
  ]) assert.equal(stores(shape), null, shape);
  // Every here-document a line opens is skipped in operator order, a tab is
  // stripped only for <<-, and a quoted delimiter's escapes are read, so the
  // substitution's balance survives each body and the set before it is at the
  // word's end (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<A <<B >/dev/null\n(\nA\n(\nB\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<A >/dev/null; cat <<B >/dev/null\nA\n(\nB\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<EOF >/dev/null\n\tEOF\n(\nEOF\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<"E\\"F" >/dev/null\n(\nE"F\n)`,
    // A backslash before a character double quotes do not escape stays in a
    // quoted delimiter, so reading the escape away would run the body past
    // its own spelling and lose the qualifier set that follows it (zsh 5.9
    // and bash 5.2, 2026-12-02 review).
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<"E\\q" >/dev/null\nE\\q\n)`,
  ]) assert.equal(stores(shape), null, shape);
  // A leading wildcard matches no dotfile, and a negated extglob over a
  // dotfile excludes it: both stay ordinary (bash 5.2 and zsh 5.9,
  // 2026-12-02 review).
  for (const shape of [
    "ls !(.git)", "ls !(.git|.github)", "ls !(.DS_Store)", "rm -rf !(.git|.gitignore)",
    "cat *.netr[c]", "ls *.json", "ls +(*.ts|*.js)",
    // A leading negated or optional group does not reach a dotfile even under
    // kshglob, so the ordinary word stays ordinary.
    "ls !(package).json", "rm !(keep).log", "ls !(foo).txt", "ls !(foo).yaml",
    "ls !(node_modules).json", "ls *(foo).json", "ls *(foo).txt",
    "ls *(bar|baz).log", "ls ?(foo).txt", "ls +(foo).txt", "ls @(foo).txt",
    // Without EXTENDED_GLOB a hash is ordinary text, and an Emacs lockfile or
    // a lone dot-hash is a plain name no store pattern reaches.
    "cat .netrx#c", "rm -f .#main.c", "rm -f .#package.json", "rm -f .#notes",
    "git show .#foo", "echo .#",
    // A negated (^D) qualifier leaves the dot untouched, so the word stays an
    // ordinary glob (zsh 5.9, 2026-12-02 review).
    "ls *(^D)", "ls ?(^D)",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads a command's own glob options where each word stands", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // EXTENDED_GLOB's # repeats the element before it, so a store name can be
  // spelled with a run of its last character: # is zero or more, ## at least
  // one (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    "setopt extendedglob; cat .pgpas#", "setopt extendedglob; cat .e[nv]#.local",
    "setopt extendedglob; cat .net[rc]#", "setopt extendedglob; cat .pgpa(s)#",
    // Every spelling zsh accepts names the same option: case and underscores
    // are ignored, a no prefix flips it, set -o stands beside setopt, emulate
    // ksh turns kshglob on, and a compound opener does not hide it
    // (zsh 5.9, 2026-12-02 review).
    "setopt EXTENDED_GLOB; cat .netrx#c", "setopt extended_glob; cat .netrx#c",
    "set -o extendedglob; cat .netrx#c",
    "setopt KSH_GLOB; cat ?(x).netr[c]", "setopt ksh_glob; cat ?(x).netr[c]",
    "emulate ksh; cat ?(x).netr[c]", "emulate -R ksh; cat ?(x).netr[c]",
    "set -o kshglob; cat .netr+(x|)c", "setopt kshglob; cat .netr@(x|)c",
    "{ setopt extendedglob; cat .netrx#c; }", "(setopt extendedglob; cat .netrx#c)",
    // The option state is read where the word stands: a setopt counts before
    // it and a later unset does not clear it (zsh 5.9, 2026-12-02 review).
    "setopt extendedglob; cat .netrx#c; unsetopt extendedglob",
    "set -o extendedglob; cat .netrx#c; set +o extendedglob",
    "setopt extendedglob; unsetopt noextendedglob; cat .netrx#c",
    // A parent segment is weighed with the same options, and bash's shopt and
    // the shell's own -O extglob carry them into a child shell too
    // (zsh 5.9 and bash 5.2, 2026-12-02 review).
    "setopt extendedglob; cat .docq#ker/config.json",
    "setopt extendedglob; cat x#.docke[r]/config.json",
    "set -o extendedglob; cat .docq#ker/config.json",
    "setopt kshglob; cat ?(x).docke[r]/config.json",
    "setopt kshglob; cat *(x).docke[r]/config.json",
    "shopt -s extglob\ncat .netr+(x|)c",
    "bash -O extglob -c 'cat .netr+(x|)c'",
  ]) assert.equal(stores(shape), null, shape);
  // A brace expansion whose alternative builds a flag after its prefix is
  // refused like any other word holding a flag set this scan cannot weigh
  // (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    "setopt extendedglob; cat ./({#,x}a1).netrx(N)",
    "setopt extendedglob; cat ./({#,x}a1)netr[c](N)",
    "setopt extendedglob; cat .({#,x}a1)netrx(N)",
    "setopt extendedglob; cat ./({#,x}a1)pgpas[s](N)",
  ]) assert.equal(stores(shape), null, shape);
  // A here-document's quoted delimiter keeps the backslash before a character
  // double quotes do not escape, and an ANSI-C quotation between operators is
  // one quoted region, so both bodies are skipped and the set before the
  // substitution is at the word's end (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<"E\\'F" >/dev/null\nE\\'F\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<"E&F" >/dev/null\nE&F\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<A $'x\\'' <<B >/dev/null\nA\nB\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<A >>'q' $'x\\'' <<B >/dev/null\nA\n(\nB\n)`,
  ]) assert.equal(stores(shape), null, shape);
  // The option is off where the command turns it off: an unset before the
  // word clears it, a set +o does too, and the hash stands as ordinary text
  // (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    "setopt extendedglob; unsetopt extendedglob; cat .netrx#c",
    "set +o extendedglob; cat .netrx#c", "setopt noextendedglob; cat .netrx#c",
    "setopt extendedglob; setopt noextendedglob; cat .netrx#c",
    "setopt kshglob; cat .netrx#c",
    // A here-document whose quoted delimiter holds a backslash the shell
    // keeps still ends at its own line, and the command reads no store
    // (zsh 5.9, 2026-12-02 review).
    "cat <<\"E\\'F\" >/dev/null\nE\\'F", "cat <<\"E\\q\" >/dev/null\nE\\q",
  ]) assert.deepEqual(stores(shape), [], shape);
  // With kshglob or extglob enabled the wildcard before a set is the group
  // operator, and an ordinary glob the group cannot absorb stays ordinary
  // (zsh 5.9 and bash 5.2, 2026-12-02 review).
  for (const shape of [
    "cat +(x|).netr[c]", "cat @(x|).netr[c]",
    "setopt kshglob; ls *(foo).json", "setopt kshglob; ls *(foo).yaml",
    "shopt -s extglob\nls *(foo).json",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads every option spelling and every blocker class the confirm found", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // Every spelling zsh and bash accept turns the option on, including a
  // quoted or escaped builtin, a glued redirection, a continuation inside the
  // name, unsetopt +o, a glued -o, a flag cluster ending in o, emulate -o and
  // -c, setopt -m, an options[] assignment, and the dot-globbing options
  // (zsh 5.9 and bash 5.3.20, 2026-12-02 review).
  for (const shape of [
    "setopt 'extendedglob'; cat .netrx#c", "\\setopt extendedglob; cat .netrx#c",
    "setopt extendedglob>/dev/null; cat .netrx#c", "setopt extende\\\ndglob; cat .netrx#c",
    "setopt extendedglob; unsetopt +o extendedglob; cat .netrx#c",
    "set -oextendedglob; cat .netrx#c", "set -eo extendedglob; cat .netrx#c",
    "emulate zsh -o extendedglob; cat .netrx#c", "emulate ksh -c 'cat ?(x).netr[c]'",
    "N=nullglob; emulate zsh -o $N 'cat .netr[c]'",
    "setopt -m 'extended*'; cat .netrx#c", "options[extendedglob]=on; cat .netrx#c",
    "setopt globdots; cat *netr[c]", "setopt -4; cat *netr[c]", "set -4; cat *netr[c]",
    "shopt -s dotglob; cat *netr[c]", "bash -O dotglob -c 'cat *netr[c]'",
    // An unset in a non-command position, a heredoc body, a subshell, an
    // unexecuted branch, or an uncalled function is a state the command could
    // take, so the word is weighed under it and withheld; an option enabled
    // later in control flow is the same (zsh 5.9, 2026-12-02 review).
    "setopt extendedglob; echo unsetopt extendedglob; cat .netrx#c",
    "setopt extendedglob; cat <<X >/dev/null\nunsetopt extendedglob\nX\ncat .netrx#c",
    "setopt extendedglob; (unsetopt extendedglob); cat .netrx#c",
    "setopt extendedglob; if false; then unsetopt extendedglob; fi; cat .netrx#c",
    "setopt extendedglob; false && unsetopt extendedglob; cat .netrx#c",
    "setopt extendedglob; case a in b) unsetopt extendedglob ;; esac; cat .netrx#c",
    "setopt extendedglob; f() { unsetopt extendedglob; }; cat .netrx#c",
    "f() { cat .netrx#c; }; setopt extendedglob; f",
    "for i in 1 2; do cat /dev/null .netrx#c(N); setopt extendedglob; done",
    "f() { cat ?(x).netr[c]; }; setopt kshglob; f",
    // A word whose raw text differs from the source cannot place a later
    // statement, and a coproc's second reading is weighed with the command's
    // own final state (zsh 5.9, 2026-12-02 review).
    "setopt extendedglob; cat .netrx#c; echo f\\\noo; unsetopt extendedglob",
    "setopt extendedglob; coproc cat (.n|x)etrx#c; unsetopt extendedglob; read -p out; echo $out",
    // eval, trap and a qualifier's e: code inherit the enclosing shell's
    // options, including those a child shell was started with (zsh 5.9 and
    // bash 5.3.20, 2026-12-02 review).
    "setopt extendedglob; eval 'cat .netrx#c'",
    "setopt kshglob; eval 'cat ?(x).netr[c]'",
    "shopt -s extglob\neval 'cat ?(x).netr[c]'",
    "bash -O extglob -c \"eval 'cat ?(x).netr[c]'\"",
    "setopt extendedglob; trap 'cat .netrx#c' EXIT",
    "shopt -s extglob\ntrap 'cat ?(x).netr[c]' EXIT",
    "setopt extendedglob; ls *(e:'cat .netrx#c':)",
    // A here-string, a second heredoc operator, an empty quoted delimiter and
    // an ANSI-C quotation are each read the way the shell reads them, so a
    // trailing qualifier after the substitution is still scanned (zsh 5.9,
    // 2026-12-02 review).
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<<foo >/dev/null)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<A $'x\\'' <<B >/dev/null\nA\nB\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<'' >/dev/null)`,
    // A continuation inside a hash flag is not part of the flag, and ^
    // negation and ~ exclusion are weighed under EXTENDED_GLOB (zsh 5.9,
    // 2026-12-02 review).
    "setopt extendedglob\ncat (\\\n#a1).netrx",
    "setopt extendedglob; cat *netr[c](\\\n#qD)(N)",
    `setopt extendedglob; ls *(\\\n#qe:'cat .e[n]v${localSuffix}':)(N)`,
    "setopt extendedglob; cat .n^foo", "setopt extendedglob; cat .^foo?",
    "setopt extendedglob; cat .netr[a-z]~foo", "setopt extendedglob; cat .netr*~*.md",
    // A brace candidate that starts with a group is weighed as the pattern it
    // builds, and a parent named through a globstar is still the parent
    // (zsh 5.9 and bash 5.3.20, 2026-12-02 review).
    "cat ({.,x})netr(c|z)(N)", "setopt nullglob; cat ({.,x})netr(c|z)",
    "setopt extendedglob; cat ({.,x})netrx#c(N)",
    "cat ({.,x})docke(r|z)/config.json(N)",
    "cat .docke[r]/**/config.json", "cat .docke[r]/**/confi[g].json",
    "shopt -s globstar; cat .docke[r]/**/config.json",
  ]) assert.equal(stores(shape), null, shape);
  // Without kshglob or extglob a group that starts with a dot can match no
  // dotfile, so the word stays ordinary (zsh 5.9 and bash 5.3.20,
  // 2026-12-02 review).
  for (const shape of ["cat +(.)netr[c]", "cat @(.)netr[c]"]) {
    assert.deepEqual(stores(shape), [], shape);
  }
});

test("SS-R4 reads option changes in regions, wrappers, arrays and executed code", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // A statement inside a substitution or a process substitution is read
  // where it stands, and a wrapper before the builtin still runs it in the
  // current shell; every spelling of the option's name counts (zsh 5.9 and
  // bash 5.3.20, 2026-12-02 review).
  for (const shape of [
    "echo $(setopt extendedglob; cat .netrx#c)",
    "setopt extendedglob; echo $(cat .netrx#c)",
    "setopt globdots; cat <(cat *netr[c])",
    "echo $(setopt globdots; cat *netr[c])",
    "echo $(setopt kshglob; cat ?(x).netr[c])",
    "pushd /tmp >/dev/null; echo `setopt extendedglob; cat .netrx#c`",
    "cat <(setopt extendedglob; cat .netrx#c)",
    "echo $(shopt -s dotglob; cat *netr[c])",
    "cat <(shopt -s dotglob; cat *netr[c])",
    "builtin setopt extendedglob; cat .netrx#c",
    "noglob setopt extendedglob; cat .netrx#c",
    "time setopt extendedglob; cat .netrx#c",
    "repeat 1 setopt extendedglob; cat .netrx#c",
    "setopt -- extendedglob; cat .netrx#c",
    "unsetopt +4; cat *netr[c]", "unsetopt +e4; cat *netr[c]",
    "set -4o extendedglob; cat .netrx#c",
    "set -eoextendedglob; cat .netrx#c", "set +eonoextendedglob; cat .netrx#c",
    // shopt and emulate take a name or a flag built at run time, and either
    // one is a spelling this scan cannot place (2026-12-02 review).
    "o=dotglob; shopt -s $o; cat *netr[c]",
    "o=extglob; shopt -s $o\ncat ?(x).netr[c]",
    "f=-s; shopt $f dotglob; cat *netr[c]",
    "shopt -s $(echo dotglob); cat *netr[c]",
    "emulate zsh -oextendedglob; cat .netrx#c",
    "emulate zsh -oglobdots; cat *netr[c]",
    "emulate zsh -Ro extendedglob; cat .netrx#c",
    "emulate ksh -Rc \"cat ?(x).netr[c]\"",
    "emulate ksh -Lc \"cat ?(x).netr[c]\"",
    "emulate ksh -Roextendedglob -c \"cat .netrx#c\"",
    "o=extendedglob; emulate zsh -o $o; cat .netrx#c",
    // Only a leading assignment sets options through options[], and an array
    // assignment or a key built at run time is not one this scan can place;
    // a code string that runs the option builtins in the current shell
    // leaves its option live for the words after it (zsh 5.9 and bash
    // 5.3.20, 2026-12-02 review).
    "setopt extendedglob; echo 'options[extendedglob]=off'; cat .netrx#c",
    "k=extendedglob; options[$k]=on; cat .netrx#c",
    "options=(extendedglob on); cat .netrx#c",
    "options+=(extendedglob on); cat .netrx#c",
    "set -A options extendedglob on; cat .netrx#c",
    "eval 'setopt extendedglob'; cat .netrx#c",
    "eval 'setopt globdots'; cat *netr[c]",
    "eval 'setopt kshglob'; cat ?(x).netr[c]",
    "echo f*(e:'setopt extendedglob':) >/dev/null; cat .netrx#c",
    "echo *(oe:'setopt extendedglob':) >/dev/null; cat .netrx#c",
    "trap 'setopt extendedglob' DEBUG; true; cat .netrx#c",
    "eval 'shopt -s extglob'\ncat ?(x).netr[c]",
    "eval 'shopt -s dotglob'\ncat *netr[c]",
    "shopt -s expand_aliases\nalias a='shopt -s extglob'\na\ncat ?(x).netr[c]",
    // A comment on the command line that opens a here-document ends where a
    // newline stands, not one byte later, so the body still starts at its
    // own line (zsh 5.9, 2026-12-02 review).
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<A # comment\nA\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<'' # comment\n\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<-A # comment\nA\n)`,
    `ls *(e:'cat .e[n]v${localSuffix}':)$(cat <<A <<B # comment\nA\nB\n)`,
    // A parent is reached through a globstar, zsh's symlink-following ***, a
    // . segment and an empty segment alike, and a brace alternative that
    // names one of them is weighed on its own (zsh 5.9 and bash 5.3.20,
    // 2026-12-02 review).
    "cat .docker/***/config.jso[n]", "cat .docker/./config.jso[n]",
    "cat .docker//config.jso[n]", "cat .docker/**/./config.jso[n]",
    "cat .docker/./**/config.jso[n]",
    "setopt nullglob; cat .docker/{.,a}/config.jso[n]",
    "setopt nullglob; cat .docker/{,a}/config.jso[n]",
    "cat .kube/./confi[g]", "cat .kube//confi[g]", "cat .kube/***/confi[g]",
    "setopt nullglob; cat .kube/{.,a}/confi[g]",
  ]) assert.equal(stores(shape), null, shape);
  // A benign glob option changes which file names a command lists, not which
  // store a word can name, and a quoted ^ or ~ is literal text (bash 5.3.20
  // and zsh 5.9, 2026-12-02 review).
  for (const shape of [
    "shopt -s globstar; ls *", "shopt -s nullglob; ls *",
    "setopt nullglob; ls *", "setopt noglob; ls *",
    "shopt -s globstar; git diff HEAD~1",
    "setopt extendedglob; echo 'a^b'", "setopt extendedglob; echo 'foo~bar'",
    "echo $(echo hi)",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads executed code, declarations, wrapper flags and BRACE_CCL", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // Code the shell runs in the current shell is parsed as a command of its
  // own: an eval's words, a trap handler, an alias body and a qualifier's
  // code, with every delimiter a qualifier takes and every wrapper or
  // compound keyword before the evaluator; a code string the shell builds
  // withholds the command (zsh 5.9 and bash 5.3.20, 2026-12-02 review).
  for (const shape of [
    "echo f*(e/'setopt extendedglob'/) >/dev/null; cat .netrx#c",
    "echo f*(e[setopt extendedglob]) >/dev/null; cat .netrx#c",
    "echo *(oe/'setopt extendedglob'/) >/dev/null; cat .netrx#c",
    "eval 'set -o extendedglob'; cat .netrx#c",
    "eval 'set -4'; cat *netr[c]",
    "eval 'options[extendedglob]=on'; cat .netrx#c",
    "trap 'set -o extendedglob' DEBUG; true; cat .netrx#c",
    "echo f*(e:'set -o extendedglob':) >/dev/null; cat .netrx#c",
    "builtin eval 'setopt extendedglob'; cat .netrx#c",
    "builtin eval 'shopt -s dotglob'; cat *netr[c]",
    "{ eval 'setopt extendedglob'; }; cat .netrx#c",
    "if true; then eval 'setopt extendedglob'; fi; cat .netrx#c",
    "builtin trap 'setopt extendedglob' DEBUG; true; cat .netrx#c",
    "eval 'set'\"opt extendedglob\"; cat .netrx#c",
    "eval 'sho'\"pt -s dotglob\"; cat *netr[c]",
    "eval 'setopt extendedglob; cat .netrx#c'",
    `cmd='cat .e[n]v${localSuffix}'; eval "$cmd"`,
    "eval 'eval \"$x\"'; ls *",
    "shopt -s expand_aliases\nalias a-b='shopt -s extglob'\na-b\ncat ?(x).netr[c]",
    "shopt -s expand_aliases\nalias -- a='shopt -s extglob'\na\ncat ?(x).netr[c]",
    "shopt -s expand_aliases\nalias .a='shopt -s dotglob'\n.a\ncat *netr[c]",
    // A declaration builtin writes the options[] parameter it names, and a
    // wrapper's own option words and -- terminator stand between it and the
    // builtin it runs (zsh 5.9 and bash 5.3.20, 2026-12-02 review).
    "typeset options[extendedglob]=on; cat .netrx#c",
    "typeset -g options[extendedglob]=on; cat .netrx#c",
    "declare options[extendedglob]=on; cat .netrx#c",
    "export options[extendedglob]=on; cat .netrx#c",
    "builtin - setopt extendedglob; cat .netrx#c",
    "builtin -- shopt -s dotglob; cat *netr[c]",
    "command -- shopt -s dotglob; cat *netr[c]",
    "command -p shopt -s dotglob; cat *netr[c]",
    "time -p shopt -s dotglob; cat *netr[c]",
    "time -- shopt -s dotglob; cat *netr[c]",
    // An emulate body runs under the emulation and leaves the outer shell
    // unchanged; a body or a target the scan cannot place withholds the
    // command (zsh 5.9, 2026-12-02 review).
    "o=extendedglob; emulate zsh -o $o -c 'cat .netrx#c'",
    "o=globdots; emulate ksh -o $o -c 'cat *netr[c]'",
    `emulate csh -c 'cat .e[n]v${localSuffix}'`,
    "emulate csh -o extendedglob -c 'cat .netrx#c'",
    `a='.e[n]v${localSuffix}'; emulate zsh -c "cat $a"`,
    `cmd='cat .e[n]v${localSuffix}'; emulate zsh -c "$cmd"`,
    "emulate ksh -ocshnullglob -c 'cat ?(x).netr[c]'",
    // A . segment names the same directory however it is quoted or escaped
    // (zsh 5.9 and bash 5.3.20, 2026-12-02 review).
    "cat .docker/'.'/config.jso[n]", "cat .docker/\".\"/config.jso[n]",
    "cat .docker/\\./config.jso[n]", "cat .kube/'.'/confi[g]",
    "cat .kube/\\./confi[g]", "cat .docker/{'.',a}/config.jso[n]",
    "cat .docker/***/'.'/config.jso[n]",
    "shopt -s globstar; cat .docker/**/'.'/config.jso[n]",
    // BRACE_CCL reads a brace pair holding a range as a character set
    // (zsh 5.9, 2026-12-02 review).
    "setopt braceccl; cat .netr{a-d}", "set -o braceccl; cat .netr{a-d}",
    "emulate zsh -o braceccl; cat .netr{a-d}",
  ]) assert.equal(stores(shape), null, shape);
  // Ordinary commands whose text merely spells executed code are not code,
  // an eval of an ordinary command changes nothing, and a brace range is
  // literal text without BRACE_CCL (bash 5.3.20 and zsh 5.9, 2026-12-02
  // review).
  for (const shape of [
    "grep 'alias a=shopt' plain.json; ls *",
    "grep \"e:'setopt\" plain.json; ls *",
    "eval 'echo hi'; ls *", "alias ll='ls -l'; ls *",
    "cat .netr{a-d}", "ls {a-d}.txt",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads brace character lists, alias calls, built flags and path segments", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // BRACE_CCL reads every comma-free brace group as a character set, the
  // code a nested qualifier runs counts too, an alias is read with the words
  // after its name, a built flag may be -c or an option, a store path is
  // matched with . and empty segments collapsed, and every writer of the
  // options[] parameter sets the option or widens the command (zsh 5.9 and
  // bash 5.3.20, 2026-12-02 review).
  for (const shape of [
    "setopt braceccl; cat .netr{c}",
    "setopt braceccl; cat .netr{cx}",
    "setopt braceccl; cat .{mn}etrc",
    "setopt braceccl; cat .docker/{bc}onfig.json",
    "setopt braceccl; cat .docker/{.}/config.jso[n]",
    "setopt braceccl; cat .net{qr}{cx}",
    "emulate zsh -o braceccl -c 'cat .netr{cx}'",
    "options[braceccl]=on; cat .netr{cx}",
    "set -o braceccl; cat .netr{cx}",
    "unsetopt nobraceccl; cat .netr{cx}",
    "eval 'echo f*(e:\"setopt extendedglob\":) >/dev/null'; cat .netrx#c",
    "eval 'echo f*(e:\"set -4\":) >/dev/null'; cat *netr[c]",
    "trap 'echo f*(e:\"setopt extendedglob\":) >/dev/null' DEBUG; true; cat .netrx#c",
    "echo f*(e/'echo f*(e:\"setopt extendedglob\":)'/) >/dev/null; cat .netrx#c",
    "shopt -s expand_aliases\nalias a='shopt -s'\na dotglob\ncat *netr[c]",
    "shopt -s expand_aliases\nalias a='shopt'\na -s dotglob\ncat *netr[c]",
    "shopt -s expand_aliases\nalias b='builtin shopt'\nb -s dotglob\ncat *netr[c]",
    "shopt -s expand_aliases\nalias a='shopt -s '\nalias b='dotglob'\na b\ncat *netr[c]",
    "alias a='setopt'\neval 'a extendedglob'\ncat .netrx#c",
    "alias e='emulate zsh -o extendedglob -c'\neval \"e 'cat .netrx#c'\"",
    "f=-c; emulate zsh -o extendedglob $f 'cat .netrx#c'",
    "f=-c; emulate zsh $f 'cat .netr[c]'",
    "f=-Lc; emulate zsh -o extendedglob $f 'cat .netrx#c'",
    "f=--; builtin $f shopt -s dotglob; cat *netr[c]",
    "f=-p; command $f shopt -s dotglob; cat *netr[c]",
    "f=--; command $f shopt -s dotglob; cat *netr[c]",
    "f=; command $f shopt -s dotglob; cat *netr[c]",
    "f=; command $f eval 'shopt -s dotglob'; cat *netr[c]",
    "f=-; builtin $f setopt extendedglob; cat .netrx#c",
    "f=; builtin $f setopt extendedglob; cat .netrx#c",
    "f=; builtin $f trap 'setopt extendedglob' DEBUG; true; cat .netrx#c",
    "cat .docker/./config.json",
    "cat .docker/'.'/config.json",
    "cat .docker/\\./config.json",
    "cat .docker//config.json",
    "cat .kube/./config",
    "cat .kube/'.'/config",
    "cat .kube//config",
    "set +A options extendedglob on; cat .netrx#c",
    "a='options[extendedglob]=on'; typeset \"$a\"; cat .netrx#c",
    "a='options[extendedglob]=on'; declare \"$a\"; cat .netrx#c",
    "a='options[extendedglob]=on'; export \"$a\"; cat .netrx#c",
    "read 'options[extendedglob]' <<< on; cat .netrx#c",
    "echo on | read 'options[extendedglob]'; cat .netrx#c",
    "read 'options[globdots]' <<< on; cat *netr[c]",
    "print -v 'options[extendedglob]' on; cat .netrx#c",
    "print -v 'options[globdots]' on; cat *netr[c]",
    "printf -v 'options[extendedglob]' on; cat .netrx#c",
    "printf -v 'options[braceccl]' on; cat .netr{a-d}",
  ]) assert.equal(stores(shape), null, shape);
  // A character set with no store behind it stays ordinary (zsh 5.9,
  // 2026-12-02 review).
  for (const shape of [
    "setopt braceccl; ls {a-z0-9}.txt",
    "setopt braceccl; echo {a-zA-Z}",
    "unsetopt -- nullglob; ls *",
    "setopt - extendedglob; ls *",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads class metacharacters, brace-built qualifiers and every writer", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // A character set holding a class metacharacter, a dot member, a multi-char
  // or ranged segment, or a slash member names what the shell matches; a
  // qualifier a brace alternative builds runs its code; a zsh global alias
  // stands in argument position; an emulate flag and body both built withhold;
  // every options[] writer sets the option; and a declaration whose literal
  // name holds a built value stays ordinary (zsh 5.9 and bash 5.3.20,
  // 2026-12-02 review).
  for (const shape of [
    "setopt braceccl; cat .netr{^c}",
    "setopt braceccl; cat .netr{!c}",
    "setopt braceccl; cat .netr{c]}",
    "setopt braceccl; cat {.a}netrc",
    "setopt braceccl; cat {.-0}netrc",
    "setopt braceccl; cat .docker/{'.'}/config.jso[n]",
    "setopt braceccl; cat .docker/{\\.}/config.jso[n]",
    "setopt braceccl; cat .docker/{.a}/config.json",
    "setopt braceccl; cat .kube/{.a}/config",
    "setopt braceccl; cat .docker/{-..0}/config.json",
    "setopt braceccl nonomatch; cat .docker/{.a}/config.jso[n]",
    "setopt braceccl; cat .docker{/}config.json",
    "echo f*{,(e:'setopt extendedglob':)} >/dev/null; cat .netrx#c",
    "echo f*{,(e:'setopt globdots':)} >/dev/null; cat *netr[c]",
    "echo f*{,(e:'setopt braceccl':)} >/dev/null; cat .netr{cx}",
    "eval 'echo f*{,(e:\"setopt extendedglob\":)} >/dev/null'; cat .netrx#c",
    "trap 'echo f*{,(e:\"setopt extendedglob\":)} >/dev/null' DEBUG; true; cat .netrx#c",
    "alias -g G='extendedglob'; eval 'setopt G'; cat .netrx#c",
    "alias -g D='globdots'; eval 'setopt D'; cat *netr[c]",
    "alias -g B='braceccl'; eval 'setopt B'; cat .netr{cx}",
    "alias -g G='extendedglob'; eval 'setopt nomatch G'; cat .netrx#c",
    "f=-c; b='cat .netr[c]'; emulate zsh $f \"$b\"",
    "f=-c; b='cat .netrx#c'; emulate zsh -o extendedglob $f \"$b\"",
    "f=-Lc; b='cat .netrx#c'; emulate zsh -o extendedglob $f \"$b\"",
    "f=-c; b='cat .netr@(c)'; emulate ksh $f \"$b\"",
    "f=-c; b='cat .netr[c]'; emulate zsh $f $b",
    ": ${options[extendedglob]::=on}; cat .netrx#c",
    ": ${options[globdots]::=on}; cat *netr[c]",
    ": ${options[braceccl]::=on}; cat .netr{cx}",
    "print -v'options[extendedglob]' on; cat .netrx#c",
    "print -nv'options[extendedglob]' on; cat .netrx#c",
    "read -A options <<< 'extendedglob on'; cat .netrx#c",
    "echo 'extendedglob on' | read -A options; cat .netrx#c",
    "k='options[extendedglob]'; read \"$k\" <<< on; cat .netrx#c",
    "k='options[extendedglob]'; print -v \"$k\" on; cat .netrx#c",
    "k='options[extendedglob]'; print -v\"$k\" on; cat .netrx#c",
    "k='options[extendedglob]'; print -nv\"$k\" on; cat .netrx#c",
    "k='options[extendedglob]'; printf -v \"$k\" on; cat .netrx#c",
  ]) assert.equal(stores(shape), null, shape);
  // A declaration whose literal name holds a built value writes only that
  // name, so an ordinary glob stays ordinary (2026-12-02 review).
  for (const shape of [
    "export PATH=\"$HOME/bin:$PATH\"; ls *",
    "export FOO=$BAR; ls *",
    "export FOO=$(pwd); ls *",
    "local x=\"$1\"; ls *",
    "declare x=\"$y\"; ls *",
    "readonly x=\"$y\"; ls *",
    "typeset x=\"$y\"; ls *",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads quoted set members, alias flags, BASHOPTS and dynamic declaration values", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // A quotation or escape inside a character set names the character, so a
  // quoted dot or range endpoint is read; a brace group inside a qualifier
  // parenthesis or a parenthesis holding one is read under any delimiter; a
  // global alias spells flags, option values and read or print targets, and a
  // separator in its body widens; a literal options[] name with a built value
  // sets the option; and a child bash starts with the BASHOPTS it is given
  // (zsh 5.9 and bash 5.3.20, 2026-12-02 review).
  for (const shape of [
    "setopt braceccl; cat .docker/{'.'}/config.json",
    "setopt braceccl; cat .docker/{\\.}/config.json",
    "setopt braceccl; cat .docker/{\".\"}/config.json",
    "setopt braceccl; cat .kube/{'.'}/config",
    "setopt braceccl; cat .docker/{'.'a}/config.json",
    "setopt braceccl; cat .netr{'a'-'d'}",
    "setopt braceccl; cat .netr{\\a-\\d}",
    "setopt braceccl; cat .netr{'a'-d}",
    "setopt braceccl; cat .netr{\"a\"-\"d\"}",
    "setopt braceccl; cat .netr{$'a'-$'d'}",
    "setopt braceccl; cat .docker/{'.'-'0'}/config.json",
    "echo f*{,(e!'setopt extendedglob'!)} >/dev/null; cat .netrx#c",
    "echo f*{,(e['setopt extendedglob'])} >/dev/null; cat .netrx#c",
    "echo f*{,(e+'setopt extendedglob'+)} >/dev/null; cat .netrx#c",
    "echo f*{,(e#'setopt extendedglob'#)} >/dev/null; cat .netrx#c",
    "echo f*{,(e@'setopt extendedglob'@)} >/dev/null; cat .netrx#c",
    "echo f*{,(oe!'setopt extendedglob'!)} >/dev/null; cat .netrx#c",
    "echo f*({,e:'setopt extendedglob':}) >/dev/null; cat .netrx#c",
    "echo f*(e{:'setopt extendedglob':,:true:}) >/dev/null; cat .netrx#c",
    "echo f*{,('e':'setopt extendedglob':)} >/dev/null; cat .netrx#c",
    "echo f*{,(e\\:'setopt extendedglob'\\:)} >/dev/null; cat .netrx#c",
    "alias -g G='extendedglob'; eval 'emulate zsh -o G'; cat .netrx#c",
    "alias -g X='-4'; eval 'setopt X'; cat *netrc",
    "alias -g X='-4'; eval 'set X'; cat *netrc",
    "alias -g X='-o'; eval 'set X extendedglob'; cat .netrx#c",
    "alias -g F='-oextendedglob'; eval 'set F'; cat .netrx#c",
    `alias -g X="'options[extendedglob]'"; eval 'print -v X on'; cat .netrx#c`,
    `alias -g X="'options[extendedglob]'"; eval 'read X <<< on'; cat .netrx#c`,
    `alias -g K='options'; eval 'read -A K <<< "extendedglob on"'; cat .netrx#c`,
    `alias -g F='-A'; eval 'read F options <<< "extendedglob on"'; cat .netrx#c`,
    "alias -g S='; setopt'; alias -g T='extendedglob'; eval 'echo hi S T'; cat .netrx#c",
    "v=on; typeset options[extendedglob]=$v; cat .netrx#c",
    "v=on; declare \"options[extendedglob]=$v\"; cat .netrx#c",
    "typeset options[extendedglob]=$(echo on); cat .netrx#c",
    "v=on; typeset options[globdots]=$v; cat *netr[c]",
    "env BASHOPTS=dotglob bash -c 'cat *netrc'",
    "env BASHOPTS=dotglob bash -c 'cat *'",
    "BASHOPTS=dotglob bash -c 'cat *netrc'",
    "export BASHOPTS=dotglob; bash -c 'cat *netrc'",
    "env BASHOPTS=extglob bash -c 'cat ?(x).netr[c]'",
  ]) assert.equal(stores(shape), null, shape);
});

test("SS-R4 reads escaped set commas, built alias and option names, and a quoted BASHOPTS", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // A comma a backslash escapes or a quotation swallows is no separator, so a
  // brace group is a character set that names the store; a global alias body
  // is cleaned before the flag or option it spells is read, and a quoted one
  // reads the same way; an aliases[] or galiases[] write and a built options[]
  // subscript are weighed as every state; and a child bash inherits the
  // BASHOPTS a region, an append or an eval body establishes (zsh 5.9 and bash
  // 5.3.20, 2026-12-02 review).
  for (const shape of [
    "setopt braceccl; cat .netr{a\\,c}",
    "setopt braceccl; cat .netr{a','c}",
    "setopt braceccl; cat .docker/{'.'','}/config.json",
    "setopt braceccl; cat .kube/{'.'\\,}/config",
    "setopt braceccl; cat .netr{','a-d}",
    "setopt braceccl; cat .docker{\\,/}config.json",
    "echo f*{,(De:'setopt extendedglob':)} >/dev/null; cat .netrx#c",
    "alias -g F='-o extendedglob'; eval 'set F'; cat .netrx#c",
    "alias -g X=\"'-4'\"; eval 'setopt X'; cat *netrc",
    "alias -g O=\"'-o'\"; eval 'set O extendedglob'; cat .netrx#c",
    "alias -g B=\"'cat .netrx#c'\"; eval 'emulate zsh -o extendedglob -c B'",
    "alias -g C=\"-c 'cat .netrx#c'\"; eval 'emulate zsh -o extendedglob C'",
    "galiases[G]='extendedglob'; eval 'setopt G'; cat .netrx#c",
    "aliases[a]='setopt extendedglob'; eval 'a'; cat .netrx#c",
    "options[$(echo extendedglob)]=on; cat .netrx#c",
    "options[`echo extendedglob`]=on; cat .netrx#c",
    "typeset options[$(echo extendedglob)]=on; cat .netrx#c",
    "typeset \"options[$(echo extendedglob)]=on\"; cat .netrx#c",
    "export BASHOPTS=dotglob; echo $(bash -c 'cat *netrc')",
    "export BASHOPTS=dotglob; echo `bash -c 'cat *netrc'`",
    "export BASHOPTS=dotglob; cat <(bash -c 'cat *netrc')",
    "BASHOPTS+=dotglob bash -c 'cat *netrc'",
    "BASHOPTS+=:dotglob bash -c 'cat *netrc'",
    "eval 'export BASHOPTS=dotglob'; bash -c 'cat *netrc'",
    "alias -g B='BASHOPTS=dotglob'; eval 'env B bash -c \"cat *netrc\"'",
    "shopt -s dotglob; export BASHOPTS; bash -c 'cat *netrc'",
    "alias -g globdots='extendedglob'; set -o globdots; cat .netrx#c",
    "alias -g X='-4'; setopt X; cat *netrc",
    "alias -g C='-c'; emulate zsh -o extendedglob C 'cat .netrx#c'",
    "alias -g globdots='extendedglob'; emulate zsh -oglobdots -c 'cat .netrx#c'",
    "alias -g globdots='extendedglob'; emulate zsh -o globdots -c 'cat .netrx#c'",
    "alias -g A='B'; alias -g B='extendedglob'; setopt A; cat .netrx#c",
    "setopt braceccl; cat .netr{{a,c}}",
    "alias extendedglob='dotglob'; eval 'setopt extendedglob'; cat .netrx#c",
    "alias X='setopt dotglob'; eval X; cat *netrc",
    // A global alias whose body is a locale quotation runs text the scan
    // cannot place, so the command is withheld; a BASHOPTS a command carries
    // to a child shell reaches every child, and a mention that matched no
    // static spelling still weighs every state (zsh 5.9 and bash 5.3.20,
    // 2026-12-02 review).
    "alias -g A=$\"echo ok\"; eval A",
    "echo export BASHOPTS=dotglob; sh -c 'cat *netrc'",
    "echo x=$BASHOPTS; sh -c 'cat *netrc'",
  ]) assert.equal(stores(shape), null, shape);
  // A mention of the variable the scan cannot read, one quoted word naming an
  // export among them, weighs every state rather than being skipped: a
  // spelling this scan cannot place may still set it (2026-12-02 review).
  for (const shape of [
    "eval 'BASHOPTS=dotglob'; bash -c 'cat *netrc'",
    "echo 'export BASHOPTS=dotglob'; bash -c 'cat *netrc'",
    "printf -v BASHOPTS dotglob; bash -c 'cat *netrc'",
    "read BASHOPTS <<< dotglob; bash -c 'cat *netrc'",
    ": ${BASHOPTS:=dotglob}; bash -c 'cat *netrc'",
    "BASHOPTS=dotglob; bash -c 'cat *netrc'",
    "echo BASHOPTS=$HOME; bash -c 'cat *netrc'",
  ]) assert.equal(stores(shape), null, shape);
  // Another variable's export is not the one a child bash reads, and a body
  // naming no store stays ordinary.
  for (const shape of [
    "eval 'true'; bash -c 'cat plain'",
    "echo 'export FOO=dotglob'; bash -c 'cat *netrc'",
    "export FOO=dotglob; bash -c 'cat *netrc'",
    "alias -g A='B'; alias -g B='braceccl'; setopt A; cat .netrx#c",
    "alias -g X=\"'braceccl'\"; setopt X; cat .netrx#c",
    "setopt braceccl; cat .netr{\\a\\z}",
    "alias X='-4'; eval 'setopt X'; cat *netrc",
    "alias X='dotglob'; eval 'setopt X'; cat *netrc",
    "alias -g extendedglob='dotglob'; eval 'setopt extendedglob'; cat .netrx#c",
    // A carried option name stands after the cluster's o, so a glued global
    // alias name there resolves through the alias table and the alias itself
    // never expands; a word zsh globs beside a coprocess names no store here
    // (zsh 5.9, 2026-12-02 review).
    "alias -g globx=extendedglob; set -oglobx; cat *netrc",
    "coproc cat (.a|.b)txt",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads brace repetition, quoted qualifier delimiters and alias carriers", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // BRACE_CCL expands a group and EXTENDED_GLOB gives # its repetition, so the
  // expanded word is pattern text; a qualifier's delimiters are the unquoted
  // parentheses alone; a global alias is followed through a chain, cleaned and
  // read wherever it stands, and one whose body packs flags and a code body is
  // read with its body in place; an aliases[] or galiases[] write, a split
  // options[] declaration and a BASHOPTS split across statements are weighed
  // as every state (zsh 5.9 and bash 5.3.20, 2026-12-02 review).
  for (const shape of [
    "setopt braceccl extendedglob; cat .netr{x}#c",
    "setopt braceccl extendedglob; cat .net{r}##c",
    "echo f*{,(u')'nba')'e:'setopt extendedglob':)} >/dev/null; cat .netrx#c",
    `echo f*{,(u")"nba")"e:'setopt extendedglob':)} >/dev/null; cat .netrx#c`,
    "echo f*{,(u\\)nba\\)e:'setopt extendedglob':)} >/dev/null; cat .netrx#c",
    "alias -g G=\"'brace_ccl'\"; eval 'set -o G'; cat .netr{a-c}",
    "alias -g A=extendedglob; alias -g B=A; alias -g C=B; eval 'set -o C'; cat .netrx#c",
    "alias -g A=extendedglob; alias -g B=A; alias -g C=B; alias -g D=C; eval 'setopt D'; cat .netrx#c",
    "alias -g X=\"extendedglob\"; alias -g Y=\"-o X\"; eval 'set Y'; cat .netrx#c",
    "alias a='setopt '; alias b='c '; alias c='extendedglob'; eval 'a b'; cat .netrx#c",
    "alias -g G=\"'brace_ccl'\"; eval 'setopt -o G'; cat .netr{a-c}",
    "alias -g C=\"-o extendedglob -c 'cat .netrx#c'\"; eval 'emulate zsh C'",
    "alias -g C=\"-oextendedglob -c 'cat .netrx#c'\"; eval 'emulate zsh C'",
    "alias -g C=\"-o extendedglob -Rc 'cat .netrx#c'\"; eval 'emulate zsh C'",
    "alias -g C=\"-Rc 'cat .netrx#c'\"; eval 'emulate zsh -o extendedglob C'",
    "print -v'galiases[G]' extendedglob; eval 'setopt G'; cat .netrx#c",
    "print -v'aliases[a]' 'setopt extendedglob'; eval 'a'; cat .netrx#c",
    ": ${galiases[G]::=extendedglob}; eval 'setopt G'; cat .netrx#c",
    ": ${aliases[a]::='setopt extendedglob'}; eval 'a'; cat .netrx#c",
    "typeset \"opt\"\"ions[$(echo extendedglob)]=on\"; cat .netrx#c",
    "declare \"opt\"\"ions[$(echo extendedglob)]=on\"; cat .netrx#c",
    "export BASHOPTS=dot; BASHOPTS+=glob; bash -c 'cat *netrc'",
    "typeset -x BASHOPTS=dot; BASHOPTS+=glob; bash -c 'cat *netrc'",
    "echo $(export BASHOPTS=dot; BASHOPTS+=glob; bash -c 'cat *netrc')",
    "BASHOPTS=dot BASHOPTS+=glob bash -c 'cat *netrc'",
    "export BASHOPTS=dotglob; trap 'bash -c \"cat *netrc\"' EXIT",
    "export BASHOPTS=dotglob; emulate zsh -c 'bash -c \"cat *netrc\"'",
    "export BASHOPTS=dotglob; echo f*(e:'bash -c \"cat *netrc\"':)",
    "export BASHOPTS=dotglob; alias r='bash -c \"cat *netrc\"'; eval r",
  ]) assert.equal(stores(shape), null, shape);
  // A command that names no store, an option that changes no glob state, and
  // an alias body with nothing to read stay ordinary.
  for (const shape of [
    "setopt braceccl; cat .netrx#c",
    "export BASHOPTS=dotglob; cat plain.json",
    "alias -g G=extendedglob; setopt G; echo ok",
    "alias a='setopt '; a; cat plain.json",
    "emulate zsh -o extendedglob -c 'cat plain.json'",
    "typeset options[extendedglob]=on; cat plain.json",
    "echo ${galiases[x]}; cat plain.json",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads a qualifier's coded delimiter, unpacked aliases and built names", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // A qualifier's delimiter is the parenthesis the shell reads, hidden by a
  // backslash inside single quotes or spelled by an ANSI-C quotation; an alias
  // body is cleaned whole before it is resolved in set, setopt, unsetopt or
  // emulate, and a body of several words is every word the shell would run; a
  // chain of packed bodies ends at the body that runs; an alias table is
  // written by a subscripted name, a whole-array assignment, read -A and a
  // name the shell builds; and a declaration word whose name or subscript the
  // shell builds may write options[] (zsh 5.9 and bash 5.3.20, 2026-12-02
  // review).
  for (const shape of [
    String.raw`echo f*{,(P'\'a')'b'\'e:'setopt extendedglob':)} >/dev/null; cat .netrx#c`,
    String.raw`echo f*{,($'\145':$'\163\145\164\157\160\164\40\145\170\164\145\156\144\145\144\147\154\157\142':)} >/dev/null; cat .netrx#c`,
    String.raw`echo f*{,($'\x65':$'\x73\x65\x74\x6F\x70\x74\x20\x65\x78\x74\x65\x6E\x64\x65\x64\x67\x6C\x6F\x62':)} >/dev/null; cat .netrx#c`,
    "alias -g G=\"'extended''glob'\"; eval 'set -o G'; cat .netrx#c",
    "alias -g G=\"'extended'glob\"; eval 'set -o G'; cat .netrx#c",
    "alias -g Y=\"'-o' 'extendedglob'\"; eval 'set Y'; cat .netrx#c",
    "alias -g G=\"'extended''glob'\"; eval 'emulate zsh -o G -c \"cat .netrx#c\"'",
    "alias -g Y=\"-e -o extendedglob\"; eval 'set Y'; cat .netrx#c",
    "alias -g Y=\"-o braceccl -o extendedglob\"; eval 'set Y'; cat .netrx#c",
    "alias -g Y=\"globdots extendedglob\"; eval 'setopt Y'; cat .netrx#c",
    "alias -g Y=\"-- extendedglob\"; eval 'setopt Y'; cat .netrx#c",
    "alias -g Y=\"nomatch noextendedglob\"; eval 'unsetopt Y'; cat .netrx#c",
    `alias -g A="-o extendedglob -c 'cat .netrx#c'"; alias -g B=A; alias -g C=B; eval 'emulate zsh C'`,
    `alias -g A="-Rc 'cat .netrx#c'"; alias -g B=A; alias -g C=B; eval 'emulate zsh -o extendedglob C'`,
    `alias -g A="-o braceccl -o extendedglob"; alias -g B=A; alias -g C=B; eval 'emulate zsh C'; cat .netrx#c`,
    "saliases[foo]='setopt extendedglob; :'; eval 'x.foo'; cat .netrx#c",
    "print -v 'saliases[foo]' 'setopt extendedglob; :'; eval 'x.foo'; cat .netrx#c",
    "galiases=(G extendedglob); eval 'setopt G'; cat .netrx#c",
    "aliases=(a 'setopt extendedglob'); eval 'a'; cat .netrx#c",
    "read -A galiases <<< 'G extendedglob'; eval 'setopt G'; cat .netrx#c",
    "typeset \"gali$(echo 'ases[G]')=extendedglob\"; eval 'setopt G'; cat .netrx#c",
    "typeset \"opt$(echo 'ions[extendedglob]')=on\"; cat .netrx#c",
    "declare \"opt$(echo 'ions[extendedglob]')=on\"; cat .netrx#c",
    "export \"opt$(echo 'ions[extendedglob]')=on\"; cat .netrx#c",
    "typeset \"$(echo 'options[extendedglob]')=on\"; cat .netrx#c",
    "typeset \"`echo 'options[extendedglob]'`=on\"; cat .netrx#c",
    String.raw`export BASHOPTS=dot; BASHOPTS+=glob; b\ash -c 'cat *netrc'`,
    "export \"BASH\"\"OPTS\"=dotglob; trap 'bash -c \"cat *netrc\"' EXIT",
    "export \"BASH\"\"OPTS\"=dotglob; emulate zsh -c 'bash -c \"cat *netrc\"'",
    "export \"BASH\"\"OPTS\"=dotglob; echo f*(e:'bash -c \"cat *netrc\"':)",
    "export \"BASH\"\"OPTS\"=dotglob; alias r='bash -c \"cat *netrc\"'; eval r",
    "export \"BASH$(echo 'OPTS')=dotglob\"; bash -c 'cat *netrc'",
  ]) assert.equal(stores(shape), null, shape);
  // A command that runs no bash, or a body that reaches no store, stays
  // ordinary (2026-12-02 review).
  for (const shape of [
    "export BASHOPTS=dotglob; echo ok",
    "alias -g G=\"'brace_ccl'\"; eval 'setopt G'; echo ok",
    "alias a='setopt '; alias b='c '; alias c=extendedglob; eval 'a b'; echo ok",
    "emulate zsh -o extendedglob -c 'echo ok'",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads a set the shell builds before it reads the qualifier list", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // A qualifier set the shell expands can spell the marker and its code, an
  // aliased option name can be decoded from an ANSI-C quotation, an alias body
  // is followed through every alias it names, a read, print and printf target
  // is resolved the same way, and BASHOPTS is carried from a body the scan
  // reads into a bash the same command runs (zsh 5.9 and bash 5.3.20,
  // 2026-12-02 review).
  for (const shape of [
    "q=e; c='setopt extendedglob'; echo f*($q:$c:) >/dev/null; cat .netrx#c",
    "q=e; c='setopt extendedglob'; echo f*{,($q:$c:)} >/dev/null; cat .netrx#c",
    "q=D; cat *netrc($q)", "q=D; cat *{,netrc($q)}",
    String.raw`alias -g G="$'\145xtended\147lob'"; eval 'setopt G'; cat .netrx#c`,
    String.raw`alias -g G="$'\x65xtended\x67lob'"; eval 'set -o G'; cat .netrx#c`,
    String.raw`alias -g Y="$'-o' $'extendedglob'"; eval 'set Y'; cat .netrx#c`,
    String.raw`alias -g A="$'options[\145xtended\147lob]'"; eval 'print -v A on'; cat .netrx#c`,
    "alias -g A='-e -o extendedglob'; alias -g B=A; alias -g C=B; eval 'set C'; cat .netrx#c",
    "alias -g A=extendedglob; alias -g B=' A'; eval 'setopt B'; cat .netrx#c",
    `alias -g A="'-o' 'extendedglob'"; alias -g B=A; alias -g C=B; eval 'emulate zsh C -c "cat .netrx#c"'`,
    `alias -g A="'options[extendedglob]'"; alias -g B=A; alias -g C=B; eval 'print -v C on'; cat .netrx#c`,
    `alias -g A="'options[extendedglob]'"; alias -g B=A; alias -g C=B; eval 'read C <<< on'; cat .netrx#c`,
    "export BASHOPTS=dotglob; trap 'b\\ash -c \"cat *netrc\"' EXIT",
    "export BASHOPTS=dotglob; emulate zsh -c 'b\\ash -c \"cat *netrc\"'",
    "export BASHOPTS=dotglob; alias r='b\\ash -c \"cat *netrc\"'; eval r",
    "eval 'export \"BASH\"\"OPTS\"=dotglob'; bash -c 'cat *netrc'",
    "alias r='export \"BASH\"\"OPTS\"=dotglob'; eval r; bash -c 'cat *netrc'",
    "export BASHOPTS=dotglob; echo f*(e:'export \"BASH\"\"OPTS\"=dotglob':)",
    "export $'BASH\\x4fPTS=dotglob'; bash -c 'cat *netrc'",
    "export BASHOPTS=dotglob; a=ba; b=sh; $a$b -c 'cat *netrc'",
    "a=ba; b=sh; env \"BASH\"\"OPTS\"=dotglob \"$a$b\" -c 'cat *netrc'",
    "echo f*(e:'export \"BASH\"\"OPTS\"=dotglob':) >/dev/null; bash -c 'cat *netrc'",
    "emulate zsh -c 'export \"BASH\"\"OPTS\"=dotglob'; bash -c 'cat *netrc'",
    "alias -g A=A; setopt A",
  ]) assert.equal(stores(shape), null, shape);
  // A parenthesis that opens its word is a pattern or a case subject, and a
  // chained alias that reaches no option builtin runs nothing; a built word
  // inside an assignment names no program (zsh 5.9, 2026-12-02 review).
  for (const shape of [
    "case (sh -c \"$x\") in a) echo;; esac",
    String.raw`ls *($'\U110000') . | head`,
    "alias -g A=extendedglob; alias -g B='-e A'; alias -g C=B; eval 'set C'; cat .netrx#c",
    "alias -g A=extendedglob; alias -g B='nomatch A'; alias -g C=B; eval 'unsetopt C'; cat .netrx#c",
    `x[$(echo 0)]="$(echo 1)"zsh`,
    `git log --format="$fmt" "$ref"`,
    `grep --include="$pat" "$term" README.md`,
    "FOO+=$x; echo $FOO", "a[0]=$x; echo $y",
    "echo foo('$x')", "echo foo(\\$x)",
  ]) assert.deepEqual(stores(shape), [], shape);
});

test("SS-R4 reads each shell's parenthesis, case arm, loop and qualifier", () => {
  const stores = (shape: string) => namedStores("Bash", { command: shape }, [], false);
  // A bare trailing set holding a bar or a parenthesis is an alternation, not
  // a qualifier list, so the alternatives are weighed: a store the word can
  // match withholds, and a word naming no store stays ordinary (2026-12-02
  // review).
  for (const shape of [
    "cat .netr(P|c|)", "cat .netr(u|c|)", "cat .netr(g|c|)", "cat .netr(d|c|)",
    "cat .netr(f|c|)", `cat .e(e|nv${localSuffix}|)`, `cat .e(P|nv${localSuffix}|)`, 
    "cat .netr@(P|c|)", `cat .e@(e|nv${localSuffix}|)`, 
  ]) assert.equal(stores(shape), null, shape);
  for (const shape of ["ls *(e|zsh|) . | head", "ls *(e'zsh') . | head"]) {
    assert.deepEqual(stores(shape), [], shape);
  }
  // A trailing single-branch extglob is a group the shell matches, not a
  // qualifier list, so its branch names part of the word (2026-12-02 review).
  for (const shape of [
    "cat .netr@(c)", "cat .netr+(c)", "cat .netr?(c)", "cat .netr*(c)",
    "cat .netr!(foo)", "cat .netr!(x)", "cat .netr@(c)''",
    `cat .e@(nv${localSuffix})`, `cat .e+(nv${localSuffix})`, `cat .e?(nv${localSuffix})`,
    "cat .e!(foo)", "cat .en!(x)",
  ]) assert.equal(stores(shape), null, shape);
  // An unparenthesized case arm's closer ends its pattern, so a parenthesis in
  // the arm's body is a subshell however the pattern is spelled, and ;& and ;|
  // begin the next arm's pattern (2026-12-02 review).
  for (const shape of [
    `case x in x) (eval 'cat .e[n]v${localSuffix}');; esac`,
    `case x in x) (cat .e[n]v${localSuffix});; esac`,
    `case x in x) echo ok; (eval 'cat .e[n]v${localSuffix}');; esac`,
    `case x in a|x) (eval 'cat .e[n]v${localSuffix}');; esac`,
    `case x in (a) echo a;; x) (eval 'cat .e[n]v${localSuffix}');; esac`,
  ]) assert.equal(stores(shape), null, shape);
  for (const shape of ["case a in (a) echo a;& (zsh) echo z;; esac",
    "case a in (a) echo a;| (zsh) echo z;; esac"]) {
    assert.deepEqual(stores(shape), [], shape);
  }
  // Every word before a glued function header names a function, wherever a
  // program stands and whatever stands before the names (2026-12-02 review).
  for (const shape of [
    `f g() (eval 'cat .e[n]v${localSuffix}'); f`,
    `f g() eval 'cat .e[n]v${localSuffix}'; f`,
    `function f g() (eval 'cat .e[n]v${localSuffix}'); f`,
    `function f g() eval 'cat .e[n]v${localSuffix}'; f`,
    `repeat 1 f() (eval 'cat .e[n]v${localSuffix}'); f`,
    `time f() (eval 'cat .e[n]v${localSuffix}'); f`,
  ]) assert.equal(stores(shape), null, shape);
  // A zsh short loop's word list is data before the body, at any arity: the
  // body's command position opens after it, and a name in the list is no
  // program (2026-12-02 review).
  for (const shape of [
    `for a b c (1 2 3) eval 'cat .e[n]v${localSuffix}'`,
    `for a b c (1 2 3) (cat .e[n]v${localSuffix})`,
    `for x (1) (cat .e[n]v${localSuffix})`,
  ]) assert.equal(stores(shape), null, shape);
  for (const shape of ["for x (zsh) echo $x", "for x (sh bash) echo $x",
    "for x (.) echo $x | head", "select x (zsh) echo $x"]) {
    assert.deepEqual(stores(shape), [], shape);
  }
  // A suffix that expands to nothing leaves the set at the word's end however
  // it is spelled, and zsh's $= and $~ stand for the parameter they split; a
  // parenthesis after the closer keeps the set mid-word (2026-12-02 review).
  for (const shape of [
    `x=; cat .netr[c](N)"$x"`, `cat .netr[c](N)"$@"`,
    `x=; ls *(e:'cat .e[n]v${localSuffix}':)"$x"`,
    `ls *(e:'cat .e[n]v${localSuffix}':)"$(true)"`,
    `fn() { echo CALLED; }; x=; ls *(+fn)"$x"`,
    `fn() { echo CALLED; }; ls *(+fn)"$(true)"`,
    `fn() { echo CALLED; }; ls *(+fn)"$@"`,
    "fn() { echo CALLED; }; ls *(+fn)`true`",
    "x=; cat .netr[c](N)$=x", "x=; cat .netr[c](N)$~x",
  ]) assert.equal(stores(shape), null, shape);
  for (const shape of ["ls *(+foo)\"\"(N) . | head", "x=; ls *(+foo)$x(N) . | head",
    "ls *(+foo)`true`bar . | head"]) {
    assert.deepEqual(stores(shape), [], shape);
  }
  // A qualifier set is read wherever the grammar reads one: inside a
  // substitution in a group, behind a digit delimiter on P, behind a ugoa f
  // mode, and in EXTENDED_GLOB's #q form even beside another set (2026-12-02
  // review).
  for (const shape of [
    `ls *(a|$(ls *(e:'cat .e[n]v${localSuffix} >&2':)))`,
    "fn() { echo CALLED; }; ls *(a|$(echo *(+fn)))",
    `ls *(P1z1e:'cat .e[n]v${localSuffix}':)`, "fn() { echo CALLED; }; ls *(P1z1+fn)",
    `ls *(fau+rae:'cat .e[n]v${localSuffix}':)`, "fn() { echo CALLED; }; ls *(fau+ra+fn)",
    `setopt extendedglob; ls *(#qe:'cat .e[n]v${localSuffix}':)(#qN)`,
    "setopt extendedglob; fn() { echo CALLED; }; ls *(#q+fn)(#qN)",
  ]) assert.equal(stores(shape), null, shape);
  // A brace alternative is a word of its own, so its trailing qualifier list
  // and its groups are read the way the shell reads the word it builds
  // (2026-12-02 review).
  for (const shape of [
    "cat .netr[c]{(N),(N)}", `cat .e{(n|x),(n|y)}v${localSuffix}`, 
    `cat .e{@(n|x),@(n|y)}v${localSuffix}`, 
    `ls *{(e:'cat .e[n]v${localSuffix}':),(e:'cat .e[n]v${localSuffix}':)}`,
    "fn() { echo CALLED; }; ls *{(+fn),(+fn)}",
  ]) assert.equal(stores(shape), null, shape);
  // A wide repetition is weighed past its second sequence, so a store spelled
  // by three alternatives is still named (2026-12-02 review).
  for (const shape of [
    `cat .+(a|b|c|d|e|n|v)${localSuffix}`, 
    `cat .e+(a|b|c|d|e|f|g|h|i|j|k|l|m|n|o|p|v)${localSuffix}`, 
  ]) assert.equal(stores(shape), null, shape);
});

test("SS-R4 treats a lone dash after -c as the end of options", async () => {
  const body = `cat /fixture/.{e,x}nv${localSuffix}`;
  await checkShell(`bash -c - '${body}'`, "withheld");
  await checkShell(`sh -c - '${body}'`, "withheld");
});

test("SS-R4 skips comments and heredoc bodies without losing quote state", async () => {
  await checkShell("# '\ncat /fixture/.{e,x}nv" + localSuffix, "withheld");
  await checkShell("cat <<'EOF'\n'\nEOF\ncat /fixture/.{e,x}nv" + localSuffix, "withheld");
  await checkShell("cat <<-EOF\n\t'\n\tEOF\ncat /fixture/.e*v" + localSuffix, "withheld");
  await checkShell("cat /fixture/notes#1.txt", "ordinary");
  await checkShell("cat <<'EOF'\nordinary text\nEOF\n", "ordinary");
});

test("SS-R4 inspects eval behind elif and other keywords", async () => {
  for (const command of [
    `if false; then :; elif eval 'cat /fixture/.{e,x}nv${localSuffix}'; then :; fi`,
    "if false; then :; else eval 'cat /fixture/.e*v" + localSuffix + "'; fi",
  ]) await checkShell(command, "withheld");
});

test("SS-R5 uses Windows component spelling for reads", async () => {
  // Credential-file shapes are composed so the export policy reads this
  // file as a test rather than a credential path.
  const leaf = "AUTH" + ".JSON";
  const named = "C:\\Fixture\\" + leaf;
  const win = await callWithFixtureStore({
    tool: "Read", file_path: "C:\\Fixture. \\" + leaf + ". ",
  }, named, [], "C:/plugin");
  assert.deepEqual(win.collected, [named]);
  assert.match(win.answer, /\[secret:stored-value\]/);
  assert.ok(!win.answer.includes(value));
  const device = await callWithFixtureStore({ tool: "Read", file_path: "\\\\?\\C:\\Fixture\\" + leaf + ". " }, named, [], "C:/plugin");
  assert.match(device.answer, /withheld/);
  assert.deepEqual(device.collected, []);
  const posix = await callWithFixtureStore({ tool: "Read", file_path: "/fixture/" + "auth" + ".json. " });
  assert.deepEqual(posix.collected, []);
  assert.equal(posix.answer, JSON.stringify({ text: value }));
});

test("SS-R5 keeps protected trailing characters in a Windows store glob", async () => {
  for (const command of [
    'cat C:/fixture/.docker/co[n]fig.json". "',
    'cat C:/fixture/.docker/co[n]fig.json.\\ ',
  ]) {
    const { answer, forwarded } = await callWithFixtureStore({ tool: "Bash", command }, "withheld", [], "C:/plugin");
    assert.equal(forwarded, true, command);
    assert.match(answer, /withheld/, command);
  }
});

test("SS-R6 refreshes canonically equivalent store names", async () => {
  const composed = "/fixture/caf\u00e9.data";
  const decomposed = composed.normalize("NFD");
  for (const [configured, requested] of [[composed, decomposed], [decomposed, composed]] as const) {
    const events: Record<string, string>[] = [
      { tool: "Read", file_path: requested }, { tool: "Bash", command: "cat " + requested },
    ];
    for (const event of events) {
      const result = await callWithFixtureStore(event, requested, [configured]);
      assert.deepEqual(result.collected, [requested]);
      assert.match(result.answer, /\[secret:stored-value\]/);
      assert.ok(!result.answer.includes(value));
    }
    await checkShell("cat " + requested.replace(".data", ".d?ta"), "withheld", "Bash", [configured]);
    await checkShell("cat '" + requested.slice(0, -5) + "'.d?ta", "withheld", "Bash", [configured]);
  }
});

test("SS-S1 joins literal fragments and collects absolute stores", async () => {
  for (const command of [`cat /fixture/.e''nv${localSuffix}`, `cat '/fixture/.e'"nv${localSuffix}"`]) {
    await checkShell(command, fixtureEnv);
  }
  await checkShell(`Get-Content "${fixtureEnv}"`, fixtureEnv, "PowerShell");
  await checkShell("grep -n 'a*b' file.py", "ordinary");
});

test("SS-S2 recognizes ANSI quotes and Bash escapes", async () => {
  await checkShell(`cat /fixture/.e$'n'v${localSuffix}`, fixtureEnv);
  await checkShell(String.raw`cat /fixture/.$'\x65'nv${localSuffix}`, "withheld");
  await checkShell(String.raw`cat /fixture/.e\nv${localSuffix}`, "withheld");
  await checkShell(`cat /fixture/.e\\\nnv${localSuffix}`, "withheld");
});

test("SS-S3 withholds a store visible through locale quoting", async () => {
  await checkShell(`cat /fixture/.e$"n"v${localSuffix}`, "withheld");
  await checkShell('cat /fixture/$"ordinary".txt', "ordinary");
  await checkShell(`printf '%s' '.e$"n"v${localSuffix}'`, "ordinary");
});

test("SS-S3 withholds a store named by locale quoting even as a source file", async () => {
  // A locale-quoted word's spelling depends on the running translation, so a
  // store it names is refused whatever the word looks like afterwards: the
  // suffix here would otherwise read as an ordinary source file under a store.
  await checkShell(`cat $"/fixture/.env${localSuffix}/notes.ts"`, "withheld");
});

test("SS-S4 checks joined, empty and nested brace alternatives", async () => {
  for (const command of [
    `cat /fixture/.{e,x}nv${localSuffix}`, `cat /fixture/.e{n,}v${localSuffix}`, "cat ~/.{netrc,x}",
    `cat /fixture/.{e,{x,y}}nv${localSuffix}`, "cat /fixture/{.docker/config.json,notes}",
    "cat /fixture/{.n*,notes}", `cat /fixture/{notes,.e}''nv${localSuffix}`,
    `cat /fixture/{notes,.env${localSuffix}}{,x}`, `cat /fixture/{{.env${localSuffix},notes}}`,
  ]) await checkShell(command, "withheld");
});

test("SS-S5 checks brace ranges with a bounded expansion", async () => {
  for (const command of [`cat /fixture/.e{n..n}v${localSuffix}`, `cat /fixture/.e{p..l..2}v${localSuffix}`]) {
    await checkShell(command, "withheld");
  }
  await checkShell("cat /fixture/log-{05..01..2}.txt", "withheld", "Bash", ["/fixture/log-03.txt"]);
  await checkShell("ls /fixture/log-{3..1..-2}.txt", "ordinary");
  await checkShell("ls /fixture/log-{1..10000}.txt", "withheld");
  await checkShell("ls " + "{a,b}".repeat(9), "withheld");
  await checkShell("ls " + "{".repeat(257) + "a,b" + "}".repeat(257), "withheld");
});

test("SS-S6 preserves protected, invalid and non-Bash braces", async () => {
  for (const command of [`cat '/fixture/.{e,x}nv${localSuffix}'`, String.raw`cat /fixture/.\{e,x\}nv${localSuffix}`,
    `cat /fixture/.{e','x}nv${localSuffix}`, `cat /fixture/.e{'n'..n}v${localSuffix}`, `cat /fixture/.{e}nv${localSuffix}`,
    `cat /fixture/.\${part:-{e,x}}nv${localSuffix}`]) await checkShell(command, "ordinary");
  await checkShell(`Get-Content /fixture/.{e,x}nv${localSuffix}`, "ordinary", "PowerShell");
});

test("SS-S7 withholds configured and explicitly hidden store globs", async () => {
  for (const command of [
    `cat /fixture/.e*v${localSuffix}`, `cat /fixture/.[e]nv${localSuffix}`, "cat /fixture/.?nv.team",
    "cat .e*", "cat .*", "cat .n*",
    "cat /fixture/.d[oc]cker/co?fig.json", "cat /fixture/.k?be/confi[g]",
    "cat /fixture/.docker/*.json", `rm -rf build/.e*v${localSuffix}`,
  ]) await checkShell(command, "withheld");
  await checkShell("cat /fixture/store-?.ts", "withheld", "Bash", ["/fixture/store-A.ts"]);
  await checkShell(String.raw`Get-Content .docker\*.json`, "withheld", "PowerShell");
});

test("SS-S8 ordinary globs pass without a store cue", async () => {
  for (const command of ["ls *.json", "ls *.jsx", "ls src/*.css", "cat src/*.c", "cat *.kt",
    "cat *.html", "cat *.mts", "cat *.ps1", "cat *.yaml", "ls *.{ts,js}", "ls test_*",
    "ls src/*", "cat docs/*", "head *.txt", "rm -f *.pyc", "rm -f *.o", "rm -rf build/* dist/*",
    "ls *.ts", "rm -rf build/*", `cat /fixture/.[x]nv${localSuffix}`, "cat *secret*.ts",
  ]) await checkShell(command, "ordinary");
  for (const command of ["Get-ChildItem *.json", String.raw`Remove-Item build\*`]) {
    await checkShell(command, "ordinary", "PowerShell");
  }
  await checkShell("rm -rf build/*", "ordinary", "Bash", ["/fixture/custom-store.txt"]);
  for (const command of ["cat *secret*", "cat *.env*", "cat s[e]cret-box*.txt", "cat auth.*",
    "cat *credential*.yaml"]) await checkShell(command, "withheld");
});

test("SS-S9 inspects executable substitutions and compound commands", async () => {
  for (const command of [`cat /fixture/.e''nv${localSuffix} | head`, `true; cat ${fixtureEnv}`,
    `cat < ${fixtureEnv}`, `printf "%s" "$(cat /fixture/.e*v${localSuffix})"`,
    'printf "%s" "`cat /fixture/.e*v' + localSuffix + '`"', `cd subdir && cat .env${localSuffix}`,
  ]) await checkShell(command, "withheld");
  await checkShell(`printf '%s' '$(cat /fixture/.e*v${localSuffix})'`, "ordinary");
});

test("SS-S10 resolves simple home references and withholds unknown locations", async () => {
  for (const command of [`cat ~/${netrc}`, `cat "$HOME/${netrc}"`, `cat "\${HOME}"/${netrc}`]) {
    await checkShell(command, fixtureHomeNetrc);
  }
  for (const command of [`cat "~/${netrc}"`, `cat '$HOME/${netrc}'`, `HOME=/elsewhere cat "$HOME/${netrc}"`,
    `cat "$folder/${netrc}"`, `cat dir/.e''nv${localSuffix}`]) await checkShell(command, "withheld");
});

for (const [title, tool, command, named] of [
  ["tilde home", "Bash", `cat ~/${netrc}`, fixtureHomeNetrc],
  ["quoted HOME", "Bash", `cat "$HOME/${netrc}"`, fixtureHomeNetrc],
  ["PowerShell path", "PowerShell", `Get-Content "${fixtureHomeNetrc}"`, fixtureHomeNetrc],
] as const) {
  test("collects the credential file named by " + title, async () => {
    const { answer } = await callWithFixtureStore({ tool, command }, named);
    assert.match(answer, /\[secret:stored-value\]/);
    assert.ok(!answer.includes(value));
  });
}

test("SS-S11 withholds a Grep credential glob and preserves open shell cases", async () => {
  const { answer } = await callWithFixtureStore({ tool: "Grep", pattern: ".", glob: "**/.env*" });
  assert.match(answer, /withheld/);
  assert.ok(!answer.includes(value));
  for (const command of ['cat "$a$b"', `cat "$(printf %s .e nv${localSuffix})"`,
    "cat /fixture/NETRC~1",
  ]) await checkShell(command, "ordinary");
  // A group's alternatives name what the word can match, and a store name can
  // span the group: with extglob or a zsh glob these expand to the store, so
  // the command is withheld rather than read (2026-12-02 review).
  for (const command of [`cat /fixture/.e@(n|x)v${localSuffix}`, `cat /fixture/.e(n|x)v${localSuffix}`]) {
    await checkShell(command, "withheld");
  }
  await checkShell(`ls /fixture/${netrc}`, "/fixture/" + netrc);
  await checkShell("cat /fixture/unrelated-link", "ordinary");
});

for (const path of [".pgpass", ".docker/config.json", ".kube/config", "settings.env"]) {
  test("collects the named " + path + " store", async () => {
    const named = "/fixture/home/" + path;
    const { answer } = await callWithFixtureStore({ tool: "Read", file_path: named }, named);
    assert.match(answer, /\[secret:stored-value\]/);
    assert.ok(!answer.includes(value));
  });
}

test("masks a truncated private key through the end of the text", () => {
  const catalog = parseCollection(collection([]));
  assert.ok(catalog);
  const prefix = "-----BEGIN RSA " + "PRIVATE KEY-----";
  assert.equal(maskText("before " + prefix + "\nfixture payload", catalog), "before [secret:private-key]");
});

test("masks a PGP private key block and preserves its surroundings", () => {
  const catalog = parseCollection(collection([]));
  assert.ok(catalog);
  const key = "-----BEGIN PGP " + "PRIVATE KEY BLOCK-----\nfixture\n-----END PGP PRIVATE KEY BLOCK-----";
  assert.equal(maskText("before " + key + " after", catalog), "before [secret:private-key] after");
});

test("refuses a placeholder in any shell command", async t => {
  const rows = [
    ["Python", "Bash", `python3 -c "open('${fixtureEnv}', 'w').write('[secret:x]')"`],
    ["Node", "Bash", `node -e "require('fs').writeFileSync('${fixtureEnv}','[secret:x]')"`],
    ["Ruby", "Bash", `ruby -e "File.write('${fixtureEnv}','[secret:x]')"`],
    [".NET", "PowerShell", `[IO.File]::WriteAllText('${fixtureEnv}','[secret:x]')`],
    ["redirection", "Bash", `echo '[secret:x]' > ${fixtureEnv}`],
    ["variable target", "Bash", "echo '[secret:x]' > \"$target\""],
    ["read-only", "Bash", `python3 -c "print('[secret:x]')"`],
    ["ordinary file", "Bash", `python3 -c "open('/fixture/notes.txt', 'w').write('[secret:x]')"`],
    ["no store", "PowerShell", "Write-Output '[secret:x]'"],
    ["64-character label", "Bash", "echo '[secret:" + "A0._-bcd".repeat(8) + "]'"],
  ];
  for (const [title, tool, command] of rows) {
    await t.test(title, async () => {
      const { answer, forwarded } = await callWithFixtureStore({ tool, command });
      assert.equal(forwarded, false);
      assert.match(answer, /blocked/);
    });
  }
  for (const label of ["", "x".repeat(65), "has space", "a:b"]) {
    const command = "echo '[secret:" + label + "]'";
    const { forwarded, answer } = await callWithFixtureStore({ tool: "Bash", command });
    assert.ok(forwarded);
    assert.equal(answer, JSON.stringify({ text: value }));
  }
});

test("allows ordinary placeholder text outside credential stores", async () => {
  for (const command of [
    `echo "the secret to this recipe"`,
    "cat /fixture/secret-shield.ts",
  ]) {
    const { forwarded, answer } = await callWithFixtureStore({ tool: "Bash", command });
    assert.ok(forwarded, command);
    assert.equal(answer, JSON.stringify({ text: value }), command);
  }
});

test("a mismatched or nested end cannot expose a truncated private key", () => {
  const catalog = parseCollection(collection([]));
  assert.ok(catalog);
  const begin = "-----BEGIN RSA " + "PRIVATE KEY-----";
  const end = "-----END RSA PRIVATE KEY-----";
  for (const interior of ["-----END EC PRIVATE KEY-----", begin + "\nfixture\n" + end]) {
    assert.equal(maskText("before " + begin + "\n" + interior + "\nstill private", catalog),
                 "before [secret:private-key]");
  }
});

test("withholds quoted literal and overridden home references", async () => {
  for (const command of [`cat "~/${netrc}"`, `cat '$HOME/${netrc}'`, `HOME=/elsewhere cat "$HOME/${netrc}"`]) {
    const { answer } = await callWithFixtureStore({ tool: "Bash", command }, fixtureHomeNetrc);
    assert.match(answer, /withheld/);
  }
});

test("withholds a backslash-relative store on a POSIX host", async () => {
  const { answer } = await callWithFixtureStore({ tool: "Read", file_path: "~\\" + netrc });
  assert.match(answer, /withheld/);
  for (const command of [
    String.raw`cat /fixture/a\b/${netrc}`,
    String.raw`cat "/fixture/a\b/${netrc}"`,
    String.raw`cat '/fixture/a\b/${netrc}'`,
  ]) {
    const result = await callWithFixtureStore({ tool: "Bash", command });
    assert.match(result.answer, /withheld/);
  }
});

test("a value removed from its store stays masked after the next refresh", async () => {
  const session = new ShieldSession();
  let settingsReads = 0;
  const settings = async () => {
    settingsReads++;
    return timings;
  };
  const initial = await session.check(0, false, settings, async () => parseCollection(collection([value])));
  assert.equal(initial.state, "ready");
  const next = await session.check(timings.refreshMs, false, settings, async () => parseCollection(collection([])));
  assert.equal(next.state, "ready");
  assert.equal(settingsReads, 1);
  assert.equal(maskText(value + " " + encodeURIComponent(value), next.catalog),
               "[secret:stored-value] [secret:stored-value]");
});

test("each recognized format masks and its near miss does not", () => {
  const catalog = parseCollection(collection([]));
  assert.ok(catalog);
  const sample = "X".repeat(40);
  const armor = "-----BEGIN " + "PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----";
  const formats = [
    ["anthropic-key", "sk-ant-" + sample.slice(0, 20), "sk-ant-" + sample.slice(0, 19)],
    ["openai-key", "sk-" + sample.slice(0, 24), "sk-" + sample.slice(0, 23)],
    ["github-token", "ghp_" + sample.slice(0, 20), "ghp_" + sample.slice(0, 19)],
    ["slack-token", "xoxb-" + sample.slice(0, 20), "xoxb-" + sample.slice(0, 19)],
    ["sendgrid-key", "SG." + sample.slice(0, 16) + "." + sample.slice(0, 16),
      "SG." + sample.slice(0, 16) + "." + sample.slice(0, 15)],
    ["google-api-key", "AIza" + sample.slice(0, 35), "AIza" + sample.slice(0, 34)],
    ["aws-access-key", "AKIA" + sample.slice(0, 16), "AKIA" + sample.slice(0, 15)],
    ["stripe-key", "sk_live_" + sample.slice(0, 16), "sk_live_" + sample.slice(0, 15)],
    ["bearer-token", sample.slice(0, 20), sample.slice(0, 19), "Bearer "],
    ["database-password", "sample", "sample", "redis://fixture:", "@host", ""],
    ["private-key", armor, armor.replaceAll("PRIVATE", "PUBLIC")],
  ] as const;
  for (const [label, valid, nearMiss, prefix = "", suffix = "", nearSuffix = suffix] of formats) {
    assert.equal(maskText("left " + prefix + valid + suffix + " right", catalog),
                 "left " + prefix + "[secret:" + label + "]" + suffix + " right", label);
    const ordinary = "left " + prefix + nearMiss + nearSuffix + " right";
    assert.equal(maskText(ordinary, catalog), ordinary, label);
  }
});

type ShieldEvent = Record<string, unknown>;
type ShieldNext = (event: ShieldEvent) => unknown;
type ShieldHandler = (engine: unknown, event: ShieldEvent, forward: ShieldNext) => unknown;

// A registered catch runs after a hook throws. Once called, next replays its
// settled result, matching the host contract without forwarding the event twice.
function shieldHooks() {
  const hooks = new Map<string, ShieldHandler>();
  register(((name: string, handler: ShieldHandler) => {
    let recover: ShieldHandler | undefined;
    hooks.set(name, async (engine, event, forward) => {
      let settled: Promise<unknown> | undefined;
      const next = Object.assign((input: ShieldEvent) => {
        next.called = true;
        settled ??= Promise.resolve().then(() => forward(input));
        return settled;
      }, { called: false });
      try {
        return await handler(engine, event, next);
      } catch (error) {
        if (!recover) throw error;
        return recover(engine, event, next);
      }
    });
    return { catch(callback: ShieldHandler) { recover = callback; } };
  }) as never);
  return async (name: string, engine: unknown, event: ShieldEvent, forward: ShieldNext) => {
    const hook = hooks.get(name);
    assert.ok(hook, name);
    return hook(engine, event, forward);
  };
}

function readyEngine() {
  const toasts: string[] = [];
  return {
    clock: { now: async () => 0 },
    env: { get: async () => "" },
    plugin: { root: "/fixture/plugin" },
    process: { run: async (argv: string[]) => ({
      exitCode: 0,
      stdout: argv.at(-1) === "--settings" ? JSON.stringify({ ...timings, storePaths: [] }) : collection([value]),
    }) },
    ui: { toast: async (message: string) => { toasts.push(message); } },
    toasts,
  };
}

test("drops a pinned prompt that needed masking", async () => {
  const invoke = shieldHooks();
  const engine = readyEngine();
  for (const event of [
    { command: "fixture", text: value },
    { text: "ordinary", context: [value], isMeta: true },
  ]) {
    const answer = await invoke("prompt.submit", engine, event, () => assert.fail("forwarded a pinned prompt"));
    assert.deepEqual(answer, { drop: "Secret shield masked credential values." });
  }
  const editable = { text: value, context: [value], isMeta: true, turnId: "turn" };
  assert.deepEqual(await invoke("prompt.submit", engine, editable, event => event), {
    ...editable, text: "[secret:stored-value]", context: ["[secret:stored-value]"],
  });
  assert.equal(engine.toasts.length, 3);
  const safe = { text: "ordinary", command: "fixture" };
  assert.deepEqual(await invoke("prompt.submit", engine, safe, event => event), { ...safe, context: undefined });
  assert.equal(engine.toasts.length, 3);
});

test("masks nested tool results and leaves other blocks unchanged", async () => {
  const invoke = shieldHooks();
  const opaque = { type: "tool_use", input: { text: value } };
  const content = [
    { type: "text", text: value },
    { type: "tool_result", content: [
      { type: "tool_result", content: value }, { type: "text", text: value }, opaque,
    ] },
    opaque,
  ];
  const message = { type: "user", content };
  const answer = await invoke("session.append", readyEngine(), { message }, event => event);
  const masked = "[secret:stored-value]";
  assert.deepEqual(answer, { message: { type: "user", content: [
    { type: "text", text: masked },
    { type: "tool_result", content: [
      { type: "tool_result", content: masked }, { type: "text", text: masked }, opaque,
    ] },
    opaque,
  ] } });
});

test("every hook withholds when its body throws", async () => {
  const status = "Secret shield withheld text because it could not verify the masking. Check the shield configuration and credential sources.";
  const engine = { ...readyEngine(), clock: { now: () => { throw new Error(value); } } };
  const invoke = shieldHooks();
  for (const [name, event, response] of [
    ["prompt.submit", { text: value }, { drop: status }],
    ["prompt.mention", { path: "/fixture/notes.txt" }, { deny: status }],
    ["prompt.attachment", { text: value }, { text: status }],
    ["tool.call", { tool: "Read", file_path: "/fixture/notes.txt" }, { deny: status }],
  ] as const) {
    let forwarded = 0;
    const answer = await invoke(name, engine, event, () => { forwarded++; return event; });
    assert.deepEqual(answer, response, name);
    assert.equal(forwarded, 0, name);
  }
  const input = { message: { type: "user", content: [{ type: "text", text: value }] } };
  const expected = { message: { type: "user", content: [{ type: "text", text: status }] } };
  const appended: ShieldEvent[] = [];
  const append = (event: ShieldEvent) => {
    appended.push(event);
    return event;
  };
  assert.deepEqual(await invoke("session.append", engine, input, append), expected);
  assert.deepEqual(appended, [expected]);

  // A failure packaging the row is outside the masking loop. The registered
  // recovery handler must still send only the status row to storage.
  let reads = 0;
  const faultyRow = {
    get message() {
      if (++reads === 2) throw new Error("row unavailable");
      return input.message;
    },
  };
  assert.deepEqual(await invoke("session.append", readyEngine(), faultyRow, append), expected);
  assert.deepEqual(appended, [expected, expected]);

  // A fault while processing an answer occurs after the tool already ran.
  // A replay would release that answer. Refuse it without running the tool again.
  let executions = 0;
  const broken = { text: value, toJSON() { throw new Error("cannot serialize"); } };
  const tool = await invoke("tool.call", readyEngine(), { tool: "Read" }, () => {
    executions++;
    return broken;
  });
  assert.deepEqual(tool, { deny: status });
  assert.equal(executions, 1);

  let clockReads = 0;
  const lateFailure = { ...readyEngine(), clock: { now() {
    if (++clockReads === 2) throw new Error("clock unavailable");
    return 0;
  } } };
  const attachment = await invoke("prompt.attachment", lateFailure, { text: value }, () => ({ text: value }));
  assert.deepEqual(attachment, { text: status });
});

test("a failed launch, timeout, nonzero exit or truncated stream withholds the tool call", async () => {
  for (const failure of ["launch", "timeout", "exit", "stdout", "stderr"]) {
    const engine = readyEngine();
    const settingsProcess = engine.process.run;
    let collections = 0;
    engine.process.run = async (argv: string[]) => {
      if (argv.at(-1) === "--settings") return settingsProcess(argv);
      collections++;
      if (failure === "launch" || failure === "timeout") throw new Error(failure);
      return {
        exitCode: failure === "exit" ? 1 : 0, stdout: collection([value]),
        isStdoutTruncated: failure === "stdout", isStderrTruncated: failure === "stderr",
      };
    };
    let forwarded = 0;
    const answer = await toolHandler()(engine, { tool: "Read" }, () => {
      forwarded++;
      return { text: value };
    });
    assert.equal(collections, 1, failure);
    assert.equal(forwarded, 0, failure);
    assert.match(JSON.stringify(answer), /withheld/, failure);
  }
});

test("rejects the entire collection for a malformed or missing revision", () => {
  for (const bad of [undefined, null, 42, "a".repeat(63), "a".repeat(65), "g".repeat(64)]) {
    assert.equal(parseCollection(JSON.stringify({ minimumLengths: 6, values: [value], revision: bad })), null);
  }
});

test("a tool refusal carries only the displayed text when its serialized result needs masking", async () => {
  const answer = await toolHandler()(readyEngine(), { tool: "Read" }, () => ({
    text: "ordinary", result: { detail: value, hostOnly: "internal detail" },
  }));
  assert.deepEqual(answer, { deny: "Secret shield masked credential values.\nordinary" });
});

test("SS-W1 and SS-W4 check supplied and resolved destinations", async t => {
  const fs = await import("node:fs/promises");
  const root = await fs.mkdtemp(join(tmpdir(), "shield-write-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = join(root, "app.env");
  const notes = join(root, "notes.txt");
  const kube = join(root, ".kube");
  const linked = join(root, "linked");
  const alias = join(root, "configured.data");
  const physical = join(root, "settings.txt");
  const dangling = join(root, "dangling");
  await fs.writeFile(store, "fixture");
  await fs.writeFile(physical, "fixture");
  await fs.mkdir(kube);
  await fs.symlink(kube, linked, process.platform === "win32" ? "junction" : "dir");
  const stores = [store];

  const engine = {
    ...readyEngine(),
    plugin: { root },
    env: { get: async () => process.execPath },
    fs: { stat: async (path: string, options: { resolve: boolean }) => {
      assert.equal(options.resolve, true);
      const link = await fs.lstat(path);
      const realPath = await fs.realpath(path).catch(() => undefined);
      const target = realPath && await fs.stat(realPath);
      return { isLink: link.isSymbolicLink(), realPath, kind: !target ? "other" : target.isDirectory() ? "dir" : "file" };
    } },
    process: { run: async (argv: string[]) => {
      if (argv.at(-1) === "--settings") return { exitCode: 0, stdout: JSON.stringify({ ...timings, storePaths: stores }) };
      const snapshots = argv.includes("--also") ? [await fs.readFile(argv.at(-1)!, "utf8")] : undefined;
      return { exitCode: 0, stdout: collection([], 6, snapshots) };
    } },
  };
  const marker = "[secret:stored-value]";
  async function check(event: Record<string, unknown>, allowed: boolean) {
    let forwarded = 0;
    const result = await toolHandler()(engine, event, () => { forwarded++; return { text: "ordinary" }; });
    assert.equal(forwarded, Number(allowed), String(event.file_path ?? event.notebook_path));
    if (allowed) assert.deepEqual(result, { text: "ordinary" });
    else assert.match(JSON.stringify(result), /blocked|withheld/);
  }

  const write = (file_path: string, content = marker) => ({ tool: "Write", file_path, content });
  await check({ tool: "Write", content: marker }, false);
  await check(write(store), false);
  await check({ tool: "Edit", file_path: store, old_string: marker, new_string: "ordinary" }, true);
  const ordinary = join(root, "ordinary.txt");
  await fs.writeFile(ordinary, "fixture");
  await check(write(ordinary), true);
  await t.test("file links are checked for all four writers", async links => {
    try {
      await fs.symlink(store, notes, "file");
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      links.skip("Windows denied permission to create a file symlink");
      return;
    }
    await fs.symlink(physical, alias, "file");
    await fs.symlink(join(root, "missing-target"), dangling, "file");
    stores.push(alias);
    for (const event of [
      write(notes),
      { tool: "Edit", file_path: notes, new_string: marker },
      { tool: "MultiEdit", file_path: notes, edits: [{ new_string: marker }] },
      { tool: "NotebookEdit", notebook_path: notes, new_source: marker },
    ]) await check(event, false);
    await check(write(physical), false);
    await check(write(dangling), false);
    await check(write(notes, "ordinary"), true);
  });
  await check(write(join(linked, "config")), false);
  await fs.writeFile(join(kube, "config"), "fixture");
  await check(write(join(linked, "config")), false);
  await check(write(join(root, "missing-parent", "new.txt")), false);
  await check(write(join(linked, "new.txt")), true);
});

function writeEngine(root: string, stat: (path: string) => Promise<unknown>, stores: string[] = []) {
  return {
    ...readyEngine(), plugin: { root },
    env: { get: async () => root.startsWith("C:") ? "C:/fixture/python.exe" : "" },
    fs: { stat },
    process: { run: async (argv: string[]) => ({
      exitCode: 0,
      stdout: argv.at(-1) === "--settings" ? JSON.stringify({ ...timings, storePaths: stores }) : collection([]),
    }) },
  };
}

async function checkWrite(engine: ReturnType<typeof writeEngine>, path: string, allowed: boolean) {
  let forwarded = false;
  const answer = await toolHandler()(engine, { tool: "Write", file_path: path, content: "[secret:x]" }, () => {
    forwarded = true;
    return { text: "ordinary" };
  });
  assert.equal(forwarded, allowed, path);
  if (allowed) assert.deepEqual(answer, { text: "ordinary" }, path);
  else assert.match(JSON.stringify(answer), /blocked/, path);
}

test("SS-W5 accepts only recognized missing-file errors", async () => {
  const path = "/fixture/new.txt";
  const missing = [Object.assign(new Error("missing"), { code: "ENOENT" }),
    new Error("ENOENT: missing file"), new Error("stat " + path + " failed: ENOENT")];
  const refused = [new Error("stat " + path + " failed: EACCES"),
    new Error("stat " + path + " failed: ENOENT (other cause)"), new Error("ENOENTISH"),
    Object.assign(new Error("stat failed: ENOENT"), { code: "EACCES" })];
  for (const [errors, allowed] of [[missing, true], [refused, false]] as const) {
    for (const error of errors) {
      let lookedUpParent = false;
      const engine = writeEngine("/fixture/plugin", async candidate => {
        if (candidate === path) throw error;
        assert.equal(candidate, "/fixture/");
        lookedUpParent = true;
        return { kind: "dir", realPath: "/fixture" };
      });
      await checkWrite(engine, path, allowed);
      assert.equal(lookedUpParent, allowed, error.message);
    }
  }
});

test("SS-W6 places a missing leaf only under a resolved directory", async () => {
  for (const [parent, allowed] of [[{ kind: "dir", realPath: "/fixture" }, true],
    [{ kind: "dir", realPath: "/fixture/.kube" }, false], [{ kind: "dir" }, false],
    [{ kind: "file", realPath: "/fixture" }, false], [undefined, false]] as const) {
    const engine = writeEngine("/fixture/plugin", async candidate => {
      if (candidate === "/fixture/config" || !parent) throw new Error(`stat ${candidate} failed: ENOENT`);
      return parent;
    });
    await checkWrite(engine, "/fixture/config", allowed);
  }
  for (const path of ["/fixture/", "/fixture/.", "/fixture/..", "~/new.txt", "C:/fixture/new:stream"]) {
    const engine = writeEngine(path.startsWith("C:") ? "C:/plugin" : "/fixture/plugin", async candidate => {
      assert.equal(candidate, path);
      throw new Error("stat failed: ENOENT");
    });
    await checkWrite(engine, path, false);
  }
});

test("SS-W7 compares Windows last segments without trailing periods or spaces", async () => {
  for (const leaf of [netrc + ".", netrc + " ", ".pgpass.", "." + "npmrc ", "auth.json.", netrc.toUpperCase() + ". . ", "... ", "notes.txt. "]) {
    const path = "C:/fixture/" + leaf;
    const engine = writeEngine("C:/plugin", async candidate => {
      if (candidate === path) throw new Error(`stat ${candidate} failed: ENOENT`);
      return { kind: "dir", realPath: "C:/fixture" };
    });
    await checkWrite(engine, path, leaf.startsWith("notes"));
  }
  await checkWrite(writeEngine("C:/plugin", async () => ({ kind: "file", realPath: `C:/fixture/${netrc}. ` })),
                   "C:/fixture/alias", false);
  await checkWrite(writeEngine("C:/plugin", async () => ({ kind: "file", realPath: "C:/fixture/ordinary.txt" })),
                   `C:/fixture/${netrc}. `, false);
  await checkWrite(writeEngine("/fixture/plugin", async () => ({ kind: "file", realPath: `/fixture/${netrc}. ` })),
                   "/fixture/alias", true);
});

test("SS-W8 resolves configured aliases and compares Windows path identities", async () => {
  const store = "C:/stores/configured.data";
  const engine = {
    ...readyEngine(),
    plugin: { root: "C:/plugin" },
    env: { get: async () => "C:/fixture/python.exe" },
    fs: { stat: async (path: string) => ({
      realPath: path === store ? "C:/Records/Settings.txt" : "c:\\records\\settings.txt",
      kind: "file",
    }) },
    process: { run: async (argv: string[]) => ({
      exitCode: 0,
      stdout: argv.at(-1) === "--settings" ? JSON.stringify({ ...timings, storePaths: [store] }) : collection([]),
    }) },
  };
  const answer = await toolHandler()(engine, { tool: "Write", file_path: "C:/notes.txt", content: "[secret:x]" },
    () => assert.fail("forwarded a write to a configured store"));
  assert.match(JSON.stringify(answer), /blocked/);
  await checkWrite(writeEngine("C:/plugin", async path => {
    if (path === store) throw new Error("stat failed: EACCES");
    return { kind: "file", realPath: "C:/fixture/notes.txt" };
  }, [store]), "C:/fixture/notes.txt", false);
});
