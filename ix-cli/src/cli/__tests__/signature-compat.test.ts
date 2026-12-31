// Copyright 2026 Ix Infrastructure Inc.

import { describe, expect, it } from "vitest";
import { callSpans, tokenLanguage } from "../code-tokens.js";
import { compatibleChange } from "../signature-compat.js";

/** The lines, and the first one that declares `name`. */
const at = (text: string, name: string) => {
  const lines = text.split("\n");
  const declares = new RegExp(`^\\s*(?:(?:export|declare|private|async|const|function|def|fun|class)\\s+)*${name}\\b`);
  const start = lines.findIndex((l) => declares.test(l)) + 1;
  expect(start).toBeGreaterThan(0);
  return { lines, start };
};
const change = (file: string, name: string, before: string, after: string) => compatibleChange(file, name, at(before, name), at(after, name));
/** `f` declared with these parameters and this return type, in TypeScript. */
const ts = (before: string, after: string) => change("a.ts", "f", `export function f${before} {\n}`, `export function f${after} {\n}`);
const py = (before: string, after: string) => change("a.py", "f", `def f${before}:\n    pass`, `def f${after}:\n    pass`);

describe("compatibleChange: what counts as compatible", () => {
  const added = { added: 1, defaults: 0 };
  const defaults = { added: 0, defaults: 1 };
  const cases: Array<[string, ReturnType<typeof ts>, ReturnType<typeof ts>]> = [
    ["TypeScript: a parameter with a default", ts("(a: string): string", "(a: string, n = 3): string"), added],
    ["TypeScript: an optional parameter", ts("(a: string)", "(a: string, n?: number)"), added],
    ["TypeScript: the first parameter, optional", ts("()", "(n?: number)"), added],
    ["TypeScript: two of them", ts("()", "(n?: number, { deep }: Opts = {})"), { added: 2, defaults: 0 }],
    ["TypeScript: a changed default", ts("(n = 3): void", "(n = 5): void"), defaults],
    ["TypeScript: a changed default of an annotated parameter", ts("(n: number = LOW)", "(n: number = pick(1, [2, 3]))"), defaults],
    ["TypeScript: both", ts("(n = 3)", "(n = 5, s = \"a, b) {\")"), { added: 1, defaults: 1 }],
    ["TypeScript: parameters over several lines, with comments", ts("(a: string)", "(\n  a: string, // the name, really\n  n = 3,\n)"), added],
    ["TypeScript: types with commas, arrows and braces", ts("(m: Map<string, () => void>, o: { a: 1, b: 2 })", "(m: Map<string, () => void>, o: { a: 1, b: 2 }, n = 1)"), added],
    ["TypeScript: an object return type", ts("(): { a: string }", "(n = 1): { a: string }"), added],
    ["TypeScript: an arrow function", change("a.ts", "f", "export const f = async <T,>(a: T): Promise<T> => a;", "export const f = async <T,>(a: T, n = 1): Promise<T> => a;"), added],
    ["TypeScript: a method", change("a.ts", "f", "  private async f(a: string): Promise<void> {", "  private async f(a: string, n?: number): Promise<void> {"), added],
    ["TypeScript: a doc comment that changed with it", change("a.ts", "f",
      "/**\n * @param a the name\n */\nfunction f(a: string) {\n}", "/**\n * @param a the name\n * @param n retries\n */\nfunction f(a: string, n = 3) {\n}"), added],
    ["Python: under a decorator that stays", change("a.py", "f", "@cache\ndef f(a):", "@cache\ndef f(a, n=1):"), added],
    ["TypeScript: under a decorator over several lines that stays", change("a.ts", "f",
      "  @Get({\n    path: \"/a\",\n  })\n  f(a: string) {\n  }", "  @Get({\n    path: \"/a\",\n  })\n  f(a: string, n = 3) {\n  }"), added],
    ["TypeScript: below a call that ends like a decorator does", change("a.ts", "f",
      "x = g({\n  a: 1,\n})\nfunction f(a) {\n}", "x = g({\n  a: 2,\n})\nfunction f(a, n = 3) {\n}"), added],
    ["TypeScript: a curried function whose inner part stays", change("a.ts", "f",
      "const f = (a: string) => (to: string): string => a + to;", "const f = (a: string, n = 3) => (to: string): string => a + to;"), added],
    ["TypeScript: no return type, the same value returned", ts("(a: string)", "(a: string, n = 3)"), added],
    ["JavaScript: a body that changed, not what it returns", change("a.js", "f",
      "function f(a) {\n  log(a)\n  return a\n}\n", "function f(a, n = 3) {\n  for (let i = 0; i < n; i++) { log(a) }\n  return a\n}\n"), added],
    ["Python: a body that changed, not what it returns", change("a.py", "f",
      "def f(a):\n    log(a)\n    return a\n\ndef g():\n    return 1\n", "def f(a, n=3):\n    log(a, n)\n    return a\n\ndef g():\n    return 2\n"), added],
    ["JavaScript: a parameter with a default", change("a.mjs", "f", "function f(a) {}", "function f(a, n = 3) {}"), added],
    ["Python: a parameter with a default", py("(a, *args)", "(a, *args, n=3)"), added],
    ["Python: an annotated one, multi-line", py("(\n    self,\n    a: Dict[str, int],\n) -> int", "(\n    self,\n    a: Dict[str, int],\n    n: int = 3,  # retries, at most\n) -> int"), added],
    ["Python: a changed default", py("(a, n=3)", "(a, n=5)"), defaults],
    ["Python: a changed default, None to a value", py("(a, n=None) -> int", "(a, n=(1, 2)) -> int"), defaults],
  ];
  for (const [label, got, want] of cases) it(label, () => expect(got).toEqual(want));
});

describe("compatibleChange: what does not", () => {
  const cases: Array<[string, ReturnType<typeof ts>]> = [
    ["a required parameter", ts("(a: string)", "(a: string, n: number)")],
    ["a required parameter after an optional one", ts("(a: string)", "(a: string, n = 1, m: number)")],
    ["a parameter added before another", ts("(a: string)", "(n = 1, a: string)")],
    ["a removed parameter", ts("(a: string, b: string)", "(a: string)")],
    ["a removed parameter and an optional one", ts("(a: string, b: string)", "(a: string, n = 1)")],
    ["a reordered parameter", ts("(a: string, b: string, c = 1)", "(b: string, a: string, c = 2)")],
    ["a renamed parameter", py("(a, n=1)", "(b, n=2)")],
    ["a retyped parameter", ts("(a: string)", "(a: number, n = 1)")],
    ["a parameter retyped by its default", ts("(n = 3)", "(n = \"3\")")],
    ["a default whose type is not known", ts("(n = 3)", "(n = DEFAULT)")],
    ["a parameter retyped by its default, Python", py("(n=3)", "(n=\"3\")")],
    ["a default taken away", ts("(a: string, n = 1)", "(a: string, n: number)")],
    ["a changed return type", ts("(a: string): string", "(a: string, n = 1): number")],
    ["a changed object return type", ts("(a: string): { a: string }", "(a: string, n = 1): { a: number }")],
    ["a changed function return type", ts("(a: string): () => string", "(a: string, n = 1): () => number")],
    ["a changed type argument of the return type", ts("(): Promise<{ a: 1 }>", "(n = 1): Promise<{ a: 2 }>")],
    ["a changed return type, Python", py("(a) -> int", "(a, n=1) -> str")],
    ["a dropped export", change("a.ts", "f", "export function f(a) {}", "function f(a, n = 1) {}")],
    ["a function made async", change("a.py", "f", "def f(a):", "async def f(a, n=1):")],
    ["a changed type parameter", change("a.ts", "f", "function f<T>(a: T) {}", "function f<T extends X>(a: T, n = 1) {}")],
    ["a keyword-only marker, Python", py("(a, b)", "(a, *, b, n=1)")],
    ["an added decorator", change("a.py", "f", "    def f(self, a):", "    @staticmethod\n    def f(self, a, n=1):")],
    ["a changed decorator", change("a.ts", "f", "  @Get(\"/a\")\n  f(a: string) {\n  }", "  @Get(\"/b\")\n  f(a: string, n = 1) {\n  }")],
    ...[
      ["  @Get({\n    path: \"/a\",\n  })", "\"/a\"", "\"/b\""],
      ["  @Get({\n    path: \"/a\",\n    then: () => {\n      done();\n    },\n  })\n  @Auth()", "\"/a\"", "\"/b\""],
      ["  @Get({\n    path: \"/a\",\n  })\n", "\"/a\"", "\"/b\""],
    ].map(([d, from, to], i): [string, ReturnType<typeof ts>] => [`a changed decorator over several lines, ${i + 1}`,
      change("a.ts", "f", `${d}\n  f(a: string): void {\n  }`, `${d.replace(from, to)}\n  f(a: string, n = 1): void {\n  }`)]),
    ["a changed decorator over several lines, Python", change("a.py", "f",
      "@route({\n    'path': '/a',\n})\ndef f(a):\n    pass", "@route({\n    'path': '/b',\n})\ndef f(a, n=1):\n    pass")],
    ["a changed argument with a star in a decorator, Python", change("a.py", "f",
      "@route(\n    *A,\n)\ndef f(a):\n    pass", "@route(\n    *B,\n)\ndef f(a, n=1):\n    pass")],
    ["a method turned into a function", change("a.py", "f", "    def f(self, a):", "def f(self, a, n=1):")],
    ["a rest parameter", ts("(a: string)", "(a: string, ...rest: string[])")],
    ["a changed destructured parameter", ts("({ a }: P)", "({ a, b }: P, n = 1)")],
  ];
  for (const [label, got] of cases) it(label, () => expect(got).toBeUndefined());
});

describe("compatibleChange: what a declaration without a return type returns", () => {
  const js = (before: string, after: string) => change("a.js", "f", before, after);
  const cases: Array<[string, ReturnType<typeof ts>]> = [
    ["a required parameter of the inner function", change("a.ts", "f",
      "export const f = (a: string) => (to: string): string => a + to;", "export const f = (a: string, n = 3) => (to: string, cc: string): string => a + to;")],
    ["a retyped parameter of the inner function", change("a.ts", "f",
      "export const f = (a: string) => (to: string): string => a + to;", "export const f = (a: string, n = 3) => (to: number): string => a + to;")],
    ["the inner function on a line of its own", change("a.ts", "f",
      "const f = (a: string) =>\n  async (to: string) => {\n    send(to)\n  }\nconst g = 1", "const f = (a: string, n = 3) =>\n  async (to: string, cc: string) => {\n    send(to)\n  }\nconst g = 1")],
    ["three levels", js("const f = (a) => (b) => (c) => a;", "const f = (a, n = 1) => (b) => (c, d) => a;")],
    ["an inner function returned from a block", js("function f(a) {\n  return (to) => to;\n}", "function f(a, n = 1) {\n  return (to, cc) => to;\n}")],
    ["an inner function returned by name", js(
      "function f(a) {\n  function inner(to) {}\n  return inner;\n}", "function f(a, n = 1) {\n  function inner(to, cc) {}\n  return inner;\n}")],
    ["an inner arrow function without parentheses", js(
      "const f = (a) => {\n  const inner = to => a;\n  return inner;\n};", "const f = (a, n = 1) => {\n  const inner = (to, cc) => a;\n  return inner;\n};")],
    ["the return type of an inner function returned by name", change("a.ts", "f",
      "function f(a) {\n  const inner = (to): { a: string } => g(to);\n  return inner;\n}", "function f(a, n = 1) {\n  const inner = (to): { a: number } => g(to);\n  return inner;\n}")],
    ["a method of a returned object", js(
      "function f(a) {\n  return {\n    send(to) { go(to); },\n  };\n}", "function f(a, n = 1) {\n  return {\n    send(to, cc) { go(to); },\n  };\n}")],
    ["another value", ts("(a: string) {\n  return a;\n}\nfunction g()", "(a: string, n = 1) {\n  return [a];\n}\nfunction g()")],
    ["another value of an arrow function", js("const f = (a) => a;", "const f = (a, n = 1) => [a];")],
    ["another value on the next line", js("function f(a) {\n  return a\n    .b()\n}", "function f(a, n = 1) {\n  return a\n    .c()\n}")],
    ["a type that says nothing", change("a.ts", "f",
      "function f(a: string): any {\n  return (to) => to;\n}", "function f(a: string, n = 1): any {\n  return (to, cc) => to;\n}")],
    ["a decorator factory, Python", change("a.py", "f",
      "def f(a):\n    def inner(fn):\n        return fn\n    return inner", "def f(a, n=1):\n    def inner(fn, name):\n        return fn\n    return inner")],
    ["a decorator factory with a bare Callable, Python", change("a.py", "f",
      "def f(a) -> Callable:\n    def inner(fn):\n        return fn\n    return inner", "def f(a, n=1) -> Callable:\n    def inner(fn, name):\n        return fn\n    return inner")],
    ["a returned lambda, Python", change("a.py", "f", "def f(a):\n    return lambda to: a", "def f(a, n=1):\n    return lambda to, cc: a")],
    ["another value, Python", change("a.py", "f", "def f(a): return a", "def f(a, n=1): return a, n")],
    ["a body that cannot be read", js("function f(a) {\n  return 'x;\n}", "function f(a, n = 1) {\n  return 'x;\n}")],
  ];
  for (const [label, got] of cases) it(label, () => expect(got).toBeUndefined());
});

describe("compatibleChange: what it does not try to take apart", () => {
  const cases: Array<[string, ReturnType<typeof ts>]> = [
    ["another language", change("a.kt", "f", "fun f(a: Int): Int {", "fun f(a: Int, n: Int = 3): Int {")],
    ["an unclosed parameter list", ts("(a: string", "(a: string, n = 3")],
    ["an unclosed string", ts("(a = \"x)", "(a = \"y)")],
    ["a default with a comparison in it", ts("(a = 1)", "(a = 1, n = x < y)")],
    ["a lambda default", py("(a)", "(a, key=lambda x, y=1: x)")],
    ["a variable with a type of its own", change("a.ts", "f", "const f: Handler = (a) => a;", "const f: Handler = (a, n = 1) => a;")],
    ["a wrapped function", change("a.ts", "f", "const f = memo((a) => a);", "const f = memo((a, n = 1) => a);")],
    ["overloads", change("a.ts", "f",
      "function f(a: string): void;\nfunction f(a: number): void;\nfunction f(a: any) {}",
      "function f(a: string, n?: number): void;\nfunction f(a: any) {}")],
    ["method overloads", change("a.ts", "f",
      "  f(a: string): void;\n  f(a: number): void;\n  f(a: any): void {\n  }",
      "  f(a: string, n?: number): void;\n  f(a: any): void {\n  }")],
    ["the same method in two classes", change("a.py", "f",
      "    def f(self, a):\n        pass\nclass B:\n    def f(self):\n        pass",
      "    def f(self, a, n=1):\n        pass\nclass B:\n    def f(self):\n        pass")],
    ["a declaration without a body", change("a.ts", "f", "declare function f(a: string): void;", "declare function f(a: string, n?: number): void;")],
    ["a class", change("a.py", "F", "class F(Base):", "class F(Base, metaclass=M):")],
    ["a change to the spelling only", ts("(a: string)", "( a: string )")],
  ];
  for (const [label, got] of cases) it(label, () => expect(got).toBeUndefined());
});

describe("callSpans", () => {
  /** `end` and `last` of each call to `f` that starts on the line. */
  const spans = (file: string, text: string, line = 1, name = "f") =>
    callSpans(text.split("\n"), line, name, file).map((s) => { expect(s.line).toBe(line); return [s.end, s.last]; });

  it("ends on the line the call's parenthesis closes on", () => {
    expect(spans("a.ts", "return f(\n  'a',\n  1,\n);\ng();")).toEqual([[4, 3]]);
    expect(spans("a.ts", "return f(\n  'a',\n  1);\ng();")).toEqual([[3, 3]]);
    expect(spans("a.ts", "f(1);\ng(\n2);")).toEqual([[1, 1]]);
    expect(spans("a.py", "x = f(\n    a,  # not the end )\n    \"\"\"\n)\n\"\"\",\n)\ny = 1")).toEqual([[6, 5]]);
    expect(spans("A.java", "return f(\n  \")\",\n  ')');")).toEqual([[3, 3]]);
    expect(spans("a.rs", "f::<'a>(\n x);\nlet y: &'a str = f(\n1\n);", 3)).toEqual([[5, 4]]);
  });

  it("reads past strings, templates, comments and regular expressions", () => {
    expect(spans("a.ts", "f(\n  `)${g(\"}\", `)`)}`, /* ) */\n  /[)/]\\)/, // )\n  4 / 2,\n);\nh();")).toEqual([[5, 4]]);
  });

  it("gives each of several calls its own lines", () => {
    expect(spans("a.ts", "g(1, f<string>(\n  2,\n), [\n  3,\n]);")).toEqual([[3, 2]]);
    expect(spans("a.ts", "f(1) + f(\n  2,\n);")).toEqual([[1, 1], [3, 2]]);
    expect(spans("a.ts", "f(1, f(\n  2,\n), 3,\n4);")).toEqual([[4, 4], [3, 2]]);
  });

  it("leaves out the closing line when the next call starts there", () => {
    expect(spans("a.ts", "f(\n  1,\n  2) + f(3);")).toEqual([[3, 2]]);
    expect(spans("a.ts", "f(\n  1,\n  f(3));")).toEqual([[3, 3]]);
  });

  it("stays on the line when the end cannot be told, and is empty when the name is not called there", () => {
    expect(spans("a.ts", "rows.map(f,\n  1);")).toEqual([]);
    expect(spans("a.ts", "log(\"f(\",\n  1);")).toEqual([]);
    expect(spans("a.ts", "f(\n  'it's',\n);")).toEqual([[1, 1]]);
    expect(spans("a.ts", "f(\n  ],\n);")).toEqual([[1, 1]]);
    expect(spans("a.ts", "f(\n  1,")).toEqual([[1, 1]]);
    expect(spans("a.ts", "f(1);", 9)).toEqual([]);
  });

  it("knows the language by the extension", () => {
    expect(["a.tsx", "a.d.ts", "a.cjs", "a.pyi", "a.rb", "a.go", "Makefile"].map(tokenLanguage)).toEqual(["ts", "ts", "js", "python", "hash", "other", "other"]);
  });
});
