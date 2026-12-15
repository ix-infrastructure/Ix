// Copyright 2026 Ix Infrastructure Inc.

import type { Command } from "commander";
import { parseExecArgs, runExecProcess } from "../runtime/exec.js";

/**
 * `ix x -- <command>`: run a shell command through the token runtime. A Codex
 * PreToolUse hook (`ix hook runtime --host codex`) rewrites the agent's
 * commands to this; `main.ts` dispatches it before the command tree loads.
 * Registered here for `--help` and the full CLI.
 */
export function registerXCommand(program: Command): void {
  program
    .command("x", { hidden: true })
    .description("Run a shell command and print the Ix runtime's shortened output (Codex hook target)")
    .option("--session <id>", "Agent session whose memo the output is deduplicated against")
    .argument("<command...>", "The command, after --")
    .addHelpText("after", `
Runs <command> in $SHELL -c with the same cwd, environment and stdin, and
exits with its status. Prints stdout and stderr, merged as they arrived,
after the token runtime: lines already shown in the session collapse to a
stub, search and test output is compacted, and each change names
ix show <id>. Without --session it only compacts. IX_RT=0 prints the output
unchanged. Written by ix hook runtime --host codex; not usually typed.`)
    .action(async (words: string[], opts: { session?: string }) => {
      const parsed = parseExecArgs(["--session", opts.session ?? "", "--", ...words]);
      if (parsed) await runExecProcess(parsed);
    });
}
