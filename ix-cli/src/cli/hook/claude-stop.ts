// Copyright 2026 Ix Infrastructure Inc.

import * as path from "node:path";
import { claudeCodeAdapter } from "./hosts/claude.js";
import { runHookMain, withDeadline } from "./io.js";
import { appendHookLog, type EntryDeps } from "./entry.js";
import { fingerprint, gitDiffHead, gitTopLevel, loadState, parseUnifiedDiff, saveState, statePath, type HookState } from "./session.js";
import type { HookOptions } from "./claude-post-edit.js";

/**
 * `ix hook claude-stop`: Claude Code's Stop hook. Before the agent hands in
 * its work, re-check every change in the working tree's diff -- whatever the
 * post-edit hook already said, or never saw -- and, when an interface change
 * still has call sites the agent has not touched and the graph is confident
 * of, keep the agent going one more turn with the list.
 *
 * The same rules as the post-edit hook's default mode (removed, renamed,
 * signature and declaration changes; same file or edge confidence at least
 * `IX_HOOK_MIN_CONFIDENCE`; sites on lines the diff wrote left out), and the
 * same silence: anything it is not sure of, any failure and a missed deadline
 * print nothing. It never blocks twice on the same unresolved set, and at
 * most {@link MAX_STOP_BLOCKS} times a session, so an agent that has seen the
 * list and chose to stop is let go.
 *
 * Like `entry.ts`, this loads only node's builtins and one git process until
 * there is a diff to check; the graph code comes after.
 */

/**
 * `block` (the default): keep the agent going with the list as the block
 * reason; `context`: hand it the list as Stop context, which Claude Code also
 * answers with one more turn; `off`: never run.
 */
export type StopMode = "block" | "context" | "off";

export function stopMode(env: NodeJS.ProcessEnv = process.env): StopMode {
  const v = env.IX_STOP_MODE?.trim().toLowerCase();
  return v === "context" || v === "off" ? v : "block";
}

/** Times a session can be kept going. Claude Code itself overrides a Stop hook that blocks many times in a row. */
export const MAX_STOP_BLOCKS = 2;

/** One run's answer, and the state to save if it is printed. */
interface StopAnswer {
  output?: string;
  /** The state to save once the answer is known to be printed: undefined saves nothing. */
  next?: HookState;
  stateFile?: string;
}

/**
 * The hook's answer, with no deadline: what to print (undefined: nothing),
 * after saving what it raised. Never throws.
 */
export async function runStopHook(raw: string, opts: HookOptions = {}, deps: EntryDeps = {}): Promise<string | undefined> {
  const answer = await answerLogged(raw, opts, deps);
  commit(answer);
  return answer.output;
}

/**
 * The hook's answer, or undefined once `ms` have passed. A late answer is
 * neither printed nor remembered: a block the agent never saw must not count
 * against the session's two.
 */
export async function stopAnswerWithin(raw: string, opts: HookOptions, ms: number, deps: EntryDeps = {}): Promise<string | undefined> {
  const started = Date.now();
  let settled = false;
  const work = answerLogged(raw, opts, deps).finally(() => { settled = true; });
  const answer = await withDeadline(work, ms);
  if (!settled || answer === undefined) {
    deps.debug?.(`no answer within ${ms} ms`);
    appendHookLog((opts.env ?? process.env).IX_HOOK_LOG || undefined, {
      ts: new Date(started).toISOString(), hook: "claude-stop", path: "timeout", ms: Date.now() - started, chars: 0, notes: [],
    });
    return undefined;
  }
  commit(answer);
  return answer.output;
}

function commit(answer: StopAnswer): void {
  if (answer.next && answer.stateFile) saveState(answer.stateFile, answer.next);
}

async function answerLogged(raw: string, opts: HookOptions, deps: EntryDeps): Promise<StopAnswer> {
  const env = opts.env ?? process.env;
  const logFile = env.IX_HOOK_LOG || undefined;
  const started = Date.now();
  const notes: string[] = [];
  const record: Record<string, unknown> = { ts: new Date().toISOString(), hook: "claude-stop" };
  const outer = deps.debug;
  const debug = (m: string) => { if (logFile) notes.push(m); outer?.(m); };
  let answer: StopAnswer = {};
  try {
    answer = await answerStop(raw, opts, { ...deps, debug }, env, record, notes);
    return answer;
  } catch (err) {
    debug(`failed: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  } finally {
    if (logFile) appendHookLog(logFile, { ...record, ms: Date.now() - started, chars: answer.output?.length ?? 0, notes });
  }
}

async function answerStop(
  raw: string, opts: HookOptions, deps: EntryDeps, env: NodeJS.ProcessEnv,
  record: Record<string, unknown>, notes: string[],
): Promise<StopAnswer> {
  const debug = deps.debug ?? (() => {});
  const mode = stopMode(env);
  if (mode === "off") { record.path = "off"; debug("IX_STOP_MODE=off"); return {}; }
  const event = claudeCodeAdapter.readEvent(raw);
  if (!event) { debug("stdin is not a Claude Code hook payload"); return {}; }
  record.session = event.sessionId;
  // Claude is already going on because a Stop hook said so: let it stop.
  if ((event.payload as { stop_hook_active?: unknown }).stop_hook_active === true) {
    record.path = "stop_hook_active";
    debug("stop_hook_active");
    return {};
  }

  const base = event.cwd && path.isAbsolute(event.cwd) ? event.cwd : process.cwd();
  const worktree = path.resolve(opts.worktree ?? base);
  const repoRoot = (deps.gitTopLevel ?? gitTopLevel)(worktree);
  if (!repoRoot) { record.path = "no_git"; debug("not in a git repository"); return {}; }
  const diff = (deps.gitDiffHead ?? gitDiffHead)(repoRoot);
  if (!diff.trim()) { record.path = "no_changes"; debug("no tracked changes"); return {}; }

  const stateFile = statePath(event.sessionId, repoRoot, env);
  const state = loadState(stateFile);
  const raised = state.stop ?? { blocks: 0, fingerprints: [] };
  if (raised.blocks >= MAX_STOP_BLOCKS) { record.path = "block_cap"; debug(`already raised ${raised.blocks} times`); return {}; }

  const files = parseUnifiedDiff(diff);
  record.files = files.length;
  const heavy = await import("./claude-post-edit.js");
  const check = await heavy.checkBeforeStop({ repoRoot, files }, opts, deps);
  if (!check) { record.path = "silent"; return {}; }
  notes.push(...check.notes);
  record.symbols = check.symbols;
  record.sites = check.sites;
  // How many of these the post-edit hook had already shown: the rest only Stop caught.
  const told = new Set((state.pending ?? []).map((p) => p.key));
  record.seen_before = check.keys.filter((k) => told.has(k)).length;

  const fp = fingerprint(check.unresolved.join("\n"));
  if (raised.fingerprints.includes(fp)) { record.path = "already_raised"; debug("same unresolved set as before"); return {}; }

  const output = mode === "block"
    ? claudeCodeAdapter.writeStopBlock?.(check.text)
    : claudeCodeAdapter.writeContext("Stop", check.text);
  if (!output) return {};
  record.path = mode === "block" ? "blocked" : "context";
  record.rendered_tokens = check.renderedTokens;
  const next: HookState = { ...state, stop: { blocks: raised.blocks + 1, fingerprints: [...raised.fingerprints, fp] } };
  return { output, next, stateFile };
}

/**
 * The whole process: read stdin, answer within the deadline, print, exit 0
 * ({@link runHookMain}).
 */
export async function runStopProcess(opts: HookOptions): Promise<void> {
  await runHookMain((raw, left, debug) => stopAnswerWithin(raw, opts, left, { debug }));
}
