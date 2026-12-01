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

export interface Store { save(text: string): string }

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
  if (lines.length === 0) return { bytesIn, bytesOut: bytesIn };

  let current = lines;
  const kinds: string[] = [];
  let id: string | undefined;
  const ensureId = () => (id ??= store.save(text));

  if (cfg.dedup && state.shingles.length > 0 && !looksLikeSearch(lines)) {
    const memo = new Set(state.shingles);
    // The id is only needed for a stub; dedup is cheap to try first without it.
    const probe = dedupLines(current, memo, { minRunLines: cfg.minRunLines, outputId: "000000000000" });
    if (probe.collapsedLines > 0) {
      const real = dedupLines(current, memo, { minRunLines: cfg.minRunLines, outputId: ensureId() });
      current = real.lines;
      kinds.push("dedup");
    }
  }

  if (cfg.compact) {
    const c = compactOutput(current, { minBytes: 2000, longBytes: cfg.longBytes });
    if (c) {
      current = [...c.lines, `[ix: ${c.kind} output compacted, ${bytesIn} -> ${byteLength(c.lines.join("\n"))} bytes; full output: ix show ${ensureId()}]`];
      kinds.push(c.kind);
    }
  }

  remember(state, holdout ? lines : current);
  if (kinds.length === 0) {
    addStats(state, "pass", bytesIn, bytesIn);
    return { bytesIn, bytesOut: bytesIn };
  }
  const out = joinLines(current, trailingNewline);
  const bytesOut = byteLength(out);
  if (bytesOut >= bytesIn) {
    addStats(state, "pass", bytesIn, bytesIn);
    return { bytesIn, bytesOut: bytesIn };
  }
  const kind = kinds.join("+");
  if (holdout) {
    // Measured, not applied: the model gets the original.
    addStats(state, `holdout:${kind}`, bytesIn, bytesOut);
    return { kind, bytesIn, bytesOut };
  }
  addStats(state, kind, bytesIn, bytesOut);
  if (kinds.includes("dedup")) state.lastStub = { sig, n: state.n };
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
  state.reads[key] = { sha, n: state.n };
  if (cfg.rereads && prior && prior.sha === sha && bytesIn > 400) {
    if (holdout) {
      addStats(state, "holdout:reread", bytesIn, 160);
      return { kind: "reread", bytesIn, bytesOut: 160 };
    }
    const id = store.save(content);
    const text = `[ix: unchanged since you read it at step ${prior.n} of this session (same file, same range, same content); full text: ix show ${id}, or read it again]`;
    const bytesOut = byteLength(text);
    addStats(state, "reread", bytesIn, bytesOut);
    state.lastStub = { sig, n: state.n };
    return { text, kind: "reread", bytesIn, bytesOut };
  }
  remember(state, splitLines(content).lines);
  addStats(state, "pass", bytesIn, bytesIn);
  return { bytesIn, bytesOut: bytesIn };
}
