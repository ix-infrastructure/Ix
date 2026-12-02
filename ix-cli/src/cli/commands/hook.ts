// Copyright 2026 Ix Infrastructure Inc.

import type { Command } from "commander";
import { parseBudgetOption } from "../options.js";
import { DEFAULT_TOKEN_BUDGET } from "../around.js";
import { runAutoMapProcess } from "../hook/auto-map.js";
import { runHookProcess } from "../hook/entry.js";
import { runRuntimeHookProcess } from "../runtime/hook.js";

/**
 * `ix hook <agent-event>`: entry points an agent harness runs on its own
 * events. One subcommand per (harness, event), because each harness has its
 * own stdin and stdout contract; `claude-post-edit` is Claude Code's
 * PostToolUse for Edit / MultiEdit / Write. `auto-map` serves every host,
 * told apart by `--host`.
 */
export function registerHookCommand(program: Command): void {
  const hook = program
    .command("hook")
    .description("Entry points for agent hooks (Claude Code PostToolUse: claude-post-edit, runtime; any host: auto-map)");

  hook
    .command("claude-post-edit")
    .description("Claude Code PostToolUse hook: after an edit, tell the agent who depends on what it changed")
    .option("--graph-root <dir>", "Mapped workspace to query (default: the one containing the edited file)")
    .option("--worktree <dir>", "Checkout the agent edits (default: git root of the hook cwd); mapped to the same relative paths in --graph-root")
    .option("--budget <tokens>", "Token budget for the context it adds (~4 chars a token)", (v: string) => parseBudgetOption(v, String(DEFAULT_TOKEN_BUDGET)), DEFAULT_TOKEN_BUDGET)
    .addHelpText("after", `
Reads Claude Code's PostToolUse JSON on stdin and the working tree's diff
against HEAD, so an edit made through Bash counts as much as one made with
Edit or Write. Each edited symbol is reported once per session (state in
IX_HOOK_STATE_DIR, default <IX_HOME>/hook-state); a call that edited nothing new
prints nothing. Prints one JSON object,
{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"..."}},
naming the changed symbols' callers, importers that use them, and tests that
reach them -- or prints nothing. Always exits 0: a backend that is down, an
unmapped workspace, a file not in the graph or a non-code file all print
nothing. Gives up after IX_HOOK_TIMEOUT_MS (default 3000). IX_HOOK_DEBUG=1
says why on stderr; IX_HOOK_LOG=<file> appends one JSON line per call saying
what it did (no_changes, diff_unchanged, reported, silent, timeout;
tool-edit outside git) and why.

.claude/settings.json:
  {"hooks":{"PostToolUse":[{"matcher":"Edit|MultiEdit|Write|Bash",
    "hooks":[{"type":"command","command":"ix hook claude-post-edit"}]}]}}`)
    // Normally never reached: main.ts dispatches this invocation before the
    // CLI loads. Kept so the command is registered, documented and runnable
    // through the full CLI too.
    .action(async (opts: { graphRoot?: string; worktree?: string; budget: number }) => {
      await runHookProcess(opts);
    });

  hook
    .command("auto-map")
    .description("Guarded, debounced automatic map: refresh an already-mapped project's graph in the background")
    .option("--host <name>", "Whose hook payload is on stdin, for its field names: claude, cursor, gemini or codex", "claude")
    .option("--root <dir>", "Project directory to map from (default: the payload's, else the host's project variable, else the cwd)")
    .addHelpText("after", `
Reads the host's hook JSON on stdin for the project directory (Claude Code,
Gemini CLI, Codex: cwd; Cursor: workspace_roots) and starts at most one
detached \`ix map <root> --silent\` with IX_AUTO_MAP=1 for its git root, then
returns. Skips, in this order: a directory outside git, a git root that is
$HOME, a root tried within IX_MAP_DEBOUNCE_SECONDS (default 300; the stamp,
in IX_HOOK_STATE_DIR, default <IX_HOME>/hook-state, is written before the next
check), a root that is not a registered workspace with a completed graph
ingest (an automatic map never creates a workspace). When a map of the root
is already running it asks that map for one more pass instead. Prints nothing
and always exits 0; gives up after IX_HOOK_TIMEOUT_MS (default 3000), never
the map itself. IX_HOOK_DEBUG=1 says why on stderr; IX_HOOK_LOG=<file>
appends one JSON line per call.

Claude Code, .claude/settings.json:
  {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"ix hook auto-map --host claude"}]}]}}
Cursor, .cursor/hooks.json:
  {"version":1,"hooks":{"stop":[{"command":"ix hook auto-map --host cursor"}]}}
Gemini CLI, .gemini/settings.json:
  {"hooks":{"SessionEnd":[{"hooks":[{"type":"command","command":"ix hook auto-map --host gemini"}]}]}}
Codex, .codex/hooks.json:
  {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"ix hook auto-map --host codex"}]}]}}`)
    // Normally never reached: main.ts dispatches this before the CLI loads.
    .action(async (opts: { host?: string; root?: string }) => {
      await runAutoMapProcess(opts);
    });

  hook
    .command("runtime")
    .description("Token runtime: replace tool results with shorter, equally sufficient ones (dedup, compaction)")
    .option("--host <name>", "Whose hook payload is on stdin: claude or codex", "claude")
    .addHelpText("after", `
Reads the host's hook JSON on stdin. Claude Code: after Bash, Read and Grep it may hand
the model a shorter result in place of the tool's own, through
hookSpecificOutput.updatedToolOutput:

  - a slice of an earlier output collapses to one line naming its range;
  - an exact re-read of an unchanged file range becomes a one-line stub;
  - search output is grouped by file with counts, generated and vendored
    matches folded;
  - test and build logs keep every failure with its stack, the head and
    the summary (IX_RT_LONG=1 also cuts other very long output to its head,
    errors and tail; off by default, since such output is often a file the
    agent asked for in full).

Each replaced result names the original's file (<IX_HOME>/runtime/out) and
\`ix show <id>\`, which print it whole; asking for the same thing again right
after a shortened answer gets it in full. A run collapses only when it is
one contiguous slice of one earlier output, and its stub names that output's
step and line range, so a deletion or a cut shows as a gap between ranges.
Search results and output that reports a failure are never deduplicated. A result is
never made longer. On PreCompact, PostCompact and a compacted or cleared
SessionStart it forgets what the model was sent.

Switches: IX_RT=0 turns it off; IX_RT_DEDUP=0, IX_RT_REREADS=0 and
IX_RT_COMPACT=0 turn off one intervention; IX_RT_HOLDOUT=<0..1> (default 0.1)
is the share of sessions left untouched for measurement (their savings are
computed, not applied); IX_RT_MIN_RUN (default 8) is the shortest run of
known lines worth a stub. State per session in IX_HOOK_STATE_DIR (default
<IX_HOME>/hook-state); originals in <IX_HOME>/runtime/out for 7 days.
IX_HOOK_LOG=<file> appends one JSON line per call (arm, kinds, bytes in/out).
Prints nothing or one JSON object; always exits 0.

.claude/settings.json:
  {"hooks":{
    "PostToolUse":[{"matcher":"Bash|Read|Grep","hooks":[{"type":"command","command":"ix hook runtime --host claude"}]}],
    "PreCompact":[{"hooks":[{"type":"command","command":"ix hook runtime --host claude"}]}],
    "SessionStart":[{"matcher":"compact|clear","hooks":[{"type":"command","command":"ix hook runtime --host claude"}]}]}}

Codex cannot replace a tool's output from a hook, so on PreToolUse for Bash
it rewrites the command to run through \`ix x\` (same shell, cwd, environment
and exit status; output after the runtime). Codex applies a rewrite only with
permissionDecision "allow", which also approves the call, so the command is
rewritten only when Codex runs with approvals off (permission_mode
bypassPermissions, as in codex exec); otherwise it runs as it was. A
command already running through ix x, or an ix show, is never wrapped. Not on Windows, where Codex runs
PowerShell.

$CODEX_HOME/config.toml:
  [[hooks.PreToolUse]]
  matcher = "Bash"
  [[hooks.PreToolUse.hooks]]
  type = "command"
  command = "ix hook runtime --host codex"`)
    // Normally never reached: main.ts dispatches this before the CLI loads.
    .action(async (opts: { host: string }) => {
      await runRuntimeHookProcess(opts);
    });
}
