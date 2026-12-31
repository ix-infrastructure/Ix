// Copyright 2026 Ix Infrastructure Inc.

import { readTokens, tokenLanguage, trackBracket, type Token } from "./code-tokens.js";

/**
 * Whether a changed declaration still accepts every call the old one did.
 *
 * Only two changes count: a parameter added at the end that a call may leave
 * out (it has a default, or TypeScript's `?`), and a different default value.
 * Everything else about the declaration -- its name, modifiers, type
 * parameters, the other parameters in their order, the return type -- has to
 * be the same, token for token. Where the return type is not declared, what
 * the body returns stands for it.
 *
 * TypeScript, JavaScript and Python only. A declaration this cannot take apart
 * for certain is not compatible: the hook then lists the callers, and an extra
 * line costs less than a caller that needed a change and was not shown.
 */
export interface CompatibleChange {
  /** Parameters added. With any, a use that passes the function by value may start filling them. */
  added: number;
  /** Parameters whose default value changed. */
  defaults: number;
}

/** One side of the change: the text, and the 1-based line the declaration's own text starts on. */
export interface DeclarationText {
  lines: string[];
  start: number;
}

interface Parameter {
  /** Everything before the default: name, marker, annotation. */
  head: string;
  /** The parameter is a plain name marked optional (`b?`, `b?: number`). */
  optional: boolean;
  annotated: boolean;
  default?: Token[];
}

interface Signature {
  /** Everything before the parameter list. */
  prefix: string;
  parameters: Parameter[];
  /** Everything between the parameter list and the body. */
  tail: string;
  /** Where the return type is not declared, or says little: what the body tells of it. */
  returns: string;
}

type SignatureLanguage = "ts" | "js" | "python";

export function compatibleChange(file: string, name: string, before: DeclarationText, after: DeclarationText): CompatibleChange | undefined {
  const lang = tokenLanguage(file);
  if (lang !== "ts" && lang !== "js" && lang !== "python") return undefined;
  // Declared twice (overloads, two classes with the same method), the two
  // sides may not be the same declaration, and an overload changes the rest.
  if (declarationCount(before.lines, name, lang) !== 1 || declarationCount(after.lines, name, lang) !== 1) return undefined;
  // `@staticmethod` or a change of container says as much as a parameter.
  const decorated = decorators(before, lang);
  if (decorated === undefined || decorated !== decorators(after, lang)) return undefined;
  if (lang === "python" && indentation(before) !== indentation(after)) return undefined;
  const was = readSignature(before, name, lang);
  const now = readSignature(after, name, lang);
  if (!was || !now || was.prefix !== now.prefix || was.tail !== now.tail || was.returns !== now.returns) return undefined;
  if (now.parameters.length < was.parameters.length) return undefined;
  let defaults = 0;
  for (let i = 0; i < was.parameters.length; i++) {
    const a = was.parameters[i];
    const b = now.parameters[i];
    if (a.head !== b.head || (a.default === undefined) !== (b.default === undefined)) return undefined;
    if (a.default === undefined || textOf(a.default) === textOf(b.default!)) continue;
    if (!a.annotated && !sameDefaultType(a.default, b.default!, lang)) return undefined;
    defaults++;
  }
  const added = now.parameters.slice(was.parameters.length);
  if (!added.every((p) => p.optional || p.default !== undefined)) return undefined;
  if (defaults === 0 && added.length === 0) return undefined;
  return { added: added.length, defaults };
}

const indentation = (at: DeclarationText): string => /^\s*/.exec(at.lines[at.start - 1] ?? "")![0];

/** How many lines one decorator may take; a longer one is not read. */
const DECORATOR_LINES = 200;

/**
 * The decorators above the declaration, without the comments among them.
 * Undefined when a bracket that closes there cannot be followed to where it
 * opens. Lines that are no decorator end the search at the first blank line or
 * at the end of a statement or a block; they only matter below a decorator.
 */
function decorators(at: DeclarationText, lang: SignatureLanguage): string | undefined {
  const comment = lang === "python" ? /^#/ : /^(?:\/\/|\/\*|\*)/;
  const above: string[] = [];
  let blank = false;
  for (let i = at.start - 2; i >= 0; i--) {
    const line = at.lines[i].trim();
    if (line === "") { blank = true; continue; }
    if (comment.test(line)) continue;
    if (/[{};]$/.test(line)) break;
    // The line, and the ones above it up to where its brackets open.
    const lines = [line];
    let depth = closing(line);
    while (depth > 0 && i > 0 && lines.length < DECORATOR_LINES) {
      const next = at.lines[--i].trim();
      lines.unshift(next);
      depth += closing(next);
    }
    if (depth > 0) return undefined;
    // Past a blank line only another decorator belongs to the declaration.
    if (blank && !lines[0].startsWith("@")) break;
    blank = false;
    above.unshift(lines.join("\n"));
  }
  const first = above.findIndex((line) => line.startsWith("@"));
  return first < 0 ? "" : above.slice(first).join("\n");
}

/** How many more brackets a line closes than it opens, strings left out. */
function closing(line: string): number {
  let depth = 0;
  for (const c of line.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, "")) {
    if (c === ")" || c === "]" || c === "}") depth++;
    else if (c === "(" || c === "[" || c === "{") depth--;
  }
  return depth;
}

const textOf = (tokens: Token[]): string => tokens.map((t) => t.text).join(" ");

/**
 * An unannotated parameter takes its type from its default: `n = 3` to
 * `n = "3"` retypes it. TypeScript infers it (for JavaScript files too), so
 * there both have to be literals of one type; Python does not, so there only
 * two literals of different types count as a retyping.
 */
function sameDefaultType(a: Token[], b: Token[], lang: SignatureLanguage): boolean {
  const x = literalType(a);
  const y = literalType(b);
  return lang === "python" ? x === undefined || y === undefined || x === y : x !== undefined && x === y;
}

function literalType(tokens: Token[]): string | undefined {
  const [first, ...rest] = tokens[0]?.text === "-" ? tokens.slice(1) : tokens;
  if (!first || rest.length > 0) return undefined;
  if (first.kind === "number") return /n$/.test(first.text) ? "bigint" : "number";
  if (tokens.length > 1) return undefined;
  if (first.kind === "string") return first.text.startsWith("/") ? undefined : /^[A-Za-z]*b/i.test(first.text) ? "bytes" : "string";
  return /^(?:true|false)$/i.test(first.text) ? "boolean" : undefined;
}

const MODIFIER = "export|default|declare|public|private|protected|static|override|readonly|abstract|async|accessor|get|set";
const MODIFIERS = new Set(MODIFIER.split("|"));

/** Lines that may declare `name`. Counting one too many only costs the "compatible" answer. */
function declarationCount(lines: string[], name: string, lang: SignatureLanguage): number {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = lang === "python"
    ? [new RegExp(`^(?:async\\s+)?def\\s+${n}(?!\\w)`), new RegExp(`^${n}\\s*(?::[^=]*)?=(?!=)`)]
    : [
      new RegExp(`\\bfunction\\s*\\*?\\s*${n}(?![\\w$])`),
      new RegExp(`^(?:(?:${MODIFIER}|const|let|var)\\s+)*(?:[#*]\\s*)?${n}\\s*[?!]?\\s*(?::[^=]*)?=(?![=>])`),
      // A method or an overload: anything but a line that ends like a call statement ...
      new RegExp(`^(?:(?:${MODIFIER})\\s+)*(?:[#*]\\s*)?${n}\\s*[?!]?\\s*(?:<.*>)?\\s*\\((?!.*\\)\\s*[;,]?\\s*$)`),
      // ... unless its first argument is a parameter with a type.
      new RegExp(`^(?:(?:${MODIFIER})\\s+)*(?:[#*]\\s*)?${n}\\s*[?!]?\\s*(?:<.*>)?\\s*\\(\\s*[\\w$]+\\s*\\??\\s*:`),
    ];
  return lines.filter((line) => line.includes(name) && patterns.some((re) => re.test(line.trim()))).length;
}

function readSignature(at: DeclarationText, name: string, lang: SignatureLanguage): Signature | undefined {
  // The prefix ends at the parenthesis of the parameter list.
  const isScript = lang !== "python";
  const prefix = readTokens(at.lines, at.start, lang, (t, depth, soFar) =>
    t.text === "(" && t.kind === "punct" && depth === 0 && !insideAngles(soFar));
  if (!prefix || !(isScript ? scriptPrefix(prefix, name) : pythonPrefix(prefix, name))) return undefined;

  // The whole declaration, up to where its body starts.
  let closed = -1;
  const tokens = readTokens(at.lines, at.start, lang, (t, depth, soFar) => {
    if (soFar.length < prefix.length) return false;
    if (closed < 0) {
      if (depth === 1 && t.text === ")" && t.kind === "punct") closed = soFar.length;
      return false;
    }
    return depth === 0 && t.kind === "punct" && (isScript ? endsScriptHeader(t, soFar.slice(closed + 1)) : t.text === ":");
  });
  if (!tokens || closed < 0) return undefined;
  const parameters = readParameters(tokens.slice(prefix.length, closed), lang);
  const tail = tokens.slice(closed + 1, -1);
  const end = tokens[tokens.length - 1].text;
  if (!parameters || !(isScript ? scriptTail(tail, end, prefix) : tail.length === 0 || tail[0].text === "->")) return undefined;
  const returns = tail.length > 0 && !tail.some((t) => LOOSE_TYPE.test(t.text)) ? "" : returned(at, tokens, lang);
  if (returns === undefined) return undefined;
  return { prefix: textOf(prefix), parameters, tail: `${textOf(tail)} ${end}`, returns };
}

/** Return types that say nothing about what a caller may do with the value. */
const LOOSE_TYPE = /^(?:any|unknown|object|Object|Function|Any|Callable)$/;

/**
 * What a declaration without a return type returns, as far as its text tells:
 * the expression of an arrow function, or else every `return` in the body and
 * the header of every function in there, which may be what is returned. So a
 * curried function whose inner parameters changed is not taken for the same.
 * Undefined when the body cannot be read to its end.
 */
function returned(at: DeclarationText, header: Token[], lang: SignatureLanguage): string | undefined {
  const last = header[header.length - 1];
  const column = indentation(at).length;
  let block = lang === "python" || last.text === "{";
  // The added line ends a body that ends with the file.
  const tokens = readTokens([...at.lines, ";"], at.start, lang, (t, depth, soFar) => {
    if (soFar.length < header.length) return false;
    const prev = soFar[soFar.length - 1];
    if (lang === "python") return depth === 0 && t.line > prev.endLine && t.column <= column && t.line > last.line;
    if (soFar.length === header.length && last.text === "=>" && t.text === "{") block = true;
    if (block) return depth === 1 && t.kind === "punct" && t.text === "}";
    return depth === 0 && soFar.length > header.length && endsExpression(t, prev);
  });
  if (!tokens) return undefined;
  const body = tokens.slice(header.length, -1);
  return block ? [...returnValues(body, lang), ...innerHeaders(body, lang)].join("\n") : textOf(body);
}

/** Whether a script expression that ran up to `prev`, outside any bracket, is over at `t`. */
function endsExpression(t: Token, prev: Token): boolean {
  if (t.kind === "punct") return /^[;,)\]}]$/.test(t.text);
  // A word on a new line, after something an expression can end with.
  return t.line > prev.endLine && (prev.kind !== "punct" || /^[)\]}]$/.test(prev.text));
}

/** The text of every `return` statement. */
function returnValues(body: Token[], lang: SignatureLanguage): string[] {
  const out: string[] = [];
  for (const [i, t] of body.entries()) {
    if (t.kind !== "word" || (t.text !== "return" && t.text !== "yield")) continue;
    const open: string[] = [];
    let j = i + 1;
    for (; j < body.length; j++) {
      const next = body[j];
      const prev = body[j - 1];
      if (open.length === 0) {
        const newLine = next.line > prev.endLine;
        if (lang === "python" ? next.text === ";" || (newLine && prev.text !== "\\") : endsExpression(next, prev) && next.text !== ",") break;
      }
      if (next.kind === "punct") trackBracket(open, next.text);
    }
    out.push(textOf(body.slice(i, j)));
  }
  return out;
}

/** Words that have a parenthesis and a block after them without being a function. */
const STATEMENT = /^(?:if|for|while|switch|catch|with)$/;

/** The header of every function inside a body: its name, parameters and return type. */
function innerHeaders(body: Token[], lang: SignatureLanguage): string[] {
  const out: string[] = [];
  /** The index of the bracket that closes the one at `from`. */
  const close = (from: number): number => {
    const open: string[] = [];
    for (let i = from; i < body.length; i++) {
      if (body[i].kind === "punct") trackBracket(open, body[i].text);
      if (open.length === 0) return i;
    }
    return body.length;
  };
  for (const [i, t] of body.entries()) {
    if (lang === "python") {
      if (t.kind !== "word" || (t.text !== "def" && t.text !== "lambda")) continue;
      let j = i + 1;
      while (j < body.length && body[j].text !== ":") j = /^[([{]$/.test(body[j].text) ? close(j) + 1 : j + 1;
      out.push(textOf(body.slice(i, j)));
    } else if (t.text === "=>" && body[i - 1]?.kind === "word") {
      out.push(textOf(body.slice(Math.max(0, i - 2), i)));
    } else if (t.text === "(" && t.kind === "punct" && !STATEMENT.test(body[i - 1]?.text ?? "")) {
      let end = close(i) + 1;
      if (!/^(?:=>|\{|:)$/.test(body[end]?.text ?? "")) continue;
      // A return type, up to the arrow or the body; an object type is part of it.
      if (body[end].text === ":") {
        while (end < body.length && !/^(?:=>|[{;])$/.test(body[end].text)) end++;
        if (body[end]?.text === "{" && /^(?:\{|=>)$/.test(body[close(end) + 1]?.text ?? "")) end = close(end) + 1;
      }
      let from = i;
      if (body[from - 1]?.text === ">") while (from > 0 && body[from].text !== "<") from--;
      while (from > 0 && i - from < 40 && (body[from - 1].kind === "word" || body[from - 1].text === "*")) from--;
      out.push(textOf(body.slice(from, end)));
    }
  }
  return out;
}

/** Whether these tokens leave a `<` open: type parameters that hold a parenthesis. */
function insideAngles(tokens: Token[]): boolean {
  let angles = 0;
  for (const t of tokens) {
    if (t.kind !== "punct") continue;
    if (t.text === "<") angles++;
    else if (t.text === ">") angles--;
  }
  return angles > 0;
}

/** `async def name[T](`. */
function pythonPrefix(prefix: Token[], name: string): boolean {
  const words = prefix.slice(0, -1).map((t) => t.text);
  if (words[0] === "async") words.shift();
  return words[0] === "def" && words[1] === name && (words.length === 2 || words[2] === "[");
}

/**
 * `export async function name<T>(`, `static name(`, `const name = async (`,
 * `name = function (`. A variable with a type of its own is left alone: its
 * callers see that type, not the function's.
 */
function scriptPrefix(prefix: Token[], name: string): boolean {
  const words = prefix.slice(0, -1).map((t) => t.text);
  let i = 0;
  while (MODIFIERS.has(words[i]) && words[i + 1] !== undefined && words[i] !== name) i++;
  const generics = (from: number): boolean =>
    from === words.length || (words[from] === "<" && words[words.length - 1] === ">");
  const functionAt = (from: number, wanted?: string): boolean => {
    let j = from + 1;
    if (words[j] === "*") j++;
    if (wanted !== undefined ? words[j] === wanted : /^[\w$]+$/.test(words[j] ?? "")) j++;
    else if (wanted !== undefined) return false;
    return generics(j);
  };
  if (words[i] === "function") return functionAt(i, name);
  if (/^(?:const|let|var)$/.test(words[i] ?? "")) {
    if (words[i + 2] !== "=") return false;
    i++;
  }
  if (words[i] === "*" || words[i] === "#") i++;
  if (words[i] !== name) return false;
  if (words[i + 1] !== "=") return generics(i + 1);
  i += 2;
  if (words[i] === "async") i++;
  return words[i] === "function" ? functionAt(i) : generics(i);
}

/**
 * Whether `t` ends a script declaration's header: the `{` of the body, an
 * arrow, or the `;` of a declaration without one. A `{` where a type is
 * expected is an object type, not the body.
 */
function endsScriptHeader(t: Token, tail: Token[]): boolean {
  if (insideAngles(tail)) return false;
  if (t.text === ";" || t.text === "=>") return true;
  if (t.text !== "{") return false;
  const last = tail[tail.length - 1];
  return !last || last.kind !== "punct" || /^[>\]})]$/.test(last.text);
}

/**
 * A tail this can be sure it read whole: nothing, or `: Type`. Not a
 * declaration without a body (an overload, an abstract or ambient one), not a
 * return type with a parenthesis (a function type has an arrow of its own),
 * and not one where a word could be followed by an object type.
 */
function scriptTail(tail: Token[], end: string, prefix: Token[]): boolean {
  // `const x = (a + b)` has a parenthesis too; what follows it is no arrow.
  const isArrow = prefix.some((t) => t.text === "=") && !prefix.some((t) => t.text === "function");
  if (end !== (isArrow ? "=>" : "{")) return false;
  if (tail.length === 0) return true;
  if (tail[0].text !== ":" || tail.length === 1) return false;
  return !tail.some((t) => /^(?:\(|=>|=|\?|is|asserts|extends|infer|keyof|typeof|unique|readonly|new)$/.test(t.text));
}

function readParameters(tokens: Token[], lang: SignatureLanguage): Parameter[] | undefined {
  const out: Parameter[] = [];
  const open: string[] = [];
  let angles = 0;
  let head: Token[] = [];
  let value: Token[] | undefined;
  let annotated = false;
  const finish = (): boolean => {
    if (head.length === 0 || value?.length === 0) return false;
    const colon = head.findIndex((t) => t.text === ":" || t.text === "?");
    const words = colon < 0 ? [] : head.slice(0, colon);
    const optional = lang === "ts" && head[colon]?.text === "?" && words.length > 0 && words.every((t) => t.kind === "word");
    out.push({ head: textOf(head), optional, annotated, ...(value ? { default: value } : {}) });
    head = []; value = undefined; annotated = false;
    return true;
  };
  for (const [i, t] of tokens.entries()) {
    const top = open.length === 0 && angles === 0;
    if (t.kind === "punct") {
      if (t.text === "," && top) {
        // A comma after the last parameter adds none.
        if (!finish()) return undefined;
        continue;
      }
      if (t.text === "=" && top && !value) { value = []; continue; }
      if (t.text === ":" && top && !value) annotated = true;
      if (lang !== "python" && (t.text === "<" || t.text === ">")) {
        // In a type these are brackets. In a default they may be a comparison
        // or type arguments, and a comma after one cannot be told apart.
        if (value) { if (open.length === 0) return undefined; }
        else if (t.text === "<") angles++;
        else if (--angles < 0) return undefined;
      }
      if (!trackBracket(open, t.text)) return undefined;
    }
    // A lambda's own parameters have commas and defaults at this level.
    if (lang === "python" && value && open.length === 0 && t.text === "lambda") return undefined;
    (value ?? head).push(t);
    if (i === tokens.length - 1 && (open.length > 0 || angles > 0)) return undefined;
  }
  if ((head.length > 0 || value) && !finish()) return undefined;
  return out;
}
