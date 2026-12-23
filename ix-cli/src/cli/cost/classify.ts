// Copyright 2026 Ix Infrastructure Inc.

/**
 * What kind of work a tool call was, for `ix cost`'s tool-output table.
 *
 * A shell command is classified by what it runs, never by the files it names:
 * `sed -n 1,20p x.test.ts` reads a range of a file, it does not run a test.
 * The command is split into segments on newlines, `;`, `&&`, `||` and `|`
 * outside quotes; a leading `cd <dir>`, `env X=Y`, `X=Y` or `timeout N` is
 * dropped from each, so a segment starts with the program it runs (its head).
 * The kinds are tried in a fixed order and the first that matches wins:
 *
 * 1. `edit`: a segment writes a file: `cat` or `tee` into a file, `sed -i`,
 *    `perl -pi`, or a script line calling `write_text`/`.write(` or opening a
 *    patch (`*** Begin Patch`). A `tee` fed by a program's output is logging
 *    that program: `npm test 2>&1 | tee out.log` is a test run, while
 *    `echo x | tee f` writes a file. Quoted text and a search's pattern are
 *    arguments, not writes: `rg "guarantee "` is a search.
 * 2. `test/build`: any segment runs a test runner, compiler or build tool.
 * 3. `read-whole`: a segment is `cat <file>` (no redirect) and nothing is piped
 *    into head, tail, sed, grep or rg.
 * 4. `read-range`: a segment runs `sed -n`, `nl`, `head`, `tail`, `awk` or `cat`.
 * 5. `search`: a segment runs rg, grep, find, ls, fd, tree or `git grep`.
 * 6. `git`: a segment runs git.
 *
 * For 4 and 5 a segment that receives a pipe does not count: in
 * `rg foo | head -50` the head trims rg's output, it reads no file, so the
 * command is a search rather than a range read.
 */

export const TOOL_KIND_ORDER = [
  "read-whole",
  "read-range",
  "search",
  "edit",
  "test/build",
  "git",
  "subagent",
  "web",
  "mcp",
  "other",
] as const;

export type ToolKind = (typeof TOOL_KIND_ORDER)[number];

const TEST_BUILD =
  /^(npm (run )?test|npx (vitest|jest|tsc)|pnpm (run )?test|yarn test|vitest|jest|pytest|python3? -m pytest|go (test|build|vet)|sbt|\.\/sbt|mvn|gradle|\.\/gradlew|cargo (test|build)|make|tsc|npm run (build|typecheck|lint|check))\b/;
const CAT_FILE = /^cat(?:\s+-[A-Za-z]+)*(?:\s+[^\s<>|&;]+)+$/;
const READ_RANGE = /^(?:sed -n|nl|head|tail|awk)\b|^cat\b(?!.*<<)/;
const SEARCH = /^(?:rg|grep|find|ls|fd|tree|git grep)\b/;
const GIT = /^git\b/;
/** A program that, on the receiving end of a pipe, trims the output before it. */
const FILTER = /^(?:head|tail|sed|grep|rg)\b/;

/** Programs whose arguments are patterns and paths: nothing in them is a write. */
const ARGUMENTS_ONLY = /^(?:rg|grep|git grep|find|fd|ls|tree|sed|awk|head|tail|nl|cat|wc|diff)\b/;
/** Lines of a script or patch that write a file. */
const WRITE_MARKER = /\*\*\* Begin Patch|write_text|\.write\(/;
/** Standard output into a file: `> f`, `>> f`; not `2>`, `>&2` or `> /dev/null`. */
const STDOUT_TO_FILE = /(?<![\d&>])>>?\s*(?!&|\/dev\/null\b)[^\s&|;]/;
/** Programs whose output, piped into `tee`, is text being written rather than a program's log. */
const LITERAL = /^(?:cat|echo|printf)\b/;
/** Standard error dropped or merged: no bearing on whether `cat` reads a whole file. */
const STDERR_ONLY = /\s+2>(?:&1|\s*\/dev\/null)/g;

const PREFIX =
  /^(?:cd(?:\s+(?:"[^"]*"|'[^']*'|\S+))?|env(?:\s+-\S+)*(?:\s+[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*))+|timeout(?:\s+-\S+)*\s+\S+|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*))(?:\s+|$)/;

interface Segment {
  /** The command with its `cd`/`env`/`timeout` prefix removed. */
  readonly text: string;
  /** Whether it reads the previous segment's output through `|`. */
  readonly piped: boolean;
}

function stripPrefixes(segment: string): string {
  let s = segment.trim().replace(/^[({!\s]+/, "").replace(/[)}\s]+$/, "");
  for (;;) {
    const next = s.replace(PREFIX, "").trim();
    if (next === s) return s;
    s = next;
  }
}

/**
 * Split on newlines, `;`, `&&`, `||` and `|`, but not inside quotes. A quote
 * ends at the end of its line at the latest, so one stray apostrophe in a
 * heredoc cannot swallow the rest of the script; a backslash-newline joins
 * two lines into one segment.
 */
function segments(command: string): Segment[] {
  const out: Segment[] = [];
  let start = 0;
  let piped = false;
  let quote: string | undefined;
  const cut = (end: number, next: number, nextPiped: boolean): void => {
    out.push({ text: stripPrefixes(command.slice(start, end)), piped });
    start = next;
    piped = nextPiped;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "\n") {
      quote = undefined;
      cut(i, i + 1, false);
    } else if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = undefined;
    } else if (c === "\\") {
      i++;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === ";") {
      cut(i, i + 1, false);
    } else if (c === "&" && command[i + 1] === "&") {
      cut(i, i + 2, false);
      i++;
    } else if (c === "|") {
      const or = command[i + 1] === "|";
      cut(i, i + (or ? 2 : 1), !or);
      if (or) i++;
    }
  }
  out.push({ text: stripPrefixes(command.slice(start)), piped });
  return out.filter((seg) => seg.text !== "");
}

/** `text` with every quoted string emptied. */
function unquoted(text: string): string {
  return text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""');
}

/**
 * Whether perl's arguments edit in place: `-i` alone, `-i.bak`, or a cluster
 * of single-letter switches with an `i` in it (`-pi`, `-pie`, `-lpi.bak`).
 * Reading a cluster stops at a switch that takes the rest as its argument,
 * so `-Mstrict` (a module) and `-ne` (code) are not in-place edits.
 */
function perlEditsInPlace(args: string): boolean {
  for (const token of args.split(/\s+/)) {
    if (token === "--") return false;
    if (!/^-[A-Za-z]/.test(token)) continue;
    for (const c of token.slice(1)) {
      if (c === "i") return true;
      if (!/[acnpsStTuUwWXl]/.test(c)) break;
    }
  }
  return false;
}

/** Whether a segment writes a file; `from` is the segment piping into it, if any. */
function writesFile(seg: Segment, from: Segment | undefined): boolean {
  const bare = unquoted(seg.text);
  if (/^cat\b/.test(seg.text)) return STDOUT_TO_FILE.test(bare);
  if (/^tee\b/.test(seg.text)) return !seg.piped || (from !== undefined && LITERAL.test(from.text));
  if (/^sed\b/.test(seg.text)) return /\s(?:-[A-Za-z]*i|--in-place)\b/.test(bare);
  if (/^perl\b/.test(seg.text)) return perlEditsInPlace(bare.slice(4));
  if (ARGUMENTS_ONLY.test(seg.text)) return false;
  return WRITE_MARKER.test(bare);
}

/** The kind of a shell command (Claude Code's Bash, Codex's exec). */
export function classifyCommand(command: string): ToolKind {
  const segs = segments(command);
  if (segs.some((seg, i) => writesFile(seg, seg.piped ? segs[i - 1] : undefined))) return "edit";
  if (segs.some((seg) => TEST_BUILD.test(seg.text))) return "test/build";
  const own = segs.filter((seg) => !seg.piped);
  const filtered = segs.some((seg) => seg.piped && FILTER.test(seg.text));
  if (!filtered && own.some((seg) => CAT_FILE.test(seg.text.replace(STDERR_ONLY, "")))) return "read-whole";
  if (own.some((seg) => READ_RANGE.test(seg.text))) return "read-range";
  if (own.some((seg) => SEARCH.test(seg.text))) return "search";
  if (segs.some((seg) => GIT.test(seg.text))) return "git";
  return "other";
}

function field(input: unknown, name: string): unknown {
  return input && typeof input === "object" ? (input as Record<string, unknown>)[name] : undefined;
}

/** The kind of a Claude Code tool call, from its name and input. */
export function classifyClaudeTool(name: string, input: unknown): ToolKind {
  switch (name) {
    case "Bash": {
      const command = field(input, "command");
      return typeof command === "string" ? classifyCommand(command) : "other";
    }
    case "Read":
      return field(input, "offset") != null || field(input, "limit") != null ? "read-range" : "read-whole";
    case "Grep":
    case "Glob":
      return "search";
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return "edit";
    case "Agent":
    case "Task":
      return "subagent";
    case "WebFetch":
    case "WebSearch":
    case "web_search":
    case "web_fetch":
      return "web";
    default:
      return name.startsWith("mcp__") ? "mcp" : "other";
  }
}

const CODEX_CMD = /cmd:"((?:[^"\\]|\\.)*)"/g;

function unescape(s: string): string {
  return s.replace(/\\(.)/g, (_m, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
}

/**
 * The shell commands inside a Codex code-mode call, such as
 * `text(await tools.exec_command({cmd:"rg foo src"}))`, unescaped. Empty when
 * the call runs none.
 */
export function codexCommands(code: string): string[] {
  return [...code.matchAll(CODEX_CMD)].map((m) => unescape(m[1]));
}

/** The command an older Codex `shell`/`exec_command` call's JSON arguments run, if any. */
function jsonCommand(args: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return undefined;
  }
  const cmd = field(parsed, "cmd") ?? field(parsed, "command");
  if (typeof cmd === "string") return cmd;
  if (Array.isArray(cmd) && cmd.every((c) => typeof c === "string")) {
    const argv = cmd as string[];
    // ["bash", "-lc", "<script>"]: the script is the command.
    if (argv.length >= 3 && /(?:^|\/)(?:ba|z)?sh$/.test(argv[0]) && /^-\w*c$/.test(argv[1])) return argv[2];
    return argv.join(" ");
  }
  return undefined;
}

/**
 * Whether a Codex call applies a patch: the apply_patch tool, input that is a
 * patch, or code-mode code that calls `tools.apply_patch(...)`. A patch marker
 * inside a string -- a search for "*** Begin Patch", say -- is not one.
 */
function appliesPatch(name: string, payload: string): boolean {
  if (name === "apply_patch" || payload.trimStart().startsWith("*** Begin Patch")) return true;
  const code = payload.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
  return /\btools\.apply_patch\s*\(/.test(code);
}

/** The kind of a Codex tool call, from its name and its arguments (function_call) or input (custom_tool_call). */
export function classifyCodexCall(name: string, payload: string): ToolKind {
  if (appliesPatch(name, payload)) return "edit";
  const commands = codexCommands(payload);
  if (commands.length > 0) return classifyCommand(commands.join("\n"));
  const command = jsonCommand(payload);
  if (command !== undefined) return classifyCommand(command);
  if (name.startsWith("mcp__")) return "mcp";
  if (name === "web_search" || name === "web_fetch") return "web";
  return "other";
}
