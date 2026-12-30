// Copyright 2026 Ix Infrastructure Inc.

/**
 * Reads the C# code that tree-sitter-c-sharp 0.25 skips.
 *
 * The grammar reads the first branch of every `#if` and lexes the rest, from
 * `#elif` or `#else` to `#endif`, as one `preproc_else` token. Whatever those
 * branches declare, import or call is not in the tree.
 *
 * The file's own parse stays the authority for everything it did read. Each
 * skipped branch is parsed in place, with the other branches of its group
 * blanked, and only what is written inside that branch is taken from that
 * parse. So nothing outside a branch can be read twice, or read differently
 * because of one.
 */

interface Span { start: number; end: number }

/** A skipped branch: its offsets, and its last line (1-based). */
export interface SkippedBranch extends Span { startLine: number; endLine: number }

/** A query match read from a skipped branch. */
export interface BranchMatch { pattern: number; captures: any[]; branch: SkippedBranch }

export interface SkippedBranchReading {
  matches: BranchMatch[];
  /** False when time ran out with branches unread, or a branch had syntax errors. */
  clean: boolean;
}

interface Group extends Span {
  condition: string;
  /** How many groups enclose this one. */
  depth: number;
  alternatives: Span[];
}

const DIRECTIVE = /^[ \t]*#[ \t]*(if|elif|else|endif)\b.*$/gm;

/**
 * The capture that says where a match is written. A declaration can start
 * outside the branch that names it, and a class can take only its base list
 * from a branch, so the outer node does not say it.
 */
const ANCHORS = ['heritage.extends', 'name', 'call.name', 'import.source', 'reference.type'];

const lineStart = (text: string, index: number): number => text.lastIndexOf('\n', index - 1) + 1;
const lineEnd = (text: string, index: number): number => {
  const end = text.indexOf('\n', index);
  return end === -1 ? text.length : end + 1;
};
const contains = (span: Span, index: number): boolean => index >= span.start && index < span.end;

/** The branches inside one `preproc_else` token, without their directive lines. */
function splitSkipped(text: string, skipped: Span): Span[] {
  const branches: Span[] = [];
  let depth = 0;
  let open = -1;
  // Inside skipped text C# itself looks at nothing but directives, so a line
  // scan is exact here, comments and strings included.
  for (const match of text.slice(skipped.start, skipped.end).matchAll(DIRECTIVE)) {
    const at = skipped.start + match.index;
    if (match[1] === 'if') depth++;
    else if (match[1] === 'endif') depth--;
    else if (depth === 0) {
      if (open !== -1) branches.push({ start: open, end: at });
      open = Math.min(lineEnd(text, at), skipped.end);
    }
  }
  if (open !== -1) branches.push({ start: open, end: skipped.end });
  return branches;
}

/** The conditional groups of a tree. Positions come from its tokens, so a `#if` in a comment is not one. */
function conditionalGroups(text: string, root: any): Group[] {
  const groups: Group[] = [];
  const open: Group[] = [];
  for (const node of root.descendantsOfType(['preproc_if', 'preproc_else', 'preproc_endif'])) {
    if (node.type === 'preproc_if') {
      const start = lineStart(text, node.startIndex);
      const condition = text.slice(node.startIndex, node.endIndex)
        .replace(/^#?\s*if\b/, '').replace(/\/\/.*/, '').replace(/\s+/g, '');
      open.push({ start, end: start, condition, depth: open.length, alternatives: [] });
    } else if (node.type === 'preproc_else') {
      const group = open[open.length - 1];
      if (group) group.alternatives = splitSkipped(text, { start: lineStart(text, node.startIndex), end: lineStart(text, node.endIndex) });
    } else {
      const group = open.pop();
      if (!group) continue;
      group.end = lineEnd(text, node.startIndex);
      groups.push(group);
    }
  }
  return groups;
}

/** `text` with spaces over `span`, except over `keep`. Offsets and lines do not move. */
function blank(text: string, spans: Array<Span & { keep?: Span }>): string {
  let out = '';
  let at = 0;
  const cover = (to: number): void => { out += text.slice(at, to).replace(/[^\r\n]/g, ' '); at = to; };
  const copy = (to: number): void => { out += text.slice(at, to); at = to; };
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    if (span.start < at) continue;
    copy(span.start);
    if (span.keep) {
      cover(span.keep.start);
      copy(span.keep.end);
    }
    cover(span.end);
  }
  copy(text.length);
  return out;
}

/** Whether a syntax error touches one of `spans`. */
function hasErrorIn(node: any, spans: Span[]): boolean {
  if (!node.hasError) return false;
  if (!spans.some(span => node.startIndex < span.end && node.endIndex >= span.start)) return false;
  if (node.isError || node.isMissing) return true;
  return node.children.some((child: any) => hasErrorIn(child, spans));
}

/**
 * Everything the skipped branches of `source` contain.
 *
 * Groups that do not enclose one another are read together, the second branch
 * of each in one parse, the third of each in the next, so a file needs about as
 * many parses as its longest group has branches. A branch may hold groups of
 * its own; those are skipped again in its parse, and read the same way after.
 */
export function readSkippedBranches(
  source: string,
  root: any,
  parse: (text: string) => any,
  matchesOf: (root: any) => any[],
  hasTime: () => boolean,
): SkippedBranchReading {
  const matches: BranchMatch[] = [];
  let clean = true;
  const queue: Array<{ text: string; root: any; within: Span[] }> =
    [{ text: source, root, within: [{ start: 0, end: source.length }] }];

  for (let item = queue.shift(); item; item = queue.shift()) {
    const { text, within } = item;
    const groups = conditionalGroups(text, item.root);
    const unread = groups.filter(g => g.alternatives.length > 0 && within.some(span => contains(span, g.start)));

    for (const depth of new Set(unread.map(g => g.depth))) {
      const level = unread.filter(g => g.depth === depth);
      const rounds = Math.max(...level.map(g => g.alternatives.length));
      for (let round = 0; round < rounds; round++) {
        if (!hasTime()) return { matches, clean: false };

        const chosen = level.filter(g => round < g.alternatives.length);
        const conditions = new Set(chosen.map(g => g.condition));
        const variant = blank(text, [
          ...chosen.map(g => ({ start: g.start, end: g.end, keep: g.alternatives[round] })),
          // `#if A` around an opening brace and again around its closing one:
          // where the first is off, so is the second.
          ...groups.filter(g => g.alternatives.length === 0 && conditions.has(g.condition)),
        ]);
        const variantRoot = parse(variant);

        const branches = chosen.map(g => {
          const { start, end } = g.alternatives[round];
          const startLine = countLines(source, start) + 1;
          return { start, end, startLine, endLine: Math.max(startLine, startLine + countLines(source.slice(start, end), end - start) - 1) };
        });
        for (const match of matchesOf(variantRoot)) {
          const anchor = ANCHORS.map(name => match.captures.find((c: any) => c.name === name)).find(Boolean);
          const branch = anchor && branches.find(b => contains(b, anchor.node.startIndex));
          if (branch) matches.push({ pattern: match.pattern, captures: match.captures, branch });
        }
        if (hasErrorIn(variantRoot, branches)) clean = false;
        queue.push({ text: variant, root: variantRoot, within: branches });
      }
    }
  }
  return { matches, clean };
}

/** Newlines in `text` before `end`. */
function countLines(text: string, end: number): number {
  let count = 0;
  for (let at = text.indexOf('\n'); at !== -1 && at < end; at = text.indexOf('\n', at + 1)) count++;
  return count;
}
