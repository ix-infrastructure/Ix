// Copyright 2026 Ix Infrastructure Inc.

import { appendHookLog } from "../hook/entry.js";
import { claudeCodeAdapter } from "../hook/hosts/claude.js";
import { runHookMain, withDeadline } from "../hook/io.js";
import { armFor, runtimeConfig } from "./config.js";
import type { RuntimeConfig } from "./config.js";
import { asksAgain, isSearchCommand, isShowCommand, rememberText, requestLabel, requestSignature, transformRead, transformText } from "./engine.js";
import type { Store, TextOutcome } from "./engine.js";
import { forgetContext, loadRuntimeState, runtimeStatePath, saveRuntimeState } from "./state.js";
import type { RuntimeState } from "./state.js";
import { originalPointer, saveOriginal } from "./store.js";

/**
 * `ix hook runtime --host claude`: the token runtime's front door for Claude
 * Code. It runs after Bash, Read and Grep and hands the model a shorter,
 * equally sufficient result in place of the tool's own
 * (`hookSpecificOutput.updatedToolOutput`, which Claude Code applies to any
 * tool). It never adds text to a result it did not shrink.
 *
 * On PreCompact, PostCompact and a compacted or cleared SessionStart it
 * forgets what the model was sent: after a compaction the earlier text is
 * gone from the model's context, so nothing may be stubbed against it.
 *
 * Builtins and the runtime's own modules only: this runs on every hooked
 * tool call. Like every `ix hook` subcommand it prints nothing or the host's
 * JSON and always exits 0, so a failure here never touches the agent.
 */

export interface RuntimeHookOptions {
  host: string;
  env?: NodeJS.ProcessEnv;
  store?: Store;
}

const RESET_SOURCES = new Set(["compact", "clear"]);

/** Characters of Bash output Claude Code hands a hook before it cuts the rest to a file. */
const CLAUDE_BASH_CAP = 30_000;

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}

interface ToolAnswer { output?: Record<string, unknown>; outcomes: TextOutcome[] }

/**
 * Claude Code cut a Bash output and kept the rest on disk: the hook sees only
 * a prefix and the model a short preview. Nothing in it is the full output,
 * and nothing in it may be recorded as seen.
 */
function claudeCutOutput(tool: string, tr: Record<string, unknown> | undefined): boolean {
  return tool === "Bash" && !!tr
    && (typeof tr.persistedOutputPath === "string" || (typeof tr.stdout === "string" && tr.stdout.length >= CLAUDE_BASH_CAP));
}

/** How later stubs name a Read: its file, and the range when it was one. */
function readLabel(file: Record<string, unknown>, input: unknown): string | undefined {
  const path = typeof file.filePath === "string" ? file.filePath : undefined;
  if (!path) return undefined;
  const i = record(input);
  const ranged = i && (i.offset !== undefined || i.limit !== undefined);
  const start = Number(file.startLine);
  const n = Number(file.numLines);
  return requestLabel(ranged && Number.isFinite(start) && Number.isFinite(n) ? `Read ${path} lines ${start}-${start + n - 1}` : `Read ${path}`);
}

/** The replacement for a Claude Code tool result, or no output when it goes through as it is. */
export function answerClaudeTool(
  tool: string, input: unknown, response: unknown, state: RuntimeState, cfg: RuntimeConfig, store: Store, holdout: boolean,
): ToolAnswer {
  const tr = record(response);
  if (!tr) return { outcomes: [] };
  const sig = requestSignature(tool, input);

  if (tool === "Bash") {
    const command = record(input)?.command;
    if (typeof command === "string" && isShowCommand(command)) {
      // The original the model asked for: never shortened again.
      for (const field of ["stdout", "stderr"] as const) {
        if (typeof tr[field] === "string" && tr[field] !== "") rememberText(state, tr[field] as string, undefined, requestLabel(command));
      }
      return { outcomes: [] };
    }
    if (claudeCutOutput(tool, tr)) return { outcomes: [] };
    const info = typeof command === "string" ? { label: requestLabel(command), search: isSearchCommand(command) } : {};
    const outcomes: TextOutcome[] = [];
    const next: Record<string, unknown> = { ...tr };
    let changed = false;
    for (const field of ["stdout", "stderr"] as const) {
      const text = tr[field];
      if (typeof text !== "string" || text === "") continue;
      // stdout and stderr are two outputs of one run: name them apart.
      const streamInfo = field === "stderr" && info.label ? { ...info, label: `${info.label} (stderr)` } : info;
      const o = transformText(text, state, cfg, store, sig, holdout, undefined, streamInfo);
      outcomes.push(o);
      if (o.text !== undefined) { next[field] = o.text; changed = true; }
    }
    return { output: changed ? next : undefined, outcomes };
  }

  if (tool === "Read") {
    const file = record(tr.file);
    if (typeof file?.filePath === "string" && isShowCommand(file.filePath)) {
      // A stored original the model asked for: never shortened again.
      if (typeof file.content === "string") rememberText(state, file.content, undefined, readLabel(file, input));
      return { outcomes: [] };
    }
    if (tr.type !== "text" || !file || typeof file.content !== "string") return { outcomes: [] };
    const key = `${String(file.filePath)}|${String(file.startLine)}|${String(file.numLines)}`;
    const o = transformRead(key, file.content, state, cfg, store, sig, holdout, readLabel(file, input));
    if (o.text === undefined) return { outcomes: [o] };
    return { output: { ...tr, file: { ...file, content: o.text, numLines: 1 } }, outcomes: [o] };
  }

  if (tool === "Grep") {
    if (typeof tr.content !== "string" || tr.content === "") return { outcomes: [] };
    const pattern = record(input)?.pattern;
    const label = requestLabel(typeof pattern === "string" ? `Grep ${pattern}` : undefined);
    const o = transformText(tr.content, state, cfg, store, sig, holdout, undefined, { label, search: true });
    if (o.text === undefined) return { outcomes: [o] };
    return { output: { ...tr, content: o.text, numLines: o.text.split("\n").length }, outcomes: [o] };
  }

  return { outcomes: [] };
}

/** The hook's stdout for one Claude Code event, or undefined for nothing. Never throws. */
export function handleClaudeRuntimeEvent(raw: string, opts: RuntimeHookOptions): string | undefined {
  const env = opts.env ?? process.env;
  const cfg = runtimeConfig(env);
  if (!cfg.enabled) return undefined;
  const event = claudeCodeAdapter.readEvent(raw);
  if (!event) return undefined;
  const p = event.payload as Record<string, unknown>;
  // A subagent's reads are not in the main agent's context, nor the reverse:
  // each keeps its own memo.
  const agent = p.agent_id == null ? "" : `/${String(p.agent_id)}`;
  const file = runtimeStatePath(opts.host, event.sessionId === undefined ? undefined : `${event.sessionId}${agent}`, env);
  const name = event.event;

  if (name === "PreCompact" || name === "PostCompact" || (name === "SessionStart" && RESET_SOURCES.has(String(p.source)))) {
    saveRuntimeState(file, forgetContext(loadRuntimeState(file)));
    appendHookLog(env.IX_HOOK_LOG, { ts: new Date().toISOString(), hook: "runtime", event: name, path: "reset" });
    return undefined;
  }
  if (name !== "PostToolUse" || !event.toolName) return undefined;

  const started = Date.now();
  const state = loadRuntimeState(file);
  state.n++;
  const store: Store = opts.store ?? { save: (text: string) => { const id = saveOriginal(text, env); return id === undefined ? undefined : originalPointer(id, env); } };
  const holdout = armFor(event.sessionId, cfg.holdout) === "holdout";
  const sig = requestSignature(event.toolName, p.tool_input);

  let answer: ToolAnswer;
  const tr = record(p.tool_response);
  if (asksAgain(state, sig)) {
    // The model asked again right after a stub: it wants the full text. What
    // Claude Code cut to a file was not seen, whatever was asked.
    state.lastStub = undefined;
    if (!claudeCutOutput(event.toolName, tr)) {
      // Labelled as the first answer would have been, so later stubs name this output the same way.
      const input = record(p.tool_input);
      const readFile = record(tr?.file);
      const label = typeof input?.command === "string" ? requestLabel(input.command)
        : event.toolName === "Read" && readFile ? readLabel(readFile, input)
          : event.toolName === "Grep" && typeof input?.pattern === "string" ? requestLabel(`Grep ${input.pattern}`) : undefined;
      const outputs: Array<[unknown, string | undefined]> = [
        [tr?.stdout, label], [tr?.stderr, label && `${label} (stderr)`], [tr?.content, label], [readFile?.content, label],
      ];
      for (const [v, l] of outputs) if (typeof v === "string" && v !== "") rememberText(state, v, undefined, l);
    }
    answer = { outcomes: [] };
  } else {
    answer = answerClaudeTool(event.toolName, p.tool_input, p.tool_response, state, cfg, store, holdout);
  }
  saveRuntimeState(file, state);

  const bytesIn = answer.outcomes.reduce((n, o) => n + o.bytesIn, 0);
  const bytesOut = answer.outcomes.reduce((n, o) => n + (o.text !== undefined || holdout ? o.bytesOut : o.bytesIn), 0);
  appendHookLog(env.IX_HOOK_LOG, {
    ts: new Date().toISOString(), hook: "runtime", tool: event.toolName, arm: holdout ? "holdout" : "runtime",
    kinds: answer.outcomes.map((o) => o.kind).filter(Boolean), bytesIn, bytesOut, ms: Date.now() - started,
  });
  if (!answer.output) return undefined;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: answer.output } });
}

/** A shell word for `s`: single-quoted, with embedded quotes closed and escaped. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** The part of a rewritten command that marks it as already running through `ix x`. */
const EXEC_MARK = " x --session ";

/**
 * Commands that run until stopped or wait for a person: servers, watchers,
 * followers, REPLs and prompts. `ix x` answers a command once it ends, so
 * these are never wrapped -- their output matters while they run. (A command
 * missed here is still streamed after IX_RT_STREAM_AFTER_MS.)
 */
const LONG_RUNNING = new RegExp([
  String.raw`\b(?:tail|journalctl)\b[^|;&]*\s(?:-[a-zA-Z]*[fF][a-zA-Z]*\b|--follow\b)`,
  String.raw`\blogs\b[^|;&]*\s(?:-[a-zA-Z]*f[a-zA-Z]*\b|--follow\b)`,
  String.raw`\b(?:watch|nodemon|entr|tsc\s+-w|tsc\s+--watch)\b`,
  String.raw`(?:^|\s)--watch\b`,
  String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|watch|preview)\b`,
  String.raw`\b(?:vite|next\s+dev|nuxt\s+dev|webpack\s+serve|ng\s+serve|rails\s+s(?:erver)?|flask\s+run|uvicorn|gunicorn|http-server|serve)\b`,
  String.raw`\bpython3?\s+-m\s+http\.server\b|\bmanage\.py\s+runserver\b`,
  String.raw`\b(?:docker|podman)(?:\s+compose|-compose)?\s+(?:up|run|attach|exec\s+-it)\b(?![^|;&]*\s-d\b)`,
  String.raw`\bkubectl\s+(?:port-forward|attach|exec\s+-it|proxy)\b|\bkubectl\s+get\b[^|;&]*\s(?:-w|--watch)\b`,
  String.raw`\b(?:ssh|telnet|nc|psql|mysql|redis-cli|mongosh|sqlite3|node|python3?|irb|sbt|ghci)\s*$`,
  String.raw`\bsleep\s+(?:infinity|\d{3,})\b|\bwhile\s+(?:true|:)\b`,
].join("|"));

/** Whether `command` runs until stopped or waits for input. */
export function isLongRunning(command: string): boolean {
  return LONG_RUNNING.test(command);
}

/**
 * Codex: it cannot replace a tool's output from a hook, but PreToolUse can
 * rewrite the command, so the command is rewritten to run through `ix x`,
 * which prints the runtime's answer and keeps the command's exit status.
 *
 * Codex applies a rewrite only together with `permissionDecision: "allow"`,
 * which also approves the call. So a command is rewritten only when Codex is
 * running with approvals off (`permission_mode: bypassPermissions`, as in
 * `codex exec` and sandboxed automation): there the allow changes nothing. In
 * any other mode the command runs as it was, and the user's approvals stay
 * exactly as they were. Not on Windows, where Codex runs PowerShell.
 */
export function handleCodexRuntimeEvent(
  raw: string, opts: RuntimeHookOptions & { ixCommand?: string[]; platform?: NodeJS.Platform },
): string | undefined {
  const env = opts.env ?? process.env;
  const cfg = runtimeConfig(env);
  if (!cfg.enabled) return undefined;
  let p: Record<string, unknown>;
  try { p = JSON.parse(raw) as Record<string, unknown>; } catch { return undefined; }
  if (!p || typeof p !== "object") return undefined;
  const name = typeof p.hook_event_name === "string" ? p.hook_event_name : undefined;
  const sessionId = p.session_id == null ? undefined : String(p.session_id);

  if (name === "PreCompact" || name === "PostCompact" || (name === "SessionStart" && RESET_SOURCES.has(String(p.source)))) {
    const file = runtimeStatePath("codex", sessionId, env);
    saveRuntimeState(file, forgetContext(loadRuntimeState(file)));
    return undefined;
  }
  if (name !== "PreToolUse" || p.tool_name !== "Bash") return undefined;
  const command = record(p.tool_input)?.command;
  if (typeof command !== "string" || command.trim() === "" || command.includes(EXEC_MARK)) return undefined;
  if (p.permission_mode !== "bypassPermissions") return undefined;
  if (isShowCommand(command)) return undefined;
  if (isLongRunning(command)) return undefined;
  // `ix x` runs a POSIX shell's `-c`; Codex on Windows runs PowerShell.
  if ((opts.platform ?? process.platform) === "win32") return undefined;

  const ix = opts.ixCommand ?? [process.execPath, process.argv[1]];
  const rewritten = [...ix.map(shellQuote), "x", "--session", shellQuote(sessionId ?? ""), "--", shellQuote(command)].join(" ");
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: rewritten } },
  });
}

/** `--host <name>`: claude or codex. */
export function parseRuntimeArgs(argv: string[]): RuntimeHookOptions {
  let host = "claude";
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s, 2);
    if (flag === "--host") host = inline ?? argv[++i] ?? host;
  }
  return { host };
}

export async function runRuntimeHookProcess(opts: RuntimeHookOptions): Promise<void> {
  await runHookMain(async (raw, left) => {
    const handle = opts.host === "claude" ? handleClaudeRuntimeEvent : opts.host === "codex" ? handleCodexRuntimeEvent : undefined;
    if (!handle) return undefined;
    return withDeadline(Promise.resolve().then(() => handle(raw, opts)), left);
  });
}
