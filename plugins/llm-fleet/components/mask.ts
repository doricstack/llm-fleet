/** Display names are classified once. Rules only contribute spans to hide. */
export const MASK = "[masked]";
export const DEFAULT_NAME_CHARACTERS = 1024;
const LOOKAHEAD = 16384;

export type Masked = { text: string; rules: string[] };
type Span = (start: number, end: number) => void;

type Rule = {
  name: string;
  pattern: RegExp;
  kind?: "pem" | "url" | "sign-in" | "material" | "digit sign-in";
};

export const MASK_RULES: readonly Rule[] = [
  { name: "private key", kind: "pem", pattern: /-----(BEGIN|END) ([A-Z ]{0,29}PRIVATE KEY)-----/g },
  { name: "credentialed url", kind: "url", pattern: /:\/\/[^ /:]+:[^ /@]+@/g },
  { name: "key prefix", pattern: /\bsk-(?:proj-|ant-|live_)[A-Za-z0-9_-]{8,}/g },
  { name: "github token", pattern: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{20,}/g },
  { name: "aws key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "organization", pattern: /\borg_[A-Za-z0-9]+\b/gi },
  { name: "location", pattern: /\bloc_[A-Za-z0-9]+\b/gi },
  { name: "merchant identifier", pattern: /\bMID\b[ :=#-]*[0-9]{4,}/g },
  { name: "account number", pattern: /\b(?:account|acct|card|pan)\b[ :=#-]*[0-9]{6,}/gi },
  { name: "sign-in", kind: "sign-in", pattern: /\b(?:login|username|password|passwd|pwd|passcode)\b *[:=] */gi },
  { name: "sign-in", kind: "digit sign-in", pattern: /\b(?:login|password|passwd|pwd) +/gi },
  { name: "key material", kind: "material", pattern: /\b(?:token|secret|api[_-]?key|access[_-]?key|secure[_-]?key|key)\b *[:=] *["'([{]?/gi },
];

const WHITE = /[\p{Z}\u0009-\u000d\u001c-\u001f\u0085]/u;
const REMOVED = /[\p{C}\p{Default_Ignorable_Code_Point}]/u;

function readings(raw: string, bound: number) {
  const ascii = raw.slice(0, bound);
  if (!/[^ -~]/.test(ascii)) {
    return { joined: ascii, split: null, offsets: [] as number[], cut: ascii.length < raw.length };
  }
  const joined: string[] = [];
  const split: string[] = [];
  // Boundary in split UTF-16 offsets -> boundary in joined UTF-16 offsets.
  const offsets = [0];
  let length = 0;
  let rawEnd = 0;
  let removed = false;
  let differs = false;
  for (let count = 0; count < bound && rawEnd < raw.length; count++) {
    const point = String.fromCodePoint(raw.codePointAt(rawEnd)!);
    rawEnd += point.length;
    const char = WHITE.test(point) ? " " : point;
    if (REMOVED.test(char)) {
      removed = true;
      continue;
    }
    if (removed && char !== " " && joined.length && joined[joined.length - 1] !== " ") {
      split.push(" ");
      offsets.push(length);
      differs = true;
    }
    removed = false;
    split.push(char);
    joined.push(char);
    for (let unit = 0; unit < char.length; unit++) offsets.push(++length);
  }
  return { joined: joined.join(""), split: differs ? split.join("") : null,
           offsets, cut: rawEnd < raw.length };
}

function privateBlocks(text: string, pattern: RegExp, hide: Span): void {
  // Walk markers backwards so each header finds its first matching footer,
  // even when another label's block overlaps it or has no footer at all.
  const markers = Array.from(text.matchAll(pattern));
  const footers = new Map<string, number>();
  for (let i = markers.length - 1; i >= 0; i--) {
    const marker = markers[i]!;
    const label = marker[2]!;
    if (marker[1] === "END") footers.set(label, marker.index + marker[0].length);
    else hide(marker.index, footers.get(label) ?? text.length);
  }
}

const MATERIAL_CHAR = /[A-Za-z0-9+/_=.\-]/;
const SIGN_IN_CHAR = /[A-Za-z0-9._@+\-]/;
function material(value: string): boolean {
  return value.length >= 8 && (/[0-9+/_=.\-]/.test(value)
    || (/[a-z]/.test(value) && /[A-Z]/.test(value)));
}

function collect(text: string, rule: Rule, hide: Span): void {
  if (rule.kind === "pem") {
    privateBlocks(text, rule.pattern, hide);
    return;
  }
  let previousEnd = 0;
  for (const match of text.matchAll(rule.pattern)) {
    const start = match.index;
    const after = start + match[0].length;
    if (rule.kind === "url") {
      hide(start + 3, after - 1);
    } else if (rule.kind === undefined) {
      hide(start, after);
    } else {
      // Labels are scanned independently of their values. A suffix of a value
      // already judged cannot add a span: it either was hidden, or still fails
      // the same length and material tests. Its next delimiter may start a new run.
      if (after < previousEnd) continue;
      let end = after;
      if (rule.kind === "sign-in") {
        const space = text.indexOf(" ", after);
        end = space < 0 ? text.length : space;
        if (end > after) hide(start, end);
      } else {
        const alphabet = rule.kind === "material" ? MATERIAL_CHAR : SIGN_IN_CHAR;
        while (end < text.length && alphabet.test(text.charAt(end))) end++;
        const value = text.slice(after, end);
        if (rule.kind === "material" && material(value)) hide(start, end);
        if (rule.kind === "digit sign-in" && value.length >= 6 && /[0-9]/.test(value)) hide(after, end);
      }
      previousEnd = end;
    }
  }
}

// A candidate's left assertion belongs to its label. Its hidden span can start
// later (a bare sign-in). Only AWS, organization and location need a right
// assertion. For the latter two any nonempty prefix of the value can end there.
type Candidate = {
  name: string; start: number; min: number; max: number;
  left: boolean; right: boolean; viable?: boolean;
};

type Candidates = (Candidate[] | undefined)[];

function indexCandidates(text: string, offsets: number[] | null, rules: readonly Rule[],
                         buckets: Candidates): void {
  const at = (p: number) => offsets ? offsets[p]! : p;
  const word = /[a-zA-Z0-9_]/;
  // Positions in each character run are shared by overlapping labels.
  const runs = new Map<RegExp, number[]>();
  function run(p: number, chars: RegExp): number {
    let ends = runs.get(chars);
    if (!ends) {
      ends = [];
      runs.set(chars, ends);
    }
    if (ends[p] !== undefined) return ends[p]!;
    let end = p;
    while (end < text.length && chars.test(text[end]!) && ends[end] === undefined) end++;
    end = ends[end] ?? end;
    for (let i = p; i < end && ends[i] === undefined; i++) ends[i] = end;
    return end;
  }
  const alnum = /[a-zA-Z0-9]/;
  const vendor = /[a-zA-Z0-9_-]/;
  const github = /[a-zA-Z0-9_]/;
  const nonspace = /[^ ]/;
  const digits: number[] = [];
  const special: number[] = [];
  const lower: number[] = [];
  const upper: number[] = [];
  function traits(p: number): void {
    if (digits[p] !== undefined) return;
    for (let i = text.length; i >= 0; i--) {
      const ch = text[i] ?? "";
      digits[i] = /[0-9]/.test(ch) ? i : digits[i + 1] ?? Infinity;
      special[i] = /[0-9+/_=.\-]/.test(ch) ? i : special[i + 1] ?? Infinity;
      lower[i] = /[a-z]/.test(ch) ? i : lower[i + 1] ?? Infinity;
      upper[i] = /[A-Z]/.test(ch) ? i : upper[i + 1] ?? Infinity;
    }
  }
  for (const rule of rules) {
    if (rule.kind === "pem" || rule.kind === "url") continue;
    const id = rule.name === "organization" || rule.name === "location";
    const aws = rule.name === "aws key";
    const gh = rule.name === "github token";
    let source = rule.pattern.source.replace(/^\\b|^\(\?<!\[A-Za-z0-9\]\)/, "");
    if (id) source = source.slice(0, source.indexOf("["));
    else if (aws) source = source.slice(0, -2);
    else if (gh || rule.name === "key prefix") source = source.slice(0, source.lastIndexOf("["));
    // Labels can overlap, as in api_key and key. Do not skip the next label
    // merely because this one's value extends across it.
    const labels = new RegExp("(?=(" + source + "))", rule.pattern.flags);
    for (const label of text.matchAll(labels)) {
      const pos = label.index;
      const after = pos + label[1]!.length;
      let start = pos, end = after, minimum = after;
      if (id || gh || rule.name === "key prefix") {
        const chars = id ? alnum : gh ? github : vendor;
        end = run(after, chars);
        minimum = after + (id ? 1 : gh ? 20 : 8);
        if (end < minimum) continue;
      } else if (rule.kind === "sign-in") {
        end = run(after, nonspace);
        if (end === after) continue;
      } else if (rule.kind === "digit sign-in" || rule.kind === "material") {
        const isMaterial = rule.kind === "material";
        end = run(after, isMaterial ? MATERIAL_CHAR : SIGN_IN_CHAR);
        if (end - after < (isMaterial ? 8 : 6)) continue;
        traits(after);
        if (isMaterial) {
          if (special[after]! >= end && (upper[after]! >= end || lower[after]! >= end)) continue;
        } else {
          if (digits[after]! >= end) continue;
          start = after;
        }
      }
      const left = !pos || !(gh ? alnum : word).test(text[pos - 1]!);
      const right = !(id || aws) || end === text.length || !word.test(text[end]!);
      const position = at(pos);
      (buckets[position] ??= []).push({
        name: rule.name, start: at(start), min: at(id ? minimum : end), max: at(end), left, right,
      });
    }
  }
}

// A backward pass certifies which candidate chains have a right boundary.
// Then the forward pass hides only chains reached from a left boundary. Every
// range is swept once, even when thousands of variable-length ids touch.
function closeBoundaries(length: number, buckets: Candidates, ends: number[], fired: Set<string>,
                         displayEdge?: number): void {
  if (buckets.length === 0) return;
  const next = new Int32Array(length + 2);
  next[length + 1] = length + 1;
  const starts = new Uint8Array(length + 1);
  const leftEdges = new Uint8Array(length + 1);
  for (let p = 0; p < ends.length; p++) {
    if (ends[p] !== undefined) {
      starts[p] = 1;
      leftEdges[ends[p]!] = 1;
    }
  }
  if (displayEdge !== undefined) starts[displayEdge] = 1;
  for (let p = length; p >= 0; p--) {
    if (buckets[p]) for (const c of buckets[p]!) {
      c.viable = c.right || (next[c.min] ?? Infinity) <= c.max;
      if (c.viable && c.start === p) starts[p] = 1;
    }
    next[p] = starts[p] ? p : next[p + 1]!;
  }
  const previous = new Int32Array(length + 1);
  for (let p = 0; p <= length; p++) previous[p] = starts[p] ? p : previous[p - 1] ?? -1;
  const ranges = new Int32Array(length + 1).fill(-1);
  let through = -1;
  for (let p = 0; p <= length; p++) {
    through = Math.max(through, ranges[p] ?? -1);
    if (buckets[p]) for (const c of buckets[p]!) {
      if (!c.viable || !(c.left || leftEdges[p] || (through >= p && c.start === p))) continue;
      const end = c.right ? c.max : previous[c.max]!;
      ends[c.start] = Math.max(ends[c.start] ?? 0, end);
      leftEdges[end] = 1;
      if (c.min < c.max) ranges[c.min] = Math.max(ranges[c.min] ?? -1, end);
      fired.add(c.name);
    }
  }
}

// Keep an opaque position for each hidden run. URL fields can contain one,
// but none of the delimiters in the hidden source can delimit a visible URL.
function visibleUnits(text: string, ends: number[]) {
  const chars: (string | null)[] = [];
  const offsets: number[] = [];
  for (let p = 0; p < text.length;) {
    offsets.push(p);
    let end = ends[p];
    if (end === undefined) {
      const point = String.fromCodePoint(text.codePointAt(p)!);
      chars.push(point);
      p += point.length;
    } else {
      chars.push(null);
      for (++p; p <= end && p < text.length; p++) end = Math.max(end, ends[p] ?? 0);
      p = end;
    }
  }
  offsets.push(text.length);
  return { chars, offsets };
}

function closeUrls(text: string, ends: number[], hide: Span): void {
  const { chars, offsets } = visibleUnits(text, ends);
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== ":" || chars[i + 1] !== "/" || chars[i + 2] !== "/") continue;
    const start = i + 3;
    let p = start;
    do {
      const user = p;
      while (p < chars.length && chars[p] !== ":" && chars[p] !== "/" && chars[p] !== " ") p++;
      if (p === user || chars[p] !== ":") break;
      const password = ++p;
      while (p < chars.length && chars[p] !== "@" && chars[p] !== "/" && chars[p] !== " ") p++;
      if (p === password || chars[p] !== "@") break;
      hide(offsets[start]!, offsets[p]!);
      // The previous credential now occupies one username character. The @
      // remains visible and may itself start a longer username.
    } while (p < chars.length);
  }
}

/** Render the union of all spans, including spans touching at one boundary. */
function render(text: string, ends: number[], limit: number): string {
  const pieces: string[] = [];
  let cursor = 0;
  let hiddenEnd = -1;
  for (let start = 0; start < ends.length; start++) {
    const end = ends[start];
    if (end === undefined) continue;
    if (start > hiddenEnd) {
      pieces.push(text.slice(cursor, start), MASK);
    }
    hiddenEnd = Math.max(hiddenEnd, end);
    cursor = hiddenEnd;
  }
  pieces.push(text.slice(cursor));
  const result = pieces.join("");
  let offset = 0;
  for (let count = 0; count < limit && offset < result.length; count++) {
    offset += result.codePointAt(offset)! > 0xffff ? 2 : 1;
  }
  return result.slice(0, offset);
}

// Translate the display cut back to the original visible text. A cut inside
// a replacement cannot supply a word boundary to another original character.
function sourceCut(text: string, ends: number[], limit: number): number | undefined {
  let remaining = limit;
  let end = -1;
  for (let p = 0; p < text.length;) {
    if (ends[p] !== undefined) {
      end = ends[p]!;
      for (++p; p < text.length && p <= end; p++) end = Math.max(end, ends[p] ?? 0);
      p = end;
      remaining -= MASK.length;
    } else {
      if (remaining === 0) return p;
      p += text.codePointAt(p)! > 0xffff ? 2 : 1;
      remaining--;
    }
    if (remaining < 0) break;
  }
  return undefined;
}

export function mask(value: unknown, limit = DEFAULT_NAME_CHARACTERS,
                     rules: readonly Rule[] = MASK_RULES): Masked {
  if (typeof value !== "string" || !value || limit <= 0) return { text: "", rules: [] };
  const { joined, split, offsets, cut } = readings(value, limit + LOOKAHEAD);
  const ends: number[] = [];
  const fired = new Set<string>();
  let glued = false;
  const record: Span = (start, end) => {
    if (!glued && end < joined.length && /\w/.test(joined[end - 1]!) && /\w/.test(joined[end]!)) glued = true;
    ends[start] = Math.max(ends[start] ?? 0, end);
  };
  for (const rule of rules) {
    const hide: Span = (start, end) => {
      record(start, end);
      fired.add(rule.name);
    };
    collect(joined, rule, hide);
    if (split !== null) collect(split, rule, (start, end) => hide(offsets[start]!, offsets[end]!));
  }
  if (cut) {
    const start = joined.lastIndexOf(" ") + 1;
    if (start < joined.length) record(start, joined.length);
  }
  const buckets: Candidates = [];
  // Only three shapes ask for a trailing boundary. Every other shape
  // already matched unless a hidden edge can supply its leading assertion.
  if (glued || /org_|loc_|AKIA/i.test(joined)) {
    indexCandidates(joined, null, rules, buckets);
    if (split !== null) indexCandidates(split, offsets, rules, buckets);
  }
  closeBoundaries(joined.length, buckets, ends, fired);
  const urls = rules.find(rule => rule.kind === "url");
  const extendUrls = () => {
    if (urls && joined.includes("://")) closeUrls(joined, ends, (start, end) => {
      record(start, end);
      fired.add(urls.name);
    });
  };
  extendUrls();
  let display = joined;
  const edge = sourceCut(joined, ends, limit);
  if (edge !== undefined) {
    closeBoundaries(joined.length, buckets, ends, fired, edge);
    extendUrls();
    display = joined.slice(0, edge);
    ends.length = Math.min(ends.length, edge);
  }
  const names = new Set(MASK_RULES.map(rule => rule.name));
  const text = render(display, ends, limit);
  return { text, rules: [...names].filter(name => fired.has(name)) };
}

export function hides(value: unknown): boolean {
  return mask(value).rules.length > 0;
}
