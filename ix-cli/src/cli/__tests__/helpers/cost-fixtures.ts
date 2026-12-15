// Copyright 2026 Ix Infrastructure Inc.

/**
 * Synthetic Claude Code and Codex transcripts for the `ix cost` tests. Every
 * line is made up here: no real transcript, path or session ever goes into the
 * repository.
 */

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** `2026-11-20T10:00:00.000Z` plus `seconds`. */
export function at(seconds: number): string {
  return new Date(Date.parse("2026-11-20T10:00:00.000Z") + seconds * 1000).toISOString();
}

/** Midnight after the last fixture time, so `--days` windows are predictable. */
export const NOW = Date.parse("2026-11-21T00:00:00.000Z");

export interface Usage {
  input?: number;
  read?: number;
  /** Written with no `cache_creation` split: counts as the 5-minute cache. */
  write?: number;
  w5?: number;
  w1?: number;
  out?: number;
  speed?: string;
  iterations?: unknown[];
}

function usage(u: Usage): Record<string, unknown> {
  const split = u.w5 !== undefined || u.w1 !== undefined;
  return {
    input_tokens: u.input ?? 0,
    cache_read_input_tokens: u.read ?? 0,
    cache_creation_input_tokens: split ? (u.w5 ?? 0) + (u.w1 ?? 0) : (u.write ?? 0),
    ...(split ? { cache_creation: { ephemeral_5m_input_tokens: u.w5 ?? 0, ephemeral_1h_input_tokens: u.w1 ?? 0 } } : {}),
    output_tokens: u.out ?? 0,
    ...(u.speed ? { speed: u.speed } : {}),
    ...(u.iterations ? { iterations: u.iterations } : {}),
  };
}

export interface AssistantLine extends Usage {
  id: string;
  t: number;
  model?: string;
  content?: unknown[];
  effort?: string;
  entrypoint?: string;
  version?: string;
  sidechain?: boolean;
  /** The line's `apiBlockIndex`: which block of the message it carries. */
  block?: number;
}

export function assistant(a: AssistantLine): string {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: a.sidechain ?? false,
    type: "assistant",
    entrypoint: a.entrypoint ?? "cli",
    version: a.version ?? "2.1.300",
    ...(a.effort ? { effort: a.effort } : {}),
    ...(a.block !== undefined ? { apiBlockIndex: a.block } : {}),
    message: { id: a.id, model: a.model ?? "claude-opus-5-5", role: "assistant", content: a.content ?? [], usage: usage(a) },
    timestamp: at(a.t),
  });
}

export function user(content: unknown, t: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ parentUuid: null, isSidechain: false, type: "user", message: { role: "user", content }, timestamp: at(t), ...extra });
}

export function toolResult(toolUseId: string, text: string): Record<string, unknown> {
  return { type: "tool_result", tool_use_id: toolUseId, content: [{ type: "text", text }] };
}

export function toolUse(id: string, name: string, input: unknown): Record<string, unknown> {
  return { type: "tool_use", id, name, input };
}

export function text(t: string): Record<string, unknown> {
  return { type: "text", text: t };
}

export function compactBoundary(t: number): string {
  return JSON.stringify({ type: "system", subtype: "compact_boundary", isSidechain: false, content: "Conversation compacted", timestamp: at(t) });
}

export interface Scratch {
  readonly root: string;
  /** Write `lines` to `rel` under the root (JSONL), with mtime `mtime` (ms). */
  write(rel: string, lines: readonly string[], mtime?: number): string;
  cleanup(): void;
}

export function scratch(prefix = "ix-cost-"): Scratch {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return {
    root,
    write(rel, lines, mtime = NOW - 60_000) {
      const path = join(root, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${lines.join("\n")}\n`);
      utimesSync(path, mtime / 1000, mtime / 1000);
      return path;
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// ── Codex ────────────────────────────────────────────────────────────────────

export function codexMeta(id: string, cwd: string, t = 0): string {
  return JSON.stringify({ timestamp: at(t), type: "session_meta", payload: { id, session_id: id, cwd, source: "cli", originator: "codex-tui" } });
}

export function codexTurn(model: string, t = 0): string {
  return JSON.stringify({ timestamp: at(t), type: "turn_context", payload: { model, effort: "high" } });
}

interface CodexUsage {
  input: number;
  cached: number;
  output: number;
  reasoning?: number;
}

function codexUsage(u: CodexUsage): Record<string, number> {
  return {
    input_tokens: u.input,
    cached_input_tokens: u.cached,
    output_tokens: u.output,
    reasoning_output_tokens: u.reasoning ?? 0,
    total_tokens: u.input + u.output,
  };
}

/** A `token_count` event; `total` is the running total Codex sends with it. */
export function codexTokenCount(last: CodexUsage, total: CodexUsage, t: number): string {
  return JSON.stringify({
    timestamp: at(t),
    type: "event_msg",
    payload: { type: "token_count", info: { last_token_usage: codexUsage(last), total_token_usage: codexUsage(total), model_context_window: 200_000 } },
  });
}

export function codexRecord(responseId: string, u: CodexUsage, t: number): string {
  return JSON.stringify({ timestamp: at(t), type: "token_usage_record", payload: { response_id: responseId, usage: codexUsage(u) } });
}

export function codexCall(callId: string, name: string, input: string, t: number, custom = true): string {
  return JSON.stringify({
    timestamp: at(t),
    type: "response_item",
    payload: custom ? { type: "custom_tool_call", call_id: callId, name, input } : { type: "function_call", call_id: callId, name, arguments: input },
  });
}

export function codexOutput(callId: string, output: string, t: number, custom = true): string {
  return JSON.stringify({
    timestamp: at(t),
    type: "response_item",
    payload: { type: custom ? "custom_tool_call_output" : "function_call_output", call_id: callId, output },
  });
}
