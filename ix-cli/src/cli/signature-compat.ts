// Copyright 2026 Ix Infrastructure Inc.

import { readTokens, tokenLanguage, trackBracket, type Token } from "./code-tokens.js";

/**
 * Whether a changed declaration still accepts every call the old one did.
 *
 * Only two changes count: a parameter added at the end that a call may leave
 * out (it has a default, or TypeScript's `?`), and a different default value.
 * Everything else about the declaration -- its name, modifiers, type
 * parameters, the other parameters in their order, the return type -- has to
 * be the same, token for token.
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
}

type SignatureLanguage = "ts" | "js" | "python";

export function compatibleChange(file: string, name: string, before: DeclarationText, after: DeclarationText): CompatibleChange | undefined {
  const lang = tokenLanguage(file);
  if (lang !== "ts" && lang !== "js" && lang !== "python") return undefined;
  // Declared twice (overloads, two classes with the same method), the two
  // sides may not be the same declaration, and an overload changes the rest.
  if (declarationCount(before.lines, name, lang) !== 1 || declarationCount(after.lines, name, lang) !== 1) return undefined;
  // `@staticmethod` or a change of container says as much as a parameter.
  if (decorators(before) !== decorators(after)) return undefined;
  if (lang === "python" && indentation(before) !== indentation(after)) return undefined;
  const was = readSignature(before, name, lang);
  const now = readSignature(after, name, lang);
  if (!was || !now || was.prefix !== now.prefix || was.tail !== now.tail) return undefined;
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

/** How far above a declaration its decorators are looked for. */
const DECORATOR_LINES = 20;

/** The decorators right above the declaration, without the comments among them. */
function decorators(at: DeclarationText): string {
  const above: string[] = [];
  for (let i = at.start - 2; i >= 0 && above.length < DECORATOR_LINES; i--) {
    const line = at.lines[i].trim();
    if (line === "" || /[{};]$/.test(line)) break;
    if (!/^(?:\/\/|\/\*|\*|#)/.test(line)) above.unshift(line);
  }
  const first = above.findIndex((line) => line.startsWith("@"));
  return first < 0 ? "" : above.slice(first).join("\n");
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
  return { prefix: textOf(prefix), parameters, tail: `${textOf(tail)} ${end}` };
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
