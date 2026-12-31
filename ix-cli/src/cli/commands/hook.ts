// Copyright 2026 Ix Infrastructure Inc.

import type { Command } from "commander";
import { parseBudgetOption } from "../options.js";
import { DEFAULT_TOKEN_BUDGET } from "../around.js";
import { runAutoMapProcess } from "../hook/auto-map.js";
import { runTestOutputProcess } from "../hook/claude-test-output.js";
import { runHookProcess } from "../hook/entry.js";
import { runStopProcess } from "../hook/claude-stop.js";

/**
 * `ix hook <agent-event>`: entry points an agent harness runs on its own
 * events. One subcommand per (harness, event), because each harness has its
 * own stdin and stdout contract; `claude-post-edit` is Claude Code's
 * PostToolUse for Edit / MultiEdit / Write, `claude-test-output` its
 * PostToolUse for Bash, `claude-stop` its Stop. `auto-map` serves every
 * host, told apart by `--host`.
 */
export function registerHookCommand(program: Command): void {
  const hook = program
    .command("hook")
    .description("Entry points for agent hooks (Claude Code PostToolUse: claude-post-edit, claude-test-output; Claude Code Stop: claude-stop; any host: auto-map)");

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
or nothing.

By default (IX_HOOK_REPORT=interface) it speaks only when an edit changed a
symbol's interface: removed or renamed it ("you removed \`x\`; 2 call sites
still use it"), changed its declaration header (was:/now: lines, then the
callers not edited since), or changed a type's declarations outside its
members (enum constants, interface members, fields; then its users). It does
not check whether a call still fits; a change that only adds an optional
parameter or changes a default value (TypeScript, JavaScript, Python) says so
and lists no plain calls. It lists only call sites in the same file or reached
by an edge whose confidence is at least IX_HOOK_MIN_CONFIDENCE (default 0.8),
and only those not yet edited this session (a call the working tree's diff
wrote in or next to; outside git, a file the edit tools wrote). Callers in
test files are counted, not listed. A body-only edit prints nothing, and so
does a degraded or empty graph. IX_HOOK_REPORT=all prints the older report on
every edited symbol: its callers, importers that use it, and tests that reach
it. Always exits 0: a backend that is down, an unmapped workspace, a file not
in the graph or a non-code file all print nothing. Gives up after
IX_HOOK_TIMEOUT_MS (default 3000). IX_HOOK_DEBUG=1 says why on stderr;
IX_HOOK_LOG=<file> appends one JSON line per call saying what it did
(no_changes, diff_unchanged, reported, silent, timeout; tool-edit outside git)
and why, with each classified symbol's change, the rows shown, and those left
out (below_bar, touched, body_only, compatible, tests).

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
    .command("claude-test-output")
    .description("Claude Code PostToolUse hook: shorten a long test run's output to its failures and summary")
    .addHelpText("after", `
Reads Claude Code's PostToolUse JSON for a Bash call on stdin. When the
command is a test run (vitest, jest, mocha, node --test, pytest, go test,
cargo test, Maven/Gradle/sbt with a test goal, npm/pnpm/yarn test scripts;
after any cd ... &&, variable assignments, npx or python -m) and its output
is longer than IX_TEST_OUTPUT_MIN_CHARS (default 4000), it saves the whole
output under IX_HOOK_STATE_DIR (default <IX_HOME>/hook-state)/test-logs
(mode 0600, dropped after a week) and prints
{"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedToolOutput":
{"stdout":"...","stderr":"","interrupted":<as run>,"isImage":false}}}: each
failing test's name, assertion or error message and the stack frames in the
project's own files (at most 10 failures, 5 frames each), the runner's
summary lines, and a last line naming the full log. Output it cannot shorten
by at least 30%, any other command and any error print nothing, so the
original output stands. Always exits 0. IX_TEST_OUTPUT=off turns it off.
IX_HOOK_DEBUG=1 says why on stderr; IX_HOOK_LOG=<file> appends one JSON line
per test run (compacted, short, no_savings, no_log, no_output, error).

It can sit on the same Bash matcher as claude-post-edit: that one adds
context after an edit, this one replaces a test run's output.

.claude/settings.json:
  {"hooks":{"PostToolUse":[{"matcher":"Bash",
    "hooks":[{"type":"command","command":"ix hook claude-test-output"}]}]}}`)
    // Normally never reached: main.ts dispatches this before the CLI loads.
    .action(async () => {
      await runTestOutputProcess();
    });

  hook
    .command("claude-stop")
    .description("Claude Code Stop hook: before the agent finishes, list call sites of what it changed that were not edited")
    .option("--graph-root <dir>", "Mapped workspace to query (default: the one containing the changed files)")
    .option("--worktree <dir>", "Checkout the agent edits (default: git root of the hook cwd); mapped to the same relative paths in --graph-root")
    .option("--budget <tokens>", "Token budget for the list it hands back (~4 chars a token)", (v: string) => parseBudgetOption(v, String(DEFAULT_TOKEN_BUDGET)), DEFAULT_TOKEN_BUDGET)
    .addHelpText("after", `
Reads Claude Code's Stop JSON on stdin and re-checks every file in the working
tree's diff against HEAD, whatever claude-post-edit already reported or never
saw, with its default rules: an interface change (a removed or renamed
definition, a changed declaration header, a type's changed declarations) and
its call sites in the same file or reached by an edge whose confidence is at
least IX_HOOK_MIN_CONFIDENCE (default 0.8), leaving out calls the diff wrote
in or next to, and changes that leave every call valid. When some are left it
prints {"decision":"block","reason":"Ix: before you finish, N call sites may
still use the old form of what you changed: ..."}, which keeps Claude going
one more turn with the list; otherwise nothing.

It raises the same unresolved set once, and at most twice a session (state in
IX_HOOK_STATE_DIR, default <IX_HOME>/hook-state). Prints nothing when the
payload's stop_hook_active is true, outside git, with an empty diff (without
loading the graph code), or on a degraded or empty graph. IX_STOP_MODE=block
(default) blocks; context prints
{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"..."}}
instead (Claude Code takes one more turn on Stop context too, with the list
as context rather than as a block reason); off prints nothing. Always exits 0; a backend that is down, an
unmapped workspace or IX_HOOK_TIMEOUT_MS (default 3000) passing prints nothing
and never blocks. IX_HOOK_DEBUG=1 says why on stderr; IX_HOOK_LOG=<file>
appends one JSON line per call (off, stop_hook_active, no_git, no_changes,
block_cap, silent, already_raised, blocked, context, timeout).

.claude/settings.json:
  {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"ix hook claude-stop"}]}]}}`)
    // Normally never reached: main.ts dispatches this before the CLI loads.
    .action(async (opts: { graphRoot?: string; worktree?: string; budget: number }) => {
      await runStopProcess(opts);
    });
}
