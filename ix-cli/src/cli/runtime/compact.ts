// Copyright 2026 Ix Infrastructure Inc.

import { byteLength } from "./text.js";

/**
 * Output compaction: recognise what a tool printed and keep what the model
 * acts on. Every compactor keeps the lines a decision depends on -- every
 * match location, every failure with its assertion and stack -- and replaces
 * only the rest with counts. The original is always one `ix show <id>` away,
 * and a compaction that does not save enough is not applied at all.
 */

export type CompactKind = "search" | "test" | "long";

export interface CompactResult {
  kind: CompactKind;
  lines: string[];
  /** For each output line, the index of the input line it is, or -1 for Ix's own marker lines. */
  from: number[];
}

export interface CompactOptions {
  /** Below this many bytes an output is left alone. */
  minBytes: number;
  /**
   * The request was a search (the Grep tool, or rg / grep / ag / git grep).
   * Only then is output compacted as search results: compiler and linter
   * output has the same `path:line:` shape and must never be read as matches.
   */
  search?: boolean;
  /**
   * Above this many bytes an output nothing recognises gets head + failures +
   * tail; undefined: never. Off by default: an output nothing recognises is
   * often a file the agent asked for in full (`cat`), and cutting its middle
   * costs a second read -- a whole turn -- to save bytes.
   */
  longBytes?: number;
}

export const DEFAULT_COMPACT_OPTIONS: CompactOptions = { minBytes: 2000 };

// --- failures ---------------------------------------------------------------

/** A line that reports a failure, an error or a crash, in any common runner's or language's words. */
export const FAILURE = new RegExp([
  String.raw`\b(?:FAIL(?:ED|URE|S)?|ERROR|[Ee]rror|\w+(?:Error|Exception)|panick?(?:ed)?|Traceback|assert(?:ion)?|AssertionError|expected|not ok|failing|fatal|FATAL|Segmentation fault|undefined reference)\b`,
  String.raw`[✗✘×]`,
  String.raw`error TS\d+`,
  String.raw`npm ERR!`,
].join("|"));
const PASSING = /(?:^\s*(?:PASS\b|ok\s|✓|✔|---\s*PASS))|(?:\bpassed\b.*\(\d+ ?m?s\)\s*$)|(?:\sPASSED(?:\s|$))/;
const FRAME = /(?:^\s+at )|(?:File ".*", line \d+)|(?:\.(?:ts|tsx|js|mjs|py|go|rs|java|scala|kt|rb|php|cs|cpp|c|h):\d+)|(?:^\s{2,}\S)/;

function isFailure(line: string): boolean {
  return FAILURE.test(line) && !PASSING.test(line);
}

/** Whether any line reports a failure, an error or a crash. */
export function hasFailure(lines: string[]): boolean {
  return lines.some(isFailure);
}

// --- search output --------------------------------------------------------

/** `path:12:text`, `path-12-text` (context), `path:text`. */
const SEARCH_LINE = /^([^\s:][^:]*?)(?::(\d+)([:-])|-(\d+)-|:)(.*)$/;
const PATHISH = /[/\\]|\.[A-Za-z0-9]{1,8}$/;
/** Compiler and linter diagnostics look like matches (`path:12:5: error …`) but are not. */
const DIAGNOSTIC = /^[^\s:]+:\d+(?::\d+)?:?\s*(?:(?:fatal )?(?:[Ee]rror|ERROR|[Ww]arning|WARNING|[Nn]ote|[Ii]nfo)\b|[A-Z]{1,6}\d{2,5}\b)/;
/** pytest node ids (`tests/x.py::test_a PASSED`) and MSBuild-style `path(12,5):` are not matches either. */
const NOT_SEARCH = /::|^[^\s:]+\(\d+,\d+\):/;
const GENERATED = /(^|[/\\])(node_modules|vendor|dist|build|target|\.git|__pycache__|\.next|coverage)[/\\]|(\.min\.(js|css)|\.lock|-lock\.json|\.pb\.go|_pb2\.py|\.map)$/;

interface SearchHit { path: string; lineNo?: number; line: string; text: string }

function parseSearchLine(line: string): SearchHit | undefined {
  if (DIAGNOSTIC.test(line) || NOT_SEARCH.test(line)) return undefined;
  const m = SEARCH_LINE.exec(line);
  if (!m) return undefined;
  const path = m[1];
  if (!PATHISH.test(path)) return undefined;
  const n = m[2] ?? m[4];
  return { path, lineNo: n === undefined ? undefined : Number(n), line, text: m[5] ?? "" };
}

/**
 * Whether `lines` are search results. A search's answer is *which* lines
 * match, so it is never deduplicated against text shown before: the match set
 * itself would be lost. Output with failures in it is not search output.
 */
export function looksLikeSearch(lines: string[]): boolean {
  const nonEmpty = lines.filter((l) => l.trim() !== "" && l !== "--");
  if (nonEmpty.length === 0) return false;
  let hits = 0;
  for (const l of nonEmpty) {
    if (isFailure(l) && !parseSearchLine(l)) return false;
    if (parseSearchLine(l)) hits++;
  }
  return hits / nonEmpty.length >= 0.8;
}

const MAX_PER_FILE = 6;
const MAX_FILES = 30;
const MAX_NUMBERS = 60;

function lineList(numbers: number[]): string {
  const shown = numbers.slice(0, MAX_NUMBERS).join(",");
  return numbers.length > MAX_NUMBERS ? `${shown},… (${numbers.length} in all)` : shown;
}

/**
 * grep / rg / Grep output: the first matches of each file in full, every
 * other match still by line number (`path: lines 4,15,26: text` for a line
 * repeated, `+N more at lines …` past the cap), matches in generated or
 * vendored files folded into a count with their file names when real
 * matches exist too, and the names of files past the cap. Lines that are not
 * matches stay where they were.
 */
export function compactSearch(lines: string[]): CompactResult | undefined {
  if (lines.filter((l) => l.trim() !== "").length < 8 || !looksLikeSearch(lines)) return undefined;
  // With context (-A/-B/-C) a match's neighbours belong to it; folding matches
  // would orphan them, and context lines are not matches. Left whole.
  if (lines.some((l) => { const m = SEARCH_LINE.exec(l); return m !== null && (m[3] === "-" || m[4] !== undefined); })) return undefined;
  const hits = new Map<number, SearchHit>();
  // A line that reports a failure is never folded into a count, whatever its shape.
  lines.forEach((l, i) => { const h = isFailure(l) ? undefined : parseSearchLine(l); if (h) hits.set(i, h); });

  const byFile = new Map<string, number[]>();
  for (const [i, h] of hits) {
    const list = byFile.get(h.path);
    if (list) list.push(i); else byFile.set(h.path, [i]);
  }
  const real = [...byFile.keys()].filter((p) => !GENERATED.test(p));
  const generated = new Set([...byFile.keys()].filter((p) => GENERATED.test(p)));
  const shownFiles = real.length > 0 ? real : [...generated];
  const shownSet = new Set(shownFiles.slice(0, MAX_FILES));

  // Per shown file: which hit lines print in full, and the summary after its last one.
  const keep = new Set<number>();
  const summaryAfter = new Map<number, string>();
  for (const path of shownSet) {
    const idx = byFile.get(path)!;
    const firstByText = new Map<string, number>();
    // Every match not printed is accounted for: by line number when the
    // output has them, by count when it does not (rg piped prints none).
    const repeats = new Map<number, { numbers: number[]; unnumbered: number }>();
    const extra: number[] = [];
    let extraUnnumbered = 0;
    let printed = 0;
    for (const i of idx) {
      const h = hits.get(i)!;
      const key = h.text.trim();
      const first = firstByText.get(key);
      if (first !== undefined) {
        const r = repeats.get(first) ?? { numbers: [], unnumbered: 0 };
        if (h.lineNo !== undefined) r.numbers.push(h.lineNo); else r.unnumbered++;
        repeats.set(first, r);
        continue;
      }
      firstByText.set(key, i);
      if (printed < MAX_PER_FILE) { keep.add(i); printed++; } else if (h.lineNo !== undefined) extra.push(h.lineNo); else extraUnnumbered++;
    }
    const notes: string[] = [];
    for (const [first, r] of repeats) {
      const text = hits.get(first)!.text.trim().slice(0, 120);
      if (r.numbers.length > 0) notes.push(`  [ix: the same line also at ${path} lines ${lineList(r.numbers)}: ${text}]`);
      if (r.unnumbered > 0) notes.push(`  [ix: the same line ${r.unnumbered} more time${r.unnumbered === 1 ? "" : "s"} in ${path}: ${text}]`);
    }
    if (extra.length > 0) notes.push(`  [ix: +${extra.length} more matches in ${path} at lines ${lineList(extra)}]`);
    if (extraUnnumbered > 0) notes.push(`  [ix: +${extraUnnumbered} more matches in ${path} (no line numbers in this output)]`);
    if (notes.length > 0) summaryAfter.set(idx[idx.length - 1], notes.join("\n"));
  }

  const out: string[] = [];
  const from: number[] = [];
  lines.forEach((l, i) => {
    const h = hits.get(i);
    if (!h) { out.push(l); from.push(i); return; }
    if (keep.has(i)) { out.push(l); from.push(i); }
    const note = summaryAfter.get(i);
    if (note) for (const n of note.split("\n")) { out.push(n); from.push(-1); }
  });
  const hidden = shownFiles.slice(MAX_FILES);
  if (hidden.length > 0) {
    const n = hidden.reduce((acc, p) => acc + byFile.get(p)!.length, 0);
    const names = hidden.slice(0, 50).map((p) => `${p} (${byFile.get(p)!.length})`).join(", ");
    out.push(`[ix: +${n} matches in ${hidden.length} more files: ${names}${hidden.length > 50 ? ", …" : ""}]`);
    from.push(-1);
  }
  if (real.length > 0 && generated.size > 0) {
    const n = [...generated].reduce((acc, p) => acc + byFile.get(p)!.length, 0);
    const names = [...generated].slice(0, 20).map((p) => `${p} (${byFile.get(p)!.length})`).join(", ");
    out.push(`[ix: ${n} matches in ${generated.size} generated or vendored files: ${names}${generated.size > 20 ? ", …" : ""}]`);
    from.push(-1);
  }
  return { kind: "search", lines: out, from };
}

// --- test, build and log output -------------------------------------------

const RUNNER_SIGNS: RegExp[] = [
  /^\s*(PASS|FAIL)\s+\S/, /Test Files\s+\d+/, /^\s*Tests?:?\s+\d+ (passed|failed)/i, /^=+ .*\b(passed|failed|error)/,
  /^--- (FAIL|PASS):/, /^(ok|FAIL)\s+\S+\s+[\d.]+s/, /test result: (ok|FAILED)/, /^\s*[✓✔✗✘×]\s/,
  /error TS\d+:/, /npm ERR!/, /^\s*\d+ (passing|failing)/, /^\[(info|error|warn)\]/, /BUILD (SUCCESS|FAILURE|FAILED)/,
  /::\S+ (PASSED|FAILED|ERROR)/, /^\d+ (passed|failed)/,
];

const FAILURE_CONTEXT_BEFORE = 2;
const FAILURE_CONTEXT_AFTER = 8;
/** Context lines kept around failures; the failure lines themselves are always kept. */
const MAX_CONTEXT_LINES = 400;
const HEAD = 3;
const TAIL = 25;

function looksLikeRunner(lines: string[]): boolean {
  let signs = 0;
  for (const l of lines) {
    if (RUNNER_SIGNS.some((r) => r.test(l))) signs++;
    if (signs >= 2) return true;
  }
  return false;
}

/** Indices to keep: head, every failure line, context and frames around them (within a budget), tail. */
function keepFailuresAndEnds(lines: string[], head: number, tail: number): Set<number> {
  const keep = new Set<number>();
  for (let i = 0; i < Math.min(head, lines.length); i++) keep.add(i);
  for (let i = Math.max(0, lines.length - tail); i < lines.length; i++) keep.add(i);
  // A stub Ix already wrote stands for many lines: it stays, so an omission
  // count only ever counts lines of the output itself.
  for (let i = 0; i < lines.length; i++) if (/^\s*\[ix: /.test(lines[i])) keep.add(i);
  let context = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!isFailure(lines[i])) continue;
    keep.add(i);
    if (context >= MAX_CONTEXT_LINES) continue;
    const from = Math.max(0, i - FAILURE_CONTEXT_BEFORE);
    let to = Math.min(lines.length - 1, i + FAILURE_CONTEXT_AFTER);
    // A stack trace runs on past the fixed context: follow its frames.
    while (to + 1 < lines.length && (FRAME.test(lines[to + 1]) || isFailure(lines[to + 1])) && to - i < 80) to++;
    for (let k = from; k <= to; k++) { if (!keep.has(k)) context++; keep.add(k); }
  }
  return keep;
}

function render(lines: string[], keep: Set<number>): { lines: string[]; from: number[] } {
  const out: string[] = [];
  const from: number[] = [];
  let skipped = 0;
  const marker = () => { out.push(`[ix: ${skipped} lines omitted]`); from.push(-1); skipped = 0; };
  for (let i = 0; i < lines.length; i++) {
    if (keep.has(i)) {
      if (skipped > 0) marker();
      out.push(lines[i]);
      from.push(i);
    } else {
      skipped++;
    }
  }
  if (skipped > 0) marker();
  return { lines: out, from };
}

/** Test runner, compiler and build output: every failure with its context and stack, the head, the summary; not what passed. */
export function compactTestLog(lines: string[]): CompactResult | undefined {
  if (lines.length < 40 || !looksLikeRunner(lines)) return undefined;
  return { kind: "test", ...render(lines, keepFailuresAndEnds(lines, HEAD, TAIL)) };
}

/** Anything else that is very long: its head, its errors, its tail. */
export function compactLong(lines: string[]): CompactResult | undefined {
  if (lines.length < 200) return undefined;
  return { kind: "long", ...render(lines, keepFailuresAndEnds(lines, 80, 80)) };
}

/**
 * The first compactor that recognises `text` and saves enough, or undefined.
 * Test and build output is tried first; search compaction only applies to a
 * search request (`opts.search`). "Enough" is a quarter of the bytes: below that the
 * marker and the risk of a second look are not worth it.
 */
export function compactOutput(lines: string[], opts: CompactOptions = DEFAULT_COMPACT_OPTIONS): CompactResult | undefined {
  const bytes = byteLength(lines.join("\n"));
  if (bytes < opts.minBytes) return undefined;
  // A search's answer is which lines match: only the search compactor, which
  // accounts for every match, may shorten it.
  const candidates = opts.search ? [() => compactSearch(lines)] : [
    () => compactTestLog(lines),
    () => (opts.longBytes !== undefined && bytes >= opts.longBytes ? compactLong(lines) : undefined),
  ];
  for (const make of candidates) {
    const c = make();
    if (c && byteLength(c.lines.join("\n")) <= bytes * 0.75) return c;
    if (c) return undefined; // recognised, but not worth compacting: leave it whole
  }
  return undefined;
}
