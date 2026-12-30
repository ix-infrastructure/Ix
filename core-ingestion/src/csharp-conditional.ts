// Copyright 2026 Ix Infrastructure Inc.

/**
 * Reads the C# code that tree-sitter-c-sharp 0.25 skips.
 *
 * The grammar reads the first branch of every `#if` and lexes the rest, from
 * `#elif` or `#else` to `#endif`, as one `preproc_else` token. Whatever those
 * branches declare, import or call is not in the tree.
 *
 * One parse, normally the file's own, is the authority for everything it read.
 * Each branch it did not read is parsed in place, and only what is written
 * inside that branch is taken from that parse. So nothing outside a branch can
 * be read twice, or read differently because of one.
 *
 * A branch is always read in a configuration that could be built: its
 * condition is solved for, and every other group that tests the same symbols
 * follows. `#if A` around an opening brace and again around its closing one
 * therefore stay together.
 */

interface Span { start: number; end: number }

/** A branch read on its own: its offsets, and its first and last lines (1-based). */
export interface SkippedBranch extends Span { startLine: number; endLine: number }

/** A query match. `branch` is set when it was read from a branch the main parse did not read. */
export interface ConditionalMatch { pattern: number; captures: any[]; branch?: SkippedBranch }

export interface ConditionalReading {
  matches: ConditionalMatch[];
  /** False when something read had syntax errors, or time ran out with branches unread. */
  clean: boolean;
}

// ── Conditions ──────────────────────────────────────────────────────────────

type Condition =
  | { op: 'symbol'; name: string }
  | { op: 'constant'; value: boolean }
  | { op: '!'; a: Condition }
  | { op: '&&' | '||' | '==' | '!='; a: Condition; b: Condition };

type Symbols = ReadonlyMap<string, boolean>;

const ALWAYS: Condition = { op: 'constant', value: true };
const PRECEDENCE: Array<Array<'||' | '&&' | '==' | '!='>> = [['||'], ['&&'], ['==', '!=']];

/** A condition that does not parse becomes one symbol, so equal texts still agree. */
function parseCondition(text: string): Condition {
  const source = text.replace(/\/\/.*/, '').trim();
  const tokens = source.match(/&&|\|\||==|!=|[!()]|[^\s!()&|=]+|\S/g) ?? [];
  let at = 0;
  const unary = (): Condition | null => {
    const token = tokens[at++];
    if (token === '!') {
      const a = unary();
      return a && { op: '!', a };
    }
    if (token === '(') {
      const inner = binary(0);
      return tokens[at++] === ')' ? inner : null;
    }
    if (token === 'true' || token === 'false') return { op: 'constant', value: token === 'true' };
    return token && /^[\p{L}\p{N}_]+$/u.test(token) ? { op: 'symbol', name: token } : null;
  };
  const binary = (level: number): Condition | null => {
    if (level === PRECEDENCE.length) return unary();
    let a = binary(level + 1);
    for (let op = PRECEDENCE[level].find(o => o === tokens[at]); a && op; op = PRECEDENCE[level].find(o => o === tokens[at])) {
      at++;
      const b = binary(level + 1);
      a = b && { op, a, b };
    }
    return a;
  };
  const condition = binary(0);
  return condition && at === tokens.length ? condition : { op: 'symbol', name: source };
}

/** The value of a condition, or undefined when it depends on a symbol not in `symbols`. */
function evaluate(condition: Condition, symbols: Symbols): boolean | undefined {
  switch (condition.op) {
    case 'constant': return condition.value;
    case 'symbol': return symbols.get(condition.name);
    case '!': {
      const a = evaluate(condition.a, symbols);
      return a === undefined ? undefined : !a;
    }
    default: {
      const a = evaluate(condition.a, symbols);
      const b = evaluate(condition.b, symbols);
      if (condition.op === '&&') return a === false || b === false ? false : a === undefined || b === undefined ? undefined : true;
      if (condition.op === '||') return a === true || b === true ? true : a === undefined || b === undefined ? undefined : false;
      if (a === undefined || b === undefined) return undefined;
      return condition.op === '==' ? a === b : a !== b;
    }
  }
}

function* symbolsOf(condition: Condition): Generator<string> {
  if (condition.op === 'symbol') yield condition.name;
  else if (condition.op !== 'constant') {
    yield* symbolsOf(condition.a);
    if (condition.op !== '!') yield* symbolsOf(condition.b);
  }
}

interface Requirement { condition: Condition; value: boolean }

/** Adds to `symbols` so that every requirement holds. When it finds no way, says so and adds nothing. */
function solve(requirements: Requirement[], symbols: Map<string, boolean>, budget = { steps: 2000 }): boolean {
  let open: Condition | undefined;
  for (const { condition, value } of requirements) {
    const actual = evaluate(condition, symbols);
    if (actual === undefined) open ??= condition;
    else if (actual !== value) return false;
  }
  if (!open) return true;
  if (budget.steps-- <= 0) return false;
  const symbol = [...symbolsOf(open)].find(name => !symbols.has(name))!;
  for (const value of [true, false]) {
    symbols.set(symbol, value);
    if (solve(requirements, symbols, budget)) return true;
  }
  symbols.delete(symbol);
  return false;
}

// ── Groups ──────────────────────────────────────────────────────────────────

/** One `#if` to its `#endif`. */
interface Group extends Span {
  branches: Array<Span & { condition: Condition }>;
  /** The branch the main parse read; -1 for none. */
  main: number;
  /** The branch of another group this one is in. */
  outer?: Target;
  /** Whether its `#endif` is missing, as while it is being typed. */
  unfinished?: boolean;
}

/** A branch to read. */
interface Target { group: Group; index: number }

// Lines end, and directives are indented, with whatever the grammar's scanner accepts.
const LINE_BREAK = /\r\n|[\n\r\u0085\u2028\u2029]/g;
const DIRECTIVE = /(?<=^|[\n\r\u0085\u2028\u2029])[^\S\n\r\u0085\u2028\u2029]*#[^\S\n\r\u0085\u2028\u2029]*(if|elif|else|endif)\b([^\n\r\u0085\u2028\u2029]*)/g;

const lineStart = (text: string, index: number): number => {
  let start = index;
  while (start > 0 && !'\n\r\u0085\u2028\u2029'.includes(text[start - 1])) start--;
  return start;
};
const nextLine = (text: string, index: number): number => {
  LINE_BREAK.lastIndex = index;
  return LINE_BREAK.test(text) ? LINE_BREAK.lastIndex : text.length;
};
const within = (span: Span, index: number): boolean => index >= span.start && index < span.end;

/** Where code that starts at `start` stops being its own: the line that closes a brace opened before it. */
function endOfBlock(text: string, start: number): number {
  let depth = 0;
  for (let at = start; at < text.length; at++) {
    if (text[at] === '{') depth++;
    else if (text[at] === '}' && --depth < 0) return Math.max(start, lineStart(text, at));
  }
  return text.length;
}

/**
 * The groups of a tree. `holderOf` says which branch of a known group an offset
 * is in, or null when groups there are not wanted. Positions come from the
 * grammar's tokens, so a `#if` in a comment or a string is not one.
 */
function findGroups(text: string, root: any, holderOf: (index: number) => Target | undefined | null): Group[] {
  const groups: Group[] = [];
  const open: Group[] = [];
  const close = (group: Group, bodyEnd: number, end: number): void => {
    group.branches[group.branches.length - 1].end = bodyEnd;
    group.end = end;
    const parent = open[open.length - 1];
    const holder = holderOf(group.start);
    if (holder === null) return;
    group.outer = parent ? { group: parent, index: parent.branches.length - 1 } : holder;
    groups.push(group);
  };
  for (const node of root.descendantsOfType(['preproc_if', 'preproc_else', 'preproc_endif'])) {
    const start = lineStart(text, node.startIndex);
    if (node.type === 'preproc_if') {
      const body = nextLine(text, node.startIndex);
      const condition = parseCondition(text.slice(start, body).replace(/^\s*#\s*if\b/, ''));
      open.push({ start, end: body, main: 0, branches: [{ start: body, end: body, condition }] });
    } else if (node.type === 'preproc_else') {
      const group = open[open.length - 1];
      if (!group) continue;
      // C# itself looks at nothing but directives in skipped text, so a line
      // scan of it is exact, comments and strings included.
      let depth = 0;
      for (const match of text.slice(start, node.endIndex).matchAll(DIRECTIVE)) {
        const at = start + match.index;
        if (match[1] === 'if') depth++;
        else if (match[1] === 'endif') depth--;
        else if (depth === 0) {
          group.branches[group.branches.length - 1].end = at;
          const body = nextLine(text, at);
          group.branches.push({ start: body, end: body, condition: match[1] === 'else' ? ALWAYS : parseCondition(match[2]) });
        }
      }
    } else {
      const group = open.pop();
      if (group) close(group, start, nextLine(text, node.startIndex));
    }
  }
  for (let group = open.pop(); group; group = open.pop()) {
    group.unfinished = true;
    const end = endOfBlock(text, group.branches[group.branches.length - 1].start);
    close(group, end, end);
  }
  return groups;
}

/** `text` with spaces over `spans`. Offsets and lines do not move. */
function blank(text: string, spans: Span[]): string {
  let out = '';
  let at = 0;
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    if (span.end <= at) continue;
    const start = Math.max(at, span.start);
    out += text.slice(at, start) + text.slice(start, span.end).replace(/[^\n\r\u0085\u2028\u2029]/g, ' ');
    at = span.end;
  }
  return out + text.slice(at);
}

// ── Matches ─────────────────────────────────────────────────────────────────

/** The captures that say something; the others mark the construct around them. */
const SAYS = new Set([
  'name', 'call.name', 'import.source', 'reference.type',
  // A class and its base list can be in different places.
  'heritage.class', 'heritage.extends',
]);

/** The last of `starts`, which ascend, that is not after `index`; -1 for none. */
function lastAtOrBefore(starts: number[], index: number): number {
  let low = -1;
  let high = starts.length;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (starts[middle] <= index) low = middle; else high = middle;
  }
  return low;
}

/** One syntax error. `beside` is the node it is a child of, for text the parser gave up on. */
interface SyntaxError extends Span { startRow: number; endRow: number; beside?: number }

/** The syntax errors of a tree, read once: walking its nodes is the slow part. */
function errorsOf(root: any): SyntaxError[] {
  const found: SyntaxError[] = [];
  // Not recursive: a long expression is a tree as deep as it is long.
  const open: Array<{ node: any; parent?: number }> = [{ node: root }];
  for (let next = open.pop(); next; next = open.pop()) {
    const { node, parent } = next;
    if (!node.hasError) continue;
    if (node.isError || node.isMissing) {
      found.push({
        start: node.startIndex, end: node.endIndex,
        startRow: node.startPosition.row, endRow: node.endPosition.row,
        beside: node.isError ? parent : undefined,
      });
    }
    for (const child of node.children) open.push({ node: child, parent: node.id });
  }
  return found;
}

const touches = (errors: SyntaxError[], span: Span): boolean =>
  errors.some(error => error.start < span.end && error.end >= span.start);

/**
 * Whether what `anchor` says, in a branch with errors, is likely made up by
 * error recovery: it, or something it is part of in the branch, is inside
 * unparsed text or shares a line with some.
 */
function isGuess(anchor: any, span: Span, errors: SyntaxError[]): boolean {
  for (let node = anchor; node && node.startIndex >= span.start && node.endIndex <= span.end; node = node.parent) {
    if (node.isError) return true;
    const parent = node.parent?.id;
    if (errors.some(error => error.beside !== undefined && error.beside === parent
      && error.startRow <= node.endPosition.row && error.endRow >= node.startPosition.row)) return true;
  }
  return false;
}

// ── Reading ─────────────────────────────────────────────────────────────────

/**
 * Every match in `source`, whichever branch it is written in. `root` is the
 * parse of `source`; `matchesOf` returns at least the matches that touch `span`.
 */
export function readConditionalCode(
  source: string,
  root: any,
  parse: (text: string) => any,
  matchesOf: (root: any, span?: Span) => any[],
  hasTime: () => boolean,
): ConditionalReading {
  let groups = findGroups(source, root, () => undefined);
  if (groups.length === 0) return { matches: matchesOf(root), clean: !root.hasError };
  let mainRoot = root;
  let clean = true;

  /** A branch and the ones it is in, outermost last. */
  const chainOf = (target: Target): Target[] => {
    const chain: Target[] = [];
    for (let next: Target | undefined = target; next; next = next.group.outer) chain.push(next);
    return chain;
  };
  const requirementsOf = (chain: Target[]): Requirement[] => chain.flatMap(({ group, index }) =>
    group.branches.slice(0, index + 1).map(({ condition }, i) => ({ condition, value: i === index })));
  const hasCode = (branch: Span): boolean => source.slice(branch.start, branch.end).trim() !== '';

  /** As many of `targets` as one configuration can have on together, and that configuration. */
  const combine = (targets: Target[]): { taken: Target[]; symbols: Symbols; forced: Map<Group, number> } => {
    const taken: Target[] = [];
    const symbols = new Map<string, boolean>();
    const forced = new Map<Group, number>();
    for (const target of targets) {
      const chain = chainOf(target);
      if (chain.some(({ group, index }) => (forced.get(group) ?? index) !== index)) continue;
      const solved = solve(requirementsOf(chain), symbols);
      // `#else` of `#if true`: no build has it, but it is still code to read.
      if (!solved && taken.length > 0) continue;
      taken.push(target);
      for (const { group, index } of chain) forced.set(group, index);
      if (!solved) break;
    }
    return { taken, symbols, forced };
  };

  /** `source` as a build with `symbols` sees it; a group they do not decide stays as in the main parse. */
  const configure = (symbols: Symbols, forced: Map<Group, number>): { text: string; chosen: Map<Group, number> } => {
    const chosen = new Map<Group, number>();
    const hidden: Span[] = [];
    for (const group of groups) {
      const values = group.branches.map(b => evaluate(b.condition, symbols));
      const taken = values.findIndex(value => value !== false);
      const undecided = taken !== -1 && values[taken] === undefined;
      const index = forced.get(group)
        ?? (undecided && (group.main === -1 || values[group.main] !== false) ? group.main : taken);
      chosen.set(group, index);
      let at = group.start;
      group.branches.forEach((branch, i) => {
        hidden.push({ start: at, end: i === index ? branch.start : branch.end });
        at = branch.end;
      });
      hidden.push({ start: at, end: group.end });
    }
    return { text: blank(source, hidden), chosen };
  };

  // The file's own parse takes the first branch of every group. That can be a
  // poor choice of what to trust for the code around them.
  let fewest = errorsOf(root).length;
  let best: { text: string; chosen: Map<Group, number> } | undefined;
  const consider = (symbols: Symbols, forced: Map<Group, number>, most: number): void => {
    const build = configure(symbols, forced);
    const candidate = parse(build.text);
    const errors = errorsOf(candidate).length;
    if (errors > most) return;
    fewest = errors;
    best = build;
    mainRoot = candidate;
  };
  // Without its `#endif`, a skipped branch takes the rest of the file with it.
  if (groups.some(group => group.unfinished && group.branches.length > 1)) consider(new Map(), new Map(), Infinity);
  // An empty first branch says nothing: `#if A`, `#else`, `class C {`, `#endif`
  // would leave the members of `C` outside any class.
  const silent = groups
    .map(group => ({ group, index: group.branches.findIndex(hasCode) }))
    .filter(({ index }) => index > 0);
  if (silent.length > 0 && hasTime()) {
    const { symbols, forced } = combine(silent);
    consider(symbols, forced, fewest);
  }
  // The first branches of `#if A` and `#if !A` make a file nobody builds.
  if (fewest > 0) {
    const names = new Set(groups.flatMap(g => g.branches.flatMap(b => [...symbolsOf(b.condition)])));
    for (const value of [true, false]) {
      if (fewest > 0 && hasTime()) consider(new Map([...names].map(name => [name, value])), new Map(), fewest - 1);
    }
  }
  if (best) {
    for (const [group, index] of best.chosen) group.main = index;
    // A group inside a branch this leaves out is found again when that is read.
    groups = groups.filter(({ outer }) => !outer || chainOf(outer).every(({ group, index }) => group.main === index));
    const known = groups;
    groups = known.concat(findGroups(best.text, mainRoot, at => known
      .filter(({ main, branches }) => main !== -1 && within(branches[main], at))
      .sort((a, b) => b.start - a.start)
      .map(group => ({ group, index: group.main }))[0]));
  }
  const mainClean = fewest === 0;
  const matches: ConditionalMatch[] = matchesOf(mainRoot);

  const lines = [0];
  for (let at = source.indexOf('\n'); at !== -1; at = source.indexOf('\n', at + 1)) lines.push(at + 1);
  const lineOf = (index: number): number => lastAtOrBefore(lines, index) + 1;

  const unreadOf = (group: Group): Target[] => group.branches
    .map((_, index) => ({ group, index }))
    .filter(({ index }) => index !== group.main && hasCode(group.branches[index]));

  /** Branches to read. Only those in one batch may share a parse. */
  const batches = [groups.flatMap(unreadOf)];
  const add = (batch: Target[]): void => { if (batch.length > 0) batches.push(batch); };

  for (let batch = batches.shift(); batch; batch = batches.shift()) {
    if (batch.length === 0) continue;
    if (!hasTime()) return { matches, clean: false };

    const { taken: targets, symbols, forced } = combine(batch);
    const taken = new Set(targets);
    add(batch.filter(target => !taken.has(target)));

    const spans = targets.map(({ group, index }) => group.branches[index]);
    const isBroken = (errors: SyntaxError[]): boolean =>
      (mainClean && errors.length > 0) || spans.some(span => touches(errors, span));
    let { text } = configure(symbols, forced);
    let tree = parse(text);
    let errors = errorsOf(tree);
    if (isBroken(errors) && hasTime()) {
      // The configuration may have turned on a branch elsewhere that is not
      // code. Try with every other group as the main parse has it.
      const other = configure(new Map(), forced).text;
      const otherTree = other === text ? tree : parse(other);
      const otherErrors = other === text ? errors : errorsOf(otherTree);
      if (otherErrors.length < errors.length) {
        text = other;
        tree = otherTree;
        errors = otherErrors;
      }
    }
    if (isBroken(errors) && targets.length > 1 && hasTime()) {
      // One branch that is not code must not spoil what the others say. Halving
      // finds it without giving every other branch a parse of its own.
      add(targets.slice(0, targets.length >> 1));
      add(targets.slice(targets.length >> 1));
      continue;
    }

    if (isBroken(errors)) clean = false;
    const branches = targets
      .map(target => ({ target, ...target.group.branches[target.index] }))
      .map(({ target, start, end }) => ({
        target, start, end, startLine: lineOf(start), endLine: lineOf(end - 1), broken: touches(errors, { start, end }),
      }))
      .sort((a, b) => a.start - b.start);
    const starts = branches.map(branch => branch.start);
    for (const match of matchesOf(tree, { start: starts[0], end: branches[branches.length - 1].end })) {
      // The match belongs to the branch that says it. Its outer node does not
      // tell: a declaration can start before the branch that names it.
      for (const { name, node } of match.captures) {
        // `new(1)` names no type; the match's `call.name` is the declared one.
        if (!SAYS.has(name) && !(name === 'call' && node.type === 'implicit_object_creation_expression')) continue;
        const branch = branches[lastAtOrBefore(starts, node.startIndex)];
        if (!branch || node.startIndex >= branch.end) continue;
        if (!(branch.broken && isGuess(node, branch, errors))) matches.push({ pattern: match.pattern, captures: match.captures, branch });
        break;
      }
    }
    // Groups inside these branches: their first branch has now been read.
    const found = findGroups(text, tree, at => {
      const branch = branches[lastAtOrBefore(starts, at)];
      return branch && at < branch.end ? branch.target : null;
    });
    groups.push(...found);
    add(found.flatMap(unreadOf));
  }
  return { matches, clean: clean && mainClean };
}
