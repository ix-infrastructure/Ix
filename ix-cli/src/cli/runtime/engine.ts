// Copyright 2026 Ix Infrastructure Inc.

import { createHash } from "node:crypto";
import { compactOutput, looksLikeSearch } from "./compact.js";
import type { RuntimeConfig } from "./config.js";
import { dedupLines, shingleKeys } from "./dedup.js";
import type { RuntimeState } from "./state.js";
import { addStats } from "./state.js";
import { byteLength, joinLines, splitLines } from "./text.js";

/**
 * The runtime's decisions, free of any host's payload shapes: given text a
 * tool produced and what the session has already been sent, what should the
 * model get instead? Every answer is the original, or something shorter that
 * points back to it.
 *
 * Rules the functions here keep:
 *  - Replace, never add: an answer is never longer than the original.
 *  - What is recorded as sent is what was actually sent, so a line the model
 *    never saw (a passing test's line, compacted away) is never stubbed later.
 *  - Asking again right after a stub gets the full text (`lastStub`).
 */

export interface TextOutcome {
  /** The text for the model; undefined when the original goes through unchanged. */
  text?: string;
  /** What changed it: `dedup`, `search`, `test`, `long`, `reread`, or several joined with `+`. */
  kind?: string;
  bytesIn: number;
  bytesOut: number;
}

/**
 * Where originals go. `save` stores one and returns how a marker points to it
 * (a file path, `ix show <id>`), or undefined when it could not be stored:
 * then nothing is replaced.
 */
export interface Store { save(text: string): string | undefined }

const POINTER = "\u0000ix-pointer\u0000";

/**
 * Outputs larger than this pass through untouched: the hook's work is
 * synchronous, and a deadline cannot interrupt it.
 */
export const MAX_TRANSFORM_BYTES = 8 * 1024 * 1024;

/**
 * A request for a stored original -- `ix show <id>` however it is run, or a
 * read of the original's file. Its output is what the model asked for in
 * full, and is never shortened.
 */
export function isShowCommand(command: string): boolean {
  return /(?:^|[\s;&|(/'"])(?:ix|main\.[cm]?js)['"]?\s+show\s+[0-9a-f]{12}\b/.test(command)
    || /runtime[\\/]out[\\/][0-9a-f]{12}\.txt/.test(command);
}

/** A request's identity for the ask-again escape hatch. */
export function requestSignature(tool: string, input: unknown): string {
  return createHash("sha256").update(`${tool}\0${JSON.stringify(input ?? null)}`).digest("hex").slice(0, 16);
}

/** True when this request repeats the one answered with a stub just before: the model wants the full text. */
export function asksAgain(state: RuntimeState, sig: string): boolean {
  return state.lastStub !== undefined && state.lastStub.sig === sig && state.n - state.lastStub.n <= 1;
}

function remember(state: RuntimeState, lines: string[]): void {
  for (const k of shingleKeys(lines)) state.shingles.push(k);
}

/** Record `text` as sent to the model, unchanged. */
export function rememberText(state: RuntimeState, text: string): void {
  remember(state, splitLines(text).lines);
}

/**
 * Dedup and compact one block of tool output. Updates `state` (memo, stats)
 * as if the answer is sent; the caller sends it or, in the holdout arm, sends
 * the original and records only the statistics.
 */
export function transformText(
  text: string, state: RuntimeState, cfg: RuntimeConfig, store: Store, sig: string, holdout = false,
): TextOutcome {
  const bytesIn = byteLength(text);
  const { lines, trailingNewline } = splitLines(text);
  const passThrough = (): TextOutcome => {
    remember(state, lines);
    addStats(state, "pass", bytesIn, bytesIn);
    return { bytesIn, bytesOut: bytesIn };
  };
  if (lines.length === 0) return { bytesIn, bytesOut: bytesIn };
  if (bytesIn > MAX_TRANSFORM_BYTES) return passThrough();

  let current = lines;
  const kinds: string[] = [];

  if (cfg.dedup && state.shingles.length > 0 && !looksLikeSearch(lines)) {
    const memo = new Set(state.shingles);
    // The id is only needed for a stub; dedup is cheap to try first without it.
    const probe = dedupLines(current, memo, { minRunLines: cfg.minRunLines, outputId: POINTER });
    if (probe.collapsedLines > 0) {
      current = probe.lines;
      kinds.push("dedup");
    }
  }

  let compactKind: string | undefined;
  if (cfg.compact) {
    const c = compactOutput(current, { minBytes: 2000, longBytes: cfg.longBytes });
    if (c) { current = c.lines; compactKind = c.kind; kinds.push(c.kind); }
  }
  if (kinds.length === 0) return passThrough();

  // Every replacement must lead back to the original. When it cannot be
  // stored, nothing is replaced.
  const where = holdout ? "(holdout)" : store.save(text);
  if (where === undefined) return passThrough();
  current = current.map((l) => l.replace(POINTER, where));
  if (compactKind) {
    current = [...current, `[ix: ${compactKind} output compacted, ${bytesIn} -> ${byteLength(current.join("\n"))} bytes; full output: ${where}]`];
  }

  const out = joinLines(current, trailingNewline);
  const bytesOut = byteLength(out);
  if (bytesOut >= bytesIn) return passThrough();
  const kind = kinds.join("+");
  if (holdout) {
    // Measured, not applied: the model gets the original.
    remember(state, lines);
    addStats(state, `holdout:${kind}`, bytesIn, bytesOut);
    return { kind, bytesIn, bytesOut };
  }
  remember(state, current);
  addStats(state, kind, bytesIn, bytesOut);
  // Asking for the same thing again right after gets the full text.
  state.lastStub = { sig, n: state.n };
  return { text: out, kind, bytesIn, bytesOut };
}

/**
 * A file read: an exact repeat of a range already sent, with the file
 * unchanged, gets a one-line stub. Anything else goes through, and its lines
 * join the memo so a later `cat` of the same file is recognised.
 */
export function transformRead(
  key: string, content: string, state: RuntimeState, cfg: RuntimeConfig, store: Store, sig: string, holdout = false,
): TextOutcome {
  const bytesIn = byteLength(content);
  const sha = createHash("sha256").update(content).digest("hex").slice(0, 16);
  const prior = state.reads[key];
  if (cfg.rereads && prior && prior.sha === sha && bytesIn > 400) {
    if (holdout) {
      addStats(state, "holdout:reread", bytesIn, 160);
      return { kind: "reread", bytesIn, bytesOut: 160 };
    }
    const where = store.save(content);
    if (where === undefined) {
      addStats(state, "pass", bytesIn, bytesIn);
      return { bytesIn, bytesOut: bytesIn };
    }
    // The stub cites the read that sent the text; that read stays the reference.
    const text = `[ix: unchanged since you read it at step ${prior.n} of this session (same file, same range, same content); full text: ${where}, or read it again]`;
    const bytesOut = byteLength(text);
    addStats(state, "reread", bytesIn, bytesOut);
    state.lastStub = { sig, n: state.n };
    return { text, kind: "reread", bytesIn, bytesOut };
  }
  state.reads[key] = { sha, n: state.n };
  remember(state, splitLines(content).lines);
  addStats(state, "pass", bytesIn, bytesIn);
  return { bytesIn, bytesOut: bytesIn };
}
