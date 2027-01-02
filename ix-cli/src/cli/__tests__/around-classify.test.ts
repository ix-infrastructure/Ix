// Copyright 2026 Ix Infrastructure Inc.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../resolve.js", async (orig) => ({
  ...(await orig<typeof import("../resolve.js")>()),
  ensureReadScope: vi.fn(async () => undefined),
  activeReadScope: () => ({ workspaceId: "ws-test" }),
}));

import { classifyChange, declarationHeader, gatherAround, type AroundRequest } from "../around.js";
import { aroundJson, renderAroundLlm, renderAroundText } from "../around-render.js";
import { SourceFiles } from "../edge-sites.js";

// ── The declaration header ──────────────────────────────────────────────────

describe("declarationHeader", () => {
  const cases: Array<[string, string[], string]> = [
    ["TypeScript", ["export function parseOpts(v: string): Opts {", "  return {};", "}"], "export function parseOpts(v: string): Opts"],
    ["TypeScript, multi-line parameters", [
      "export async function load(", "  path: string,", "  opts: { strict: boolean },", "): Promise<Data> {", "  return x;", "}",
    ], "export async function load(path: string, opts: { strict: boolean }): Promise<Data>"],
    ["JavaScript arrow", ["export const add = (a, b) => a + b;"], "export const add = (a, b) =>"],
    ["JavaScript method", ["  async fetch(url, init) {", "    return 1;", "  }"], "async fetch(url, init)"],
    ["Python, decorated", ["@app.route(\"/x\")", "def handler(req, *, strict=False) -> Response:", "    return ok"], "def handler(req, *, strict=False) -> Response:"],
    ["Python, multi-line", ["def f(", "    a,", "    b,", "):  # trailing comment", "    pass"], "def f(a, b):"],
    ["Java, annotated", ["@Override", "public int compareTo(Item other) {", "  return 0;", "}"], "public int compareTo(Item other)"],
    ["Java, multi-line annotation", ["@Deprecated(", "  since = \"2\"", ")", "public void run() {", "}"], "public void run()"],
    ["Go", ["func (s *Server) Serve(ctx context.Context, l net.Listener) error {", "\treturn nil", "}"], "func (s *Server) Serve(ctx context.Context, l net.Listener) error"],
    ["Kotlin, expression body", ["fun area(w: Int, h: Int): Int = w * h"], "fun area(w: Int, h: Int): Int ="],
    ["Scala", ["def parse(s: String): Option[Int] = {", "  None", "}"], "def parse(s: String): Option[Int] ="],
    ["interface member", ["  size(): number;"], "size(): number;"],
  ];
  for (const [label, lines, header] of cases) {
    it(label, () => expect(declarationHeader(lines, 1)).toBe(header));
  }

  it("ignores whitespace and a trailing comma in the parameter list", () => {
    expect(declarationHeader(["def f( a,  b, ):"], 1)).toBe(declarationHeader(["def f(a, b):"], 1));
  });

  it("is undefined past the end of the text", () => {
    expect(declarationHeader(["x"], 5)).toBeUndefined();
  });
});

// ── What an edit changed ────────────────────────────────────────────────────

/** Classify the definition `name` spanning `anchor` lines before and `current` lines after. */
function classify(before: string[], after: string[], opts: {
  name: string; anchor?: [number, number]; current?: [number, number]; anchored?: boolean; declarations?: [number, number];
}) {
  const a = opts.anchor ?? [1, before.length];
  const c = opts.current ?? [1, after.length];
  return classifyChange({
    name: opts.name, anchorLines: before, currentLines: after,
    anchor: { start: a[0], end: a[1] },
    current: { start: c[0], end: c[1], anchored: opts.anchored ?? true },
    declarations: opts.declarations ? { start: opts.declarations[0], end: opts.declarations[1] } : undefined,
  });
}

describe("classifyChange", () => {
  const ts = ["export function parseOpts(v: string): Opts {", "  return { v };", "}"];

  it("a body edit is `body`, in every language", () => {
    const bodies: Array<[string, string[], string[]]> = [
      ["parseOpts", ts, ["export function parseOpts(v: string): Opts {", "  return { v, w: 1 };", "}"]],
      ["handler", ["@app.route(\"/x\")", "def handler(req):", "    return ok"], ["@app.route(\"/x\")", "def handler(req):", "    return fine"]],
      ["run", ["@Override", "public void run() {", "  a();", "}"], ["@Override", "public void run() {", "  b();", "}"]],
      ["Serve", ["func (s *S) Serve() error {", "\treturn nil", "}"], ["func (s *S) Serve() error {", "\treturn errNo", "}"]],
      ["area", ["fun area(w: Int): Int {", "  return w", "}"], ["fun area(w: Int): Int {", "  return w * 2", "}"]],
    ];
    for (const [name, before, after] of bodies) expect(classify(before, after, { name }).kind, name).toBe("body");
  });

  it("an added parameter, a changed return type or a dropped `export` is `signature`, with both headers", () => {
    expect(classify(ts, ["export function parseOpts(v: string, strict: boolean): Opts {", "  return { v };", "}"], { name: "parseOpts" }))
      .toEqual({
        kind: "signature",
        before: ["export function parseOpts(v: string): Opts"],
        after: ["export function parseOpts(v: string, strict: boolean): Opts"],
      });
    expect(classify(ts, ["export function parseOpts(v: string): Options {", "  return { v };", "}"], { name: "parseOpts" }).kind).toBe("signature");
    expect(classify(ts, ["function parseOpts(v: string): Opts {", "  return { v };", "}"], { name: "parseOpts" }).kind).toBe("signature");
    expect(classify(["def f(a):", "  pass"], ["def f(a, b=None):", "  pass"], { name: "f" }).kind).toBe("signature");
    expect(classify(["public int size() {", "}"], ["public long size() {", "}"], { name: "size" }).kind).toBe("signature");
  });

  it("a renamed or deleted definition is `removed`", () => {
    const renamed = ["export function parseOptions(v: string): Opts {", "  return { v };", "}"];
    expect(classify(ts, renamed, { name: "parseOpts", anchored: false }))
      .toEqual({ kind: "removed", before: ["export function parseOpts(v: string): Opts"] });
    expect(classify(ts, [""], { name: "parseOpts", anchored: false }).kind).toBe("removed");
    // A typed Java method anchorSpan does not recognise is still declared.
    expect(classify(["public int size() {", "}"], ["", "public int size() {", "}"], { name: "size", anchored: false, current: [1, 2] }).kind)
      .not.toBe("removed");
  });

  it("an enum constant added or removed, or an interface member changed, that is not a definition of its own is `members`", () => {
    const before = ["export enum Color {", "  Red,", "  Green,", "}"];
    const after = ["export enum Color {", "  Red,", "  Green,", "  Blue,", "}"];
    expect(classify(before, after, { name: "Color", declarations: [3, 4] }))
      .toEqual({ kind: "members", before: [], after: ["Blue,"] });
    expect(classify(before, ["export enum Color {", "  Red,", "}"], { name: "Color", declarations: [2, 2] }))
      .toEqual({ kind: "members", before: ["Green,"], after: [] });
    const iface = ["interface Shape {", "  area(): number;", "}"];
    expect(classify(iface, ["interface Shape {", "  area(scale: number): number;", "}"], { name: "Shape", declarations: [2, 2] }))
      .toEqual({ kind: "members", before: ["area(): number;"], after: ["area(scale: number): number;"] });
  });
});

// ── gatherAround with `classify` ────────────────────────────────────────────

const node = (id: string, kind: string, name: string, path: string, lines?: [number, number]) => ({
  id, kind, name, provenance: { sourceUri: path },
  attrs: lines ? { line_start: lines[0], line_end: lines[1] } : {},
});

const LIB_BEFORE = [
  "export function target(x: number) {", // 1
  "  return x + 1;", //                     2
  "}", //                                   3
  "", //                                    4
  "export function local() {", //           5
  "  return target(1);", //                 6
  "}", //                                   7
];

const FILES: Record<string, string[]> = {
  "src/strong.ts": ["import { target } from \"./lib.js\";", "export function strong() {", "  return target(2);", "}"],
  "src/weak.ts": ["import * as l from \"./lib.js\";", "export function weak() {", "  return l.target(3);", "}"],
  "src/old.ts": ["import { target } from \"./lib.js\";", "export function old() {", "  return target(4);", "}"],
  "src/cli.ts": ["import { target } from \"./lib.js\";", "program.option(\"--x <n>\", \"x\", target);"],
};

let root: string;
const env = { ...process.env };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ix-around-classify-"));
  for (const [rel, lines] of Object.entries(FILES)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), lines.join("\n"));
  }
  process.env.IX_HOME = join(root, ".ix-home");
  process.env.IX_GRAPH_HEALTH = "0";
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  process.env = env;
});

/** `target` is called from strong.ts (0.95), weak.ts (0.5), old.ts (no confidence) and local() in its own file. */
function mockClient() {
  const file = node("f-lib", "file", "lib.ts", "src/lib.ts");
  const target = node("d-target", "function", "target", "src/lib.ts", [1, 3]);
  const local = node("d-local", "function", "local", "src/lib.ts", [5, 7]);
  const callers = [
    node("d-strong", "function", "strong", "src/strong.ts", [2, 4]),
    node("d-weak", "function", "weak", "src/weak.ts", [2, 4]),
    node("d-old", "function", "old", "src/old.ts", [2, 4]),
    local,
  ];
  const edges = [
    { src: "d-strong", dst: "d-target", predicate: "CALLS", attrs: { confidence: 0.95, tier: "type" } },
    { src: "d-weak", dst: "d-target", predicate: "CALLS", attrs: { confidence: 0.5, tier: "global" } },
    { src: "d-old", dst: "d-target", predicate: "CALLS", attrs: {} },
    { src: "d-local", dst: "d-target", predicate: "CALLS", attrs: {} },
  ];
  return {
    endpoint: "http://mock",
    search: vi.fn(async () => [file]),
    workspaceSystem: vi.fn(async () => ({ systemId: null })),
    currentRevision: vi.fn(async () => ({ rev: 1 })),
    stats: vi.fn(async () => ({})),
    expand: vi.fn(async (id: string, opts: any) => {
      const preds = (opts?.predicates ?? []).join(",");
      if (id === "f-lib" && preds === "CONTAINS") {
        return { nodes: [target, local], edges: [
          { src: "f-lib", dst: "d-target", predicate: "CONTAINS" },
          { src: "f-lib", dst: "d-local", predicate: "CONTAINS" },
        ] };
      }
      if (id === "f-lib" && preds === "IMPORTS") {
        return { nodes: ["strong", "weak", "old", "cli"].map((n) => node(`f-${n}`, "file", `${n}.ts`, `src/${n}.ts`)), edges: [] };
      }
      if (id === "d-target" && preds === "CALLS,REFERENCES") return { nodes: callers, edges };
      return { nodes: [], edges: [] };
    }),
  };
}

function request(after: string[], over: Partial<AroundRequest> = {}): AroundRequest {
  return {
    relPath: "src/lib.ts", ranges: [{ start: 1, end: 1 }], anchorLines: LIB_BEFORE, currentLines: after,
    files: new SourceFiles(root), ...over,
  };
}

const SIGNATURE = ["export function target(x: number, y: number) {", ...LIB_BEFORE.slice(1)];

describe("gatherAround with classify", () => {
  beforeAll(() => writeFileSync(join(root, "src/lib.ts"), SIGNATURE.join("\n")));

  it("keeps only same-file callers and edges at or above the bar, and counts the rest", async () => {
    const result = await gatherAround(mockClient() as any, request(SIGNATURE, { classify: { minConfidence: 0.8 } }));
    const s = result.symbols[0];
    expect(s.change).toEqual({
      kind: "signature", before: ["export function target(x: number)"], after: ["export function target(x: number, y: number)"],
    });
    expect(s.callers.rows.map((r) => [r.path, r.line, r.tier, r.confidence])).toEqual([
      ["src/strong.ts", 3, "type", 0.95],
      ["src/lib.ts", 6, "same_file", undefined],
    ]);
    // weak.ts (0.5) and old.ts (an edge with no confidence) are below the bar,
    // and do not come back as importers either: old.ts names `target` in its
    // import, but its call is the one the graph is unsure of.
    expect(s.callers.total).toBe(2);
    expect(s.users.rows.map((r) => [r.path, r.tier])).toEqual([["src/cli.ts", "importer"]]);
    expect(s.filtered).toEqual({ belowBar: 2, touched: 0 });
  });

  it("honours a lower bar", async () => {
    const result = await gatherAround(mockClient() as any, request(SIGNATURE, { classify: { minConfidence: 0.4 } }));
    expect(result.symbols[0].callers.rows.map((r) => r.path)).toEqual(["src/strong.ts", "src/weak.ts", "src/lib.ts"]);
  });

  it("leaves out sites the agent already edited, by the line", async () => {
    const touched = (p: string, { line }: { line: number }) => p === "src/strong.ts" && Math.abs(line - 3) <= 1;
    const result = await gatherAround(mockClient() as any, request(SIGNATURE, { classify: { minConfidence: 0.8, touched } }));
    expect(result.symbols[0].callers.rows.map((r) => r.path)).toEqual(["src/lib.ts"]);
    expect(result.symbols[0].filtered?.touched).toBe(1);
  });

  it("for a removed name, keeps call sites whose line still says it and drops one rewritten", async () => {
    const renamed = ["export function aim(x: number) {", "  return x + 1;", "}", "", "export function local() {", "  return aim(1);", "}"];
    writeFileSync(join(root, "src/lib.ts"), renamed.join("\n"));
    try {
      const result = await gatherAround(mockClient() as any, request(renamed, { classify: { minConfidence: 0.8 } }));
      const s = result.symbols[0];
      expect(s.change?.kind).toBe("removed");
      // strong.ts still calls `target`; local() in lib.ts was rewritten to `aim`.
      expect(s.callers.rows.map((r) => r.path)).toEqual(["src/strong.ts"]);
      expect(s.filtered?.touched).toBe(1);
    } finally {
      writeFileSync(join(root, "src/lib.ts"), SIGNATURE.join("\n"));
    }
  });

  it("without classify answers exactly as before: no change, tiers or filtered counts", async () => {
    const plain = await gatherAround(mockClient() as any, request(SIGNATURE));
    const s = plain.symbols[0];
    expect(s).not.toHaveProperty("change");
    expect(s).not.toHaveProperty("filtered");
    expect(s.callers.total).toBe(4);
    for (const r of [...s.callers.rows, ...s.users.rows]) {
      expect(r).not.toHaveProperty("tier");
      expect(r).not.toHaveProperty("confidence");
    }
    expect(JSON.stringify(aroundJson(plain))).not.toMatch(/"(change|filtered|tier|confidence)"/);
    expect(renderAroundText(plain)).not.toMatch(/signature|was:|now:/);
    expect(renderAroundLlm(plain).join("\n")).not.toMatch(/change|tier/);
  });

  it("classifies a removed method as removed when another class in the file declares the same method name", async () => {
    const shapesBefore = [
      "export class Circle {",
      "  size = 1;",
      "",
      "  describe(): string {",
      '    return "circle";',
      "  }",
      "}",
      "",
      "export class Square {",
      "  size = 1;",
      "",
      "  describe(): string {",
      '    return "square";',
      "  }",
      "}",
    ];
    const shapesAfter = [
      "export class Circle {",
      "  size = 1;",
      "}",
      "",
      "export class Square {",
      "  size = 1;",
      "",
      "  describe(): string {",
      '    return "square";',
      "  }",
      "}",
    ];
    const reportLines = [
      'import { Circle } from "./shapes";',
      "",
      "export function circleLabel(c: Circle): string {",
      "  return c.describe();",
      "}",
    ];
    writeFileSync(join(root, "src/shapes.ts"), shapesAfter.join("\n"));
    writeFileSync(join(root, "src/report.ts"), reportLines.join("\n"));
    const shapesFile = node("f-shapes", "file", "shapes.ts", "src/shapes.ts");
    const circle = node("c-circle", "class", "Circle", "src/shapes.ts", [1, 7]);
    const circleDescribe = node("m-circle-describe", "method", "describe", "src/shapes.ts", [4, 6]);
    const square = node("c-square", "class", "Square", "src/shapes.ts", [9, 15]);
    const squareDescribe = node("m-square-describe", "method", "describe", "src/shapes.ts", [12, 14]);
    const circleLabel = node("d-circleLabel", "function", "circleLabel", "src/report.ts", [3, 5]);
    const client = {
      endpoint: "http://mock",
      search: vi.fn(async () => [shapesFile]),
      workspaceSystem: vi.fn(async () => ({ systemId: null })),
      currentRevision: vi.fn(async () => ({ rev: 1 })),
      stats: vi.fn(async () => ({})),
      expand: vi.fn(async (id: string, opts: any) => {
        const preds = (opts?.predicates ?? []).join(",");
        if (id === "f-shapes" && preds === "CONTAINS") {
          return {
            nodes: [circle, circleDescribe, square, squareDescribe],
            edges: [
              { src: "f-shapes", dst: "c-circle", predicate: "CONTAINS" },
              { src: "c-circle", dst: "m-circle-describe", predicate: "CONTAINS" },
              { src: "f-shapes", dst: "c-square", predicate: "CONTAINS" },
              { src: "c-square", dst: "m-square-describe", predicate: "CONTAINS" },
            ],
          };
        }
        if (id === "m-circle-describe" && preds === "CALLS,REFERENCES") {
          return {
            nodes: [circleLabel],
            edges: [{ src: "d-circleLabel", dst: "m-circle-describe", predicate: "CALLS", attrs: { confidence: 0.95, tier: "type" } }],
          };
        }
        return { nodes: [], edges: [] };
      }),
    };
    const result = await gatherAround(client as any, {
      relPath: "src/shapes.ts",
      ranges: [{ start: 4, end: 6 }],
      anchorLines: shapesBefore,
      currentLines: shapesAfter,
      files: new SourceFiles(root),
      classify: { minConfidence: 0.8 },
    });
    const s = result.symbols.find((sym) => sym.id === "m-circle-describe");
    expect(s?.change).toEqual({ kind: "removed", before: ["describe(): string"] });
    expect(s?.callers.rows.map((r) => [r.path, r.line])).toEqual([["src/report.ts", 4]]);
  });

  it("classifies a removed method in the last class when an earlier class declares the same method name", async () => {
    const shapesBefore = [
      "export class Circle {",
      "  describe(): string {",
      '    return "circle";',
      "  }",
      "}",
      "",
      "export class Square {",
      "  describe(): string {",
      '    return "square";',
      "  }",
      "}",
    ];
    const squareDeleted = [
      "export class Circle {",
      "  describe(): string {",
      '    return "circle";',
      "  }",
      "}",
      "",
      "export class Square {",
      "}",
    ];
    writeFileSync(join(root, "src/shapes2.ts"), squareDeleted.join("\n"));
    const shapesFile = node("f-shapes2", "file", "shapes2.ts", "src/shapes2.ts");
    const circle = node("c-circle2", "class", "Circle", "src/shapes2.ts", [1, 5]);
    const circleDescribe = node("m-circle2-describe", "method", "describe", "src/shapes2.ts", [2, 4]);
    const square = node("c-square2", "class", "Square", "src/shapes2.ts", [7, 11]);
    const squareDescribe = node("m-square2-describe", "method", "describe", "src/shapes2.ts", [8, 10]);
    const client = {
      endpoint: "http://mock",
      search: vi.fn(async () => [shapesFile]),
      workspaceSystem: vi.fn(async () => ({ systemId: null })),
      currentRevision: vi.fn(async () => ({ rev: 1 })),
      stats: vi.fn(async () => ({})),
      expand: vi.fn(async (id: string, opts: any) => {
        const preds = (opts?.predicates ?? []).join(",");
        if (id === "f-shapes2" && preds === "CONTAINS") {
          return {
            nodes: [circle, circleDescribe, square, squareDescribe],
            edges: [
              { src: "f-shapes2", dst: "c-circle2", predicate: "CONTAINS" },
              { src: "c-circle2", dst: "m-circle2-describe", predicate: "CONTAINS" },
              { src: "f-shapes2", dst: "c-square2", predicate: "CONTAINS" },
              { src: "c-square2", dst: "m-square2-describe", predicate: "CONTAINS" },
            ],
          };
        }
        return { nodes: [], edges: [] };
      }),
    };
    const result = await gatherAround(client as any, {
      relPath: "src/shapes2.ts",
      ranges: [{ start: 8, end: 10 }],
      anchorLines: shapesBefore,
      currentLines: squareDeleted,
      files: new SourceFiles(root),
      classify: { minConfidence: 0.8 },
    });
    const s = result.symbols.find((sym) => sym.id === "m-square2-describe");
    expect(s?.change).toEqual({ kind: "removed", before: ["describe(): string"] });
  });
});
