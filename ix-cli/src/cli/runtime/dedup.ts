// Copyright 2026 Ix Infrastructure Inc.

import { hashKey, isSignificant, normalizeLine } from "./text.js";

/**
 * Content-addressed dedup: a run of lines the model was already sent in this
 * session, *in this order*, is replaced with one stub line, whichever tool
 * fetched it the first time and whichever fetches it now.
 *
 * Lines are compared as source text (`normalizeLine`) three consecutive lines
 * at a time (a window), trivial lines included, so a deleted `}` or a removed
 * file name breaks the match like any other change. A window counts only when
 * it holds at least two significant lines: three closing braces say nothing
 * about where they came from.
 *
 * A run is a chain of consecutive windows that were all sent before. Two
 * overlapping windows share two lines, so a chain can only be text that was
 * contiguous. Where the text changes -- lines deleted, inserted, reordered --
 * the chain breaks: what is new is printed, and a run that ends where the
 * text stops matching says so in its stub, so a deletion is never silent.
 */

export const WINDOW = 3;

/** Lines Ix itself writes; never part of a window. */
export function isMarker(line: string): boolean {
  return /^\s*\[ix: /.test(line);
}

export interface DedupOptions {
  /** Shortest run, in lines, worth collapsing. */
  minRunLines: number;
  /** Where the original can be read, for the stub (`<file> (ix show <id>)`). */
  outputId: string;
}

export interface DedupResult {
  lines: string[];
  /** Lines replaced by stubs. */
  collapsedLines: number;
}

/** The window key starting at line i, or undefined when the window does not count. */
function windowKey(normalized: string[], i: number): string | undefined {
  if (i + WINDOW > normalized.length) return undefined;
  let significant = 0;
  for (let k = i; k < i + WINDOW; k++) if (isSignificant(normalized[k])) significant++;
  if (significant < 2) return undefined;
  return hashKey(normalized.slice(i, i + WINDOW).join("\n"));
}

/**
 * Window keys of text the model is about to receive, so that later tool
 * results can be matched against it. Ix's marker lines split the text: no
 * window spans one, since the lines on either side were not adjacent.
 */
export function shingleKeys(lines: string[]): string[] {
  const keys: string[] = [];
  let segment: string[] = [];
  const flush = () => {
    for (let i = 0; i + WINDOW <= segment.length; i++) {
      const k = windowKey(segment, i);
      if (k) keys.push(k);
    }
    segment = [];
  };
  for (const l of lines) {
    if (isMarker(l)) flush(); else segment.push(normalizeLine(l));
  }
  flush();
  return keys;
}

/** The source line number a decorated line names (`  12\t…`, `12: …`, `path:12:…`), when it names one. */
export function sourceLineNumber(line: string): number | undefined {
  const m = /^[^\s:]+:(\d+)[:-]/.exec(line) ?? /^[^\s:]*[./][^\s:]*?-(\d+)-/.exec(line) ?? /^\s*(\d+)(?:\t|: |:\t)/.exec(line);
  return m ? Number(m[1]) : undefined;
}

/** What follows a collapsed run: the end of the output, new text, or more known text that did not follow it before (a deletion). */
export type After = "end" | "changed" | "gap";

export function stubLine(lines: string[], from: number, to: number, outputId: string, after: After): string {
  const count = to - from + 1;
  const a = sourceLineNumber(lines[from]);
  const b = sourceLineNumber(lines[to]);
  const where = a !== undefined && b !== undefined && b >= a ? ` (source lines ${a}-${b})` : "";
  const note = after === "gap"
    ? "; the next lines were not next to these before (lines may have been removed between them)"
    : after === "changed" ? "; the lines after them are new or changed" : "";
  const suffix = note;
  return `[ix: ${count} unchanged lines${where} already shown earlier in this session${suffix}; full output: ${outputId}]`;
}

/**
 * Collapse the runs of `lines` the session memo already holds. Never compares
 * an output with itself: only windows sent by earlier tool results count.
 */
export function dedupLines(lines: string[], memo: ReadonlySet<string>, opts: DedupOptions): DedupResult {
  const normalized = lines.map(normalizeLine);
  const known: boolean[] = [];
  for (let i = 0; i < lines.length; i++) {
    const k = windowKey(normalized, i);
    known.push(k !== undefined && memo.has(k) && !lines.slice(i, i + WINDOW).some(isMarker));
  }

  // Runs: maximal chains of consecutive known windows, as [firstLine, lastLine].
  const runs: [number, number][] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!known[i]) continue;
    let j = i;
    while (j + 1 < lines.length && known[j + 1]) j++;
    runs.push([i, j + WINDOW - 1]);
    i = j;
  }

  const out: string[] = [];
  let collapsed = 0;
  let next = 0;
  for (let r = 0; r < runs.length; r++) {
    const [start, to] = runs[r];
    // Runs that overlap (one's last window reaches into the next): the later
    // one starts where the earlier one ended.
    const from = Math.max(start, next);
    if (to < from) continue;
    while (next < from) out.push(lines[next++]);
    const length = to - from + 1;
    if (length >= opts.minRunLines) {
      // The chain broke right after `to` while more of the output follows: the
      // text there is not what came next before. When known text resumes at
      // once, what came between before is gone: a deletion.
      const after: After = to + 1 >= lines.length ? "end" : runs[r + 1] && runs[r + 1][0] <= to + 1 ? "gap" : "changed";
      out.push(stubLine(lines, from, to, opts.outputId, after));
      collapsed += length;
    } else {
      for (let k = from; k <= to; k++) out.push(lines[k]);
    }
    next = to + 1;
  }
  while (next < lines.length) out.push(lines[next++]);
  return { lines: out, collapsedLines: collapsed };
}
