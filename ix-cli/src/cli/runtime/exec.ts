// Copyright 2026 Ix Infrastructure Inc.

import { spawn } from "node:child_process";
import { runtimeConfig, armFor } from "./config.js";
import { requestSignature, transformText } from "./engine.js";
import type { Store } from "./engine.js";
import { loadRuntimeState, runtimeStatePath, saveRuntimeState } from "./state.js";
import { saveOriginal } from "./store.js";
import { appendHookLog } from "../hook/entry.js";

/**
 * `ix x --session <id> -- <command>`: run a shell command and print what the
 * token runtime makes of its output. This is the Codex half of the runtime.
 * Codex cannot replace a tool's output from a hook, but its PreToolUse hook
 * can rewrite the command (`ix hook runtime --host codex`), so the command is
 * rewritten to run through here.
 *
 * Transparent apart from the output: same shell, cwd, environment and stdin,
 * the child's exit status (128 + signal for a signal) as its own, stdout and
 * stderr merged in arrival order as Codex shows them. It returns when the
 * shell exits, not when the last pipe closes, so a background job the
 * command starts cannot hold it open. Fails open: if the runtime cannot
 * process the output, the output is printed as it was.
 */

export interface ExecOptions {
  session?: string;
  command: string;
  shell?: string;
  env?: NodeJS.ProcessEnv;
}

/** Bytes kept in memory; past this the rest is counted, not kept. */
const MAX_CAPTURE = 64 * 1024 * 1024;
/** How long to keep reading after the shell exits, for output already in flight. */
const DRAIN_MS = 200;

export function parseExecArgs(argv: string[]): ExecOptions | undefined {
  let session: string | undefined;
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { i++; break; }
    const [flag, inline] = a.split(/=(.*)/s, 2);
    if (flag === "--session") session = inline ?? argv[++i];
    else return undefined;
  }
  const command = argv.slice(i).join(" ");
  return command.trim() === "" ? undefined : { session: session || undefined, command };
}

/** The shell to run the command in: the user's, as Codex runs it. */
export function execShell(env: NodeJS.ProcessEnv = process.env): string {
  return env.SHELL && env.SHELL.trim() !== "" ? env.SHELL : "/bin/sh";
}

export interface Captured { output: string; status: number }

export function runCaptured(command: string, shell: string, env: NodeJS.ProcessEnv): Promise<Captured> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let dropped = 0;
    // Running a caller-supplied command is what `ix x` is for: like `sh -c`,
    // its argument is the command, run as the same user who ran `ix x`. The
    // Codex hook writes that command from the agent's own tool call.
    const child = spawn(shell, ["-c", command], { stdio: ["inherit", "pipe", "pipe"], env });
    const take = (c: Buffer) => {
      if (size + c.length <= MAX_CAPTURE) { chunks.push(c); size += c.length; } else dropped += c.length;
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    let finished = false;
    const finish = (status: number) => {
      if (finished) return;
      finished = true;
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        let output = Buffer.concat(chunks).toString("utf-8");
        if (dropped > 0) output += `\n[ix: ${dropped} more bytes of output not captured]\n`;
        resolve({ output, status });
      }, DRAIN_MS);
    };
    child.on("error", (err) => { take(Buffer.from(`${shell}: ${err.message}\n`)); finish(127); });
    child.on("exit", (code, signal) => {
      const sigNo = signal ? (({ SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 1) : 0;
      finish(code ?? 128 + sigNo);
    });
    // The shell exiting is the end; trailing pipe data within DRAIN_MS is kept.
    child.stdout.on("close", () => { if (child.exitCode !== null) finish(child.exitCode); });
  });
}

/** What to print for `output`: the runtime's answer, or the output itself. Never throws. */
export function processExecOutput(output: string, opts: ExecOptions, store?: Store): string {
  try {
    const env = opts.env ?? process.env;
    const cfg = runtimeConfig(env);
    if (!cfg.enabled || output === "") return output;
    const file = runtimeStatePath("codex", opts.session, env);
    const state = loadRuntimeState(file);
    state.n++;
    const holdout = armFor(opts.session, cfg.holdout) === "holdout";
    // Without a session there is nothing to dedup against: compaction only.
    const effective = opts.session ? cfg : { ...cfg, dedup: false, rereads: false };
    const o = transformText(output, state, effective, store ?? { save: (t: string) => saveOriginal(t, env) },
      requestSignature("Bash", opts.command), holdout);
    if (opts.session) saveRuntimeState(file, state);
    appendHookLog(env.IX_HOOK_LOG, {
      ts: new Date().toISOString(), hook: "runtime", host: "codex", tool: "Bash", arm: holdout ? "holdout" : "runtime",
      kinds: o.kind ? [o.kind] : [], bytesIn: o.bytesIn, bytesOut: o.text !== undefined || holdout ? o.bytesOut : o.bytesIn,
    });
    return o.text ?? output;
  } catch {
    return output;
  }
}

export async function runExecProcess(opts: ExecOptions): Promise<void> {
  const env = opts.env ?? process.env;
  const { output, status } = await runCaptured(opts.command, opts.shell ?? execShell(env), env);
  const text = processExecOutput(output, opts);
  process.stdout.write(text, () => process.exit(status));
}
