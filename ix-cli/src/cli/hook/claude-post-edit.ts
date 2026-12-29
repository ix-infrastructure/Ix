// Copyright 2026 Ix Infrastructure Inc.

import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "../../client/factory.js";
import { resolveWorkspaceRoot } from "../config.js";
import { SourceFiles } from "../edge-sites.js";
import { isSourcePath } from "../explain/issue.js";
import type { FileDiff, OldRange, PendingChange } from "./session.js";
import { canonicalPath, gitShowHead, symbolKey } from "./session.js";
import { CLAUDE_EDIT_TOOLS } from "./hosts/claude.js";
import { hookTimeoutMs, postToolUseOutput } from "./io.js";
import {
  DEFAULT_TOKEN_BUDGET, estimateTokens, fitToBudget, gatherAround, hasDependents,
  type AroundCaps, type AroundRef, type AroundRequest, type AroundResult, type AroundSymbol, type ClassifyOptions, type LineRange,
} from "../around.js";
import { renderAroundText } from "../around-render.js";
import { selectTests, suggestTestCommand, testLine, type SelectedTest } from "../test-select.js";

/**
 * `ix hook claude-post-edit`: Claude Code's PostToolUse hook, the part that
 * reads the graph. `entry.ts` decides cheaply whether anything new was edited
 * and loads this module only when something was.
 *
 * Agents never call Ix on their own, and context handed to them up front did
 * not change whether they solved an issue. This pushes one fact into the loop
 * at the moment it matters: right after an edit, who calls or imports what was
 * just changed, and which tests reach it -- the other places the fix may have
 * to touch.
 *
 * By default (`IX_HOOK_REPORT=interface`) it speaks only when an edit
 * changed a symbol's interface -- removed or renamed it, changed its
 * declaration header, or changed a type's declarations -- and lists only the
 * dependents it is confident of (same file, or an edge whose confidence
 * clears `IX_HOOK_MIN_CONFIDENCE`, default 0.8) that the agent has not edited
 * yet. It says that and no more: it does not check whether they still fit. A
 * change that only adds an optional parameter or changes a default lists no
 * plain callers, and callers in test files are counted, not listed. A
 * body-only edit is silent. `IX_HOOK_REPORT=all` restores the older
 * report on every edited symbol.
 *
 * After an edit whose symbols a test reaches with good evidence, the output
 * ends with one `Tests that reach this: <command>` line: the command that
 * runs those tests, read from the project's runner configuration
 * (`test-command.ts`, `test-select.ts`). It is shown once per command per
 * session -- on its own after a body-only edit, when a targeted run helps
 * most -- inside the same token budget. `IX_HOOK_TESTS=off` turns it off.
 *
 * It must never get in the agent's way. Any failure -- no backend, an unmapped
 * workspace, a file the graph does not hold, a non-code file, a slow answer --
 * prints nothing and exits 0. `IX_HOOK_DEBUG=1` says why on stderr.
 */

export interface PatchHunk {
  oldStart: number;
  oldLines?: number;
  newStart: number;
  newLines?: number;
  lines: string[];
}

/** The fields of Claude Code's PostToolUse input this hook reads. */
export interface PostToolUseInput {
  session_id?: string;
  hook_event_name?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: {
    file_path?: string;
    old_string?: string;
    new_string?: string;
    replace_all?: boolean;
    edits?: Array<{ old_string?: string; new_string?: string; replace_all?: boolean }>;
    content?: string;
  };
  tool_response?: {
    filePath?: string;
    type?: string;
    originalFile?: string | null;
    structuredPatch?: PatchHunk[];
  } | null;
}

export interface HookOptions {
  /** The mapped workspace to query, when the agent edits a different checkout of it. */
  graphRoot?: string;
  /** The root the agent's `file_path` is under; mapped onto `graphRoot`. */
  worktree?: string;
  budget?: number;
  env?: NodeJS.ProcessEnv;
}

export const EDIT_TOOLS: ReadonlySet<string> = CLAUDE_EDIT_TOOLS;
/** Where a `new_string` occurs more often than this, it says nothing about where the edit was. */
const MAX_OCCURRENCES = 3;

/** Runs of consecutive line numbers as ranges. */
function toRanges(lines: number[]): LineRange[] {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const out: LineRange[] = [];
  for (const l of sorted) {
    const last = out[out.length - 1];
    if (last && l === last.end + 1) last.end = l;
    else out.push({ start: l, end: l });
  }
  return out;
}

/**
 * The lines a patch changed, on one side of it.
 *
 * `old`: the removed lines, in the file before the edit, plus each pure
 * insertion as the pair of old lines it went between. `new`: the added lines
 * in the file after it, plus each pure deletion as the pair it closed up.
 */
export function patchRanges(hunks: PatchHunk[], side: "old" | "new"): LineRange[] {
  const changed: number[] = [];
  const gaps: LineRange[] = [];
  for (const h of hunks) {
    let o = h.oldStart;
    let n = h.newStart;
    let removedInRun = false;
    let addedInRun = false;
    for (const line of h.lines ?? []) {
      const c = line[0];
      if (c === "-") {
        if (side === "old") changed.push(o);
        removedInRun = true;
        o++;
      } else if (c === "+") {
        if (side === "new") changed.push(n);
        else if (!removedInRun && !addedInRun) gaps.push({ start: Math.max(1, o - 1), end: Math.max(1, o), insertion: true });
        addedInRun = true;
        n++;
      } else if (c === "\\") {
        continue;
      } else {
        if (side === "new" && removedInRun && !addedInRun) gaps.push({ start: Math.max(1, n - 1), end: Math.max(1, n), insertion: true });
        removedInRun = false;
        addedInRun = false;
        o++;
        n++;
      }
    }
    if (side === "new" && removedInRun && !addedInRun) gaps.push({ start: Math.max(1, n - 1), end: Math.max(1, n), insertion: true });
  }
  return [...toRanges(changed), ...gaps];
}

/** The line ranges `text` occupies in `content`, at most {@link MAX_OCCURRENCES} of them. */
export function locateText(content: string, text: string): LineRange[] {
  if (!text) return [];
  const variants = content.includes("\r\n") && !text.includes("\r\n") ? [text, text.replace(/\n/g, "\r\n")] : [text];
  for (const t of variants) {
    const out: LineRange[] = [];
    let from = 0;
    for (;;) {
      const at = content.indexOf(t, from);
      if (at < 0) break;
      const start = lineOf(content, at);
      const trimmed = t.replace(/\r?\n$/, "");
      out.push({ start, end: start + (trimmed.match(/\n/g)?.length ?? 0) });
      if (out.length > MAX_OCCURRENCES) return [];
      from = at + Math.max(1, t.length);
    }
    if (out.length > 0) return out;
  }
  return [];
}

function lineOf(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (content.charCodeAt(i) === 10) line++;
  return line;
}

export interface EditLocation {
  /** None: the whole file. */
  ranges?: LineRange[];
  /** The text `ranges` index into. */
  anchorLines: string[];
}

/**
 * Where the edit is, and in which text.
 *
 * The graph's spans were recorded before the edit, and the edit itself can
 * move or rename the declaration it changed. So the pre-edit side of the
 * patch is the anchor whenever the pre-edit text is there (`originalFile`):
 * the declaration the graph recorded is still in it, by its recorded name,
 * and the spans are re-anchored to that text for whatever earlier edits moved
 * it. When the edit runs in a different checkout from the graph's, this is
 * the only side that matches the graph at all. Without the pre-edit text the
 * new side is used, re-anchored to the file as it is now -- the same step
 * `ix around` takes for a line typed by hand.
 *
 * Undefined means there is nothing to report on: a new file, a no-op write,
 * an edit whose text cannot be found.
 */
export function locateEdit(input: PostToolUseInput, current: string): EditLocation | undefined {
  const tool = input.tool_name ?? "";
  const resp = input.tool_response ?? undefined;
  const currentLines = current.split("\n");
  if (tool === "Write" && resp?.type === "create") return undefined;

  const hunks = Array.isArray(resp?.structuredPatch) ? resp!.structuredPatch! : undefined;
  if (hunks && hunks.length > 0) {
    if (typeof resp?.originalFile === "string") {
      const ranges = patchRanges(hunks, "old");
      return ranges.length > 0 ? { ranges, anchorLines: resp.originalFile.split("\n") } : undefined;
    }
    const ranges = patchRanges(hunks, "new");
    return ranges.length > 0 ? { ranges, anchorLines: currentLines } : undefined;
  }

  if (tool === "Write") {
    // An empty patch on an update is a write that changed nothing; with no
    // response at all, all that is known is that the whole file was written.
    if (resp && hunks) return undefined;
    return { anchorLines: currentLines };
  }

  const ti = input.tool_input ?? {};
  const news = tool === "MultiEdit" ? (ti.edits ?? []).map((e) => e?.new_string ?? "") : [ti.new_string ?? ""];
  const ranges = news.flatMap((t) => locateText(current, t));
  return ranges.length > 0 ? { ranges, anchorLines: currentLines } : undefined;
}

export interface HookDeps {
  gather?: (req: AroundRequest) => Promise<AroundResult>;
  readFile?: (abs: string) => string | undefined;
  /** A file's content in HEAD; the default asks git. */
  showHead?: (repoRoot: string, repoPath: string) => string | undefined;
  /** Moves the read scope to a directory; the default is `process.chdir`. */
  chdir?: (dir: string) => void;
  workspaceRoot?: () => string;
  debug?: (msg: string) => void;
}

/** What one run told the agent, and what it now counts as told. */
export interface HookOutcome {
  /** The stdout to print, if any. */
  output?: string;
  /** `path#id` keys of the symbols this run covered: shown, or found to have no dependents. */
  reported: string[];
  /** False when edited symbols were left for a later call by the symbol cap. */
  complete: boolean;
  /** What happened to each file and symbol, for `IX_HOOK_LOG`. */
  notes?: string[];
  /** Per classified symbol, for `IX_HOOK_LOG`: what changed and what was shown or left out. */
  symbols?: SymbolLog[];
  /** The estimated tokens of what was printed. */
  renderedTokens?: number;
  /** The interface changes shown, for the session state. */
  pending?: PendingChange[];
  /** The text inside `output`, before it is wrapped for the host. */
  text?: string;
  /** The test command shown this run, and the tests it runs, for the session state and `IX_HOOK_LOG`. */
  testsSuggested?: { command: string; tests: SelectedTest[] };
}

/** One classified symbol, as `IX_HOOK_LOG` records it. */
export interface SymbolLog {
  symbol: string;
  change: string;
  shown: number;
  below_bar: number;
  touched: number;
  body_only: boolean;
  /** The tier of each shown row (`same_file`, `importer`, or the edge's tier). */
  tiers: string[];
  /** Callers not listed because the change leaves their calls valid; absent when none. */
  compatible?: number;
  /** Dependents in test files, counted but not listed; absent when none. */
  tests?: number;
}

/** `interface`: report only interface changes (the default); `all`: every edited symbol, as before. */
export type ReportMode = "interface" | "all";

export function reportMode(env: NodeJS.ProcessEnv = process.env): ReportMode {
  return env.IX_HOOK_REPORT?.trim().toLowerCase() === "all" ? "all" : "interface";
}

/** The edge confidence a caller in another file needs: `IX_HOOK_MIN_CONFIDENCE`, default 0.8. */
export const DEFAULT_MIN_CONFIDENCE = 0.8;

export function minConfidence(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.IX_HOOK_MIN_CONFIDENCE?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : DEFAULT_MIN_CONFIDENCE;
}

/** `IX_HOOK_TESTS=off` drops the "Tests that reach this:" line. */
export function testsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.IX_HOOK_TESTS?.trim().toLowerCase() !== "off";
}

/** Test rows asked for when the test line is on: enough to rank, few enough to stay cheap. */
const TEST_ROWS = 5;

/** What the test line needs from `gatherAround`, on top of a request's own fields. */
function testRequest(on: boolean, caps: Partial<AroundCaps>): Pick<AroundRequest, "caps" | "heuristicTests" | "testEvidence"> {
  return on ? { caps: { ...caps, tests: TEST_ROWS }, heuristicTests: true, testEvidence: true } : { caps };
}

/**
 * The legacy `all` report renders test rows itself: show it what it showed
 * before the test line asked for more -- one row, no evidence tags, no
 * file-level list.
 */
function forAllReport(results: AroundResult[]): AroundResult[] {
  return results.map(({ fileTests: _fileTests, ...r }) => ({
    ...r,
    symbols: r.symbols.map((s) => ({
      ...s,
      tests: {
        total: s.tests.total,
        rows: s.tests.rows.slice(0, HOOK_CAPS.tests).map(({ sources: _s, tier: _t, confidence: _c, ...row }) => row),
      },
    })),
  }));
}

/** Where the test line's command runs from and which commands this session already saw. */
interface TestContext {
  on: boolean;
  /** The worktree's workspace root, where the tests are. */
  root: string;
  /** The agent's working directory, which the command is written for. */
  from: string;
  already: Set<string>;
  minConfidence: number;
}

/** The test line for these answers, unless it is off, has nothing to say, or was said. */
function testSuggestion(results: AroundResult[], t: TestContext, notes: string[]): HookOutcome["testsSuggested"] {
  if (!t.on) return undefined;
  const selected = selectTests(results, { minConfidence: t.minConfidence });
  if (selected.length === 0) return undefined;
  const suggestion = suggestTestCommand(t.root, selected, t.from);
  if (!suggestion) { notes.push("tests: no_known_command"); return undefined; }
  if (t.already.has(suggestion.command)) { notes.push("tests: already_suggested"); return undefined; }
  return suggestion;
}

/**
 * The report with the test line reserved first, then appended: the report is
 * fitted to what the line leaves of the budget, so the whole stays inside it.
 */
function reportWithTests(
  results: AroundResult[], budget: number, mode: ReportMode, t: TestContext, already: ReadonlySet<string>,
): HookOutcome {
  const notes: string[] = [];
  const tests = testSuggestion(results, t, notes);
  const line = tests ? testLine(tests.command) : undefined;
  const reserve = line ? estimateTokens(line) + 1 : 0;
  if (line && reserve > budget - 40) {
    notes.push("tests: command_over_budget");
    return withNotes(summarize(mode === "all" ? forAllReport(results) : results, budget, mode, already), notes);
  }
  const outcome = withNotes(summarize(mode === "all" ? forAllReport(results) : results, budget - reserve, mode, already), notes);
  if (!line || !tests) return outcome;
  const text = outcome.text ? `${outcome.text}\n${line}` : line;
  return { ...outcome, text, output: postToolUseOutput(text), renderedTokens: estimateTokens(text), testsSuggested: tests };
}

function withNotes(outcome: HookOutcome, notes: string[]): HookOutcome {
  return notes.length > 0 ? { ...outcome, notes: [...(outcome.notes ?? []), ...notes] } : outcome;
}

const NOTHING: HookOutcome = { reported: [], complete: true };
/** Changed files looked at per run; a diff touching more is mostly not code anyway. */
const MAX_FILES = 8;
/** Symbols reported per run, across all files. */
const MAX_SYMBOLS = 3;
const LEAD = "Ix: you changed";

/**
 * Rows the hook prints per symbol. In 93 recorded runs the first caller
 * listed was a file the fix changed 24 times in 61, later ones 5 in 51, and
 * no test row ever was (agents are told not to edit tests), so the hook shows
 * the nearest two callers and users and one test, and counts the rest.
 */
export const HOOK_CAPS = { symbols: 3, callers: 2, users: 2, tests: 1, importers: 5 };
/**
 * Rows asked for in the default mode: confident, untouched call sites are
 * the point, so more of them. Tests are not listed as rows; the test line
 * asks for its own (`testRequest`).
 */
export const INTERFACE_CAPS = { symbols: 3, callers: 5, users: 3, tests: 0, importers: 0 };
const FOOTER = "These may need updating to match your edit.";

function defaultReadFile(abs: string): string | undefined {
  try {
    // One descriptor for the checks and the read, so the file measured is the
    // file read (CodeQL js/file-system-race).
    const fd = fs.openSync(abs, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return undefined;
      return fs.readFileSync(fd, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

const isInside = (rel: string) => rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);

interface Roots {
  /** Where the agent's files are. */
  worktree: string;
  /** The checkout the graph was built from. */
  graphRoot: string;
  /** The mapped workspace root (graph source_uris are relative to it). */
  workspaceRoot: string;
  /** The workspace root's counterpart in the worktree, for reading dependents' sites. */
  sourceRoot: string;
}

/** Every root in its canonical spelling (see `canonicalPath`), so they compare. */
function resolveRoots(worktree: string, opts: HookOptions, deps: HookDeps): Roots {
  const graphRoot = canonicalPath(opts.graphRoot ?? worktree);
  (deps.chdir ?? process.chdir)(graphRoot);
  const workspaceRoot = canonicalPath((deps.workspaceRoot ?? resolveWorkspaceRoot)());
  const root = canonicalPath(worktree);
  return {
    worktree: root,
    graphRoot,
    workspaceRoot,
    sourceRoot: path.join(root, path.relative(graphRoot, workspaceRoot)),
  };
}

/** A worktree file as the graph spells it, or undefined when it is outside the workspace. */
function workspacePath(roots: Roots, worktreeFile: string): string | undefined {
  const rel = path.relative(roots.worktree, canonicalPath(worktreeFile));
  if (!isInside(rel)) return undefined;
  const relPath = path.relative(roots.workspaceRoot, path.join(roots.graphRoot, rel)).split(path.sep).join("/");
  return isInside(relPath) ? relPath : undefined;
}

/** {@link workspacePath} of a file whose own symbols are worth reporting: not a test, documentation or build output. */
function graphPath(roots: Roots, worktreeFile: string): string | undefined {
  const relPath = workspacePath(roots, worktreeFile);
  return relPath !== undefined && isSourcePath(relPath) ? relPath : undefined;
}

function gatherWith(deps: HookDeps, opts: HookOptions): (req: AroundRequest) => Promise<AroundResult> {
  if (deps.gather) return deps.gather;
  const timeoutMs = hookTimeoutMs(opts.env);
  return (req) => gatherAround(createClient({ deadlineSignal: AbortSignal.timeout(timeoutMs) }), req);
}

/**
 * The context for a set of answers: one `Ix: you changed ...` block per file,
 * the budget shared by symbol count, one closing line.
 */
export function renderHookText(results: AroundResult[], budget: number): string {
  const total = results.reduce((n, r) => n + r.symbols.length, 0);
  const room = Math.max(40, budget - Math.ceil(FOOTER.length / 4) - 1);
  const render = (x: AroundResult) => renderAroundText(x, { lead: LEAD });
  const fit = (r: AroundResult, tokens: number) => render(fitToBudget(r, render, tokens));
  // Each file gets its share by symbol count; what a small answer leaves
  // unused goes to the next one that was cut.
  const blocks = results.map((r) => fit(r, Math.max(30, Math.floor((room * r.symbols.length) / Math.max(1, total)))));
  let spare = room - blocks.reduce((n, b) => n + estimateTokens(b) + 1, 0);
  for (let i = 0; i < blocks.length && spare > 0; i++) {
    const used = estimateTokens(blocks[i]);
    const wider = fit(results[i], used + spare);
    spare -= estimateTokens(wider) - used;
    blocks[i] = wider;
  }
  return [...blocks, FOOTER].join("\n");
}

// ── Interface changes (the default mode) ────────────────────────────────────

/** One symbol's block, before it is fitted to the budget. */
interface Block {
  key: string;
  path: string;
  symbol: AroundSymbol;
  lead: string;
  /** `was:` / `now:` lines; the first thing cut. */
  detail: string[];
  /** Untouched confident sites, nearest first. */
  sites: AroundRef[];
  total: number;
  /** Untouched confident dependents in test files: counted, not listed. */
  tests: number;
}

/**
 * What the session remembers instead of `path#id` once it was told of a
 * compatible change. The symbol itself stays open: a later edit may turn the
 * change into one its callers do have to follow.
 */
const compatibleKey = (key: string): string => `${key}~compatible`;

/** The ids of `relPath`'s symbols this session is done with, and those it was only told of a compatible change to. */
function toldIds(relPath: string, already: ReadonlySet<string>): Pick<AroundRequest, "exclude" | "last"> {
  const exclude = new Set<string>();
  const last = new Set<string>();
  for (const key of already) {
    if (!key.startsWith(`${relPath}#`)) continue;
    const id = key.slice(relPath.length + 1);
    if (id.endsWith("~compatible")) last.add(id.slice(0, -"~compatible".length)); else exclude.add(id);
  }
  return { exclude, ...(last.size > 0 ? { last } : {}) };
}

function span(a: number, b: number): string {
  return b > a ? `${a}-${b}` : `${a}`;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function clip(text: string, chars: number): string {
  return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
}

function toBlock(path: string, s: AroundSymbol): Block {
  const change = s.change!;
  const seen = new Set<string>();
  const sites: AroundRef[] = [];
  // Callers first (cross-file, nearest, as gathered), then importers that use it.
  for (const r of [...s.callers.rows, ...s.users.rows]) {
    const k = `${r.path}:${r.line ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    sites.push(r);
  }
  const total = s.callers.total + s.users.total;
  const name = `\`${s.name}\``;
  const detail: string[] = [];
  let lead: string;
  if (change.kind === "removed") {
    lead = `Ix: you removed ${name} (was ${path}:${s.movedFrom ?? s.lineStart})`;
  } else if (change.kind === "members") {
    const d = s.declarations ?? { lineStart: s.lineStart, lineEnd: s.lineEnd };
    lead = `Ix: you changed the declarations of ${name} (${path}:${span(d.lineStart, d.lineEnd)}).`;
    for (const l of change.before ?? []) detail.push(`  was: ${l}`);
    for (const l of change.after ?? []) detail.push(`  now: ${l}`);
  } else {
    lead = `Ix: you changed the signature of ${name} (${path}:${s.lineStart}).`;
    for (const l of change.before ?? []) detail.push(`  was: ${l}`);
    for (const l of change.after ?? []) detail.push(`  now: ${l}`);
  }
  return { key: symbolKey(path, s.id), path, symbol: s, lead, detail, sites, total, tests: s.filtered?.tests ?? 0 };
}

/**
 * The line that introduces the sites: "2 of 5 callers not edited since:". It
 * says what the diff shows and no more: whether a call still fits the new
 * declaration is not checked.
 */
function countLine(b: Block, shown: number): string {
  const cut = shown > 0 && shown < b.total;
  const n = cut ? `${shown} of ${b.total}` : `${b.total}`;
  const one = (cut ? shown : b.total) === 1;
  const end = shown > 0 ? ":" : ".";
  const change = b.symbol.change!;
  if (change.kind === "removed") return `; ${n} call ${plural(b.total, "site", "sites")} still ${one ? "uses" : "use"} it${end}`;
  if (change.kind === "members") return `${n} ${plural(b.total, "user", "users")} not edited since${end}`;
  const callers = `${n} ${plural(b.total, "caller", "callers")}`;
  if (change.compatible) return `${callers} ${one ? "passes" : "pass"} it as a value and may now fill the added parameter${end}`;
  return `${callers} not edited since${end}`;
}

/** For a compatible change: what became of the callers that are not listed. */
function compatibleLine(s: AroundSymbol): string | undefined {
  const change = s.change?.compatible;
  if (!change) return undefined;
  const n = s.filtered?.compatible ?? 0;
  const what = [
    ...(change.added > 0 ? [plural(change.added, "an optional parameter was added", "optional parameters were added")] : []),
    ...(change.defaults > 0 ? [plural(change.defaults, "a default value changed", "default values changed")] : []),
  ];
  return `${n === 0 ? "Callers" : `${n} ${plural(n, "caller", "callers")}`} may not need a change: only ${what.join(" and ")}.`;
}

/** Dependents in test files are never listed; say how many there are. */
function testsLine(b: Block): string | undefined {
  if (b.tests === 0) return undefined;
  const who = b.symbol.change!.kind === "members" ? plural(b.tests, "user", "users") : plural(b.tests, "caller", "callers");
  return `${b.tests} ${who} in ${plural(b.tests, "a test file is", "test files are")} not shown.`;
}

function renderBlock(b: Block, rows: number, withDetail: boolean, snippet: number): string {
  const shown = b.sites.slice(0, rows);
  const lines: string[] = [];
  const count = countLine(b, shown.length);
  // The removed form reads as one sentence: "you removed `x` (was a.ts:3); 2 call sites still use it:".
  if (b.symbol.change!.kind === "removed") lines.push(`${b.lead}${count}`);
  else {
    lines.push(b.lead);
    if (withDetail) lines.push(...b.detail.map((l) => clip(l, snippet + 10)));
    const compatible = compatibleLine(b.symbol);
    if (compatible) lines.push(compatible);
    if (b.total > 0) lines.push(count);
  }
  for (const r of shown) {
    const where = r.line !== undefined ? `${r.path}:${r.line}` : r.path;
    lines.push(r.snippet ? `  ${where} ${clip(r.snippet, snippet)}` : `  ${where}`);
  }
  const tests = testsLine(b);
  if (tests) lines.push(tests);
  return lines.join("\n");
}

/**
 * Fit the blocks to `budget` tokens. What goes first: the `was:` / `now:`
 * lines, then rows from the longest list down to one each (the count line
 * keeps the total, "2 of 5"), then long snippets, then the remaining rows,
 * then whole blocks from the end. The lead line of a block that is printed
 * is never cut. Returns the text and the blocks it printed, with their rows.
 */
function fitInterfaceBlocks(all: Block[], budget: number): { text: string; shown: number[] } {
  let count = all.length;
  const rows = all.map((b) => b.sites.length);
  let detail = true;
  let snippet = 100;
  const render = () => all.slice(0, count).map((b, i) => renderBlock(b, rows[i], detail, snippet)).join("\n");
  const fits = () => estimateTokens(render()) <= budget;
  const done = () => ({ text: render(), shown: rows.slice(0, count) });
  if (fits()) return done();
  detail = false;
  if (fits()) return done();
  for (;;) {
    let widest = -1;
    for (let i = 0; i < count; i++) if (rows[i] > 1 && (widest < 0 || rows[i] > rows[widest])) widest = i;
    if (widest < 0) break;
    rows[widest]--;
    if (fits()) return done();
  }
  for (const chars of [70, 40]) { snippet = chars; if (fits()) return done(); }
  for (let i = count - 1; i >= 0; i--) { rows[i] = 0; if (fits()) return done(); }
  while (count > 1) { count--; if (fits()) return done(); }
  return done();
}

/** The interface changes in a set of answers, as blocks, and what each symbol's fate was. */
interface InterfaceBlocks {
  blocks: Block[];
  /** Symbols with nothing to show: body-only, or no untouched confident dependents. */
  reported: string[];
  notes: string[];
  logs: SymbolLog[];
  /** False when symbols were left out by `maxSymbols`. */
  complete: boolean;
}

/**
 * Sort a set of answers into blocks to show (interface changes with
 * untouched confident dependents, at most `maxSymbols`) and symbols that
 * have nothing to show. A degraded or empty graph contributes nothing.
 *
 * `sitesOnly` (the Stop hook) shows only blocks that list a site: an agent is
 * not kept going for a change its callers need not follow, or for a count of
 * test callers alone. After an edit both are worth a line -- once: `already`
 * holds what the session was told.
 */
function interfaceBlocks(
  results: AroundResult[], maxSymbols: number, opts: { sitesOnly?: boolean; already?: ReadonlySet<string> } = {},
): InterfaceBlocks {
  const reported: string[] = [];
  const notes: string[] = [];
  const logs: SymbolLog[] = [];
  const blocks: Block[] = [];
  let slots = maxSymbols;
  let complete = true;
  for (const r of results) {
    if (r.graph) { notes.push(`${r.path}: graph_${r.graph.status}`); continue; }
    if (r.symbols.length === 0) notes.push(`${r.path}: ${r.excluded ? "already_reported" : "no_definition_covers"}`);
    for (const s of r.symbols) {
      const kind = s.change?.kind ?? "body";
      const log: SymbolLog = {
        symbol: `${r.path}#${s.name}`, change: kind, shown: 0,
        below_bar: s.filtered?.belowBar ?? 0, touched: s.filtered?.touched ?? 0, body_only: kind === "body", tiers: [],
        ...(s.filtered?.compatible ? { compatible: s.filtered.compatible } : {}),
        ...(s.filtered?.tests ? { tests: s.filtered.tests } : {}),
      };
      logs.push(log);
      if (kind === "body") {
        reported.push(symbolKey(r.path, s.id));
        notes.push(`${r.path}#${s.name}: body_only`);
        continue;
      }
      const key = symbolKey(r.path, s.id);
      const compatible = s.change?.compatible !== undefined;
      const unlisted = opts.sitesOnly ? 0 : (log.compatible ?? 0) + (log.tests ?? 0);
      if (s.callers.total + s.users.total + unlisted === 0) {
        reported.push(compatible ? compatibleKey(key) : key);
        const why = log.below_bar + log.touched + (log.compatible ?? 0) + (log.tests ?? 0) > 0 ? "no_untouched_confident_dependents" : "no_dependents";
        notes.push(`${r.path}#${s.name}: ${why}`);
        continue;
      }
      if (compatible && opts.already?.has(compatibleKey(key))) { notes.push(`${r.path}#${s.name}: compatible_already_reported`); continue; }
      if (slots === 0) { complete = false; continue; }
      slots--;
      blocks.push(toBlock(r.path, s));
    }
  }
  return { blocks, reported, notes, logs, complete };
}

/**
 * The default mode's answer: speak only about symbols whose interface the
 * edit changed and that still have confident, untouched dependents. A
 * body-only edit, or an interface change whose dependents are all touched or
 * below the bar, counts as told. Nothing at all while the graph is degraded
 * or empty: an incomplete list would read as a complete one.
 */
function summarizeInterface(results: AroundResult[], budget: number, already?: ReadonlySet<string>): HookOutcome {
  const { blocks, reported, notes, logs, complete: allSlots } = interfaceBlocks(results, MAX_SYMBOLS, { already });
  let complete = allSlots;
  if (blocks.length === 0) return { reported, complete, notes, symbols: logs };
  const fitted = fitInterfaceBlocks(blocks, budget);
  const pending: PendingChange[] = [];
  blocks.forEach((b, i) => {
    const log = logs.find((l) => l.symbol === `${b.path}#${b.symbol.name}`)!;
    if (i >= fitted.shown.length) { complete = false; return; }
    reported.push(b.symbol.change!.compatible ? compatibleKey(b.key) : b.key);
    pending.push({ key: b.key, path: b.path, name: b.symbol.name, change: b.symbol.change! });
    log.shown = fitted.shown[i];
    log.tiers = b.sites.slice(0, fitted.shown[i]).map((r) => r.tier ?? "unknown");
    notes.push(`${b.path}#${b.symbol.name}: reported ${b.symbol.change!.compatible ? "compatible " : ""}${b.symbol.change!.kind}`);
  });
  return {
    output: postToolUseOutput(fitted.text), text: fitted.text, reported, complete, notes, symbols: logs,
    renderedTokens: estimateTokens(fitted.text), pending,
  };
}

/**
 * Turn per-file answers into what to print and what to remember. A symbol
 * with no dependents counts as told (there is nothing to tell); one with
 * dependents past the cap does not, so a later call reports it.
 *
 * `interface` (the hook's default) reports only interface changes; `all`
 * reports every edited symbol, as the hook did before the two modes.
 * `already` is what the session was told; only compatible changes read it
 * here, since the other symbols in it were never asked about.
 */
export function summarize(
  results: AroundResult[], budget: number, mode: ReportMode = "all", already?: ReadonlySet<string>,
): HookOutcome {
  if (mode === "interface") return summarizeInterface(results, budget, already);
  const reported: string[] = [];
  const notes: string[] = [];
  const shown: AroundResult[] = [];
  let slots = MAX_SYMBOLS;
  let complete = true;
  for (const r of results) {
    const keep = [];
    if (r.symbols.length === 0) notes.push(`${r.path}: ${r.excluded ? "already_reported" : "no_definition_covers"}`);
    for (const s of r.symbols) {
      const deps = s.callers.total + s.users.total + s.tests.total;
      if (deps === 0) { reported.push(symbolKey(r.path, s.id)); notes.push(`${r.path}#${s.name}: no_dependents`); continue; }
      if (slots === 0) { complete = false; continue; }
      slots--;
      keep.push(s);
      reported.push(symbolKey(r.path, s.id));
    }
    if (keep.length > 0) shown.push({ ...r, symbols: keep });
  }
  for (const r of shown) for (const s of r.symbols) notes.push(`${r.path}#${s.name}: reported`);
  if (shown.length === 0) return { reported, complete, notes };
  const text = renderHookText(shown, budget);
  return { output: postToolUseOutput(text), text, reported, complete, notes };
}

/**
 * The diff path: every tracked file changed against HEAD, located by its
 * hunks' old side in HEAD's text -- the text the graph indexed, and what an
 * unedited `--graph-root` checkout holds -- and re-anchored from there.
 * Symbols in `already` are skipped. Never throws.
 */
export async function reportChangedFiles(
  ctx: {
    repoRoot: string; files: FileDiff[]; already: Set<string>;
    /** Test commands this session was already shown. */
    suggested?: Set<string>;
    /** The agent's working directory, for the test command; the worktree's workspace root by default. */
    cwd?: string;
  },
  opts: HookOptions = {},
  deps: HookDeps = {},
): Promise<HookOutcome> {
  const debug = deps.debug ?? (() => {});
  try {
    const mode = reportMode(opts.env ?? process.env);
    const tests = testContext(resolveRoots(opts.worktree ?? ctx.repoRoot, opts, deps), opts, ctx.suggested, ctx.cwd);
    const caps = mode === "interface" ? INTERFACE_CAPS : HOOK_CAPS;
    const results = await gatherChangedFiles(ctx, mode, testRequest(tests.on, caps), opts, deps);
    if (results === undefined) return NOTHING;
    return reportWithTests(results, opts.budget ?? DEFAULT_TOKEN_BUDGET, mode, tests, ctx.already);
  } catch (err) {
    debug(`failed: ${err instanceof Error ? err.message : String(err)}`);
    return NOTHING;
  }
}

/**
 * The graph's answer for each changed file of a diff: located by its hunks'
 * old side in HEAD's text, re-anchored from there, and -- in the `interface`
 * mode -- classified, with dependents below the bar or on lines the diff
 * wrote filtered out. Undefined when no changed file is one the graph can
 * hold. A file whose request fails is left out. Throws on a setup failure.
 */
async function gatherChangedFiles(
  ctx: { repoRoot: string; files: FileDiff[]; already: Set<string> },
  mode: ReportMode,
  /** The request's caps, and the test fields when the test line is on (see {@link testRequest}). */
  request: Pick<AroundRequest, "caps" | "heuristicTests" | "testEvidence">,
  opts: HookOptions,
  deps: HookDeps,
): Promise<AroundResult[] | undefined> {
  const debug = deps.debug ?? (() => {});
  const roots = resolveRoots(opts.worktree ?? ctx.repoRoot, opts, deps);
  const read = deps.readFile ?? defaultReadFile;
  const showHead = deps.showHead ?? gitShowHead;
  const gather = gatherWith(deps, opts);
  const files = new SourceFiles(roots.sourceRoot);

  // A call the working tree's diff wrote in, anywhere from its first line to
  // its last, was already edited; so was one that starts next to a written line.
  const written = new Map<string, OldRange[]>();
  for (const f of ctx.files) {
    if (!f.newPath || !f.newRanges?.length) continue;
    // Any file, test files too: this asks where callers were edited, not what to report on.
    const rel = workspacePath(roots, path.join(ctx.repoRoot, f.newPath));
    if (rel) written.set(rel, f.newRanges);
  }
  const classify: ClassifyOptions | undefined = mode === "interface"
    ? {
      minConfidence: minConfidence(opts.env ?? process.env),
      // A removed name is reported as ever: an edit in a test, docs or example
      // file does not count as an update of a caller there.
      touched: (p, { line, end, last }, change) => (change !== "removed" || isSourcePath(p))
        && (written.get(p) ?? []).some((r) => (line >= r.start - 1 && line <= r.end + 1)
          || (r.insertion ? r.start >= line && r.end <= end : r.start <= last && r.end >= line)),
    }
    : undefined;

  const requests: AroundRequest[] = [];
  for (const f of ctx.files) {
    if (requests.length >= MAX_FILES) break;
    if (!f.oldPath) continue; // new file: nothing in the graph
    const relPath = graphPath(roots, path.join(ctx.repoRoot, f.oldPath));
    if (!relPath) { debug(`skip ${f.oldPath}`); continue; }
    const head = showHead(ctx.repoRoot, f.oldPath);
    if (head === undefined) continue;
    const current = f.newPath ? read(path.join(ctx.repoRoot, f.newPath)) ?? "" : "";
    requests.push({
      relPath, ranges: f.oldRanges, anchorLines: head.split("\n"), currentLines: current.split("\n"), files,
      ...toldIds(relPath, ctx.already),
      ...request,
      ...(classify ? { classify } : {}),
    });
    debug(`${relPath} old-side ${JSON.stringify(f.oldRanges)}`);
  }
  if (requests.length === 0) return undefined;
  const settled = await Promise.allSettled(requests.map((r) => gather(r)));
  return settled.flatMap((s, i) => {
    if (s.status === "fulfilled") return [s.value];
    debug(`${requests[i].relPath}: ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`);
    return [];
  });
}

// ── The check before Stop (`ix hook claude-stop`) ───────────────────────────

/** Rows asked for at Stop: more callers per symbol, and more symbols, than after an edit. */
export const STOP_CAPS = { symbols: 5, callers: 5, users: 3, tests: 0, importers: 0 };
/** Symbols listed at Stop, across all files. */
const STOP_MAX_SYMBOLS = 5;
const STOP_END = "If these are intended, say so and stop.";

function stopLead(sites: number): string {
  return `Ix: before you finish, ${sites} call ${plural(sites, "site", "sites")} may still use the old form of what you changed:`;
}

/** What is still unresolved when the agent stops. */
export interface StopCheck {
  /** The text for the agent, within the budget. */
  text: string;
  /**
   * The unresolved set, one line per symbol key and per site
   * (`path:line`), in order: two checks with the same set are the same
   * finding.
   */
  unresolved: string[];
  /** The `path#id` keys of the symbols listed. */
  keys: string[];
  /** Call sites counted in the lead line. */
  sites: number;
  notes: string[];
  symbols: SymbolLog[];
  renderedTokens: number;
}

/**
 * The end-of-task check: every file the working tree's diff changed, all of
 * its symbols (whatever the post-edit hook already said), classified as in
 * the `interface` mode. Undefined when no interface change has an untouched
 * dependent above the bar -- or on any failure: this never stands between
 * the agent and stopping without a reason. Never throws.
 */
export async function checkBeforeStop(
  ctx: { repoRoot: string; files: FileDiff[] },
  opts: HookOptions = {},
  deps: HookDeps = {},
): Promise<StopCheck | undefined> {
  const debug = deps.debug ?? (() => {});
  try {
    const results = await gatherChangedFiles({ ...ctx, already: new Set() }, "interface", { caps: STOP_CAPS }, opts, deps);
    if (results === undefined) return undefined;
    const { blocks, notes, logs } = interfaceBlocks(results, STOP_MAX_SYMBOLS, { sitesOnly: true });
    if (blocks.length === 0) { debug("nothing unresolved"); return undefined; }
    const budget = opts.budget ?? DEFAULT_TOKEN_BUDGET;
    // The lead's count is not known until the blocks are fitted: leave room for a long one.
    const frame = estimateTokens(stopLead(9999)) + estimateTokens(STOP_END) + 2;
    const fitted = fitInterfaceBlocks(blocks, Math.max(40, budget - frame));
    const listed = blocks.slice(0, fitted.shown.length);
    const sites = listed.reduce((n, b) => n + b.total, 0);
    const text = [stopLead(sites), fitted.text, STOP_END].join("\n");
    listed.forEach((b, i) => {
      const log = logs.find((l) => l.symbol === `${b.path}#${b.symbol.name}`)!;
      log.shown = fitted.shown[i];
      log.tiers = b.sites.slice(0, fitted.shown[i]).map((r) => r.tier ?? "unknown");
      notes.push(`${b.path}#${b.symbol.name}: unresolved ${b.symbol.change!.kind}`);
    });
    const unresolved = listed.flatMap((b) => [b.key, ...b.sites.map((r) => `${r.path}:${r.line ?? ""}`)]);
    return {
      text, unresolved, keys: listed.map((b) => b.key), sites, notes, symbols: logs, renderedTokens: estimateTokens(text),
    };
  } catch (err) {
    debug(`failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

function testContext(roots: Roots, opts: HookOptions, already: Iterable<string> = [], cwd?: string): TestContext {
  const env = opts.env ?? process.env;
  return {
    on: testsEnabled(env),
    root: roots.sourceRoot,
    from: cwd && path.isAbsolute(cwd) ? cwd : roots.sourceRoot,
    already: new Set(already),
    minConfidence: minConfidence(env),
  };
}

/**
 * Outside a git repository there is no diff, and only an Edit / MultiEdit /
 * Write says what changed: located from its own patch, the pre-edit side when
 * the pre-edit text is there (see {@link locateEdit}). Never throws.
 *
 * With no diff to say which lines were updated, a dependent in a file the
 * edit tools already wrote this session (`editedFiles`, absolute paths)
 * counts as updated.
 */
export async function reportToolEdit(
  input: PostToolUseInput, already: Set<string>, opts: HookOptions = {}, deps: HookDeps = {},
  editedFiles: string[] = [],
  suggestedTests: string[] = [],
): Promise<HookOutcome> {
  const debug = deps.debug ?? (() => {});
  try {
    if (!EDIT_TOOLS.has(input.tool_name ?? "")) { debug(`tool ${input.tool_name} is not an edit`); return NOTHING; }
    const filePathRaw = input.tool_input?.file_path ?? input.tool_response?.filePath;
    if (!filePathRaw) { debug("no file_path"); return NOTHING; }
    const base = input.cwd && path.isAbsolute(input.cwd) ? input.cwd : process.cwd();
    const filePath = path.resolve(base, filePathRaw);
    const roots = resolveRoots(opts.worktree ?? path.dirname(filePath), opts, deps);
    const relPath = graphPath(roots, filePath);
    if (!relPath) { debug(`${filePath} is outside the workspace or not a source file`); return NOTHING; }

    const current = (deps.readFile ?? defaultReadFile)(filePath)
      ?? (typeof input.tool_input?.content === "string" ? input.tool_input.content : undefined);
    if (current === undefined) { debug(`cannot read ${filePath}`); return NOTHING; }
    const where = locateEdit(input, current);
    if (!where) { debug("edit not located"); return NOTHING; }

    const mode = reportMode(opts.env ?? process.env);
    const edited = new Set(editedFiles.flatMap((f) => graphPath(roots, f) ?? []));
    const classify: ClassifyOptions | undefined = mode === "interface"
      ? { minConfidence: minConfidence(opts.env ?? process.env), touched: (p) => edited.has(p) }
      : undefined;
    const tests = testContext(roots, opts, suggestedTests, base);
    const result = await gatherWith(deps, opts)({
      relPath, ranges: where.ranges, anchorLines: where.anchorLines, currentLines: current.split("\n"),
      files: new SourceFiles(roots.sourceRoot), ...toldIds(relPath, already),
      ...testRequest(tests.on, classify ? INTERFACE_CAPS : HOOK_CAPS),
      ...(classify ? { classify } : {}),
    });
    if (!hasDependents(result)) debug("no dependents");
    return reportWithTests([result], opts.budget ?? DEFAULT_TOKEN_BUDGET, mode, tests, already);
  } catch (err) {
    debug(`failed: ${err instanceof Error ? err.message : String(err)}`);
    return NOTHING;
  }
}
