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
export interface SkippedBranch extends Span {
  startLine: number;
  endLine: number;
  /** The innermost type around a node of the branch, other than one called `excludeName`. */
  typeAround(node: any, excludeName: string): string | null;
  /** The innermost member around a node of the branch, as `Type.member`. */
  memberAround(node: any): string | null;
}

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
function solve(requirements: Requirement[], symbols: Map<string, boolean>, budget: { steps: number }): boolean {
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

/** Comments and directives. */
const NOT_CODE = /\/\*[^]*?(?:\*\/|$)|\/\/[^\n\r\u0085\u2028\u2029]*|(?<=^|[\n\r\u0085\u2028\u2029])[^\S\n\r\u0085\u2028\u2029]*#[^\n\r\u0085\u2028\u2029]*/g;

const isBalanced = (text: string): boolean => text.split('{').length === text.split('}').length;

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
interface SyntaxError extends Span { startRow: number; endRow: number; beside?: Path; path: Path }

/** A node and the ones it is in. */
interface Path { node: any; outer?: Path; children?: Array<Span & { startRow: number; endRow: number }> }

/** The syntax errors of a tree, read once: walking its nodes is the slow part. */
function errorsOf(root: any): SyntaxError[] {
  const found: SyntaxError[] = [];
  // Not recursive: a long expression is a tree as deep as it is long.
  const open: Path[] = [{ node: root }];
  for (let path = open.pop(); path; path = open.pop()) {
    const { node, outer } = path;
    if (!node.hasError) continue;
    if (node.isError || node.isMissing) {
      found.push({
        start: node.startIndex, end: node.endIndex,
        startRow: node.startPosition.row, endRow: node.endPosition.row,
        beside: node.isError ? outer : undefined,
        path,
      });
    }
    for (const child of node.children) open.push({ node: child, outer: path });
  }
  return found;
}

const touches = (errors: SyntaxError[], span: Span): boolean =>
  errors.some(error => error.start < span.end && error.end >= span.start);

/**
 * Whether an error in `span` can have changed how code outside it was read, or
 * the other way round: it, or something it is part of, crosses an end of `span`.
 */
const spills = (errors: SyntaxError[], span: Span): boolean => errors.some(error => {
  if (error.start >= span.end || error.end < span.start) return false;
  if (error.start < span.start || error.end > span.end) return true;
  for (let path: Path | undefined = error.path; path; path = path.outer) {
    const { startIndex: start, endIndex: end } = path.node;
    if (start < span.start && end > span.end) return false;
    if (start < span.start || end > span.end) return true;
  }
  return false;
});

/**
 * Whether the declaration or type that `anchor` names is likely made up by error
 * recovery: it, or something it is part of in the branch, is inside unparsed
 * text or shares a line with some; or it needs unparsed text after the branch.
 */
function isGuess(anchor: any, span: Span, errors: SyntaxError[]): boolean {
  // Asked from the errors' side: climbing from the anchor is slow, as finding
  // the parent of a node takes longer the deeper it is.
  const { startIndex: start, endIndex: end } = anchor;
  return errors.some(error => {
    const { beside } = error;
    if (!beside) return false;
    if (error.start <= start && error.end >= end) return error.start >= span.start && error.end <= span.end;
    if (beside.node.startIndex > start || beside.node.endIndex < end) return false;
    beside.children ??= beside.node.children.map((child: any) => ({
      start: child.startIndex, end: child.endIndex, startRow: child.startPosition.row, endRow: child.endPosition.row,
    }));
    const holder = beside.children!.find(child => child.start <= start && child.end >= end);
    if (!holder || holder.start < span.start || holder.end > span.end) return false;
    if (error.startRow <= holder.endRow && error.endRow >= holder.startRow) return true;
    // `needs porting` before a statement reads as the start of a function.
    return holder.start === start && holder.end === end && beside.node.endIndex > span.end && error.start >= span.end;
  });
}

// ── Owners ──────────────────────────────────────────────────────────────────

const TYPES = [
  'class_declaration', 'struct_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration',
  'delegate_declaration',
];
const MEMBERS = ['method_declaration', 'local_function_statement', 'constructor_declaration', 'property_declaration'];

interface Declaration extends Span { id: number; isType: boolean; name: string; nameNode: any; outer?: Declaration }

/** What a tree declares, read once and looked up by position, so that a deep expression costs no more than a flat one. */
class Declarations {
  private readonly starts: number[] = [];
  private readonly all: Declaration[] = [];

  /** `lines`, when given, are the only ones asked about: the first and the last, from 1. */
  constructor(root: any, lines?: [number, number]) {
    const open: Declaration[] = [];
    const range = lines ? [{ row: lines[0] - 1, column: 0 }, { row: lines[1], column: 0 }] : [];
    for (const node of root.descendantsOfType([...TYPES, ...MEMBERS], ...range)) {
      const nameNode = node.childForFieldName('name');
      if (!nameNode?.text) continue;
      const { startIndex: start, endIndex: end } = node;
      while (open.length > 0 && open[open.length - 1].end < end) open.pop();
      while (open.length > 0 && open[open.length - 1].end <= start) open.pop();
      const declaration = {
        start, end, id: node.id, isType: TYPES.includes(node.type), name: nameNode.text, nameNode, outer: open[open.length - 1],
      };
      open.push(declaration);
      this.starts.push(start);
      this.all.push(declaration);
    }
  }

  /** The declarations around `span`, innermost first, without the node called `id` itself. */
  * around(span: Span, id?: number): Generator<Declaration> {
    for (let next: Declaration | undefined = this.all[lastAtOrBefore(this.starts, span.start)]; next; next = next.outer) {
      if (next.end >= span.end && next.id !== id) yield next;
    }
  }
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
  const hasCode = (branch: Span): boolean => source.slice(branch.start, branch.end).replace(NOT_CODE, '').trim() !== '';

  // For all conditions together; a file can have many that cannot be solved.
  let steps = 100_000;

  /**
   * As many of `targets` as one configuration can have on together, and that
   * configuration. `real`: leave out what no build has, like `#if false`.
   */
  const combine = (targets: Target[], real = false): { taken: Target[]; symbols: Symbols; forced: Map<Group, number> } => {
    const taken: Target[] = [];
    const symbols = new Map<string, boolean>();
    const forced = new Map<Group, number>();
    for (const target of targets) {
      const chain = chainOf(target);
      if (chain.some(({ group, index }) => (forced.get(group) ?? index) !== index)) continue;
      const budget = { steps: Math.min(2000, steps) };
      const allowed = budget.steps;
      const solved = solve(requirementsOf(chain), symbols, budget);
      steps -= allowed - Math.max(0, budget.steps);
      // `#else` of `#if true`: no build has it, but it is still code to read.
      if (!solved && (real || taken.length > 0)) continue;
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
  let mainText = configure(new Map(), new Map()).text;
  let best: { text: string; chosen: Map<Group, number> } | undefined;
  const consider = (symbols: Symbols, forced: Map<Group, number>, most: number): void => {
    const build = configure(symbols, forced);
    const candidate = parse(build.text);
    const errors = errorsOf(candidate).length;
    if (errors > most) return;
    mainText = build.text;
    fewest = errors;
    best = build;
    mainRoot = candidate;
  };
  // Without its `#endif`, a skipped branch takes the rest of the file with it.
  if (groups.some(group => group.unfinished && group.branches.length > 1) && hasTime()) consider(new Map(), new Map(), Infinity);
  // The `#endif` that is missing can be that of a group further in: its last
  // branch then has the rest of the file.
  if (fewest > 0 && groups.some(group => group.unfinished) && hasTime()) {
    consider(new Map(), new Map(groups.map(group => [group, group.unfinished ? 0 : group.branches.length - 1])), fewest - 1);
  }
  // The first branches can contradict each other (`#if A` and `#if !A`), or say
  // nothing: `#if A`, `#else`, `class C {`, `#endif` would leave the members of
  // `C` outside any class. A build that can exist is the better one to trust.
  const preferred = groups
    .map(group => ({ group, index: group.branches.findIndex(hasCode) }))
    .filter(({ index }) => index !== -1)
    .sort((a, b) => a.group.start - b.group.start);
  const { taken: agreed, symbols, forced } = combine(preferred, true);
  if ((agreed.length < preferred.length || preferred.some(({ index }) => index > 0)) && hasTime()) {
    consider(symbols, forced, fewest);
  }
  if (fewest > 0) {
    const namesIn = (some: Group[]): string[] =>
      [...new Set(some.flatMap(g => g.branches.flatMap(b => [...symbolsOf(b.condition)])))];
    const names = namesIn(groups);
    const builds: Symbols[] = [true, false].map(value => new Map(names.map(name => [name, value])));
    // `#if NET48` and `#if NET8_0` can each open the same method: one at a time.
    // Not for ever: the error can be one that no build is without.
    const suspects = namesIn(groups.filter(g => g.branches.some(b => !isBalanced(source.slice(b.start, b.end)))));
    for (const only of suspects.slice(0, 8)) {
      builds.push(new Map(names.map(name => [name, name === only])));
    }
    const codeIn = (text: string): number => text.replace(NOT_CODE, '').replace(/\s+/g, '').length;
    const enough = codeIn(mainText) / 2;
    for (const build of builds) {
      if (fewest === 0 || !hasTime()) break;
      // Nothing has no errors: leaving the code out is no better way to read it.
      if (codeIn(configure(build, new Map()).text) >= enough) consider(build, new Map(), fewest - 1);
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

  const allNames = new Set(groups.flatMap(g => g.branches.flatMap(b => [...symbolsOf(b.condition)])));

  let mainDeclarations: Declarations | undefined;
  /**
   * Who owns the code of a branch, by what its tree declares. Broken code can lose what is
   * around it: `place` is where to look in the main parse instead.
   */
  const ownersIn = (declared: () => Declarations, errors: SyntaxError[], branch: Span, place?: Span): Pick<SkippedBranch, 'typeAround' | 'memberAround'> => {
    const isReal = ({ nameNode }: Declaration): boolean => errors.length === 0 || !isGuess(nameNode, branch, errors);
    const around = function* (span: Span, id?: number): Generator<Declaration> {
      for (const declaration of declared().around(span, id)) if (isReal(declaration)) yield declaration;
      if (place) yield* (mainDeclarations ??= new Declarations(mainRoot)).around(place);
    };
    const typeAround = (span: Span, excludeName: string, id?: number): string | null => {
      for (const { isType, name } of around(span, id)) if (isType && name !== excludeName) return name;
      return null;
    };
    const spanOf = (node: any): Span => ({ start: node.startIndex, end: node.endIndex });
    return {
      typeAround: (node, excludeName) => typeAround(spanOf(node), excludeName, node.id),
      memberAround: node => {
        for (const { isType, name, start, end, id } of around(spanOf(node), node.id)) {
          if (isType) continue;
          const type = typeAround({ start, end }, name, id);
          return type ? `${type}.${name}` : name;
        }
        return null;
      },
    };
  };

  /** Groups whose branch in the main parse opens or closes something outside it. */
  const lopsided = groups.filter(({ main, branches }) =>
    main !== -1 && !isBalanced(source.slice(branches[main].start, branches[main].end)));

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
    // The configuration may have turned on a branch elsewhere that is not code
    // or does not go with these. Try with every other group as the main parse
    // has it. If that has one on with braces of its own to match, such as another
    // way to open the same method, try with every other symbol off.
    const others = [() => configure(new Map(), forced).text];
    if (lopsided.some(group => !forced.has(group))) {
      others.push(() => configure(new Map([...allNames].map(name => [name, symbols.get(name) ?? false])), forced).text);
    }
    // Groups in these branches are not known until now, so their first branches
    // were read together. As in the main parse, that need not be the best choice.
    const known = groups;
    let nested: Group[] = [];
    const holders = targets.map(target => ({ target, ...target.group.branches[target.index] }))
      .sort((a, b) => a.start - b.start);
    const holderStarts = holders.map(holder => holder.start);
    const holderOf = (at: number): Target | null => {
      const holder = holders[lastAtOrBefore(holderStarts, at)];
      if (!holder || at >= holder.end) return null;
      let innermost = holder.target;
      for (const group of nested) {
        if (group.main === -1 || !within(group.branches[group.main], at)) continue;
        if (innermost === holder.target || group.start > innermost.group.start) innermost = { group, index: group.main };
      }
      return innermost;
    };
    /** Reads these branches from another parse, made with the groups in them known. */
    const adopt = (build: { text: string; chosen: Map<Group, number> }, parsed: any, found: SyntaxError[]): void => {
      text = build.text;
      tree = parsed;
      errors = found;
      for (const group of nested) group.main = build.chosen.get(group)!;
      // A group inside a branch this leaves out is found again when that is read.
      const read = new Set(nested);
      nested = nested.filter(({ outer }) => !outer
        || chainOf(outer).every(({ group, index }) => !read.has(group) || group.main === index));
      groups = known.concat(nested);
    };
    let decided = symbols;
    const readNested = (): void => {
      for (;;) {
        const found = findGroups(text, tree, holderOf);
        if (found.length === 0) return;
        nested = nested.concat(found);
        groups = known.concat(nested);
        if (!hasTime()) return;
        const preferred = nested
          .map(group => ({ group, index: group.branches.findIndex(hasCode) }))
          .filter(({ index }) => index !== -1)
          .sort((a, b) => a.group.start - b.group.start);
        const wanted = [...targets, ...preferred];
        const build = combine(wanted);
        // Nothing to do when they go together, and say nothing new about the rest.
        if (build.taken.length === wanted.length && preferred.every(({ index }) => index === 0)
          && [...build.symbols].every(([name, value]) => decided.get(name) === value)) return;
        decided = build.symbols;
        const { text: better, chosen } = configure(build.symbols, build.forced);
        const betterTree = parse(better);
        const betterErrors = errorsOf(betterTree);
        if (betterErrors.length > errors.length) return;
        adopt({ text: better, chosen }, betterTree, betterErrors);
      }
    };
    readNested();
    // Errors that stay inside the branches that have them do no harm elsewhere.
    const isContained = (errors: SyntaxError[]): boolean => !spans.some(span => spills(errors, span))
      && errors.every(error => !mainClean || spans.some(span => touches([error], span)));
    // The first branch of a group in here can be what is not code.
    for (const value of [true, false]) {
      if (nested.length === 0 || !spans.some(span => touches(errors, span)) || !hasTime()) break;
      const names = nested.flatMap(g => g.branches.flatMap(b => [...symbolsOf(b.condition)]));
      const build = configure(new Map([...names.map((name): [string, boolean] => [name, value]), ...symbols]), forced);
      const other = parse(build.text);
      const otherErrors = errorsOf(other);
      if (otherErrors.length >= errors.length) continue;
      adopt(build, other, otherErrors);
      readNested();
    }
    for (const build of others) {
      if (isContained(errors) || !hasTime()) break;
      groups = known;
      const other = build();
      groups = known.concat(nested);
      if (other === text) continue;
      const otherTree = parse(other);
      const otherErrors = errorsOf(otherTree);
      if (otherErrors.length < errors.length) {
        text = other;
        tree = otherTree;
        errors = otherErrors;
        nested = [];
        decided = new Map();
        readNested();
      }
    }
    if (!isContained(errors) && targets.length > 1 && hasTime()) {
      groups = known;
      // One branch that is not code must not spoil what the others say. Those
      // without errors are likely fine together; halving finds the bad ones.
      const suspects = targets.filter((_, i) => touches(errors, spans[i]));
      if (suspects.length > 0 && suspects.length < targets.length) {
        const suspect = new Set(suspects);
        add(targets.filter(target => !suspect.has(target)));
        add(suspects);
      } else {
        add(targets.slice(0, targets.length >> 1));
        add(targets.slice(targets.length >> 1));
      }
      continue;
    }

    const broken = isBroken(errors);
    const readTree = tree;
    let declarations: Declarations | undefined;
    const declared = (): Declarations => declarations ??= new Declarations(readTree, [
      lineOf(Math.min(...spans.map(span => span.start))), lineOf(Math.max(...spans.map(span => span.end))),
    ]);
    if (broken) clean = false;
    const branches = targets
      .map(target => ({ target, ...target.group.branches[target.index] }))
      .map(({ target, start, end }) => ({
        target, start, end, startLine: lineOf(start), endLine: lineOf(end - 1),
        ...ownersIn(declared, errors, { start, end }, broken ? { start: target.group.start, end } : undefined),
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
        // A call is a call whatever is wrong around it, as in the rest of the file.
        const call = name === 'call.name' && match.captures.find((c: any) => c.name === 'call')?.node;
        const isWhole = call && !call.hasError;
        if (isWhole || errors.length === 0 || !isGuess(node, branch, errors)) matches.push({ pattern: match.pattern, captures: match.captures, branch });
        break;
      }
    }
    for (const name of nested.flatMap(g => g.branches.flatMap(b => [...symbolsOf(b.condition)]))) allNames.add(name);
    add(nested.flatMap(unreadOf));
  }
  return { matches, clean: clean && mainClean };
}
