// Copyright 2026 Ix Infrastructure Inc.

import * as fs from "node:fs";
import * as path from "node:path";
import { compactTestOutput } from "../test-output/compact.js";
import { testRunner } from "../test-output/detect.js";
import { appendHookLog } from "./entry.js";
import { claudeUpdatedToolOutput } from "./hosts/claude.js";
import { idString, parseObject, record, str } from "./hosts/fields.js";
import { runHookMain } from "./io.js";
import { fingerprint, hookStateDir, STATE_MAX_AGE_MS } from "./session.js";

/**
 * `ix hook claude-test-output`: Claude Code PostToolUse on Bash. When the
 * command was a test run and its output is long, the model gets the failing
 * tests' names, messages and project frames plus the runner's summary instead
 * of the whole log; the whole log is saved and named on the last line, so
 * nothing is out of reach. Everything else -- not a test run, short output,
 * output the compaction would barely shorten, any error -- prints nothing and
 * the original output stands.
 *
 * Runs on every Bash call, so the common answer ("not a test run") is a JSON
 * parse and a look at the command's first words: node builtins and this
 * folder's small modules, never the CLI.
 */

/** Output at most this long is left alone. */
export const DEFAULT_MIN_CHARS = 4000;
/** The compacted output must be at most this share of the original. */
export const MAX_KEPT_SHARE = 0.7;

export interface TestOutputDeps {
  /** Where test logs go: `<hook state dir>/test-logs`. */
  logRoot?: string;
  now?: () => number;
  debug?: (msg: string) => void;
}

function minChars(env: NodeJS.ProcessEnv): number {
  const n = Number(env.IX_TEST_OUTPUT_MIN_CHARS);
  return Number.isFinite(n) && n >= 0 && env.IX_TEST_OUTPUT_MIN_CHARS !== "" ? n : DEFAULT_MIN_CHARS;
}

/** `<hook state dir>/test-logs`, where full test logs are kept. */
export function testLogRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(hookStateDir(env), "test-logs");
}

/**
 * Save `text` as the session's next log, `<root>/<session key>/<n>.log`,
 * readable by its owner only. Undefined when it cannot be saved: then the
 * output is not compacted, because the pointer would name nothing.
 */
export function saveTestLog(root: string, sessionId: string | undefined, text: string, now = Date.now()): string | undefined {
  try {
    const dir = path.join(root, fingerprint(sessionId ?? "no-session").slice(0, 24));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let n = fs.readdirSync(dir).filter((f) => f.endsWith(".log")).length + 1;
    for (let attempt = 0; attempt < 20; attempt++, n++) {
      const file = path.join(dir, `${n}.log`);
      let fd: number;
      try {
        // `wx`: never through a link someone left at the name, never over a log.
        fd = fs.openSync(file, "wx", 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
        return undefined;
      }
      try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
      pruneTestLogs(root, now);
      return file;
    }
  } catch { /* fall through: no log, no compaction */ }
  return undefined;
}

/**
 * Logs go the way of the hook's state files: dropped a week after they were
 * written, with any session folder left empty.
 */
export function pruneTestLogs(root: string, now = Date.now()): void {
  let sessions: string[];
  try { sessions = fs.readdirSync(root); } catch { return; }
  for (const session of sessions) {
    const dir = path.join(root, session);
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { continue; }
    let left = names.length;
    for (const name of names) {
      if (!name.endsWith(".log")) continue;
      const file = path.join(dir, name);
      try {
        if (now - fs.lstatSync(file).mtimeMs > STATE_MAX_AGE_MS) { fs.unlinkSync(file); left--; }
      } catch { /* gone already, or not ours */ }
    }
    if (left === 0) { try { fs.rmdirSync(dir); } catch { /* not empty after all */ } }
  }
}

/** The hook's stdout for one PostToolUse payload; undefined prints nothing. Never throws. */
export function runTestOutputHook(raw: string, env: NodeJS.ProcessEnv = process.env, deps: TestOutputDeps = {}): string | undefined {
  const debug = deps.debug ?? (() => {});
  const logFile = env.IX_HOOK_LOG || undefined;
  const entry: Record<string, unknown> = { ts: new Date((deps.now ?? Date.now)()).toISOString(), hook: "claude-test-output" };
  try {
    if (env.IX_TEST_OUTPUT === "off") { debug("IX_TEST_OUTPUT=off"); return undefined; }
    const p = parseObject(raw);
    if (!p || Array.isArray(p)) { debug("stdin is not a Claude Code hook payload"); return undefined; }
    if (p.tool_name !== "Bash") return undefined;
    if (p.hook_event_name !== undefined && p.hook_event_name !== "PostToolUse") return undefined;
    const command = str(record(p.tool_input)?.command);
    const runner = command === undefined ? undefined : testRunner(command);
    if (!runner) { debug("not a test command"); return undefined; }
    entry.runner = runner;
    const response = record(p.tool_response);
    if (!response || response.isImage === true) { entry.path = "no_output"; return undefined; }
    const stdout = str(response.stdout) ?? "";
    const stderr = str(response.stderr) ?? "";
    const text = stdout && stderr ? `${stdout}\n${stderr}` : stdout || stderr;
    entry.chars = text.length;
    if (text.length <= minChars(env)) { entry.path = "short"; debug(`output is ${text.length} chars`); return undefined; }

    const root = deps.logRoot ?? testLogRoot(env);
    const logPath = saveTestLog(root, idString(p.session_id), text, (deps.now ?? Date.now)());
    if (!logPath) { entry.path = "no_log"; debug("could not save the full log"); return undefined; }
    const cwd = str(p.cwd);
    const compacted = compactTestOutput(text, runner, { logPath, root: cwd && path.isAbsolute(cwd) ? cwd : undefined });
    entry.compacted = compacted.length;
    if (compacted.length > text.length * MAX_KEPT_SHARE) {
      entry.path = "no_savings";
      debug(`compacted to ${compacted.length} of ${text.length} chars: not worth it`);
      try { fs.unlinkSync(logPath); } catch { /* pruned later */ }
      return undefined;
    }
    entry.path = "compacted";
    return claudeUpdatedToolOutput({
      stdout: compacted,
      stderr: "",
      interrupted: response.interrupted === true,
      isImage: false,
    });
  } catch (err) {
    entry.path = "error";
    debug(`failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  } finally {
    if (entry.runner !== undefined) appendHookLog(logFile, entry);
  }
}

/** The whole process: read stdin, answer, print, exit 0 ({@link runHookMain}). */
export async function runTestOutputProcess(): Promise<void> {
  await runHookMain(async (raw, _left, debug) => runTestOutputHook(raw, process.env, { debug }));
}
