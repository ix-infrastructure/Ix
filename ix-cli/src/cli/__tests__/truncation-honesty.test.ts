// Copyright 2026 Ix Infrastructure Inc.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { withEdgeSites } from "../edge-sites.js";
import { collectFacts } from "../explain/facts.js";
import { renderExplainLlm } from "../explain/llm.js";
import { inferImportance } from "../explain/importance.js";
import { renderExplanation } from "../explain/render.js";
import { inferRole } from "../explain/role-inference.js";
import { EXPAND_MAX_EDGES, formatEdgeResults, renderEdgeResultsLlm, sliceEdgeResults } from "../format.js";
import { inferRiskSemantics } from "../impact/risk-semantics.js";
import { FakeBackend, type ReadGraph } from "./helpers/fake-backend.js";
import { runCommand } from "./helpers/run-command.js";

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

/**
 * Issue #1278: `ix impact`, `ix explain` and `ix callers` must say when a
 * known limit cut the answer or when the graph holds no callers, in text,
 * llm and json output, while leaving uncapped output byte-for-byte unchanged.
 */

// ── Case 1: ix impact on a class with >20 members ────────────────────────────

describe("case 1: ix impact reports when container member callers were truncated", () => {
  const bigMembers = Array.from({ length: 30 }, (_, i) => ({
    id: `m-${i + 1}`,
    kind: "method",
    name: `m${i + 1}`,
    uri: "src/big.ts",
    attrs: { line_start: i + 2, line_end: i + 2 },
  }));
  const bigCallers = Array.from({ length: 30 }, (_, i) => ({
    id: `use-${i + 1}`,
    kind: "function",
    name: `use${i + 1}`,
    uri: "src/use-big.ts",
    attrs: { line_start: i + 2, line_end: i + 2 },
  }));
  const smallMembers = Array.from({ length: 3 }, (_, i) => ({
    id: `sm-${i + 1}`,
    kind: "method",
    name: `s${i + 1}`,
    uri: "src/small.ts",
    attrs: { line_start: i + 2, line_end: i + 2 },
  }));
  const smallCallers = Array.from({ length: 3 }, (_, i) => ({
    id: `suse-${i + 1}`,
    kind: "function",
    name: `suse${i + 1}`,
    uri: "src/use-small.ts",
    attrs: { line_start: i + 2, line_end: i + 2 },
  }));

  const GRAPH: ReadGraph = {
    nodes: [
      { id: "cls-big", kind: "class", name: "Big", uri: "src/big.ts", attrs: { line_start: 1, line_end: 35 } },
      ...bigMembers,
      ...bigCallers,
      { id: "cls-small", kind: "class", name: "Small", uri: "src/small.ts", attrs: { line_start: 1, line_end: 8 } },
      ...smallMembers,
      ...smallCallers,
    ],
    edges: [
      ...bigMembers.map((m, i) => ({ id: `bc-${i}`, src: "cls-big", dst: m.id, predicate: "CONTAINS" })),
      ...bigMembers.map((m, i) => ({ id: `bk-${i}`, src: bigCallers[i].id, dst: m.id, predicate: "CALLS" })),
      ...smallMembers.map((m, i) => ({ id: `sc-${i}`, src: "cls-small", dst: m.id, predicate: "CONTAINS" })),
      ...smallMembers.map((m, i) => ({ id: `sk-${i}`, src: smallCallers[i].id, dst: m.id, predicate: "CALLS" })),
    ],
    files: {},
  };

  const backend = new FakeBackend();
  backend.readGraph = GRAPH;

  beforeAll(async () => { await backend.start(); });
  afterAll(async () => { await backend.stop(); });
  afterEach(() => { backend.reads.length = 0; backend.unknownPaths.length = 0; });

  it("llm, json, and text all report that callers were read for 20 of 30 members", async () => {
    const llm = await runCommand(["impact", "Big", "--format", "llm"], { backend });
    expect(llm.exitCode, llm.stderr).toBe(0);
    expect(llm.stdout).toContain("members_checked=20");
    expect(llm.stdout).toMatch(/diagnostic code=results_truncated message=".*20 of 30 members/);

    const jsonRun = await runCommand(["impact", "Big", "--format", "json"], { backend });
    expect(jsonRun.exitCode, jsonRun.stderr).toBe(0);
    const json = JSON.parse(jsonRun.stdout);
    expect(json.summary.members).toBe(30);
    expect(json.summary.membersChecked).toBe(20);
    expect(json.diagnostics?.some((d: string) => d.includes("20 of 30 members"))).toBe(true);

    const text = await runCommand(["impact", "Big", "--format", "text"], { backend });
    expect(text.exitCode, text.stderr).toBe(0);
    expect(stripAnsi(text.stdout)).toContain("20 of 30 members");
  });

  it("leaves uncapped containers (<=20 members) without any truncation notice", async () => {
    const llm = await runCommand(["impact", "Small", "--format", "llm"], { backend });
    expect(llm.exitCode, llm.stderr).toBe(0);
    expect(llm.stdout).not.toContain("members_checked=");
    expect(llm.stdout).not.toContain("results_truncated");

    const jsonRun = await runCommand(["impact", "Small", "--format", "json"], { backend });
    const json = JSON.parse(jsonRun.stdout);
    expect(json.summary).not.toHaveProperty("membersChecked");
    expect(json).not.toHaveProperty("diagnostics");
  });
});

// ── Case 2: expandCapped in ix impact and ix explain ─────────────────────────

describe("case 2: ix impact and ix explain report backend edge-cap truncation", () => {
  const cappedNodes = Array.from({ length: EXPAND_MAX_EDGES }, (_, i) => ({
    id: `h-${i}`,
    kind: "function",
    name: `h_${i}`,
    provenance: { sourceUri: `src/h${Math.floor(i / 100)}.ts` },
    attrs: { line_start: i + 1, line_end: i + 1 },
  }));

  function makeMockClient(callers: any[], truncated = false): any {
    return {
      endpoint: "http://mock",
      entity: async (id: string) => ({
        node: {
          id,
          kind: "function",
          name: "hub",
          provenance: { sourceUri: "src/hub.ts" },
          attrs: { line_start: 1, line_end: 3 },
        },
        edges: [],
      }),
      expand: async (_id: string, opts: { direction: string; predicates: string[] }) => {
        if (opts.direction === "in" && opts.predicates.includes("CALLS")) {
          return { nodes: callers, edges: [], truncated };
        }
        return { nodes: [], edges: [], truncated: false };
      },
      provenance: async () => ({ entityId: "hub-id", chain: [] }),
      stats: async () => ({
        nodes: { total: 100, byKind: [{ kind: "file", count: 10 }, { kind: "function", count: 90 }] },
        edges: { total: 200, byPredicate: [{ predicate: "CONTAINS", count: 90 }, { predicate: "CALLS", count: 110 }] },
      }),
    };
  }

  it("collectFacts marks callersCapped and adds a results_truncated diagnostic when capped", async () => {
    const client = makeMockClient(cappedNodes, true);
    const facts = await collectFacts(client, "hub-id", "hub", "function");
    expect(facts.callersCapped).toBe(true);
    expect(facts.diagnostics).toContainEqual({
      code: "results_truncated",
      message: `At least ${EXPAND_MAX_EDGES} callers (the server returns at most ${EXPAND_MAX_EDGES} edges).`,
    });

    const role = inferRole(facts);
    const importance = inferImportance(facts);
    const rendered = renderExplanation(facts, role, importance);
    expect(rendered.context).toContain(`Called by: at least ${EXPAND_MAX_EDGES} entities`);
    expect(rendered.notes.some((n) => n.includes(`At least ${EXPAND_MAX_EDGES} callers`))).toBe(true);

    const llmLines = renderExplainLlm(facts, role, importance, rendered);
    expect(llmLines.some((l) =>
      l.startsWith("diagnostic code=results_truncated") && l.includes(`At least ${EXPAND_MAX_EDGES} callers`),
    )).toBe(true);
  });

  it("collectFacts omits callersCapped and results_truncated when uncapped", async () => {
    const client = makeMockClient(cappedNodes.slice(0, 5), false);
    const facts = await collectFacts(client, "hub-id", "hub", "function");
    expect(facts.callersCapped).toBeUndefined();
    expect(facts.diagnostics.some((d) => d.code === "results_truncated")).toBe(false);
    const rendered = renderExplanation(facts, inferRole(facts), inferImportance(facts));
    expect(rendered.context).toContain("Called by: 5 entities");
    expect(rendered.context).not.toContain("at least");
  });

  it("ix impact hub reports 'at least 1000' in llm, json, and text", async () => {
    const backend = new FakeBackend();
    backend.readGraph = {
      nodes: [
        { id: "fn-hub", kind: "function", name: "hub", uri: "src/hub.ts", attrs: { line_start: 1, line_end: 1 } },
        ...cappedNodes.map((n) => ({
          id: n.id, kind: n.kind, name: n.name, uri: n.provenance.sourceUri, attrs: n.attrs,
        })),
      ],
      edges: cappedNodes.map((n, i) => ({ id: `e-${i}`, src: n.id, dst: "fn-hub", predicate: "CALLS" })),
      files: {},
    };
    await backend.start();
    try {
      const llm = await runCommand(["impact", "hub", "--format", "llm"], { backend });
      expect(llm.exitCode, llm.stderr).toBe(0);
      const diag = llm.stdout.split("\n").find((l) => l.startsWith("diagnostic code=results_truncated"));
      expect(diag).toBeDefined();
      expect(diag).toContain(`At least ${EXPAND_MAX_EDGES} callers`);

      const jsonRun = await runCommand(["impact", "hub", "--format", "json"], { backend });
      expect(jsonRun.exitCode, jsonRun.stderr).toBe(0);
      const json = JSON.parse(jsonRun.stdout);
      expect(json.summary.callersCapped).toBe(true);
      expect(json.diagnostics?.some((d: string) => d.includes(`At least ${EXPAND_MAX_EDGES} callers`))).toBe(true);

      const text = await runCommand(["impact", "hub", "--format", "text"], { backend });
      expect(text.exitCode, text.stderr).toBe(0);
      expect(stripAnsi(text.stdout).toLowerCase()).toContain(`at least ${EXPAND_MAX_EDGES}`);

      const explainJson = await runCommand(["explain", "hub", "--format", "json"], { backend });
      expect(explainJson.exitCode, explainJson.stderr).toBe(0);
      const ex = JSON.parse(explainJson.stdout);
      expect(ex.facts.callersCapped).toBe(true);
      expect(ex.diagnostics?.some((d: { code: string; message: string }) =>
        d.code === "results_truncated" && d.message.includes(`At least ${EXPAND_MAX_EDGES} callers`),
      )).toBe(true);
    } finally {
      await backend.stop();
    }
  });
});

// ── Case 3: ix impact with zero callers in the graph ─────────────────────────

describe("case 3: ix impact with zero inbound edges does not report Low risk", () => {
  it("inferRiskSemantics returns unknown category and level without Low risk wording", () => {
    const risk = inferRiskSemantics({
      name: "Card",
      kind: "function",
      targetPath: "src/Card.tsx",
      members: 0,
      callers: 0,
      callees: 0,
      directImporters: 0,
      directDependents: 0,
      memberLevelCallers: 0,
      propagationBuckets: [],
    });
    expect(risk.category).toBe("unknown");
    expect(risk.riskLevel).toBe("unknown");
    expect(risk.riskSummary.toLowerCase()).not.toContain("low risk");
    expect(risk.riskSummary.toLowerCase()).toContain("no callers recorded in the graph");
    expect(risk.nextStep).toContain("ix callers");
  });

  it("ix impact Card reports unknown risk in llm, json, and text", async () => {
    const backend = new FakeBackend();
    backend.readGraph = {
      nodes: [
        { id: "fn-card", kind: "function", name: "Card", uri: "src/Card.tsx", attrs: { line_start: 1, line_end: 1 } },
        { id: "fn-app", kind: "function", name: "App", uri: "src/App.tsx", attrs: { line_start: 1, line_end: 2 } },
      ],
      edges: [],
      files: {},
    };
    await backend.start();
    try {
      const llm = await runCommand(["impact", "Card", "--format", "llm"], { backend });
      expect(llm.exitCode, llm.stderr).toBe(0);
      expect(llm.stdout).toContain("risk=unknown category=unknown");
      expect(llm.stdout.toLowerCase()).not.toContain("low risk");
      expect(llm.stdout.toLowerCase()).toContain("no callers recorded in the graph");
      expect(llm.stdout).toContain("ix callers");

      const jsonRun = await runCommand(["impact", "Card", "--format", "json"], { backend });
      const json = JSON.parse(jsonRun.stdout);
      expect(json.riskLevel).toBe("unknown");
      expect(json.riskCategory).toBe("unknown");
      expect(json.riskSummary.toLowerCase()).not.toContain("low risk");
      expect(json.riskSummary.toLowerCase()).toContain("no callers recorded in the graph");
      expect(json.nextStep).toContain("ix callers");

      const text = await runCommand(["impact", "Card", "--format", "text"], { backend });
      const plain = stripAnsi(text.stdout).toLowerCase();
      expect(plain).not.toContain("low risk");
      expect(plain).toContain("no callers recorded in the graph");
      expect(plain).toContain("ix callers");
    } finally {
      await backend.stop();
    }
  });
});

// ── Case 4: ix callers reports dropped call sites past MAX_ALSO ──────────────

describe("case 4: ix callers reports omitted call sites in llm, json, and text", () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ix-site-more-"));
    mkdirSync(join(root, "src"));
    const eightCalls = [
      "import { tick } from './tick';",
      "export function loop(): void {",
      ...Array.from({ length: 8 }, (_, i) => `  tick(${i + 1});`),
      "}",
    ].join("\n");
    const fiveCalls = [
      "import { tick } from './tick';",
      "export function five(): void {",
      ...Array.from({ length: 5 }, (_, i) => `  tick(${i + 1});`),
      "}",
    ].join("\n");
    writeFileSync(join(root, "src/loop.ts"), eightCalls);
    writeFileSync(join(root, "src/five.ts"), fiveCalls);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const loopRow = {
    id: "11111111-2222-3333-4444-555555555555",
    name: "loop",
    kind: "function",
    attrs: { line_start: 2, line_end: 11 },
    provenance: { sourceUri: "src/loop.ts" },
  };
  const fiveRow = {
    id: "22222222-2222-3333-4444-555555555555",
    name: "five",
    kind: "function",
    attrs: { line_start: 2, line_end: 8 },
    provenance: { sourceUri: "src/five.ts" },
  };

  it("reports more=3 for 8 call sites across llm, json, and text", () => {
    const rows = withEdgeSites([loopRow], "callers", { name: "tick" }, { root });
    expect(rows[0].site).toEqual({
      path: "src/loop.ts",
      line: 3,
      snippet: "tick(1);",
      also: [4, 5, 6, 7],
      more: 3,
    });

    const llm = renderEdgeResultsLlm(sliceEdgeResults(rows, 50), "callers", "tick", "graph");
    expect(llm[1]).toBe(
      "ref name=loop kind=function path=src/loop.ts lines=2-11 site=3 also=4,5,6,7 more=3 snippet=tick(1);",
    );

    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(" ")); });
    try {
      formatEdgeResults(sliceEdgeResults(rows, 50), "callers", "tick", "json");
      formatEdgeResults(sliceEdgeResults(rows, 50), "callers", "tick", "text");
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(out[0]).results[0].site).toEqual({
      path: "src/loop.ts",
      line: 3,
      snippet: "tick(1);",
      also: [4, 5, 6, 7],
      more: 3,
    });
    const textLines = out.slice(1).map(stripAnsi).join("\n");
    expect(textLines).toContain("+3 more");
  });

  it("omits more completely when <=5 call sites exist", () => {
    const rows = withEdgeSites([fiveRow], "callers", { name: "tick" }, { root });
    expect(rows[0].site).toEqual({
      path: "src/five.ts",
      line: 3,
      snippet: "tick(1);",
      also: [4, 5, 6, 7],
    });
    expect("more" in rows[0].site).toBe(false);

    const llm = renderEdgeResultsLlm(sliceEdgeResults(rows, 50), "callers", "tick", "graph");
    expect(llm[1]).not.toContain("more=");
  });
});
