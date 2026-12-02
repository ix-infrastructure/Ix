// Copyright 2026 Ix Infrastructure Inc.

import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { runtimeConfig, armFor } from "./config.js";
import { asksAgain, CODEX_VISIBLE_BYTES, isSearchCommand, isShowCommand, rememberText, requestLabel, requestSignature, transformText } from "./engine.js";
import type { Store } from "./engine.js";
import { loadRuntimeState, runtimeStatePath, saveRuntimeState } from "./state.js";
import { originalPointer, saveOriginal } from "./store.js";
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
/** After a forwarded signal, how long the command gets to print and exit before its partial output is printed. */
const SIGNAL_GRACE_MS = 1000;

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

/** The exit status a shell reports for a process killed by `signal`. */
export function signalStatus(signal: NodeJS.Signals): number {
  return 128 + (osConstants.signals[signal] ?? 1);
}

export interface RunHandle {
  done: Promise<Captured>;
  /** Forward a signal to the command. */
  kill(signal: NodeJS.Signals): void;
  /** What the command has printed so far. */
  partial(): string;
  /** Whether the command has already exited. */
  exited(): boolean;
  /**
   * Stop capturing: what was captured so far is returned, and every later
   * chunk goes to `sink` as it arrives instead.
   */
  follow(sink: (chunk: Buffer) => void): string;
}

export function startCaptured(command: string, shell: string, env: NodeJS.ProcessEnv): RunHandle {
  const chunks: Buffer[] = [];
  let size = 0;
  let dropped = 0;
  // Running a caller-supplied command is what `ix x` is for: like `sh -c`,
  // its argument is the command, run as the same user who ran `ix x`. The
  // Codex hook writes that command from the agent's own tool call.
  const child = spawn(shell, ["-c", command], { stdio: ["inherit", "pipe", "pipe"], env });
  let sink: ((chunk: Buffer) => void) | undefined;
  const take = (c: Buffer) => {
    if (sink) { sink(c); return; }
    // Past the limit, nothing more is kept: no gap in the middle of the output.
    if (dropped === 0 && size + c.length <= MAX_CAPTURE) { chunks.push(c); size += c.length; } else dropped += c.length;
  };
  const text = () => {
    let output = Buffer.concat(chunks).toString("utf-8");
    if (dropped > 0) output += `\n[ix: the last ${dropped} bytes of output were not captured]\n`;
    return output;
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  const done = new Promise<Captured>((resolve) => {
    let finished = false;
    const finish = (status: number) => {
      if (finished) return;
      finished = true;
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ output: text(), status });
      }, DRAIN_MS);
    };
    child.on("error", (err) => { take(Buffer.from(`${shell}: ${err.message}\n`)); finish(127); });
    child.on("exit", (code, signal) => finish(code ?? (signal ? signalStatus(signal) : 1)));
    // The shell exiting is the end; trailing pipe data within DRAIN_MS is kept.
    child.stdout.on("close", () => { if (child.exitCode !== null) finish(child.exitCode); });
  });
  return {
    done,
    kill: (signal) => { try { child.kill(signal); } catch { /* already gone */ } },
    partial: text,
    exited: () => child.exitCode !== null || child.signalCode !== null,
    follow: (to) => { const head = text(); sink = to; return head; },
  };
}

export function runCaptured(command: string, shell: string, env: NodeJS.ProcessEnv): Promise<Captured> {
  return startCaptured(command, shell, env).done;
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
    const sig = requestSignature("Bash", opts.command);
    if (isShowCommand(opts.command) || asksAgain(state, sig)) {
      // The original the model asked for, or the same command again right
      // after a shortened answer: it gets the output whole.
      state.lastStub = undefined;
      rememberText(state, output, CODEX_VISIBLE_BYTES, requestLabel(opts.command));
      if (opts.session) saveRuntimeState(file, state);
      return output;
    }
    const holdout = armFor(opts.session, cfg.holdout) === "holdout";
    // Without a session there is nothing to dedup against: compaction only.
    const effective = opts.session ? cfg : { ...cfg, dedup: false, rereads: false };
    const o = transformText(output, state, effective, store ?? { save: (t: string) => { const id = saveOriginal(t, env); return id === undefined ? undefined : originalPointer(id, env); } }, sig, holdout,
      CODEX_VISIBLE_BYTES, { label: requestLabel(opts.command), search: isSearchCommand(opts.command) });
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

/**
 * How long `ix x` holds a command's output to answer it as a whole. A command
 * still running then -- a dev server, a watcher, a prompt waiting for input --
 * is streamed from there on, as it was printed, so whoever runs it sees it.
 * `IX_RT_STREAM_AFTER_MS`; 0 never streams.
 */
export function streamAfterMs(env: NodeJS.ProcessEnv): number {
  const v = env.IX_RT_STREAM_AFTER_MS;
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : 30_000;
}

export async function runExecProcess(opts: ExecOptions): Promise<void> {
  const env = opts.env ?? process.env;
  const run = startCaptured(opts.command, opts.shell ?? execShell(env), env);
  let exited = false;
  let printed = false;
  let streaming = false;
  const print = (text: string, status: number) => {
    if (printed) return;
    printed = true;
    // Streamed output is already out: only the status is left to give.
    if (streaming) process.stdout.write("", () => process.exit(status));
    else process.stdout.write(text, () => process.exit(status));
  };
  const after = streamAfterMs(env);
  const streamTimer = after > 0 ? setTimeout(() => {
    if (printed || exited || run.exited()) return;
    streaming = true;
    process.stdout.write(run.follow((chunk) => { process.stdout.write(chunk); }));
  }, after) : undefined;
  // Killed or interrupted (a timeout, a user): pass the signal on, give the
  // command a moment to finish what it prints on the way out, then print what
  // it printed, as it was. A signal after the command has exited changes
  // nothing: its own status and output stand.
  // A repeated signal (a second Ctrl-C, a supervisor's retry) while the first
  // is handled must not take the default action and lose the output. Once the
  // output is being written, though, a signal ends the process: a reader that
  // stopped reading would otherwise leave it blocked on the write for good.
  let signalled = false;
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => {
      if (printed) process.exit(signalStatus(signal));
      if (streaming) { run.kill(signal); return; }
      if (signalled || exited || run.exited()) return;
      signalled = true;
      run.kill(signal);
      const grace = setTimeout(() => print(run.partial(), signalStatus(signal)), SIGNAL_GRACE_MS);
      void run.done.then(({ output }) => { clearTimeout(grace); print(output, signalStatus(signal)); });
    });
  }
  const { output, status } = await run.done;
  exited = true;
  if (streamTimer) clearTimeout(streamTimer);
  if (printed) return;
  print(streaming ? "" : processExecOutput(output, opts), status);
}
