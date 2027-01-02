// Copyright 2026 Ix Infrastructure Inc.

import * as path from "node:path";
import type { IxClient } from "../client/api.js";
import { activeReadScope, ensureReadScope } from "./resolve.js";
import {
  SourceFiles, anchorSpan, bareName, callerUses, callerValueUses, countDeclarations, findEdgeSite, findImports, findUses, importKeys,
  useSite, valueUses, type EdgeSite, type UseSite,
} from "./edge-sites.js";
import { callSpans, tokenLanguage, type CallSpan } from "./code-tokens.js";
import { compatibleChange, type CompatibleChange } from "./signature-compat.js";
import { rowLocation } from "./format.js";
import { checkGraphHealth, isUnhealthy, type GraphHealth } from "./graph-health.js";
import { isTestPath } from "./explain/related-files.js";
import { heuristicTests } from "./around-tests.js";
import { TYPE_REFERENCE_KINDS } from "./graph-model.js";
import { fileUri, findFileNode } from "./file-node.js";

/**
 * `ix around`: who depends on the code at a place in a file.
 *
 * Built for the moment right after an agent edits code. The edit is local; the
 * places a multi-file fix also has to touch are not, and they are exactly what
 * grep cannot list cheaply: the callers of the function just changed, the
 * files that import it, and the tests that reach it. The graph has those, so
 * this answers with them, located (`path:line` and the line itself), and small
 * enough to land in an agent's context after every edit.
 *
 * The file may be newer than the graph -- it was just edited -- so the graph's
 * spans are re-anchored to the declarations in the text the edit's lines index
 * into (see {@link placeDefs}) before any span is compared with a line.
 */

/** 1-based inclusive line range. */
export interface LineRange {
  start: number;
  end: number;
  /**
   * A pure insertion between `start` and `end` (two adjacent lines). Only a
   * definition that holds both neighbours was edited; one that merely ends on
   * `start` had a new sibling added after it.
   */
  insertion?: boolean;
}

/** A definition the graph has in the file, with its span as recorded. */
export interface FileDef {
  id: string;
  name: string;
  kind: string;
  lineStart: number;
  lineEnd: number;
  /** Contained by the file itself rather than by a class in it. */
  topLevel: boolean;
  /** The class (or other container) holding it, when it is not top-level. */
  container?: string;
  containerId?: string;
}

/** A definition placed on a text: where it is in those lines now. */
export interface PlacedDef extends FileDef {
  start: number;
  end: number;
  /** Whether a declaration of the name was found in the text (see `anchorSpan`). */
  anchored?: boolean;
  containerScope?: { start: number; end: number };
}

/**
 * What an edit did to a definition, for the post-edit hook (`classify`):
 * `removed` -- its name is no longer declared (a rename too); `signature` --
 * its declaration header changed (parameters, return type, modifiers such as
 * `export`); `members` -- a type's declarations outside its members (fields,
 * enum constants, interface members) changed; `body` -- none of these.
 */
export type ChangeKind = "removed" | "signature" | "members" | "body";

export interface SymbolChange {
  kind: ChangeKind;
  /** The header, or the changed declaration lines, before the edit (trimmed, at most 2). */
  before?: string[];
  /** The same after it. */
  after?: string[];
  /**
   * `signature` only: every call the old declaration took, the new one takes
   * too (see `signature-compat.ts`). Absent when it does not, and when that
   * cannot be told.
   */
  compatible?: CompatibleChange;
}

export interface AroundRef {
  /** Workspace-relative path of the file the dependent site is in. */
  path: string;
  line?: number;
  snippet?: string;
  /** The entity at that site (the caller), when there is one. */
  name?: string;
  /** For a test reached in two hops: the caller it calls. */
  via?: string;
  /** Evidence for a test file; multiple sources indicate agreement. */
  sources?: Array<"graph" | "import" | "naming">;
  /**
   * With `classify` (callers, users) or `testEvidence` (tests) only: how the
   * row reaches the symbol -- the edge's resolution tier (`type`, `import`,
   * ...), `same_file` for an edge inside the file, `importer` for an importer
   * that names the symbol, `via_caller` for a test reached through a caller.
   */
  tier?: string;
  /**
   * With `classify` or `testEvidence` only: the best edge confidence, when the
   * edge carries one (for a test reached through a caller, both edges' product).
   */
  confidence?: number;
}

export interface AroundSection {
  /** How many there are. `rows` is the shown prefix of them. */
  total: number;
  rows: AroundRef[];
}

export interface AroundSymbol {
  id: string;
  name: string;
  kind: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  /** Where the graph last recorded it, when the file has moved under it. */
  movedFrom?: number;
  /** Non-test callers, cross-file first, each at its call site. */
  callers: AroundSection;
  /** Files that import this file, name the symbol, and use it -- at the use. */
  users: AroundSection;
  /**
   * Test files the graph links to it: they call it, call a caller of it, or
   * import and use it. With file-level evidence gathered, each row's
   * `sources` adds `import` / `naming` when that evidence agrees.
   */
  tests: AroundSection;
  /** Other definitions in the same file with the same name. */
  sameName: Array<{ kind: string; lineStart: number; lineEnd: number }>;
  /**
   * Set when the edit is inside a class-like container but outside every
   * member the graph has: a field, an annotation, a declaration line. Such a
   * container's "callers" are mostly references to the type, so they are
   * counted, not listed.
   */
  declarations?: { lineStart: number; lineEnd: number };
  /** With `classify` only: what the edit did to it. */
  change?: SymbolChange;
  /**
   * With `classify` only: dependents left out of `callers` and `users`, rows
   * and totals -- below the confidence bar, already touched this session, or
   * calling a function whose change is `compatible`. `tests` counts the
   * confident, untouched dependents in test files, which are never listed;
   * not counted for a removed name. The last two are absent when zero.
   */
  filtered?: { belowBar: number; touched: number; compatible?: number; tests?: number };
}

/**
 * The edited lines inside container `d` that no member of it covers -- its
 * fields and declarations, which the graph does not index as definitions
 * (Java and TypeScript fields are not) -- or undefined when every edited line
 * is inside a member.
 */
export function declarationLines(
  d: PlacedDef, placed: PlacedDef[], ranges: LineRange[],
): { start: number; end: number } | undefined {
  if (!TYPE_REFERENCE_KINDS.has(d.kind.toLowerCase())) return undefined;
  const members = placed.filter((o) => o.id !== d.id && o.start >= d.start && o.end <= d.end
    && (o.end - o.start) < (d.end - d.start));
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of ranges) {
    if (r.insertion) {
      if (r.start >= d.start && r.start <= d.end && !members.some((m) => m.start <= r.start && m.end >= r.end)) {
        lo = Math.min(lo, r.start); hi = Math.max(hi, r.start);
      }
      continue;
    }
    for (let l = Math.max(r.start, d.start); l <= Math.min(r.end, d.end); l++) {
      if (!members.some((m) => l >= m.start && l <= m.end)) { lo = Math.min(lo, l); hi = Math.max(hi, l); }
    }
  }
  return lo <= hi ? { start: lo, end: hi } : undefined;
}

export interface AroundResult {
  path: string;
  /** The lines asked about, in the file's current coordinates; absent for the whole file. */
  lines?: { start: number; end: number };
  graph?: GraphHealth;
  symbols: AroundSymbol[];
  /** Every importer of the file, at its import line. */
  importers: AroundSection & { tests: number };
  /**
   * Test files that import the file or are named for it but that the graph
   * links to none of `symbols` -- file-level evidence, listed once rather
   * than under each symbol. Present only when the request asked for it.
   */
  fileTests?: AroundSection;
  /**
   * Edited definitions left out because the request excluded them (the hook's
   * "already told"); absent when none were. Lets the hook's log tell an edit
   * outside every definition from one inside a definition it already reported.
   */
  excluded?: number;
  /**
   * `ix around --tests` only: the command that runs the tests reaching these
   * symbols (see `test-select.ts`), or null when none has a known command.
   */
  testCommand?: AroundTestCommand | null;
}

export interface AroundTestCommand {
  command: string;
  tests: Array<{ path: string; name?: string; evidence: string }>;
}

export interface AroundCaps {
  symbols: number;
  callers: number;
  users: number;
  tests: number;
  importers: number;
  fileTests: number;
}

export const DEFAULT_CAPS: AroundCaps = { symbols: 3, callers: 8, users: 5, tests: 5, importers: 5, fileTests: 5 };

/**
 * How close `other` is to `edited`, smaller first: 0 for the same directory,
 * then one more for each directory you climb from `edited` to a shared one.
 *
 * Measured on 93 hook runs over SWE-PolyBench multi-file issues: a caller in
 * the edited file's own directory was a file the fix changed 10 times in 16,
 * one elsewhere 19 in 96; for importers that use the name, 5 in 10 against 3
 * in 31.
 */
export function localityRank(edited: string, other: string): number {
  const a = edited.split("/").slice(0, -1);
  const b = other.split("/").slice(0, -1);
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++;
  // Directories climbed from the edited file, plus one if `other` then goes down another.
  return (a.length - shared) + (b.length > shared ? 1 : 0);
}

/** The default token budget for rendered output: it lands in an agent's context after every edit. */
export const DEFAULT_TOKEN_BUDGET = 300;

/**
 * Callers per symbol whose call site is looked up on disk; past it a row has
 * the graph's location and no snippet. Bounds the reads of an uncapped
 * (`--format json`, `--limit 0`) answer about a heavily called symbol.
 */
const MAX_CALLER_SITES = 100;

/** Whole-file questions rank at most this many top-level definitions by caller count. */
const WHOLE_FILE_CANDIDATES = 12;
/** How far up and down an import statement is followed across lines. */
const IMPORT_STATEMENT_LINES = 40;

export class AroundError extends Error {
  constructor(readonly code: "file_not_in_graph" | "file_not_found" | "no_definitions", message: string) {
    super(message);
    this.name = "AroundError";
  }
}

// ── Targets ─────────────────────────────────────────────────────────────────

/**
 * `path`, `path:12` or `path:12-20`. A Windows drive letter is part of the
 * path, not a line.
 */
export function parseAroundTarget(target: string): { file: string; range?: LineRange } | undefined {
  const m = /^(.*?):(\d+)(?:-(\d+))?$/.exec(target);
  if (!m || /^[A-Za-z]$/.test(m[1])) return target ? { file: target } : undefined;
  const start = Number(m[2]);
  const end = m[3] !== undefined ? Number(m[3]) : start;
  if (!m[1] || start < 1 || end < start) return undefined;
  return { file: m[1], range: { start, end } };
}

/**
 * A test file, across the languages the benchmark repositories use.
 *
 * `isTestPath` knows `__tests__/` and `*.test.*`; a Python suite lives in
 * `tests/test_*.py`, a Java one in `src/test/` as `FooTest.java`. Fixtures are
 * test *data*, not tests that exercise the code, so they are left out here.
 */
export function isTestFile(file: string): boolean {
  const p = file.replace(/\\/g, "/");
  if (/(^|\/)(__fixtures__|(test-)?fixtures)\//.test(p)) return false;
  return isTestPath(p)
    || /(^|\/)(tests?|__tests__|spec|specs|src\/test)\//.test(p)
    || /(^|\/)test_[^/]+\.py$/.test(p)
    || /_test\.(py|go|rb)$/.test(p)
    || /(Test|Tests|IT|Spec)\.(java|kt|kts|scala|cs|groovy)$/.test(p);
}

// ── Placing definitions on the text ──────────────────────────────────────────

/**
 * Where each definition is in `lines` now.
 *
 * The start is re-anchored to the nearest declaration of the name
 * ({@link anchorSpan}, the step `ix read` and the edge sites use). The end
 * cannot be found that way, and shifting it by the start's delta is wrong for
 * the one definition that matters most -- the one just edited, which grew or
 * shrank. So the end keeps its distance to the next definition that started
 * after it in the graph: if `parseFoo` ended two lines before `parseBar`
 * began, it still does. The last definition in the file, with nothing after
 * it, is shifted.
 */
function findContainer(d: FileDef, defs: FileDef[]): FileDef | undefined {
  if (d.topLevel) return undefined;
  if (d.containerId) return defs.find((o) => o.id === d.containerId);
  if (d.container) return defs.find((o) => o.id !== d.id && o.name === d.container && o.lineStart <= d.lineStart && o.lineEnd >= d.lineEnd);
  return undefined;
}

export function placeDefs(defs: FileDef[], lines: string[]): PlacedDef[] {
  const parentOf = new Map<string, FileDef>();
  const topDefs: FileDef[] = [];
  const memberDefs: FileDef[] = [];
  for (const d of defs) {
    const p = findContainer(d, defs);
    if (p) {
      parentOf.set(d.id, p);
      memberDefs.push(d);
    } else {
      topDefs.push(d);
    }
  }

  const anchored = new Map<string, { start: number; end: number; anchored: boolean }>();
  for (const d of topDefs) anchored.set(d.id, anchorSpan(lines, bareName(d.name), d.lineStart, d.lineEnd));

  const topByStart = [...topDefs].sort((a, b) => a.lineStart - b.lineStart);
  const topEnd = new Map<string, number>();
  for (const d of topDefs) {
    const a = anchored.get(d.id)!;
    let end = a.end;
    const next = topByStart.find((o) => o.lineStart > d.lineEnd);
    const nextAnchor = next ? anchored.get(next.id) : undefined;
    if (next && nextAnchor?.anchored && a.anchored) {
      const estimated = nextAnchor.start - (next.lineStart - d.lineEnd);
      if (estimated >= a.start) end = estimated;
    }
    topEnd.set(d.id, Math.max(a.start, Math.min(end, lines.length || end)));
  }

  const containerScope = new Map<string, { start: number; end: number }>();
  if (lines.length > 0) {
    for (const p of topDefs) {
      const a = anchored.get(p.id)!;
      const nextAnchored = topByStart.find((o) => o.lineStart > p.lineEnd && anchored.get(o.id)?.anchored);
      if (a.anchored) {
        const end = nextAnchored ? Math.max(topEnd.get(p.id)!, anchored.get(nextAnchored.id)!.start - 1) : lines.length;
        containerScope.set(p.id, { start: a.start, end });
      } else {
        const prevAnchored = [...topByStart].reverse().find((o) => o.lineEnd < p.lineStart && anchored.get(o.id)?.anchored);
        const start = prevAnchored ? topEnd.get(prevAnchored.id)! + 1 : 1;
        const end = nextAnchored ? anchored.get(nextAnchored.id)!.start - 1 : lines.length;
        containerScope.set(p.id, { start, end });
      }
    }
  }

  for (const d of memberDefs) {
    const p = parentOf.get(d.id)!;
    anchored.set(d.id, anchorSpan(lines, bareName(d.name), d.lineStart, d.lineEnd, containerScope.get(p.id)));
  }

  const byStart = [...defs].sort((a, b) => a.lineStart - b.lineStart);
  return defs.map((d) => {
    const a = anchored.get(d.id)!;
    let end = a.end;
    const next = byStart.find((o) => o.lineStart > d.lineEnd);
    const nextAnchor = next ? anchored.get(next.id) : undefined;
    if (next && nextAnchor?.anchored && a.anchored) {
      const gap = next.lineStart - d.lineEnd;
      const estimated = nextAnchor.start - gap;
      if (estimated >= a.start) end = estimated;
    }
    const p = parentOf.get(d.id);
    const scope = p ? containerScope.get(p.id) : undefined;
    return {
      ...d,
      start: a.start,
      end: Math.max(a.start, Math.min(end, lines.length || end)),
      anchored: a.anchored,
      ...(scope ? { containerScope: scope } : {}),
    };
  });
}

// ── What an edit changed ─────────────────────────────────────────────────────

/** Lines a declaration header may span (a long parameter list), and comments or annotations skipped above it. */
const HEADER_MAX_LINES = 8;

const SKIP_ABOVE_HEADER = [
  /^\s*$/,
  /^\s*(?:\/\/|\/\*|\*|#\s|#$|"""|''')/, // comments and docstring openers
  /^\s*@[\w.]+(?:\(.*\))?\s*$/, // an annotation or decorator on its own line
  /^\s*@[\w.]+\([^)]*$/, // ... or one whose arguments go on to the next lines
  /^\s*#\[.*\]\s*$/, // a Rust attribute
];

function stripComments(line: string): string {
  return line
    .replace(/\/\*.*?\*\//g, " ")
    .replace(/(^|\s)\/\/.*$/, "$1")
    .replace(/(^|\s)#\s.*$/, "$1");
}

/** Whitespace and trailing-comma spellings that do not change a declaration. */
function normalizeHeader(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/([([])\s+/g, "$1")
    .replace(/\s+([)\],])/g, "$1")
    .replace(/,([)\]])/g, "$1")
    .trim();
}

/**
 * The declaration header of the definition starting at `start` (1-based):
 * its line joined with the next ones until the parentheses and brackets close
 * and the line ends the header -- before a `{` opening the body, at a `=>`, at
 * the `=` of an expression body, or at the end of a line (Python's `:`, an
 * interface member's `;`). At most {@link HEADER_MAX_LINES} lines; comments
 * dropped, whitespace collapsed. Comment, decorator and annotation lines
 * above the header are skipped. Undefined when there is nothing to read.
 */
export function declarationHeader(lines: string[], start: number): string | undefined {
  const i = headerLine(lines, start);
  if (i < 0 || i >= lines.length) return undefined;
  let out = "";
  let depth = 0;
  let closedParen = false;
  for (let n = 0; n < HEADER_MAX_LINES && i + n < lines.length; n++) {
    const text = stripComments(lines[i + n]);
    for (let c = 0; c < text.length; c++) {
      const ch = text[c];
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") { depth--; if (ch === ")") closedParen = true; }
      else if (depth <= 0 && ch === "{") return normalizeHeader(out) || undefined;
      else if (depth <= 0 && ch === "=" && text[c + 1] === ">") return normalizeHeader(`${out}=>`);
      else if (depth <= 0 && ch === "=" && closedParen && !/[=!<>]/.test(text[c - 1] ?? "") && text[c + 1] !== "=") {
        return normalizeHeader(`${out}=`);
      }
      out += ch;
    }
    out += " ";
    if (depth <= 0) break;
  }
  const header = normalizeHeader(out);
  return header || undefined;
}

/** The 0-based line the declaration at `start` (1-based) begins on, below its comments, decorators and annotations. */
function headerLine(lines: string[], start: number): number {
  let i = start - 1;
  let skipped = 0;
  while (i < lines.length && skipped < HEADER_MAX_LINES && SKIP_ABOVE_HEADER.some((re) => re.test(lines[i] ?? ""))) {
    // A multi-line annotation: skip to its closing parenthesis.
    if (/^\s*@/.test(lines[i]) && delimiterDepth(lines[i]) > 0) {
      let depth = delimiterDepth(lines[i]);
      while (depth > 0 && i + 1 < lines.length && skipped < HEADER_MAX_LINES) { i++; skipped++; depth += delimiterDepth(lines[i]); }
    }
    i++;
    skipped++;
  }
  return i;
}

/**
 * Whether some line still declares `name` in a form `anchorSpan` does not
 * know: a typed method (`public int name(`, `fun name(`) whose line opens a
 * body or a parameter list, or ends an expression-bodied header.
 */
function looselyDeclared(lines: string[], name: string): boolean {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^\\s*(?:[\\w$<>\\[\\],?*&:@]+\\s+)*${n}\\s*(?:<[^()]*>)?\\s*\\(`);
  return lines.some((l) => {
    if (!re.test(l)) return false;
    const t = stripComments(l).trim();
    return /[{(,:]$/.test(t) || /\)\s*(?::[^=]*)?=\s*\S/.test(t);
  });
}

/** Lines of `a` not in `b`, as a multiset, trimmed and non-empty, in order. */
function linesNotIn(a: string[], b: string[]): string[] {
  const left = new Map<string, number>();
  for (const l of b) { const t = l.trim(); if (t) left.set(t, (left.get(t) ?? 0) + 1); }
  const out: string[] = [];
  for (const l of a) {
    const t = l.trim();
    if (!t) continue;
    const n = left.get(t) ?? 0;
    if (n > 0) left.set(t, n - 1); else out.push(t);
  }
  return out;
}

/**
 * What an edit did to one definition: `anchor` is where it was in the text
 * before the edit, `current` where it is now (`anchored: false` when no
 * declaration of its name was found there), `declarations` set when the edit
 * touched a type's lines outside its members ({@link declarationLines}).
 * Anything it cannot read falls back to `body`, which the hook keeps quiet
 * about.
 */
export function classifyChange(args: {
  name: string;
  /** The file's path: its extension says which language to compare parameters in. */
  path?: string;
  anchorLines: string[];
  currentLines: string[];
  anchor: { start: number; end: number };
  current: { start: number; end: number; anchored?: boolean };
  declarations?: { start: number; end: number };
  scope?: { start: number; end: number };
}): SymbolChange {
  const bare = bareName(args.name);
  const { anchorLines, currentLines, anchor, current } = args;
  const scopeLines = args.scope
    ? args.scope.start <= args.scope.end
      ? currentLines.slice(Math.max(0, args.scope.start - 1), args.scope.end)
      : []
    : currentLines;
  if (current.anchored === false && countDeclarations(scopeLines, bare) === 0 && !looselyDeclared(scopeLines, bare)) {
    const before = declarationHeader(anchorLines, anchor.start);
    return { kind: "removed", ...(before ? { before: [before] } : {}) };
  }
  const before = declarationHeader(anchorLines, anchor.start);
  const after = declarationHeader(currentLines, current.start);
  if (before !== undefined && after !== undefined && before !== after) {
    const compatible = args.path !== undefined && current.anchored !== false
      ? compatibleChange(args.path, bare,
        { lines: anchorLines, start: headerLine(anchorLines, anchor.start) + 1 },
        { lines: currentLines, start: headerLine(currentLines, current.start) + 1 })
      : undefined;
    return { kind: "signature", before: [before], after: [after], ...(compatible ? { compatible } : {}) };
  }
  if (args.declarations) {
    // The ends are estimates; reach as far as the file grew or shrank, and
    // let the lines both sides share cancel out.
    const growth = currentLines.length - anchorLines.length;
    const was = anchorLines.slice(anchor.start - 1, anchor.end + Math.max(0, -growth));
    const now = currentLines.slice(current.start - 1, current.end + Math.max(0, growth));
    return { kind: "members", before: linesNotIn(was, now).slice(0, 2), after: linesNotIn(now, was).slice(0, 2) };
  }
  return { kind: "body" };
}

function spanOverlaps(d: PlacedDef, r: LineRange): boolean {
  if (r.insertion) return d.start <= r.start && d.end >= r.end;
  return d.start <= r.end && d.end >= r.start;
}

/**
 * The definitions an edit touched, innermost first: a method before its
 * class, a nested helper before the function around it. Ties go to the one
 * that starts first.
 *
 * A definition around one already chosen is left out unless the edit also
 * touched it outside that one: changing a method's body is not a change to
 * every user of its class, and `IxClient` has 65 of them.
 */
export function selectEdited(placed: PlacedDef[], ranges: LineRange[], cap: number): PlacedDef[] {
  const candidates = placed
    .filter((d) => ranges.some((r) => spanOverlaps(d, r)))
    .sort((a, b) => (a.end - a.start) - (b.end - b.start) || a.start - b.start);
  const chosen: PlacedDef[] = [];
  for (const d of candidates) {
    if (chosen.length >= cap) break;
    const inner = chosen.filter((c) => c.start >= d.start && c.end <= d.end);
    if (inner.length > 0 && !touchedOutside(d, ranges, inner)) continue;
    chosen.push(d);
  }
  return chosen;
}

/** Whether an edited line inside `d` falls outside every one of `inner`. */
function touchedOutside(d: PlacedDef, ranges: LineRange[], inner: PlacedDef[]): boolean {
  for (const r of ranges) {
    if (r.insertion) {
      if (spanOverlaps(d, r) && !inner.some((c) => c.start <= r.start && c.end >= r.end)) return true;
      continue;
    }
    for (let l = Math.max(r.start, d.start); l <= Math.min(r.end, d.end); l++) {
      if (!inner.some((c) => l >= c.start && l <= c.end)) return true;
    }
  }
  return false;
}

/** Top-level definitions not nested inside another one, in file order. */
export function outermostDefs(placed: PlacedDef[]): PlacedDef[] {
  return placed
    .filter((d) => d.topLevel)
    .filter((d) => !placed.some((o) => o.id !== d.id && o.start <= d.start && o.end >= d.end
      && (o.end - o.start) > (d.end - d.start)))
    .sort((a, b) => a.start - b.start);
}

// ── Import statements ───────────────────────────────────────────────────────

const STATEMENT_START = /^\s*(?:import\b|from\s|export\b|use\s|using\s|#\s*include|require\b|package\b)/;

/**
 * The whole import statement around one of its lines: `import {\n a,\n b\n}
 * from "./x.js"` matches its key on the last line and names what it imports
 * on the lines above it; Python's `from x import (\n a,\n)` the other way.
 */
export function importStatementText(lines: string[], line: number): { text: string; start: number; end: number } {
  let start = line;
  while (start > 1 && line - start < IMPORT_STATEMENT_LINES && !STATEMENT_START.test(lines[start - 1] ?? "")) start--;
  if (!STATEMENT_START.test(lines[start - 1] ?? "")) start = line;
  let end = line;
  let depth = 0;
  for (let l = start; l <= end; l++) depth += delimiterDepth(lines[l - 1] ?? "");
  while (depth > 0 && end < lines.length && end - line < IMPORT_STATEMENT_LINES) {
    end++;
    depth += delimiterDepth(lines[end - 1] ?? "");
  }
  return { text: lines.slice(start - 1, end).join(" "), start, end };
}

function delimiterDepth(text: string): number {
  let depth = 0;
  for (const ch of text) {
    if (ch === "(" || ch === "{") depth++;
    else if (ch === ")" || ch === "}") depth--;
  }
  return depth;
}

function wordIn(text: string, name: string): boolean {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$])${n}(?![\\w$])`).test(text);
}

/**
 * Where an importing file uses the symbol, or undefined when it does not.
 *
 * An importer of the file is a user of the symbol only when its import names
 * the symbol (or, for a member, the class holding it) *and* the rest of the
 * file uses the name. Both, because each alone is noise: `options.ts` is
 * imported by seventeen files, of which one uses `parseBudgetOption`, and a
 * common method name appears in files that never import its class. This is
 * also how a use the graph has no edge for is found -- a function handed to
 * a framework by name (`.option("--pick <n>", "...", parsePickOption)`).
 */
export function findUseInImporter(
  lines: string[], importLines: number[], symbol: { name: string; container?: string },
): number | undefined {
  return importerUse(lines, importLines, symbol)?.line;
}

/**
 * {@link findUseInImporter}, with every such line, and whether the import names the symbol
 * itself (`namesSymbol`) or only the class holding it. The post-edit hook
 * counts only the first as a confident user.
 */
export function importerUse(
  lines: string[], importLines: number[], symbol: { name: string; container?: string },
): { line: number; lines: number[]; namesSymbol: boolean } | undefined {
  const bare = bareName(symbol.name);
  const statements = importLines.map((l) => importStatementText(lines, l));
  const namesSymbol = statements.some((s) => wordIn(s.text, bare));
  const namesContainer = !!symbol.container && statements.some((s) => wordIn(s.text, bareName(symbol.container!)));
  if (!namesSymbol && !namesContainer) return undefined;
  const inImport = (l: number) => statements.some((s) => l >= s.start && l <= s.end);
  // Through its class only a call counts: `expand: true` in an object, or the
  // word in a help string, is not a use of `IxClient.expand`.
  const call = callPattern(bare);
  const uses = findUses(lines, bare, 1, lines.length)
    .filter((l) => !inImport(l) && (namesSymbol || call.test(lines[l - 1])));
  return uses.length === 0 ? undefined : { line: uses[0], lines: uses, namesSymbol };
}

function callPattern(name: string): RegExp {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$])${n}\\s*(?:<[^()]*>)?\\s*\\(`);
}

// ── Gathering ───────────────────────────────────────────────────────────────

export interface AroundRequest {
  /** Workspace-relative path of the file, as the graph spells its source_uri. */
  relPath: string;
  /** The lines asked about, in the coordinates of `anchorLines`. None: the whole file. */
  ranges?: LineRange[];
  /**
   * The text `ranges` index into. For a pre-edit range (the old side of a
   * patch) this is the file before the edit; otherwise the file as it is now.
   */
  anchorLines: string[];
  /** The file as it is now, for the locations reported. Defaults to `anchorLines`. */
  currentLines?: string[];
  /** Reads the dependents' files for their sites. */
  files: SourceFiles;
  caps?: Partial<AroundCaps>;
  /**
   * Ids of definitions not to report: the post-edit hook's "already told this
   * session". Applied after innermost selection, so a class whose method was
   * reported earlier does not take that method's place.
   */
  exclude?: Set<string>;
  /**
   * Ids to report on only after every other edited definition: those the hook
   * may have to come back to, which must not take a new one's place.
   */
  last?: Set<string>;
  /**
   * Also list test files that import the file or are named for it, found by
   * reading local test files. `ix around` asks for it; the post-edit hook does
   * not, so it stays cheap and reports only what the graph links to a symbol.
   */
  heuristicTests?: boolean;
  /**
   * Mark each test row with how it reaches the symbol, for test selection
   * (`test-select.ts`): `tier` (`same_file`, the edge's tier, `importer`)
   * and `confidence` -- the edge's own for a direct caller, the product of
   * both edges for a test reached through a caller. Off by default, so the
   * rows of `ix around` are unchanged unless `--tests` asks for them.
   */
  testEvidence?: boolean;
  /**
   * The post-edit hook's mode: say what the edit did to each symbol
   * (`change`), and keep in `callers` and `users` only confident dependents
   * not yet touched -- see {@link ClassifyOptions}. `ix around` never sets
   * it, so its output is unchanged.
   */
  classify?: ClassifyOptions;
}

export interface ClassifyOptions {
  /**
   * A caller in another file is kept only when its edge carries a
   * `confidence` at least this high; a caller in the same file always is.
   * An importer is kept only when its import names the symbol itself.
   */
  minConfidence: number;
  /**
   * Whether a site was already edited this session: its workspace-relative
   * path, the current lines of the call that starts there (or of the site
   * alone), and what happened to the symbol it uses.
   */
  touched?: (path: string, span: CallSpan, change: SymbolChange["kind"]) => boolean;
}

type AroundClient = Pick<IxClient, "search" | "expand" | "workspaceSystem" | "currentRevision" | "stats"> & { endpoint?: string };

function toDef(n: any, topLevel: boolean, container?: string, containerId?: string): FileDef | undefined {
  const loc = rowLocation(n);
  if (loc.lineStart === undefined) return undefined;
  return {
    id: n.id, name: String(n.name ?? ""), kind: String(n.kind ?? ""),
    lineStart: loc.lineStart, lineEnd: loc.lineEnd ?? loc.lineStart, topLevel, container,
    ...(containerId ? { containerId } : {}),
  };
}

/** The file's definitions, two levels deep (file -> class -> method). */
export function defsFromContains(fileId: string, expansion: { nodes: any[]; edges: any[] }): FileDef[] {
  const byId = new Map(expansion.nodes.map((n) => [n.id, n]));
  const parent = new Map<string, string>();
  for (const e of expansion.edges ?? []) {
    if (e?.predicate === "CONTAINS" && !parent.has(e.dst)) parent.set(e.dst, e.src);
  }
  const defs: FileDef[] = [];
  for (const n of expansion.nodes) {
    if (String(n.kind).toLowerCase() === "file" || n.id === fileId) continue;
    const p = parent.get(n.id);
    const topLevel = p === undefined || p === fileId;
    const def = toDef(n, topLevel, topLevel ? undefined : byId.get(p!)?.name, topLevel ? undefined : p);
    if (def && def.name) defs.push(def);
  }
  return defs;
}

interface CallerSets {
  hop1: any[];
  /** Per hop-1 caller id, its strongest edge to the symbol (classify only reads it). */
  edgeOf: Map<string, { confidence?: number; tier?: string }>;
  hop2: { nodes: any[]; edges: any[] };
}

/** Callers one hop back (unless already fetched), and two hops back for the tests. */
async function callerSets(
  client: AroundClient, id: string, hop1Known?: { nodes: any[]; edges?: any[] },
): Promise<CallerSets> {
  const predicates = ["CALLS", "REFERENCES"];
  const [hop1, hop2] = await Promise.all([
    hop1Known ?? client.expand(id, { direction: "in", predicates }),
    client.expand(id, { direction: "in", predicates, hops: 2 }),
  ]);
  return { hop1: hop1.nodes.filter((n: any) => n.id !== id), edgeOf: strongestEdges(id, hop1.edges ?? []), hop2 };
}

/**
 * The best-confidence edge from each caller to `id`. Cross-file edges carry
 * `attrs.confidence` and `attrs.tier` (extractor 1.28 and later); same-file
 * edges carry none.
 */
function strongestEdges(id: string, edges: any[]): Map<string, { confidence?: number; tier?: string }> {
  const out = new Map<string, { confidence?: number; tier?: string }>();
  for (const e of edges) {
    if (e?.dst !== id || typeof e?.src !== "string") continue;
    const c = typeof e.attrs?.confidence === "number" ? e.attrs.confidence : undefined;
    const tier = typeof e.attrs?.tier === "string" ? e.attrs.tier : undefined;
    const prev = out.get(e.src);
    if (!prev || (c ?? -1) > (prev.confidence ?? -1)) out.set(e.src, { confidence: c, tier });
  }
  return out;
}

/** Whether `name` is on the current line of a site: a removed name gone from it was already updated. */
function siteStillNames(files: SourceFiles, ref: AroundRef, name: string): boolean {
  if (ref.line === undefined) return false;
  const line = files.lines(ref.path)?.[ref.line - 1];
  return line !== undefined && wordIn(line, name);
}

function siteRef(row: any, site: Pick<EdgeSite, "path" | "line" | "snippet"> | undefined, extra: Partial<AroundRef> = {}): AroundRef {
  const loc = rowLocation(row);
  return {
    path: site?.path ?? loc.path ?? "",
    line: site?.line ?? loc.lineStart,
    snippet: site?.snippet,
    name: String(row?.kind ?? "").toLowerCase() === "file" ? undefined : row?.name,
    ...extra,
  };
}

/**
 * Everything `ix around` reports. Throws `WorkspaceNotMappedError` outside a
 * mapped workspace and {@link AroundError} for a file the graph does not hold.
 */
export async function gatherAround(client: AroundClient, req: AroundRequest): Promise<AroundResult> {
  const caps: AroundCaps = { ...DEFAULT_CAPS, ...req.caps };
  await ensureReadScope(client);
  const healthP = checkGraphHealth(client, activeReadScope());
  // Never let the health probe reject past a caller that stopped waiting.
  healthP.catch(() => undefined);

  // The path comes from an editor or a hook, so a unique suffix match counts.
  const file = await findFileNode(client, req.relPath, { scope: activeReadScope(), suffixMatch: true });
  if (!file) throw new AroundError("file_not_in_graph", `${req.relPath} is not in the graph.`);
  const relPath = fileUri(file) || req.relPath;

  const [contains, imported] = await Promise.all([
    client.expand(file.id, { direction: "out", predicates: ["CONTAINS"], hops: 2 }),
    client.expand(file.id, { direction: "in", predicates: ["IMPORTS"] }),
  ]);
  const defs = defsFromContains(file.id, contains);
  const anchorPlaced = placeDefs(defs, req.anchorLines);
  const current = req.currentLines && req.currentLines !== req.anchorLines
    ? new Map(placeDefs(defs, req.currentLines).map((d) => [d.id, d]))
    : new Map(anchorPlaced.map((d) => [d.id, d]));

  // Which definitions to report on.
  let chosen: PlacedDef[];
  const preloaded = new Map<string, { nodes: any[]; edges?: any[] }>();
  let alreadyReported = 0;
  if (req.ranges && req.ranges.length > 0) {
    const edited = selectEdited(anchorPlaced, req.ranges, Number.MAX_SAFE_INTEGER);
    const fresh = edited.filter((d) => !req.exclude?.has(d.id));
    alreadyReported = edited.length - fresh.length;
    if (req.last?.size) fresh.sort((a, b) => Number(req.last!.has(a.id)) - Number(req.last!.has(b.id)));
    chosen = fresh.slice(0, caps.symbols);
  } else {
    // The whole file: its outermost definitions, the most-called first, so a
    // capped answer keeps the ones with dependents.
    const candidates = outermostDefs(anchorPlaced)
      .filter((d) => !req.exclude?.has(d.id))
      .slice(0, WHOLE_FILE_CANDIDATES);
    const counts = await Promise.all(candidates.map(async (d) => {
      const r = await client.expand(d.id, { direction: "in", predicates: ["CALLS", "REFERENCES"] });
      preloaded.set(d.id, { nodes: r.nodes, edges: r.edges });
      return r.nodes.length;
    }));
    chosen = candidates
      .map((d, i) => ({ d, i, c: counts[i] }))
      .sort((a, b) => b.c - a.c || a.i - b.i)
      .slice(0, caps.symbols)
      .map(({ d }) => d);
  }

  // Importers of the file, each at its import line(s).
  const fileKeys = importKeys(path.posix.basename(relPath), "file", relPath);
  const importerRows = imported.nodes.filter((n: any) => n.id !== file.id);
  const importerLines = new Map<string, { row: any; path: string; lines: number[] }>();
  for (const row of importerRows) {
    const p = rowLocation(row).path;
    if (!p) continue;
    const lines = req.files.lines(p);
    importerLines.set(row.id, { row, path: p, lines: lines ? findImports(lines, fileKeys) : [] });
  }
  const heuristic = req.heuristicTests && chosen.length > 0
    ? heuristicTests(relPath, req.files, isTestFile, localityRank)
    : [];
  const graphTestPaths = new Set<string>();

  const symbols = await Promise.all(chosen.map(async (d): Promise<AroundSymbol> => {
    const sets = await callerSets(client, d.id, preloaded.get(d.id));
    const hop1 = sets.hop1;
    const target = { name: d.name, kind: d.kind, path: relPath };

    const nonTest = hop1.filter((r) => !isTestFile(rowLocation(r).path ?? ""));
    // Other files first (the agent has this one open), the nearest first.
    const near = (r: any) => localityRank(relPath, rowLocation(r).path ?? "");
    const crossFirst = [...nonTest].sort((a, b) =>
      Number(rowLocation(a).path === relPath) - Number(rowLocation(b).path === relPath) || near(a) - near(b));
    const here = current.get(d.id) ?? d;
    const decl = req.ranges && req.ranges.length > 0 ? declarationLines(d, anchorPlaced, req.ranges) : undefined;
    const cls = req.classify;
    const change = cls
      ? classifyChange({
        name: d.name, path: relPath, anchorLines: req.anchorLines, currentLines: req.currentLines ?? req.anchorLines,
        anchor: d, current: here, declarations: decl, scope: here.containerScope,
      })
      : undefined;
    const filtered: NonNullable<AroundSymbol["filtered"]> = { belowBar: 0, touched: 0 };
    const compatible = change?.compatible;
    // Whoever is handed the function chooses its arguments, and may already
    // pass one more than it used to take: `rows.map(parse)`. Python's
    // callables take exactly what they are given.
    const mayFillNew = !!compatible && compatible.added > 0 && tokenLanguage(relPath) !== "python";
    /** Whether the agent edited the use on this line; of several calls there, every one. */
    const isTouched = (p: string, lines: string[] | null | undefined, line: number): boolean => {
      if (!change || !cls?.touched) return false;
      const spans = change.kind !== "removed" && lines ? callSpans(lines, line, bareName(d.name), p) : [];
      return (spans.length > 0 ? spans : [{ line, end: line, last: line }]).every((s) => cls.touched!(p, s, change.kind));
    };
    /** The first of these uses the agent has not edited, or undefined when it edited them all. */
    const firstUntouched = (p: string, lines: string[], uses: number[]): UseSite | undefined => {
      const l = uses.find((u) => !isTouched(p, lines, u));
      return l === undefined ? undefined : useSite(lines, l);
    };
    /**
     * What to show of a dependent, given where it uses the symbol: "touched"
     * once the agent edited it, "compatible" when the change leaves it valid.
     *
     * After a signature change every call has to be looked at, so one edited
     * call does not stand for the next; elsewhere, and for a use that is no
     * call, the first one stands for the dependent, as it is printed.
     * A removed name is a question of its line only: editing the arguments of
     * a call to it does not fix the call, and a line that no longer says the
     * name was already updated.
     */
    const dependent = (
      ref: AroundRef, lines: string[] | null | undefined, uses: number[], values: () => number[],
    ): AroundRef | "touched" | "compatible" => {
      if (change?.kind === "removed" && !siteStillNames(req.files, ref, bareName(d.name))) return "touched";
      if (change?.kind === "signature" && lines && uses.length > 0) {
        const isCall = callPattern(bareName(d.name)).test(lines[uses[0] - 1]);
        const open = firstUntouched(ref.path, lines, isCall ? uses : uses.slice(0, 1));
        if (compatible) {
          const passed = mayFillNew ? firstUntouched(ref.path, lines, values()) : undefined;
          return passed ? { ...ref, ...passed } : open ? "compatible" : "touched";
        }
        return open ? { ...ref, ...open } : "touched";
      }
      if (ref.line !== undefined && isTouched(ref.path, lines, ref.line)) return "touched";
      return compatible ? "compatible" : ref;
    };
    const callerDependent = (row: any, i: number, extra: Partial<AroundRef> = {}): ReturnType<typeof dependent> => {
      if (i >= MAX_CALLER_SITES) return dependent(siteRef(row, undefined, extra), undefined, [], () => []);
      const found = change?.kind === "signature" ? safely(() => callerUses(row, target, req.files)) : undefined;
      const ref = siteRef(row, safeSite("callers", row, target, req.files), extra);
      return dependent(ref, found?.lines ?? req.files.lines(ref.path), found?.uses ?? [],
        () => safely(() => callerValueUses(row, target, req.files)) ?? []);
    };
    const isConfident = (row: any): boolean => rowLocation(row).path === relPath
      || (sets.edgeOf.get(row.id)?.confidence ?? -1) >= cls!.minConfidence;

    const keep = (into: AroundRef[], found: ReturnType<typeof dependent>): void => {
      if (found === "touched") filtered.touched++;
      else if (found === "compatible") filtered.compatible = (filtered.compatible ?? 0) + 1;
      else into.push(found);
    };
    const countTest = (found: ReturnType<typeof dependent>): void => {
      if (found !== "touched") filtered.tests = (filtered.tests ?? 0) + 1;
    };

    let callers: AroundRef[];
    let callerTotal: number;
    if (!cls) {
      callers = crossFirst.slice(0, caps.callers)
        .map((row, i) => siteRef(row, i < MAX_CALLER_SITES ? safeSite("callers", row, target, req.files) : undefined));
      callerTotal = nonTest.length;
    } else {
      // Only confident callers: one in this file, or one whose edge clears the bar.
      const confident = crossFirst.filter(isConfident);
      filtered.belowBar += crossFirst.length - confident.length;
      const kept: AroundRef[] = [];
      confident.forEach((row, i) => {
        const edge = sets.edgeOf.get(row.id);
        const tier = rowLocation(row).path === relPath ? "same_file" : edge?.tier;
        keep(kept, callerDependent(row, i, {
          ...(tier ? { tier } : {}),
          ...(edge?.confidence !== undefined ? { confidence: edge.confidence } : {}),
        }));
      });
      // Callers in test files are not listed (the edit hooks leave tests to
      // the agent), so say how many of them there are.
      if (change!.kind !== "removed" && change!.kind !== "body") {
        hop1.filter((row) => isTestFile(rowLocation(row).path ?? "") && isConfident(row))
          .forEach((row, i) => countTest(callerDependent(row, i)));
      }
      callers = kept.slice(0, caps.callers);
      callerTotal = kept.length;
    }
    // Every caller's file, below the bar too: one does not come back as a user.
    const callerPaths = new Set(hop1.map((r) => rowLocation(r).path));

    // Tests: callers that are tests, then tests calling a caller, then test
    // files that import the file and use the symbol. One row per test file.
    const tests = new Map<string, AroundRef>();
    const withEvidence = req.testEvidence ?? false;
    // An edge inside one file carries no confidence and needs none.
    const edgeConfidence = (from: string, to: string, edge?: { confidence?: number }): number | undefined =>
      from !== "" && from === to ? 1 : edge?.confidence;
    for (const row of hop1) {
      const p = rowLocation(row).path ?? "";
      if (!isTestFile(p) || tests.has(p)) continue;
      const edge = sets.edgeOf.get(row.id);
      const confidence = withEvidence ? edgeConfidence(p, relPath, edge) : undefined;
      tests.set(p, siteRef(row, safeSite("callers", row, target, req.files), withEvidence
        ? { tier: p === relPath ? "same_file" : edge?.tier ?? "unknown", ...(confidence !== undefined ? { confidence } : {}) }
        : {}));
    }
    const hop1Ids = new Map(hop1.map((r) => [r.id, r]));
    const hop2ById = new Map(sets.hop2.nodes.map((n: any) => [n.id, n]));
    for (const e of sets.hop2.edges ?? []) {
      const via = hop1Ids.get(e?.dst);
      const row = hop2ById.get(e?.src);
      if (!via || !row || row.id === d.id) continue;
      const p = rowLocation(row).path ?? "";
      if (!isTestFile(p) || tests.has(p)) continue;
      const viaPath = rowLocation(via).path ?? "";
      const viaTarget = { name: via.name, kind: via.kind, path: viaPath };
      let evidence: Partial<AroundRef> = {};
      if (withEvidence) {
        const first = edgeConfidence(viaPath, relPath, sets.edgeOf.get(via.id));
        const second = edgeConfidence(p, viaPath, typeof e?.attrs?.confidence === "number" ? { confidence: e.attrs.confidence } : undefined);
        evidence = { tier: "via_caller", ...(first !== undefined && second !== undefined ? { confidence: first * second } : {}) };
      }
      tests.set(p, siteRef(row, safeSite("callers", row, viaTarget, req.files), { via: via.name, ...evidence }));
    }

    const users: AroundRef[] = [];
    for (const { path: p, lines } of importerLines.values()) {
      if (callerPaths.has(p) && !isTestFile(p)) continue;
      const text = req.files.lines(p);
      if (!text || lines.length === 0) continue;
      const found = importerUse(text, lines, d);
      if (found === undefined) continue;
      const use = found.line;
      const ref: AroundRef = { path: p, line: use, snippet: text[use - 1].trim() };
      const importerDependent = (): ReturnType<typeof dependent> => dependent(
        { ...ref, tier: "importer" }, text, found.lines, () => valueUses(text, bareName(d.name)));
      if (isTestFile(p)) {
        if (cls && change!.kind !== "removed" && change!.kind !== "body" && found.namesSymbol && !callerPaths.has(p)) countTest(importerDependent());
        if (!tests.has(p)) tests.set(p, withEvidence ? { ...ref, tier: "importer" } : ref);
        continue;
      }
      if (!cls) { users.push(ref); continue; }
      // Confident only when the import names the symbol, not just its class.
      if (!found.namesSymbol) { filtered.belowBar++; continue; }
      keep(users, importerDependent());
    }

    const sameName = defs
      .filter((o) => o.id !== d.id && bareName(o.name) === bareName(d.name))
      .map((o) => {
        const c = current.get(o.id);
        return { kind: o.kind, lineStart: c?.start ?? o.lineStart, lineEnd: c?.end ?? o.lineEnd };
      });
    // Sources only when file-level evidence was gathered: without it every row
    // is graph evidence and the tag would only cost the hook budget. File-level
    // evidence only tags a graph row here; a test the graph links to no symbol
    // goes to the file's own list, so it is neither repeated under each symbol
    // nor read as a call to one.
    if (req.heuristicTests) {
      for (const ref of tests.values()) ref.sources = ["graph"];
      for (const ref of heuristic) tests.get(ref.path)?.sources!.push(...ref.sources!);
    }
    for (const p of tests.keys()) graphTestPaths.add(p);
    // Graph agreeing with a file-level source first, then graph alone, each in graph order.
    const testRows = [...tests.values()].sort((a, b) =>
      Number((a.sources?.length ?? 1) === 1) - Number((b.sources?.length ?? 1) === 1));
    // In the current file's coordinates, like the symbol's own span.
    const shift = here.start - d.start;
    return {
      id: d.id,
      name: d.name,
      kind: d.kind,
      path: relPath,
      lineStart: here.start,
      lineEnd: here.end,
      movedFrom: here.start !== d.lineStart ? d.lineStart : undefined,
      callers: { total: callerTotal, rows: callers },
      users: {
        total: users.length,
        rows: [...users].sort((x, y) => localityRank(relPath, x.path) - localityRank(relPath, y.path)).slice(0, caps.users),
      },
      tests: { total: testRows.length, rows: testRows.slice(0, caps.tests) },
      sameName,
      ...(decl ? { declarations: { lineStart: decl.start + shift, lineEnd: decl.end + shift } } : {}),
      ...(change ? { change, filtered } : {}),
    };
  }));

  const importerList = [...importerLines.values()];
  const importers = {
    total: importerList.length,
    tests: importerList.filter((i) => isTestFile(i.path)).length,
    rows: importerList
      .filter((i) => !isTestFile(i.path))
      .slice(0, caps.importers)
      .map((i) => {
        const text = req.files.lines(i.path);
        const line = i.lines[0];
        return { path: i.path, line, snippet: line && text ? text[line - 1].trim() : undefined };
      }),
  };

  // Import and naming, import, naming; nearest first within each, so a
  // same-named test elsewhere never outranks one beside the file.
  const fileRank = (r: AroundRef) => r.sources!.includes("import") ? (r.sources!.length > 1 ? 0 : 1) : 2;
  const fileTestRows = heuristic
    .filter((r) => !graphTestPaths.has(r.path))
    .sort((a, b) => fileRank(a) - fileRank(b) || localityRank(relPath, a.path) - localityRank(relPath, b.path));

  const health = await healthP.catch(() => undefined);
  return {
    path: relPath,
    graph: isUnhealthy(health) ? health : undefined,
    symbols,
    importers,
    ...(req.heuristicTests ? { fileTests: { total: fileTestRows.length, rows: fileTestRows.slice(0, caps.fileTests) } } : {}),
    ...(alreadyReported > 0 ? { excluded: alreadyReported } : {}),
  };
}

function safely<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}

function safeSite(relation: "callers", row: any, target: { name: string; kind?: string; path?: string }, files: SourceFiles): EdgeSite | undefined {
  return safely(() => findEdgeSite(relation, row, target, files));
}

// ── Sizing ──────────────────────────────────────────────────────────────────

/** The estimate the budget is held to: four characters a token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Any dependents at all: nothing to say otherwise. */
export function hasDependents(result: AroundResult): boolean {
  return result.symbols.some((s) => s.callers.total + s.users.total + s.tests.total > 0);
}

function withCaps(result: AroundResult, caps: AroundCaps, snippetChars: number): AroundResult {
  const trimRef = (r: AroundRef): AroundRef => ({
    ...r,
    snippet: r.snippet && r.snippet.length > snippetChars ? `${r.snippet.slice(0, snippetChars - 1)}…` : r.snippet,
  });
  return {
    ...result,
    symbols: result.symbols.slice(0, caps.symbols).map((s) => ({
      ...s,
      callers: { total: s.callers.total, rows: s.callers.rows.slice(0, caps.callers).map(trimRef) },
      users: { total: s.users.total, rows: s.users.rows.slice(0, caps.users).map(trimRef) },
      tests: { total: s.tests.total, rows: s.tests.rows.slice(0, caps.tests).map(trimRef) },
    })),
    importers: { ...result.importers, rows: result.importers.rows.slice(0, caps.importers).map(trimRef) },
    ...(result.fileTests
      ? { fileTests: { total: result.fileTests.total, rows: result.fileTests.rows.slice(0, caps.fileTests).map(trimRef) } }
      : {}),
  };
}

/**
 * Cut the answer until its rendering fits `budget` tokens, least useful first:
 * the file-level importer rows (the count stays), then long snippets, then the
 * file-level test rows down to one, then rows from each list down to a floor,
 * then symbols, then everything down to one row. Totals are kept, so what was
 * cut reads as "N of M", never as absence.
 */
export function fitToBudget(
  result: AroundResult,
  render: (r: AroundResult) => string,
  budget: number,
  start: Partial<AroundCaps> = {},
): AroundResult {
  const caps: AroundCaps = { ...DEFAULT_CAPS, ...start };
  // Unlimited/large CLI limits must shrink from actual row counts, not Infinity.
  caps.symbols = Math.min(caps.symbols, result.symbols.length);
  for (const key of ["callers", "users", "tests"] as const) {
    caps[key] = Math.min(caps[key], Math.max(0, ...result.symbols.map((s) => s[key].rows.length)));
  }
  caps.importers = Math.min(caps.importers, result.importers.rows.length);
  caps.fileTests = Math.min(caps.fileTests, result.fileTests?.rows.length ?? 0);
  let snippet = 100;
  const fits = () => {
    const fitted = withCaps(result, caps, snippet);
    return estimateTokens(render(fitted)) <= budget ? fitted : undefined;
  };
  const shrink = (keys: Array<keyof AroundCaps>, floor: number): AroundResult | undefined => {
    for (;;) {
      const key = keys.filter((k) => caps[k] > floor).sort((a, b) => caps[b] - caps[a])[0];
      if (!key) return undefined;
      caps[key]--;
      const fitted = fits();
      if (fitted) return fitted;
    }
  };
  const steps: Array<() => AroundResult | undefined> = [
    fits,
    () => shrink(["importers"], 0),
    () => { snippet = 70; return fits(); },
    () => shrink(["fileTests"], 1),
    () => shrink(["callers", "users", "tests"], 3),
    () => shrink(["callers", "users", "tests"], 2),
    () => { while (caps.symbols > 1) { caps.symbols--; const f = fits(); if (f) return f; } return undefined; },
    () => shrink(["callers", "users", "tests"], 1),
    () => { snippet = 40; return fits(); },
  ];
  for (const step of steps) {
    const fitted = step();
    if (fitted) return fitted;
  }
  return withCaps(result, caps, snippet);
}
