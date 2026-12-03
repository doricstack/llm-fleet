/** The source shield's credential formats and stored-value variants. */
const END = "(?![A-Za-z0-9_-])";
const KEY_BOUNDARY = /-----(BEGIN|END) ([A-Z ]*PRIVATE KEY(?: BLOCK)?)-----/g;
const PATTERNS: readonly { label: string; pattern: RegExp; skip?: RegExp; capture?: true }[] = [
  { label: "anthropic-key", pattern: new RegExp(`(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}${END}`, "g") },
  {
    label: "openai-key",
    pattern: new RegExp(`(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}${END}`, "g"),
    skip: /^sk-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  },
  { label: "github-token", pattern: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{30,})(?![A-Za-z0-9_])/g },
  { label: "slack-token", pattern: new RegExp(`(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{20,}${END}`, "g") },
  { label: "sendgrid-key", pattern: new RegExp(`(?<![A-Za-z0-9])SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}${END}`, "g") },
  { label: "google-api-key", pattern: new RegExp(`(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{35}${END}`, "g") },
  { label: "aws-access-key", pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g },
  { label: "stripe-key", pattern: /(?<![A-Za-z0-9])(?:sk|rk)_live_[A-Za-z0-9]{16,}(?![A-Za-z0-9])/g },
  {
    label: "bearer-token", capture: true,
    pattern: /\bBearer\s+([A-Za-z0-9._~+/-]{20,}=*)(?![A-Za-z0-9._~+/=-])/gi,
    skip: /^[0-9a-f]{40}$/i,
  },
];

type Range = { start: number; end: number; label: string };
export type Catalog = {
  minimumLengths: number;
  variants: readonly string[];
  encodedVariants: readonly string[];
  revision: string;
};

export function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function validRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

const PERCENT_ESCAPE = /%[0-9a-f]{2}/gi;
const JSON_ESCAPE = /\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/g;

function percentCase(text: string): string {
  return text.replace(PERCENT_ESCAPE, escape => escape.toUpperCase());
}

function escapeAscii(character: string): string {
  return "%" + character.charCodeAt(0).toString(16).toUpperCase();
}

type Collection = Catalog & { snapshots?: string[] };

export function parseCollection(stdout: string, namedCount = 0): Collection | null {
  try {
    const payload = JSON.parse(stdout);
    if (!positiveInteger(payload?.minimumLengths) || !Array.isArray(payload.values)
        || !validRevision(payload.revision) || Object.keys(payload).length !== (namedCount ? 4 : 3)) return null;
    if (namedCount && (!Array.isArray(payload.snapshots) || payload.snapshots.length !== namedCount
        || !payload.snapshots.every((part: unknown) => typeof part === "string"))) return null;
    const variants = new Set<string>();
    const encodedVariants = new Set<string>();
    for (const value of payload.values) {
      if (typeof value !== "string") return null;
      if (/[\uD800-\uDFFF]/u.test(value)) continue;
      if ([...value].length < payload.minimumLengths) return null;
      variants.add(value);
      variants.add(value.replace(/\r?\n/g, "\r\n"));
      variants.add(JSON.stringify(value).slice(1, -1));
      const encoded = encodeURIComponent(value);
      const percentEncoded = encoded.replace(/[!'()*]/g, escapeAscii);
      encodedVariants.add(encoded);
      encodedVariants.add(percentEncoded);
      encodedVariants.add(percentEncoded.replaceAll("%20", "+"));
      encodedVariants.add(encoded.replace(/[!'()~]/g, escapeAscii).replaceAll("%20", "+"));
    }
    return { minimumLengths: payload.minimumLengths, variants: [...variants], encodedVariants: [...encodedVariants],
      revision: payload.revision, snapshots: payload.snapshots };
  } catch {
    return null;
  }
}

function privateKeyRanges(text: string, ranges: Range[]): void {
  let start: number | undefined;
  const open: string[] = [];
  for (const match of text.matchAll(KEY_BOUNDARY)) {
    const kind = match[2];
    if (!kind) continue;
    if (match[1] === "BEGIN") {
      start ??= match.index;
      open.push(kind);
    } else if (start !== undefined && open[open.length - 1] === kind) {
      open.pop();
      if (open.length) continue;
      ranges.push({ start, end: match.index + match[0].length, label: "private-key" });
      start = undefined;
    }
  }
  if (start !== undefined) ranges.push({ start, end: text.length, label: "private-key" });
}

function databaseRanges(text: string, ranges: Range[]): void {
  if (!text.includes("@")) return;
  const authority = /(?:postgres(?:ql)?(?:\+[a-z0-9_]+)?|mysql|mongodb(?:\+srv)?|rediss?|amqp|mariadb|mssql):\/\/[^:\s/@]*:/gi;
  const nextScheme = /[a-z][a-z0-9+.-]*:\/\//iy;
  let match: RegExpExecArray | null;
  while ((match = authority.exec(text)) !== null) {
    const start = authority.lastIndex;
    const opener = text[match.index - 1];
    let end = start;
    for (; end < text.length; end++) {
      const c = text[end]!;
      if (c === "@" || /\s/.test(c)) break;
      // Keep the separator between adjacent quoted fields outside a URL.
      if ((c === '"' || c === "'") && c === opener && /[,:]/.test(text[end + 1] ?? "")
          && (text[end + 2] === '"' || text[end + 2] === "'")) {
        nextScheme.lastIndex = end + 3;
        if (nextScheme.test(text)) break;
      }
    }
    if (end > start && text[end] === "@") ranges.push({ start, end, label: "database-password" });
    // An incomplete candidate was consumed too. Never retry each suffix.
    authority.lastIndex = end;
  }
}

function storedRanges(text: string, variants: readonly string[], ranges: Range[],
                      originalOffset = (offset: number) => offset): void {
  for (const value of variants) {
    let start = text.indexOf(value);
    while (start !== -1) {
      ranges.push({ start: originalOffset(start), end: originalOffset(start + value.length),
                    label: "stored-value" });
      start = text.indexOf(value, start + 1);
    }
  }
}

function jsonRanges(text: string, catalog: Catalog, ranges: Range[]): void {
  if (!catalog.variants.length || !text.includes("\\")) return;
  const offsets: { after: number; removed: number }[] = [];
  let removed = 0;
  const decoded = text.replace(JSON_ESCAPE, (escape: string, start: number) => {
    const after = start - removed + 1;
    removed += escape.length - 1;
    offsets.push({ after, removed });
    return JSON.parse('"' + escape + '"') as string;
  });
  if (!offsets.length) return;

  // Offsets are measured in UTF-16 units, as are the indices returned by indexOf.
  const original = new Uint32Array(decoded.length + 1);
  let cursor = 0;
  let displacement = 0;
  for (let index = 0; index <= decoded.length; index++) {
    const entry = offsets[cursor];
    if (entry?.after === index) {
      displacement = entry.removed;
      cursor++;
    }
    original[index] = index + displacement;
  }
  const originalOffset = (index: number) => original[index]!;

  storedRanges(decoded, catalog.variants, ranges, originalOffset);
  storedRanges(percentCase(decoded), catalog.encodedVariants, ranges, originalOffset);
}

export function maskText(text: string, catalog: Catalog): string {
  const ranges: Range[] = [];
  storedRanges(text, catalog.variants, ranges);
  if (catalog.encodedVariants.length) storedRanges(percentCase(text), catalog.encodedVariants, ranges);
  jsonRanges(text, catalog, ranges);
  privateKeyRanges(text, ranges);
  databaseRanges(text, ranges);
  for (const { label, pattern, skip, capture } of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const value = capture ? match[1] : match[0];
      if (value === undefined) continue;
      if (skip?.test(value)) continue;
      const end = match.index + match[0].length;
      ranges.push({ start: end - value.length, end, label });
    }
  }
  if (ranges.length === 0) return text;
  // At a shared start the longest match supplies the label. A tie keeps the
  // first detector. Walking the text positions avoids sorting every match.
  const byStart: Range[] = [];
  for (const range of ranges) {
    const longest = byStart[range.start];
    if (!longest || range.end > longest.end) byStart[range.start] = range;
  }
  const merged: Range[] = [];
  for (const range of byStart) {
    if (!range) continue;
    const prior = merged[merged.length - 1];
    if (prior && range.start < prior.end) {
      prior.end = Math.max(prior.end, range.end);
    } else {
      merged.push(range);
    }
  }
  let offset = 0;
  const pieces: string[] = [];
  for (const range of merged) {
    pieces.push(text.slice(offset, range.start), `[secret:${range.label}]`);
    offset = range.end;
  }
  return pieces.join("") + text.slice(offset);
}

type Block = { type: string; [field: string]: unknown };

export function maskBlocks<T extends Block>(blocks: readonly T[], catalog: Catalog): T[] {
  return blocks.map(block => {
    if (block.type === "text" && typeof block.text === "string") {
      return { ...block, text: maskText(block.text, catalog) };
    }
    if (block.type !== "tool_result") return block;
    if (typeof block.content === "string") {
      return { ...block, content: maskText(block.content, catalog) };
    }
    if (Array.isArray(block.content)) {
      return { ...block, content: maskBlocks(block.content as Block[], catalog) };
    }
    return block;
  });
}

const PLACEHOLDER = /\[secret:[A-Za-z0-9_.-]{1,64}\]/;
const STORE_FILE = /(?:^|[/\\])(?:\.env[^/\\]*|\.bash_profile|\.bashrc|\.zshrc|\.profile|[.]pgpass|[.]docker[/\\]config\.json|[.]kube[/\\]config|[.]netrc|[.]npmrc|[.]pypirc|\.git-credentials|auth\.json|[^/\\]*(?:secret|credential)[^/\\]*)$/i;
const SOURCE_FILE = /\.(?:py|ts|tsx|js|mjs|cjs|md|sh|bash|swift|go|rs|java|rb)$/i;
const STORE_MENTION = /(?:\.env[\w.-]*|\.bash_profile|\.bashrc|\.zshrc|\.profile|[.]pgpass|[.]docker[/\\]config\.json|[.]kube[/\\]config|[.]netrc|[.]npmrc|[.]pypirc|\.git-credentials|secret|credential|auth\.json)/i;
const FILE_WRITERS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

// Preserve separators and navigation components when producing a path to open.
// NFC and case folding are comparison rules only.
export function windowsStorePath(path: string): string {
  return path.replace(/[^/\\]+/g, part => part === "." || part === ".." ? part : part.replace(/[. ]+$/, ""));
}

// A shell pattern writes a quoted or escaped character as a backslash and the
// character, so a backslash there is protection, not a component separator.
// Strip the trailing periods and spaces Windows treats as aliases, in either
// their plain or protected spelling, without splitting on a protected one.
export function windowsPatternPath(pattern: string): string {
  return pattern.split("/").map(segment => {
    let end = segment.length;
    while (end > 0) {
      const last = segment[end - 1]!;
      if ((last === "." || last === " ") && end >= 2 && segment[end - 2] === "\\") end -= 2;
      else if (last === "." || last === " ") end -= 1;
      else break;
    }
    return segment.slice(0, end);
  }).join("/");
}

export function namedStore(input: Record<string, unknown>, storePaths: readonly string[], windows = false): string | undefined {
  const path = input.file_path ?? input.notebook_path ?? input.path;
  if (typeof path !== "string" || !path) return undefined;
  const candidate = windows ? windowsStorePath(path) : path;
  const leaf = basename(candidate);
  if (/\.env$/i.test(candidate) || (STORE_FILE.test(candidate) && !SOURCE_FILE.test(candidate)) ||
      storePaths.some(configured => basename(windows ? windowsStorePath(configured) : configured) === leaf)) return candidate;
  return undefined;
}

function shellTool(tool: string): boolean {
  return tool === "Bash" || tool.toLowerCase() === "powershell";
}

function echoingProse(command: string): boolean {
  return /^\s*echo\s+/.test(command) && !/[$\x60;&|<>()*?\r\n/\\.]/.test(command);
}

type ShellWord = { text: string; pattern: string; raw: string; glob: boolean; locale: boolean; dynamic: boolean; expression: boolean;
                   extglob?: string; dotGlob?: boolean; fuzzy?: boolean };
type CommandWord = ShellWord & { commandStart: boolean; redirection?: boolean; region?: number;
                                  fragment?: boolean; assignmentTail?: boolean };

// A word that starts an assignment, including one whose name stands before a
// subscript still to be written or one whose subscript holds nested brackets:
// the tail after a substitution in it is part of the assignment, never a
// program.
// A character the word gains after a set was read as a qualifier list still
// spells the word bash reads with the set kept: the extglob reading grows with
// the pattern it was copied from, so a suffix or a brace behind the set is
// weighed in both readings (2026-12-02 review).
function growPattern(word: ShellWord, text: string): void {
  word.pattern += text;
  if (word.extglob !== undefined) word.extglob += text;
}

function assignmentWord(text: string): boolean {
  return /^[A-Za-z_]\w*(?:\[.*\])?\+?=/.test(text) || /^[A-Za-z_]\w*\[/.test(text);
}

// Where the parameter expansion that starts at the dollar ends, with the
// line continuations the shell removes between the dollar and its parameter
// read past: a name is a run of word characters, a braced expansion runs to
// its closing brace, and a special parameter is one character. A dollar that
// starts no expansion is a literal character of its own.
function wordParameterEnd(command: string, i: number): number {
  let next = afterContinuations(command, i + 1);
  // zsh's $=, $~ and $^ apply splitting, globbing or word-oriented expansion
  // to the parameter that follows, and that parameter is what the expansion
  // reads; several flags may stand together (2026-12-02 review).
  for (;;) {
    const joined = afterContinuations(command, next);
    if (!/[=~^]/.test(command[joined] ?? "")) break;
    next = joined + 1;
  }
  if (next >= command.length) return i + 1;
  if (command[next] === "{") {
    let depth = 0;
    for (let j = next; j < command.length; j++) {
      if (command[j] === "\\") { j++; continue; }
      if (command[j] === "{") depth++;
      else if (command[j] === "}") {
        depth--;
        if (depth === 0) return j + 1;
      }
    }
    return command.length;
  }
  if (/[A-Za-z0-9_]/.test(command[next]!)) {
    let j = next;
    for (;;) {
      while (j < command.length && /[A-Za-z0-9_]/.test(command[j]!)) j++;
      const joined = afterContinuations(command, j);
      if (joined === j) break;
      j = joined;
      if (!/[A-Za-z0-9_]/.test(command[j] ?? "")) break;
    }
    return j;
  }
  if ("@*!?$#-".includes(command[next]!)) return next + 1;
  return i + 1;
}

// Whether an unquoted parameter expansion can expand to nothing and leave no
// word at all. The status, process id, argument count, option flags and the
// shell's own name always expand to text; a braced expansion is weighed by
// the branch that reads it, so only the unbraced forms are decided here.
function parameterCanVanish(command: string, i: number): boolean {
  const at = afterContinuations(command, i + 1);
  const next = command[at];
  if (next === undefined || next === "(") return false;
  // zsh reads a positional parameter whose number starts with zero as that
  // number's parameter, so $01 and $001 vanish when the parameter is unset.
  // Only the lone $0 is the shell's own name and always spells text.
  if (next === "0") return /[0-9]/.test(command[afterContinuations(command, at + 1)] ?? "");
  if ("?$#-".includes(next)) return false;
  return /[A-Za-z0-9_@*!]/.test(next);
}

// Whether the braced expansion that starts at the dollar is one of the list
// forms that can yield no word at all when it is empty: ${@...}, an array
// subscript [@] with any operator after it, and the name-enumerating
// ${!name[@]} and ${!prefix@}. The joined forms ([*] and the star of
// ${!prefix*}) always yield one field, so they are not lists.
function listExpansion(command: string, i: number): boolean {
  const next = afterContinuations(command, i + 1);
  if (command[next] === "@") return true;
  if (command[next] !== "{") return false;
  const end = wordParameterEnd(command, i);
  if (end <= i + 1 || command[end - 1] !== "}") return false;
  const inner = command.slice(next + 1, end - 1).replace(/\\\n/g, "");
  if (inner.startsWith("!")) {
    const rest = inner.slice(1);
    // ${!} names nothing; ${!prefix*} lists the names and joins them into one
    // field. Any other indirect form may name @ or an array's [@] subscript at
    // run time, where it yields no field at all.
    if (rest === "") return false;
    if (/^[A-Za-z_]\w*\*$/.test(rest)) return false;
    return true;
  }
  return /^@(?:$|[^A-Za-z0-9_])/.test(inner) || /^[A-Za-z_]\w*\[@\]/.test(inner);
}

// Whether the expansion that starts at the dollar always spells text, so the
// word around it can never vanish: the count forms, the status, process id,
// argument count and option flags, and the shell's own name.
function textExpansion(command: string, i: number): boolean {
  const at = afterContinuations(command, i + 1);
  const next = command[at];
  // $0 is the shell's own name only when no digit follows: zsh reads $01 and
  // $001 as positional parameters, which vanish when unset.
  if (next === "0") return !/[0-9]/.test(command[afterContinuations(command, at + 1)] ?? "");
  if ("#?$-".includes(next ?? "")) return true;
  if (next !== "{") return false;
  const end = wordParameterEnd(command, i);
  if (command[end - 1] !== "}") return false;
  const inner = command.slice(at + 1, end - 1).replace(/\\\n/g, "");
  // A leading # is the argument count only as ${#} or as a name's length:
  // an operator after the # acts on the count itself, whose result can be
  // empty when no arguments were passed.
  return inner === "#" || /^#[A-Za-z_]\w*(?:\[[^\]]*\])?$/.test(inner)
    || inner === "?" || inner === "$" || inner === "-" || inner === "0";
}

const MAX_BRACE_ALTERNATIVES = 256;
const MAX_CHILD_SHELL_DEPTH = 8;
const protectedPattern = (text: string) => text.replace(/[^/]/gs, "\\$&");
const literalPattern = (pattern: string) => pattern.replace(/\\(.)/gs, "$1");

// The text an ANSI-C quotation spells: the shell expands its escapes first,
// which is how a quoted string can spell a delimiter, a function call or a
// store path without the characters appearing. An octal escape takes at most
// three digits and keeps only its low eight bits. A NUL keeps the text after
// it: zsh 5.9's eval and trap parse the whole word, so the bytes after \0 can
// still run a command, and bash's reading (a NUL ends the string) is the one
// that sees less. A backslash before a literal newline is text, not a
// continuation, which both shells keep (2026-12-02 review).
function ansiText(text: string): string {
  const simple: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f",
    n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?", "\n": "\\\n" };
  const decoded = text.replace(/\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3}|c[\s\S]|[\s\S])/g,
    (match: string, value: string) => {
      if (/^[xuU]/.test(value) && value.length > 1) {
        const code = Number.parseInt(value.slice(1), 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      if (/^[0-7]/.test(value)) return String.fromCharCode(Number.parseInt(value, 8) & 255);
      // The shell reads \c? as DEL; every other control escape clears the top
      // three bits of its character.
      if (value.length === 2 && value.startsWith("c")) {
        const control = value[1]!;
        return control === "?" ? "\x7f" : String.fromCharCode(control.charCodeAt(0) & 31);
      }
      return simple[value] ?? match;
    });
  return decoded;
}

type Heredoc = { delimiter: string; stripTabs: boolean; quoted: boolean };
// A body whose end is known: `end` is where its delimiter's first line begins,
// so its text is everything before it, and `resume` is where the scan
// continues after the delimiter's last line.
type Body = Heredoc & { end: number; resume: number };

// Read the delimiter word that follows << or <<-. Its quoted or escaped
// spelling is removed the way the shell removes it before comparing lines,
// and any quoted or escaped part of it is kept: a delimiter spelled with a
// quote anywhere leaves the body unexpanded.
function heredocStart(command: string, start: number): { delimiter: string; end: number; quoted: boolean } | null {
  let position = start;
  while (position < command.length && (command[position] === " " || command[position] === "\t")) position++;
  let delimiter = "";
  let quoted = false;
  let quote = "";
  while (position < command.length) {
    const char = command[position]!;
    // bash and sh read $'...' and $"..." on a delimiter as quoting that the
    // shells disagree on: zsh keeps the dollar on a locale one and dash keeps
    // both forms whole, so the body's end is not placed for one. Inside a
    // quote the pair is ordinary text the shells agree on.
    if (!quote && char === "$" && (command[position + 1] === "'" || command[position + 1] === "\"")) return null;
    if (quote) {
      if (char === quote) { quote = ""; position++; continue; }
      if (char === "\\" && quote === '"' && /[\\$`"\n]/.test(command[position + 1] ?? "")) {
        delimiter += command[position + 1] ?? "";
        position += 2;
        continue;
      }
      delimiter += char;
      position++;
      continue;
    }
    if (char === "'" || char === '"') { quoted = true; quote = char; position++; continue; }
    if (char === "\\" && position + 1 < command.length) {
      quoted = true;
      delimiter += command[position + 1];
      position += 2;
      continue;
    }
    // Only space, tab and newline end a word: a carriage return is an
    // ordinary byte there, and every shell keeps it in the delimiter, so a
    // body closed against a trimmed delimiter ends on the wrong line.
    if (char === " " || char === "\t" || char === "\n" || /[;&|<>()]/.test(char)) break;
    delimiter += char;
    position++;
  }
  return { delimiter, end: position, quoted };
}

// Read the raw lines of a heredoc body from start until the line that names
// its delimiter. In an unquoted body a backslash at the end of a line joins it
// to the next one, so the delimiter is compared against the joined line; a
// quoted body keeps its backslashes and only a raw line ends it. A leading run
// of tabs is removed when the operator was <<-, at the start of a logical line
// only: shells keep the tab on a continuation line that follows text, and they
// disagree on one that follows an empty prefix, so that shape is not
// certified. The body's text ends where the delimiter's first line begins, and
// scanning resumes after its last line. A body that never reaches its
// delimiter cannot be placed, so no answer is certified for it.
function heredocBounds(command: string, start: number, heredoc: Heredoc,
                       parenInsideFrame: boolean): { end: number; resume: number } | null {
  let logicalStart = start;
  let logical = "";
  let cursor = start;
  while (cursor <= command.length) {
    const newline = command.indexOf("\n", cursor);
    const stop = newline === -1 ? command.length : newline;
    let line = command.slice(cursor, stop);
    // A carriage return is an ordinary byte the shells keep: it does not end a
    // continuation and it stays part of the delimiter comparison, so dropping
    // it here would read a body the shell closes differently.
    if (heredoc.stripTabs) {
      if (logicalStart === cursor) line = line.replace(/^\t+/, "");
      else if (logical === "" && line.startsWith("\t")) return null;
    }
    if (parenInsideFrame && line.includes(")")) return null;
    let slashes = 0;
    while (slashes < line.length && line[line.length - 1 - slashes] === "\\") slashes++;
    if (!heredoc.quoted && newline !== -1 && slashes % 2 === 1) {
      logical += line.slice(0, -1);
      cursor = newline + 1;
      continue;
    }
    logical += line;
    if (logical === heredoc.delimiter) {
      // A delimiter named only by a joined line is not the shells' delimiter:
      // bash and zsh remove the continuation, dash does not, so where the body
      // ends depends on the shell and nothing is certified.
      if (logicalStart !== cursor) return null;
      return { end: logicalStart, resume: newline === -1 ? command.length : newline + 1 };
    }
    if (newline === -1) return null;
    logical = "";
    logicalStart = newline + 1;
    cursor = newline + 1;
  }
  return null;
}

// The index after the line continuations the shell removes; shells delete a
// backslash before a line break before they parse what the break separated.
function afterContinuations(command: string, index: number): number {
  while (command[index] === "\\" && command[index + 1] === "\n") index += 2;
  return index;
}

// The character before index with the continuations between them taken out,
// so an operator split from its operand by a line break is still recognized.
function previousSignificant(command: string, index: number): string | undefined {
  for (let j = index - 1; j >= 0; j--) {
    if (command[j] === "\n" && command[j - 1] === "\\") { j--; continue; }
    return command[j];
  }
  return undefined;
}

// The index of a command substitution's closer, counting the parentheses the
// shell pairs inside it and leaving a quote's contents alone, or -1 when none
// is found. Good enough to step over a suffix; the scan proper reads a
// substitution frame by frame.
function balancedParenEnd(command: string, open: number): number {
  let depth = 0;
  let quote = "";
  // Arithmetic is its own grammar: `<<` there is a shift and `#` is not a
  // comment, so neither is read as an operator of the shell (2026-12-02
  // review).
  const arithmetic = command[open + 1] === "(";
  for (let j = open; j < command.length; j++) {
    const char = command[j]!;
    // A backslash inside a single quotation is literal text in both shells,
    // so the parenthesis after it still closes the substitution; only outside
    // one does it protect the next character (2026-12-02 review).
    if (quote) {
      if (char === quote) quote = "";
      else if (char === "\\" && quote !== "'") j++;
      continue;
    }
    if (char === "\\") { j++; continue; }
    // An ANSI-C quotation follows its own escape rules, so an escaped quote
    // does not end it and a parenthesis inside it is data (2026-12-02
    // review).
    if (char === "$" && command[j + 1] === "'") {
      j += 2;
      while (j < command.length && command[j] !== "'") j += command[j] === "\\" ? 2 : 1;
      if (j >= command.length) return -1;
      continue;
    }
    if (char === "'" || char === "\"") { quote = char; continue; }
    if (!arithmetic && char === "#" && (j === open + 1 || /[\s;&|]/.test(command[j - 1]!))) {
      // A comment runs to the end of its line; a parenthesis in it is data.
      const newline = command.indexOf("\n", j);
      if (newline < 0) return -1;
      j = newline;
      continue;
    }
    if (!arithmetic && char === "<" && command[j + 1] === "<" && command[j - 1] !== "<") {
      // A here-string's <<< opens no body; the first operator of a heredoc line
      // is a << whose first < stands alone. Every here-document the command
      // line opens is read in the order its operators stand, a tab is stripped
      // only for <<-, a quoted delimiter's escapes are read, and an empty
      // delimiter a quotation holds is valid (2026-12-02 review).
      if (command[j + 2] === "<") { j += 2; continue; }
      // The command line runs to its first newline that is no line
      // continuation and stands inside no quotation, so an ANSI-C or ordinary
      // string holding a newline does not end it (zsh 5.9, 2026-12-02 review).
      let lineEnd = j;
      let opened = false;
      while (lineEnd < command.length) {
        const lineChar = command[lineEnd]!;
        if (lineChar === "\\") { lineEnd += 2; continue; }
        if (lineChar === "$" && command[lineEnd + 1] === "'") {
          const ansi = ansiCString(command, lineEnd + 2);
          if (ansi === null) return -1;
          lineEnd = ansi.end + 1;
          continue;
        }
        if (lineChar === "'" || lineChar === "\"") {
          const mark = lineChar;
          lineEnd++;
          while (lineEnd < command.length && command[lineEnd] !== mark) {
            lineEnd += command[lineEnd] === "\\" && mark === "\"" ? 2 : 1;
          }
          if (lineEnd >= command.length) return -1;
          lineEnd++;
          continue;
        }
        if (lineChar === "#" && (lineEnd === j || /[\s;&|]/.test(command[lineEnd - 1]!))) {
          const newline = command.indexOf("\n", lineEnd);
          if (newline < 0) return -1;
          lineEnd = newline;
          opened = true;
          break;
        }
        if (lineChar === "\n") { opened = true; break; }
        lineEnd++;
      }
      if (!opened) {
        // A command line without its newline still opens a body that must be
        // found before the substitution closes.
        lineEnd = command.length;
      }
      const operators: { delimiter: string; stripTabs: boolean; quoted: boolean }[] = [];
      for (let k = j; k < lineEnd; k++) {
        const operator = command[k]!;
        if (operator === "\\") { k++; continue; }
        // An ANSI-C quotation is one quoted region whatever it spells, so the
        // operator scan steps over it as one: a literal quote inside it must
        // not desync the line and hide a later operator (2026-12-02 review).
        if (operator === "$" && command[k + 1] === "'") {
          const ansi = ansiCString(command, k + 2);
          if (ansi === null || ansi.end > lineEnd) return -1;
          k = ansi.end;
          continue;
        }
        if (operator === "'" || operator === "\"") {
          const mark = operator;
          k++;
          while (k < lineEnd && command[k] !== mark) {
            k += command[k] === "\\" && mark === "\"" ? 2 : 1;
          }
          continue;
        }
        if (operator === "#" && (k === j || /[\s;&|]/.test(command[k - 1]!))) {
          k = lineEnd;
          break;
        }
        if (operator !== "<" || command[k + 1] !== "<" || command[k - 1] === "<") continue;
        if (command[k + 2] === "<") { k += 2; continue; }
        let m = k + 2;
        let stripTabs = false;
        if (command[m] === "-") { stripTabs = true; m++; }
        while (command[m] === " " || command[m] === "\t") m++;
        let delimiter = "";
        let quoted = false;
        while (m < lineEnd && !/[\s;&|<>()\x60]/.test(command[m]!)) {
          const piece = command[m]!;
          if (piece === "\\") {
            const next = command[m + 1];
            if (next === undefined) return -1;
            delimiter += next;
            quoted = true;
            m += 2;
            continue;
          }
          if (piece === "'") {
            const close = command.indexOf("'", m + 1);
            if (close < 0 || close > lineEnd) return -1;
            delimiter += command.slice(m + 1, close);
            quoted = true;
            m = close + 1;
            continue;
          }
          if (piece === "\"") {
            quoted = true;
            m++;
            while (m < lineEnd && command[m] !== "\"") {
              if (command[m] === "\\") {
                const next = command[m + 1];
                if (next === undefined) return -1;
                // Inside double quotes only $, `, " and \ take a backslash:
                // `\'` and `\&` stay the two characters one another
                // (2026-12-02 review).
                delimiter += "\"\\$`".includes(next) ? next : "\\" + next;
                m += 2;
                continue;
              }
              delimiter += command[m];
              m++;
            }
            if (m >= lineEnd) return -1;
            m++;
            continue;
          }
          delimiter += piece;
          m++;
        }
        if (delimiter === "" && !quoted) return -1;
        operators.push({ delimiter, stripTabs, quoted });
        k = m - 1;
      }
      if (!operators.length) return -1;
      let resume = lineEnd + 1;
      for (const operator of operators) {
        let body = resume;
        let found = -1;
        while (body <= command.length) {
          const end = command.indexOf("\n", body);
          const raw = command.slice(body, end < 0 ? command.length : end);
          let line = operator.stripTabs ? raw.replace(/^\t+/, "") : raw;
          let logicalEnd = end < 0 ? command.length : end;
          if (!operator.quoted) {
            // The shell removes a line continuation before it reads an
            // unquoted body line, so a delimiter split across two lines is one
            // line to it (zsh 5.9, 2026-12-02 review).
            for (;;) {
              let slashes = 0;
              for (let at = line.length - 1; at >= 0 && line[at] === "\\"; at--) slashes++;
              if (slashes % 2 === 0 || logicalEnd >= command.length) break;
              const nextEnd = command.indexOf("\n", logicalEnd + 1);
              const nextLine = command.slice(logicalEnd + 1, nextEnd < 0 ? command.length : nextEnd);
              line = line.slice(0, -1) + nextLine;
              logicalEnd = nextEnd < 0 ? command.length : nextEnd;
            }
          }
          if (line === operator.delimiter) {
            found = logicalEnd < command.length ? logicalEnd + 1 : command.length;
            break;
          }
          if (end < 0) break;
          body = end + 1;
        }
        if (found < 0) return -1;
        resume = found;
      }
      j = resume - 1;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")") {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

// The index after a bracketed subscript that starts at open, or -1 when it
// never closes. Brackets nest and a backslash protects the bracket after it.
function subscriptEnd(command: string, open: number): number {
  let depth = 0;
  for (let j = open; j < command.length; j++) {
    if (command[j] === "\\") { j++; continue; }
    if (command[j] === "[") depth++;
    else if (command[j] === "]") {
      depth--;
      if (depth === 0) return j + 1;
    }
  }
  return -1;
}

// Whether a double-quoted region can expand to nothing, which leaves a
// qualifier set before it at the word's end. Every part must be an expansion
// that may yield no text, and a literal character keeps text. Returns the
// index after the closing quote, or -1 when the region holds text or never
// closes (2026-12-02 review).
function doubleQuotedVanishes(command: string, open: number): number {
  let at = open + 1;
  for (;;) {
    const char = command[at];
    if (char === undefined) return -1;
    if (char === "\"") return at + 1;
    if (char === "\\") {
      // A continuation adds nothing; any other escape is a literal character.
      if (command[at + 1] === "\n") { at += 2; continue; }
      return -1;
    }
    if (char === "$") {
      const paren = dollarParen(command, at);
      if (paren >= 0) {
        const close = balancedParenEnd(command, paren);
        if (close < 0) return -1;
        at = close + 1;
        continue;
      }
      if (command[at + 1] === "{") {
        const close = parameterEnd(command, at + 1);
        if (close === null) return -1;
        at = close + 1;
        continue;
      }
      // Inside double quotes a list form yields no word and a parameter may
      // be empty; every other expansion spells text, and a dollar that starts
      // none is literal.
      if (command[at + 1] === "!" || textExpansion(command, at)) return -1;
      let end = wordParameterEnd(command, at);
      if (end <= at + 1) return -1;
      // zsh reads a bracketed subscript as part of the parameter even inside
      // double quotes, so "$a[1]" can expand to nothing with a empty
      // (2026-12-02 review).
      while (command[end] === "[") {
        const close = subscriptEnd(command, end);
        if (close < 0) return -1;
        end = close;
      }
      at = end;
      continue;
    }
    if (char === "`") {
      let j = at + 1;
      while (j < command.length && command[j] !== "`") {
        if (command[j] === "\\") j++;
        j++;
      }
      if (j >= command.length) return -1;
      at = j + 1;
      continue;
    }
    return -1;
  }
}

// Whether everything after a glob group's closer can expand to nothing, which
// leaves the group at the end of the word where zsh reads a qualifier list:
// parameter and command substitutions (including zsh's $= and $~ forms and a
// subscript on a parameter), backtick commands, an alternative of a brace
// expansion that vanishes at any nesting, an empty quotation, and the
// continuations the shell removes. Literal text after the closer, a quotation
// holding any text included, means the parentheses are pattern text and the
// group is not a list (2026-12-02 review).
function vanishingTail(command: string, from: number, bash: boolean): boolean {
  let at = from;
  let pieces = false;
  for (;;) {
    if (bash) {
      // A continuation the shell removes is a suffix that expands to nothing,
      // so a list followed only by one is at the word's end.
      const before = at;
      at = afterContinuations(command, at);
      if (at !== before) pieces = true;
    }
    const char = command[at];
    if (char === undefined) break;
    // A delimiter or whitespace ends the word with the group at its end. A
    // parenthesis does not: it continues the word, so a set before one is not
    // the set at the word's end (2026-12-02 review).
    if (/\s/.test(char) || /[;&|<>)]/.test(char)) break;
    if (char === "'" || char === "\"") {
      // A single quotation with no text adds none; one holding text is
      // literal. A double-quoted region adds none when everything in it is an
      // expansion that can yield nothing, so the set before it is still at the
      // word's end (2026-12-02 review).
      let end = -1;
      if (char === "\"") {
        end = doubleQuotedVanishes(command, at);
      } else {
        let j = at + 1;
        while (j < command.length && command[j] !== "'") j++;
        end = j < command.length && j === at + 1 ? j + 1 : -1;
      }
      if (end < 0) return false;
      at = end;
      pieces = true;
      continue;
    }
    if (char === "$") {
      const paren = dollarParen(command, at);
      if (paren >= 0) {
        const close = balancedParenEnd(command, paren);
        if (close < 0) return false;
        at = close + 1;
        pieces = true;
        continue;
      }
      if (command[at + 1] === "{") {
        const close = parameterEnd(command, at + 1);
        if (close === null) return false;
        at = close + 1;
        pieces = true;
        continue;
      }
      if (command[at + 1] === "'" || command[at + 1] === "\"") {
        // An ANSI-C or locale quotation is literal text: only an empty one
        // vanishes with the word.
        const quoteChar = command[at + 1]!;
        let j = at + 2;
        while (j < command.length && command[j] !== quoteChar) {
          if (command[j] === "\\" && quoteChar === "\"") { j += 2; continue; }
          j++;
        }
        if (j >= command.length || j !== at + 2) return false;
        at = j + 1;
        pieces = true;
        continue;
      }
      // zsh's $=, $~ and $^ apply splitting, globbing or word-oriented
      // expansion to the parameter that follows, in any combination, which is
      // still one piece; a parameter may expand to nothing.
      at++;
      while (/[=~^]/.test(command[at] ?? "")) at++;
      if (/[A-Za-z_]/.test(command[at] ?? "")) {
        while (/[A-Za-z0-9_]/.test(command[at] ?? "")) at++;
      } else if (/[0-9]/.test(command[at] ?? "")) {
        // zsh reads a multi-digit positional parameter whole, so $10 and $01
        // can expand to nothing and leave the set at the word's end
        // (2026-12-02 review).
        while (/[0-9]/.test(command[at] ?? "")) at++;
      } else if (command[at] !== undefined) {
        at++;
      }
      // A subscript belongs to the parameter, at any nesting.
      while (command[at] === "[") {
        let brackets = 0;
        let j = at;
        for (; j < command.length; j++) {
          if (command[j] === "\\") { j++; continue; }
          if (command[j] === "[") brackets++;
          else if (command[j] === "]") {
            brackets--;
            if (brackets === 0) break;
          }
        }
        if (j >= command.length) return false;
        at = j + 1;
      }
      pieces = true;
      continue;
    }
    if (char === "`") {
      let j = at + 1;
      while (j < command.length && command[j] !== "`") {
        if (command[j] === "\\") j++;
        j++;
      }
      if (j >= command.length) return false;
      at = j + 1;
      pieces = true;
      continue;
    }
    if (char === "{") {
      // A brace expansion vanishes with the word when one of its alternatives
      // can expand to nothing, and an alternative is itself weighed: a nested
      // brace with an empty branch, or a parameter that can be empty, is one.
      let depth = 0;
      const alternatives: string[] = [];
      let alternative = "";
      let expands = false;
      let j = at;
      for (; j < command.length; j++) {
        const inner = command[j]!;
        if (inner === "\\") { alternative += inner + (command[j + 1] ?? ""); j++; continue; }
        if (inner === "{") {
          depth++;
          if (depth > 1) alternative += inner;
          continue;
        }
        if (inner === "}") {
          depth--;
          if (depth === 0) break;
          alternative += inner;
          continue;
        }
        if (depth === 1 && (inner === "," || (inner === "." && command[j + 1] === "."))) expands = true;
        if (inner === "," && depth === 1) {
          alternatives.push(alternative);
          alternative = "";
          continue;
        }
        alternative += inner;
      }
      if (j >= command.length) return false;
      // A brace with no comma and no range is literal text in both shells:
      // {$x} with x empty leaves the characters {} in the word, so a set
      // before it is not at the word's end (2026-12-02 review).
      if (!expands) return false;
      alternatives.push(alternative);
      if (!alternatives.some(entry => entry === "" || vanishingTail(entry, 0, bash))) return false;
      at = j + 1;
      pieces = true;
      continue;
    }
    return false;
  }
  return pieces;
}

// The index of the closer of an empty parenthesis set, past the whitespace and
// continuations a function header may hold between its two parentheses, or -1
// when the set holds anything else. f ( ), f( ) and function f ( ) are the
// same header to the shell, and its closer ends the name's word.
function emptyParensEnd(command: string, from: number, bash: boolean): number {
  let at = from;
  for (;;) {
    if (bash) at = afterContinuations(command, at);
    const char = command[at];
    if (char === undefined) return -1;
    if (char === ")") return at;
    if (!/\s/.test(char)) return -1;
    at++;
  }
}

// The index of the closing brace of the parameter expansion that opens at
// brace, or null when the expansion has no end this scan can place: bash ends
// a substitution at a closing parenthesis inside one while zsh and dash keep
// it in the expansion's text, so the text after one has no single placement,
// and a backtick or a substitution holds a brace the expansion does not count.
// A quote inside the expansion keeps a brace or parenthesis in it literal, and
// the shells agree on that in the expansion's text, but inside a substitution
// they disagree on where a quoting expansion ends, so a caller that is reading
// a substitution refuses one.
function parameterEnd(command: string, brace: number, failOnQuote = false): number | null {
  let depth = 0;
  let quote = "";
  for (let j = brace; j < command.length; j++) {
    const char = command[j]!;
    // A backslash escapes the next character everywhere but inside single
    // quotes, where every shell keeps it literal and the next apostrophe
    // closes the quote.
    if (char === "\\" && quote !== "'") { j++; continue; }
    if (quote === "\"") {
      // A substitution or a backtick inside a double-quoted expansion runs
      // there, while the expansion's own end stays the shell's to decide. A
      // nested expansion holds quotes of its own, so the quote that would
      // close this one may belong to it instead.
      const inner = char === "$" ? afterContinuations(command, j + 1) : j + 1;
      if (char === "`" || (char === "$" && command[inner] === "(")) return null;
      if (char === "$" && command[inner] === "{") return null;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    // An ANSI-C or locale quoted string holds quotes and escapes of its own,
    // so where the expansion ends after one is this scan's to guess at.
    if (char === "$") {
      const tail = afterContinuations(command, j + 1);
      if (command[tail] === "'" || command[tail] === "\"") return null;
    }
    if (char === "'" || char === "\"") {
      if (failOnQuote) return null;
      quote = char;
      continue;
    }
    if (char === "`" || (char === "$" && command[j + 1] === "(")) return null;
    // A parenthesis inside the expansion ends it differently in each shell,
    // so an expansion holding one is not placed.
    if (char === "(" || char === ")") return null;
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return j;
    }
  }
  return null;
}

// The index of a substitution's opening parenthesis, looking past the line
// continuations the shell removes between a dollar sign and the parenthesis;
// -1 when the dollar sign opens no substitution.
function dollarParen(command: string, dollar: number): number {
  const index = afterContinuations(command, dollar + 1);
  return command[index] === "(" ? index : -1;
}

// The pending heredoc bodies follow their operators in order, starting at
// start. A quoted delimiter leaves its body unexpanded, so only its bounds
// matter; an unquoted one is returned for the scan, which reads its text up to
// its delimiter line and then continues after it. A body that cannot be
// placed, or one holding a closing parenthesis while a substitution is open,
// is read differently by different shells, so nothing is certified for it.
function placeHeredocs(command: string, start: number, pending: Heredoc[],
                       parenInsideFrame: boolean): { index: number; body: Body | null } | null {
  let index = start;
  while (pending.length) {
    const following = pending.shift()!;
    const bounds = heredocBounds(command, index, following, parenInsideFrame && following.quoted);
    if (bounds === null) return null;
    if (following.quoted) {
      index = bounds.resume;
      continue;
    }
    return { index, body: { ...following, ...bounds } };
  }
  return { index, body: null };
}

// Read a backtick substitution's script up to its closing backtick. Within the
// backquoted form a backslash keeps its literal meaning except before $, ` and
// \, where it is removed before the script runs, so the script is returned
// with that one layer taken off. A substitution that never closes has no
// script this scan can name.
function backtickScript(command: string, start: number, insideDouble: boolean): { script: string; end: number } | null {
  let script = "";
  let index = start + 1;
  while (index < command.length) {
    const char = command[index]!;
    if (char === "\\" && index + 1 < command.length) {
      const following = command[index + 1]!;
      // Inside double quotes the outer layer also removes the backslash before
      // a double quote, so that one is taken off here as well.
      const removed = following === "$" || following === "`" || following === "\\"
        || (insideDouble && following === "\"");
      script += removed ? following : char + following;
      index += 2;
      continue;
    }
    if (char === "`") return { script, end: index };
    script += char;
    index++;
  }
  return null;
}

// A zsh glob qualifier list can run code. In a default zsh a parenthesized
// set that ends a glob word and holds no bar and no parenthesis is a
// qualifier list, read after the pattern (BARE_GLOB_QUAL), so it names no
// part of the match and is removed before the match is weighed. The list is
// read qualifier by qualifier: a character that is no qualifier and no
// qualifier's argument makes the list an error the shell refuses, so nothing
// in it runs. e<sep>code<sep>, the same form behind o and O, and +name run
// code (2026-12-02 review, zshexpn "Glob Qualifiers").
type GlobQualifierScan = { codes: string[]; readings?: string[][]; unreadable?: boolean };

type QualifierList = { pattern: string; codes: string[]; call: boolean; dots: boolean };

function qualifierCloser(open: string): string {
  switch (open) {
    case "[": return "]";
    case "{": return "}";
    case "<": return ">";
    case "(": return ")";
    default: return open;
  }
}

function delimitedAt(text: string, start: number): { body: string; end: number } | null {
  const separator = text[start];
  if (separator === undefined) return null;
  const closer = qualifierCloser(separator);
  // A bracket pair nests inside the code: the set closes at the outer bracket,
  // not at one the code itself spells.
  if (closer !== separator) {
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === "\\") { i++; continue; }
      if (text[i] === separator) depth++;
      else if (text[i] === closer) {
        depth--;
        if (depth === 0) return { body: text.slice(start + 1, i), end: i };
      }
    }
    return null;
  }
  const end = text.indexOf(closer, start + 1);
  if (end < 0) return null;
  return { body: text.slice(start + 1, end), end };
}

function expandQuotedStrings(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "$" && (text[i + 1] === "'" || text[i + 1] === "\"")) {
      const quoteChar = text[i + 1]!;
      let j = i + 2;
      let body = "";
      while (j < text.length && text[j] !== quoteChar) {
        if (text[j] === "\\" && j + 1 < text.length) {
          body += text[j]! + text[j + 1]!;
          j += 2;
          continue;
        }
        body += text[j]!;
        j++;
      }
      out += quoteChar === "'" ? ansiText(body) : body;
      i = j;
      continue;
    }
    out += char;
  }
  return out;
}

// What a double-quoted body leaves once the shell has removed its quoting: a
// backslash protects only a dollar, a backtick, a quote, a backslash or a
// continuation, and every other backslash stays part of the text.
function doubleQuotedText(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const char = body[i]!;
    if (char === "\\" && i + 1 < body.length) {
      const next = body[i + 1]!;
      out += /[$\`"\\\n]/.test(next) ? next : char + next;
      i++;
      continue;
    }
    out += char;
  }
  return out;
}

// The shell removes the quotes around any part of a word before the glob
// parser sees it, so a quoted function name is read as the name it quotes.
function removeQuotes(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) { out += text.slice(i); break; }
      out += text.slice(i + 1, close);
      i = close;
      continue;
    }
    if (char === "\"") {
      let j = i + 1;
      let body = "";
      while (j < text.length && text[j] !== "\"") {
        if (text[j] === "\\" && j + 1 < text.length) {
          body += text[j]! + text[j + 1]!;
          j += 2;
          continue;
        }
        body += text[j]!;
        j++;
      }
      if (j >= text.length) { out += text.slice(i); break; }
      out += doubleQuotedText(body);
      i = j;
      continue;
    }
    out += char;
  }
  return out;
}

// The text zsh's glob parser sees once the shell has removed its quoting, in
// the order the shell removes it: a backslash outside a quotation protects the
// character after it, a single quotation holds its text literally, a double
// quotation keeps a backslash unless it protects a dollar, a backtick, a
// quote, a backslash or a continuation, and an ANSI-C quotation decodes its
// escapes as the quote comes off. Stripping every backslash first and
// expanding the quotation afterwards destroys the escapes the quoted string
// owns, which is how \e$'\x3afn\x3a' walked past the scanner (2026-12-02
// review).
function qualifierText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\\" && text[i + 1] === "\n") { i++; continue; }
    if (char === "\\") { out += text[i + 1] ?? ""; i++; continue; }
    if (char === "$" && (text[i + 1] === "'" || text[i + 1] === "\"")) {
      const quoteChar = text[i + 1]!;
      let j = i + 2;
      let body = "";
      while (j < text.length && text[j] !== quoteChar) {
        if (text[j] === "\\" && j + 1 < text.length) {
          body += text[j]! + text[j + 1]!;
          j += 2;
          continue;
        }
        body += text[j]!;
        j++;
      }
      out += quoteChar === "'" ? ansiText(body) : doubleQuotedText(body);
      i = j;
      continue;
    }
    if (char === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) { out += text.slice(i + 1); break; }
      out += text.slice(i + 1, close);
      i = close;
      continue;
    }
    if (char === "\"") {
      let j = i + 1;
      let body = "";
      while (j < text.length && text[j] !== "\"") {
        if (text[j] === "\\" && j + 1 < text.length) {
          body += text[j]! + text[j + 1]!;
          j += 2;
          continue;
        }
        body += text[j]!;
        j++;
      }
      if (j >= text.length) { out += text.slice(i + 1); break; }
      out += doubleQuotedText(body);
      i = j;
      continue;
    }
    out += char;
  }
  return out;
}

const QUALIFIER_NO_ARGUMENT = new Set([
  "/", ".", "@", "=", "p", "*", "F", "r", "w", "x", "A", "I", "E",
  "R", "W", "X", "s", "S", "t", "U", "G", "M", "T", "N", "D", "n", "^", "-", ",",
]);
const QUALIFIER_DELIMITED = new Set(["f", "u", "g", "d", "P"]);
const QUALIFIER_AGE = new Set(["a", "m", "c"]);
const QUALIFIER_SORT_KEY = new Set(["n", "L", "l", "a", "m", "c", "d", "N"]);

function parseQualifierList(text: string): { codes: string[]; call: boolean; dots: boolean } | "invalid" {
  const codes: string[] = [];
  let call = false;
  // zsh's (D) turns GLOB_DOTS on for this pattern, so a leading wildcard can
  // match a dotfile and a hidden store; a ^ negates the qualifiers after it
  // in the sublist, so (^D) leaves dot matching off (2026-12-02 review).
  let dots = false;
  let negated = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "^") { negated = !negated; i++; continue; }
    if (ch === ",") { negated = false; i++; continue; }
    if (QUALIFIER_NO_ARGUMENT.has(ch)) {
      if (ch === "D" && !negated) dots = true;
      i++;
      continue;
    }
    if (ch === "[") {
      const close = text.indexOf("]", i + 1);
      if (close < 0) return "invalid";
      i = close + 1;
      continue;
    }
    // A colon turns the rest of the set into history modifiers, which run
    // nothing; the delimited forms have consumed their own colons already.
    if (ch === ":") return { codes, call, dots };
    if (ch === "e" || ((ch === "o" || ch === "O") && text[i + 1] === "e")) {
      const delimited = delimitedAt(text, ch === "e" ? i + 1 : i + 2);
      if (!delimited) return "invalid";
      codes.push(delimited.body);
      i = delimited.end + 1;
      continue;
    }
    if ((ch === "o" || ch === "O") && text[i + 1] === "+") {
      call = true;
      i += 2;
      while (i < text.length && /[A-Za-z0-9_]/.test(text[i]!)) i++;
      continue;
    }
    if (ch === "o" || ch === "O") {
      const key = text[i + 1];
      if (key === undefined || !QUALIFIER_SORT_KEY.has(key)) return "invalid";
      i += 2;
      continue;
    }
    if (ch === "+") {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j]!)) j++;
      if (j === i + 1) return "invalid";
      call = true;
      i = j;
      continue;
    }
    if (ch === "f") {
      // f takes a chmod-style mode, either an octal with an optional =, + or
      // -, a ugoa prefix with an operator and rights, or a delimited list of
      // comma-separated sub-specs (f:gu+w,o-rx:). The next qualifier starts
      // where the mode ends, so f+0+fn is a mode and a call, and a comma after
      // the mode starts the next OR-ed sublist rather than ending the list:
      // f+0777,+fn runs fn (2026-12-02 review).
      let j = i + 1;
      while (j < text.length && /[ugoa]/.test(text[j]!)) j++;
      if (j < text.length && /[+\-=]/.test(text[j]!)) {
        j++;
        // A symbolic mode's rights are r, w, x, X, s, t, the ugoa classes a
        // mode may copy, and the octal digits a numeric mode may hold
        // (2026-12-02 review).
        while (j < text.length && /[rwxXstugoa0-7?]/.test(text[j]!)) j++;
        i = j;
        continue;
      }
      if (j > i + 1) return "invalid";
      if (/[0-7?]/.test(text[j] ?? "")) {
        while (j < text.length && /[0-7?]/.test(text[j]!)) j++;
        i = j;
        continue;
      }
      const delimited = delimitedAt(text, j);
      if (delimited) {
        i = delimited.end + 1;
        continue;
      }
      return "invalid";
    }
    if (ch === "%") {
      // % selects device files; %b and %c name the kind, and either form
      // leaves the next qualifier to follow at once (N^%+fn calls fn).
      i += text[i + 1] === "b" || text[i + 1] === "c" ? 2 : 1;
      continue;
    }
    if (QUALIFIER_DELIMITED.has(ch)) {
      const next = text[i + 1];
      if (next === undefined) return "invalid";
      // u, g and d take a numeric ID; P takes a delimited string, so a digit
      // after it is its delimiter (2026-12-02 review).
      if (ch !== "P" && /[0-9]/.test(next)) {
        i++;
        while (i < text.length && /[0-9]/.test(text[i]!)) i++;
        continue;
      }
      const delimited = delimitedAt(text, i + 1);
      if (!delimited) return "invalid";
      i = delimited.end + 1;
      continue;
    }
    if (QUALIFIER_AGE.has(ch) || ch === "l") {
      let j = i + 1;
      if (j < text.length && "Mwhmsd".includes(text[j]!)) j++;
      if (text[j] === "+" || text[j] === "-") j++;
      const digits = j;
      while (j < text.length && /[0-9]/.test(text[j]!)) j++;
      if (j === digits) return "invalid";
      i = j;
      continue;
    }
    if (ch === "L") {
      // The unit may stand before the signed size or after it.
      let j = i + 1;
      if (j < text.length && "kKmMpPgGtT".includes(text[j]!)) j++;
      if (text[j] === "+" || text[j] === "-") j++;
      const digits = j;
      while (j < text.length && /[0-9]/.test(text[j]!)) j++;
      if (j === digits) return "invalid";
      if (j < text.length && "kKmMpPgGtT".includes(text[j]!)) j++;
      i = j;
      continue;
    }
    if (ch === "Y") {
      let j = i + 1;
      while (j < text.length && /[0-9]/.test(text[j]!)) j++;
      if (j === i + 1) return "invalid";
      i = j;
      continue;
    }
    return "invalid";
  }
  return { codes, call, dots };
}

function escapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

// The text zsh's glob parser sees after the shell removes quoting escapes and
// expands a quoted string. A backslash the shell keeps is weighed beside the
// form without it, since it can itself be a separator.
function readQualifierText(text: string): { codes: string[]; call: boolean; dots: boolean } | null {
  // The shell removes quoting in one pass before zsh reads the list; the form
  // with a backslash the shell would keep is weighed beside it, since a kept
  // backslash can itself be a separator. A quoted delimiter is no delimiter,
  // so e'...' and e"..." are errors that run nothing.
  const forms = [qualifierText(text), removeQuotes(expandQuotedStrings(text))];
  const codes: string[] = [];
  let call = false;
  let dots = false;
  let valid = false;
  for (const form of forms) {
    const list = form.startsWith("#q") ? form.slice(2) : form;
    const parsed = parseQualifierList(expandQuotedStrings(list));
    if (parsed === "invalid") continue;
    valid = true;
    codes.push(...parsed.codes);
    call = call || parsed.call;
    dots = dots || parsed.dots;
  }
  return valid ? { codes: qualifierCodeForms(codes), call, dots } : null;
}

// The shell removes the quotes around the code before zsh reads it, and zsh
// removes backslashes before it evaluates it, so each code is scanned as
// written and with that layer taken off.
function qualifierCodeForms(codes: readonly string[]): string[] {
  const forms: string[] = [];
  for (const code of codes) {
    forms.push(code);
    const unquoted = code.replace(/\\([\s\S])/g, "$1").replace(/['"]/g, "");
    if (unquoted !== code) forms.push(unquoted);
  }
  return [...new Set(forms)];
}

// Whether a trailing parenthesized set is one zsh reads as a qualifier list:
// EXTENDED_GLOB's # form is unambiguous, and a bare set qualifies only when
// it holds no bar and no parenthesis. A bar or a parenthesis inside a
// quotation or behind a backslash is data the glob parser never reads as a
// separator, so the set is still a list: ls *(e:'cat x | cat':) runs the
// qualifier code in zsh 5.9 (2026-12-02 review).
function bareQualifierSet(text: string): boolean {
  if (text.startsWith("#")) return true;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\\") { i++; continue; }
    // An ANSI-C quotation is read by its own rules: a backslash protects the
    // character after it, so an escaped quote does not end it, and a bar or a
    // parenthesis inside it is data (2026-12-02 review).
    if (char === "$" && text[i + 1] === "'") {
      let j = i + 2;
      while (j < text.length && text[j] !== "'") j += text[j] === "\\" ? 2 : 1;
      if (j >= text.length) return false;
      i = j;
      continue;
    }
    if (char === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) return false;
      i = close;
      continue;
    }
    if (char === "\"") {
      let j = i + 1;
      while (j < text.length && text[j] !== "\"") j += text[j] === "\\" ? 2 : 1;
      if (j >= text.length) return false;
      i = j;
      continue;
    }
    if (char === "|" || char === "(") return false;
  }
  return true;
}

// The last parenthesized set of a glob word, when zsh reads it as a qualifier
// list, with the pattern that remains once the list is taken off.
function trailingQualifierList(pattern: string): QualifierList | null {
  if (!pattern.endsWith(")") || escapedAt(pattern, pattern.length - 1)) return null;
  let depth = 0;
  let open = -1;
  for (let i = pattern.length - 1; i >= 0; i--) {
    if (escapedAt(pattern, i)) continue;
    const char = pattern[i]!;
    if (char === ")") depth++;
    else if (char === "(") {
      depth--;
      if (depth === 0) { open = i; break; }
    }
  }
  if (open < 0) return null;
  let content = pattern.slice(open + 1, pattern.length - 1);
  // BARE_GLOB_QUAL reads a trailing set as qualifiers only without a bar or a
  // parenthesis; EXTENDED_GLOB's (#q...) form is unambiguous.
  if (!bareQualifierSet(content)) return null;
  const extended = content.startsWith("#q");
  if (extended) content = content.slice(2);
  const parsed = parseQualifierList(expandQuotedStrings(content));
  // An invalid list is an error the shell refuses before running anything, so
  // it is neither scanned nor removed from the match.
  if (parsed === "invalid") return null;
  return { pattern: pattern.slice(0, open), codes: parsed.codes, call: parsed.call, dots: parsed.dots };
}

function shellWords(command: string, bash: boolean,
                    qualifiers?: GlobQualifierScan): CommandWord[] | null {
  const words: CommandWord[] = [];
  const emptyWord = (): ShellWord => ({
    text: "", pattern: "", raw: "", glob: false, locale: false, dynamic: false, expression: false,
  });
  let word = emptyWord();
  let commandStart = true;
  let wordStart = true;
  let leadingRedirect = false;
  let quote = "";
  // Each substitution frame carries its own pending heredoc operators and the
  // body it is reading, so a heredoc opened inside $(...) ends there and the
  // outer body resumes where it left off. A frame opened from a body is
  // limited to that body's text: the shell collects the body's raw lines
  // before any expansion in them runs, so a substitution that does not close
  // inside the body cannot be certified. A case inside a frame owns the
  // parentheses that close its patterns, so where the substitution ends
  // depends on case grammar this scan does not follow: no word after one is
  // placed. A frame also remembers how it opened: a substitution's closer joins
  // the word, a subshell's closer is a metacharacter, and a parenthesis glued
  // to a word closes an array assignment in bash and zsh but not in dash, so a
  // comment after that one is not placed.
  type Frame = { quote: string; closer: string; heredocs: Heredoc[]; body: Body | null;
                 limit: number; kind: "substitution" | "subshell" | "array" | "process" | "list";
                 openerIndex: number;
                 arithmetic: number; arithmeticCommand: boolean; arithmeticFor: boolean;
                 commandStart: boolean; leadingRedirect: boolean; region: number;
                 targetDepth: number; targetHasContent: boolean; fragment: boolean;
                 continuationCommand: boolean; assignmentTail: boolean;
                 mayVanish: boolean; savedWordHadText: boolean;
                 savedQuotedField: boolean; savedQuotedNullary: boolean;
                 savedRegionText: boolean; savedRegionNullary: boolean };
  const substitutions: Frame[] = [];
  // A parenthesis that is neither a command nor an arithmetic expression is
  // pattern text in the same word, so it opens no frame: the word is not
  // finished and the command position does not move. The stack holds each
  // group's opener and the frame depth it stood at, so a closer that belongs
  // to a substitution opened inside the group is read by that frame first.
  // A group opened after the `in` of a case is a case pattern: its closer
  // ends the pattern and leaves the arm's body where a program goes.
  const patterns: { openerIndex: number; patternIndex: number; frameDepth: number; caseArm: boolean }[] = [];
  // A qualifier list that calls a function names code this scan cannot read,
  // so the whole command is withheld once the word it ends is finished.
  let qualifierCall = false;
  let heredocs: Heredoc[] = [];
  // The unquoted heredoc body being read, bounded by its delimiter line: its
  // text is data, but the expansions in it still run, so those are scanned.
  let body: Body | null = null;
  const ansiQuote = /\$'((?:[^'\\]|\\[\s\S])*)'/gy;
  let caseInsideFrame = false;
  // How many parentheses of an arithmetic expression are open here. Inside
  // one a double less-than is a shift, not a heredoc operator. One opened by a
  // command-position (( is a command, whose closer ends its word, while one
  // opened by $(( is part of the word around it.
  let arithmetic = 0;
  let arithmeticCommand = false;
  // A command-position ((...)) that follows the for keyword is the one
  // arithmetic expression dash refuses whole, so its names can never become
  // programs there. Every other command-position one holds no name at all.
  let arithmeticFor = false;
  // The word most recently finished, and whether it stood where a program
  // does, so the (( that follows it is placed. A word that was only a
  // command-line assignment is a prefix, and the word after it still stands
  // where a program does.
  let previousWord = "";
  let previousCommandStart = false;
  // A case statement is read across the lines that follow its `in`: the arms
  // begin after it and after each `;;`, and a parenthesis there is the arm's
  // pattern, not a subshell, wherever the line breaks fall (2026-12-02
  // review). `case` holds until its `in` is finished, the arms hold until
  // `esac`, and an arm's parenthesis clears the pending position until the
  // next `;;`.
  let caseWord = false;
  // How many case statements are open. A case inside an arm nests, and only
  // the matching esac closes one (2026-12-02 review).
  let caseDepth = 0;
  let casePatternPending = false;
  // The next word is a redirection's target: an operand like any other, never
  // a program, and it leaves the command position where the operator found it.
  // The depth is the frame depth the operator stood at, so a target that holds
  // a substitution stays open until its suffix finishes at that depth, and the
  // words inside the substitution are not mistaken for the target itself.
  let redirectionTargetDepth = -1;
  // Whether the target word already holds a substitution or another part: a
  // word boundary after one ends the target even with no text of its own.
  let targetHasContent = false;
  // A substitution inside a target is one region of words: the outer segment
  // looks past it, while the script inside it is inspected on its own.
  let regionCounter = 0;
  // The text after a frame that was opened mid-word is the tail of that word:
  // it moves no command position of its own, and it is the program the word
  // names when the word stood where one goes and was no assignment.
  let fragmentWord = false;
  let fragmentCommand = false;
  let fragmentAssignment = false;
  // Whether the word being built holds a part that cannot expand to nothing.
  // An unquoted parameter expansion can leave no word at all, and inside
  // double quotes only $@ does. A word made only of those vanishes when they
  // are empty, and then the next word stands where a program goes. The state
  // belongs to the word around a frame, so opening a frame resets it and
  // closing one restores it.
  let wordHadText = false;
  // What the word's double-quoted parts contribute: a region holding text
  // keeps it; one holding only the list forms ($@, ${arr[@]}) yields no word
  // at all, and such a region zeroes the empty fields other quoted regions
  // would keep. An unquoted list moves no quoted field.
  let wordQuotedField = false;
  let wordQuotedNullary = false;
  // What a double-quoted region being read contributes: text, or a list
  // form's no word at all. A region with neither keeps one empty field.
  let quotedText = false;
  let quotedNullary = false;
  // A parameter expansion's own characters say nothing about whether the word
  // survives; the expansion was already weighed whole at its dollar sign.
  let textSuppressedUntil = -1;
  // An expansion may yield any text, empty included, so it stands in the word's
  // pattern as a wildcard rather than as the characters it is written with: a
  // leading-dot store name split by an expansion is still weighed whole
  // (2026-12-02 review).
  let patternSuppressedUntil = -1;
  // Whether the word being finished keeps a field: text that cannot vanish,
  // or a quoted field no quoted list zeroed.
  function keepsField(): boolean {
    return wordHadText || (wordQuotedField && !wordQuotedNullary);
  }
  // Whether the command segment's own word takes a compound command, so a
  // parenthesis at the start of a word stands where a subshell does. time and
  // repeat may put an option or a count between that word and the
  // parenthesis, and coproc may put its name there; those words are passed
  // over, while a segment whose command word is an ordinary program is not:
  // a parenthesis after a completed command word is that word's pattern text,
  // not a subshell of the segment (2026-12-02 review).
  // What an opener itself takes may stand between it and what it opens:
  // time's options and the loop keyword that follows, repeat's count in any
  // arithmetic spelling with a keyword after the count, coproc's one name
  // (bash 4 reads it before the compound command it runs), and a zsh short
  // loop's names between for or select and its list. Everything else between
  // an opener and its parenthesis is that opener's operand, so the walk stops
  // there (2026-12-02 review).
  function openerToken(text: string, between: readonly string[]): boolean {
    if (text === "coproc") {
      return between.length <= 1
        && between.every(entry => /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry));
    }
    if (text === "repeat") {
      return between.every((entry, index) => index === between.length - 1
        || LIST_KEYWORDS.test(entry) || /^(?:for|select)$/.test(entry));
    }
    if (text === "time") {
      return between.every(entry => /^-/.test(entry) || LIST_KEYWORDS.test(entry)
        || /^(?:for|select)$/.test(entry));
    }
    if (text === "for" || text === "select") {
      return between.every(entry => /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry)
        || entry === "in");
    }
    return between.every(entry => /^-/.test(entry) || /^\d+$/.test(entry));
  }
  // Whether the words up to startAt stand where a compound command may open.
  // A keyword that is not itself at a command start is still an opener when
  // everything before it is that opener's own prefix: time time, repeat 1
  // time, time for x and repeat 1 for x all open their body (2026-12-02
  // review).
  function chainBehind(startAt: number): boolean {
    let between: string[] = [];
    for (let at = startAt; at >= 0; at--) {
      const word = words[at]!;
      if (word.redirection || word.region) continue;
      if (word.commandStart) {
        // A case keyword is not one of the wrappers this walk models, and
        // the word after it is the statement's subject, which the shells
        // take as literal text rather than running or matching, so a
        // parenthesis there is pattern text (2026-12-02 review).
        return COMPOUND_OPENERS.test(word.text) && openerToken(word.text, between);
      }
      if (COMPOUND_OPENERS.test(word.text)) {
        if (!openerToken(word.text, between)) return false;
        between = [];
        continue;
      }
      between.push(word.text);
      // A zsh short loop may name any number of variables, so the walk back
      // reaches the opener through all of them; the bound only keeps a
      // pathological list finite (2026-12-02 review).
      if (between.length > 256) return false;
    }
    return false;
  }
  // Whether the parenthesis at this point is a zsh short loop's word list: for
  // or select stands where a program can, at any number of names, and the
  // list's words are data, with the body after it standing where a program
  // goes (2026-12-02 review).
  function shortLoopList(): boolean {
    for (let at = words.length - 1; at >= 0; at--) {
      const word = words[at]!;
      if (word.redirection || word.region) continue;
      if (/^(?:for|select)$/.test(word.text)) {
        return word.commandStart || chainBehind(at - 1);
      }
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(word.text)) return false;
    }
    return false;
  }
  function finish() {
    const targetHere = redirectionTargetDepth >= 0 && substitutions.length <= redirectionTargetDepth;
    const frameRegion = substitutions.at(-1)?.region ?? 0;
    if (word.raw && targetHere) {
      words.push({ ...word, commandStart: false, redirection: true,
        ...(frameRegion ? { region: frameRegion } : {}) });
      redirectionTargetDepth = -1;
      targetHasContent = false;
      fragmentWord = false;
      fragmentCommand = false;
      fragmentAssignment = false;
      word = emptyWord();
      wordStart = true;
      return;
    }
    if (targetHere && targetHasContent) {
      // The target's text ended with a substitution; this boundary ends the
      // target word, and the word after it is the command's own.
      redirectionTargetDepth = -1;
      targetHasContent = false;
    }
    if (word.raw) {
      // The scan removes a continuation before the word it joins, so the
      // word here is the one the shells read.
      if (substitutions.length && word.raw === "case") caseInsideFrame = true;
      // A list keyword leaves the next word where a program stands, so a for
      // that opens a loop after then, do or else still places its arithmetic.
      // The keyword counts only where it is itself the command word: an
      // operand that happens to spell one (grep's search word, for one) is
      // not a keyword.
      const commandWord = commandStart && !leadingRedirect && !fragmentWord;
      const tailCommand = fragmentWord && fragmentCommand;
      const assignment = assignmentWord(word.text);
      // A region's words keep their own redirection marks; the region itself
      // is what the segment around them looks past. A fragment is the tail of
      // a word split around a substitution: the tail of a word that stood
      // where a program goes names that program, the tail of an assignment is
      // still the assignment, and neither moves the command position twice.
      // A tail that adds no text continues the word already recorded: it
      // names no program and answers no operand, so it is not a word of its
      // own. Its state still moves the command position below.
      if (!fragmentWord || word.text !== "") {
        words.push({ ...word, commandStart: fragmentWord ? tailCommand : commandWord,
          ...(frameRegion ? { region: frameRegion } : {}),
          ...(fragmentWord ? { fragment: true } : {}),
          ...(fragmentAssignment ? { assignmentTail: true } : {}) });
      }
      if (!fragmentWord) {
        // A case and the words that carry it: the case's `in` begins the
        // arms, and `esac` ends them. An arm's pattern may hold a word that
        // spells `in` or `case` as data, and only the word after the case's
        // own `in` moves the state.
        // A case opens where a program can, so one behind time or repeat
        // counts too, and it nests: only the esac where a program can stand
        // closes the innermost one, while an esac that is an ordinary argument
        // closes nothing (2026-12-02 review).
        if (word.text === "case" && (commandWord || chainBehind(words.length - 2))) caseWord = true;
        else if (caseWord && word.text === "in") {
          caseWord = false;
          caseDepth++;
          casePatternPending = true;
        } else if (caseDepth > 0 && word.text === "esac"
            && (commandWord || chainBehind(words.length - 2))) {
          caseDepth--;
          casePatternPending = false;
        }
        previousWord = word.text;
        previousCommandStart = commandWord;
        // A word made only of expansions may vanish before the shell reads
        // the next word, so that word still stands where a program goes.
        const vanishingWord = !keepsField() && !assignment;
        commandStart = leadingRedirect
          || (commandWord && (assignment || vanishingWord || LIST_KEYWORDS.test(word.text)));
        leadingRedirect = false;
      } else if (tailCommand) {
        // The tail was the program unless its word may vanish, and an
        // assignment tail is still a prefix, so the word after it stands
        // where a program goes.
        commandStart = assignment || !keepsField();
        leadingRedirect = false;
      }
    }
    fragmentWord = false;
    fragmentCommand = false;
    fragmentAssignment = false;
    textSuppressedUntil = -1;
    patternSuppressedUntil = -1;
    word = emptyWord();
    wordStart = true;
  }
  for (let i = 0; i < command.length; i++) {
    let c = command[i]!;
    const next = command[i + 1];
    const open = substitutions.at(-1);
    if (open && i >= open.limit) return null;
    if (body && i >= body.end) {
      // The body's delimiter line ends it: whatever is still open inside it
      // was cut off by the shell's collection of the raw lines, and the
      // command after it reads as new input.
      const resume = body.resume;
      body = null;
      commandStart = true;
      wordStart = true;
      leadingRedirect = false;
      // A body's words are no part of the word after the delimiter line: the
      // fragment a substitution in the body left behind ends with the body.
      wordHadText = false;
      wordQuotedField = false;
      wordQuotedNullary = false;
      quotedText = false;
      quotedNullary = false;
      fragmentWord = false;
      fragmentCommand = false;
      fragmentAssignment = false;
      const placed = placeHeredocs(command, resume, heredocs, substitutions.length > 0);
      if (placed === null) return null;
      body = placed.body;
      i = placed.index - 1;
      continue;
    }
    if (!quote && c === ")" && !body && arithmetic === 0 && patterns.length
        && patterns[patterns.length - 1]!.frameDepth === substitutions.length) {
      // A glob group's closer is pattern text: the word continues and the
      // command position does not move. A set that ends the word is the one
      // zsh reads as a qualifier list, so only that one is scanned for code;
      // its text is read as the shell hands it to the glob parser, with the
      // quoting escapes removed and a quoted string expanded.
      const group = patterns.pop()!;
      word.raw += c;
      word.text += c;
      growPattern(word, ")");
      word.glob = true;
      if (group.caseArm) {
        // The arm's parenthesis ends its pattern word wherever the body
        // starts, glued to it or not: case x in (x)eval runs eval as the
        // arm's command (2026-12-02 review).
        finish();
        commandStart = true;
        wordStart = true;
        previousWord = "";
        previousCommandStart = false;
        // The arm's body follows its pattern; the next pattern starts after
        // the `;;` that ends this body, and until then a parenthesis in the
        // body is a subshell.
        casePatternPending = false;
        continue;
      }
      wordStart = false;
      const after = i + 1 < command.length ? command[i + 1]! : "";
      const setText = command.slice(group.openerIndex + 1, i).replace(/\\\n/g, "");
      // The shell expands the set before it reads a qualifier list from it, so
      // a parameter or a substitution can spell the marker and its code in a
      // text this scan never sees; the word is refused rather than read as an
      // ordinary group (zsh 5.9, 2026-12-02 review). Only a set behind pattern
      // text is a qualifier list at all: a parenthesis that opens its word is
      // a pattern or a case subject, whose words the shell expands before it
      // matches and reads no code from. An ANSI-C quotation is decoded here,
      // so its dollars are data rather than an expansion.
      const staticSet = setText.replace(/\$'(?:[^'\\]|\\.)*'/g, "")
        .replace(/'[^']*'/g, "").replace(/\\./g, "");
      if (group.patternIndex > 0 && /[$`]/.test(staticSet)) { word.fuzzy = true; continue; }
      const extended = setText.startsWith("#q");
      // EXTENDED_GLOB's flags (#i, (#a1), (#b), (#m)) name no part of the
      // match either: zsh applies them to the pattern, and a shell without
      // the option refuses the pattern before matching anything. Only the #q
      // form carries qualifier code, and the flags change the match wherever
      // the set stands, an outer group included, so the word is refused
      // rather than cleared (2026-12-02 review).
      if (!extended && setText.startsWith("#")) {
        word.pattern = word.pattern.slice(0, group.patternIndex);
        word.fuzzy = true;
        continue;
      }
      if (!patterns.some(open => open.frameDepth === substitutions.length)) {
        // The set is a qualifier list when the word ends at its closer, either
        // outright or after a suffix that expands to nothing. A parenthesis
        // after the closer opens another group in the same word, so the set is
        // pattern text and not a list, and a quotation continues the word too:
        // vanishingTail weighs an empty one as nothing and one holding text as
        // literal (2026-12-02 review). EXTENDED_GLOB's #q form is a qualifier
        // list wherever it stands, even beside another set (2026-12-02
        // review), and a bare set holding a bar or a parenthesis is an
        // alternation the shell matches instead.
        const listEnd = extended || after === "" || /[\s;&|<>)]/.test(after)
          || vanishingTail(command, i + 1, bash);
        if (listEnd && bareQualifierSet(setText)) {
          const list = readQualifierText(setText);
          if (list) {
            if (list.call) qualifierCall = true;
            if (qualifiers) qualifiers.codes.push(...list.codes);
            // bash with extglob reads a set behind ?, *, +, @ or ! as a
            // group, so the word keeps that reading beside the qualifier one
            // (2026-12-02 review).
            if (bash && group.openerIndex > 0
                && /[?*+@!]/.test(command[group.openerIndex - 1]!)) {
              word.extglob = word.pattern;
            }
            // The set names no part of the match in zsh, so it is removed from
            // the pattern before the word is weighed: *(ts) is the word * with
            // a qualifier, and .netr[c](N) keeps only the text before the set.
            // (D) turns GLOB_DOTS on for this pattern, so a leading wildcard
            // reaches a dotfile and the word is weighed as dot-matching
            // (2026-12-02 review).
            if (list.dots) word.dotGlob = true;
            word.pattern = word.pattern.slice(0, group.patternIndex);
          }
        }
      }
      continue;
    }
    if (!quote && open && c === ")" && !body && arithmetic === 0) {
      // The word before the parenthesis is finished first, so a word glued to
      // the closer is recorded, and then the closer ends the substitution.
      finish();
      // An operator still waiting for its body cannot be placed across the
      // closer: the shells collect the raw lines before any expansion in them
      // runs, so where the body begins depends on the shell.
      if (heredocs.length) return null;
      const frame = substitutions.pop()!;
      quote = frame.quote;
      body = frame.body;
      heredocs = frame.heredocs;
      arithmetic = frame.arithmetic;
      arithmeticCommand = frame.arithmeticCommand;
      arithmeticFor = frame.arithmeticFor;
      // The word and command position inside the frame do not belong to the
      // context outside it: a frame that stood where a redirection's operand
      // goes leaves the next word as the command, and one opened inside a
      // command word leaves the next word where that word began.
      // A frame opened mid-word leaves the next word where that word began,
      // and when the word's tail was the program the next word is an operand.
      // A frame that stood in a redirection's target is no part of a command
      // word, and a word made only of expansions may vanish before the next
      // word is read, so neither moves the command position. A parenthesis
      // closing an array assignment or a function header is no tail.
      const inTargetFrame = frame.targetDepth === substitutions.length;
      const tailWasProgram = frame.fragment && frame.continuationCommand
        && !inTargetFrame && !frame.mayVanish
        && (frame.kind === "substitution" || frame.kind === "process");
      commandStart = (frame.kind === "subshell" || frame.kind === "list"
          || frame.commandStart || frame.leadingRedirect)
        && !tailWasProgram;
      leadingRedirect = false;
      // A redirection inside the frame belongs to the frame, not to the word
      // around it: the target the frame stood in resumes where it left off.
      redirectionTargetDepth = frame.targetDepth;
      targetHasContent = frame.targetHasContent;
      // A frame opened mid-word ends in that word's tail: the tail of a word
      // that stood where a program goes names that program, and the tail of an
      // assignment is still the assignment. The parentheses of an array
      // assignment or a function header end the word they close, and what
      // follows starts a new one where a program goes.
      const headerClose = frame.kind === "array";
      if (headerClose) {
        fragmentWord = false;
        fragmentCommand = false;
        fragmentAssignment = false;
      } else {
        fragmentWord = frame.fragment;
        fragmentCommand = frame.continuationCommand;
        fragmentAssignment = frame.assignmentTail;
      }
      // The word around the frame keeps its own text: the frame's words lend
      // it nothing, and a quoted substitution contributes a field of its own,
      // which a quoted list elsewhere in the word can zero.
      wordHadText = frame.savedWordHadText;
      wordQuotedField = frame.savedQuotedField;
      wordQuotedNullary = frame.savedQuotedNullary;
      // The double-quoted region outside the frame resumes its own accounting:
      // a list it already held still zeroes the empty fields around it.
      quotedText = frame.savedRegionText;
      quotedNullary = frame.savedRegionNullary;
      if (headerClose) {
        commandStart = true;
        wordHadText = false;
        wordQuotedField = false;
        wordQuotedNullary = false;
      }
      // A subshell's closer ends its word, so a comment can start right after
      // it; a substitution's and a process substitution's closer joins the
      // word. A glued parenthesis closes an array assignment, and only zsh
      // starts a comment after that one, with a continuation between them
      // removed first.
      const after = bash ? afterContinuations(command, i + 1) : i + 1;
      if (frame.kind === "array" && command[after] === "#") return null;
      wordStart = headerClose || frame.kind === "subshell" || frame.kind === "list";
      continue;
    }
    if (arithmetic > 0) {
      // Arithmetic parentheses nest. zsh reads a quoted operand that bash and
      // dash refuse, so a quote inside the expression is not placed. A
      // parameter expansion is read whole or refused: a parenthesis inside it
      // ends the expression differently in each shell, and a dollar split from
      // its brace by a continuation still expands in bash.
      if (c === "$") {
        const brace = afterContinuations(command, i + 1);
        if (command[brace] === "{") {
          // A command-position ((...)) outside a for loop's holds no
          // expansion at all: dash reads one as the program of a nested
          // subshell. A quote inside the expansion ends it differently in
          // each shell, so it is not placed either.
          if (arithmeticCommand && !arithmeticFor) return null;
          const end = parameterEnd(command, brace, true);
          if (end === null) return null;
          i = end;
          continue;
        }
        // A variable reference is arithmetic text; a substitution or a
        // backtick is scanned by the branches below.
        if (dollarParen(command, i) < 0 && command[i + 1] !== "`") continue;
      } else if (c === "'" || c === "\"") {
        return null;
      } else if (c === "(") {
        arithmetic++;
        continue;
      } else if (c === ")") {
        arithmetic--;
        if (arithmetic === 1 && command[afterContinuations(command, i + 1)] !== ")") {
          // The shells fall back to nested subshells for arithmetic they
          // cannot parse, and a single closer with no partner may be theirs.
          return null;
        }
        if (arithmetic === 0) {
          if (arithmeticCommand) {
            // A command-position ((...)) is a command: its closer ends the
            // word, so a comment can start right after it.
            finish();
            wordStart = true;
            commandStart = true;
            arithmeticCommand = false;
          } else {
            // A $((...)) is part of the word around it: its closer joins the
            // word, so a comment cannot start right after it.
            wordStart = false;
          }
        }
        continue;
      } else if (c !== "`") {
        // Arithmetic that holds something arithmetic cannot (a dot, a brace,
        // a quote) is where the shells fall back to nested subshells, so only
        // operators, numbers, names and subscripts are placed. A
        // command-position ((...)) outside a for loop's holds no name at all:
        // dash reads a name there as the program of a nested subshell, while
        // bash reads a variable, so neither reading is certified.
        // A hash is a base-N literal only right after a digit. Any other one
        // is a comment wherever a shell bails out to nested subshells, which
        // would leave the text after it unread.
        if (c === "#" && !/[0-9]/.test(command[i - 1] ?? "")) return null;
        // A double less-than is a shift in bash, but a shell that bails out
        // to nested subshells may read it as a heredoc operator there, so a
        // command-position expression holding one is not placed.
        if (arithmeticCommand && !arithmeticFor && c === "<" && command[i + 1] === "<") return null;
        const allowed = arithmeticCommand && !arithmeticFor
          ? /[0-9\s+\-*/%<>=!&|^~?:,#;[\]]/
          : /[\w\s+\-*/%<>=!&|^~?:,#;[\]]/;
        if (!allowed.test(c)) return null;
        continue;
      }
    }
    if (bash && !quote && substitutions.length && c === "$") {
      // bash ends the substitution at a parenthesis inside an unquoted
      // parameter expansion, while zsh and dash keep it in the expansion's
      // text, so the words after one are not placed. A continuation between
      // the dollar and the brace does not change the reading, and an expansion
      // in a heredoc body runs like any other.
      const brace = afterContinuations(command, i + 1);
      if (command[brace] === "{" && parameterEnd(command, brace, true) === null) return null;
    }
    if (body) {
      // Inside an unquoted heredoc body every character is data except the
      // expansions the shell still performs: $(...) and backticks run there,
      // so those are scanned as code and the rest is passed over, even inside
      // a substitution that opened the body. A backslash escapes a dollar, a
      // backtick or a backslash, and a backslash before the line break joins
      // the next line to this one.
      if (c === "\\" && next !== undefined) {
        if (next === "\n" || next === "$" || next === "`" || next === "\\") {
          i++;
          continue;
        }
      }
      if (c === ")" && substitutions.length) {
        // bash 3.2 ends the substitution here and zsh reads the parenthesis
        // as data, so no command after it can be certified.
        return null;
      }
      if (!(c === "$" && dollarParen(command, i) >= 0) && !(bash && c === "`")) continue;
    }
    const parameterBrace = !quote && c === "$" ? afterContinuations(command, i + 1) : i + 1;
    if (!quote && c === "$" && command[parameterBrace] === "{") {
      // An unquoted parameter expansion is read whole: a space or a hash in
      // its text is neither a word break nor a comment. Outside a
      // substitution a quote in the expansion keeps its braces literal in
      // every shell; inside one the shells disagree, so it is not placed. The
      // expansion stays in the word's text, and a value inside it that this
      // scan cannot place withholds the command rather than reading the text
      // after it wrong. A continuation between the dollar and the brace is
      // removed by the shell before it reads the expansion.
      const end = parameterEnd(command, parameterBrace, substitutions.length > 0);
      if (end === null) return null;
      const inner = command.slice(i, end + 1);
      word.raw += inner;
      word.text += bash ? inner.replace(/\\\n/g, "") : inner;
      // The expansion may yield any text, empty included, so the pattern keeps
      // a wildcard where it stands rather than the characters it is written
      // with: a leading-dot store name split by an expansion is still weighed
      // whole.
      growPattern(word, "*");
      word.dynamic = true;
      // A count or a special parameter always spells text, so the word around
      // it can never vanish; every other expansion may be empty.
      if (textExpansion(command, i)) wordHadText = true;
      wordStart = false;
      i = end;
      continue;
    }
    if (bash && !quote && c === "$" && next === "\\") {
      // The shells remove a continuation before they read the operator beside
      // it, so an unquoted dollar split from an ANSI-C or locale quote is
      // quoting this scan would have to guess at. Inside double quotes the
      // quote it meets there is literal text in every shell.
      const tail = afterContinuations(command, i + 1);
      if (tail > i + 1 && (command[tail] === "'" || command[tail] === "\"")) return null;
    }
    if (c === "$" && quote === "\"" && dollarParen(command, i) > i + 1) {
      // bash removes the continuation and runs a substitution here; zsh keeps
      // the dollar-parenthesis literal in the quoted text, so neither reading
      // is certified.
      return null;
    }
    if (bash && !quote && c === "<" && next === "\\") {
      const tail = afterContinuations(command, i + 1);
      if (tail > i + 1 && command[tail] === "<") return null;
    }
    if (quote === "\"" && c === "$") {
      const brace = afterContinuations(command, i + 1);
      if (command[brace] === "{") {
        // bash removes a continuation between the dollar and the brace and
        // expands the parameter; zsh keeps the text literal.
        if (brace > i + 1) return null;
        // A quote inside a parameter expansion inside double quotes makes the
        // end of that quoting depend on the shell, so the expansion's text is
        // checked whole before any word is read from it. A backslash escapes
        // the character after it, so an escaped brace closes nothing, and a
        // backtick or a substitution holds a brace the expansion does not
        // count, so neither is placed.
        let depth = 1;
        for (let j = brace + 1; j < command.length; j++) {
          const inner = command[j]!;
          if (inner === "\\") { j++; continue; }
          if (inner === "`" || (inner === "$" && command[j + 1] === "(")) return null;
          if (inner === "{") depth++;
          else if (inner === "}") {
            depth--;
            if (depth === 0) break;
          } else if (inner === "\"" || inner === "'" || inner === "(" || inner === ")") return null;
        }
      }
    }
    if (!quote && c === "#" && wordStart
        && !patterns.some(open => open.frameDepth === substitutions.length)) {
      // A comment runs to the end of the line and holds no shell words. Inside
      // a glob group a # is pattern text.
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
      continue;
    }
    if (bash && c === "`" && quote !== "'") {
      // A backtick substitution has its own escaping layer, so its script is
      // taken out, that layer is removed, and the script is scanned on its own.
      const inTarget = redirectionTargetDepth === substitutions.length;
      // The command position outside the list is saved before the word is
      // finished, as a frame saves it: the context outside the list decides
      // where the next word stands, and the tail after the list is the word
      // continuing.
      const outerCommandStart: boolean = commandStart;
      const outerLeadingRedirect: boolean = leadingRedirect;
      const outerWordHadText: boolean = wordHadText;
      const outerQuotedField: boolean = wordQuotedField;
      const outerQuotedNullary: boolean = wordQuotedNullary;
      // A list ends in its word's tail, and the tail is the program if the
      // word stood where one goes and was no assignment. A quoted list keeps
      // a word of its own even when it expands to nothing.
      const headAssignment: boolean = assignmentWord(word.text) || fragmentAssignment;
      const continuationCommand: boolean = (outerCommandStart && !outerLeadingRedirect && !headAssignment)
        || (fragmentWord && fragmentCommand);
      const mayVanish: boolean = !keepsField() && quote !== "\"";
      word.raw += c;
      word.dynamic = true;
      finish();
      wordHadText = false;
      wordQuotedField = false;
      wordQuotedNullary = false;
      if (inTarget) {
        // The target word continues past the list, and the list's own words
        // form a region the outer segment looks past but still inspects.
        redirectionTargetDepth = substitutions.length;
        targetHasContent = true;
      }
      const inner = backtickScript(command, i, quote === "\"");
      if (inner === null) return null;
      const innerWords = shellWords(inner.script, bash, qualifiers);
      if (innerWords === null) return null;
      // The list runs as its own command, so its words form a region of their
      // own. A region the list already holds is given a fresh id: its scan
      // counted from zero, so its ids would collide with this list's here.
      const region = ++regionCounter;
      const remapped = new Map<number, number>();
      words.push(...innerWords.map(innerWord => {
        if (!innerWord.region) return { ...innerWord, region };
        let fresh = remapped.get(innerWord.region);
        if (fresh === undefined) {
          fresh = ++regionCounter;
          remapped.set(innerWord.region, fresh);
        }
        return { ...innerWord, region: fresh };
      }));
      // Text glued after the list is that word's tail, whether or not the word
      // held text before the list; a word boundary clears the mark.
      fragmentWord = true;
      fragmentCommand = continuationCommand;
      fragmentAssignment = headAssignment;
      // A list that ended a word's tail as its program leaves the next word
      // an operand, as a substitution frame does, unless the word may vanish
      // or stood in a redirection's target.
      commandStart = (outerCommandStart || outerLeadingRedirect)
        && !(continuationCommand && !inTarget && !mayVanish);
      leadingRedirect = false;
      // The word around the list keeps its own text; a list inside double
      // quotes is a field of that word whatever its output.
      wordHadText = outerWordHadText;
      wordQuotedField = outerQuotedField;
      wordQuotedNullary = outerQuotedNullary;
      if (quote === "\"") wordQuotedField = true;
      if (body && inner.end >= body.end) {
        // A backtick opened from a body must close inside that body: the
        // shell collects the body's raw lines before it expands them, so a
        // delimiter line inside the backtick ends the body before it runs.
        return null;
      }
      i = inner.end;
      wordStart = false;
      continue;
    }
    // The character before this one with the continuations the shell removes
    // between them taken out, so < and > are recognized when a line break
    // stands between them and the parenthesis.
    const before = bash ? previousSignificant(command, i) : command[i - 1];
    // A parenthesis opens a process substitution only where the shell reads
    // one: unquoted, and as the character itself, never as the parenthesis of
    // an arithmetic expansion glued to a redirection.
    const processSubstitution = !quote && c === "(" && (before === "<" || before === ">");
    if (quote !== "'" && ((c === "$" && dollarParen(command, i) >= 0)
        || (!quote && c === "(" && (substitutions.length || word.raw !== ""
            || fragmentWord || processSubstitution || patterns.length > 0 || wordStart)))) {
      const first = c === "$" ? dollarParen(command, i) : i;
      const second = bash ? afterContinuations(command, first + 1) : first + 1;
      if (!processSubstitution && command[second] === "("
          && !patterns.some(open => open.frameDepth === substitutions.length)
          && (c === "$" || (wordStart && (commandStart || chainBehind(words.length - 1)))
              || (word.raw === "for" && (commandStart || chainBehind(words.length - 1))))) {
        // $(( or a command-position (( opens an arithmetic expression, whose
        // parentheses nest and in which a double less-than is a shift. A
        // continuation between the two parentheses is removed first. A
        // parenthesis behind < or > is never arithmetic: the shells read it
        // as a process substitution of a subshell.
        if (redirectionTargetDepth === substitutions.length && arithmetic === 0) {
          // The target's text continues through the arithmetic expansion and
          // any suffix; the word boundary outside the expression ends it.
          word.raw += c;
          word.dynamic = true;
        }
        i = second;
        if (arithmetic === 0) {
          arithmeticCommand = c === "(";
          arithmeticFor = c === "(" && ((previousWord === "for"
            && (previousCommandStart || chainBehind(words.length - 1)))
            || (word.raw === "for" && (commandStart || chainBehind(words.length - 1))));
        }
        word.dynamic = true;
        arithmetic += 2;
        continue;
      }
      // A parenthesis behind < or > opens a process substitution, which joins
      // the word like a substitution does. A parenthesis at the start of a
      // word opens a function header when its next character is its closer and
      // the word before it stood where a program goes, with or without a space
      // between them, whatever the name's spelling; one glued to an equals sign
      // that begins an assignment word at command position closes an array
      // assignment; and one glued to a word whose next character is its closer
      // closes a function header. Each ends its word, so what follows starts a
      // new one where a program goes. A parenthesis at the start of a word also
      // opens a subshell where the command position is open or the segment's
      // command word takes a compound command (time, coproc, repeat, a list
      // keyword, for or select), and it opens a case pattern after the `in` of
      // a `case`, whose closer leaves the arm's body where a program goes.
      // Every other parenthesis is pattern text in the same word, never a
      // command of its own; whether a trailing set is a qualifier list is
      // decided when the word ends (2026-12-02 review).
      const emptyEnd = emptyParensEnd(command, second, bash);
      // zsh takes every word before an empty parenthesized set in the segment
      // as a name of the functions it defines, and the name may be built by an
      // expansion or a quotation; bash and dash take one name where a program
      // goes or after function, time or repeat. The union is what the scan
      // reads, since a command a shell refuses runs nothing (2026-12-02
      // review).
      const closesHeader = emptyEnd >= 0 && wordStart
        && previousWord !== ""
        && !patterns.some(open => open.frameDepth === substitutions.length);
      // A parenthesis where a case arm's pattern begins is the arm's own,
      // whether it follows the `in` directly or starts the next line after a
      // `;;` at command position, where a subshell would otherwise be read.
      // Only the pending arm start makes it a pattern: the word `in` inside
      // an arm's body is data, so `repeat in (...)` there is the subshell it
      // looks like (2026-12-02 review).
      const atCasePattern = wordStart && word.raw === ""
        && casePatternPending && caseDepth > 0;
      const kind: "substitution" | "process" | "array" | "subshell" | "list" | "pattern"
        = c === "$" ? "substitution"
        : processSubstitution ? "process"
        : patterns.some(open => open.frameDepth === substitutions.length) ? "pattern"
        : atCasePattern ? "pattern"
        : before === "=" && commandStart ? "array"
        // A glued parenthesis closes a function header wherever a word stands
        // beside it, so the second of two names and a name behind time or
        // repeat count too (2026-12-02 review).
        : !wordStart && emptyEnd >= 0 && (commandStart || previousWord !== "") ? "array"
        : closesHeader ? "array"
        // A zsh short loop's parenthesis is its word list, data before the
        // body, rather than a subshell (2026-12-02 review).
        : wordStart && shortLoopList() ? "list"
        : wordStart && (commandStart || chainBehind(words.length - 1)) ? "subshell"
        : "pattern";
      // bash reads `coproc name ( ... )` as a named coprocess whose command is
      // the subshell, and zsh takes coproc's command as a simple command, so
      // the parenthesis after it is an argument the shell globs, and zsh 5.9
      // reads the globbed word as the hidden env store's own name while bash
      // refuses it as a syntax error. Both readings are weighed, the second
      // as a word of its own, built the way the shell removes quotes and
      // expands the word: a coproc behind an opener, a second group, a
      // quotation, a parameter or a brace expansion is read the same way
      // (2026-12-02 review).
      const segment = [...words].reverse();
      const coprocSegment = segment.findIndex(token => token.commandStart);
      if (kind === "subshell" && qualifiers && !commandStart
          && (coprocSegment < 0 ? segment : segment.slice(0, coprocSegment + 1))
            .some(token => token.text === "coproc")) {
        const reading = globReadingAt(command, i);
        if (reading === null) qualifiers.unreadable = true;
        else (qualifiers.readings ??= []).push(reading);
      }
      if (kind === "pattern") {
        // The group opens inside the word: it finishes nothing and moves no
        // command position. The text before the opener, the alternatives and
        // the text after the closer form one word, which is what names what
        // the word can match. A group after the `in` of a `case` is a case
        // pattern, whose word opens the command position when it ends.
        const caseArm = atCasePattern;
        patterns.push({ openerIndex: i, patternIndex: word.pattern.length,
          frameDepth: substitutions.length, caseArm });
        word.raw += c;
        word.text += c;
        growPattern(word, "(");
        word.glob = true;
        wordStart = false;
        continue;
      }
      // The position outside the frame is saved before the word is finished:
      // finishing it moves the command position, and the context outside the
      // frame is the one that decides where the next word stands.
      const outerCommandStart: boolean = commandStart;
      const outerLeadingRedirect: boolean = leadingRedirect;
      const outerWordHadText: boolean = wordHadText;
      const outerQuotedField: boolean = wordQuotedField;
      const outerQuotedNullary: boolean = wordQuotedNullary;
      // The double-quoted region around the frame keeps its own accounting:
      // the frame's words lend it nothing, and what the region held before the
      // frame is restored when the frame closes.
      const outerRegionText: boolean = quotedText;
      const outerRegionNullary: boolean = quotedNullary;
      // Whether this frame is part of a redirection's target is read before the
      // word is finished, since finishing it consumes the target. The target
      // continues after the frame closes whether or not the frame stands
      // inside an arithmetic expansion, so both are saved and restored alike.
      const outerTargetDepth = redirectionTargetDepth;
      const inTarget = outerTargetDepth === substitutions.length;
      // A substitution ends in its word's tail, whether or not the word held
      // text before it, and a word boundary clears the mark. The tail is the
      // program if the word stood where one goes and was no assignment; the
      // tail of an assignment is still the assignment, including one a
      // process substitution glued to it continues.
      const headAssignment: boolean = assignmentWord(word.text) || fragmentAssignment;
      const continuationCommand: boolean = (outerCommandStart && !outerLeadingRedirect && !headAssignment)
        || (fragmentWord && fragmentCommand);
      // A quoted substitution contributes a field of its own even when it
      // expands to nothing; a quoted list elsewhere in the word can zero it.
      const mayVanish: boolean = !keepsField() && quote !== "\"";
      const joinsWord = kind !== "subshell" && kind !== "list";
      // A command or process substitution glued to the text before it yields
      // text this scan does not know, so the head word keeps a wildcard where
      // the substitution stands: a hidden store's name split by one still
      // resolves to the store, and the head .netr* still names it
      // (2026-12-02 review). A word the
      // substitution starts on its own is left as it is, so echo $(date) is
      // no store read. A word at the command position reads no store as a
      // file: an assignment there is globbed by no shell and a program's own
      // name opens no store, so neither takes the wildcard.
      if (joinsWord && word.raw !== "" && !outerCommandStart) {
        growPattern(word, "*");
        word.glob = true;
      }
      word.raw += c;
      word.dynamic = true;
      finish();
      wordHadText = false;
      wordQuotedField = false;
      wordQuotedNullary = false;
      quotedText = false;
      quotedNullary = false;
      if (inTarget) {
        // The target word continues after the frame closes: its suffix is part
        // of the same operand.
        redirectionTargetDepth = outerTargetDepth;
        targetHasContent = true;
      }
      // A command substitution or a process substitution is no part of the
      // segment around it: the shell runs its words as a command of their
      // own, so they form a region the outer segment looks past and inspects
      // on its own. A subshell and an array's parentheses stay part of the
      // word they join.
      const region = kind === "substitution" || kind === "process" ? ++regionCounter : (open?.region ?? 0);
      // A frame opened from a body is bounded by that body's text, and one
      // opened inside it inherits the same bound.
      const limit = Math.min(open ? open.limit : command.length, body ? body.end : command.length);
      substitutions.push({ quote, closer: ")", heredocs, body, limit, kind, openerIndex: i,
                            arithmetic, arithmeticCommand,
                            arithmeticFor, commandStart: outerCommandStart, leadingRedirect: outerLeadingRedirect,
                            region, targetDepth: redirectionTargetDepth, targetHasContent,
                            fragment: joinsWord, continuationCommand, assignmentTail: joinsWord && headAssignment,
                            mayVanish, savedWordHadText: outerWordHadText,
                            savedQuotedField: outerQuotedField, savedQuotedNullary: outerQuotedNullary,
                            savedRegionText: outerRegionText, savedRegionNullary: outerRegionNullary });
      arithmetic = 0;
      arithmeticCommand = false;
      arithmeticFor = false;
      heredocs = [];
      body = null;
      // Every frame holds a command list of its own, except a zsh short loop's
      // word list, whose words are data until the body after it (2026-12-02
      // review).
      commandStart = kind !== "list";
      quote = "";
      if (c === "$") i = dollarParen(command, i);
      continue;
    }
    if (bash && !quote && c === "$" && next === '"') {
      // A locale quotation is weighed like any double-quoted region when it
      // closes: text keeps the word, an empty one is a field.
      word.raw += c + next;
      word.locale = true;
      quote = next;
      quotedText = false;
      quotedNullary = false;
      wordStart = false;
      i++;
      continue;
    }
    if (bash && !quote && c === "$" && next === "'") {
      ansiQuote.lastIndex = i;
      const fragment = ansiQuote.exec(command);
      if (fragment) {
        const decoded = ansiText(fragment[1] ?? "");
        word.text += decoded;
        word.raw += fragment[0];
        growPattern(word, protectedPattern(decoded));
        i = ansiQuote.lastIndex - 1;
        wordStart = false;
        // An ANSI-C quotation is text when it holds a character: the shell
        // expands the escapes inside it and never removes the word. An empty
        // one is only a quoted field, which a quoted list can zero.
        if (decoded !== "") wordHadText = true;
        else wordQuotedField = true;
        continue;
      }
    }
    if (bash && !quote && arithmetic === 0 && c === "<" && next === "<"
        && command[i + 2] !== "<") {
      // A heredoc operator and its delimiter are not shell words; the body is
      // skipped once the current line ends, so a quote in it cannot desync.
      // Digits glued to the operator are its file descriptor, unless they are
      // the target of the redirection before it.
      if (redirectionTargetDepth !== substitutions.length
          && /^(?:\d+|\{\w+\})$/.test(word.raw)) {
        word = emptyWord();
        wordStart = true;
      }
      finish();
      wordHadText = false;
      wordQuotedField = false;
      wordQuotedNullary = false;
      const stripTabs = command[i + 2] === "-";
      const parsed = heredocStart(command, i + (stripTabs ? 3 : 2));
      if (parsed === null) return null;
      if (parsed.delimiter || parsed.quoted) {
        // A quoted empty delimiter (<<"" or <<'') is still a delimiter: an
        // empty line ends the body, so it must be queued like any other.
        heredocs.push({ delimiter: parsed.delimiter, stripTabs, quoted: parsed.quoted });
        i = parsed.end - 1;
      } else {
        i += stripTabs ? 2 : 1;
      }
      // The operator takes no target word, so it leaves the command position
      // where it found it: a heredoc after a program keeps the next word that
      // program's operand.
      continue;
    }
    if (bash && !quote && !substitutions.length && arithmetic === 0 && c === "("
        && (next === "(" || (next === "\\" && command[afterContinuations(command, i + 1)] === "("))) {
      // A command-position (( opens an arithmetic expression outside a
      // substitution too, with a continuation between its parentheses removed
      // first.
      i = afterContinuations(command, i + 1);
      arithmetic = 2;
      arithmeticCommand = true;
      arithmeticFor = previousWord === "for" && previousCommandStart;
      continue;
    }
    if (!quote && patterns.length
        && patterns[patterns.length - 1]!.frameDepth === substitutions.length
        && /[\s;&|<>]/.test(c)) {
      // Inside a glob group the separators are pattern text: an alternative's
      // bar is no pipe, and the words around it are no programs. A bar stays
      // raw so the alternatives can be weighed as names when the word is
      // matched against a store (2026-12-02 review). A substitution or a quote
      // in the pattern still runs and is handled by its own branch.
      word.raw += c;
      word.text += c;
      growPattern(word, c === "|" ? "|" : protectedPattern(c));
      wordStart = false;
      continue;
    }
    if (!quote && (c === "<" || c === ">")
        && command[afterContinuations(command, i + 1)] !== "(") {
      // A redirection operator stands anywhere in a simple command, however it
      // is glued to the words around it. Digits glued before it are its file
      // descriptor, and the word after it is its target, which keeps no
      // command position. A parenthesis behind it is a process substitution,
      // which the next branch reads.
      // Digits and a named descriptor are the new operator's file descriptor
      // only when they are not already the target of the operator before.
      if (redirectionTargetDepth !== substitutions.length
          && /^(?:\d+|\{\w+\})$/.test(word.raw)) {
        word = emptyWord();
        wordStart = true;
      }
      finish();
      wordHadText = false;
      wordQuotedField = false;
      wordQuotedNullary = false;
      let operatorEnd = i;
      if (c === ">" && next === ">") operatorEnd = i + 1;
      else if (c === "<" && next === "<") operatorEnd = command[i + 2] === "<" ? i + 2 : i + 1;
      // The operator's tail may be joined to it through a continuation the
      // shell removes, so the character after it is read past one.
      const tail = afterContinuations(command, operatorEnd + 1);
      if (command[tail] === "&") operatorEnd = tail;
      else if (c === ">" && command[tail] === "|") operatorEnd = tail;
      i = operatorEnd;
      redirectionTargetDepth = substitutions.length;
      targetHasContent = false;
      // A redirection leaves the command position where it found it: before
      // the program it keeps the next word a program, and after the program
      // the next word stays its operand.
      leadingRedirect = false;
      continue;
    }
    if (!quote && /[\s;&|<>()]/.test(c)) {
      // A parenthesis behind < or > opens a process substitution that joins
      // the word, so the word is not finished at the operator: the opener
      // reads its text, and an assignment it began stays the assignment.
      if ((c === "<" || c === ">")
          && command[afterContinuations(command, i + 1)] === "(") continue;
      const redirect = (c === "<" || c === ">") && commandStart && /^\d*$/.test(word.raw);
      finish();
      wordHadText = false;
      wordQuotedField = false;
      wordQuotedNullary = false;
      quotedNullary = false;
      if (c === "\n" && heredocs.length) {
        // Bodies follow in the order their operators appeared. A quoted
        // delimiter leaves its body unexpanded and is skipped whole; an
        // unquoted one is read by the scan up to its delimiter line, where
        // its expansions run.
        const placed = placeHeredocs(command, i + 1, heredocs, substitutions.length > 0);
        if (placed === null) return null;
        body = placed.body;
        i = placed.index - 1;
        commandStart = true;
        leadingRedirect = false;
        previousWord = "";
        previousCommandStart = false;
        wordHadText = false;
        wordQuotedField = false;
        wordQuotedNullary = false;
        quotedNullary = false;
        continue;
      }
      if ((c === "&" || c === "|") && leadingRedirect) {
        // >&, <& and >| take an operand: the character is part of the
        // redirection, and the word after it is the redirection's target, not
        // a program.
        commandStart = true;
        continue;
      }
      const afterAmp = c === "&" ? afterContinuations(command, i + 1) : i + 1;
      if (c === "&" && command[afterAmp] === ">") {
        // &> and &>> are redirection operators with a target, like any other.
        let end = afterAmp;
        if (command[end + 1] === ">") end += 1;
        i = end;
        redirectionTargetDepth = substitutions.length;
        targetHasContent = false;
        leadingRedirect = false;
        continue;
      }
      if (redirect) {
        commandStart = true;
        leadingRedirect = true;
      } else if (/[;&|()\n]/.test(c)) {
        commandStart = true;
        leadingRedirect = false;
        // A separator ends the command the previous word stood in, so a for
        // that ended one cannot place the next ((.
        previousWord = "";
        previousCommandStart = false;
        // The `;;`, `;&` or `;|` that ends an arm's body returns to where the
        // next arm's pattern stands, wherever the lines break around it
        // (2026-12-02 review).
        if (caseDepth > 0 && c === ";"
            && (command[i + 1] === ";" || command[i + 1] === "&" || command[i + 1] === "|")) {
          casePatternPending = true;
        }
        if (caseDepth > 0 && c === ")" && casePatternPending) {
          // An arm pattern written without parentheses ends at its bare
          // closer, so the arm's body follows where a program goes and a
          // parenthesis in it is a subshell again (2026-12-02 review).
          casePatternPending = false;
        }
      }
      continue;
    }
    if (bash && c === "\\" && next === "\n" && (!quote || quote === "\"")) {
      // The shell removes the continuation before it reads the word, so it
      // opens no word of its own, joins the text around it, and leaves a
      // comment behind it a comment.
      i++;
      continue;
    }
    word.raw += c;
    wordStart = false;
    if (!bash && quote === "'" && c === "'" && next === "'") {
      word.raw += next;
      word.text += c;
      growPattern(word, protectedPattern(c));
      i++;
      wordHadText = true;
      continue;
    }
    if (c === quote) {
      // A double-quoted region is weighed when it closes: literal text keeps
      // the word outright; a list form alone yields no word and zeroes the
      // empty fields other quoted regions would keep; an ordinary expansion
      // keeps one empty field unless a list already zeroed it.
      if (quote === "\"") {
        if (quotedText) wordHadText = true;
        else if (quotedNullary) wordQuotedNullary = true;
        else wordQuotedField = true;
        quotedText = false;
        quotedNullary = false;
      } else if (!wordHadText) {
        // An empty single-quoted region is a quoted field, not text: a quoted
        // list elsewhere in the word can zero it.
        wordQuotedField = true;
      }
      quote = "";
      continue;
    }
    if (!quote && (c === "'" || c === '"')) {
      // A double quote's field is decided when it closes, since a body of
      // only list forms leaves none at all.
      if (c === '"') {
        quotedText = false;
        quotedNullary = false;
      }
      quote = c;
      continue;
    }
    // A word keeps a field unless every part of it can expand to nothing. An
    // unquoted parameter expansion may be empty; inside double quotes only
    // $@ yields no word, while every other character keeps one.
    if (i >= textSuppressedUntil) {
      if (c === "$" && (quote === "" || quote === "\"")) {
        const end = wordParameterEnd(command, i);
        if (quote === "\"") {
          if (listExpansion(command, i)) quotedNullary = true;
          else if (textExpansion(command, i)) quotedText = true;
        } else if (!parameterCanVanish(command, i)) {
          wordHadText = true;
        }
        textSuppressedUntil = end;
        if (end > i + 1) {
          // An expansion may yield any text, empty included, so it names no
          // literal part of the match: the pattern keeps a wildcard where the
          // expansion stands and none of the characters it is written with.
          growPattern(word, "*");
          patternSuppressedUntil = end;
        }
      } else if (quote === "\"") {
        quotedText = true;
      } else {
        wordHadText = true;
      }
    }
    const escaped = bash
      ? c === "\\" && (!quote || (quote === '"' && next !== undefined && /[$\x60"\\\n]/.test(next)))
      : c === "`" && quote !== "'";
    if (escaped && next !== undefined) {
      word.raw += next;
      i++;
      if (next === "\n") continue;
      c = next;
    }
    if (!escaped && quote !== "'" && c === "$") word.dynamic = true;
    if (!bash && !escaped && !quote && /[\[\]*?{}~@]/.test(c)) word.expression = true;
    word.text += c;
    if (i < patternSuppressedUntil) {
      // The characters of an expansion name no part of the match; the
      // wildcard the expansion already added to the pattern stands for them.
    } else if (!bash && c === "\\") {
      growPattern(word, "/");
    } else if ((quote && bash) || escaped) {
      growPattern(word, protectedPattern(c));
    } else {
      growPattern(word, c);
      if (c === "#" || /[?*\[]/.test(c)) word.glob = true;
    }
  }
  // Anything left open at the end of the text is read differently by
  // different shells, so nothing after it can be certified.
  if (caseInsideFrame || body || heredocs.length || substitutions.length || patterns.length
      || quote || arithmetic) return null;
  finish();
  // A qualifier list that calls a function names code this scan cannot read,
  // so the whole command is withheld.
  if (qualifierCall) return null;
  return words;
}

function braceRange(text: string): string[] | null | undefined {
  const match = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(text);
  const letters = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(text);
  const bounds = match ?? letters;
  if (!bounds) return undefined;
  const first = bounds[1]!, last = bounds[2]!;
  const start = match ? Number(first) : first.charCodeAt(0);
  const end = match ? Number(last) : last.charCodeAt(0);
  const step = Math.abs(Number(bounds[3] ?? 1)) || 1;
  if (![start, end, step].every(Number.isSafeInteger)) return null;
  const count = Math.floor(Math.abs(end - start) / step) + 1;
  if (count > MAX_BRACE_ALTERNATIVES) return null;
  const width = match && (/^-?0\d/.test(first) || /^-?0\d/.test(last))
    ? Math.max(first.length, last.length) : 0;
  return Array.from({ length: count }, (_, index) => {
    const value = start + Math.sign(end - start) * index * step;
    if (!match) return String.fromCharCode(value);
    const sign = value < 0 ? "-" : "";
    return sign + String(Math.abs(value)).padStart(width - sign.length, "0");
  });
}

type BraceGroup = { start: number; end: number; choices: string[] | null };

// Find the leftmost expandable group. Protected characters and parameter
// expansions remain in the word and cannot delimit brace alternatives.
function braceGroup(pattern: string): BraceGroup | null | undefined {
  const stack: { start: number; commas: number[]; parameter: boolean }[] = [];
  let group: BraceGroup | undefined;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      i++;
      continue;
    }
    const parameter = char === "$" && pattern[i + 1] === "{";
    if (parameter || char === "{") {
      if (parameter) i++;
      if (stack.length === MAX_BRACE_ALTERNATIVES) return null;
      stack.push({ start: i, commas: [], parameter: parameter || !!stack.at(-1)?.parameter });
      continue;
    }
    const open = stack.at(-1);
    if (!open) continue;
    if (char === "," && !open.parameter) open.commas.push(i);
    if (char !== "}") continue;
    stack.pop();
    if (open.parameter || (group && group.start < open.start)) continue;
    const { start, commas } = open;
    const choices = commas.length >= MAX_BRACE_ALTERNATIVES ? null : commas.length
      ? [...commas, i].map((stop, index) => pattern.slice((commas[index - 1] ?? start) + 1, stop))
      : braceRange(pattern.slice(start + 1, i));
    if (choices !== undefined) group = { start, end: i, choices };
  }
  return group;
}

function braceAlternatives(pattern: string): string[] | null {
  const pending = [pattern];
  const expanded: string[] = [];
  while (pending.length) {
    const candidate = pending.pop()!;
    const group = braceGroup(candidate);
    if (group === null) return null;
    if (!group) {
      if (candidate !== pattern) expanded.push(candidate);
      continue;
    }
    if (!group.choices || pending.length + expanded.length + group.choices.length > MAX_BRACE_ALTERNATIVES) return null;
    const prefix = candidate.slice(0, group.start);
    const suffix = candidate.slice(group.end + 1);
    for (const choice of group.choices) pending.push(prefix + choice + suffix);
  }
  return expanded;
}

function bracket(atom: string): boolean {
  return atom.startsWith("[") && atom.endsWith("]");
}

// ASCII membership is enough for the built-in names. Locale-specific members
// of a class may also occur in a configured name.
const POSIX_MEMBERS: Readonly<Record<string, string>> = {
  alnum: "A-Za-z0-9", alpha: "A-Za-z", blank: " \\t", cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9", graph: "\\x21-\\x7e", lower: "a-z", print: "\\x20-\\x7e",
  punct: "\\x21-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7e",
  space: "\\t-\\r ", upper: "A-Z", word: "A-Za-z0-9_", xdigit: "A-Fa-f0-9",
};

function matchesAtom(atom: string, character: string): boolean {
  if (atom === "?" || atom === character || atom === "\\" + character) return true;
  if (!bracket(atom)) return false;
  if (/^\[[!^]?\]/.test(atom)) return true;
  try {
    if (atom.includes("[:")) {
      if (character.codePointAt(0)! > 127) return true;
      const expanded = atom.replace(/\[:([a-z]+):\]/g, (source, name: string) =>
        Object.hasOwn(POSIX_MEMBERS, name) ? POSIX_MEMBERS[name]! : source);
      if (expanded.includes("[:")) return true;
      const member = new RegExp("^" + expanded.replace(/^\[!/, "[^") + "$");
      return member.test(character.toLowerCase()) || member.test(character.toUpperCase());
    }
    return new RegExp("^" + atom.replace(/^\[!/, "[^") + "$", "i").test(character);
  } catch {
    return true;
  }
}

// Compare a shell filename pattern to a store name template. A star in either
// pattern can consume zero or more characters. Visit each pair of positions once.
function overlapsName(parts: string[], template: readonly string[]): boolean {
  const pending = [[0, 0]];
  const seen = new Set<number>();
  while (pending.length) {
    const pair = pending.pop()!;
    const i = pair[0]!, j = pair[1]!;
    const state = i * (template.length + 1) + j;
    if (seen.has(state)) continue;
    seen.add(state);
    const part = parts[i], target = template[j];
    if (part === undefined && target === undefined) return true;
    if (part === "*") pending.push([i + 1, j]);
    if (target === "*") pending.push([i, j + 1]);
    if (part === undefined || target === undefined) continue;
    if (part === "*" && target === "*") continue;
    if (part === "*") pending.push([i, j + 1]);
    else if (target === "*") pending.push([i + 1, j]);
    else if (matchesAtom(part, target)) pending.push([i + 1, j + 1]);
  }
  return false;
}

function bracketSource(atom: string): string {
  // A quoted or escaped character is written here as a backslash and the
  // character. Handed straight to RegExp inside a class, that spelling reads
  // as a class escape (\n, \t, \d, \w); restore it as a literal member.
  let source = "";
  for (let i = 0; i < atom.length; i++) {
    const char = atom[i]!;
    if (char !== "\\" || i + 1 >= atom.length) {
      source += char;
      continue;
    }
    const literal = atom[++i]!;
    // The bang is kept escaped too: an unescaped leading ! inside a class
    // negates it, so [\!n] must not collapse into [!n].
    source += /[\\\]\[^/!-]/.test(literal) ? "\\" + literal : literal;
  }
  return source;
}

function globParts(pattern: string): string[] {
  const chars = [...pattern.toLowerCase()];
  const parts: string[] = [];
  let literal = "";
  function flushLiteral() {
    for (const char of literal.normalize("NFC")) {
      parts.push("*?[\\".includes(char) ? "\\" + char : char);
    }
    literal = "";
  }
  const lastClose = chars.lastIndexOf("]");
  for (let i = 0; i < chars.length; i++) {
    let atom = chars[i]!;
    if (atom === "\\" && i + 1 < chars.length) {
      literal += chars[++i];
      continue;
    }
    if (atom === "[" && i < lastClose) {
      let end = i + 1;
      // A leading closing bracket is a member of the class, even after negation.
      if (chars[end] === "!" || chars[end] === "^") end++;
      if (chars[end] === "]") end++;
      while (end < chars.length && chars[end] !== "]") {
        if (chars[end] === "[" && chars[end + 1] === ":") {
          let close = end + 2;
          while (close < chars.length && /^[a-z]$/.test(chars[close]!)) close++;
          if (chars[close] === ":" && chars[close + 1] === "]") {
            end = close + 2;
            continue;
          }
        }
        end += chars[end] === "\\" ? 2 : 1;
      }
      if (end >= chars.length) return ["*"];
      atom = bracketSource(chars.slice(i, end + 1).join(""));
      i = end;
    }
    if (bracket(atom) || atom === "*" || atom === "?") {
      flushLiteral();
      parts.push(atom);
    } else {
      literal += atom;
    }
  }
  flushLiteral();
  return parts;
}

const HIDDEN_STORE_TEMPLATES = [".env*", ".bash_profile", ".bashrc", ".zshrc", ".profile", ".pgpass",
  "." + "netrc", "." + "npmrc", "." + "pypirc", ".git-credentials"];
const STORE_CUES = [[".env", "*.env"], ["auth", "auth.json"], ["secret", "*secret*"],
  ["credential", "*credential*"]] as const;

function hasStoreCue(parts: readonly string[], cue: string): boolean {
  const characters = [...cue];
  // A star stands for a run of the cue's characters, and a class that names
  // one stands for it, so the cue is aligned against the pattern rather than
  // a same-length window. A run of pure wildcards names no cue: at least one
  // atom must spell a letter the shell reads back.
  const seen = new Set<string>();
  const pending: [number, number, boolean][] = [];
  for (let start = 0; start < parts.length; start++) pending.push([start, 0, false]);
  while (pending.length) {
    const [index, position, evidence] = pending.pop()!;
    if (position === characters.length && evidence) return true;
    if (index >= parts.length) continue;
    const key = `${index}|${position}|${evidence}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const atom = parts[index]!;
    const character = characters[position];
    if (atom === "*") {
      pending.push([index + 1, position, evidence]);
      if (character !== undefined) pending.push([index, position + 1, evidence]);
      continue;
    }
    if (character === undefined || !matchesAtom(atom, character)) continue;
    const spelled = /^\\?[a-z]$/.test(atom) || (/[a-z]/.test(character) && bracket(atom));
    pending.push([index + 1, position + 1, evidence || spelled]);
  }
  return false;
}

type GlobOptions = { extglob: boolean; extended: boolean; dot: boolean; braceCcl: boolean };

const NO_GLOB_OPTIONS: GlobOptions = { extglob: false, extended: false, dot: false, braceCcl: false };

// The glob options this scan resolves, as the shells spell them: kshglob and
// bash's shopt extglob turn a set behind ?, *, +, @ or ! into a group,
// EXTENDED_GLOB gives # its repetition and ^ and ~ their meaning, GLOB_DOTS,
// globdots, -4 and bash's dotglob let a leading wildcard match a dot, and
// BRACE_CCL reads a brace pair holding a range as a character set. A name is
// read with the case and underscores zsh ignores, and a `no` prefix flips it
// (2026-12-02 review).
type GlobOption = keyof GlobOptions;

function globOptionName(name: string): { option: GlobOption; negated: boolean } | null {
  let text = name.toLowerCase().replace(/_/g, "");
  let negated = false;
  if (text.startsWith("no") && text.length > 2) {
    const rest = text.slice(2);
    if (rest === "kshglob" || rest === "extendedglob" || rest === "globdots" || rest === "dotglob"
        || rest === "braceccl") {
      negated = true;
      text = rest;
    }
  }
  if (text === "kshglob") return { option: "extglob", negated };
  if (text === "extendedglob") return { option: "extended", negated };
  if (text === "globdots" || text === "dotglob") return { option: "dot", negated };
  if (text === "braceccl") return { option: "braceCcl", negated };
  return null;
}

function globishName(name: string): boolean {
  return /glob|dots|braceccl/i.test(name);
}

// The change one option name makes, with the keyword's polarity: setopt turns
// a name on, unsetopt turns it off, and a `no` prefix flips whichever the
// keyword said. A glob-ish name this scan does not resolve reports unknown, so
// the command widens instead of being read as ordinary (2026-12-02 review).
function optionChange(name: string, enabling: boolean): Partial<GlobOptions> | null | "unknown" {
  const parsed = globOptionName(name);
  if (!parsed) {
    if (benignGlobOption(name)) return null;
    return globishName(name) ? "unknown" : null;
  }
  const change: Partial<GlobOptions> = {};
  change[parsed.option] = parsed.negated ? !enabling : enabling;
  return change;
}

function mergeOptions(base: GlobOptions, change: Partial<GlobOptions>): GlobOptions {
  return {
    extglob: change.extglob ?? base.extglob,
    extended: change.extended ?? base.extended,
    dot: change.dot ?? base.dot,
    braceCcl: change.braceCcl ?? base.braceCcl,
  };
}

function unionOptions(a: GlobOptions, b: GlobOptions): GlobOptions {
  return {
    extglob: a.extglob || b.extglob,
    extended: a.extended || b.extended,
    dot: a.dot || b.dot,
    braceCcl: a.braceCcl || b.braceCcl,
  };
}

function combineChanges(a: Partial<GlobOptions>, b: Partial<GlobOptions>): Partial<GlobOptions> {
  return { ...a, ...b };
}

type GlobOptionEvent = { at: number; region: number | undefined; change: Partial<GlobOptions> };
type EmulatedBody = { text: string; change: Partial<GlobOptions>; widen?: boolean };
type ExecutedCode = { text: string };
type GlobOptionReading = {
  events: GlobOptionEvent[];
  widen: boolean;
  bodies: EmulatedBody[];
  executed: ExecutedCode[];
  withhold: boolean;
  bashopts: boolean;
};

const STRUCTURE_WORDS = new Set(["if", "then", "else", "elif", "fi", "while", "until", "for",
  "select", "do", "done", "case", "esac", "function", "time", "repeat"]);

// Whether the command runs its simple commands in the order they stand. A
// control structure, a group, a subshell, a function header, a pipe, a
// background job, a here-document or a word the scan cannot place means the
// option a word will run under is not the one its text order suggests, so the
// caller weighs every word against the options the command could establish
// rather than guessing (2026-12-02 review).
function exposesStructure(command: string, words: readonly CommandWord[]): boolean {
  for (const word of words) {
    if (STRUCTURE_WORDS.has(word.text.toLowerCase())) return true;
    if (word.raw === "(" || word.raw === "{" || word.raw === "}") return true;
    if (/\($/.test(word.raw) && word.text !== "") return true;
  }
  let cursor = 0;
  for (const word of words) {
    const at = command.indexOf(word.raw, cursor);
    if (at < 0) return true;
    if (/[|&]|<<|`/.test(command.slice(cursor, at))) return true;
    cursor = at + word.raw.length;
  }
  return /[|&]|`/.test(command.slice(cursor));
}

// A benign glob option changes which file name a command lists, not which
// store a word can name, so it neither widens the command nor counts as a
// change (2026-12-02 review).
const BENIGN_GLOB_OPTIONS = new Set(["nullglob", "failglob", "globstar", "noglob", "markdirs", "cshnullglob"]);

const WRAPPER_WORDS = new Set(["builtin", "noglob", "nocorrect", "command", "time", "!"]);

// zsh's declaration builtins write a parameter they name, and the options
// parameter is the shell's own, so assigning an element of it sets the option
// (2026-12-02 review).
const DECLARATION_WORDS = new Set(["typeset", "declare", "export", "local", "readonly"]);

function benignGlobOption(name: string): boolean {
  return BENIGN_GLOB_OPTIONS.has(name.toLowerCase().replace(/_/g, ""));
}

function changeFor(option: GlobOption, value: boolean): Partial<GlobOptions> {
  const change: Partial<GlobOptions> = {};
  change[option] = value;
  return change;
}

// The options[] parameter is the shell's own: assigning an element sets that
// option, and a key or value the scan cannot read is a change it cannot place
// (2026-12-02 review).
function optionsAssignmentChange(text: string): Partial<GlobOptions> | null | "unknown" {
  const element = /^options\[([^\]]*)\]=(.*)$/.exec(text);
  if (!element) return null;
  const key = element[1]!;
  if (/[$`(]/.test(key)) return "unknown";
  const parsed = globOptionName(key);
  if (!parsed) return globishName(key) ? "unknown" : null;
  const value = element[2]!.toLowerCase();
  const enabling = /^(?:on|1|true|yes)$/.test(value) ? true
    : /^(?:off|0|false|no)$/.test(value) ? false : null;
  if (enabling === null) return "unknown";
  return changeFor(parsed.option, parsed.negated ? !enabling : enabling);
}

// A brace group can build a qualifier list the word parser did not see: the
// code stands inside the group or the group stands inside the parenthesis, and
// the marker takes any delimiter the qualifier grammar reads (zsh 5.9,
// 2026-12-02 review).
function braceQualifierWord(raw: string): boolean {
  for (let at = raw.indexOf("("); at >= 0; at = raw.indexOf("(", at + 1)) {
    let depth = 1;
    let close = at + 1;
    let quote: string | null = null;
    // A parenthesis a backslash escapes or a quotation swallows stands for
    // itself, so it neither opens nor closes the qualifier list (zsh 5.9,
    // 2026-12-02 review).
    while (close < raw.length && depth > 0) {
      const ch = raw[close]!;
      // A backslash escapes the character after it except inside single
      // quotes, where it is literal and cannot hide the closing quote
      // (zsh 5.9, 2026-12-02 review).
      if (quote === "'") {
        if (ch === "'") quote = null;
        close++;
        continue;
      }
      if (ch === "\\") { close += 2; continue; }
      if (quote !== null) {
        if (ch === quote) quote = null;
        close++;
        continue;
      }
      if (ch === "'" || ch === "\"") { quote = ch; close++; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      close++;
    }
    if (depth > 0) return true;
    const body = raw.slice(at + 1, close - 1);
    if (body.includes("{")) return true;
    // An ANSI-C quotation can spell the marker and its code escaped, so a body
    // holding one is weighed as every state (zsh 5.9, 2026-12-02 review).
    if (body.includes("$'")) return true;
    // The marker can follow other qualifiers or punctuation, and its delimiter
    // is any character; the +name form is a function call (2026-12-02 review).
    if (!body.startsWith("+") && /[eOo]/.test(body)) return true;
  }
  return false;
}

// The option statements a command runs, each taking effect at the word after
// its statement, so a setopt counts for the words after it and an unsetopt
// that follows them does not clear them. A statement is read inside the region
// that holds it, so an option set inside a substitution or a process
// substitution is live for the words beside it there. The program word of a
// statement is the first word that is no assignment and no wrapper; a keyword
// that only stands as another program's argument changes nothing. Code the
// shell runs in the current shell is parsed as a command of its own: an eval's
// words, a trap handler, an alias body and a qualifier's e: or o: code. One
// whose words the shell builds or that the scan cannot read withholds the
// command, one that runs an option builtin changes the options live for the
// words after it, and a spelling the scan cannot place, an array assignment or
// a dynamic word widens the command instead of being skipped (2026-12-02
// review).
function globOptionStatements(words: readonly CommandWord[], bash: boolean, depth = 0,
                              aliases: Map<string, string> = new Map(),
                              globals: Set<string> = new Set()): GlobOptionReading {
  const events: GlobOptionEvent[] = [];
  const bodies: EmulatedBody[] = [];
  const executed: ExecutedCode[] = [];
  let widen = false;
  let withhold = false;
  // Code this scan reads as executed may carry BASHOPTS to a bash the rest of
  // the command runs, so the command is weighed under every state (zsh 5.9,
  // 2026-12-02 review).
  let bashopts = false;
  // A body that names BASHOPTS, or builds an assignment name, may carry the
  // option list to a bash the command runs later, wherever the scan reads it:
  // an executed code string, an emulated shell's body, or a qualifier's code
  // (zsh 5.9 and bash 5.3.20, 2026-12-02 review). The mention is read from
  // the parsed words, so a spelling split by quotation counts.
  const bodyCarriesBashopts = (body: string): boolean => {
    if (/BASHOPTS/.test(body)) return true;
    const bodyWords = shellWords(body, bash);
    if (bodyWords === null) return false;
    return bodyWords.some(word => /BASHOPTS/.test(word.text)
      || ((word.dynamic || word.locale || word.fragment) && word.raw.includes("=")));
  };
  if (words.some(word => word.raw.includes("{") && braceQualifierWord(word.raw))) widen = true;
  // A parameter assignment to options[...] sets that option: the word
  // ${options[name]::=on} and its neighbours name the parameter (2026-12-02
  // review).
  if (words.some(word => /\$\{[^}]*options\[[^\]]*\][^}]*=/.test(word.raw))) widen = true;
  // A subscript key the shell builds, and an aliases[] or galiases[] write,
  // name something this scan cannot place. A write can stand wherever a word
  // does: glued to a print or read flag, inside a parameter expansion, or as
  // a fragment, so the mention is read in the word's text and its raw
  // spelling alike (2026-12-02 review).
  if (words.some(word => (word.dynamic || word.locale || word.fragment)
      && /options\[/.test(word.text))) widen = true;
  // The alias tables are aliases, galiases and saliases: a write can name a
  // subscript, replace the whole table with an array assignment, or write the
  // table named as a bare word, so every spelling widens (zsh 5.9, 2026-12-02
  // review).
  const aliasTable = /(?:^|[^A-Za-z0-9_])(?:[gs]?aliases)(?:\[|=(?:\+)?\()/;
  const aliasNames = new Set(["aliases", "galiases", "saliases"]);
  if (words.some(word => aliasTable.test(word.text) || aliasTable.test(word.raw)
      || aliasNames.has(word.text))) widen = true;
  const record = (at: number, region: number | undefined, change: Partial<GlobOptions>): void => {
    events.push({ at, region, change });
  };
  const recordAssignment = (text: string, at: number, region: number | undefined): void => {
    const change = optionsAssignmentChange(text);
    if (change === "unknown") widen = true;
    else if (change) record(at, region, change);
  };
  // Code the shell runs in the current shell is a command of its own: its
  // option statements take effect, and a code string whose words the shell
  // builds cannot be read (2026-12-02 review).
  const readExecuted = (rawText: string, dynamic: boolean, at: number, region: number | undefined): void => {
    if (dynamic || depth >= MAX_CHILD_SHELL_DEPTH) { withhold = true; return; }
    if (rawText.trim() === "") return;
    // A global alias whose body is one plain word is substituted before the
    // executed text is read, so a body naming an option or an environment
    // assignment is read; only a -g alias stands in argument position, so an
    // ordinary alias is left as the name it is (zsh 5.9, 2026-12-02 review).
    let text = rawText;
    for (const [aliasName, aliasText] of aliases) {
      if (!globals.has(aliasName)) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(aliasName)) continue;
      if (!/^[A-Za-z0-9_=:.,\/+-]+$/.test(aliasText)) continue;
      const pattern = new RegExp("(^|[^A-Za-z0-9_])" + aliasName + "([^A-Za-z0-9_]|$)", "g");
      text = text.replace(pattern,
        (_match: string, before: string, after: string) => before + aliasText + after);
    }
    executed.push({ text });
    const innerQualifiers: GlobQualifierScan = { codes: [] };
    const innerWords = shellWords(text, bash, innerQualifiers);
    if (innerWords === null) { withhold = true; return; }
    // A body that names BASHOPTS, or builds an assignment, may carry the
    // option list to a bash the command runs later (zsh 5.9, 2026-12-02
    // review).
    if (/BASHOPTS/.test(text)
        || innerWords.some(word => /BASHOPTS/.test(word.text))
        || innerWords.some(word => (word.dynamic || word.locale || word.fragment)
            && word.raw.includes("="))) bashopts = true;
    const inner = globOptionStatements(innerWords, bash, depth + 1, aliases, globals);
    if (inner.withhold) { withhold = true; return; }
    if (inner.widen) widen = true;
    for (const event of inner.events) events.push({ at, region, change: event.change });
    for (const body of inner.bodies) bodies.push(body);
    // A qualifier inside the code runs too, so its code is read and an
    // option it sets widens the command (2026-12-02 review).
    for (const code of innerQualifiers.codes) {
      widen = true;
      executed.push({ text: code });
    }
  };
  // A global alias body is stored with its quotation intact, so every quote
  // and escape is removed the way the shell removes them: single quotes keep
  // a backslash literal, double quotes keep one before a dollar, a backtick,
  // a quotation mark, a backslash or a newline, and outside quotes a backslash
  // escapes the next character. A body split into several quoted pieces is one
  // word after removal (zsh 5.9, 2026-12-02 review).
  const cleanAlias = (body: string): string => {
    let out = "";
    let quote: "'" | "\"" | null = null;
    for (let index = 0; index < body.length; index++) {
      const ch = body[index]!;
      if (quote === "'") {
        if (ch === "'") quote = null;
        else out += ch;
        continue;
      }
      if (quote === "\"") {
        if (ch === "\"") { quote = null; continue; }
        if (ch === "\\" && "$`\"\\\n".includes(body[index + 1] ?? "")) {
          out += body[index + 1]!;
          index++;
          continue;
        }
        out += ch;
        continue;
      }
      if (ch === "\\") {
        if (index + 1 < body.length) { out += body[index + 1]!; index++; }
        continue;
      }
      // An ANSI-C quotation the body holds is decoded when the alias is used,
      // so its escapes are already the text the option builtin reads; the
      // quotation is literal inside another one, which the checks above
      // handle first (zsh 5.9, 2026-12-02 review).
      if (ch === "$" && body[index + 1] === "'") {
        let close = index + 2;
        while (close < body.length && body[close] !== "'") {
          if (body[close] === "\\") close++;
          close++;
        }
        if (close < body.length) {
          out += ansiText(body.slice(index + 2, close));
          index = close;
          continue;
        }
      }
      if (ch === "'" || ch === "\"") { quote = ch; continue; }
      out += ch;
    }
    return out;
  };
  // A global alias can name another: each body that is one plain word is
  // followed to the option or flag name at the end of the chain, and a body
  // this scan cannot read as one word leaves the name as it stands so the
  // option is weighed as unknown rather than silently skipped (zsh 5.9,
  // 2026-12-02 review).
  const aliasChainText = (name: string): string => {
    let current = name;
    const seen = new Set<string>();
    while (globals.has(current) && !seen.has(current)) {
      seen.add(current);
      const body = aliases.get(current);
      if (body === undefined) break;
      const cleaned = cleanAlias(body);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleaned)) break;
      current = cleaned;
    }
    return current;
  };
  const aliasWordText = (word: string): string => {
    const body = aliases.get(word);
    return body === undefined ? word : cleanAlias(body);
  };
  const flagAliasText = (word: string): string => {
    // Only a -g alias stands in argument position, so an option or flag this
    // scan resolves is one the shell would expand there too (zsh 5.9,
    // 2026-12-02 review).
    if (!globals.has(word)) return word;
    const body = aliases.get(word);
    if (body === undefined) return word;
    const parts = cleanAlias(body).split(/\s+/).filter(part => part !== "");
    if (parts.length === 1) return aliasChainText(parts[0]!);
    if (parts.length === 2 && /^[-+][A-Za-z0-9]*[oO]$/.test(parts[0]!)) {
      return parts[0]! + aliasChainText(parts[1]!);
    }
    return word;
  };
  // A global alias standing in an argument list expands to every word its
  // body names, flags and separators included, so an option builtin reads the
  // words the shell would run rather than the alias name (zsh 5.9,
  // 2026-12-02 review).
  const expandAliasArgs = (list: readonly { item: CommandWord; index: number }[]):
      { item: CommandWord; index: number }[] => {
    const out: { item: CommandWord; index: number }[] = [];
    const expand = (entry: { item: CommandWord; index: number }, seen: ReadonlySet<string>): void => {
      // A name already walked ends the expansion, so a cycle cannot spin.
      if (seen.has(entry.item.text)) { out.push(entry); return; }
      const body = globals.has(entry.item.text) ? aliases.get(entry.item.text) : undefined;
      if (body === undefined) { out.push(entry); return; }
      const parts = cleanAlias(body).split(/\s+/).filter(part => part !== "");
      if (parts.length === 0) { out.push(entry); return; }
      // A body's words are expanded again, since one of them may name another
      // global alias, and a chain ends where a body names none; a name already
      // walked stops the expansion so a cycle cannot spin (zsh 5.9, 2026-12-02
      // review).
      const nextSeen = new Set(seen).add(entry.item.text);
      for (const part of parts) {
        expand({ index: entry.index,
          item: { ...entry.item, text: part, raw: part, dynamic: false, locale: false, fragment: false } },
        nextSeen);
      }
    };
    for (const entry of list) expand(entry, new Set());
    return out;
  };
  // A global alias chain ends in a body the shell expands in place: one plain
  // name another alias holds is followed, and the body that is no single name
  // is handed back for the emulation to read (zsh 5.9, 2026-12-02 review).
  const aliasBodyText = (word: string): string | undefined => {
    let current = word;
    const seen = new Set<string>();
    while (globals.has(current) && !seen.has(current)) {
      seen.add(current);
      const body = aliases.get(current);
      if (body === undefined) return undefined;
      const cleaned = cleanAlias(body);
      const parts = cleaned.split(/\s+/).filter(part => part !== "");
      if (parts.length === 0) return undefined;
      if (parts.length === 1 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(parts[0]!) && aliases.has(parts[0]!)) {
        current = parts[0]!;
        continue;
      }
      return cleaned;
    }
    return undefined;
  };
  // A packed body is substituted with its quotation intact, so a code word
  // the body named stays one word when the executed call is read again; a
  // chain is followed the same way the cleaned body is (zsh 5.9, 2026-12-02
  // review).
  const aliasRawBodyText = (word: string): string | undefined => {
    let current = word;
    const seen = new Set<string>();
    while (globals.has(current) && !seen.has(current)) {
      seen.add(current);
      const body = aliases.get(current);
      if (body === undefined) return undefined;
      const parts = cleanAlias(body).split(/\s+/).filter(part => part !== "");
      if (parts.length === 0) return undefined;
      if (parts.length === 1 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(parts[0]!) && aliases.has(parts[0]!)) {
        current = parts[0]!;
        continue;
      }
      return body;
    }
    return undefined;
  };
  // A qualifier's code runs when the word expands, at a point the scan cannot
  // order against the store word, so an option it sets widens the command;
  // that is read where the qualifier codes are scanned (2026-12-02 review).
  const regions: (number | undefined)[] = [undefined];
  for (const word of words) {
    if (word.region !== undefined && !regions.includes(word.region)) regions.push(word.region);
  }
  for (const region of regions) {
    const indices: number[] = [];
    for (let index = 0; index < words.length; index++) {
      if (words[index]!.region === region) indices.push(index);
    }
    let i = 0;
    while (i < indices.length) {
      const first = words[indices[i]!]!;
      if (!first.commandStart) { i++; continue; }
      let end = i + 1;
      while (end < indices.length && !words[indices[end]!]!.commandStart) end++;
      const statement: { item: CommandWord; index: number }[] = [];
      for (let k = i; k < end; k++) {
        const index = indices[k]!;
        const item = words[index]!;
        if (item.redirection) continue;
        statement.push({ item, index });
      }
      const at = end < indices.length ? indices[end]! : Number.MAX_SAFE_INTEGER;
      // Options set through the options[] parameter are assignments, and only
      // a leading assignment is one: an argument that spells the same text is
      // data. An array assignment, including set -A, or a key built at run
      // time is a spelling this scan cannot place (2026-12-02 review).
      let leading = 0;
      while (leading < statement.length && assignmentWord(statement[leading]!.item.text)) leading++;
      for (let k = 0; k < leading; k++) {
        const item = statement[k]!.item;
        if (!/^options(\+)?=|^options\[/.test(item.text)) continue;
        if (/^options\+?=/.test(item.text)) { widen = true; continue; }
        recordAssignment(item.text, at, region);
      }
      let programAt = 0;
      while (programAt < statement.length && assignmentWord(statement[programAt]!.item.text)) programAt++;
      // A wrapper before the builtin still runs it in the current shell
      // (builtin, noglob, nocorrect, command, time and ! are precommands;
      // repeat takes its count before the body), and the wrapper's own option
      // words and -- terminator stand between it and the program it runs
      // (2026-12-02 review).
      while (programAt < statement.length) {
        const candidate = statement[programAt]!.item.text;
        if (!WRAPPER_WORDS.has(candidate) && candidate !== "repeat") break;
        programAt += candidate === "repeat" ? 2 : 1;
        if (candidate === "repeat") continue;
        const valueOptions = WRAPPER_VALUE_OPTIONS[candidate];
        while (programAt < statement.length) {
          // An option word the shell builds may be an option or a --, so it
          // stands between the wrapper and its program and the builtin behind
          // it is still read (2026-12-02 review).
          if (statement[programAt]!.item.dynamic) { programAt++; continue; }
          const option = statement[programAt]!.item.text;
          if (option === "-" || option === "--") { programAt++; if (option === "--") break; continue; }
          if (!/^[-+]/.test(option) || option.length < 2) break;
          programAt++;
          if (valueOptions && valueOptions.test(option)) programAt++;
        }
      }
      const program = statement[programAt]?.item;
      if (program) {
        const args = statement.slice(programAt + 1);
        const uncertain = args.some(arg => arg.item.dynamic || arg.item.locale || arg.item.fragment);
        const name = program.text;
        // An alias is read with the words that follow its name, so an option
        // builtin it completes at the call site and an alias that names
        // another are read too (2026-12-02 review).
        if (aliases.has(name)) {
          const call = [aliases.get(name)!,
            ...args.map(arg => aliases.get(arg.item.text) ?? arg.item.raw)].join(" ");
          // A body ending in whitespace makes the shell expand the word after
          // it, and a chain of such bodies can carry option text this scan
          // cannot order, so the command is weighed under every state (zsh
          // 5.9, 2026-12-02 review).
          if (args.length && /\s$/.test(cleanAlias(aliases.get(name)!))) widen = true;
          readExecuted(call, uncertain, at, region);
        } else if (name === "eval") {
          readExecuted(args.map(arg => aliasWordText(arg.item.text)).join(" "), uncertain, at, region);
        } else if (name === "trap") {
          const handler = args.find(arg => !/^-[a-zA-Z]+$/.test(arg.item.text) && arg.item.text !== "--");
          if (handler) {
            readExecuted(aliasWordText(handler.item.text),
              Boolean(handler.item.dynamic || handler.item.locale || handler.item.fragment), at, region);
          }
        } else if (name === "alias") {
          // A -g alias stands wherever its name does, so only its name is
          // substituted into an executed body; an ordinary alias stands at
          // command position alone (zsh 5.9, 2026-12-02 review).
          const global = args.some(arg => /^-[a-zA-Z]*g[a-zA-Z]*$/.test(arg.item.text));
          for (const arg of args) {
            const equals = arg.item.text.indexOf("=");
            if (equals <= 0) continue;
            const aliasName = arg.item.text.slice(0, equals);
            const body = arg.item.text.slice(equals + 1);
            aliases.set(aliasName, body);
            if (global) globals.add(aliasName);
            readExecuted(body, arg.item.dynamic || arg.item.locale, at, region);
          }
        } else if (DECLARATION_WORDS.has(name)) {
          for (const arg of args) {
            // A declaration whose whole argument or whose name part the shell
            // builds may write options[...]; one assigning a literal name a
            // built value writes only that name (2026-12-02 review).
            // A fragment before the equals sign may build the name, so it can
            // write options[] or an alias table this scan cannot name; only a
            // fragment after the equals sign is a built value (2026-12-02
            // review).
            if (arg.item.fragment && !arg.item.assignmentTail) { widen = true; continue; }
            if (arg.item.dynamic || arg.item.locale || arg.item.fragment) {
              const assigned = arg.item.text.split("=")[0]!;
              if (/^options\[/.test(assigned)) {
                // A fragment that spells no whole assignment is a write this
                // scan cannot read, so it widens like any other (2026-12-02
                // review).
                if (optionsAssignmentChange(arg.item.text) === null) widen = true;
                else recordAssignment(arg.item.text, at, region);
                continue;
              }
              if (/[$`(]/.test(assigned)) widen = true;
              continue;
            }
            if (/^[-+]/.test(arg.item.text)) continue;
            if (/^options\[/.test(arg.item.text)) recordAssignment(arg.item.text, at, region);
          }
        } else if (name === "read" || name === "print" || name === "printf") {
          // These write the parameter a word names; a word naming
          // options[...] sets that option to a value the scan cannot read,
          // however its -v is glued, and read's bare options array is the
          // whole options parameter (2026-12-02 review).
          // An alias body that quotes its whole text names the quoted word
          // once the shell expands it, and a chain of aliases is followed to
          // the name or text at its end (zsh 5.9, 2026-12-02 review).
          const resolvedName = (word: CommandWord): string =>
            aliasBodyText(word.text) ?? aliasWordText(word.text);
          let sawValue = false;
          for (const arg of args) {
            const target = resolvedName(arg.item);
            if (/^-[a-zA-Z]*v/.test(target)) {
              sawValue = true;
              if (/options\[/.test(target) || arg.item.dynamic || arg.item.locale
                  || arg.item.fragment) widen = true;
              continue;
            }
            if (/^options\[/.test(target)) { widen = true; continue; }
            if (name === "read" && (arg.item.dynamic || arg.item.locale || arg.item.fragment)) {
              widen = true;
              continue;
            }
            if (target === "options"
                && args.some(peer => /^-[a-zA-Z]*[aA]/.test(resolvedName(peer.item)))) {
              widen = true;
              continue;
            }
            if (sawValue && (arg.item.dynamic || arg.item.locale || arg.item.fragment)) {
              widen = true;
              continue;
            }
            if (!target.startsWith("-")) sawValue = false;
          }
        }
        if (name === "setopt" || name === "unsetopt" || name === "set") {
          // setopt turns a plain name on and unsetopt turns it off; set takes
          // its polarity from -o or +o (2026-12-02 review).
          const enabling = name !== "unsetopt";
          const list = expandAliasArgs(args);
          let change: Partial<GlobOptions> = {};
          let failed = uncertain;
          for (let k = 0; k < list.length && !failed; k++) {
            // A zsh global alias stands wherever its name does, so a flag it
            // spells is read as that flag (2026-12-02 review).
            let text = flagAliasText(list[k]!.item.text);
            if (name === "setopt" && /^-[mM]/.test(text)) { failed = true; break; }
            if ((name === "setopt" || name === "unsetopt") && (text === "-" || text === "--")) continue;
            // set -A assigns an array, and an option set through it is not one
            // this scan can place (2026-12-02 review).
            if (name === "set" && /^[-+][A-Za-z]*A/.test(text)) { failed = true; break; }
            // An option name carried by the cluster's o, glued or as the next
            // word, with any flag before it: set -o extendedglob, set
            // -oextendedglob, set -eo extendedglob, set -eoextendedglob and
            // set -4o extendedglob alike; +o turns it off, while +4 turns
            // GLOB_DOTS on under unsetopt. The o that carries the name is the
            // one whose suffix names a glob option, not the last o a name
            // happens to hold (2026-12-02 review).
            let carried: { sign: string; flags: string; name: string | undefined } | null = null;
            let fallback: { sign: string; flags: string; name: string | undefined } | null = null;
            if (text.startsWith("-") || text.startsWith("+")) {
              const body = text.slice(1);
              for (let o = body.indexOf("o"); o >= 0; o = body.indexOf("o", o + 1)) {
                const flags = body.slice(0, o);
                const rest = body.slice(o + 1);
                if (!/^[A-Za-z0-9]*$/.test(flags)) continue;
                if (rest !== "" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest)) continue;
                const candidate = { sign: text[0]!, flags, name: rest === "" ? undefined : rest };
                if (rest !== "" && globOptionName(rest) !== null) { carried = candidate; break; }
                if (rest === "") { fallback ??= candidate; continue; }
                if (globishName(rest) || benignGlobOption(rest)) fallback ??= candidate;
              }
              carried ??= fallback;
            }
            if (carried) {
              if (name === "unsetopt") { failed = true; break; }
              if (carried.flags.includes("4")) {
                change = combineChanges(change, { dot: (carried.sign === "-") === enabling });
              }
              let value = carried.name;
              if (value === undefined) {
                const next = list[k + 1]?.item;
                if (!next || next.dynamic || next.locale || next.fragment) { failed = true; break; }
                value = next.text;
                k++;
              }
              const named = aliasChainText(value);
              const parsed = optionChange(named, carried.sign === "-" && enabling);
              if (parsed === "unknown") { failed = true; break; }
              if (parsed) change = combineChanges(change, parsed);
              continue;
            }
            const dots = /^([-+])[A-Za-z0-9]*4/.exec(text);
            if (dots) {
              change = combineChanges(change, { dot: (dots[1] === "-") === enabling });
              continue;
            }
            if (name !== "setopt" && name !== "unsetopt") continue;
            if (text.startsWith("-") || text.startsWith("+")) { failed = true; break; }
            // A zsh global alias stands wherever its name does, so a name
            // setopt takes resolves through the alias table (2026-12-02
            // review).
            const parsed = optionChange(aliasChainText(text), enabling);
            if (parsed === "unknown") { failed = true; break; }
            if (parsed) change = combineChanges(change, parsed);
          }
          if (failed) widen = true;
          else if (Object.keys(change).length) record(at, region, change);
        } else if (name === "shopt") {
          if (uncertain) widen = true;
          const sets = args.some(arg => /^-[a-z]*s/.test(arg.item.text));
          const unsets = args.some(arg => /^-[a-z]*u/.test(arg.item.text));
          if (sets && unsets) widen = true;
          // bash names the options shopt reads: extglob and dotglob are the two
          // that change which name a word matches (2026-12-02 review).
          const shoptChange = (value: string, enabling: boolean): Partial<GlobOptions> | null | "unknown" => {
            const text = value.toLowerCase();
            if (text === "extglob") return { extglob: enabling };
            if (text === "dotglob") return { dot: enabling };
            if (benignGlobOption(text)) return null;
            return globishName(text) ? "unknown" : null;
          };
          for (const arg of args) {
            if (arg.item.text.startsWith("-")) continue;
            if (!sets && !unsets) continue;
            const parsed = shoptChange(arg.item.text, sets);
            if (parsed === "unknown") widen = true;
            else if (parsed) record(at, region, parsed);
          }
        } else if (name === "emulate") {
          // emulate takes its flags and their arguments glued or split: -o
          // extendedglob, -oextendedglob, -Ro extendedglob, -Rc body and
          // -Roextendedglob -c body; a -c body runs under the emulation and
          // does not leave its options in the outer shell (2026-12-02
          // review).
          let change: Partial<GlobOptions> = {};
          let dynamic = uncertain;
          let body: string | undefined;
          const consumed = new Set<number>();
          for (let k = 0; k < args.length; k++) {
            let text = flagAliasText(args[k]!.item.text);
            const bodyText = globals.has(args[k]!.item.text)
              ? aliasBodyText(args[k]!.item.text)
              : undefined;
            if (bodyText !== undefined) {
              const coded = /^-c\s+([\s\S]+)$/.exec(bodyText);
              if (coded) { body = coded[1]!; continue; }
              // A body of more than one word packs flags and a code body
              // together, so the emulation is read again with the body
              // standing in the alias's place, where the flags and the code it
              // runs are read as the words they are; a chain of aliases ends
              // at that body the same way (zsh 5.9, 2026-12-02 review).
              const parts = bodyText.split(/\s+/).filter(part => part !== "");
              if (parts.length !== 1) {
                const rawBody = aliasRawBodyText(args[k]!.item.text) ?? bodyText;
                const rebuilt = ["emulate",
                  ...args.map((arg, index) => index === k ? rawBody : arg.item.raw)].join(" ");
                readExecuted(rebuilt, false, at, region);
                continue;
              }
            }
            if (!text.startsWith("-") && !text.startsWith("+")) continue;
            const sign = text[0]!;
            const flags = text.slice(1);
            // The flags are read left to right: o takes the rest of the token
            // as the option name, or the next word when nothing follows it,
            // and c takes the rest as the body, so a name that holds a c is a
            // name and never a body (2026-12-02 review).
            for (let f = 0; f < flags.length; f++) {
              const flag = flags[f]!;
              if (flag === "o") {
                const glued = flags.slice(f + 1);
                if (glued) {
                  const parsed = optionChange(aliasChainText(glued), sign === "-");
                  if (parsed === "unknown") dynamic = true;
                  else if (parsed) change = combineChanges(change, parsed);
                } else {
                  const next = args[k + 1]?.item;
                  if (!next || next.dynamic || next.locale || next.fragment) {
                    dynamic = true;
                    if (next) consumed.add(k + 1);
                  }
                  else {
                    consumed.add(k + 1);
                    const parsed = optionChange(aliasChainText(next.text), sign === "-");
                    if (parsed === "unknown") dynamic = true;
                    else if (parsed) change = combineChanges(change, parsed);
                  }
                }
                break;
              }
              if (flag === "c") {
                const glued = flags.slice(f + 1);
                if (glued) body = aliasWordText(glued);
                else {
                  const next = args[k + 1]?.item;
                  if (next) { consumed.add(k + 1); body = aliasWordText(next.text); }
                }
                break;
              }
            }
          }
          let target: string | undefined;
          for (let k = 0; k < args.length; k++) {
            if (consumed.has(k)) continue;
            const text = args[k]!.item.text;
            if (text.startsWith("-") || text.startsWith("+")) continue;
            target = text;
            break;
          }
          let unknownTarget = false;
          if (target === "ksh") change = combineChanges({ extglob: true }, change);
          else if (target === "zsh") change = combineChanges({ extglob: false }, change);
          else if (target !== undefined) unknownTarget = true;
          if (body === undefined && dynamic) {
            // A flag word the shell builds may be -c, whose body is a word
            // after it: every literal word that is no flag and no target is
            // read as a possible body under every state (2026-12-02 review).
            for (let k = 0; k < args.length; k++) {
              if (consumed.has(k)) continue;
              const arg = args[k]!.item;
              if (arg.text.startsWith("-") || arg.text.startsWith("+")) continue;
              if (arg.dynamic || arg.locale || arg.fragment) continue;
              if (arg.text === target) continue;
              bodies.push({ text: arg.text, change, widen: true });
            }
          }
          if (body === undefined) {
            // A built word no literal -o value claims may be the -c flag or
            // the body behind it, and neither can be read, so the command is
            // withheld (2026-12-02 review).
            for (let k = 0; k < args.length; k++) {
              if (consumed.has(k)) continue;
              const arg = args[k]!.item;
              if (arg.dynamic || arg.locale || arg.fragment) { withhold = true; break; }
            }
          }
          if (body !== undefined) {
            // A body runs under the emulation and leaves the outer shell's
            // options alone; an emulation this scan does not model weighs its
            // body under every state (2026-12-02 review). A body that exports
            // BASHOPTS carries it to a bash the command runs after it.
            if (bodyCarriesBashopts(body)) bashopts = true;
            bodies.push({ text: body, change, widen: unknownTarget || dynamic });
          } else if (dynamic || unknownTarget) {
            widen = true;
          } else if (Object.keys(change).length) {
            record(at, region, change);
          }
        }
      }
      i = end;
    }
  }
  // A global alias standing in argument position can split the command, so a
  // body holding a separator widens it (zsh 5.9, 2026-12-02 review).
  for (const word of words) {
    const body = aliases.get(word.text);
    if (body !== undefined && /[;&|\n]/.test(body)) { widen = true; break; }
  }
  return { events, widen, bodies, executed, withhold, bashopts };
}

const startsWithDot = (parts: readonly string[]) => parts[0] === "." || parts[0] === "\\.";

// Whether EXTENDED_GLOB gives this pattern a negation or an exclusion the scan
// does not weigh: ^ negates, and a ~ inside a path segment excludes the
// pattern after it. A ~ that begins a segment is the home-directory form, not
// an exclusion (zsh 5.9, 2026-12-02 review).
function exclusionPattern(pattern: string): boolean {
  let bracketed = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "\\") { i++; continue; }
    if (char === "[") { bracketed = true; continue; }
    if (char === "]") { bracketed = false; continue; }
    if (bracketed) continue;
    if (char === "^") return true;
    if (char === "~" && i > 0 && pattern[i - 1] !== "/") return true;
  }
  return false;
}

function patternNamesStore(pattern: string, storePaths: readonly string[],
                           dotGlob = false, options: GlobOptions = NO_GLOB_OPTIONS): boolean {
  // A pattern EXTENDED_GLOB turns into a negation or an exclusion is one this
  // scan cannot weigh, so the word is withheld (zsh 5.9, 2026-12-02 review).
  if (options.extended && exclusionPattern(pattern)) return true;
  const segments = pattern.split("/");
  const leaf = segments.pop() ?? "";
  const parts = globParts(leaf);
  const steps = globSteps(leaf, options.extended, options.extglob);
  const dotMatches = dotGlob || options.dot;
  // A hidden name is weighed only against a reading that can begin with the
  // dot: the literal reading when its first atom is the dot, the group
  // reading when its first step spells one, or either when the command turns
  // GLOB_DOTS on for the shell (zsh's (D)) or a leading wildcard reaches the
  // dot (2026-12-02 review).
  const literalNames = (template: string): boolean =>
    (!template.startsWith(".") || dotMatches || startsWithDot(parts)) && overlapsName(parts, [...template]);
  const stepsName = (template: string): boolean =>
    (!template.startsWith(".") || dotMatches || stepsStartWithDot(steps, options.extglob))
      && stepsOverlap(steps, [...template.toLowerCase()]);
  const named = (template: string): boolean => literalNames(template) || stepsName(template);
  if (storePaths.some(path => named(basename(path)))) return true;
  if (SOURCE_FILE.test(literalPattern(leaf))) return false;
  if (HIDDEN_STORE_TEMPLATES.some(named)) return true;
  if (STORE_CUES.some(([cue, name]) => hasStoreCue(parts, cue) && named(name))) return true;
  // A store's parent reaches the leaf through any segment the word spells,
  // with only ** between them, since ** matches no directory at all as well as
  // several (zsh 5.9, 2026-12-02 review).
  const parentNamed = (text: string, template: string): boolean => {
    const parent = globParts(text);
    const parentSteps = globSteps(text, options.extended, options.extglob);
    return (!template.startsWith(".") || dotMatches || startsWithDot(parent))
        && overlapsName(parent, [...template])
      || (!template.startsWith(".") || dotMatches || stepsStartWithDot(parentSteps, options.extglob))
        && stepsOverlap(parentSteps, [...template.toLowerCase()]);
  };
  const parentReached = (template: string): boolean => {
    for (let q = segments.length - 1; q >= 0; q--) {
      // Only a ** (or zsh's symlink-following ***) matches no directory at
      // all, and a . segment, quoted or escaped, or an empty segment names the
      // same directory, so both reach the parent (zsh 5.9 and bash 5.3.20,
      // 2026-12-02 review).
      if (!segments.slice(q + 1).every(segment =>
        segment === "**" || segment === "***" || segment === "." || segment === "\\." || segment === "")) break;
      if (parentNamed(segments[q]!, template)) return true;
    }
    return false;
  };
  return (parentReached(".docker") && named("config.json"))
    || (parentReached(".kube") && named("config"));
}

// A shell wildcard parsed into what it can match: an atom (a literal or a
// bracket class), a single-character wildcard, a star, or a group whose
// branches are sequences of the same. The matcher weighs these as an
// automaton beside a store name, so a group of any width costs states rather
// than enumerated strings: .+(p|g|a|s|x) spells .pgpass out of 15625
// sequences a variant list could not hold (2026-12-02 review).
type GlobStep =
  | { kind: "atom"; atom: string }
  | { kind: "any" }
  | { kind: "star" }
  | { kind: "group"; op: string; branches: GlobStep[][] }
  // The readings of one set: bash's extglob takes the wildcard before a set
  // as the group operator, and zsh reads the wildcard and the set beside it,
  // so bash reads the group as optional and zsh 5.9 reads any character then
  // the group, which still names the hidden env store (2026-12-02 review).
  | { kind: "either"; options: GlobStep[][] };

function bracketClassEnd(text: string, start: number, lastClose: number): number {
  if (start >= lastClose) return -1;
  let end = start + 1;
  if (text[end] === "!" || text[end] === "^") end++;
  if (text[end] === "]") end++;
  while (end < text.length && text[end] !== "]") {
    if (text[end] === "[" && text[end + 1] === ":") {
      let close = end + 2;
      while (close < text.length && /^[a-z]$/.test(text[close]!)) close++;
      if (text[close] === ":" && text[close + 1] === "]") { end = close + 2; continue; }
    }
    end += text[end] === "\\" ? 2 : 1;
  }
  return end < text.length ? end : -1;
}

function groupCloser(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\\") { i++; continue; }
    if (char === "(") depth++;
    else if (char === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitBranches(content: string): string[] {
  const branches: string[] = [""];
  let depth = 0;
  for (let i = 0; i < content.length; i++) {
    const char = content[i]!;
    if (char === "\\") {
      branches[branches.length - 1] += char + (content[i + 1] ?? "");
      i++;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")") depth--;
    if (char === "|" && depth === 0) {
      branches.push("");
      continue;
    }
    branches[branches.length - 1] += char;
  }
  return branches;
}

function globSteps(pattern: string, extended = false, extglob = false): GlobStep[] {
  const text = pattern.toLowerCase();
  const lastClose = text.lastIndexOf("]");
  const stepsOf = (source: string): GlobStep[] => {
    const steps: GlobStep[] = [];
    for (let i = 0; i < source.length; i++) {
      const char = source[i]!;
      if (char === "\\") {
        steps.push({ kind: "atom", atom: char + (source[i + 1] ?? "") });
        i++;
        continue;
      }
      if (char === "[") {
        const end = bracketClassEnd(source, i, lastClose);
        if (end < 0) {
          steps.push({ kind: "star" });
          continue;
        }
        steps.push({ kind: "atom", atom: bracketSource(source.slice(i, end + 1)) });
        i = end;
        continue;
      }
      if (char === "*") { steps.push({ kind: "star" }); continue; }
      if (char === "?") { steps.push({ kind: "any" }); continue; }
      if (char === "#") {
        // EXTENDED_GLOB reads a hash after an element as repetition: one
        // (##) or more (#) of what stands before it. Without the option the
        // hash is ordinary text, and the shells refuse a pattern they do not
        // understand before matching anything (2026-12-02 review).
        const double = source[i + 1] === "#";
        if (!extended || steps.length === 0) {
          steps.push({ kind: "atom", atom: "#" });
          if (double) { steps.push({ kind: "atom", atom: "#" }); i++; }
          continue;
        }
        const previous = steps.pop()!;
        // EXTENDED_GLOB repetition is its own operator, not kshglob's * or +:
        // a `#` group can match nothing whether or not the command enabled
        // kshglob, so the two must not share a reading (2026-12-02 review).
        steps.push({ kind: "group", op: double ? "##" : "#", branches: [[previous]] });
        if (double) i++;
        continue;
      }
      if (char !== "(") {
        steps.push({ kind: "atom", atom: char });
        continue;
      }
      const close = groupCloser(source, i);
      if (close < 0) {
        steps.push({ kind: "atom", atom: "(" });
        continue;
      }
      let op = "";
      const previous = steps[steps.length - 1];
      let beside: GlobStep[] = [];
      if (previous?.kind === "any") { op = "?"; steps.pop(); beside = [previous]; }
      else if (previous?.kind === "star") { op = "*"; steps.pop(); beside = [previous]; }
      else if (previous?.kind === "atom" && previous.atom.length === 1 && "+@!".includes(previous.atom)) {
        op = previous.atom;
        steps.pop();
      }
      const branches = splitBranches(source.slice(i + 1, close)).map(stepsOf);
      // A trailing set zsh reads as a qualifier list is no group to zsh:
      // *(x) selects executable files and matches no dotfile, so only the
      // extglob reading stands. A set holding a bar or text the grammar
      // refuses is the group zsh matches (2026-12-02 review).
      const content = source.slice(i + 1, close);
      const qualified = close === source.length - 1 && bareQualifierSet(content)
        && readQualifierText(content) !== null;
      if (beside.length && !qualified && !extglob) {
        // The wildcard is both the operator and a step of the other reading.
        // With kshglob or extglob enabled the shell reads the wildcard as the
        // group operator alone, so only the group reading stands
        // (2026-12-02 review).
        steps.push({ kind: "either", options: [[...beside, { kind: "group", op: "", branches }],
          [{ kind: "group", op, branches }]] });
      } else {
        steps.push({ kind: "group", op, branches });
      }
      i = close;
    }
    return steps;
  };
  return stepsOf(text);
}

// A quotation's text is literal to the glob, so every character that would
// otherwise be a metacharacter is escaped (2026-12-02 review).
function escapeGlobText(text: string): string {
  return text.replace(/[\\*?\[\](){}|]/g, character => "\\" + character);
}

// The characters an ANSI-C quotation spells once its escapes are applied, and
// the index of its closing quote; null when it never closes. Octal and hex
// escapes are read at their low eight bits, as zsh reads them.
function ansiCString(command: string, start: number): { text: string; end: number } | null {
  let text = "";
  for (let i = start; i < command.length; i++) {
    const char = command[i]!;
    if (char === "'") return { text, end: i };
    if (char !== "\\") { text += char; continue; }
    const next = command[i + 1];
    if (next === undefined) return null;
    i++;
    switch (next) {
      case "a": text += "\x07"; break;
      case "b": text += "\b"; break;
      case "e": case "E": text += "\x1b"; break;
      case "f": text += "\f"; break;
      case "n": text += "\n"; break;
      case "r": text += "\r"; break;
      case "t": text += "\t"; break;
      case "v": text += "\v"; break;
      case "x": {
        let digits = "";
        while (digits.length < 2 && /[0-9A-Fa-f]/.test(command[i + 1] ?? "")) digits += command[++i]!;
        if (digits) text += String.fromCharCode(parseInt(digits, 16) & 0xff);
        break;
      }
      case "u": case "U": {
        // zsh reads \u with four hex digits and \U with eight as a code point,
        // and a value beyond Unicode's range is left as the text it spells
        // (2026-12-02 review).
        const width = next === "u" ? 4 : 8;
        let digits = "";
        while (digits.length < width && /[0-9A-Fa-f]/.test(command[i + 1] ?? "")) digits += command[++i]!;
        const code = digits === "" ? -1 : parseInt(digits, 16);
        if (code >= 0 && code <= 0x10ffff) text += String.fromCodePoint(code);
        else text += next + digits;
        break;
      }
      default:
        if (/[0-7]/.test(next)) {
          let digits = next;
          while (digits.length < 3 && /[0-7]/.test(command[i + 1] ?? "")) digits += command[++i]!;
          text += String.fromCharCode(parseInt(digits, 8) & 0xff);
        } else {
          text += next;
        }
    }
  }
  return null;
}

// The index after a backtick command's closing backtick, or -1 when none.
function backtickEnd(command: string, start: number): number {
  for (let i = start + 1; i < command.length; i++) {
    if (command[i] === "\\") { i++; continue; }
    if (command[i] === "`") return i + 1;
  }
  return -1;
}

// The index after the expansion that starts at the dollar, or -1 when it
// never ends; a dollar that begins no expansion reads as a single character.
function expansionEnd(command: string, dollar: number): number {
  const paren = dollarParen(command, dollar);
  if (paren >= 0) {
    const close = balancedParenEnd(command, paren);
    return close < 0 ? -1 : close + 1;
  }
  if (command[dollar + 1] === "{") {
    const close = parameterEnd(command, dollar + 1);
    return close === null ? -1 : close + 1;
  }
  if (command[dollar + 1] === "\"") {
    let i = dollar + 2;
    while (i < command.length && command[i] !== "\"") i += command[i] === "\\" ? 2 : 1;
    return i >= command.length ? -1 : i + 1;
  }
  let i = dollar + 1;
  while (/[=~^]/.test(command[i] ?? "")) i++;
  if (/[A-Za-z_]/.test(command[i] ?? "")) {
    while (/[A-Za-z0-9_]/.test(command[i] ?? "")) i++;
  } else if (/[0-9]/.test(command[i] ?? "")) {
    while (/[0-9]/.test(command[i] ?? "")) i++;
  } else if (command[i] !== undefined) {
    i++;
  }
  while (command[i] === "[") {
    const close = subscriptEnd(command, i);
    if (close < 0) return -1;
    i = close;
  }
  return i;
}

// The pattern text zsh reads for the word that starts at the index, once the
// shell has removed its quotations and expanded what they hold: a quoted
// character is literal, an expansion is text the scan does not know and so a
// wildcard, and the word ends where the shell's separators begin. Returns
// null for a word the scan cannot follow (2026-12-02 review).
function globText(command: string, start: number): string | null {
  let out = "";
  let depth = 0;
  for (let i = start; i < command.length; i++) {
    const char = command[i]!;
    if (char === "\\") {
      const next = command[i + 1];
      if (next === undefined) return null;
      out += char + next;
      i++;
      continue;
    }
    if (char === "$" && command[i + 1] === "'") {
      const value = ansiCString(command, i + 2);
      if (!value) return null;
      out += escapeGlobText(value.text);
      i = value.end;
      continue;
    }
    if (char === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) return null;
      out += escapeGlobText(command.slice(i + 1, close));
      i = close;
      continue;
    }
    if (char === "\"") {
      i++;
      for (; i < command.length && command[i] !== "\""; i++) {
        const inner = command[i]!;
        if (inner === "\\") {
          const next = command[i + 1];
          if (next !== undefined) { out += escapeGlobText(next); i++; }
          continue;
        }
        if (inner === "$" || inner === "`") {
          const end = inner === "$" ? expansionEnd(command, i) : backtickEnd(command, i);
          if (end < 0) return null;
          out += "*";
          i = end - 1;
          continue;
        }
        out += escapeGlobText(inner);
      }
      if (i >= command.length) return null;
      continue;
    }
    if (char === "$" || char === "`") {
      const end = char === "$" ? expansionEnd(command, i) : backtickEnd(command, i);
      if (end < 0) return null;
      out += "*";
      i = end - 1;
      continue;
    }
    if (char === "(") { depth++; out += char; continue; }
    if (char === ")") {
      if (depth === 0) break;
      depth--;
      out += char;
      continue;
    }
    if (/\s/.test(char)) break;
    if (depth === 0 && /[;&<>|]/.test(char)) break;
    out += char;
  }
  return out;
}

// The words zsh globs when a bare parenthesized set stands as an argument:
// its pattern text, with every brace expansion alternative a word of its own
// so the qualifier list that follows the expansion is read with each. Null
// means the word cannot be built at all, and the command is refused
// (2026-12-02 review).
function globReadingAt(command: string, start: number): string[] | null {
  const text = globText(command, start);
  if (text === null) return null;
  const alternatives = braceAlternatives(text);
  if (alternatives === null) return null;
  return alternatives.length ? alternatives : [text];
}

// Whether a step may match no character, which leaves the step after it at
// the start of the word: a star, a negated group (walked as any run), an empty
// alternative of a group, or a set zsh and bash read with an empty reading
// (2026-12-02 review).
function stepNullable(step: GlobStep): boolean {
  if (step.kind === "star") return true;
  if (step.kind === "group") {
    // The extglob operators ? and * and the negated ! all may match nothing;
    // @ and + need a branch, which may itself match nothing.
    if (step.op === "!" || step.op === "?" || step.op === "*" || step.op === "#") return true;
    return step.branches.some(stepsNullable);
  }
  if (step.kind === "either") return step.options.some(stepsNullable);
  return false;
}

function stepsNullable(steps: readonly GlobStep[]): boolean {
  return steps.every(stepNullable);
}

// Whether the pattern can begin with a literal dot once every element that
// matches nothing is stepped over. An any step begins with some character and
// settles it; a group that cannot be empty and holds no dotted alternative
// settles it too (2026-12-02 review).
function stepsStartWithDot(steps: readonly GlobStep[], extglob = false): boolean {
  for (const step of steps) {
    if (step.kind === "atom") return step.atom === "." || step.atom === "\\.";
    // A wildcard that must consume a character settles the first one, and the
    // shells match no dotfile through it: *.json matches no dot-named .e[n]v
    // file. A star that matches nothing leaves the literal beside it, but the
    // shells still refuse the dotfile, so it settles the answer too
    // (2026-12-02 review).
    if (step.kind === "any" || step.kind === "star") return false;
    if (step.kind === "group") {
      // A negated group names no hidden name: the shells decide the dotfile
      // question on the pattern's first character, and `!` is not a dot
      // (2026-12-02 review).
      if (step.op === "!") return false;
      // The kshglob/extglob operators take the set as a group only where the
      // command enabled the option: without it the shell reads a literal
      // character first (+, @) or a wildcard that settles the dot (?, *), so
      // no reading reaches a hidden name (2026-12-02 review).
      if (step.op === "?" || step.op === "*" || step.op === "+" || step.op === "@") {
        if (!extglob) return false;
      }
      if (step.branches.some(branch => stepsStartWithDot(branch, extglob))) return true;
      if (step.op === "?" || step.op === "*" || step.op === "+" || step.op === "@") continue;
      // EXTENDED_GLOB repetition needs no kshglob: `#` may repeat nothing, so
      // the step after it can begin the word, and `##` must take one round of
      // whatever stands before it.
      if (step.op === "#") continue;
      if (step.branches.some(stepsNullable)) continue;
      return false;
    }
    // Beside the extglob reading, the wildcard-alone reading is the one the
    // shell takes unless the command enabled the option (2026-12-02 review).
    const options = extglob ? step.options : [step.options[0]!];
    if (options.some(option => stepsStartWithDot(option, extglob))) return true;
    if (options.some(stepsNullable)) continue;
    return false;
  }
  return false;
}

type GlobNfa = { eps: number[][]; moves: { from: number; to: number; step: GlobStep }[]; start: number; end: number };

function globNfa(steps: readonly GlobStep[]): GlobNfa {
  const eps: number[][] = [];
  const moves: { from: number; to: number; step: GlobStep }[] = [];
  const state = (): number => { eps.push([]); return eps.length - 1; };
  const link = (from: number, to: number): void => { eps[from]!.push(to); };
  function single(item: GlobStep): [number, number] {
    const start = state();
    const end = state();
    if (item.kind === "star") {
      link(start, end);
      moves.push({ from: start, to: start, step: { kind: "any" } });
      return [start, end];
    }
    if (item.kind === "either") {
      // Each reading stands beside the others: a string any of them matches
      // is one the word can spell.
      for (const option of item.options) {
        const [inner, out] = sequence(option);
        link(start, inner);
        link(out, end);
      }
      return [start, end];
    }
    if (item.kind === "group") {
      // A negated group matches every string its branches do not, so the
      // conservative reading is any run at all: the negated group names the
      // hidden store because its tail is not the excluded text
      // (2026-12-02 review).
      if (item.op === "!") {
        link(start, end);
        moves.push({ from: start, to: start, step: { kind: "any" } });
        return [start, end];
      }
      const op = item.op;
      const ends: number[] = [];
      for (const branch of item.branches) {
        const [inner, out] = sequence(branch);
        link(start, inner);
        ends.push(out);
      }
      for (const out of ends) link(out, end);
      if (op === "?" || op === "*" || op === "#") link(start, end);
      // One round of the group at least: # is zero-or-more, ## at least one.
      if (op === "+" || op === "*" || op === "#" || op === "##") for (const out of ends) link(out, start);
      return [start, end];
    }
    moves.push({ from: start, to: end, step: item });
    return [start, end];
  }
  function sequence(items: readonly GlobStep[]): [number, number] {
    const start = state();
    let tail = start;
    for (const item of items) {
      const [inner, out] = single(item);
      link(tail, inner);
      tail = out;
    }
    const end = state();
    link(tail, end);
    return [start, end];
  }
  const [start, end] = sequence(steps);
  return { eps, moves, start, end };
}

function stepMatchesChar(step: GlobStep, character: string): boolean {
  return step.kind !== "atom" || matchesAtom(step.atom, character);
}

// Whether the word's pattern and the template can spell one string: the
// pattern automaton is walked beside the template's atoms, a template star
// standing for any run and the pattern's own stars and optional groups for
// none (2026-12-02 review).
function stepsOverlap(steps: readonly GlobStep[], template: readonly string[]): boolean {
  const nfa = globNfa(steps);
  const pending: [number, number][] = [[nfa.start, 0]];
  const seen = new Set<number>();
  while (pending.length) {
    const [at, position] = pending.pop()!;
    const key = at * (template.length + 1) + position;
    if (seen.has(key)) continue;
    seen.add(key);
    if (at === nfa.end && position === template.length) return true;
    if (position < template.length && template[position] === "*") pending.push([at, position + 1]);
    for (const next of nfa.eps[at]!) pending.push([next, position]);
    for (const move of nfa.moves) {
      if (move.from !== at) continue;
      if (position >= template.length) continue;
      if (template[position] === "*") pending.push([move.to, position]);
      else if (stepMatchesChar(move.step, template[position]!)) pending.push([move.to, position + 1]);
    }
  }
  return false;
}

// A word names a store when the pattern's own text or the groups it holds
// match one. A bash extglob reading is weighed when asked for, since a set
// zsh removes as a qualifier list is a group behind ?, *, +, @ or ! in bash
// (2026-12-02 review).
function storePatternNames(pattern: string, storePaths: readonly string[], extglob = false,
                           dotGlob = false, options: GlobOptions = NO_GLOB_OPTIONS): boolean {
  if (!extglob) {
    const trailing = trailingQualifierList(pattern);
    if (trailing) {
      pattern = trailing.pattern;
      dotGlob = dotGlob || trailing.dots;
    }
  }
  return patternNamesStore(pattern, storePaths, dotGlob, options);
}

// A comma the shell never sees as a separator, because a backslash escapes it
// or a quotation swallowed it, keeps a group the character set BRACE_CCL reads
// (zsh 5.9, 2026-12-02 review).
function hasUnescapedComma(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "\\") { index++; continue; }
    if (text[index] === ",") return true;
  }
  return false;
}

function braceNamesStore(pattern: string, storePaths: readonly string[], windows: boolean,
                         dotGlob = false, options: GlobOptions = NO_GLOB_OPTIONS): boolean {
  if (options.braceCcl) {
    // BRACE_CCL turns every comma-free brace group into the character set it
    // spells, enumerated a member at a time so a dot member is the . segment
    // and a slash member separates segments. A comma keeps a brace expansion,
    // a set holding ^, !, [ or ] is a character class this scan does not
    // read, and a group or set too wide to enumerate is refused (zsh 5.9,
    // 2026-12-02 review).
    let candidates: string[] | null = [""];
    let k = 0;
    while (k < pattern.length && candidates !== null) {
      const ch = pattern[k]!;
      if (ch === "\\") {
        const piece = pattern.slice(k, k + 2);
        candidates = candidates.map(candidate => candidate + piece);
        k += 2;
        continue;
      }
      if (ch !== "{") {
        candidates = candidates.map(candidate => candidate + ch);
        k++;
        continue;
      }
      let depth = 1;
      let close = k + 1;
      while (close < pattern.length && depth > 0) {
        const c = pattern[close]!;
        if (c === "\\") { close += 2; continue; }
        if (c === "{") depth++;
        else if (c === "}") depth--;
        close++;
      }
      if (depth > 0) return true;
      const body = pattern.slice(k + 1, close - 1);
      if (body.includes("{") || body.includes("}")) return true;
      if (hasUnescapedComma(body)) {
        const piece = pattern.slice(k, close);
        candidates = candidates.map(candidate => candidate + piece);
        k = close;
        continue;
      }
      // Quotation and escaping inside a set name the character itself, so the
      // body is decoded before its members and ranges are read (zsh 5.9,
      // 2026-12-02 review).
      const plain = body.replace(/\\(.)/gs, "$1");
      if (plain.includes("\\")) return true;
      const members: string[] = [];
      let refused = false;
      for (let m = 0; m < plain.length; m++) {
        const c = plain[m]!;
        if (c === "^" || c === "!" || c === "[" || c === "]") { refused = true; break; }
        if (plain[m + 1] === "-" && m + 2 < plain.length) {
          const from = c.codePointAt(0)!;
          const to = plain[m + 2]!.codePointAt(0)!;
          if (to < from || to - from > 127) { refused = true; break; }
          for (let point = from; point <= to; point++) members.push(String.fromCodePoint(point));
          m += 2;
          continue;
        }
        members.push(c);
      }
      if (refused || members.length === 0) return true;
      const next: string[] = [];
      for (const candidate of candidates) {
        for (const member of members) {
          next.push(candidate + member);
          if (next.length > 1024) return true;
        }
      }
      candidates = next;
      k = close;
    }
    if (candidates === null) return true;
    if (candidates.length !== 1 || candidates[0] !== pattern) {
      return candidates.some(candidate =>
        braceNamesStore(candidate, storePaths, windows, dotGlob, { ...options, braceCcl: false }));
    }
  }
  const alternatives = braceAlternatives(pattern);
  if (alternatives === null) return true;
  return (alternatives.length ? alternatives : [pattern]).some(candidate => {
    // A candidate that spells a . or an empty segment names the path a
    // segment shorter, so it is matched collapsed whatever it holds (zsh 5.9,
    // 2026-12-02 review).
    const shape = candidate.replace(/\/\\\.(?=\/)/g, "").replace(/\/\.(?=\/)/g, "").replace(/\/{2,}/g, "/");
    // A candidate holding a group is pattern text the shell globs, so it is
    // weighed as a pattern even when it holds no *, ? or bracket; EXTENDED_GLOB
    // gives #, ^ and ~ their meaning too, so a candidate holding one is
    // pattern text that can reach the store (zsh 5.9, 2026-12-02 review).
    const wildcard = globParts(shape).some(atom => atom === "*" || atom === "?" || bracket(atom))
      || /[()]/.test(shape)
      || (options.extended && /[#^~]/.test(shape));
    return wildcard ? storePatternNames(shape, storePaths, false, dotGlob, options)
      : namedStore({ path: literalPattern(shape) }, storePaths, windows) !== undefined;
  });
}

export function namedStores(tool: string, input: Record<string, unknown>, storePaths: readonly string[], windows: boolean): string[] | null {
  if (windows) storePaths = storePaths.map(windowsStorePath);
  if (!shellTool(tool)) {
    if (tool === "Grep" && typeof input.glob === "string"
        && (mentionsStore(input.glob, storePaths) || patternNamesStore(input.glob, storePaths)
            || braceNamesStore(input.glob, storePaths, windows))) return null;
    const path = namedStore(input, storePaths, windows);
    return path ? [path] : [];
  }
  const command = input.command;
  if (typeof command !== "string" || echoingProse(command)) return [];
  return shellStores(command, tool === "Bash", storePaths, windows, 0);
}

function expandedChildArgument(word: CommandWord, bash: boolean): boolean {
  if (word.dynamic || word.locale) return true;
  if (bash) return word.glob || word.pattern.startsWith("~") || braceGroup(word.pattern) !== undefined;
  // A quoted PowerShell string can contain literal metacharacters. An
  // unquoted expression, splat or script block cannot certify one argv item.
  return word.expression;
}

// Wrappers that run the next non-option word as the program. The list is a
// convenience, not the rule: a shell a wrapper this list misses starts is
// still caught by its own body flag below.
const CHILD_WRAPPERS = /^(?:command|builtin|exec|env|sudo|doas|nohup|time|nice|timeout|setsid|stdbuf|ionice|chrt|taskset|flock|prlimit|nsenter|chroot|fakeroot|unbuffer|script|busybox|coproc|xargs|find|repeat|noglob|nocorrect)$/;

// A wrapper's options that take a value of their own, by the wrapper that
// reads it, so the wrapped program is found where the shell finds it. Only
// options that truly take a value are listed: a missed value would make the
// next word read as a program, and a listed non-value would hide one.
const WRAPPER_VALUE_OPTIONS: Record<string, RegExp> = {
  sudo: /^(?:-u|-g|-p|-C|-r|-t|-U|-T|-R|-D|-a|--user|--group|--prompt|--close-from|--role|--type|--other-user|--chdir|--login-class|--command-timeout)$/,
  doas: /^(?:-u|-C)$/,
  env: /^(?:-u|-C|-S|--unset|--chdir|--split-string)$/,
  nice: /^(?:-n|--adjustment)$/,
  time: /^(?:-f|-o|--format|--output)$/,
  timeout: /^(?:-s|-k|--signal|--kill-after)$/,
  ionice: /^(?:-c|-n|-p|-P|-u)$/,
  stdbuf: /^(?:-i|-o|-e)$/,
  chrt: /^(?:-p|-T|-D)$/,
  exec: /^-a$/,
};

// A wrapper whose first non-option operands are its own (a count, a duration,
// a directory, a lock file, a priority), not the program that follows them.
const WRAPPER_OPERANDS: Record<string, number> = {
  repeat: 1, timeout: 1, chroot: 1, flock: 1, chrt: 1, taskset: 1,
};

// A keyword that begins a command list: the word after it is the program.
const LIST_KEYWORDS = /^(?:then|do|else|elif|if|while|until|function|!|\{)$/;
// A command word that takes a compound command leaves the parenthesis after it
// where a subshell stands. time and repeat keep their wrapper handling, so
// their options and counts are still skipped on the way to the program.
const COMPOUND_OPENERS = /^(?:then|do|else|elif|if|while|until|!|\{|for|select|time|coproc|repeat)$/;
// A word that closes one; nothing about it starts a program.
const LIST_ENDINGS = /^(?:fi|done|esac|\})$/;

function literalProgram(word: CommandWord): boolean {
  return word.raw === word.text && !word.dynamic && !word.locale && !word.expression;
}

function bodyFlagAhead(words: readonly CommandWord[], index: number, posix: boolean, powershell: boolean): boolean {
  if (!posix && !powershell) return false;
  for (let next = index + 1; next < words.length; next++) {
    const option = words[next]!;
    if (option.redirection || option.region) continue;
    if (option.commandStart) return false;
    if (posix && /^-[abefhiklmnptuvxBCEHPT]*c[abefhiklmnptuvxBCEHPT]*$/.test(option.text)) return true;
    if (powershell && /^-(?:c|co|com|comm|comma|comman|command)$/i.test(option.text)) return true;
  }
  return false;
}

// Only executable words introduce another shell language. An ordinary quoted
// argument keeps its meaning even when it contains a shell name and switches.
function unsafeChild(words: readonly CommandWord[], bash: boolean, stores: readonly string[], windows: boolean, depth: number,
                     inherited: GlobOptions = NO_GLOB_OPTIONS): boolean {
  // The index of the token after from, looking past redirection targets,
  // which are never an option's value.
  const valueIndex = (from: number): number => {
    let at = from + 1;
    while (at < words.length && (words[at]!.redirection || words[at]!.region)) at++;
    return at;
  };
  // An option's value has to be a word the scan can read: a value the shell
  // builds, or one split around a substitution, names no option this scan can
  // place, and the word after it is not the shell's body.
  const staticValueIndex = (from: number): number => {
    const at = valueIndex(from);
    const value = words[at];
    if (value === undefined || expandedChildArgument(value, bash)) return -1;
    if (words[at + 1]?.region) return -1;
    return at;
  };
  // A child bash starts with the shopt options BASHOPTS names in its
  // environment, so an assignment, env or export of it hands every shell
  // below the options it enables (bash 5.3.20, 2026-12-02 review).
  let bashopts = NO_GLOB_OPTIONS;
  let bashoptsSeen = false;
  let bashoptsUnreadable = false;
  for (const word of words) {
    if (word.redirection || word.region) continue;
    const match = /^BASHOPTS(?:=|\+=)(.*)$/.exec(word.text);
    if (!match) {
      // Any other spelling naming the variable can set it in a way this scan
      // cannot read, so the child weighs every state (2026-12-02 review).
      if (/BASHOPTS/.test(word.text)) bashoptsUnreadable = true;
      continue;
    }
    bashoptsSeen = true;
    if (word.dynamic || word.locale || /[$`(]/.test(match[1]!)) { bashoptsUnreadable = true; continue; }
    for (const name of match[1]!.split(/[:\s]+/)) {
      const parts = name.toLowerCase();
      if (parts === "dotglob") bashopts = mergeOptions(bashopts, { dot: true });
      if (parts === "extglob") bashopts = mergeOptions(bashopts, { extglob: true });
    }
  }
  // A mention that matched no static spelling, export BASHOPTS=dotglob as one
  // quoted word for one, sets no seen flag, yet it can still set the variable,
  // so it weighs every state on its own (zsh 5.9, 2026-12-02 review).
  const regionInherited = bashoptsUnreadable
    ? unionOptions(inherited, { extglob: true, extended: true, dot: true, braceCcl: true })
    : bashoptsSeen
      ? unionOptions(inherited, bashopts)
      : inherited;
  let executable = false;
  let wrapped = false;
  let rewrittenArgs = false;
  let lastRegion = 0;
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    // A substitution inside a redirection's target is a script of its own: it
    // runs when the target is evaluated, so it is inspected as its own segment
    // and the wrapper, option and body searches of the segment around it look
    // past every word of it.
    if (word.region) {
      if (word.region !== lastRegion) {
        lastRegion = word.region;
        const inner = words
          .filter(candidate => candidate.region === word.region)
          .map(candidate => ({ ...candidate, region: undefined }));
        if (unsafeChild(inner, bash, stores, windows, depth, regionInherited)) return true;
      }
      continue;
    }
    // A redirection's target is an operand of the redirection, never a
    // program, an option or a body of its own.
    if (word.redirection) continue;
    // The tail of an assignment word split around a substitution is still the
    // assignment: it names no program, claims no command position and is no
    // option's value. A tail that continues a command word is that word's
    // program and is inspected like any other program word.
    if (word.fragment && word.assignmentTail) continue;
    if (word.commandStart) {
      executable = true;
      wrapped = false;
      rewrittenArgs = false;
    }
    const program = basename(word.text).replace(/\.exe$/, "");
    const posix = /^(?:ba|da|a)?sh$/.test(program);
    const powershell = /^(?:pwsh|powershell)$/.test(program);
    const evaluate = bash ? program === "eval" : /^(?:iex|invoke-expression)$/.test(program);
    if (!executable) {
      // A brace after a function's name opens the body, wherever the name
      // stood: the program inside the braces is the one that runs when the
      // function is called, and this command line names it.
      if (program === "{") {
        executable = true;
        continue;
      }
      // A wrapper this rule does not name can still start a shell, so a
      // literal shell name followed by its own body flag is inspected
      // wherever it stands in the command. A quoted word stays data.
      if (!literalProgram(word) || !bodyFlagAhead(words, index, posix, powershell)) continue;
      executable = true;
      wrapped = false;
      rewrittenArgs = false;
    }
    if (CHILD_WRAPPERS.test(program)) {
      wrapped = true;
      if (program === "xargs" || program === "find") rewrittenArgs = true;
      continue;
    }
    if (wrapped && /^(?:-S|--split-string(?:=|$))/.test(word.text)) return true;
    if (LIST_KEYWORDS.test(program)) {
      // A group opener or a keyword keeps the command position: the program
      // after it is the one that runs, so a body inside braces is inspected.
      executable = true;
      continue;
    }
    if (LIST_ENDINGS.test(program) || word.text.startsWith("-")
        || /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(word.text)) continue;
    if (/^(?:cmd|t?csh|m?ksh|zsh|fish|\$shell|%comspec%)$/.test(program)) return true;
    if (!powershell && program === "trap") {
      // A trap's first operand is a command string the shell runs when its
      // event fires, so it is inspected like eval's body. A bare trap lists
      // handlers, and a trap naming only a signal resets one.
      let handler = index + 1;
      let ended = false;
      while (handler < words.length
          && (words[handler]!.redirection || words[handler]!.region || !words[handler]!.commandStart)) {
        // A redirection's target stands before the handler and is not it, even
        // when the substitution inside it left a word at command position.
        if (words[handler]!.redirection || words[handler]!.region) { handler++; continue; }
        const text = words[handler]!.text;
        if (!ended && text === "--") {
          // A terminator the shell builds is no terminator this scan can place.
          if (words[handler]!.dynamic || words[handler]!.locale) return true;
          ended = true;
          handler++;
          continue;
        }
        if (!ended && /^-[a-z]+$/.test(text)) { handler++; continue; }
        break;
      }
      const body = words[handler];
      if (body && !body.commandStart) {
        if (expandedChildArgument(body, bash) || depth >= MAX_CHILD_SHELL_DEPTH) return true;
        const paths = shellStores(body.text, bash, stores, windows, depth + 1, inherited);
        if (paths === null || paths.length) return true;
      }
      executable = false;
      continue;
    }
    if (!posix && !powershell && !evaluate) {
      executable = wrapped;
      continue;
    }
    executable = false;
    if (rewrittenArgs) return true;
    let bodyIndex = index + 1;
    // An option the shell hands its script, -O extglob or -o extendedglob
    // beside the more common shopt inside the body, starts the child with
    // that option on, and it keeps every option the parent command could
    // establish (2026-12-02 review).
    let childOptions: GlobOptions = regionInherited;
    const noteGlobOption = (value: string | undefined): void => {
      if (value === undefined) return;
      // bash's -O names shopt options, extglob and dotglob among them; zsh's
      // -o takes the names setopt reads (2026-12-02 review).
      const text = value.toLowerCase();
      if (text === "extglob") { childOptions = mergeOptions(childOptions, { extglob: true }); return; }
      if (text === "dotglob") { childOptions = mergeOptions(childOptions, { dot: true }); return; }
      const parsed = globOptionName(value);
      if (!parsed) return;
      childOptions = mergeOptions(childOptions, { [parsed.option]: true });
    };
    if (!evaluate) {
      // Recognized options before the body flag are skipped. A --help or
      // --version leaves no body, so the shell word itself is not a child.
      let found = false;
      for (; bodyIndex < words.length; bodyIndex++) {
        const option = words[bodyIndex]!;
        if (option.redirection || option.region) continue;
        if (option.commandStart) break;
        // An option the shell builds is no option this scan can place.
        if (option.dynamic || option.locale) return true;
        if (expandedChildArgument(option, bash)) return true;
        if (posix && /^-[abefhiklmnptuvxBCEHPT]*c[abefhiklmnptuvxBCEHPT]*$/.test(option.text)) { found = true; break; }
        if (powershell && /^-(?:c|co|com|comm|comma|comman|command)$/i.test(option.text)) { found = true; break; }
        if (posix && /^(?:-o|-O|--rcfile|--init-file)$/.test(option.text)) {
          const valueIndex = staticValueIndex(bodyIndex);
          if (valueIndex < 0) return true;
          if (option.text === "-o" || option.text === "-O") noteGlobOption(words[valueIndex]?.text);
          bodyIndex = valueIndex;
          continue;
        }
        if (posix && /^--(?:rcfile|init-file)=/.test(option.text)) {
          // A value the shell builds can become more than one argv item.
          if (expandedChildArgument(option, bash)) return true;
          continue;
        }
        if (/^(?:--help|--version|-version)$/i.test(option.text)) continue;
        if (posix && /^(?:--norc|--noprofile|-[abefhiklmnptuvxBCEHPT]+)$/.test(option.text)) continue;
        if (posix && /^(?:\+o|\+O)$/.test(option.text)) {
          bodyIndex = staticValueIndex(bodyIndex);
          if (bodyIndex < 0) return true;
          continue;
        }
        if (posix && /^\+[abefhiklmnptuvxBCEHPT]+$/.test(option.text)) continue;
        if (powershell && /^-(?:noprofile|nologo|noninteractive)$/i.test(option.text)) continue;
        return true;
      }
      if (!found) {
        // A shell asked only for its version draws no body, however its own
        // redirections stand among the words. The words after the shell are
        // read up to the next command, never into another command's words.
        const rest = words.slice(index + 1, bodyIndex)
          .filter(word => !word.redirection && !word.region);
        if (rest.length === 1 && /^(?:--help|--version|-version)$/i.test(rest[0]!.text)) continue;
        return true;
      }
      // Options may still follow the body flag, and -- ends them. The first
      // remaining operand is the script the child runs; an option's own
      // argument is not that operand.
      let ended = false;
      bodyIndex++;
      for (; bodyIndex < words.length; bodyIndex++) {
        const token = words[bodyIndex]!;
        if (token.redirection || token.region) continue;
        if (token.commandStart) break;
        if (token.dynamic || token.locale) return true;
        if (expandedChildArgument(token, bash)) return true;
        const text = token.text;
        if (!ended && text === "--") { ended = true; continue; }
        // A lone dash ends the options too, and the script follows it. It is
        // not the stdin marker here: that refusal is for a PowerShell shell
        // whose body is the dash, below.
        if (!ended && posix && text === "-") { ended = true; continue; }
        // A plus option is still an option: bash -c +e 'script' runs the
        // script, and +o and +O take their own value.
        if (!ended && (text.startsWith("-") || text.startsWith("+")) && text !== "-") {
          if (posix && /^(?:-o|-O|--rcfile|--init-file)$/.test(text)) {
            const valueIndex = staticValueIndex(bodyIndex);
            if (valueIndex < 0) return true;
            if (text === "-o" || text === "-O") noteGlobOption(words[valueIndex]?.text);
            bodyIndex = valueIndex;
            continue;
          }
          if (posix && /^--(?:rcfile|init-file)=/.test(text)) {
            if (expandedChildArgument(token, bash)) return true;
            continue;
          }
          if (/^(?:--help|--version|-version)$/i.test(text)) continue;
          if (posix && /^(?:--norc|--noprofile|-[abefhiklmnptuvxBCEHPT]+)$/.test(text)) continue;
          if (posix && /^(?:\+o|\+O)$/.test(text)) {
            bodyIndex = staticValueIndex(bodyIndex);
            if (bodyIndex < 0) return true;
            continue;
          }
          if (posix && /^\+[abefhiklmnptuvxBCEHPT]+$/.test(text)) continue;
          if (powershell && /^-(?:c|co|com|comm|comma|comman|command|noprofile|nologo|noninteractive)$/i.test(text)) continue;
          return true;
        }
        break;
      }
      while (bodyIndex < words.length && (words[bodyIndex]!.redirection || words[bodyIndex]!.region)) bodyIndex++;
      if (bodyIndex === words.length || words[bodyIndex]?.commandStart) return true;
    }
    while (bodyIndex < words.length && (words[bodyIndex]!.redirection || words[bodyIndex]!.region)) bodyIndex++;
    const body = words[bodyIndex];
    if (!body || body.commandStart || expandedChildArgument(body, bash) || depth >= MAX_CHILD_SHELL_DEPTH) return true;
    if (powershell && body.text === "-") return true;
    // These evaluators can join additional arguments into the program, and a
    // redirection's target is not one of them.
    let restIndex = bodyIndex + 1;
    while (restIndex < words.length && (words[restIndex]!.redirection || words[restIndex]!.region)) restIndex++;
    const rest = words[restIndex];
    if ((powershell || evaluate) && rest && !rest.commandStart) return true;
    const paths = shellStores(body.text, evaluate ? bash : posix, stores, windows, depth + 1, childOptions);
    if (paths === null || paths.length) return true;
  }
  return false;
}

function shellStores(command: string, bash: boolean, storePaths: readonly string[], windows: boolean, depth: number,
                     inherited: GlobOptions = NO_GLOB_OPTIONS, carriedBashopts = false): string[] | null {
  const qualifiers: GlobQualifierScan = { codes: [] };
  const words = shellWords(command, bash, qualifiers);
  if (words === null) return null;
  // A child bash inherits BASHOPTS from the command wherever the assignment
  // stands: a region, an append, an eval body, a trap handler, a qualifier's
  // code or an alias body. The word the parser reads is what the shell runs,
  // so a spelling split by quotation or an escape is still the variable the
  // child reads, an assignment whose name or value is built may be it too, and
  // a split across statements makes the option list unreadable here: a command
  // that both carries BASHOPTS and runs bash is weighed under every state
  // rather than read as ordinary (zsh 5.9 and bash 5.3.20, 2026-12-02 review).
  const bashWord = /(^|[^A-Za-z0-9_])bash([^A-Za-z0-9_]|$)/i;
  const runsBash = words.some(word => bashWord.test(word.text))
    || qualifiers.codes.some(code => bashWord.test(code));
  const mentionsBashopts = words.some(word => /BASHOPTS/.test(word.text))
    || /BASHOPTS/.test(command);
  const buildsAssignment = words.some(word => (word.dynamic || word.locale || word.fragment)
    && word.raw.includes("=")
    && /[\$`"']/.test(word.raw.slice(0, word.raw.indexOf("="))));
  if (runsBash && (mentionsBashopts || buildsAssignment)) return null;
  const optionReading = globOptionStatements(words, bash, depth);
  if (optionReading.withhold) return null;
  // A body this scan read may export BASHOPTS as well, and a name the shell
  // builds may be the program that runs bash, so the taint reaches an
  // enclosing command and a word the shell builds next to it weighs every
  // state (zsh 5.9 and bash 5.3.20, 2026-12-02 review). Only a built word that
  // can stand where the program does counts: an assignment word names a
  // variable, not the program, whatever its subscript builds. A qualifier's
  // code runs while the word expands, so a BASHOPTS it exports is carried
  // into the command the same way.
  const qualifierBashopts = qualifiers.codes.some(code => {
    if (/BASHOPTS/.test(code)) return true;
    const codeWords = shellWords(code, bash);
    return codeWords !== null && codeWords.some(word => /BASHOPTS/.test(word.text)
      || ((word.dynamic || word.locale || word.fragment) && word.raw.includes("=")));
  });
  const carriesBashopts = carriedBashopts || mentionsBashopts || buildsAssignment
    || optionReading.bashopts || qualifierBashopts;
  const builtProgram = words.some(word => (word.dynamic || word.locale)
    && !word.fragment && !/[\[\]=]/.test(word.text));
  if (carriesBashopts && (runsBash || builtProgram)) return null;
  // A qualifier's code runs when its word expands, so an option it sets
  // widens the command rather than being ordered against the store word
  // (2026-12-02 review).
  for (const code of qualifiers.codes) {
    const codeQualifiers: GlobQualifierScan = { codes: [] };
    const codeWords = shellWords(code, bash, codeQualifiers);
    if (codeWords === null) return null;
    const codeReading = globOptionStatements(codeWords, bash, depth + 1);
    if (codeReading.withhold) return null;
    // A qualifier nested inside the code is read too, so its option sets the
    // command's state as an unplaceable one and widens it (2026-12-02 review).
    if (codeQualifiers.codes.length) optionReading.widen = true;
    if (codeReading.widen || codeReading.events.length || codeReading.bodies.length
        || codeReading.executed.length) optionReading.widen = true;
  }
  const straight = !optionReading.widen && !exposesStructure(command, words);
  // A command whose simple commands the scan cannot order is weighed under the
  // options its statements could leave on as well as the one it holds: a word
  // that names a store under either reading is withheld. A statement the scan
  // could not resolve widens every glob option. A straight command is weighed
  // with the option state that holds where each word stands, so a setopt
  // before it counts and an unsetopt after it does not; a word inside a
  // substitution or a process substitution is weighed under the statements
  // that region runs before it as well as those the outer command ran
  // (2026-12-02 review).
  const possibleOptions: GlobOptions = (() => {
    let possible: GlobOptions = inherited;
    for (const event of optionReading.events) {
      for (const option of ["extglob", "extended", "dot", "braceCcl"] as const) {
        if (event.change[option] === true) possible = mergeOptions(possible, { [option]: true });
      }
    }
    return possible;
  })();
  const widenedOptions: GlobOptions = optionReading.widen
    ? unionOptions(inherited, { extglob: true, extended: true, dot: true, braceCcl: true })
    : possibleOptions;
  const readingsOf = (index: number): readonly GlobOptions[] => {
    if (!straight) return [inherited, widenedOptions];
    const region = words[index]?.region;
    let state = region === undefined ? inherited : possibleOptions;
    for (const event of optionReading.events) {
      if (event.region !== region) continue;
      if (event.at > index) break;
      state = mergeOptions(state, event.change);
    }
    return [state];
  };
  // Every nested command this scan reads, a child shell, an eval body, a trap
  // handler and a qualifier's code, starts with every option the command could
  // establish, whatever order the statements stand in (2026-12-02 review).
  const nestedOptions: GlobOptions = straight ? possibleOptions : widenedOptions;
  // A word the shell globs but this scan cannot build, a brace expansion too
  // wide to enumerate among them, is refused rather than skipped
  // (2026-12-02 review).
  if (qualifiers.unreadable) return null;
  // A brace expansion builds the words the shell then globs, so each
  // alternative is a word of its own: its trailing qualifier list is read,
  // the groups it holds name what it can match, the dot matching (D) turned
  // on for the word stands for every alternative, and a code its set runs
  // joins the codes scanned below (2026-12-02 review).
  if (bash) {
    for (let index = 0; index < words.length; index++) {
      const word = words[index]!;
      const states = readingsOf(index);
      // Both spellings a word keeps are expanded: the pattern zsh reads with
      // its set removed and the extglob bash reads with the set kept. A brace
      // before a trailing extglob group is weighed in the second, so
      // {.pgpa,.foo}+(s) names .pgpass in bash 5.2 (2026-12-02 review).
      const spellings = [...new Set([word.pattern, word.extglob].filter((text): text is string => text !== undefined))];
      for (const spelling of spellings) {
        if (!spelling.includes("{")) continue;
        const alternatives = braceAlternatives(spelling);
        if (alternatives === null) return null;
        for (const candidate of alternatives) {
          // A candidate that begins with a group is pattern text, not a
          // command: the shell globs it as one word, so its groups are
          // weighed even where the re-parse below would read the opener as a
          // subshell (zsh 5.9, 2026-12-02 review).
          if (states.some(state => storePatternNames(windows ? windowsPatternPath(candidate) : candidate,
              storePaths, false, word.dotGlob || state.dot, state))) return null;
          const expanded = shellWords(candidate, bash, qualifiers);
          if (expanded === null) return null;
          // A candidate the parser could not read whole, its flag set stripped
          // and refused, is withheld like any other fuzzy word (2026-12-02
          // review).
          if (expanded.some(item => item.fuzzy)) return null;
          if (expanded.some(item => states.some(state => item.glob
              && (storePatternNames(windows ? windowsPatternPath(item.pattern) : item.pattern, storePaths, bash, word.dotGlob || item.dotGlob || state.dot, state)
                  || (item.extglob !== undefined
                      && storePatternNames(windows ? windowsPatternPath(item.extglob) : item.extglob, storePaths, true, word.dotGlob || item.dotGlob || state.dot, state)))))) return null;
          if (expanded.some(item => item.locale && mentionsStore(item.text, storePaths))) return null;
          if (expanded.some(item => namedStore({ path: item.text }, storePaths, windows) !== undefined)) return null;
        }
      }
    }
  }
  // A word the coproc's second reading builds is a word of its own: its
  // trailing qualifier list is read the way the shell reads one, so a code it
  // runs is scanned and a flag set it holds refuses the command, and each
  // brace alternative is weighed on its own (2026-12-02 review).
  for (const reading of qualifiers.readings ?? []) {
    for (const candidate of reading) {
      const local: GlobQualifierScan = { codes: [] };
      const parsed = shellWords("cat " + candidate, bash, local);
      if (parsed === null) return null;
      for (const code of local.codes) qualifiers.codes.push(code.replace(/\\(.)/g, "$1"));
      const weighed = parsed.filter(item => !item.commandStart);
      if (weighed.some(item => item.fuzzy)) return null;
      if (weighed.some(item => storePatternNames(windows ? windowsPatternPath(item.pattern) : item.pattern,
          storePaths, false, item.dotGlob || nestedOptions.dot, nestedOptions)
          || (item.extglob !== undefined
              && storePatternNames(windows ? windowsPatternPath(item.extglob) : item.extglob,
                  storePaths, true, item.dotGlob || nestedOptions.dot, nestedOptions)))) return null;
      if (weighed.some(item => item.locale && mentionsStore(item.text, storePaths))) return null;
    }
  }
  // Glob qualifier code runs as a command of its own, so a code this scan
  // cannot read, or one that reaches a store, withholds the whole command.
  // The bound is the same one a nested child shell is held to.
  if (qualifiers.codes.length && depth >= MAX_CHILD_SHELL_DEPTH) return null;
  for (const code of qualifiers.codes) {
    const found = shellStores(code, bash, storePaths, windows, depth + 1, nestedOptions,
      carriesBashopts);
    if (found === null || found.length) return null;
  }
  // An emulated shell's -c body is a command of its own, run with the
  // emulation's glob options, so it is scanned beside the qualifier code;
  // an emulation this scan does not model weighs it under every state
  // (zsh 5.9, 2026-12-02 review).
  for (const body of optionReading.bodies) {
    if (depth >= MAX_CHILD_SHELL_DEPTH) return null;
    const bodyOptions = mergeOptions(nestedOptions, body.change);
    const found = shellStores(body.text, bash, storePaths, windows, depth + 1,
      body.widen ? unionOptions(bodyOptions, { extglob: true, extended: true, dot: true, braceCcl: true })
        : bodyOptions, carriesBashopts);
    if (found === null || found.length) return null;
  }
  // Code the shell runs in the current shell is a command of its own, so a
  // string the scan cannot read, or one that reaches a store, withholds the
  // whole command (2026-12-02 review).
  for (const code of optionReading.executed) {
    if (depth >= MAX_CHILD_SHELL_DEPTH) return null;
    const found = shellStores(code.text, bash, storePaths, windows, depth + 1, nestedOptions,
      carriesBashopts);
    if (found === null || found.length) return null;
  }
  if ((depth > 0 && words.some(word => word.dynamic || word.locale))
      || unsafeChild(words, bash, storePaths, windows, depth, nestedOptions)) return null;
  // A plain rm with these flags removes operands without reading their content.
  // Keep the existing handling of commands that explicitly mention a store.
  if (bash && /^\s*rm\s+-(?:rf|fr)\s+(?:[\w.-]+\/)+\*\s*$/.test(command)
      && !mentionsStore(command, storePaths)) return [];
  // A source or . reads its operand as a script. When that script can arrive
  // on stdin (a device path, a heredoc, a here-string, a pipe or a process
  // substitution) or the operand's value is not in the text, the script is
  // one this scan has not read as a command, so the command is withheld. The
  // word is checked wherever it stands, since a keyword, a brace or an
  // assignment before it still leaves it the program that runs.
  const scansStdin = (list: readonly CommandWord[]): boolean => list.some((word, index) => {
    // A redirection's target, a region and an assignment's tail are never the
    // program: a target that spells source names no script, a region is
    // scanned as its own list, and a tail that continues a word standing where
    // a program goes is that program.
    if (word.redirection || word.region || (word.fragment && word.assignmentTail)) return false;
    const program = basename(word.text).replace(/\.exe$/, "");
    if (program !== "source" && program !== ".") return false;
    // A dot is also an ordinary operand (grep's search root, for one), so the
    // word is a source only where a program can stand: at the command
    // position, or after a list keyword or a wrapper that opens the command
    // segment. The segment's first word is its program, whatever options,
    // assignments or arguments stand between it and the word.
    let trailing = index - 1;
    while (trailing >= 0 && (list[trailing]!.redirection || list[trailing]!.region
        || (list[trailing]!.fragment && list[trailing]!.assignmentTail)
        || !list[trailing]!.commandStart)) trailing--;
    const first = trailing >= 0 ? list[trailing]! : undefined;
    const named = first === undefined ? "" : basename(first.text).replace(/\.exe$/, "");
    // A wrapper leaves the next program where the shell reads it: its own
    // options, those options' values, assignments and redirections stand
    // before it, and any other word is that program. A dot after a program
    // that already stood is an ordinary argument, not a script.
    const wrapperOpensProgram = (wrapper: string): boolean => {
      let valued = WRAPPER_VALUE_OPTIONS[wrapper];
      let operands = WRAPPER_OPERANDS[wrapper] ?? 0;
      let at = trailing + 1;
      let ended = false;
      while (at < index) {
        const between = list[at]!;
        if (between.redirection || between.region
            || (between.fragment && between.assignmentTail)) { at++; continue; }
        // A tail that adds no text continues a word already read.
        if (between.fragment && between.text === "") { at++; continue; }
        // A split word's tail names the program its word builds, and a word
        // the shell builds may vanish, split or become the program. Either
        // way the chain cannot be placed: the word after one stands before
        // the dot as a wrapper this scan cannot read, with options unknown.
        if (between.fragment || expandedChildArgument(between, bash)) {
          const tail = basename(between.text).replace(/\.exe$/, "");
          if (between.fragment && tail !== "find" && tail !== "xargs"
              && CHILD_WRAPPERS.test(tail)) {
            // The tail names a wrapper: its own options and operands stand.
            valued = WRAPPER_VALUE_OPTIONS[tail];
            operands = WRAPPER_OPERANDS[tail] ?? 0;
            ended = false;
            at++;
            continue;
          }
          valued = /^$/;
          operands = 0;
          ended = false;
          at++;
          continue;
        }
        const text = between.text;
        // A lone dash ends the options of a zsh builtin, as -- does in bash.
        if (!ended && (text === "--" || text === "-")) { ended = true; at++; continue; }
        if (!ended && assignmentWord(text)) { at++; continue; }
        if (!ended && text.startsWith("-")) {
          at += valued !== undefined && valued.test(text) ? 2 : 1;
          continue;
        }
        if (operands > 0) { operands--; at++; continue; }
        // A wrapper of its own still stands before the program it runs, with
        // its options and operands of its own.
        const chained = basename(text).replace(/\.exe$/, "");
        if (chained !== "find" && chained !== "xargs" && CHILD_WRAPPERS.test(chained)) {
          valued = WRAPPER_VALUE_OPTIONS[chained];
          operands = WRAPPER_OPERANDS[chained] ?? 0;
          // The chained wrapper reads its own options; the outer one's -- is
          // not its terminator.
          ended = false;
          at++;
          continue;
        }
        return false;
      }
      return true;
    };
    // find and xargs take a path or a command from their own arguments, not
    // the next word as a program, so neither makes the word after it a
    // source.
    const atCommand = word.commandStart
      || (first !== undefined && LIST_KEYWORDS.test(named))
      || (first !== undefined && named !== "find" && named !== "xargs"
          && CHILD_WRAPPERS.test(named) && wrapperOpensProgram(named));
    if (!atCommand) return false;
    // The operand follows the word; a -- before it is an option terminator,
    // not the script name, and a redirection's target is never it. A
    // terminator the shell builds is no terminator this scan can place.
    const nextOperand = (from: number): number => {
      let at = from;
      while (at < list.length
          && (list[at]!.redirection || list[at]!.region || list[at]!.fragment)) at++;
      return at;
    };
    let operandIndex = nextOperand(index + 1);
    if (operandIndex < list.length && list[operandIndex]!.text === "--") {
      if (list[operandIndex]!.dynamic || list[operandIndex]!.locale) return true;
      operandIndex = nextOperand(operandIndex + 1);
    }
    const operand = list[operandIndex];
    if (operand !== undefined && !operand.commandStart && (operand.dynamic || operand.locale)) return true;
    return /<<|<\/dev\/(?:stdin|fd\/\d+)|\/proc\/self\/fd\/\d+|\||<\(|>\(/.test(command);
  });
  // The words of a substitution inside a redirection's target run as a script
  // of their own, so each region is scanned the same way the segment is.
  const regions = [...new Set(words.map(word => word.region)
    .filter((region): region is number => region !== undefined))];
  const sourcesStdin = scansStdin(words) || regions.some(region => scansStdin(
    words.filter(word => word.region === region)
      .map(word => ({ ...word, region: undefined }))));
  if (sourcesStdin) return null;
  if (words.some(word => word.fuzzy && word.glob)) return null;
  if (words.some((word, index) => readingsOf(index).some(state => word.glob
      && (storePatternNames(windows ? windowsPatternPath(word.pattern) : word.pattern, storePaths, bash, word.dotGlob || state.dot, state)
          || (word.extglob !== undefined
              && storePatternNames(windows ? windowsPatternPath(word.extglob) : word.extglob, storePaths, true, word.dotGlob || state.dot, state)))))) return null;
  // A word holding EXTENDED_GLOB's negation or exclusion is one this scan does
  // not weigh, whether or not the parser already marks it a glob word
  // (zsh 5.9, 2026-12-02 review).
  if (words.some((word, index) => readingsOf(index).some(state => state.extended && exclusionPattern(word.pattern)))) return null;
  if (bash && words.some((word, index) => word.pattern.includes("{")
      && readingsOf(index).some(state => braceNamesStore(word.pattern, storePaths, windows, word.dotGlob || state.dot, state)))) return null;
  if (words.some(word => word.locale && mentionsStore(word.text, storePaths))) return null;
  if (!mentionsStore(command, storePaths) && !words.some(word => mentionsStore(windows ? windowsStorePath(word.text) : word.text, storePaths))) return [];
  // Only collect arguments whose value is known without evaluating the shell.
  if (/[;&|<>()\x60\r\n]/.test(command)) return null;
  if (bash && command.includes("\\")) return null;
  const files: string[] = [];
  const body = command.trim();
  for (const token of words) {
    let word = token.text;
    if (/^\$(?:HOME|\{HOME\})(?=\/)/.test(word)) {
      if (!bash || !/^"?\$(?:HOME|\{HOME\})(?:\/|"\/)/.test(token.raw)) return null;
      word = word.replace(/^\$(?:HOME|\{HOME\})/, "~");
    } else if (/^~(?:\/|$)/.test(word) && !/^~(?:\/|$)/.test(token.raw)) {
      return null;
    }
    if (/[$%{}]/.test(word)) return null;
    if (word.startsWith("~") && !/^(?:cat|head|tail|less|more|grep|rg|Get-Content)\s/i.test(body)) return null;
    const path = namedStore({ path: word }, storePaths, windows);
    if (path) files.push(path);
    else if (!SOURCE_FILE.test(word) && mentionsStore(word, storePaths)) return null;
  }
  return files;
}

const normalized = (value: string) => value.normalize("NFC").replaceAll("\\", "/").toLowerCase();
const basename = (value: string) => normalized(value).split("/").pop() ?? "";

function mentionsStore(text: string, storePaths: readonly string[]): boolean {
  // The label in a placeholder is data, including its literal word "secret".
  const unmasked = text.replace(/\[secret:[A-Za-z0-9_.-]{1,64}\]/g, "");
  // A . or empty segment names the same directory, so the text is also read
  // with those segments collapsed; a store path this scan matches otherwise
  // is still named by the path a shell resolves (2026-12-02 review).
  const flat = unmasked
    .replace(/\/\\\.(?=\/)/g, "")
    .replace(/\/\.(?=\/)/g, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\\\\\.(?=\\)/g, "")
    .replace(/\\{2,}/g, "\\");
  const forms = flat === unmasked ? [unmasked] : [unmasked, flat];
  return forms.some(form => STORE_MENTION.test(form) || storePaths.some(path => {
    const name = basename(path);
    return name !== "" && normalized(form).includes(name);
  }));
}

export async function writesPlaceholder(tool: string, input: Record<string, unknown>, storePaths: readonly string[],
                                        unsafeDestination: (path: string) => Promise<boolean>): Promise<boolean> {
  if (shellTool(tool)) {
    return typeof input.command === "string" && PLACEHOLDER.test(input.command);
  }
  if (!FILE_WRITERS.has(tool)) return false;
  const written = [input.content, input.new_string, input.new_source];
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) written.push((edit as { new_string?: unknown } | null)?.new_string);
  }
  if (!written.some(part => typeof part === "string" && PLACEHOLDER.test(part))) return false;
  const path = input.file_path ?? input.notebook_path ?? input.path;
  if (typeof path !== "string" || !path || namedStore(input, storePaths)) return true;
  return unsafeDestination(path);
}
