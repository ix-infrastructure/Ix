// Copyright 2026 Ix Infrastructure Inc.

import { hashKey, isSignificant, normalizeLine } from "./text.js";

/**
 * Content-addressed dedup: a run of lines the model was already shown in this
 * session is replaced with one stub line, whichever tool fetched it the first
 * time and whichever fetches it now.
 *
 * Lines are compared as source text (`normalizeLine`), three significant lines
 * at a time (a shingle). A shingle of three distinct, non-trivial lines that
 * was already sent is very unlikely to mean anything but the same code; a
 * single line (`return null;`) would. A run is collapsed only when it is long
 * enough that the stub is clearly cheaper than the text it stands for.
 */

export const SHINGLE = 3;

export interface DedupOptions {
  /** Shortest run, in lines, worth collapsing. */
  minRunLines: number;
  /** The id `ix show` prints the original under, for the stub. */
  outputId: string;
}

export interface DedupResult {
  lines: string[];
  /** Lines replaced by stubs. */
  collapsedLines: number;
  /** Shingle keys of the whole input, to add to the session's memo. */
  shingles: string[];
}

/** The shingle keys of `normalized`, and for each key the indices of the lines it covers. */
function shinglesOf(normalized: string[]): { key: string; covers: number[] }[] {
  const significant: number[] = [];
  for (let i = 0; i < normalized.length; i++) if (isSignificant(normalized[i])) significant.push(i);
  const out: { key: string; covers: number[] }[] = [];
  for (let p = 0; p + SHINGLE <= significant.length; p++) {
    const covers = significant.slice(p, p + SHINGLE);
    out.push({ key: hashKey(covers.map((i) => normalized[i]).join("\n")), covers });
  }
  return out;
}

/** The source line number a decorated line names (`  12\t…`, `12: …`, `path:12:…`), when it names one. */
export function sourceLineNumber(line: string): number | undefined {
  const m = /^[^\s:]+:(\d+)[:-]/.exec(line) ?? /^[^\s:]*[./][^\s:]*?-(\d+)-/.exec(line) ?? /^\s*(\d+)(?:\t|: |:\t)/.exec(line);
  return m ? Number(m[1]) : undefined;
}

export function stubLine(lines: string[], from: number, to: number, outputId: string): string {
  const count = to - from + 1;
  const a = sourceLineNumber(lines[from]);
  const b = sourceLineNumber(lines[to]);
  const where = a !== undefined && b !== undefined && b >= a ? ` (source lines ${a}-${b})` : "";
  return `[ix: ${count} unchanged lines${where} already shown earlier in this session; full output: ix show ${outputId}]`;
}

/**
 * Collapse the runs of `lines` the session memo already holds. Never compares
 * an output with itself: only shingles sent by earlier tool results count.
 */
export function dedupLines(lines: string[], memo: ReadonlySet<string>, opts: DedupOptions): DedupResult {
  const normalized = lines.map(normalizeLine);
  const shingles = shinglesOf(normalized);
  const covered = new Array<boolean>(lines.length).fill(false);
  for (const s of shingles) if (memo.has(s.key)) for (const i of s.covers) covered[i] = true;

  const out: string[] = [];
  let collapsed = 0;
  let i = 0;
  while (i < lines.length) {
    if (!covered[i]) { out.push(lines[i]); i++; continue; }
    // A run: covered significant lines and the trivial lines between them.
    let end = i;
    let j = i + 1;
    while (j < lines.length) {
      if (covered[j]) { end = j; j++; continue; }
      if (!isSignificant(normalized[j])) { j++; continue; }
      break;
    }
    const length = end - i + 1;
    if (length >= opts.minRunLines) {
      out.push(stubLine(lines, i, end, opts.outputId));
      collapsed += length;
    } else {
      for (let k = i; k <= end; k++) out.push(lines[k]);
    }
    i = end + 1;
  }
  return { lines: out, collapsedLines: collapsed, shingles: shingles.map((s) => s.key) };
}

/**
 * The shingle keys of text the model is about to receive, so that later
 * tool results can be matched against it. Ix's own marker lines are left
 * out: they are not source text.
 */
export function shingleKeys(lines: string[]): string[] {
  return shinglesOf(lines.filter((l) => !l.startsWith("[ix:") && !l.startsWith("  [ix:")).map(normalizeLine)).map((s) => s.key);
}
