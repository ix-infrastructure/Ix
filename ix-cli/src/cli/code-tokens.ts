// Copyright 2026 Ix Infrastructure Inc.

/**
 * A small tokenizer for source text on disk: enough to match brackets and
 * split a parameter list without being misled by a bracket or a comma inside
 * a string, a comment or a regular expression.
 *
 * It is not a parser, and it never guesses: a string that does not close, or a
 * closing bracket that matches nothing, ends the reading, and the caller falls
 * back to what it does without it.
 */

/** Whose lexical rules to read by; `other` is C-like, with `#` comments where the language has them. */
export type TokenLanguage = "js" | "ts" | "python" | "hash" | "other";

export interface Token {
  text: string;
  kind: "word" | "number" | "string" | "punct";
  /** 1-based line of its first character, and of its last. */
  line: number;
  endLine: number;
  /** 0-based column of its first character. */
  column: number;
}

export function tokenLanguage(file: string): TokenLanguage {
  const ext = /\.([A-Za-z0-9]+)$/.exec(file)?.[1].toLowerCase() ?? "";
  if (/^(ts|tsx|mts|cts)$/.test(ext)) return "ts";
  if (/^(js|jsx|mjs|cjs)$/.test(ext)) return "js";
  if (/^pyi?$/.test(ext)) return "python";
  if (/^(rb|sh|bash|ex|exs|r)$/.test(ext)) return "hash";
  return "other";
}

const isScript = (lang: TokenLanguage): boolean => lang === "js" || lang === "ts";

/** Thrown inside the tokenizer when the text cannot be read safely. */
class UnreadableText extends Error {}

const WORD_START = /[\p{L}_$]/u;
const WORD = /[\p{L}\p{N}_$]/u;
const OPERATORS = ["...", "=>", "->", "===", "!==", "==", "!=", "<=", ">=", ":=", "?.", "??", "**", "&&", "||"];
/** After one of these words a `/` starts a regular expression; after any other it divides. */
const BEFORE_REGEX = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await"]);

/** The tokens from the start of line `from` (1-based). Throws {@link UnreadableText} where they stop making sense. */
function* tokensFrom(lines: string[], from: number, lang: TokenLanguage): Generator<Token> {
  let l = from - 1;
  let c = 0;
  let prev: Token | undefined;

  /** Move past a string opened at the cursor by `quote`; it may span lines only when `multiline`. */
  const skipString = (quote: string, multiline: boolean): void => {
    c += quote.length;
    for (;;) {
      const text = lines[l];
      if (text === undefined) throw new UnreadableText("unclosed string");
      if (c >= text.length) {
        const continued = text.replace(/\r$/, "").endsWith("\\");
        if (!multiline && !continued) throw new UnreadableText("unclosed string");
        l++; c = 0;
        continue;
      }
      if (text[c] === "\\") { c += 2; continue; }
      if (text.startsWith(quote, c)) { c += quote.length; return; }
      if (quote === "`" && isScript(lang) && text.startsWith("${", c)) { c += 2; skipSubstitution(); continue; }
      c++;
    }
  };

  /** Move past the rest of a template literal's `${...}`, whatever it holds. */
  const skipSubstitution = (): void => {
    let depth = 1;
    for (;;) {
      const text = lines[l];
      if (text === undefined) throw new UnreadableText("unclosed template");
      if (c >= text.length) { l++; c = 0; continue; }
      const ch = text[c];
      if (ch === "'" || ch === "\"" || ch === "`") { skipString(ch, ch === "`"); continue; }
      // A comment or a regular expression in here could hide a brace.
      if (ch === "/") throw new UnreadableText("slash in a template");
      c++;
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) return;
    }
  };

  const skipBlockComment = (): void => {
    c += 2;
    for (;;) {
      const text = lines[l];
      if (text === undefined) throw new UnreadableText("unclosed comment");
      const end = text.indexOf("*/", c);
      if (end >= 0) { c = end + 2; return; }
      l++; c = 0;
    }
  };

  const skipRegex = (): void => {
    const text = lines[l];
    let inClass = false;
    for (c++; c < text.length; c++) {
      if (text[c] === "\\") { c++; continue; }
      if (text[c] === "[") inClass = true;
      else if (text[c] === "]") inClass = false;
      else if (text[c] === "/" && !inClass) {
        c++;
        while (c < text.length && WORD.test(text[c])) c++;
        return;
      }
    }
    throw new UnreadableText("unclosed regular expression");
  };

  while (l < lines.length) {
    const text = lines[l];
    if (c >= text.length) { l++; c = 0; continue; }
    const ch = text[c];
    if (/\s/.test(ch)) { c++; continue; }

    const hasHash = lang === "python" || lang === "hash";
    if (hasHash && ch === "#") { l++; c = 0; continue; }
    if (!hasHash && text.startsWith("//", c)) { l++; c = 0; continue; }
    if (!hasHash && text.startsWith("/*", c)) { skipBlockComment(); continue; }

    const startLine = l;
    const startColumn = c;
    let kind: Token["kind"] = "punct";
    const triple = text.slice(c, c + 3);
    if (!isScript(lang) && (triple === "\"\"\"" || (lang === "python" && triple === "'''"))) {
      kind = "string"; skipString(triple, true);
    } else if (ch === "\"" || (ch === "`" && lang !== "python")) {
      kind = "string"; skipString(ch, ch === "`");
    } else if (ch === "'" && (lang !== "other" || /^'(?:[^'\\]|\\.[^']*)'/.test(text.slice(c)))) {
      // Outside the languages where it always quotes, `'` is also a lifetime or a type variable.
      kind = "string"; skipString(ch, false);
    } else if (ch === "/" && isScript(lang)
      && (!prev || (prev.kind === "word" ? BEFORE_REGEX.has(prev.text) : prev.kind === "punct" && !/^[)\]}]$/.test(prev.text)))) {
      kind = "string"; skipRegex();
    } else if (/[0-9]/.test(ch)) {
      kind = "number";
      c = startColumn + /^[0-9](?:[\w]|\.[0-9]|\.(?![\w.]))*/.exec(text.slice(c))![0].length;
    } else if (WORD_START.test(ch)) {
      kind = "word";
      while (c < text.length && WORD.test(text[c])) c++;
      // A string prefix (`f"..."`, `rb'...'`) is part of the string.
      if (lang === "python" && c - startColumn <= 2 && /^['"]/.test(text.slice(c)) && /^[rbfutRBFUT]+$/.test(text.slice(startColumn, c))) {
        kind = "string";
        const quote = /^(?:'''|""")/.test(text.slice(c)) ? text.slice(c, c + 3) : text[c];
        skipString(quote, quote.length === 3);
      }
    } else {
      c += OPERATORS.find((op) => text.startsWith(op, c))?.length ?? 1;
    }
    const raw = startLine === l
      ? text.slice(startColumn, c)
      : [text.slice(startColumn), ...lines.slice(startLine + 1, l), (lines[l] ?? "").slice(0, c)].join("\n");
    prev = { text: raw, kind, line: startLine + 1, endLine: l + 1, column: startColumn };
    yield prev;
  }
}

/** Every token up to and including the first one `last` accepts, or undefined when the text cannot be read that far. */
export function readTokens(
  lines: string[], from: number, lang: TokenLanguage, last: (t: Token, depth: number, soFar: Token[]) => boolean,
): Token[] | undefined {
  const out: Token[] = [];
  const open: string[] = [];
  try {
    for (const t of tokensFrom(lines, from, lang)) {
      if (last(t, open.length, out)) { out.push(t); return out; }
      if (t.kind === "punct" && !trackBracket(open, t.text)) return undefined;
      out.push(t);
    }
  } catch (err) {
    if (!(err instanceof UnreadableText)) throw err;
  }
  return undefined;
}

const CLOSES: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** Keep `open` up to date with a bracket; false when it closes nothing. */
export function trackBracket(open: string[], text: string): boolean {
  if (text === "(" || text === "[" || text === "{") open.push(text);
  else if (CLOSES[text] !== undefined) return open.pop() === CLOSES[text];
  return true;
}

/** The lines of one call, 1-based: from its first to the one its parenthesis closes on. */
export interface CallSpan {
  line: number;
  end: number;
  /**
   * The last line an edit to which is an edit to the call. Not `end` when only
   * the parenthesis of the call is there, or when another call to the same
   * name starts there: which of the two such an edit was for cannot be told.
   */
  last: number;
}

/**
 * The calls to `name` that start on `line`, each with its own lines. One whose
 * end cannot be told has `line` only. Empty when no call to it starts there.
 */
export function callSpans(lines: string[], line: number, name: string, file: string): CallSpan[] {
  const lang = tokenLanguage(file);
  const generic = /^\s*<[^()]*>\s*(?=\()/;
  const spans: CallSpan[] = [];
  /** One per open bracket, with the call to `name` it opened, if it did. */
  const open: Array<{ bracket: string; call?: CallSpan }> = [];
  let parenAt = -1;
  let prev: Token | undefined;
  const unknown = (): CallSpan[] => spans.map(() => ({ line, end: line, last: line }));
  try {
    for (const t of tokensFrom(lines, line, lang)) {
      const pending = open.some((o) => o.call);
      if (t.line > line && !pending && !spans.some((s) => s.end === t.line)) break;
      if (t.kind === "word" && t.text === name) {
        const after = (lines[t.line - 1] ?? "").slice(t.column + name.length);
        const skip = (generic.exec(after) ?? /^\s*(?=\()/.exec(after))?.[0].length;
        if (skip !== undefined) {
          if (t.line === line) parenAt = t.column + name.length + skip;
          for (const s of spans) if (s.end === t.line && s.end > line) s.last = Math.min(s.last, s.end - 1);
        }
      }
      if (t.kind === "punct") {
        if (t.text === "(" || t.text === "[" || t.text === "{") {
          const ours = t.line === line && t.column === parenAt && t.text === "(";
          const call = ours ? { line, end: 0, last: line } : undefined;
          if (call) spans.push(call);
          open.push({ bracket: t.text, call });
        } else if (CLOSES[t.text] !== undefined && open.length > 0) {
          // With nothing open, the line starts inside a bracket opened above it.
          const o = open.pop()!;
          if (o.bracket !== CLOSES[t.text]) return unknown();
          if (o.call) {
            o.call.end = t.endLine;
            o.call.last = prev && prev.endLine < t.line ? Math.max(line, t.line - 1) : t.line;
          }
        }
      }
      prev = t;
    }
  } catch (err) {
    // What follows a call that did close does not matter.
    if (!(err instanceof UnreadableText)) throw err;
  }
  return spans.map((s) => (s.end === 0 ? { line, end: line, last: line } : s));
}
