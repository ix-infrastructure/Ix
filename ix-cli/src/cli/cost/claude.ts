// Copyright 2026 Ix Infrastructure Inc.

import { readdirSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { classifyClaudeTool, TOOL_KIND_ORDER, type ToolKind } from "./classify.js";
import { num, obj, readLines, type Json } from "./json.js";
import { addInto, claudeDollars, claudeRates, emptyClaudeTokens, normalizeModel, providerOf, type ClaudeTokens, type Provider, type Rates } from "./price.js";

/**
 * Claude Code transcripts, read for `ix cost`.
 *
 * `<config>/projects/<project>/<session>.jsonl` is a session's main
 * conversation and `<config>/projects/<project>/<session>/subagents/*.jsonl`
 * its subagents, one JSON object per line. Claude Code writes an assistant
 * message as one line per content block, each repeating the usage, so a
 * request is counted once per message id with the largest `output_tokens` any
 * of its lines carries. The same message id also turns up in more than one
 * file -- a resumed or forked session copies its history, a compaction agent
 * copies the conversation it summarizes -- and is counted in the first file
 * read (main conversations before subagents, oldest first). A copy still sits
 * in its own file's sequence, so the gaps and context sizes there stay right;
 * it just adds nothing to the totals.
 *
 * Only usage numbers and the sizes of what was said are kept, never the text.
 */

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

export type Scope = "main" | "subagent";

export interface TranscriptFile {
  readonly path: string;
  /** The project directory's name: the session's working directory with `/` turned into `-`. */
  readonly project: string;
  /** The main conversation's session id (a subagent's parent). */
  readonly sessionId: string;
  readonly scope: Scope;
  readonly mtimeMs: number;
  /**
   * Matches the project and session filter. A file that does not is still
   * read -- a selected session can be a resume or fork that copied it -- but
   * nothing in it is reported.
   */
  readonly selected: boolean;
}

export interface TranscriptFilter {
  /** Nothing before this time (ms since the epoch) is counted. */
  readonly sinceMs: number;
  /** Only projects whose directory name contains this (a path is fine), ignoring case. */
  readonly project?: string;
  /** Only sessions whose id starts with this. */
  readonly session?: string;
}

function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function transcript(path: string, project: string, sessionId: string, scope: Scope, sinceMs: number, selected: boolean): TranscriptFile | undefined {
  try {
    const st = statSync(path);
    // A file last written before the window holds nothing inside it.
    if (st.mtimeMs < sinceMs) return undefined;
    return { path, project, sessionId, scope, mtimeMs: st.mtimeMs, selected };
  } catch {
    return undefined;
  }
}

/**
 * Every transcript under `projectsDir` that can hold a request inside the
 * window, main conversations first, then subagents, each oldest first: the
 * order `scanClaude` gives a request shared by several files to the first.
 * Those outside the project and session filter come back unselected.
 */
export function findClaudeTranscripts(projectsDir: string, filter: TranscriptFilter): TranscriptFile[] {
  const main: TranscriptFile[] = [];
  const sub: TranscriptFile[] = [];
  // Claude Code names a project's directory after its path with every
  // character but a letter or digit turned into `-`; match the filter the same
  // way, so a path or `my_repo` finds it too.
  const project = filter.project?.replace(/[^A-Za-z0-9-]/g, "-").toLowerCase();
  for (const p of entries(projectsDir)) {
    if (!p.isDirectory()) continue;
    const inProject = !project || p.name.toLowerCase().includes(project);
    const dir = join(projectsDir, p.name);
    for (const e of entries(dir)) {
      if (e.isFile() && e.name.endsWith(".jsonl")) {
        const id = e.name.slice(0, -".jsonl".length);
        const selected = inProject && (!filter.session || id.startsWith(filter.session));
        const f = transcript(join(dir, e.name), p.name, id, "main", filter.sinceMs, selected);
        if (f) main.push(f);
      } else if (e.isDirectory()) {
        const selected = inProject && (!filter.session || e.name.startsWith(filter.session));
        const agents = join(dir, e.name, "subagents");
        for (const a of entries(agents)) {
          if (!a.isFile() || !a.name.endsWith(".jsonl")) continue;
          const f = transcript(join(agents, a.name), p.name, e.name, "subagent", filter.sinceMs, selected);
          if (f) sub.push(f);
        }
      }
    }
  }
  const byAge = (a: TranscriptFile, b: TranscriptFile) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path);
  return [...main.sort(byAge), ...sub.sort(byAge)];
}

/** What was added to a conversation between one request and the next, in characters. */
export interface Appended {
  /** Tool results, by the kind of call that produced them. */
  readonly tool: Partial<Record<ToolKind, number>>;
  /** Text the user typed (harness reminders and notifications excluded). */
  user: number;
}

/**
 * One iteration of a request, billed on its own model and priced on its own
 * prompt: a server-side fallback that moved a request to another model, or a
 * compaction step, adds one.
 */
export interface BilledPart {
  readonly model: string;
  readonly tokens: ClaudeTokens;
}

export interface ClaudeRequest {
  readonly id: string;
  readonly model: string;
  /** When the first line of the message was written, ms since the epoch (NaN if it carries no time). */
  readonly t: number;
  /** Everything the request was billed for, every iteration of it included. */
  readonly tokens: ClaudeTokens;
  /** The context the request ended with: its final iteration's input, cache reads and cache writes. */
  readonly ctx: number;
  /** Set only when the request ran more than one iteration, or one on a model other than `model`: each iteration's tokens. */
  parts?: BilledPart[];
  readonly speed?: string;
  readonly effort?: string;
  /** Characters of visible output: text blocks plus the JSON of tool_use inputs. */
  visibleChars: number;
  /** Characters of the JSON inputs of edit-kind tool calls (a subset of `visibleChars`). */
  editChars: number;
  /** What was appended to the conversation since the previous request. */
  readonly appended: Appended;
  /** The conversation was compacted since the previous request. */
  readonly afterCompaction: boolean;
  /** Seen in a file read earlier: history this file copied, not a request it made. */
  readonly copy: boolean;
  /** Counted here: not a copy, and inside the window. */
  readonly counted: boolean;
}

export interface ClaudeSession {
  readonly path: string;
  readonly project: string;
  readonly sessionId: string;
  readonly scope: Scope;
  entrypoint?: string;
  version?: string;
  /** The working directory it ran in, as the transcript records it. */
  cwd?: string;
  /** Where it ran, when its model or message ids say (see `providerOf`). */
  provider?: Provider;
  /** Every request in the file, in the order it was written, copies included. */
  readonly requests: ClaudeRequest[];
}

export interface KindTotals {
  calls: number;
  chars: number;
}

export function emptyKindTotals(): Record<ToolKind, KindTotals> {
  return Object.fromEntries(TOOL_KIND_ORDER.map((k) => [k, { calls: 0, chars: 0 }])) as Record<ToolKind, KindTotals>;
}

export interface ClaudeScan {
  readonly sessions: ClaudeSession[];
  /** Tool results inside the window, each tool call counted once. */
  readonly toolOutput: Record<ToolKind, KindTotals>;
  /** Transcripts reported (the selected ones read). */
  files: number;
}

interface Seen {
  readonly messages: Set<string>;
  readonly toolResults: Set<string>;
}

/** One conversation inside a file: the main thread, or the sidechain older Claude Code versions wrote beside it. */
interface Thread {
  readonly session: ClaudeSession;
  readonly byId: Map<string, { readonly req: ClaudeRequest; readonly blocks: Set<string>; lines: number }>;
  pending: Appended;
  compacted: boolean;
}

const INJECTED = /<(system-reminder|task-notification)>[\s\S]*?<\/\1>/g;

/**
 * Sees what the harness put into a conversation, for `ix cost audit`. Each
 * call carries how many requests the conversation had made before it, so the
 * audit knows which requests read it. The text stays in memory: nothing of it
 * is reported, only sizes and the paths it names.
 */
export interface InjectionObserver {
  /** An attachment line: CLAUDE.md files, the skill listing, MCP instructions, and the like. */
  attachment(session: ClaudeSession, attachment: Json, requestsBefore: number): void;
  /** The text of a `<system-reminder>` in a user message. */
  reminder(session: ClaudeSession, text: string, requestsBefore: number): void;
  /** A compaction: what the harness sends after it starts the conversation's context over. */
  compaction?(session: ClaudeSession): void;
}

const REMINDER = /<system-reminder>([\s\S]*?)<\/system-reminder>/g;

/** Characters the user typed in a text block: what is left once the harness's reminders are cut out. */
function typedChars(text: string): number {
  return text.replace(INJECTED, "").trim().length;
}

/** Characters of a tool result's content: a string, or a list of text blocks. */
function resultChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const b of content) {
    if (typeof b === "string") n += b.length;
    else {
      const text = obj(b)?.text;
      if (typeof text === "string") n += text.length;
    }
  }
  return n;
}

function emptyAppended(): Appended {
  return { tool: {}, user: 0 };
}

/** The lines worth parsing: messages and compaction markers. Everything else is skipped unparsed. */
function interesting(line: string): boolean {
  return line.includes('"type":"assistant"') || line.includes('"type":"user"') || line.includes('"compact_boundary"');
}

function cacheWrites(usage: Json): { write5m: number; write1h: number } {
  const total = num(usage.cache_creation_input_tokens);
  const split = obj(usage.cache_creation);
  if (split && (split.ephemeral_5m_input_tokens != null || split.ephemeral_1h_input_tokens != null)) {
    const write5m = num(split.ephemeral_5m_input_tokens);
    const write1h = num(split.ephemeral_1h_input_tokens);
    if (write5m + write1h > 0 || total === 0) return { write5m, write1h };
  }
  // No split recorded: the API's default lifetime, 5 minutes.
  return { write5m: total, write1h: 0 };
}

function tokensOf(usage: Json): ClaudeTokens {
  return {
    input: num(usage.input_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    ...cacheWrites(usage),
    output: num(usage.output_tokens),
  };
}

function contextOf(t: ClaudeTokens): number {
  return t.input + t.cacheRead + t.write5m + t.write1h;
}

/**
 * A message's usage. With `usage.iterations` (a server-side fallback, or
 * compaction) the top-level numbers describe only the last iteration and the
 * bill is the sum of all of them, each on its own model.
 */
function usageOf(usage: Json, model: string): { tokens: ClaudeTokens; ctx: number; parts?: BilledPart[] } {
  const iterations = Array.isArray(usage.iterations)
    ? usage.iterations.map(obj).filter((it): it is Json => it !== undefined)
    : [];
  if (iterations.length === 0) {
    const tokens = tokensOf(usage);
    return { tokens, ctx: contextOf(tokens) };
  }
  const tokens = emptyClaudeTokens();
  const each: BilledPart[] = iterations.map((it) => ({ model: typeof it.model === "string" ? it.model : model, tokens: tokensOf(it) }));
  for (const part of each) addInto(tokens, part.tokens);
  const ctx = contextOf(each[each.length - 1].tokens);
  const parts = each.length > 1 || each[0].model !== model ? each : undefined;
  return { tokens, ctx, parts };
}

async function parseTranscript(file: TranscriptFile, sinceMs: number, scan: ClaudeScan, seen: Seen, observer?: InjectionObserver): Promise<void> {
  const kinds = new Map<string, ToolKind>();
  const threads = new Map<boolean, Thread>();
  const thread = (sidechain: boolean): Thread => {
    let t = threads.get(sidechain);
    if (!t) {
      const session: ClaudeSession = {
        path: file.path,
        project: file.project,
        sessionId: file.sessionId,
        scope: sidechain ? "subagent" : file.scope,
        requests: [],
      };
      t = { session, byId: new Map(), pending: emptyAppended(), compacted: false };
      threads.set(sidechain, t);
    }
    return t;
  };

  for await (const line of readLines(file.path)) {
    if (!interesting(line) && !(observer && line.includes('"type":"attachment"'))) continue;
    let o: Json | undefined;
    try {
      o = obj(JSON.parse(line));
    } catch {
      continue;
    }
    if (!o) continue;
    // A subagent's file is one conversation, history it copied included; only
    // a main file can carry a sidechain beside it (older Claude Code).
    const th = thread(file.scope === "main" && o.isSidechain === true);

    if (o.type === "assistant") {
      const m = obj(o.message);
      const usage = obj(m?.usage);
      if (!m || !usage || typeof m.id !== "string") continue;
      const model = typeof m.model === "string" ? m.model : "unknown";
      if (model === "<synthetic>") continue;
      if (typeof o.entrypoint === "string" && !th.session.entrypoint) th.session.entrypoint = o.entrypoint;
      if (typeof o.version === "string") th.session.version = o.version;
      if (typeof o.cwd === "string" && !th.session.cwd) th.session.cwd = o.cwd;
      let entry = th.byId.get(m.id);
      if (entry) {
        // The same message on a later line: only the output can have grown.
        const later = usageOf(usage, model);
        if (later.tokens.output > entry.req.tokens.output) {
          entry.req.tokens.output = later.tokens.output;
          if (entry.req.parts && later.parts) entry.req.parts = later.parts;
        }
      } else {
        const t = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : Number.NaN;
        const fresh = !seen.messages.has(m.id);
        seen.messages.add(m.id);
        const billed = usageOf(usage, model);
        if (!th.session.provider) th.session.provider = providerOf(model, m.id);
        const req: ClaudeRequest = {
          id: m.id,
          model,
          t,
          tokens: billed.tokens,
          ctx: billed.ctx,
          parts: billed.parts,
          speed: typeof usage.speed === "string" ? usage.speed : undefined,
          effort: typeof o.effort === "string" ? o.effort : undefined,
          visibleChars: 0,
          editChars: 0,
          appended: th.pending,
          afterCompaction: th.compacted,
          copy: !fresh,
          counted: fresh && t >= sinceMs,
        };
        th.pending = emptyAppended();
        th.compacted = false;
        entry = { req, blocks: new Set(), lines: 0 };
        th.byId.set(m.id, entry);
        th.session.requests.push(req);
      }
      if (!Array.isArray(m.content)) continue;
      // A block's identity is its index in the message: `apiBlockIndex` on the
      // line, where Claude Code records it, so a block written twice counts
      // once; otherwise its place among the message's lines, and a tool call
      // by its id. Never its text, which two different blocks can share.
      const at = typeof o.apiBlockIndex === "number" ? o.apiBlockIndex : undefined;
      const line = entry.lines++;
      m.content.forEach((raw, j) => {
        const block = obj(raw);
        if (!block || !entry) return;
        const isTool = block.type === "tool_use" || block.type === "server_tool_use";
        const id = isTool && typeof block.id === "string" && block.id !== "" ? block.id : undefined;
        const key = at !== undefined ? `b${at + j}` : id !== undefined ? `u${id}` : `l${line}:${j}`;
        if (entry.blocks.has(key)) return;
        entry.blocks.add(key);
        if (block.type === "text" && typeof block.text === "string") {
          entry.req.visibleChars += block.text.length;
        } else if (isTool) {
          const input = JSON.stringify(block.input ?? {});
          const kind = classifyClaudeTool(typeof block.name === "string" ? block.name : "", block.input);
          entry.req.visibleChars += input.length;
          if (kind === "edit") entry.req.editChars += input.length;
          if (id !== undefined) kinds.set(id, kind);
        }
      });
    } else if (o.type === "user") {
      const content = obj(o.message)?.content;
      // A meta message (a skill's body, a caveat) or the compaction summary is the harness talking.
      const harness = o.isMeta === true || o.isCompactSummary === true;
      if (observer) {
        const texts = typeof content === "string" ? [content] : Array.isArray(content) ? content.map((b) => obj(b)?.text) : [];
        for (const text of texts) {
          if (typeof text !== "string" || !text.includes("<system-reminder>")) continue;
          for (const m of text.matchAll(REMINDER)) observer.reminder(th.session, m[1], th.session.requests.length);
        }
      }
      if (typeof content === "string") {
        if (!harness) th.pending.user += typedChars(content);
        continue;
      }
      if (!Array.isArray(content)) continue;
      const t = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : Number.NaN;
      for (const raw of content) {
        const block = obj(raw);
        if (!block) continue;
        if (block.type === "tool_result") {
          const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          const kind = kinds.get(id) ?? "other";
          const chars = resultChars(block.content);
          th.pending.tool[kind] = (th.pending.tool[kind] ?? 0) + chars;
          if (id && !seen.toolResults.has(id)) {
            seen.toolResults.add(id);
            if (file.selected && t >= sinceMs) {
              scan.toolOutput[kind].calls += 1;
              scan.toolOutput[kind].chars += chars;
            }
          }
        } else if (block.type === "text" && typeof block.text === "string" && !harness) {
          th.pending.user += typedChars(block.text);
        }
      }
    } else if (o.type === "system" && o.subtype === "compact_boundary") {
      th.compacted = true;
      th.pending = emptyAppended();
      observer?.compaction?.(th.session);
    } else if (o.type === "attachment" && observer) {
      const attachment = obj(o.attachment);
      if (attachment) observer.attachment(th.session, attachment, th.session.requests.length);
    }
  }

  if (!file.selected) return;
  for (const th of threads.values()) {
    if (th.session.requests.length > 0) scan.sessions.push(th.session);
  }
}

/**
 * Read `files` in order (see `findClaudeTranscripts`) and report the selected
 * ones. An unselected file is read only for what it said first, so history a
 * selected session copied from it is not counted again; reading stops after
 * the last selected file, since nothing later can claim a request first. Only
 * requests at or after `sinceMs` are counted. `observer` (for `ix cost audit`)
 * also sees what the harness injected.
 */
export async function scanClaude(files: readonly TranscriptFile[], sinceMs: number, observer?: InjectionObserver): Promise<ClaudeScan> {
  const scan: ClaudeScan = { sessions: [], toolOutput: emptyKindTotals(), files: 0 };
  const seen: Seen = { messages: new Set(), toolResults: new Set() };
  let last = -1;
  files.forEach((f, i) => {
    if (f.selected) last = i;
  });
  for (const file of files.slice(0, last + 1)) {
    await parseTranscript(file, sinceMs, scan, seen, file.selected ? observer : undefined);
    if (file.selected) scan.files += 1;
  }
  return scan;
}

// ── Analysis ─────────────────────────────────────────────────────────────────

/** A cache write this large is the whole context written again, not the conversation growing. */
export const FULL_REWRITE_TOKENS = 50_000;

/** The list price of a request's tokens on its model, or undefined for a model with none. */
export function requestRates(r: ClaudeRequest): Rates | undefined {
  return claudeRates(r.model, r.speed, r.ctx);
}

/** A request's prices, worked out once and passed on rather than looked up again. */
export interface PricedRequest {
  /** What it was billed on each model, with that model's prices (undefined: no list price). */
  readonly parts: readonly { readonly model: string; readonly tokens: ClaudeTokens; readonly rates: Rates | undefined }[];
  /** Its own model's prices, which its cache writes are counted at. */
  readonly rates: Rates | undefined;
  /** Its list price in dollars; undefined when part of it ran on a model with no price. */
  readonly usd: number | undefined;
}

export function priced(r: ClaudeRequest): PricedRequest {
  const rates = requestRates(r);
  const parts = r.parts
    ? r.parts.map((p) => ({ ...p, rates: claudeRates(p.model, r.speed, contextOf(p.tokens)) }))
    : [{ model: r.model, tokens: r.tokens, rates }];
  let usd: number | undefined = 0;
  for (const p of parts) {
    if (!p.rates) {
      usd = undefined;
      break;
    }
    const d = claudeDollars(p.rates, p.tokens);
    usd += d.input + d.cacheRead + d.write5m + d.write1h + d.output;
  }
  return { parts, rates, usd };
}

function writeTokens(r: ClaudeRequest): number {
  return r.tokens.write5m + r.tokens.write1h;
}

function writeUsd(r: ClaudeRequest, rates: Rates | undefined): number {
  return rates ? (r.tokens.write5m * rates.write5m + r.tokens.write1h * rates.write1h) / 1e6 : 0;
}

export interface ModelTotals {
  readonly scope: Scope;
  readonly provider: Provider;
  /** The model's id as its price is listed (see `normalizeModel`), whatever the provider called it. */
  readonly model: string;
  /** Transcripts (a main conversation, or one subagent) with a counted request of this model. */
  sessions: number;
  requests: number;
  readonly tokens: ClaudeTokens;
  /** Zero throughout when the model has no list price (`priced` false). */
  readonly usd: ClaudeTokens;
  readonly priced: boolean;
}

export interface CountAndUsd {
  count: number;
  usd: number;
}

export const GROWTH_SOURCES = ["tool results", "assistant output", "hidden thinking", "user text", "harness"] as const;
export type GrowthSource = (typeof GROWTH_SOURCES)[number];

export interface Growth {
  /** Requests whose cache write was attributed. */
  requests: number;
  readonly tokens: Record<GrowthSource, number>;
  readonly usd: Record<GrowthSource, number>;
  /** The `tool results` share, by kind. */
  readonly toolTokens: Record<ToolKind, number>;
}

export interface OutputSplit {
  readonly tokens: { thinking: number; edit: number; other: number };
  readonly usd: { thinking: number; edit: number; other: number };
  /** Output tokens of models with no list price, in `tokens` but not `usd`. */
  unpricedTokens: number;
}

export interface ClaudeAnalysis {
  readonly totals: ModelTotals[];
  /** Dollars across every priced model. */
  readonly usd: number;
  /** Main-conversation rewrites of 50k+ tokens after a gap longer than the cache lifetime. */
  readonly expiry: { readonly total: CountAndUsd; readonly "5m": CountAndUsd; readonly "1h": CountAndUsd };
  readonly growth: Growth;
  readonly output: OutputSplit;
  /** Main-conversation requests right after a change of model, effort or speed, priced by their cache write. */
  readonly switches: { readonly model: CountAndUsd; readonly effort: CountAndUsd; readonly speed: CountAndUsd; readonly any: CountAndUsd };
  readonly toolOutput: Record<ToolKind, KindTotals>;
}

function zero(): CountAndUsd {
  return { count: 0, usd: 0 };
}

function bump(c: CountAndUsd, usd: number): void {
  c.count += 1;
  c.usd += usd;
}

function sources(): Record<GrowthSource, number> {
  return Object.fromEntries(GROWTH_SOURCES.map((s) => [s, 0])) as Record<GrowthSource, number>;
}

/**
 * Attribute a request's cache write to what was appended since the previous
 * request, in estimated tokens (characters / 4): tool results, the previous
 * request's visible output, its hidden thinking (its output tokens beyond the
 * visible estimate) and what the user typed. The harness -- reminders,
 * attachments, whatever else Claude Code adds -- is the rest of the write.
 * When the estimates come to more than the write, they are scaled down to it.
 */
function attributeGrowth(growth: Growth, r: ClaudeRequest, prev: ClaudeRequest, rates: Rates | undefined): void {
  const write = writeTokens(r);
  const tool = Object.entries(r.appended.tool) as [ToolKind, number][];
  const toolTokens = tool.reduce((n, [, chars]) => n + chars / 4, 0);
  const visible = prev.visibleChars / 4;
  const parts: [GrowthSource, number][] = [
    ["tool results", toolTokens],
    ["assistant output", visible],
    ["hidden thinking", Math.max(0, prev.tokens.output - visible)],
    ["user text", r.appended.user / 4],
  ];
  const known = parts.reduce((n, [, v]) => n + v, 0);
  const scale = known > write ? write / known : 1;
  parts.push(["harness", write - known * scale]);
  const usdPerToken = writeUsd(r, rates) / write;
  growth.requests += 1;
  for (const [source, tokens] of parts) {
    const t = source === "harness" ? tokens : tokens * scale;
    growth.tokens[source] += t;
    growth.usd[source] += t * usdPerToken;
  }
  for (const [kind, chars] of tool) growth.toolTokens[kind] += (chars / 4) * scale;
}

/** `provider`: where a session ran when its own ids do not say (the settings' choice), Anthropic by default. */
export function analyzeClaude(scan: ClaudeScan, provider: Provider = "anthropic"): ClaudeAnalysis {
  const rows = new Map<string, ModelTotals & { transcripts: Set<ClaudeSession> }>();
  const expiry = { total: zero(), "5m": zero(), "1h": zero() };
  const growth: Growth = {
    requests: 0,
    tokens: sources(),
    usd: sources(),
    toolTokens: Object.fromEntries(TOOL_KIND_ORDER.map((k) => [k, 0])) as Record<ToolKind, number>,
  };
  const output: OutputSplit = { tokens: { thinking: 0, edit: 0, other: 0 }, usd: { thinking: 0, edit: 0, other: 0 }, unpricedTokens: 0 };
  const switches = { model: zero(), effort: zero(), speed: zero(), any: zero() };
  let usd = 0;

  for (const s of scan.sessions) {
    let prev: ClaudeRequest | undefined;
    for (const r of s.requests) {
      if (r.counted) {
        const cost = priced(r);
        const rates = cost.rates;
        let outputUsd = 0;
        let unpricedOutput = 0;
        const rowsCounted = new Set<string>();
        for (const part of cost.parts) {
          const where = s.provider ?? provider;
          const model = normalizeModel(part.model);
          const key = `${s.scope}\0${where}\0${model}`;
          let row = rows.get(key);
          if (!row) {
            row = { scope: s.scope, provider: where, model, sessions: 0, requests: 0, tokens: emptyClaudeTokens(), usd: emptyClaudeTokens(), priced: part.rates !== undefined, transcripts: new Set() };
            rows.set(key, row);
          }
          row.transcripts.add(s);
          if (!rowsCounted.has(key)) row.requests += 1;
          rowsCounted.add(key);
          addInto(row.tokens, part.tokens);
          if (part.rates) {
            const d = claudeDollars(part.rates, part.tokens);
            addInto(row.usd, d);
            usd += d.input + d.cacheRead + d.write5m + d.write1h + d.output;
            outputUsd += d.output;
          } else {
            unpricedOutput += part.tokens.output;
          }
        }

        const out = r.tokens.output;
        const visible = r.visibleChars / 4;
        const thinking = Math.max(0, out - visible);
        const edit = Math.min(r.editChars / 4, out - thinking);
        const split = { thinking, edit, other: out - thinking - edit };
        for (const k of ["thinking", "edit", "other"] as const) {
          output.tokens[k] += split[k];
          if (out > 0) output.usd[k] += (split[k] / out) * outputUsd;
        }
        output.unpricedTokens += unpricedOutput;

        if (s.scope === "main" && prev) {
          const write = writeTokens(r);
          if (write >= FULL_REWRITE_TOKENS && !r.afterCompaction) {
            const ttl = r.tokens.write1h > 0 ? "1h" : "5m";
            if ((r.t - prev.t) / 1000 > (ttl === "1h" ? 3600 : 300)) {
              bump(expiry.total, writeUsd(r, rates));
              bump(expiry[ttl], writeUsd(r, rates));
            }
          }
          if (write > 0 && write < FULL_REWRITE_TOKENS && r.tokens.cacheRead > 0 && !r.afterCompaction) {
            attributeGrowth(growth, r, prev, rates);
          }
          const model = r.model !== prev.model;
          const effort = r.effort !== undefined && prev.effort !== undefined && r.effort !== prev.effort;
          const speed = r.speed !== undefined && prev.speed !== undefined && r.speed !== prev.speed;
          const w = writeUsd(r, rates);
          if (model) bump(switches.model, w);
          if (effort) bump(switches.effort, w);
          if (speed) bump(switches.speed, w);
          if (model || effort || speed) bump(switches.any, w);
        }
      }
      prev = r;
    }
  }

  const totals = [...rows.values()].map(({ transcripts, ...row }) => ({ ...row, sessions: transcripts.size }));
  totals.sort((a, b) => (a.scope === b.scope ? 0 : a.scope === "main" ? -1 : 1) || totalUsd(b) - totalUsd(a) || b.requests - a.requests);
  return { totals, usd, expiry, growth, output, switches, toolOutput: scan.toolOutput };
}

export function totalUsd(row: { readonly usd: ClaudeTokens }): number {
  const u = row.usd;
  return u.input + u.cacheRead + u.write5m + u.write1h + u.output;
}
