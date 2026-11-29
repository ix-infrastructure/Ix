// Copyright 2026 Ix Infrastructure Inc.

import { afterAll, afterEach, describe, expect, it } from "vitest";
import { FakeBackend, type ReadEdge, type ReadGraph, type ReadNode } from "./helpers/fake-backend.js";
import { runCommand, type RunCommandResult } from "./helpers/run-command.js";
import { normalise } from "./helpers/normalise-output.js";

/**
 * `ix context` and `ix trace` print the same thing whether their expands go
 * out one `POST /v1/expand` each or a few `POST /v1/expand/batch` requests
 * (Ix-memory 1.0.33+), and a backend without the batch route sees exactly the
 * single expands it always did.
 *
 * Two FakeBackends serve one graph. Both answer a single expand the way
 * Ix-memory does by default (`induced`: the edges between the returned
 * neighbours too), which the batch route never returns; one serves the batch
 * route, the other answers it 404 like an older backend. The snapshots were
 * recorded by the CLI before it used the batch route, so they pin the output
 * and the single expands of today's code.
 */

const gid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** `lines` of source, an entity on each named line range. */
function file(lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

const ENGINE_TS = file([
  "import { Helper, format } from './util';",          // 1
  "import { loadConfig, saveConfig } from './config';", // 2
  "export class Engine {",                               // 3
  "  start() { loadConfig(); Helper.clamp(); }",         // 4
  "  stop() { saveConfig(); }",                          // 5
  "  tick() { Helper.lerp(); format(); }",               // 6
  "  reset() {}",                                        // 7
  "}",                                                   // 8
  "export function boot() { new Engine().start(); }",    // 9
]);
const UTIL_TS = file([
  "export class Helper {",                               // 1
  "  static clamp() { return format(); }",               // 2
  "  static lerp() { return 0; }",                       // 3
  "}",                                                   // 4
  "export function format() { return ''; }",             // 5
]);
const CONFIG_TS = file([
  "import { format } from './util';",                    // 1
  "export function loadConfig() { return format(); }",   // 2
  "export function saveConfig() {}",                     // 3
  "export function spin() { new Engine().tick(); }",     // 4
]);
const APP_TS = file([
  "import { Engine, boot } from './engine';",            // 1
  "export function main() { boot(); new Engine().start(); new Engine().reset; }", // 2
  "export function run() { new Engine().tick(); loop(); }", // 3
  "export function loop() { new Engine().tick(); new Engine().stop(); }", // 4
]);
const APP_TEST_TS = file([
  "import { main } from './app';",                       // 1
  "export function testMain() { main(); }",              // 2
]);

const at = (uri: string, lineStart: number, lineEnd = lineStart) =>
  ({ uri, attrs: { language: "typescript", line_start: lineStart, line_end: lineEnd } });

const NODES: ReadNode[] = [
  { id: gid(1), kind: "file", name: "engine.ts", ...at("src/engine.ts", 1, 9) },
  { id: gid(2), kind: "file", name: "util.ts", ...at("src/util.ts", 1, 5) },
  { id: gid(3), kind: "file", name: "config.ts", ...at("src/config.ts", 1, 4) },
  { id: gid(4), kind: "file", name: "app.ts", ...at("src/app.ts", 1, 4) },
  { id: gid(5), kind: "file", name: "app.test.ts", ...at("src/app.test.ts", 1, 2) },
  { id: gid(10), kind: "class", name: "Engine", ...at("src/engine.ts", 3, 8) },
  { id: gid(11), kind: "method", name: "start", ...at("src/engine.ts", 4) },
  { id: gid(12), kind: "method", name: "stop", ...at("src/engine.ts", 5) },
  { id: gid(13), kind: "method", name: "tick", ...at("src/engine.ts", 6) },
  { id: gid(14), kind: "method", name: "reset", ...at("src/engine.ts", 7) },
  { id: gid(15), kind: "function", name: "boot", ...at("src/engine.ts", 9) },
  { id: gid(20), kind: "class", name: "Helper", ...at("src/util.ts", 1, 4) },
  { id: gid(21), kind: "method", name: "clamp", ...at("src/util.ts", 2) },
  { id: gid(22), kind: "method", name: "lerp", ...at("src/util.ts", 3) },
  { id: gid(23), kind: "function", name: "format", ...at("src/util.ts", 5) },
  { id: gid(30), kind: "function", name: "loadConfig", ...at("src/config.ts", 2) },
  { id: gid(31), kind: "function", name: "saveConfig", ...at("src/config.ts", 3) },
  { id: gid(32), kind: "function", name: "spin", ...at("src/config.ts", 4) },
  { id: gid(40), kind: "function", name: "main", ...at("src/app.ts", 2) },
  { id: gid(41), kind: "function", name: "run", ...at("src/app.ts", 3) },
  { id: gid(42), kind: "function", name: "loop", ...at("src/app.ts", 4) },
  { id: gid(50), kind: "function", name: "testMain", ...at("src/app.test.ts", 2) },
];

let edgeId = 1000;
const edge = (src: number, dst: number, predicate: string): ReadEdge =>
  ({ id: gid(edgeId++), src: gid(src), dst: gid(dst), predicate });

const EDGES: ReadEdge[] = [
  // Containment.
  edge(1, 10, "CONTAINS"), edge(10, 11, "CONTAINS"), edge(10, 12, "CONTAINS"), edge(10, 13, "CONTAINS"),
  edge(10, 14, "CONTAINS"), edge(1, 15, "CONTAINS"),
  edge(2, 20, "CONTAINS"), edge(20, 21, "CONTAINS"), edge(20, 22, "CONTAINS"), edge(2, 23, "CONTAINS"),
  edge(3, 30, "CONTAINS"), edge(3, 31, "CONTAINS"), edge(3, 32, "CONTAINS"),
  edge(4, 40, "CONTAINS"), edge(4, 41, "CONTAINS"), edge(4, 42, "CONTAINS"),
  edge(5, 50, "CONTAINS"),
  // Imports.
  edge(1, 2, "IMPORTS"), edge(1, 3, "IMPORTS"), edge(3, 2, "IMPORTS"), edge(4, 1, "IMPORTS"), edge(5, 4, "IMPORTS"),
  // Calls: callers of `tick` call each other (run -> loop), so a single
  // expand's induced edges differ from the batch route's walked edges.
  edge(40, 15, "CALLS"), edge(40, 11, "CALLS"), edge(40, 14, "REFERENCES"),
  edge(41, 13, "CALLS"), edge(41, 42, "CALLS"), edge(42, 13, "CALLS"), edge(42, 12, "CALLS"),
  edge(15, 11, "CALLS"), edge(15, 10, "REFERENCES"),
  edge(11, 30, "CALLS"), edge(11, 21, "CALLS"), edge(12, 31, "CALLS"),
  edge(13, 22, "CALLS"), edge(13, 23, "CALLS"),
  edge(21, 23, "CALLS"), edge(30, 23, "CALLS"),
  edge(50, 40, "CALLS"),
  // `tick`'s callers are run, loop and spin; run also calls spin. A single
  // expand of tick's callers holds run -> loop and run -> spin as well, which
  // rank run first among them; by the walked edges alone loop comes first.
  edge(32, 13, "CALLS"), edge(41, 32, "CALLS"),
];

const ISSUE_MD = file([
  "# Engine.tick stalls after loadConfig",
  "",
  "`tick` in src/engine.ts never returns once `loadConfig` has run;",
  "src/util.ts `format` looks involved.",
]);

const GRAPH: ReadGraph = {
  nodes: NODES,
  edges: EDGES,
  files: {
    "src/engine.ts": ENGINE_TS, "src/util.ts": UTIL_TS, "src/config.ts": CONFIG_TS,
    "src/app.ts": APP_TS, "src/app.test.ts": APP_TEST_TS, "issue.md": ISSUE_MD,
  },
};

/** The expand-family routes: what this test counts. */
const EXPAND_ROUTES = new Set(["/v1/expand", "/v1/expand/batch", "/v1/expand-by-name"]);

const backends: FakeBackend[] = [];
function backendWith(batch: boolean): FakeBackend {
  const b = new FakeBackend();
  b.readGraph = GRAPH;
  b.inducedExpand = true;
  if (!batch) b.expandBatchStatus = 404;
  backends.push(b);
  return b;
}

afterEach(() => {
  for (const b of backends) {
    expect(b.unknownPaths, "endpoints the fake does not implement").toEqual([]);
  }
});
afterAll(async () => {
  await Promise.all(backends.map((b) => b.stop()));
});

interface Observed {
  text: string;
  /** Requests to each expand-family route. */
  counts: Record<string, number>;
  /** The single `/v1/expand` bodies, sorted: the expands a run asked for one at a time. */
  singles: string[];
}

/** A bundle's `generatedAt`: the one value that differs per run. */
const TIMESTAMP = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;

function render(argv: string[], run: RunCommandResult): string {
  const clean = (text: string) => normalise(text, run).replace(TIMESTAMP, "<TIME>");
  return [
    `$ ix ${argv.join(" ")}`,
    `exit: ${run.exitCode}`,
    "--- stdout",
    clean(run.stdout),
    "--- stderr",
    clean(run.stderr),
  ].join("\n");
}

async function observe(backend: FakeBackend, argv: string[], graph: ReadGraph = GRAPH): Promise<Observed> {
  backend.reads.length = 0;
  // A fresh backend per run: which routes it serves is remembered per endpoint.
  const run = await runCommand(argv, { backend, files: graph.files });
  const counts: Record<string, number> = {};
  const singles: string[] = [];
  for (const r of backend.reads) {
    if (!EXPAND_ROUTES.has(r.path)) continue;
    counts[r.path] = (counts[r.path] ?? 0) + 1;
    if (r.path === "/v1/expand") singles.push(JSON.stringify(r.body));
  }
  return { text: render(argv, run), counts, singles: singles.sort() };
}

const total = (o: Observed) => Object.values(o.counts).reduce((a, b) => a + b, 0);

/**
 * `maxWithBatch` is a concrete bound on the expand-family requests with the
 * batch route, and below what the run sends without it.
 * `singleWalk`: a trace tree walk over several predicates, whose expands stay
 * single (`buildTraceTree`'s `expandAll`); with the route it sends exactly the
 * single expands it sends without, and no batch request.
 * `speculative`: the walk asks ahead for neighbours it may never read and stops
 * asking once it finds its route, so which of them go out depends on how fast
 * answers come back -- for today's code as much as for this one.
 */
const CASES: Array<{ name: string; argv: string[]; maxWithBatch?: number; singleWalk?: boolean; speculative?: boolean }> = [
  { name: "context of a class", argv: ["context", "Engine"], maxWithBatch: 18 },
  { name: "context of a method", argv: ["context", "tick"], maxWithBatch: 12 },
  { name: "context --from-issue", argv: ["context", "--from-issue", "issue.md"], maxWithBatch: 26 },
  { name: "trace, both directions", argv: ["trace", "tick"], singleWalk: true },
  { name: "trace --downstream", argv: ["trace", "main", "--downstream"], singleWalk: true },
  { name: "trace --kind contains --downstream", argv: ["trace", "Engine", "--kind", "contains", "--downstream"], maxWithBatch: 2 },
  { name: "trace --kind imports, both directions", argv: ["trace", "util.ts", "--kind", "imports"], maxWithBatch: 3 },
  { name: "trace --to", argv: ["trace", "main", "--to", "format"], maxWithBatch: 5, speculative: true },
];

/** Every expand a `--to` search may send: one per direction for each node, all predicates, one hop. */
const TRACE_PATH_EXPANDS = new Set(NODES.flatMap((n) => ["out", "in"].map((direction) => JSON.stringify({
  nodeId: n.id, direction, predicates: ["CALLS", "IMPORTS", "REFERENCES", "EXTENDS", "CONTAINS"], hops: 1,
}))));

describe.each(CASES)("ix $name", ({ argv, maxWithBatch, singleWalk, speculative }) => {
  describe.each(["text", "json"])("--format %s", (format) => {
    it("prints the same with and without the batch route, in fewer requests with it", async () => {
      const args = [...argv, "--format", format];
      const without = await observe(backendWith(false), args);
      const withBatch = await observe(backendWith(true), args);

      // Today's output, byte for byte, either way.
      expect(without.text).toMatchSnapshot("output");
      expect(withBatch.text).toBe(without.text);

      // Without the route: the single expands today's code sends, and at most
      // one batch request that found the route missing.
      if (speculative) {
        for (const body of without.singles) expect(TRACE_PATH_EXPANDS).toContain(body);
      } else {
        expect(without.singles).toMatchSnapshot("single expands");
      }
      expect(without.counts["/v1/expand/batch"] ?? 0).toBeLessThanOrEqual(1);

      if (singleWalk) {
        // With it: the same single expands, and nothing else.
        expect(withBatch.singles).toEqual(without.singles);
        expect(withBatch.counts["/v1/expand/batch"] ?? 0).toBe(0);
        return;
      }
      // With it: far fewer expand-family requests.
      expect(total(withBatch)).toBeLessThanOrEqual(maxWithBatch!);
      expect(total(withBatch)).toBeLessThan(total(without) - (without.counts["/v1/expand/batch"] ?? 0));
    });
  });
});

/**
 * Return edges of another predicate. `alpha` REFERENCES `beta`, which CALLS
 * `alpha` back; `alpha` also IMPORTS `gamma`, and `delta` IMPORTS `beta`. A
 * single expand of `alpha` (out) or `beta` (in) for every predicate holds the
 * return edge as well (Ix-memory induces over the seed and its neighbours, by
 * the requested predicates), and the tree walk lists `beta` (or `alpha`) under
 * CALLS, ahead of the IMPORTS neighbour. The batch route leaves that edge out,
 * so a walk that sent those expands through it would print another order, and
 * under `--cap` keep other siblings. `alpha` and `beta` sit one level below
 * the root, next to a sibling (`omega`, `eps`), so their expands go out
 * together: a lone expand is always sent single.
 */
const LOOP_TS = file([
  "export function start() { alpha(); omega(); }",       // 1
  "export function alpha() { return beta; }",            // 2
  "export function beta() { alpha(); sink(); }",          // 3
  "export function gamma() {}",                           // 4
  "export function delta() {}",                           // 5
  "export function omega() {}",                           // 6
  "export function sink() {}",                            // 7
  "export function eps() { sink(); }",                    // 8
]);
const LOOP_GRAPH: ReadGraph = {
  nodes: [
    { id: gid(301), kind: "file", name: "loop.ts", ...at("src/loop.ts", 1, 8) },
    { id: gid(310), kind: "function", name: "start", ...at("src/loop.ts", 1) },
    { id: gid(311), kind: "function", name: "alpha", ...at("src/loop.ts", 2) },
    { id: gid(312), kind: "function", name: "beta", ...at("src/loop.ts", 3) },
    { id: gid(313), kind: "function", name: "gamma", ...at("src/loop.ts", 4) },
    { id: gid(314), kind: "function", name: "delta", ...at("src/loop.ts", 5) },
    { id: gid(315), kind: "function", name: "omega", ...at("src/loop.ts", 6) },
    { id: gid(316), kind: "function", name: "sink", ...at("src/loop.ts", 7) },
    { id: gid(317), kind: "function", name: "eps", ...at("src/loop.ts", 8) },
  ],
  edges: [
    ...[310, 311, 312, 313, 314, 315, 316, 317].map((n) => edge(301, n, "CONTAINS")),
    edge(310, 311, "CALLS"), edge(310, 315, "CALLS"),
    edge(311, 312, "REFERENCES"), edge(312, 311, "CALLS"),
    edge(311, 313, "IMPORTS"), edge(314, 312, "IMPORTS"),
    edge(312, 316, "CALLS"), edge(317, 316, "CALLS"),
  ],
  files: { "src/loop.ts": LOOP_TS },
};

/**
 * `capped`: the walk asks for a queued neighbour's expand before it reads it,
 * and once the cap cuts the walk it skips the requests still waiting, so which
 * unread expands reach the backend depends on timing -- for today's code as
 * much as for this one. For these cases the test checks only what holds either
 * way: the expands the printed tree had to read went out, and every other one
 * is a one-hop expand, in the walk's direction, of a node in the graph.
 */
interface LoopCase {
  name: string;
  argv: string[];
  capped?: { direction: "out" | "in"; read: number[] };
}
const LOOP_CASES: LoopCase[] = [
  { name: "trace --downstream", argv: ["trace", "start", "--downstream"] },
  { name: "trace --upstream", argv: ["trace", "sink", "--upstream"] },
  { name: "trace, both directions", argv: ["trace", "beta"] },
  {
    name: "trace --downstream --cap 3",
    argv: ["trace", "start", "--downstream", "--cap", "3"],
    capped: { direction: "out", read: [310, 311] },
  },
  {
    name: "trace --upstream --cap 4",
    argv: ["trace", "sink", "--upstream", "--cap", "4"],
    capped: { direction: "in", read: [316, 312] },
  },
];

const ALL_PREDICATES = ["CALLS", "IMPORTS", "REFERENCES", "EXTENDS", "CONTAINS"];
const loopExpand = (id: string, direction: string) =>
  JSON.stringify({ nodeId: id, direction, predicates: ALL_PREDICATES, hops: 1 });

describe.each(LOOP_CASES)("ix $name, over return edges", ({ argv, capped }) => {
  it.each(["text", "json"])("--format %s: the same with and without the batch route", async (format) => {
    const loopBackend = (batch: boolean) => {
      const b = backendWith(batch);
      b.readGraph = LOOP_GRAPH;
      return b;
    };
    const args = [...argv, "--format", format];
    const without = await observe(loopBackend(false), args, LOOP_GRAPH);
    const withBatch = await observe(loopBackend(true), args, LOOP_GRAPH);
    expect(without.text).toMatchSnapshot("output");
    // Output first: a request mismatch below must not hide an output difference.
    expect(withBatch.text).toBe(without.text);
    if (capped) {
      const mayGo = new Set(LOOP_GRAPH.nodes.map((n) => loopExpand(n.id, capped.direction)));
      const mustGo = capped.read.map((n) => loopExpand(gid(n), capped.direction));
      for (const run of [without, withBatch]) {
        expect(run.singles).toEqual(expect.arrayContaining(mustGo));
        for (const body of run.singles) expect(mayGo).toContain(body);
        // `singles` is sorted, so a body sent twice sits next to itself.
        expect(new Set(run.singles).size).toBe(run.singles.length);
      }
    } else {
      expect(without.singles).toMatchSnapshot("single expands");
      expect(withBatch.singles).toEqual(without.singles);
    }
    // These walks expand every predicate at once, which stays on single expand.
    expect(without.counts["/v1/expand/batch"] ?? 0).toBe(0);
    expect(withBatch.counts["/v1/expand/batch"] ?? 0).toBe(0);
  });
});

/**
 * A member whose users call each other a lot: a single expand's induced edges
 * take its answer to the usage cap (`used by 3+`), the batch route's walked
 * edges do not. `ix context` asks a leading member's count again alone, so the
 * `+` survives the batch route.
 */
const HUB_TS = file([
  "export class Hub {",                                  // 1
  "  ping() {}",                                          // 2
  "  pong() {}",                                          // 3
  "}",                                                    // 4
]);
const USERS_TS = file([
  "import { Hub } from './hub';",                         // 1
  "export function u1() { new Hub().ping(); u2(); }",     // 2
  "export function u2() { new Hub().ping(); u3(); }",     // 3
  "export function u3() { new Hub().ping(); u1(); new Hub().pong(); }", // 4
]);
const HUB_GRAPH: ReadGraph = {
  nodes: [
    { id: gid(201), kind: "file", name: "hub.ts", ...at("src/hub.ts", 1, 4) },
    { id: gid(202), kind: "file", name: "users.ts", ...at("src/users.ts", 1, 4) },
    { id: gid(210), kind: "class", name: "Hub", ...at("src/hub.ts", 1, 4) },
    { id: gid(211), kind: "method", name: "ping", ...at("src/hub.ts", 2) },
    { id: gid(212), kind: "method", name: "pong", ...at("src/hub.ts", 3) },
    { id: gid(221), kind: "function", name: "u1", ...at("src/users.ts", 2) },
    { id: gid(222), kind: "function", name: "u2", ...at("src/users.ts", 3) },
    { id: gid(223), kind: "function", name: "u3", ...at("src/users.ts", 4) },
  ],
  edges: [
    edge(201, 210, "CONTAINS"), edge(210, 211, "CONTAINS"), edge(210, 212, "CONTAINS"),
    edge(202, 221, "CONTAINS"), edge(202, 222, "CONTAINS"), edge(202, 223, "CONTAINS"),
    edge(202, 201, "IMPORTS"),
    edge(221, 211, "CALLS"), edge(222, 211, "CALLS"), edge(223, 211, "CALLS"), edge(223, 212, "CALLS"),
    // Sixty edges among ping's users: induced in a single expand of ping.
    ...Array.from({ length: 60 }, (_, i) => edge(221 + (i % 3), 221 + ((i + 1) % 3), "CALLS")),
  ],
  files: { "src/hub.ts": HUB_TS, "src/users.ts": USERS_TS },
};

describe("ix context: a leading member's usage cap", () => {
  it.each(["text", "json"])("--format %s: the same `+` with and without the batch route", async (format) => {
    const hubBackend = (batch: boolean) => {
      const b = backendWith(batch);
      b.readGraph = HUB_GRAPH;
      return b;
    };
    const argv = ["context", "Hub", "--format", format];
    const observeHub = async (b: FakeBackend) => {
      b.reads.length = 0;
      const run = await runCommand(argv, { backend: b, files: HUB_GRAPH.files });
      return { text: render(argv, run), reads: b.reads.map((r) => r.path) };
    };
    const without = await observeHub(hubBackend(false));
    const withBatch = await observeHub(hubBackend(true));
    if (format === "text") expect(without.text).toContain("used by 3+ across 1 other file");
    expect(withBatch.text).toBe(without.text);
    expect(withBatch.reads).toContain("/v1/expand/batch");
  });
});

// `ix explain` shares `collectFacts`, whose node-only expands may now share a
// batch request: its output must not change either.
describe("ix explain (shares collectFacts)", () => {
  it.each(["text", "json"])("--format %s: the same with and without the batch route", async (format) => {
    const args = ["explain", "Engine", "--format", format];
    const without = await observe(backendWith(false), args);
    const withBatch = await observe(backendWith(true), args);
    expect(without.text).toContain("Engine");
    expect(withBatch.text).toBe(without.text);
    expect(withBatch.counts["/v1/expand/batch"] ?? 0).toBeGreaterThan(0);
  });
});
