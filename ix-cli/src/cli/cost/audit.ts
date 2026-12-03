// Copyright 2026 Ix Infrastructure Inc.

import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { requestRates, scanClaude, type ClaudeSession, type InjectionObserver, type TranscriptFile } from "./claude.js";
import { eventKey, itemKey, type CodexFile } from "./codex.js";
import { obj, readLines, type Json } from "./json.js";
import type { CodexPrices } from "./price.js";

/**
 * `ix cost audit`: what the user's own setup puts into every session, and
 * what carrying it costs.
 *
 * Claude Code records what it injects as attachment lines (the CLAUDE.md
 * files and their imports, the auto-memory index, the skill listing, MCP
 * server instructions, the deferred-tool and subagent listings, a git status
 * snapshot) and, in older versions, as "Contents of <path>" sections of a
 * system reminder. Each is attributed to its source. Each send of a source
 * of T tokens costs, in a session, a cache write of T on the request that
 * first carries it and on the first request after each compaction (at the
 * session's write price), and a cache read of T on every other request while
 * it is carried; only requests inside the window count. A source sent whole
 * again replaces the earlier send from its own request on; the deferred-tool
 * and subagent listings come as deltas, each carried until the next
 * compaction, after which the listing is sent again. What the first request carried beyond
 * that -- Claude Code's own system prompt and tool definitions -- is reported
 * as one item. Claude Code reads the CLAUDE.md files of the working directory
 * and its parents, and the user's, into every session without recording them
 * in the transcript; those are measured on disk (their size now) and
 * attributed to every session that ran in that directory.
 *
 * Codex sends its base instructions and its tagged blocks (AGENTS.md, the
 * skills list, multi-agent and collaboration instructions, the environment
 * context) into the conversation, at its start and again when they change.
 * Each copy is uncached input on the first request that carries it and
 * cached on every later one; a compaction keeps the latest copy of each,
 * uncached again on the next request. A block a rollout copied from an
 * earlier one (a resumed or forked session) is not sent anew.
 *
 * Only sizes and paths are kept, never the text.
 */

export interface AuditItem {
  /** What kind of source: `instructions`, `memory`, `skills`, `mcp`, `tools`, `agents`, `context`, `built-in`, `codex`. */
  readonly kind: string;
  readonly label: string;
  /** The file it came from, when it is one. */
  readonly path?: string;
  /** Sessions it was in. */
  readonly sessions: number;
  /** Tokens per session (characters / 4, averaged over the sessions it was in). */
  readonly tokens: number;
  /** Cost per 30 days: dollars at list price for Claude Code, the Codex price unit for Codex. */
  readonly perMonth: number;
  readonly suggestion: string;
}

export interface ClaudeAudit {
  readonly sessions: number;
  /** Tokens a session's first request carried, median over the sessions that started in the window. */
  readonly startTokens: number;
  readonly items: AuditItem[];
}

export interface CodexAudit {
  readonly sessions: number;
  readonly items: AuditItem[];
}

const DAYS_PER_MONTH = 30;

function display(path: string): string {
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

/** One time a source was sent: its size, and the request that first carried it. */
interface Appearance {
  /** Requests the conversation had made when it was sent: the index of the first request that carries it. */
  readonly at: number;
  chars: number;
  /** Compactions before it was sent. */
  readonly epoch: number;
}

interface Source {
  readonly kind: string;
  readonly label: string;
  readonly path?: string;
  /**
   * `whole`: each send is the whole source, replacing the one before from its
   * request on. `delta`: each send adds lines to a listing; a compaction
   * drops them all (Claude Code then sends the whole listing again, as a
   * delta of its own).
   */
  readonly mode: "whole" | "delta";
  readonly appearances: Appearance[];
}

interface SourceTotals {
  readonly kind: string;
  readonly label: string;
  readonly path?: string;
  sessions: number;
  tokens: number;
  usd: number;
}

const SUGGESTIONS: Record<string, string> = {
  instructions: "Read into every session: move what only some tasks need into files the agent opens when it needs them, and @import only what every session uses.",
  nested: "Loaded when the agent works under that directory: keep it to what that directory needs.",
  memory: "The auto-memory index is read into every session: keep one short line per entry and the details in the topic files it points to.",
  mcp: "Sent in every session while the server is enabled: disable it in projects that do not use it.",
  tools: "Names of the tools loaded on demand: disabling MCP servers you do not use shortens it.",
  agents: "The subagent types are listed in every session: remove custom agents you no longer use.",
  context: "A git status snapshot at the start of each session: a long one comes from many changed or untracked files; commit, stash or ignore them.",
  "built-in": "Claude Code's own system prompt and tool definitions: fixed by Claude Code; disabling unused MCP servers is what shortens the tool part.",
};

function skillSuggestion(longest: string[]): string {
  const names = longest.length > 0 ? ` (longest: ${longest.join(", ")})` : "";
  return `Every skill the model may invoke is listed with its description in every session${names}: shorten long descriptions, or set \`disable-model-invocation: true\` on skills only you invoke; those cost nothing per request.`;
}

/** The kind and label of an instructions file, from its path and the type Claude Code gives it. */
function fileSource(path: string, type: string | undefined, nested: boolean): { kind: string; label: string } {
  if (/[\\/]memory[\\/]MEMORY\.md$/.test(path)) return { kind: "memory", label: "auto-memory index (MEMORY.md)" };
  const name = basename(path);
  if (nested) return { kind: "nested", label: `${name} (nested, read in its directory)` };
  return { kind: "instructions", label: type ? `${name} (${type.toLowerCase()})` : name };
}

const CONTENTS_OF = /Contents of (\S+?)(?: \([^)\n]*\))?:\n/g;

/**
 * Where the reminder moves on from the files to something else: the context
 * sections that followed them (`# currentDate`, `# gitStatus`, ...) and the
 * closing note on that context.
 */
const AFTER_FILES = /\n# (?:currentDate|gitStatus|important-instruction-reminders|claudeMd|userEmail)\b|\n[ \t]*IMPORTANT: this context may or may not be relevant/;

/** Collects what each session's harness injected, by source. */
class Injections implements InjectionObserver {
  readonly bySession = new Map<ClaudeSession, Map<string, Source>>();
  /** Per skill name, its longest listing line. */
  readonly skillLines = new Map<string, number>();
  /** Per session, the requests it had made at each compaction. */
  readonly compactions = new Map<ClaudeSession, number[]>();

  compaction(session: ClaudeSession): void {
    const list = this.compactions.get(session) ?? [];
    list.push(session.requests.length);
    this.compactions.set(session, list);
  }

  /** Record one send of a source (see `Source.mode`). */
  private add(session: ClaudeSession, key: string, source: Omit<Source, "appearances" | "mode">, chars: number, at: number, mode: Source["mode"] = "whole"): void {
    let sources = this.bySession.get(session);
    if (!sources) {
      sources = new Map();
      this.bySession.set(session, sources);
    }
    let src = sources.get(key);
    if (!src) {
      src = { ...source, mode, appearances: [] };
      sources.set(key, src);
    }
    const epoch = this.compactions.get(session)?.length ?? 0;
    const last = src.appearances[src.appearances.length - 1];
    // Sent twice before the same request, whole: the same send.
    if (mode === "whole" && last && last.at === at && last.epoch === epoch) last.chars = Math.max(last.chars, chars);
    else src.appearances.push({ at, chars, epoch });
  }

  attachment(session: ClaudeSession, a: Json, at: number): void {
    switch (a.type) {
      case "instructions":
        for (const raw of Array.isArray(a.files) ? a.files : []) {
          const f = obj(raw);
          if (!f || typeof f.path !== "string" || typeof f.content !== "string") continue;
          const { kind, label } = fileSource(f.path, typeof f.type === "string" ? f.type : undefined, false);
          this.add(session, `file:${f.path}`, { kind, label, path: f.path }, f.content.length, at);
        }
        return;
      case "nested_memory": {
        const content = obj(a.content)?.content;
        if (typeof a.path !== "string" || typeof content !== "string") return;
        const { kind, label } = fileSource(a.path, undefined, true);
        this.add(session, `file:${a.path}`, { kind, label, path: a.path }, content.length, at);
        return;
      }
      case "skill_listing": {
        if (typeof a.content !== "string") return;
        const count = typeof a.skillCount === "number" ? a.skillCount : undefined;
        this.add(session, "skills", { kind: "skills", label: count !== undefined ? `skill listing (${count} skills)` : "skill listing" }, a.content.length, at);
        for (const line of a.content.split("\n")) {
          const m = /^- ([^:\s][^\s]*?):/.exec(line);
          if (m) this.skillLines.set(m[1], Math.max(this.skillLines.get(m[1]) ?? 0, line.length));
        }
        return;
      }
      case "mcp_instructions_delta": {
        const names = Array.isArray(a.addedNames) ? a.addedNames : [];
        const blocks = Array.isArray(a.addedBlocks) ? a.addedBlocks : [];
        blocks.forEach((block, i) => {
          const name = typeof names[i] === "string" ? names[i] : "server";
          if (typeof block === "string") this.add(session, `mcp:${name}`, { kind: "mcp", label: `MCP instructions: ${name}` }, block.length, at);
        });
        return;
      }
      case "deferred_tools_delta":
      case "agent_listing_delta": {
        const lines = Array.isArray(a.addedLines) ? a.addedLines.filter((l): l is string => typeof l === "string") : [];
        const chars = lines.reduce((n, l) => n + l.length + 1, 0);
        if (chars === 0) return;
        if (a.type === "deferred_tools_delta") this.add(session, "tools", { kind: "tools", label: "deferred tool names" }, chars, at, "delta");
        else this.add(session, "agents", { kind: "agents", label: "subagent type listing" }, chars, at, "delta");
        return;
      }
      case "session_context": {
        const context = obj(a.context);
        if (context) this.add(session, "context", { kind: "context", label: "session context (git status)" }, JSON.stringify(context).length, at);
        return;
      }
      default:
        return;
    }
  }

  reminder(session: ClaudeSession, text: string, at: number): void {
    // Older Claude Code put the instructions files into a reminder, each under "Contents of <path>:".
    const heads = [...text.matchAll(CONTENTS_OF)];
    heads.forEach((m, i) => {
      const from = m.index + m[0].length;
      const next = i + 1 < heads.length ? heads[i + 1].index : text.length;
      const other = AFTER_FILES.exec(text.slice(from, next));
      const end = other ? from + other.index : next;
      const { kind, label } = fileSource(m[1], undefined, false);
      this.add(session, `file:${m[1]}`, { kind, label, path: m[1] }, text.slice(from, end).trimEnd().length, at);
    });
  }
}

const IMPORT = /(?:^|\s)@(~\/[^\s`'")]+|\/[^\s`'")]+|\.{1,2}\/[^\s`'")]+|[\w.-]+(?:\/[\w.-]+)*\.\w+)/g;

const realPaths = new Map<string, string>();

/** The path with symbolic links resolved (`/tmp` and `/private/tmp`, a linked `~/.claude`); the path itself when it does not exist. */
function realPath(path: string): string {
  let real = realPaths.get(path);
  if (real === undefined) {
    try {
      real = realpathSync(path);
    } catch {
      real = path;
    }
    realPaths.set(path, real);
  }
  return real;
}

function fileText(path: string): string | undefined {
  try {
    if (!statSync(path).isFile()) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The instructions files Claude Code reads into a session that starts in
 * `cwd`: the user's CLAUDE.md, then CLAUDE.md, CLAUDE.local.md and
 * .claude/CLAUDE.md in `cwd` and every directory above it, and the files they
 * @import (a few levels deep). Sizes in characters; only files that exist.
 */
export function startupInstructions(cwd: string, userDir: string): { path: string; chars: number; imported: boolean }[] {
  const out: { path: string; chars: number; imported: boolean }[] = [];
  const seen = new Set<string>();
  const add = (path: string, imported: boolean, depth: number): void => {
    if (seen.has(path)) return;
    const text = fileText(path);
    if (text === undefined) return;
    seen.add(path);
    out.push({ path, chars: text.length, imported });
    if (depth >= 4) return;
    // An @ in code is not an import.
    for (const m of text.replace(/```[\s\S]*?```|`[^`\n]*`/g, "").matchAll(IMPORT)) {
      const target = m[1].startsWith("~/") ? join(homedir(), m[1].slice(2)) : resolve(dirname(path), m[1]);
      add(target, true, depth + 1);
    }
  };
  add(join(userDir, "CLAUDE.md"), false, 0);
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (dir === dirname(dir)) break; // the root is not read
    for (const name of ["CLAUDE.md", "CLAUDE.local.md", join(".claude", "CLAUDE.md")]) add(join(dir, name), false, 0);
  }
  return out;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Audit the main conversations in `files` (see `findClaudeTranscripts`) with a request in the window. */
export async function auditClaude(files: readonly TranscriptFile[], sinceMs: number, days: number, userDir: string): Promise<ClaudeAudit> {
  const injections = new Injections();
  const scan = await scanClaude(files.filter((f) => f.scope === "main"), sinceMs, injections);
  const totals = new Map<string, SourceTotals>();
  const starts: number[] = [];
  const startupByCwd = new Map<string, ReturnType<typeof startupInstructions>>();
  let sessions = 0;
  const charge = (key: string, s: Omit<SourceTotals, "sessions" | "tokens" | "usd">, tokens: number, usd: number): void => {
    let t = totals.get(key);
    if (!t) {
      t = { ...s, sessions: 0, tokens: 0, usd: 0 };
      totals.set(key, t);
    }
    t.sessions += 1;
    t.tokens += tokens;
    t.usd += usd;
  };

  for (const session of scan.sessions) {
    if (session.scope !== "main") continue;
    const requests = session.requests;
    const counted = requests.map((r) => r.counted);
    if (!counted.some(Boolean)) continue;
    sessions += 1;
    const first = requests.find((r) => r.counted)!;
    const rates = requestRates(first);
    const write = rates ? (requests.some((r) => !r.copy && r.tokens.write1h > 0) ? rates.write1h : rates.write5m) : 0;
    // Before each request, how many counted requests wrote the cache afresh
    // (the first after a compaction) and how many read it.
    const n = requests.length;
    const writesBefore = new Array<number>(n + 1).fill(0);
    const readsBefore = new Array<number>(n + 1).fill(0);
    requests.forEach((r, i) => {
      writesBefore[i + 1] = writesBefore[i] + (r.counted && r.afterCompaction ? 1 : 0);
      readsBefore[i + 1] = readsBefore[i] + (r.counted && !r.afterCompaction ? 1 : 0);
    });
    /**
     * What T tokens cost while requests `from` up to `to` (exclusive) carry
     * them: a write on the first, a read on each later one, a write again on
     * the first after each compaction. Only counted requests (inside the
     * window, not copied from another session) are charged.
     */
    const cost = (tokens: number, from: number, to = n): number => {
      const end = Math.min(to, n);
      if (!rates || from >= end) return 0;
      const writes = (requests[from].counted ? 1 : 0) + writesBefore[end] - writesBefore[from + 1];
      const reads = readsBefore[end] - readsBefore[from + 1];
      return (tokens * (writes * write + reads * rates.cacheRead)) / 1e6;
    };
    const compactions = injections.compactions.get(session) ?? [];

    const sources = new Map(injections.bySession.get(session) ?? []);
    // The startup CLAUDE.md files the transcript does not record, from disk,
    // unless the transcript has the same file under another path.
    if (session.cwd) {
      let startup = startupByCwd.get(session.cwd);
      if (!startup) {
        startup = startupInstructions(session.cwd, userDir);
        startupByCwd.set(session.cwd, startup);
      }
      const recorded = new Set([...sources.values()].flatMap((src) => (src.path ? [realPath(src.path)] : [])));
      for (const f of startup) {
        if (recorded.has(realPath(f.path))) continue;
        const user = f.path === join(userDir, "CLAUDE.md");
        const label = f.imported ? `${basename(f.path)} (@import)` : `${basename(f.path)} (${user ? "user" : "project"}, size on disk now)`;
        sources.set(`file:${f.path}`, { kind: "instructions", label, path: f.path, mode: "whole", appearances: [{ at: 0, chars: f.chars, epoch: 0 }] });
      }
    }
    /** Tokens the sources put into the first request. */
    let atStart = 0;
    for (const [key, src] of sources) {
      let usd = 0;
      let size = 0;
      const epochChars = new Map<number, number>();
      src.appearances.forEach((ap, i) => {
        const tokens = ap.chars / 4;
        // Whole: until the next send replaces it. Delta: until the next compaction drops it.
        const to =
          src.mode === "whole"
            ? (src.appearances[i + 1]?.at ?? n)
            : (compactions[ap.epoch] ?? n);
        usd += cost(tokens, ap.at, to);
        if (ap.at === 0 && to > 0) atStart += tokens;
        if (src.mode === "whole") size = Math.max(size, tokens);
        else {
          const sum = (epochChars.get(ap.epoch) ?? 0) + ap.chars;
          epochChars.set(ap.epoch, sum);
          size = Math.max(size, sum / 4);
        }
      });
      charge(key, { kind: src.kind, label: src.label, path: src.path }, size, usd);
    }
    // A session that starts on its own (not a resumed copy) inside the window shows what a new session carries.
    if (!requests[0].copy && requests[0].counted) {
      starts.push(requests[0].ctx);
      const builtIn = Math.max(0, requests[0].ctx - atStart - requests[0].appended.user / 4);
      charge("built-in", { kind: "built-in", label: "Claude Code system prompt and tool definitions" }, builtIn, cost(builtIn, 0));
    }
  }

  const longest = [...injections.skillLines].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name]) => name);
  const items = [...totals.values()].map((t) => ({
    kind: t.kind,
    label: t.label,
    ...(t.path ? { path: display(t.path) } : {}),
    sessions: t.sessions,
    tokens: t.tokens / t.sessions,
    perMonth: (t.usd * DAYS_PER_MONTH) / days,
    suggestion: t.kind === "skills" ? skillSuggestion(longest) : SUGGESTIONS[t.kind] ?? "",
  }));
  items.sort((a, b) => b.perMonth - a.perMonth || b.tokens - a.tokens);
  return { sessions, startTokens: median(starts), items };
}

// ── Codex ────────────────────────────────────────────────────────────────────

const CODEX_BLOCKS: readonly { readonly test: RegExp; readonly key: string; readonly label: string; readonly suggestion: string }[] = [
  { test: /^\s*(?:# AGENTS\.md instructions|<user_instructions>|<INSTRUCTIONS>)/, key: "agents-md", label: "AGENTS.md (user instructions)",
    suggestion: "Sent at the start of every session: move what only some tasks need into files the agent reads when it needs them." },
  { test: /^\s*<skills_instructions>/, key: "skills", label: "skills list",
    suggestion: "Every installed skill is listed with its description: remove skills you do not use and shorten long descriptions." },
  { test: /^\s*<multi_agent_(?:role|mode)>/, key: "multi-agent", label: "multi-agent instructions",
    suggestion: "Added while multi-agent mode is on: turn it off for sessions that do not delegate." },
  { test: /^\s*<collaboration_mode>/, key: "collaboration", label: "collaboration mode instructions",
    suggestion: "Set by the collaboration mode in use; a plain mode sends less." },
  { test: /^\s*<environment_context>/, key: "environment", label: "environment context",
    suggestion: "The working directory, shell and sandbox: a fixed cost Codex adds." },
  { test: /^\s*<recommended_plugins>/, key: "plugins", label: "recommended plugins",
    suggestion: "Plugin suggestions Codex adds: dismissing or installing them stops the list." },
  { test: /^\s*Approved command prefix/, key: "approvals", label: "approved command prefixes",
    suggestion: "Every approved command prefix is repeated to the model: prune the approvals list." },
];

const BASE_SUGGESTION = "Codex's own base instructions: fixed by Codex and the model.";

type CodexStep =
  | { readonly step: "block"; readonly key: string; readonly chars: number; readonly fresh: boolean }
  | { readonly step: "record" | "event"; readonly counted: boolean }
  | { readonly step: "compact" };

/** One rollout as a sequence: the blocks it carries, the requests it makes, its compactions. */
async function codexSteps(path: string, sinceMs: number, seen: { blocks: Set<string>; responses: Set<string>; events: Set<string> }): Promise<CodexStep[]> {
  const steps: CodexStep[] = [];
  let lastTotal: string | undefined;
  for await (const line of readLines(path)) {
    let o: Json | undefined;
    try {
      o = obj(JSON.parse(line));
    } catch {
      continue;
    }
    if (!o) continue;
    if (o.type === "compacted") {
      steps.push({ step: "compact" });
      continue;
    }
    const p = obj(o.payload);
    if (!p) continue;
    const t = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : Number.NaN;
    const inWindow = t >= sinceMs;
    if (o.type === "session_meta") {
      const text = obj(p.base_instructions)?.text ?? p.base_instructions;
      if (typeof text !== "string") continue;
      // A resumed or forked rollout repeats the session_meta of the one it came from.
      const key = typeof p.id === "string" ? `session_meta:${p.id}` : undefined;
      const fresh = key === undefined || !seen.blocks.has(key);
      if (key !== undefined) seen.blocks.add(key);
      steps.push({ step: "block", key: "base", chars: text.length, fresh });
    } else if (o.type === "token_usage_record") {
      const rid = typeof p.response_id === "string" ? p.response_id : "";
      const fresh = !rid || !seen.responses.has(rid);
      if (rid) seen.responses.add(rid);
      steps.push({ step: "record", counted: fresh && inWindow });
    } else if (o.type === "event_msg" && p.type === "token_count") {
      const info = obj(p.info);
      if (!info || !obj(info.last_token_usage)) continue;
      const total = JSON.stringify(info.total_token_usage ?? null);
      if (total !== "null" && total === lastTotal) continue;
      lastTotal = total;
      const key = eventKey(info, t);
      const fresh = !seen.events.has(key);
      seen.events.add(key);
      steps.push({ step: "event", counted: fresh && inWindow });
    } else if (o.type === "response_item" && p.type === "message" && (p.role === "developer" || p.role === "user")) {
      const id = itemKey(p);
      const fresh = id === undefined || !seen.blocks.has(id);
      if (id !== undefined) seen.blocks.add(id);
      for (const raw of Array.isArray(p.content) ? p.content : []) {
        const text = obj(raw)?.text;
        if (typeof text !== "string") continue;
        const block = CODEX_BLOCKS.find((b) => b.test.test(text));
        const key = block ? block.key : p.role === "developer" ? "developer" : undefined;
        if (key) steps.push({ step: "block", key, chars: text.length, fresh });
      }
    }
  }
  return steps;
}

/** Audit the Codex rollouts in `files` (oldest first) with a request in the window, in `prices` per million tokens. */
export async function auditCodex(files: readonly CodexFile[], sinceMs: number, days: number, prices: CodexPrices): Promise<CodexAudit> {
  const totals = new Map<string, { label: string; suggestion: string; sessions: number; tokens: number; cost: number }>();
  const seen = { blocks: new Set<string>(), responses: new Set<string>(), events: new Set<string>() };
  let sessions = 0;
  for (const f of files) {
    const steps = await codexSteps(f.path, sinceMs, seen);
    // Requests come from token_usage_record where the rollout has them, else from token_count events.
    const requestStep = steps.some((s) => s.step === "record") ? "record" : "event";
    if (!steps.some((s) => s.step === requestStep && s.counted)) continue;
    sessions += 1;
    /** The copies of each block in the context now; `unsent` until a request carries them. */
    const live = new Map<string, { chars: number; unsent: boolean }[]>();
    const cost = new Map<string, number>();
    const peak = new Map<string, number>();
    for (const s of steps) {
      if (s.step === "block") {
        const copies = live.get(s.key) ?? [];
        copies.push({ chars: s.chars, unsent: s.fresh });
        live.set(s.key, copies);
        // The size of one copy; the cost covers them all.
        peak.set(s.key, Math.max(peak.get(s.key) ?? 0, s.chars));
      } else if (s.step === "compact") {
        // The compacted context starts over with the latest copy of each block, sent anew.
        for (const [key, copies] of live) live.set(key, [{ chars: copies[copies.length - 1].chars, unsent: true }]);
      } else if (s.step === requestStep) {
        for (const [key, copies] of live) {
          for (const c of copies) {
            if (s.counted) cost.set(key, (cost.get(key) ?? 0) + ((c.chars / 4) * (c.unsent ? prices.input : prices.cached)) / 1e6);
            c.unsent = false;
          }
        }
      }
    }
    for (const [key, chars] of peak) {
      const block = CODEX_BLOCKS.find((b) => b.key === key);
      const label = block?.label ?? (key === "base" ? "Codex base instructions" : "other developer instructions");
      const suggestion = block?.suggestion ?? (key === "base" ? BASE_SUGGESTION : "Instructions Codex adds as developer messages.");
      let t = totals.get(key);
      if (!t) {
        t = { label, suggestion, sessions: 0, tokens: 0, cost: 0 };
        totals.set(key, t);
      }
      t.sessions += 1;
      t.tokens += chars / 4;
      t.cost += cost.get(key) ?? 0;
    }
  }
  const items: AuditItem[] = [...totals.values()].map((t) => ({
    kind: "codex",
    label: t.label,
    sessions: t.sessions,
    tokens: t.tokens / t.sessions,
    perMonth: (t.cost * DAYS_PER_MONTH) / days,
    suggestion: t.suggestion,
  }));
  items.sort((a, b) => b.perMonth - a.perMonth || b.tokens - a.tokens);
  return { sessions, items };
}
