// Copyright 2026 Ix Infrastructure Inc.

import { byteLength, normalizeLine } from "./text.js";

/**
 * Output compaction: recognise what a tool printed and keep what the model
 * acts on. Every compactor keeps the lines a decision depends on -- each
 * match location, each failure with its assertion and stack -- and replaces
 * the rest with counts. The original is always one `ix show <id>` away, and
 * a compaction that does not save enough is not applied at all.
 */

export type CompactKind = "search" | "test" | "long";

export interface CompactResult {
  kind: CompactKind;
  lines: string[];
}

export interface CompactOptions {
  /** Below this many bytes an output is left alone. */
  minBytes: number;
  /**
   * Above this many bytes an output nothing recognises gets head + failures +
   * tail; undefined: never. Off by default: an output nothing recognises is
   * often a file the agent asked for in full (`cat`), and cutting its middle
   * costs a second read -- a whole turn -- to save bytes.
   */
  longBytes?: number;
}

export const DEFAULT_COMPACT_OPTIONS: CompactOptions = { minBytes: 2000 };

// --- search output --------------------------------------------------------

/** `path:12:text`, `path-12-text` (context), `path:text`. */
const SEARCH_LINE = /^([^\s:][^:]*?)(?::(\d+)([:-])|-(\d+)-|:)(.*)$/;
const PATHISH = /[/\\]|\.[A-Za-z0-9]{1,8}$/;
const GENERATED = /(^|[/\\])(node_modules|vendor|dist|build|target|\.git|__pycache__|\.next|coverage)[/\\]|(\.min\.(js|css)|\.lock|-lock\.json|\.pb\.go|_pb2\.py|\.map)$/;

interface SearchHit { path: string; line: string; text: string }

function parseSearchLine(line: string): SearchHit | undefined {
  const m = SEARCH_LINE.exec(line);
  if (!m) return undefined;
  const path = m[1];
  if (!PATHISH.test(path)) return undefined;
  return { path, line, text: m[5] ?? "" };
}

/**
 * Whether `lines` are search results. A search's answer is *which* lines
 * match, so it is never deduplicated against text shown before: the match set
 * itself would be lost. Compaction groups and caps it instead.
 */
export function looksLikeSearch(lines: string[]): boolean {
  const nonEmpty = lines.filter((l) => l.trim() !== "" && l !== "--");
  if (nonEmpty.length === 0) return false;
  let hits = 0;
  for (const l of nonEmpty) if (parseSearchLine(l)) hits++;
  return hits / nonEmpty.length >= 0.8;
}

const MAX_PER_FILE = 6;
const MAX_FILES = 30;

/**
 * grep / rg / Grep output: group by file, fold repeated lines, cap each file
 * with a count, and fold matches in generated or vendored files into one
 * line when there are real matches too.
 */
export function compactSearch(lines: string[]): CompactResult | undefined {
  const nonEmpty = lines.filter((l) => l.trim() !== "" && l !== "--");
  if (nonEmpty.length < 8) return undefined;
  const hits: SearchHit[] = [];
  for (const l of nonEmpty) {
    const h = parseSearchLine(l);
    if (h) hits.push(h);
  }
  if (hits.length / nonEmpty.length < 0.8) return undefined;

  const byFile = new Map<string, SearchHit[]>();
  for (const h of hits) {
    const list = byFile.get(h.path);
    if (list) list.push(h); else byFile.set(h.path, [h]);
  }
  const real = [...byFile.keys()].filter((p) => !GENERATED.test(p));
  const generated = [...byFile.keys()].filter((p) => GENERATED.test(p));
  const shownFiles = real.length > 0 ? real : generated;

  const out: string[] = [];
  let filesShown = 0;
  for (const path of shownFiles) {
    if (filesShown >= MAX_FILES) break;
    filesShown++;
    const fileHits = byFile.get(path)!;
    const seen = new Map<string, number>();
    const kept: string[] = [];
    let extra = 0;
    for (const h of fileHits) {
      const key = normalizeLine(h.text).trim();
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      if (n > 0) { extra++; continue; }
      if (kept.length < MAX_PER_FILE) kept.push(h.line); else extra++;
    }
    out.push(...kept);
    if (extra > 0) out.push(`  [ix: +${extra} more matching lines in ${path}]`);
  }
  const hiddenFiles = shownFiles.length - filesShown;
  if (hiddenFiles > 0) {
    const hiddenHits = shownFiles.slice(filesShown).reduce((n, p) => n + byFile.get(p)!.length, 0);
    out.push(`[ix: +${hiddenHits} matches in ${hiddenFiles} more files; narrow the search with a path]`);
  }
  if (real.length > 0 && generated.length > 0) {
    const n = generated.reduce((acc, p) => acc + byFile.get(p)!.length, 0);
    const roots = [...new Set(generated.map((p) => p.split(/[/\\]/)[0]))].slice(0, 5).join(", ");
    out.push(`[ix: ${n} matches in ${generated.length} generated or vendored files omitted (${roots})]`);
  }
  return { kind: "search", lines: out };
}

// --- test, build and log output -------------------------------------------

const RUNNER_SIGNS: RegExp[] = [
  /^\s*(PASS|FAIL)\s+\S/, /Test Files\s+\d+/, /^\s*Tests?:?\s+\d+ (passed|failed)/i, /^=+ .*\b(passed|failed|error)/,
  /^--- (FAIL|PASS):/, /^(ok|FAIL)\s+\S+\s+[\d.]+s/, /test result: (ok|FAILED)/, /^\s*[✓✔✗✘×]\s/,
  /error TS\d+:/, /npm ERR!/, /^\s*\d+ (passing|failing)/, /^\[(info|error|warn)\]/, /BUILD (SUCCESS|FAILURE|FAILED)/,
];
const FAILURE = /\b(FAIL(ED|URE)?|ERROR|Error|panic|Exception|Traceback|AssertionError|assert(ion)?|expected|✗|✘|×|not ok|failing)\b|error TS\d+|npm ERR!/;
const PASSING = /(?:^\s*(?:PASS\b|ok\s|✓|✔|---\s*PASS))|(?:\bpassed\b.*\(\d+ ?m?s\)\s*$)/;
const FRAME = /(?:^\s+at )|(?:File ".*", line \d+)|(?:\.(?:ts|tsx|js|mjs|py|go|rs|java|scala|kt|rb|php|cs|cpp|c|h):\d+)/;

const FAILURE_CONTEXT_BEFORE = 2;
const FAILURE_CONTEXT_AFTER = 8;
const MAX_FAILURE_LINES = 300;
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

/** Indices to keep: head, failures with their context and frames, tail. */
function keepFailuresAndEnds(lines: string[], head: number, tail: number): Set<number> {
  const keep = new Set<number>();
  for (let i = 0; i < Math.min(head, lines.length); i++) keep.add(i);
  for (let i = Math.max(0, lines.length - tail); i < lines.length; i++) keep.add(i);
  let failureLines = 0;
  for (let i = 0; i < lines.length && failureLines < MAX_FAILURE_LINES; i++) {
    if (!FAILURE.test(lines[i]) || PASSING.test(lines[i])) continue;
    const from = Math.max(0, i - FAILURE_CONTEXT_BEFORE);
    let to = Math.min(lines.length - 1, i + FAILURE_CONTEXT_AFTER);
    // A stack trace runs on past the fixed context: follow its frames.
    while (to + 1 < lines.length && FRAME.test(lines[to + 1]) && to - i < 60) to++;
    for (let k = from; k <= to; k++) { if (!keep.has(k)) failureLines++; keep.add(k); }
  }
  return keep;
}

function render(lines: string[], keep: Set<number>, what: string): string[] {
  const out: string[] = [];
  let skipped = 0;
  for (let i = 0; i < lines.length; i++) {
    if (keep.has(i)) {
      if (skipped > 0) { out.push(`[ix: ${skipped} ${what} lines omitted]`); skipped = 0; }
      out.push(lines[i]);
    } else {
      skipped++;
    }
  }
  if (skipped > 0) out.push(`[ix: ${skipped} ${what} lines omitted]`);
  return out;
}

/** Test runner, compiler and build output: every failure with its context and stack, the summary, nothing that passed. */
export function compactTestLog(lines: string[]): CompactResult | undefined {
  if (lines.length < 40 || !looksLikeRunner(lines)) return undefined;
  return { kind: "test", lines: render(lines, keepFailuresAndEnds(lines, HEAD, TAIL), "passing or progress") };
}

/** Anything else that is very long: its head, its errors, its tail. */
export function compactLong(lines: string[]): CompactResult | undefined {
  if (lines.length < 200) return undefined;
  return { kind: "long", lines: render(lines, keepFailuresAndEnds(lines, 80, 80), "more") };
}

/**
 * The first compactor that recognises `text` and saves enough, or undefined.
 * "Enough" is a quarter of the bytes: below that the marker and the risk of
 * a second look are not worth it.
 */
export function compactOutput(lines: string[], opts: CompactOptions = DEFAULT_COMPACT_OPTIONS): CompactResult | undefined {
  const bytes = byteLength(lines.join("\n"));
  if (bytes < opts.minBytes) return undefined;
  const candidates = [
    compactSearch(lines), compactTestLog(lines), opts.longBytes !== undefined && bytes >= opts.longBytes ? compactLong(lines) : undefined,
  ];
  for (const c of candidates) {
    if (c && byteLength(c.lines.join("\n")) <= bytes * 0.75) return c;
  }
  return undefined;
}
