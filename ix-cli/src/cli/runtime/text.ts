// Copyright 2026 Ix Infrastructure Inc.

/**
 * Line primitives for the token runtime. Builtins only: this module is loaded
 * on every hooked tool call.
 *
 * The runtime recognises text the model has already seen however it was
 * fetched -- `cat`, `sed -n`, `nl -ba`, `rg -n`, `git show`, Read -- so it
 * compares lines with the decoration those tools add taken off.
 */

/** A line number prefix as `cat -n` / `nl -ba` (`   12\t`) or jread (`12: `) print it. */
const NUMBER_PREFIX = /^\s*\d+(?:\t|: |:\t)/;
/**
 * A `path:line:` / `path:line-` prefix as grep -n and rg -n print a match, or
 * `path-line-` as rg prints a context line. The second form needs a path that
 * looks like a file (a `/` or a `.`), so hyphenated prose is not mistaken for it.
 */
const PATH_LINE_PREFIX = /^(?:[^\s:]+:\d+[:-]|[^\s:]*[./][^\s:]*?-\d+-)/;

/** The line as source text: decoration stripped, trailing space dropped. */
export function normalizeLine(line: string): string {
  let s = line;
  if (PATH_LINE_PREFIX.test(s)) s = s.replace(PATH_LINE_PREFIX, "");
  else if (NUMBER_PREFIX.test(s)) s = s.replace(NUMBER_PREFIX, "");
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
