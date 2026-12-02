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
 * Decoration tools add to a line, and only that. A timestamp (`[10:00:03]`),
 * a `user:1001:` record or a TSV id column is the line's own text: two lines
 * that differ there are different lines.
 *
 *  - `cat -n` / `nl -ba`: the number right-aligned after spaces, then a tab
 *  - jread: `12: `
 *  - grep -n / rg -n: `path:12:` (a match) or `path-12-` (rg context), where the
 *    path looks like a file -- a `/` or a `.` in it, no brackets or spaces
 *
 * Each has exactly one capture group: the line number.
 */
export const NUMBERED = /^(?:\s+(\d+)\t|(\d+): )/;
export const FILE_LINE = /^(?=[^\s:]*[./])[^\s:[\](){}<>"']+:(\d+)[:-]/;
export const FILE_CONTEXT_LINE = /^(?=[^\s:]*[./])[^\s:[\](){}<>"']*?[^\s:[\](){}<>"'-]-(\d+)-/;

/** The line number a decoration names, if the line has one. */
export function decorationNumber(line: string): number | undefined {
  const m = FILE_LINE.exec(line) ?? FILE_CONTEXT_LINE.exec(line) ?? NUMBERED.exec(line);
  if (!m) return undefined;
  const n = m[1] ?? m[2];
  return n === undefined ? undefined : Number(n);
}

/** The line as source text: tool decoration stripped, trailing space dropped. */
export function normalizeLine(line: string): string {
  let s = line;
  const m = FILE_LINE.exec(s) ?? FILE_CONTEXT_LINE.exec(s) ?? NUMBERED.exec(s);
  if (m) s = s.slice(m[0].length);
  return s.trimEnd();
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
