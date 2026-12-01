// Copyright 2026 Ix Infrastructure Inc.

import { appendHookLog } from "../hook/entry.js";
import { claudeCodeAdapter } from "../hook/hosts/claude.js";
import { runHookMain, withDeadline } from "../hook/io.js";
import { armFor, runtimeConfig } from "./config.js";
import type { RuntimeConfig } from "./config.js";
import { asksAgain, rememberText, requestSignature, transformRead, transformText } from "./engine.js";
import type { Store, TextOutcome } from "./engine.js";
import { forgetContext, loadRuntimeState, runtimeStatePath, saveRuntimeState } from "./state.js";
import type { RuntimeState } from "./state.js";
import { saveOriginal } from "./store.js";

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

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}

interface ToolAnswer { output?: Record<string, unknown>; outcomes: TextOutcome[] }

/** The replacement for a Claude Code tool result, or no output when it goes through as it is. */
export function answerClaudeTool(
  tool: string, input: unknown, response: unknown, state: RuntimeState, cfg: RuntimeConfig, store: Store, holdout: boolean,
): ToolAnswer {
  const tr = record(response);
  if (!tr) return { outcomes: [] };
  const sig = requestSignature(tool, input);

  if (tool === "Bash") {
    const outcomes: TextOutcome[] = [];
    const next: Record<string, unknown> = { ...tr };
    let changed = false;
    for (const field of ["stdout", "stderr"] as const) {
      const text = tr[field];
      if (typeof text !== "string" || text === "") continue;
      const o = transformText(text, state, cfg, store, sig, holdout);
      outcomes.push(o);
      if (o.text !== undefined) { next[field] = o.text; changed = true; }
    }
    return { output: changed ? next : undefined, outcomes };
  }

  if (tool === "Read") {
    const file = record(tr.file);
    if (tr.type !== "text" || !file || typeof file.content !== "string") return { outcomes: [] };
    const key = `${String(file.filePath)}|${String(file.startLine)}|${String(file.numLines)}`;
    const o = transformRead(key, file.content, state, cfg, store, sig, holdout);
    if (o.text === undefined) return { outcomes: [o] };
    return { output: { ...tr, file: { ...file, content: o.text, numLines: 1 } }, outcomes: [o] };
  }

  if (tool === "Grep") {
    if (typeof tr.content !== "string" || tr.content === "") return { outcomes: [] };
    const o = transformText(tr.content, state, cfg, store, sig, holdout);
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
  const file = runtimeStatePath(opts.host, event.sessionId, env);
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
  const store: Store = opts.store ?? { save: (text: string) => saveOriginal(text, env) };
  const holdout = armFor(event.sessionId, cfg.holdout) === "holdout";
  const sig = requestSignature(event.toolName, p.tool_input);

  let answer: ToolAnswer;
  if (asksAgain(state, sig)) {
    // The model asked again right after a stub: it wants the full text.
    state.lastStub = undefined;
    const tr = record(p.tool_response);
    for (const v of [tr?.stdout, tr?.stderr, tr?.content, record(tr?.file)?.content]) {
      if (typeof v === "string") rememberText(state, v);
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

/** `--host <name>`; only `claude` is served so far. */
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
    if (opts.host !== "claude") return undefined;
    return withDeadline(Promise.resolve().then(() => handleClaudeRuntimeEvent(raw, opts)), left);
  });
}
