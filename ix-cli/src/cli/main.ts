#!/usr/bin/env node
// Copyright 2026 Ix Infrastructure Inc.

// The entry point, kept to what must happen before the CLI's own modules load.
// Static imports are evaluated before a module's body runs, so the steps
// below could not live in `run-cli.ts`: by the time its first line ran, the
// ~200 modules behind the command registry would already be loaded.

import * as nodeModule from "node:module";
import { lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runtime Node version guard. Runs before any command work so users on an
// unsupported Node get an actionable message instead of a cryptic "fetch
// failed" deep inside undici.
const MIN_NODE_MAJOR = 22;
{
  const current = process.versions.node;
  const major = parseInt(current.split(".")[0] ?? "0", 10);
  if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) {
    process.stderr.write(
      `Ix requires Node.js ${MIN_NODE_MAJOR} or newer. You are running v${current}.\n` +
      `Install a supported version from https://nodejs.org/ and re-run.\n`
    );
    process.exit(1);
  }
}

// V8's code cache for every module loaded from here on. Compiling the CLI's
// modules is most of its start-up: measured at ~40 ms of ~180 ms before the
// first request on a warm machine. Node >= 22.1 keys the cache by file content
// and Node version, so an upgrade can never run stale code, and keeps it in
// its default place under the OS temp directory, which the OS cleans: caches
// left behind by older Node versions do not pile up in Ix's own state.
// Node's own settings win, and then this calls nothing: NODE_COMPILE_CACHE has
// already been applied before this line runs, and NODE_DISABLE_COMPILE_CACHE
// (any value, as Node reads it) turns the cache off. Absent on 22.0: then a
// no-op. The default directory is shared by every user of the machine, so on a
// shared host another user may own it (mode 700) and Node cannot use it. Then
// the cache goes in a directory of this user's own next to it,
// `node-compile-cache-<uid>`, made private (0700). If that fails, or the
// directory is not private to this user, the CLI runs without one: it only
// costs speed.
try {
  const { enableCompileCache, constants } = nodeModule as {
    enableCompileCache?: (dir?: string) => { status?: number } | undefined;
    constants?: { compileCacheStatus?: { FAILED?: number } };
  };
  if (enableCompileCache && process.env.NODE_COMPILE_CACHE === undefined && process.env.NODE_DISABLE_COMPILE_CACHE === undefined) {
    const result = enableCompileCache();
    const failed = constants?.compileCacheStatus?.FAILED;
    const uid = process.getuid?.();
    if (failed !== undefined && result?.status === failed && uid !== undefined) {
      // The OS temp dir is writable by every user, so another one could make
      // this directory first, or a symlink in its place, and own the code V8
      // loads from it. It is used only when it is a real directory this user
      // owns that nobody else can read or write.
      const dir = join(tmpdir(), `node-compile-cache-${uid}`);
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const st = lstatSync(dir);
      if (st.isDirectory() && !st.isSymbolicLink() && st.uid === uid && (st.mode & 0o077) === 0) {
        enableCompileCache(dir);
      }
    }
  }
} catch {
  // A cache that cannot be opened only costs speed.
}

// Everything but the hooks goes straight to the CLI (`run-cli.ts`). An agent
// harness runs `ix hook <subcommand>` on its own events -- claude-post-edit
// after every hooked tool call, every Bash command included -- and a hook
// almost always has nothing to say. Loading the CLI's command tree costs
// ~140 ms before a single line of it runs; claude-post-edit's "nothing
// changed" answer costs a git call. So every subcommand in the one list in
// `hook/subcommands.ts` is dispatched here, before that tree is loaded, and
// loads the code it needs itself. `--help`, `ix hook` alone and an unknown
// subcommand still go through the CLI, where the commands are documented.
const args = process.argv.slice(2);
// `ix __map-refresh <root>` is the detached background map refresh a region
// view starts (`map-freshness.ts`); it is not a command anyone types, so it
// skips the command tree too. It exits when done, whatever is left pending.
if (args[0] === "__map-refresh" && args[1] !== undefined) {
  const { runBackgroundMapRefresh } = await import("./map-freshness.js");
  try { await runBackgroundMapRefresh(args[1]); } catch { /* recorded where it could be */ }
  process.exit(0);
} else if (args[0] === "x" && args.includes("--") && !(args[1] === "-h" || args[1] === "--help")) {
  // `ix x -- <command>` is the command a Codex hook rewrote to run through the
  // token runtime (`runtime/exec.ts`): it runs on every shell call of such a
  // session, so it skips the command tree like the hooks do.
  const { parseExecArgs, runExecProcess } = await import("./runtime/exec.js");
  const opts = parseExecArgs(args.slice(1));
  if (opts) await runExecProcess(opts);
  else await import("./run-cli.js");
} else if (args[0] === "hook" && args[1] !== undefined && !args.some((a) => a === "-h" || a === "--help")) {
  const { hookSubcommand } = await import("./hook/subcommands.js");
  const run = hookSubcommand(args[1]);
  if (run) await run(args.slice(2));
  else await import("./run-cli.js");
} else if (!(args[0] === "capabilities" && (await import("./capabilities.js")).runFastCapabilities(args.slice(1)))) {
  // `ix capabilities --format <fmt>` is the probe plugins run before anything
  // else, so it is answered above without the command tree, the config file or
  // Ix Pro (which it only resolves). Any other shape of it -- no `--format`,
  // `--help`, an unknown flag -- printed nothing there and comes here.
  //
  // One command for `ix mcp`'s child-process runner: phrase its hints for the
  // MCP session that asked, with the tools that session was offered.
  if (process.env.IX_MCP_CHILD === "1") {
    const [{ setProcessCaller }, { callerFromChildEnv }] = await Promise.all([
      import("./next-step.js"),
      import("../mcp/hints.js"),
    ]);
    setProcessCaller(callerFromChildEnv(process.env));
  }
  await import("./run-cli.js");
}
