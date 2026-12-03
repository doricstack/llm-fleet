import type { EngineInterface, Register } from "claude-code";
import { entryArgv } from "../components/entries.js";
import { maskBlocks, maskText, namedStore, namedStores, parseCollection, windowsStorePath, writesPlaceholder } from "./logic.js";
import { parseSettings, ShieldSession } from "./session.js";

const WITHHELD = "Secret shield withheld text because it could not verify the masking. Check the shield configuration and credential sources.";
const MASKED = "Secret shield masked credential values.";
const WINDOWS_ROOT = /^(?:[A-Za-z]:[/\\]|\\\\)/;
const SETTINGS_TIMEOUT_MS = 5_000;

async function runHelper($: EngineInterface, action: "--settings" | "--collect", timeoutMs: number, named?: readonly string[]) {
  const python = await $.env.get("FLEET_SHIELD_PYTHON");
  const argv = entryArgv($.plugin.root, action, python ?? undefined, named);
  if (!argv) return "";
  const result = await $.process.run(argv, { timeoutMs });
  return result.exitCode === 0 && !result.isStdoutTruncated && !result.isStderrTruncated
    ? result.stdout : "";
}

async function reading($: EngineInterface, shield: ShieldSession, named: readonly string[] = []) {
  // Evidence belongs to the call that requested these paths, never the session cache.
  let snapshots: readonly string[] | undefined;
  const state = await shield.check(await $.clock.now(), named.length > 0,
    async () => parseSettings(await runHelper($, "--settings", SETTINGS_TIMEOUT_MS)),
    async timeoutMs => {
      const fresh = parseCollection(await runHelper($, "--collect", timeoutMs, named), named.length);
      if (!fresh) return null;
      const { snapshots: contents, ...catalog } = fresh;
      snapshots = contents;
      return catalog;
    });
  return { ...state, snapshots };
}

function withheldBlock() {
  return { type: "text" as const, text: WITHHELD };
}

// The collector decodes every store with its byte order mark removed, so a
// native read that keeps one compares after the same normalization.
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

export function verifiedText(joined: string, content: string): boolean {
  if (content === joined) return true;
  return content.startsWith(BYTE_ORDER_MARK) && !joined.startsWith(BYTE_ORDER_MARK)
    && content.slice(BYTE_ORDER_MARK.length) === joined;
}

export function readContent(result: unknown, display: string | undefined): string | undefined {
  const record = result as { type?: unknown; file?: {
    content?: unknown; startLine?: unknown; numLines?: unknown; totalLines?: unknown; truncatedByTokenCap?: unknown;
  } } | null;
  if (record?.type === undefined) return display;
  const file = record.file;
  if (record.type !== "text" || typeof file?.content !== "string" || file.truncatedByTokenCap
      || file.startLine !== 1 || typeof file.numLines !== "number" || !Number.isSafeInteger(file.numLines)
      || file.numLines < 0 || file.numLines !== file.totalLines) return undefined;
  return file.content;
}

async function absoluteStores($: EngineInterface, paths: readonly string[] | null) {
  if (paths === null) return null;
  const windows = WINDOWS_ROOT.test($.plugin.root);
  const absolute = windows ? /^(?:[A-Za-z]:[/\\]|\\\\[^\\/]+[/\\][^\\/]+)/ : /^\//;
  const result: string[] = [];
  for (let path of paths) {
    if (path === "~" || path.startsWith("~/") || (windows && path.startsWith("~\\"))) {
      const home = await $.env.get("HOME") || (windows && await $.env.get("USERPROFILE"));
      if (!home || !absolute.test(home)) return null;
      const trailingSeparator = windows ? /[/\\]$/ : /\/$/;
      path = path === "~" ? home : home.replace(trailingSeparator, "") + path.slice(1);
    }
    // Device namespaces can also arrive through the home directory.
    if (windows && /^[/\\]{2}[?.][/\\]/.test(path)) return null;
    if (!absolute.test(path)) return null;
    result.push(path);
  }
  return result;
}

function missingPath(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code !== undefined) return code === "ENOENT";
  return typeof message === "string" && (/^ENOENT\b/.test(message) || message.endsWith(" failed: ENOENT"));
}

const trimWindowsLeaf = (path: string) => path.replace(/[. ]+$/, "");

async function writeDestination($: EngineInterface, path: string, windows: boolean): Promise<string | undefined> {
  try {
    return (await $.fs.stat(path, { resolve: true })).realPath;
  } catch (error) {
    const missing = missingPath(error);
    if (!missing) return undefined;
  }
  // A missing leaf can be placed under its real parent. A dangling link
  // returned a stat without realPath above and must never take this path.
  const cut = Math.max(path.lastIndexOf("/"), windows ? path.lastIndexOf("\\") : -1);
  const leaf = path.slice(cut + 1);
  const name = windows ? trimWindowsLeaf(leaf) : leaf;
  if (!name || name === "." || name === ".." || path.startsWith("~") || (windows && name.includes(":"))) return undefined;
  const folder = cut < 0 ? "." : path.slice(0, cut + 1);
  const parent = await $.fs.stat(folder, { resolve: true }).catch(() => undefined);
  if (parent?.kind !== "dir" || !parent.realPath) return undefined;
  const trailingSeparator = windows ? /[/\\]$/ : /\/$/;
  const separator = trailingSeparator.test(parent.realPath) ? "" : windows ? "\\" : "/";
  return parent.realPath + separator + name;
}

async function unsafeDestination($: EngineInterface, path: string, stores: readonly string[]) {
  const windows = WINDOWS_ROOT.test($.plugin.root);
  if (windows && namedStore({ path }, stores, true)) return true;
  const real = await writeDestination($, path, windows);
  const identity = (resolved: string) => windows ? windowsStorePath(resolved).replaceAll("\\", "/").toLowerCase() : resolved;
  if (!real || namedStore({ path: identity(real) }, stores)) return true;
  const destination = identity(real);
  // A configured store can itself be a link under an unrelated name.
  for (const store of stores) {
    const target = await $.fs.stat(store, { resolve: true }).catch(() => undefined);
    if (!target?.realPath || identity(target.realPath) === destination) return true;
  }
  return false;
}

export const register: Register = (on) => {
  const shield = new ShieldSession();

  on("tool.call", async ($, e, next) => {
    const before = await reading($, shield);
    if (before.state === "disabled") return next(e);
    if (before.state !== "ready") return { deny: WITHHELD };
    const call = e as unknown as Record<string, unknown>;
    if (await writesPlaceholder(e.tool, call, before.storePaths, path => unsafeDestination($, path, before.storePaths))) {
      return { deny: "Secret shield blocked a write or shell command containing a placeholder. File tools cannot write placeholders to credential files, and shell commands cannot include placeholders." };
    }

    const answer = await next(e);
    const windows = WINDOWS_ROOT.test($.plugin.root);
    const named = namedStores(e.tool, call, before.storePaths, windows);
    const paths = await absoluteStores($, named);
    if (!paths) return { deny: WITHHELD };
    const after = await reading($, shield, paths);
    if (after.state !== "ready") return { deny: WITHHELD };
    if (paths.length && (e.tool === "Read" || e.tool === "Bash" || e.tool.toLowerCase() === "powershell")) {
      if (answer.deny !== undefined || answer.isError) return { deny: WITHHELD };
      const content = e.tool === "Read" ? readContent(answer.result, answer.text) : answer.text;
      if (typeof content !== "string" || !after.snapshots || !verifiedText(after.snapshots.join(""), content)) return { deny: WITHHELD };
      const checked = maskText(content, after.catalog);
      if (checked !== content) return { deny: MASKED + "\n" + checked };
      // A tool result can carry a different version in context or structured fields.
      if (Object.keys(answer).every(key => key === "text")) return answer;
      return { deny: checked || "Secret shield verified an empty file." };
    }
    const body = answer.deny ?? answer.text ?? JSON.stringify(answer.result ?? "");
    const text = [body, ...(answer.context ?? [])].join("\n\n");
    const masked = maskText(text, after.catalog);
    const serialized = JSON.stringify(answer);
    if (maskText(serialized, after.catalog) === serialized && masked === text) return answer;
    return { deny: `${MASKED}\n${masked}` };
  }).catch(() => ({ deny: WITHHELD }));

  on("prompt.mention", async ($, e, next) => {
    const current = await reading($, shield);
    if (current.state === "disabled") return next(e);
    if (current.state !== "ready") return { deny: WITHHELD };
    const named = namedStore({ path: e.path }, current.storePaths, WINDOWS_ROOT.test($.plugin.root));
    const paths = await absoluteStores($, named ? [named] : []);
    if (!paths) return { deny: WITHHELD };
    const latest = paths.length ? await reading($, shield, paths) : current;
    if (latest.state !== "ready") return { deny: WITHHELD };
    const text = await $.fs.read(paths[0] ?? e.path);
    // The host reads the file again after this hook, so a read that no
    // longer matches the snapshots is a rotated store, not a masked one.
    if (paths.length && (!latest.snapshots || !verifiedText(latest.snapshots.join(""), text))) return { deny: WITHHELD };
    if (maskText(text, latest.catalog) !== text) return { deny: MASKED };
    return next(e);
  }).catch(() => ({ deny: WITHHELD }));

  on("prompt.attachment", async ($, e, next) => {
    const current = await reading($, shield);
    if (current.state === "disabled") return next(e);
    if (current.state !== "ready") return { text: WITHHELD };
    const answer = await next({ ...e, text: maskText(e.text, current.catalog) });
    const latest = await reading($, shield);
    if (latest.state !== "ready") return { text: WITHHELD };
    return { text: answer.text === null ? null : maskText(answer.text, latest.catalog) };
  }).catch(() => ({ text: WITHHELD }));

  on("session.append", async ($, e, next) => {
    let content;
    try {
      const current = await reading($, shield);
      if (current.state === "disabled") return next(e);
      content = current.state === "ready" ? maskBlocks(e.message.content, current.catalog) : [withheldBlock()];
    } catch {
      content = [withheldBlock()];
    }
    return next({ ...e, message: { ...e.message, content } });
  }).catch(($, e, next) => next.called ? next(e)
    : next({ ...e, message: { ...e.message, content: [withheldBlock()] } }));

  on("prompt.submit", async ($, e, next) => {
    const current = await reading($, shield);
    if (current.state === "disabled") return next(e);
    if (current.state !== "ready") return { drop: WITHHELD };
    const text = maskText(e.text, current.catalog);
    const context = e.context?.map(part => maskText(part, current.catalog));
    const changed = text !== e.text || context?.some((part, index) => part !== e.context?.[index]);
    if (changed) {
      await $.ui.toast(MASKED);
      // Some host prompt types pin their text and would discard a rewrite.
      if (e.command || (e.isMeta && !e.turnId)) return { drop: MASKED };
    }
    return next({ ...e, text, context });
  }).catch(() => ({ drop: WITHHELD }));
};
