// Copyright 2026 Ix Infrastructure Inc.

import { createHash } from "node:crypto";
import { compactOutput, hasFailure, looksLikeSearch } from "./compact.js";
import type { RuntimeConfig } from "./config.js";
import { dedupLines, lineKeys, NEVER } from "./dedup.js";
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
  return /(?:^|[\s;&|(/'"`$])(?:ix|main\.[cm]?js)['"]?\s+show\s+[0-9a-f]{12}\b/.test(command)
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

/**
 * Codex: how much of one tool output the model sees in full. Codex cuts the
 * middle of a long output (its model asks for about 4,000 tokens per call), so
 * above this only the head and the tail count as seen. Claude Code shows a
 * Read or a Bash output whole, or cuts it to a file the hook already skips.
 */
export const CODEX_VISIBLE_BYTES = 16_000;

/** What the model got of an output: the lines sent, and for each the original line it is (-1: Ix's own marker). */
interface Sent { lines: string[]; from: number[] }

function identity(lines: string[]): Sent {
  return { lines, from: lines.map((_, i) => i) };
}

/** How a request is named in later stubs: its command or file, on one short line. */
export function requestLabel(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const one = text.trim().replace(/\\\r?\n/g, " ").replace(/\r?\n/g, "; ").replace(/`/g, "'").replace(/\s+/g, " ");
  if (one === "") return undefined;
  // Keep both ends: a long path's file name and a command's last arguments say which it was.
  return one.length > 80 ? `${one.slice(0, 39)}…${one.slice(-40)}` : one;
}

/** The run number the next output of `label` gets: one past the newest run of it still remembered. */
function nextRun(state: RuntimeState, label: string | undefined): number | undefined {
  if (!label) return undefined;
  let max = 0;
  for (const e of state.emissions) if (e.label === label && (e.run ?? 0) > max) max = e.run!;
  return max + 1;
}

/**
 * Record what the model was sent of `lines`, numbered as in `lines` itself so
 * a later stub cites real line numbers; lines it was not sent get keys that
 * never match. With `visibleBytes`, a host that shows only the head and tail of
 * a long output (Codex) leaves the middle unseen: the cut is made on the text
 * as sent, Ix's markers included, and head and tail are separate emissions
 * since they were not contiguous for the model.
 */
function remember(state: RuntimeState, lines: string[], sent: Sent, visibleBytes?: number, label?: string): void {
  const all = lineKeys(lines);
  const step = state.n;
  const run = nextRun(state, label);
  const keysWhere = (seen: Set<number>) => all.map((k, i) => (seen.has(i) ? k : NEVER));
  const sentBytes = sent.lines.reduce((n, l) => n + byteLength(l) + 1, 0);
  if (visibleBytes === undefined || sentBytes <= visibleBytes) {
    const seen = new Set(sent.from.filter((i) => i >= 0));
    state.emissions.push({ step, label, run, keys: keysWhere(seen), start: 0, total: lines.length });
    return;
  }
  const part = visibleBytes / 2;
  const size = (k: number) => byteLength(sent.lines[k]) + 1;
  let head = 0, bytes = 0;
  while (head < sent.lines.length && bytes + size(head) <= part) bytes += size(head++);
  let tail = sent.lines.length; bytes = 0;
  while (tail > head && bytes + size(tail - 1) <= part) bytes += size(--tail);
  const headSeen = sent.from.slice(0, head).filter((i) => i >= 0);
  const tailSeen = sent.from.slice(tail).filter((i) => i >= 0);
  if (headSeen.length > 0) {
    const end = Math.max(...headSeen) + 1;
    state.emissions.push({ step, label, run, keys: keysWhere(new Set(headSeen)).slice(0, end), start: 0, total: lines.length });
  }
  if (tailSeen.length > 0) {
    const begin = Math.min(...tailSeen);
    state.emissions.push({ step, label, run, keys: keysWhere(new Set(tailSeen)).slice(begin), start: begin, total: lines.length });
  }
}

/** Record `text` as sent to the model, unchanged. */
export function rememberText(state: RuntimeState, text: string, visibleBytes?: number, label?: string): void {
  const { lines } = splitLines(text);
  remember(state, lines, identity(lines), visibleBytes, label);
}

/** What the runtime knows about the request that produced an output. */
export interface RequestInfo {
  /** How later stubs name this output (see `requestLabel`). */
  label?: string;
  /** The request was a search: the Grep tool, or rg / grep / ag / git grep. */
  search?: boolean;
}

/**
 * A search program at the start of a pipeline step, after any `NAME=value`
 * assignments. Each assignment is a name (no `=` in it), `=`, a value without
 * spaces, then spaces: every part has one way to match, so it cannot backtrack.
 */
const SEARCH_PROGRAM = /^(?:[A-Za-z_]\w*=\S*\s+)*(?:rg|grep|egrep|fgrep|ag|ack|git\s+(?:-C\s+\S+\s+)?grep)(?:\s|$)/;

/** `command` split at `&&`, `||`, `;` and newlines outside quotes: the steps a shell runs in turn. */
function shellSteps(command: string): string[] {
  const steps: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      cur += c;
      if (c === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i];
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (c === "\\" && i + 1 < command.length) { cur += c + command[++i]; continue; }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") { steps.push(cur); cur = ""; i++; continue; }
    if (c === ";" || c === "\n") { steps.push(cur); cur = ""; continue; }
    cur += c;
  }
  steps.push(cur);
  return steps.map((x) => x.trim()).filter((x) => x !== "");
}

/** Steps that print nothing worth compacting: they neither make nor change a search's answer. */
const QUIET_STEP = /^(?:cd|pushd|popd|true|:|set|export)(?:\s|$)|^(?:rg|grep|egrep|fgrep)\s+(?:-\w*q|--quiet)/;

/**
 * Whether a shell command is a search: every step that prints starts its
 * pipeline with rg, grep, ag, ack or git grep. One that does something else
 * (`grep -q … && go vet ./...`, `rg -l TODO || golangci-lint run`) mixes in
 * that program's output, diagnostics included, so it is not one; nor is a grep
 * that filters another program's output (`go build | grep error`).
 */
export function isSearchCommand(command: string): boolean {
  const steps = shellSteps(command).map((step) => step.replace(/^\(+/, "").trim());
  const printing = steps.filter((step) => !QUIET_STEP.test(step));
  return printing.length > 0 && printing.every((step) => SEARCH_PROGRAM.test(step.split(/(?<!\|)\|(?!\|)/)[0].trim()));
}

/**
 * Dedup and compact one block of tool output. Updates `state` (memo, stats)
 * as if the answer is sent; the caller sends it or, in the holdout arm, sends
 * the original and records only the statistics.
 */
export function transformText(
  text: string, state: RuntimeState, cfg: RuntimeConfig, store: Store, sig: string, holdout = false,
  visibleBytes?: number, info: RequestInfo = {},
): TextOutcome {
  const bytesIn = byteLength(text);
  const { lines, trailingNewline } = splitLines(text);
  const passThrough = (): TextOutcome => {
    remember(state, lines, identity(lines), visibleBytes, info.label);
    addStats(state, "pass", bytesIn, bytesIn);
    return { bytesIn, bytesOut: bytesIn };
  };
  if (lines.length === 0) return { bytesIn, bytesOut: bytesIn };
  if (bytesIn > MAX_TRANSFORM_BYTES) return passThrough();

  let current = lines;
  /** For each line of `current`, the line of `lines` it is (-1: a marker Ix wrote). */
  let from = lines.map((_, i) => i);
  const kinds: string[] = [];

  // Never dedup search results (which lines match is the answer) or output
  // that reports a failure (a repeated failure must read as a failure).
  if (cfg.dedup && state.emissions.length > 0 && !info.search && !looksLikeSearch(lines) && !hasFailure(lines)) {
    const probe = dedupLines(current, state.emissions, { minRunLines: cfg.minRunLines, outputId: POINTER });
    if (probe.collapsedLines > 0) {
      current = probe.lines;
      from = probe.from;
      kinds.push("dedup");
    }
  }

  let compactKind: string | undefined;
  if (cfg.compact) {
    const c = compactOutput(current, { minBytes: 2000, longBytes: cfg.longBytes, search: info.search });
    if (c) {
      const before = from;
      current = c.lines;
      from = c.from.map((k) => (k < 0 ? -1 : before[k]));
      compactKind = c.kind;
      kinds.push(c.kind);
    }
  }
  if (kinds.length === 0) return passThrough();

  // Every replacement must lead back to the original. When it cannot be
  // stored, nothing is replaced.
  const where = holdout ? "(holdout)" : store.save(text);
  if (where === undefined) return passThrough();
  current = current.map((l) => l.replace(POINTER, where));
  if (compactKind) {
    current = [...current, `[ix: ${compactKind} output compacted, ${bytesIn} -> ${byteLength(current.join("\n"))} bytes; full output: ${where}]`];
    from = [...from, -1];
  }

  const out = joinLines(current, trailingNewline);
  const bytesOut = byteLength(out);
  if (bytesOut >= bytesIn) return passThrough();
  const kind = kinds.join("+");
  if (holdout) {
    // Measured, not applied: the model gets the original.
    remember(state, lines, identity(lines), visibleBytes, info.label);
    addStats(state, `holdout:${kind}`, bytesIn, bytesOut);
    return { kind, bytesIn, bytesOut };
  }
  remember(state, lines, { lines: current, from }, visibleBytes, info.label);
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
  label?: string,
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
    const text = `[ix: unchanged since you last read it in this session (same file, same range, same content); full text: ${where}, or read it again]`;
    const bytesOut = byteLength(text);
    addStats(state, "reread", bytesIn, bytesOut);
    state.lastStub = { sig, n: state.n };
    return { text, kind: "reread", bytesIn, bytesOut };
  }
  state.reads[key] = { sha, n: state.n };
  const read = splitLines(content).lines;
  remember(state, read, identity(read), undefined, label);
  addStats(state, "pass", bytesIn, bytesIn);
  return { bytesIn, bytesOut: bytesIn };
}
