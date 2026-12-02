// Copyright 2026 Ix Infrastructure Inc.

/**
 * Line primitives for the token runtime. Builtins only: this module is loaded
 * on every hooked tool call.
 *
 * The runtime recognises text the model has already seen however it was
 * fetched -- `cat`, `sed -n`, `nl -ba`, `rg -n`, `git show`, Read -- so it
 * compares lines with the decoration those tools add taken off.
 */

/**
 * Decoration tools add to a line, and only that:
 *
 *  - `cat -n` / `nl -ba`: the number right-aligned after spaces, then a tab
 *  - grep -n / rg -n: `path:12:` (a match) or `path-12-` (rg context), where the
 *    path looks like a file: a `/` or a `.` in it (before the number), no
 *    brackets, quotes or spaces
 *
 * A line alone cannot tell decoration from content: `2024-01-15.md`,
 * `user:1001:email` and `[10:00:03]` look like it. So decoration is decided
 * for a whole output (`undecorate`): it is stripped only when nearly every
 * line carries it and the numbers run the way a tool prints them -- up by one
 * for `cat -n`, upward within each file for grep and rg.
 */
interface Decoration { path: string; n: number; length: number; numbered: boolean }

const CAT_N = /^\s+(\d{1,9})\t/;
const FILE_LINE = /^(?=[^\s:]*[./])([^\s:[\](){}<>"']+):(\d{1,9})[:-]/;
const PATH_CHAR = /^[^\s:[\](){}<>"']+$/;

function decoration(line: string): Decoration | undefined {
  const n = CAT_N.exec(line);
  if (n) return { path: "", n: Number(n[1]), length: n[0].length, numbered: true };
  const f = FILE_LINE.exec(line);
  if (f) return { path: f[1], n: Number(f[2]), length: f[0].length, numbered: false };
  // rg context: `path-12-`. Scanned, not matched with one regex: a lazy path
  // pattern before `-N-` backtracks on long lines.
  const token = line.slice(0, Math.min(line.length, 4096));
  const re = /-(\d{1,9})-/g;
  for (let m = re.exec(token); m; m = re.exec(token)) {
    const path = token.slice(0, m.index);
    if (path === "" || !PATH_CHAR.test(path)) return undefined;
    if (/[./]/.test(path) && !path.endsWith("-")) return { path, n: Number(m[1]), length: m.index + m[0].length, numbered: false };
    re.lastIndex = m.index + 1;
  }
  return undefined;
}

export interface Undecorated {
  /** Each line as source text: decoration stripped when the output carries it, trailing space dropped. */
  text: string[];
  /** The source line number each line's decoration names, when it was stripped. */
  numbers: Array<number | undefined>;
}

/** Share of non-blank lines that must carry decoration for it to be the output's. */
const DECORATED_SHARE = 0.8;

/** `lines` as source text, with tool decoration taken off only where the whole output is decorated. */
export function undecorate(lines: readonly string[]): Undecorated {
  const plain = (): Undecorated => ({ text: lines.map((l) => l.trimEnd()), numbers: lines.map(() => undefined) });
  const decs = lines.map((l) => decoration(l));
  let content = 0, decorated = 0, pairs = 0, rising = 0;
  const last = new Map<string, Decoration>();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === "" || l === "--") continue;
    content++;
    const d = decs[i];
    if (!d) continue;
    decorated++;
    const prev = last.get(d.path);
    if (prev) {
      pairs++;
      if (d.numbered ? d.n === prev.n + 1 : d.n > prev.n) rising++;
    }
    last.set(d.path, d);
  }
  if (content === 0 || decorated < DECORATED_SHARE * content) return plain();
  // `cat -n` counts up by one, every line; grep and rg count up within a file.
  if (pairs > 0 && rising < pairs) return plain();
  return {
    text: lines.map((l, i) => (decs[i] ? l.slice(decs[i]!.length) : l).trimEnd()),
    numbers: decs.map((d) => d?.n),
  };
}

/** One line as source text, judged on its own (see `undecorate`). */
export function normalizeLine(line: string): string {
  return undecorate([line]).text[0];
}

/**
 * Whether a line carries enough text to identify where it came from. `}`,
 * blank lines and lone keywords repeat everywhere; they never start a match
 * on their own, but a run of known lines may include them.
 */
export function isSignificant(normalized: string): boolean {
  return normalized.trim().length >= 4;
}

/**
 * cyrb53: a fast 53-bit string hash. Collisions within one session's few
 * thousand shingles are negligible, and a collision costs one stub the
 * model can expand, never wrong text.
 */
export function hash53(str: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** `hash53` spelled compactly for JSON state. */
export function hashKey(str: string): string {
  return hash53(str).toString(36);
}

/** Split text into lines, keeping whether it ended with a newline. */
export function splitLines(text: string): { lines: string[]; trailingNewline: boolean } {
  const trailingNewline = text.endsWith("\n");
  const body = trailingNewline ? text.slice(0, -1) : text;
  return { lines: body === "" ? [] : body.split(/\r?\n/), trailingNewline };
}

export function joinLines(lines: string[], trailingNewline: boolean): string {
  return lines.join("\n") + (trailingNewline && lines.length > 0 ? "\n" : "");
}

/** UTF-8 size, the unit every runtime statistic is kept in. */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf-8");
}
