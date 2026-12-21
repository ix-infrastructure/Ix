// Copyright 2026 Ix Infrastructure Inc.

import type { TestRunner } from "./detect.js";
import { frameAt, isWorkspaceFrame } from "./frames.js";
import { parseTestOutput, type Failure } from "./formats.js";

/**
 * A test run's output cut down to what an agent acts on: each failing test's
 * name, its assertion or error message, and the stack frames in the project's
 * own files; then the runner's summary lines; then where the full log is.
 * Passing tests, library and runtime frames, progress lines and build chatter
 * are dropped. A pure function: the caller saves the full log and decides
 * whether the result is short enough to be worth sending.
 */

export interface CompactOptions {
  /** The full log's path, named in the last line. */
  logPath: string;
  /** The project root: absolute frame paths outside it are not the project's. */
  root?: string;
}

/** At most this many failures are shown; the rest are counted. */
export const MAX_FAILURES = 10;
/** Message lines kept per failure (the assertion, its diff, the error). */
export const MAX_MESSAGE_LINES = 15;
/** Project frames kept per failure. */
export const MAX_FRAMES = 5;
/** Output no runner's reader recognises keeps at most this much. */
export const FALLBACK_CAP = 6000;
const MAX_LINE = 500;

/** The compacted text, always ending with the full-log pointer line. */
export function compactTestOutput(text: string, runner: TestRunner | undefined, opts: CompactOptions): string {
  const parsed = parseTestOutput(text, runner);
  const body = parsed ? structured(parsed.failures, parsed.summary, opts) : fallback(text);
  return withPointer(body, text.length, opts.logPath);
}

function structured(failures: Failure[], summary: string[], opts: CompactOptions): string {
  const parts: string[] = [];
  for (const failure of failures.slice(0, MAX_FAILURES)) {
    const lines = failure.style === "pytest" ? renderPytest(failure.lines, opts.root) : renderGeneric(failure.lines, opts.root);
    parts.push(lines.join("\n"));
  }
  if (failures.length > MAX_FAILURES) {
    parts.push(`… and ${failures.length - MAX_FAILURES} more failures (full log: ${opts.logPath})`);
  }
  const seen = new Set<string>();
  const kept = summary.map(clip).filter((l) => (seen.has(l) ? false : (seen.add(l), true)));
  if (kept.length > 0) parts.push(kept.join("\n"));
  return parts.join("\n\n");
}

function clip(line: string): string {
  const l = line.replace(/\s+$/, "");
  return l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l;
}

// node --test's YAML keys that say nothing about why a test failed.
const NOISE = /^\s*(duration_ms|type|failureType|code|operator):|^\s*(---|\.\.\.|stack: \|-)\s*$|^\s*\.\.\. \d+ more\s*$|^\s*stack backtrace:\s*$|^note: .*RUST_BACKTRACE/;
// A runner's excerpt of the source around a failure: vitest `  12|  x`, jest `  > 12 |  x`.
const EXCERPT = /^\s*>?\s*\d+\s*\|/;
const CARET = /^\s*\|\s*\^+\s*$/;

/**
 * A failure's name line, then its message lines (at most
 * {@link MAX_MESSAGE_LINES}) and project frames (at most {@link MAX_FRAMES})
 * in the order the runner printed them. Of a source excerpt only the line the
 * runner marked, and its caret, are kept.
 */
function renderGeneric(lines: string[], root?: string): string[] {
  const out = [clip(lines[0])];
  let messages = 0;
  let frames = 0;
  for (let i = 1; i < lines.length; i++) {
    const frame = frameAt(lines, i);
    if (frame) {
      if (frames < MAX_FRAMES && isWorkspaceFrame(frame, root)) {
        for (let k = 0; k < frame.lines; k++) out.push(clip(lines[i + k]));
        frames++;
      }
      i += frame.lines - 1;
      continue;
    }
    const line = lines[i];
    if (NOISE.test(line)) continue;
    if (EXCERPT.test(line)) {
      const marked = /^\s*>/.test(line) || (lines[i + 1] !== undefined && CARET.test(lines[i + 1]));
      if (!marked) continue;
    } else if (!CARET.test(line) && line.trim() !== "" && messages >= MAX_MESSAGE_LINES) {
      continue;
    }
    if (line.trim() === "") {
      if (out[out.length - 1].trim() !== "") out.push("");
      continue;
    }
    out.push(clip(line));
    if (!CARET.test(line) && !EXCERPT.test(line)) messages++;
  }
  while (out.length > 1 && out[out.length - 1] === "") out.pop();
  return out;
}

const PY_SEPARATOR = /^(_ )+_?\s*$/;
const PY_LOCATION = /^(\S.*?\.py):(\d+):(.*)$/;

/**
 * A pytest failure: its traceback is sections split by `_ _ _` lines, each
 * ending with the `path.py:12: ...` line it is about. A section in the
 * project keeps its `>` source line, `E` lines and location; a library's
 * keeps only its `E` lines, which is where the error is when it was raised
 * inside a library.
 */
function renderPytest(lines: string[], root?: string): string[] {
  const out = [clip(lines[0])];
  const sections: string[][] = [[]];
  for (const line of lines.slice(1)) {
    if (PY_SEPARATOR.test(line)) sections.push([]);
    else sections[sections.length - 1].push(line);
  }
  let kept = 0;
  for (const section of sections) {
    const locations = section.map((l) => PY_LOCATION.exec(l)).filter((m): m is RegExpExecArray => m !== null);
    const last = locations[locations.length - 1];
    const own = last ? isWorkspaceFrame({ lines: 1, where: last[1] }, root) : true;
    for (let i = 0; i < section.length && kept < MAX_MESSAGE_LINES + MAX_FRAMES; i++) {
      const line = section[i];
      const loc = PY_LOCATION.exec(line);
      const prev = i > 0 ? PY_LOCATION.exec(section[i - 1]) : null;
      const keep = /^E\s/.test(line)
        || (own && /^>/.test(line))
        || (loc !== null && isWorkspaceFrame({ lines: 1, where: loc[1] }, root))
        // `path.py:9: in fn` is followed by the line it ran.
        || (prev !== null && / in \S+$/.test(prev[3]) && /^\s+\S/.test(line) && isWorkspaceFrame({ lines: 1, where: prev[1] }, root));
      if (keep) { out.push(clip(line)); kept++; }
    }
  }
  return out;
}

const FAILURE_WORD = /fail|error|not ok|assert|✖|exception/i;

/**
 * Output no reader recognises: the lines around each line that reads like a
 * failure (two before, six after), up to half of {@link FALLBACK_CAP}, then
 * the log's tail up to the rest of it.
 */
function fallback(text: string): string {
  const lines = text.split(/\r?\n/);
  const picked = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (!FAILURE_WORD.test(lines[i])) continue;
    for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 6); j++) picked.add(j);
  }
  const windows = [...picked].sort((a, b) => a - b).map((i) => lines[i]).join("\n").slice(0, Math.floor(FALLBACK_CAP / 2));
  const room = FALLBACK_CAP - windows.length;
  const tailStart = Math.max(0, text.length - room);
  let tail = text.slice(tailStart);
  if (tailStart > 0) {
    const nl = tail.indexOf("\n");
    if (nl >= 0 && nl < tail.length - 1) tail = tail.slice(nl + 1);
  }
  tail = tail.replace(/\s+$/, "");
  return windows ? `${windows}\n[log tail]\n${tail}` : tail;
}

/** `body` and the pointer line, which counts its own length in R. */
function withPointer(body: string, total: number, logPath: string): string {
  const pointer = (r: number) => `[ix: compacted test output, ${r} of ${total} chars; full log: ${logPath}]`;
  const head = body ? `${body}\n\n` : "";
  let r = head.length + pointer(0).length;
  for (let k = 0; k < 3; k++) {
    const next = head.length + pointer(r).length;
    if (next === r) break;
    r = next;
  }
  return head + pointer(r);
}
