// Copyright 2026 Ix Infrastructure Inc.

import { hashKey, isSignificant, undecorate } from "./text.js";

/**
 * Positional dedup: a run of lines that is *one contiguous slice of one
 * earlier tool output* the model was sent is replaced with a stub that says
 * exactly which lines of which output it repeats:
 *
 *   [ix: 40 lines identical to lines 1-40 of the output at step 3; …]
 *
 * Lines are compared as source text (`undecorate`), so `cat -n`, `nl`,
 * `sed -n` and Read all match each other. A match is the longest slice of a
 * single earlier output that agrees line for line -- never pieces stitched
 * together from different places -- so text is only stubbed against text that
 * really was contiguous, and a deletion, an insertion or a truncation shows
 * as two stubs whose earlier line ranges do not meet, or a range that stops
 * short of where the earlier output went on.
 */

/** Lines Ix itself writes; never matched. */
export function isMarker(line: string): boolean {
  return /^\s*\[ix: /.test(line);
}

/**
 * What one earlier output contributes to the memo: the step it came at, a key
 * per line, and -- when only part of it counts as seen -- where that part
 * starts in the whole output and how long the whole output was.
 */
export interface Emission {
  step: number;
  /** What produced it, as the model would recognise it: the command, or the file read. */
  label?: string;
  /** Which run of `label` this was (1, 2, …), so a stub can say which one it means. */
  run?: number;
  keys: string[];
  /** 0-based line of the whole output where `keys` start (default 0). */
  start?: number;
  /** Lines in the whole output (default `keys.length`). */
  total?: number;
}

/** The key of a line that never matches: Ix's markers, and lines the model was not sent. */
export const NEVER = "~";

/** Each line's key: its normalized text; Ix's own markers get a key that never matches. */
export function lineKeys(lines: string[]): string[] {
  const { text } = undecorate(lines);
  return lines.map((l, i) => (isMarker(l) ? NEVER : hashKey(text[i])));
}

export interface DedupOptions {
  /** Shortest run, in lines, worth collapsing. */
  minRunLines: number;
  /** Where the original can be read, for the stub (`<file> (or: ix show <id>)`). */
  outputId: string;
  /** Candidate positions examined per line; bounds the work on repetitive text. */
  maxCandidates?: number;
}

export interface DedupResult {
  lines: string[];
  /** For each output line, the index of the input line it is, or -1 for a stub. */
  from: number[];
  /** Lines replaced by stubs. */
  collapsedLines: number;
}

/**
 * How a stub names an earlier output: its command or file, and when that ran
 * more than once, which run -- counted back from the latest, which is how the
 * model can find it in its own context.
 */
export function describeEmission(em: Emission, memo: readonly Emission[]): string {
  const total = em.total ?? em.keys.length;
  if (!em.label) return `an earlier ${total}-line output`;
  const runs = new Set(memo.filter((m) => m.label === em.label && m.run !== undefined).map((m) => m.run!));
  const later = [...runs].filter((r) => r > (em.run ?? 0)).length;
  const what = `the ${total}-line output of \`${em.label}\``;
  if (later === 0) return runs.size > 1 ? `${what} (its latest run)` : what;
  return `${what} from ${later === 1 ? "the run" : `${later} runs`} before its latest (not the latest)`;
}

export function stubLine(
  numbers: ReadonlyArray<number | undefined>, from: number, to: number, outputId: string,
  em: Emission, memo: readonly Emission[], earlierFrom: number, earlierTo: number,
): string {
  const count = to - from + 1;
  const a = numbers[from];
  const b = numbers[to];
  const where = a !== undefined && b !== undefined && b >= a ? ` (source lines ${a}-${b})` : "";
  return `[ix: ${count} lines${where} identical to lines ${earlierFrom + 1}-${earlierTo + 1} of ${describeEmission(em, memo)}; `
    + `full output: ${outputId}]`;
}

/**
 * Collapse the runs of `lines` that repeat, in order, a slice of one earlier
 * emission. Never compares an output with itself.
 */
export function dedupLines(lines: string[], memo: readonly Emission[], opts: DedupOptions): DedupResult {
  const keys = lineKeys(lines);
  const { text, numbers } = undecorate(lines);
  const significant = lines.map((l, i) => !isMarker(l) && isSignificant(text[i]));
  // Where each significant line of this output occurs in earlier emissions, newest first.
  const wanted = new Set(keys.filter((_, i) => significant[i]));
  const index = new Map<string, { e: number; j: number }[]>();
  for (let e = memo.length - 1; e >= 0; e--) {
    const em = memo[e].keys;
    for (let j = 0; j < em.length; j++) {
      const k = em[j];
      if (k === NEVER || !wanted.has(k)) continue;
      const list = index.get(k);
      if (list) list.push({ e, j }); else index.set(k, [{ e, j }]);
    }
  }
  const maxCandidates = opts.maxCandidates ?? 64;

  const out: string[] = [];
  const from: number[] = [];
  let collapsed = 0;
  /** Where the lines just printed as they were began: a match may reach back over them. */
  let rawFrom = 0;
  let i = 0;
  while (i < lines.length) {
    let best: { e: number; j: number; len: number } | undefined;
    if (significant[i]) {
      for (const c of (index.get(keys[i]) ?? []).slice(0, maxCandidates)) {
        const em = memo[c.e].keys;
        let len = 0;
        while (i + len < lines.length && c.j + len < em.length && keys[i + len] !== NEVER && keys[i + len] === em[c.j + len]) len++;
        if (!best || len > best.len) best = { ...c, len };
      }
    }
    // A run must be long, and hold enough distinct text to say where it came from.
    if (best && best.len >= opts.minRunLines && significant.slice(i, i + best.len).filter(Boolean).length >= 3) {
      const em = memo[best.e];
      // A match starts on a significant line; the blank or brace lines just
      // before it belong to it too when they came right before it earlier.
      let back = 0;
      while (i - back - 1 >= rawFrom && best.j - back - 1 >= 0 && keys[i - back - 1] !== NEVER
        && keys[i - back - 1] === em.keys[best.j - back - 1]) back++;
      out.splice(out.length - back, back);
      from.splice(from.length - back, back);
      const first = i - back;
      const to = i + best.len - 1;
      const offset = em.start ?? 0;
      out.push(stubLine(numbers, first, to, opts.outputId, em, memo, offset + best.j - back, offset + best.j + best.len - 1));
      from.push(-1);
      collapsed += to - first + 1;
      i = to + 1;
      rawFrom = i;
    } else {
      out.push(lines[i]);
      from.push(i);
      i++;
    }
  }
  return { lines: out, from, collapsedLines: collapsed };
}
