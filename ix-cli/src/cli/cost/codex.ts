// Copyright 2026 Ix Infrastructure Inc.

import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { classifyCodexCall, type ToolKind } from "./classify.js";
import { emptyKindTotals, type KindTotals } from "./claude.js";
import { num, obj, readLines, type Json } from "./json.js";
import type { CodexPrices } from "./price.js";

/**
 * Codex transcripts, read for `ix cost`.
 *
 * `<codex home>/sessions/YYYY/MM/DD/rollout-*.jsonl`, one `{timestamp, type,
 * payload}` object per line. A model request's usage is recorded as a
 * `token_usage_record` (with the response id) and, in the same file, as an
 * `event_msg` of type `token_count` carrying `info.last_token_usage`; older
 * files have only the events. A file's records are used when it has any --
 * they also cover the requests that compact the conversation, which the
 * events leave out -- and its events otherwise, skipping an event that
 * repeats the previous one's running total (Codex re-sends it when only the
 * rate limits changed).
 *
 * In Codex's usage, `input_tokens` includes `cached_input_tokens` and
 * `output_tokens` includes `reasoning_output_tokens`.
 *
 * A forked or resumed rollout can copy the history it continues, so nothing
 * is counted twice across files: a record by its response id, an event by its
 * numbers (`eventKey`), a message, tool call or tool output by its item id.
 */

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(homedir(), ".codex");
}

export interface CodexFile {
  readonly path: string;
  readonly mtimeMs: number;
}

/** Every rollout under `sessionsDir` written at or after `sinceMs`, oldest first. */
export function findCodexRollouts(sessionsDir: string, sinceMs: number): CodexFile[] {
  const out: CodexFile[] = [];
  const walk = (dir: string, depth: number): void => {
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      const path = join(dir, e.name);
      if (e.isDirectory() && depth < 4) walk(path, depth + 1);
      else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) {
        try {
          const st = statSync(path);
          if (st.mtimeMs >= sinceMs) out.push({ path, mtimeMs: st.mtimeMs });
        } catch {
          // gone since the listing
        }
      }
    }
  };
  walk(sessionsDir, 0);
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
}

export interface CodexRequest {
  readonly t: number;
  readonly model: string;
  /** Uncached input. */
  readonly input: number;
  readonly cached: number;
  /** Output, reasoning included. */
  readonly output: number;
  readonly reasoning: number;
  readonly counted: boolean;
}

export interface CodexSession {
  /** The session id: rollouts that continue one session share it, and count as one session. */
  readonly id: string;
  readonly requests: CodexRequest[];
}

export interface CodexScan {
  readonly sessions: CodexSession[];
  readonly toolOutput: Record<ToolKind, KindTotals>;
  /** Characters of edit-kind tool call input (patches, file writes) inside the window. */
  editChars: number;
  /** Rollouts reported (those matching the filter). */
  files: number;
}

export interface CodexFilter {
  readonly sinceMs: number;
  /** Only sessions whose working directory contains this, ignoring case. */
  readonly project?: string;
  /** Only sessions whose id starts with this. */
  readonly session?: string;
}

function textChars(v: unknown): number {
  if (typeof v === "string") return v.length;
  if (!Array.isArray(v)) return 0;
  let n = 0;
  for (const item of v) {
    const text = obj(item)?.text;
    if (typeof text === "string") n += text.length;
  }
  return n;
}

function usageOf(usage: Json, t: number, model: string, counted: boolean): CodexRequest {
  const input = num(usage.input_tokens);
  const cached = Math.min(num(usage.cached_input_tokens), input);
  return { t, model, input: input - cached, cached, output: num(usage.output_tokens), reasoning: num(usage.reasoning_output_tokens), counted };
}

/** What has been counted already, across every rollout read. */
interface Seen {
  /** `token_usage_record` response ids. */
  readonly responses: Set<string>;
  /** `token_count` events (see `eventKey`). */
  readonly events: Set<string>;
  /** Messages, tool calls and tool outputs, by type and id. */
  readonly items: Set<string>;
}

/**
 * A `token_count` event's identity across files. After the first request an
 * event carries the session's running total, which no other session shares,
 * so its numbers are key enough. The first event's running total is just its
 * own usage, which another session can match exactly (the same prompt, the
 * same short answer), so its time is part of its key.
 */
export function eventKey(info: Json, t: number): string {
  const last = JSON.stringify(info.last_token_usage ?? null);
  const total = JSON.stringify(info.total_token_usage ?? null);
  return total === last ? `${t}|${last}` : `${last}|${total}`;
}

/** A response item's identity: its id, or for a tool call or output without one, its call id. */
export function itemKey(p: Json): string | undefined {
  if (typeof p.id === "string") return `${String(p.type)}:${p.id}`;
  if (typeof p.call_id === "string") return `${String(p.type)}:call:${p.call_id}`;
  return undefined;
}

/** The session id in a rollout's name, `rollout-<time>-<uuid>.jsonl`. */
function idFromName(path: string): string {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(basename(path));
  return m ? m[1] : basename(path, ".jsonl");
}

/**
 * Read one rollout. A rollout outside the filter is still read, for what it
 * said first, so history a selected rollout copied from it is not counted
 * again; nothing in it is reported. Returns whether it was selected.
 */
async function parseRollout(path: string, filter: CodexFilter, scan: CodexScan, seen: Seen): Promise<boolean> {
  const records: CodexRequest[] = [];
  const events: CodexRequest[] = [];
  const kinds = new Map<string, ToolKind>();
  let id = idFromName(path);
  let model = "unknown";
  let lastTotal: string | undefined;
  let first = true;
  // Until a first line says otherwise: a filter on the project needs the session_meta's working directory.
  let selected = !filter.project && (!filter.session || id.startsWith(filter.session));

  for await (const line of readLines(path)) {
    let o: Json | undefined;
    try {
      o = obj(JSON.parse(line));
    } catch {
      continue;
    }
    if (!o) continue;
    const p = obj(o.payload);
    const t = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : Number.NaN;
    const inWindow = t >= filter.sinceMs;

    if (o.type === "session_meta" && p && first) {
      if (typeof p.id === "string") id = p.id;
      const cwd = typeof p.cwd === "string" ? p.cwd : "";
      selected = (!filter.project || cwd.toLowerCase().includes(filter.project.toLowerCase())) && (!filter.session || id.startsWith(filter.session));
    }
    first = false;
    if (!p) continue;

    if (o.type === "turn_context") {
      if (typeof p.model === "string") model = p.model;
    } else if (o.type === "token_usage_record") {
      const usage = obj(p.usage);
      if (!usage) continue;
      const rid = typeof p.response_id === "string" ? p.response_id : "";
      const fresh = !rid || !seen.responses.has(rid);
      if (rid) seen.responses.add(rid);
      records.push(usageOf(usage, t, model, fresh && inWindow));
    } else if (o.type === "event_msg" && p.type === "token_count") {
      const info = obj(p.info);
      const usage = obj(info?.last_token_usage);
      if (!info || !usage) continue;
      const total = JSON.stringify(info.total_token_usage ?? null);
      if (total !== "null" && total === lastTotal) continue;
      lastTotal = total;
      const key = eventKey(info, t);
      const fresh = !seen.events.has(key);
      seen.events.add(key);
      events.push(usageOf(usage, t, model, fresh && inWindow));
    } else if (o.type === "response_item") {
      const key = itemKey(p);
      const fresh = key === undefined || !seen.items.has(key);
      if (key !== undefined) seen.items.add(key);
      const counted = selected && fresh && inWindow;
      if (p.type === "function_call" || p.type === "custom_tool_call") {
        const name = typeof p.name === "string" ? p.name : "";
        const raw = p.type === "function_call" ? p.arguments : p.input;
        const payload = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
        const kind = classifyCodexCall(name, payload);
        // A copied call still names the kind of its output, copied or not.
        if (typeof p.call_id === "string") kinds.set(p.call_id, kind);
        if (kind === "edit" && counted) scan.editChars += payload.length;
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        const kind = (typeof p.call_id === "string" && kinds.get(p.call_id)) || "other";
        if (counted) {
          scan.toolOutput[kind].calls += 1;
          scan.toolOutput[kind].chars += textChars(p.output);
        }
      }
    }
  }

  const requests = records.length > 0 ? records : events;
  if (selected && requests.length > 0) scan.sessions.push({ id, requests });
  return selected;
}

/** Read `files` in order, every one of them (see `parseRollout`), and report those matching `filter`. */
export async function scanCodex(files: readonly CodexFile[], filter: CodexFilter): Promise<CodexScan> {
  const scan: CodexScan = { sessions: [], toolOutput: emptyKindTotals(), editChars: 0, files: 0 };
  const seen: Seen = { responses: new Set(), events: new Set(), items: new Set() };
  for (const f of files) {
    if (await parseRollout(f.path, filter, scan, seen)) scan.files += 1;
  }
  return scan;
}

export interface CodexModelTotals {
  readonly model: string;
  sessions: number;
  requests: number;
  readonly tokens: { input: number; cached: number; output: number; reasoning: number };
  /** In the unit of the prices used: relative by default. */
  readonly cost: { input: number; cached: number; output: number };
}

export interface CodexAnalysis {
  readonly totals: CodexModelTotals[];
  readonly cost: number;
  readonly prices: CodexPrices;
  readonly output: {
    readonly tokens: { thinking: number; edit: number; other: number };
    readonly cost: { thinking: number; edit: number; other: number };
  };
  readonly toolOutput: Record<ToolKind, KindTotals>;
}

export function analyzeCodex(scan: CodexScan, prices: CodexPrices): CodexAnalysis {
  const rows = new Map<string, CodexModelTotals & { ids: Set<string> }>();
  let output = 0;
  let reasoning = 0;
  for (const s of scan.sessions) {
    for (const r of s.requests) {
      if (!r.counted) continue;
      let row = rows.get(r.model);
      if (!row) {
        row = { model: r.model, sessions: 0, requests: 0, tokens: { input: 0, cached: 0, output: 0, reasoning: 0 }, cost: { input: 0, cached: 0, output: 0 }, ids: new Set() };
        rows.set(r.model, row);
      }
      row.ids.add(s.id);
      row.requests += 1;
      row.tokens.input += r.input;
      row.tokens.cached += r.cached;
      row.tokens.output += r.output;
      row.tokens.reasoning += r.reasoning;
      row.cost.input += (r.input * prices.input) / 1e6;
      row.cost.cached += (r.cached * prices.cached) / 1e6;
      row.cost.output += (r.output * prices.output) / 1e6;
      output += r.output;
      reasoning += Math.min(r.reasoning, r.output);
    }
  }
  const totals = [...rows.values()].map(({ ids, ...row }) => ({ ...row, sessions: ids.size }));
  const rowCost = (r: CodexModelTotals) => r.cost.input + r.cost.cached + r.cost.output;
  totals.sort((a, b) => rowCost(b) - rowCost(a));
  const edit = Math.min(scan.editChars / 4, output - reasoning);
  const tokens = { thinking: reasoning, edit, other: output - reasoning - edit };
  const per = prices.output / 1e6;
  return {
    totals,
    cost: totals.reduce((n, r) => n + rowCost(r), 0),
    prices,
    output: { tokens, cost: { thinking: tokens.thinking * per, edit: tokens.edit * per, other: tokens.other * per } },
    toolOutput: scan.toolOutput,
  };
}
