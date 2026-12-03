// Copyright 2026 Ix Infrastructure Inc.

import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeCodex, findCodexRollouts, scanCodex } from "../cost/codex.js";
import { parseCodexPrices, RELATIVE_CODEX_PRICES } from "../cost/price.js";
import { buildCostReport, costJson } from "../commands/cost.js";
import {
  codexCall,
  codexMeta,
  codexOutput,
  codexRecord,
  codexTokenCount,
  codexTurn,
  NOW,
  scratch,
  type Scratch,
} from "./helpers/cost-fixtures.js";

let s: Scratch;
afterEach(() => s?.cleanup());

const DIR = "sessions/2026/11/20";
const u1 = { input: 10_000, cached: 8_000, output: 300, reasoning: 100 };
const u2 = { input: 12_000, cached: 10_000, output: 500, reasoning: 200 };
const sum = (a: typeof u1, b: typeof u1) => ({
  input: a.input + b.input, cached: a.cached + b.cached, output: a.output + b.output, reasoning: a.reasoning + b.reasoning,
});

async function scanAll(filter: { project?: string; session?: string } = {}) {
  return scanCodex(findCodexRollouts(join(s.root, "sessions"), 0), { sinceMs: 0, ...filter });
}

describe("reading Codex rollouts", () => {
  it("reads token_count events, skipping one that repeats the running total", async () => {
    s = scratch();
    s.write(`${DIR}/rollout-2026-11-20T10-00-00-11111111-1111-1111-1111-111111111111.jsonl`, [
      codexMeta("11111111-1111-1111-1111-111111111111", "/w/app"),
      codexTurn("gpt-test"),
      codexTokenCount(u1, u1, 10),
      // Codex sends the same numbers again when only its rate limits changed.
      codexTokenCount(u1, u1, 11),
      codexTokenCount(u2, sum(u1, u2), 20),
    ]);
    const scan = await scanAll();
    expect(scan.sessions).toHaveLength(1);
    expect(scan.sessions[0].requests.map((r) => [r.input, r.cached, r.output, r.reasoning])).toEqual([
      [2_000, 8_000, 300, 100],
      [2_000, 10_000, 500, 200],
    ]);
  });

  it("reads token_usage_record lines, and does not count a request twice when both formats are present", async () => {
    s = scratch();
    s.write(`${DIR}/rollout-a.jsonl`, [
      codexMeta("aaaa", "/w/app"),
      codexTurn("gpt-test"),
      codexRecord("resp-1", u1, 10),
      codexTokenCount(u1, u1, 10),
      codexRecord("resp-2", u2, 20),
      codexTokenCount(u2, sum(u1, u2), 20),
      // A compaction request: recorded, but no token_count event.
      codexRecord("resp-3", { input: 50_000, cached: 0, output: 2_000 }, 30),
    ]);
    s.write(`${DIR}/rollout-b.jsonl`, [codexMeta("bbbb", "/w/app"), codexTurn("gpt-test"), codexRecord("resp-9", u1, 40)]);
    const scan = await scanAll();
    const a = scan.sessions.find((x) => x.id === "aaaa")!;
    expect(a.requests.map((r) => r.input + r.cached)).toEqual([10_000, 12_000, 50_000]);
    expect(scan.sessions.find((x) => x.id === "bbbb")!.requests).toHaveLength(1);
  });

  it("prices in relative units unless told otherwise, and classifies tool output", async () => {
    s = scratch();
    s.write(`${DIR}/rollout-c.jsonl`, [
      codexMeta("cccc", "/w/app"),
      codexTurn("gpt-test"),
      codexCall("c1", "exec", 'text(await tools.exec_command({cmd:"rg -n foo src"}))', 1),
      codexOutput("c1", "x".repeat(400), 2),
      codexCall("c2", "apply_patch", "*** Begin Patch\n*** Update File: a.ts\n*** End Patch", 3),
      codexOutput("c2", "ok", 4),
      codexTokenCount(u1, u1, 10),
    ]);
    const scan = await scanAll();
    expect(scan.toolOutput.search).toEqual({ calls: 1, chars: 400 });
    expect(scan.toolOutput.edit.calls).toBe(1);

    const rel = analyzeCodex(scan, RELATIVE_CODEX_PRICES);
    expect(rel.cost).toBeCloseTo((2_000 * 1 + 8_000 * 0.05 + 300 * 8) / 1e6, 12);
    expect(rel.output.tokens.thinking).toBe(100);

    const custom = analyzeCodex(scan, parseCodexPrices("1.25,0.125,10"));
    expect(custom.cost).toBeCloseTo((2_000 * 1.25 + 8_000 * 0.125 + 300 * 10) / 1e6, 12);
    expect(() => parseCodexPrices("1,2")).toThrow(/three/);
    expect(() => parseCodexPrices("a,b,c")).toThrow(/three/);
  });

  it("counts the history a forked or resumed rollout copies once", async () => {
    s = scratch();
    const u3 = { input: 15_000, cached: 12_000, output: 200, reasoning: 50 };
    const call = codexCall("c1", "exec", 'text(await tools.exec_command({cmd:"rg -n foo src"}))', 5);
    const output = codexOutput("c1", "x".repeat(400), 6);
    const first = codexTokenCount(u1, u1, 10);
    const second = codexTokenCount(u2, sum(u1, u2), 20);
    s.write(`${DIR}/rollout-a.jsonl`, [codexMeta("aaaa", "/w/app"), codexTurn("gpt-test"), call, output, first, second], NOW - 3_600_000);
    // The fork copies the history (the second event under a new time), then works on.
    s.write(`${DIR}/rollout-b.jsonl`, [
      codexMeta("bbbb", "/w/app", 100), codexTurn("gpt-test", 100), call, output, first,
      codexTokenCount(u2, sum(u1, u2), 150),
      codexCall("c2", "exec", 'text(await tools.exec_command({cmd:"cargo test"}))', 160),
      codexOutput("c2", "ok", 170),
      codexTokenCount(u3, sum(sum(u1, u2), u3), 180),
    ]);
    const scan = await scanAll();
    const counted = scan.sessions.flatMap((x) => x.requests.filter((r) => r.counted).map((r) => r.input + r.cached));
    expect(counted.sort()).toEqual([10_000, 12_000, 15_000].sort());
    expect(scan.toolOutput.search).toEqual({ calls: 1, chars: 400 });
    expect(scan.toolOutput["test/build"].calls).toBe(1);
  });

  it("does not charge a selected rollout for the history it copied from one outside the filter", async () => {
    s = scratch();
    const history = [codexTurn("gpt-test"), codexRecord("r1", u1, 10), codexCall("c1", "exec", 'text(await tools.exec_command({cmd:"rg x"}))', 11), codexOutput("c1", "y".repeat(40), 12)];
    s.write(`${DIR}/rollout-p.jsonl`, [codexMeta("pppp", "/w/other"), ...history], NOW - 3_600_000);
    s.write(`${DIR}/rollout-f.jsonl`, [codexMeta("ffff", "/w/app", 100), ...history, codexRecord("r2", u2, 120)]);
    for (const filter of [{ session: "ffff" }, { project: "w/app" }]) {
      const scan = await scanAll(filter);
      expect(scan.sessions.map((x) => x.id)).toEqual(["ffff"]);
      expect(scan.sessions[0].requests.filter((r) => r.counted).map((r) => r.input + r.cached)).toEqual([12_000]);
      expect(scan.toolOutput.search.calls).toBe(0);
      expect(scan.files).toBe(1);
    }
  });

  it("still counts two unrelated sessions whose first requests used the same tokens", async () => {
    s = scratch();
    s.write(`${DIR}/rollout-x.jsonl`, [codexMeta("xxxx", "/w/app"), codexTurn("gpt-test"), codexTokenCount(u1, u1, 10)]);
    s.write(`${DIR}/rollout-y.jsonl`, [codexMeta("yyyy", "/w/app", 500), codexTurn("gpt-test", 500), codexTokenCount(u1, u1, 510)]);
    const scan = await scanAll();
    expect(scan.sessions.flatMap((x) => x.requests).filter((r) => r.counted)).toHaveLength(2);
  });

  it("counts two rollouts of one session as one session", async () => {
    s = scratch();
    s.write(`${DIR}/rollout-1.jsonl`, [codexMeta("same", "/w/app"), codexTurn("gpt-test"), codexRecord("r1", u1, 10)], NOW - 3_600_000);
    s.write(`${DIR}/rollout-2.jsonl`, [codexMeta("same", "/w/app", 900), codexTurn("gpt-test", 900), codexRecord("r2", u2, 910)]);
    const a = analyzeCodex(await scanAll(), RELATIVE_CODEX_PRICES);
    expect(a.totals).toEqual([expect.objectContaining({ model: "gpt-test", sessions: 1, requests: 2 })]);
  });

  it("filters by working directory and session id", async () => {
    s = scratch();
    s.write(`${DIR}/rollout-d.jsonl`, [codexMeta("dddd", "/w/app"), codexTurn("gpt-test"), codexTokenCount(u1, u1, 10)]);
    s.write(`${DIR}/rollout-e.jsonl`, [codexMeta("eeee", "/w/other"), codexTurn("gpt-test"), codexTokenCount(u1, u1, 10)]);
    expect((await scanAll({ project: "APP" })).sessions.map((x) => x.id)).toEqual(["dddd"]);
    expect((await scanAll({ session: "ee" })).sessions.map((x) => x.id)).toEqual(["eeee"]);
  });

  it("keeps Codex in its own units in ix cost --json", async () => {
    s = scratch();
    s.write(`${DIR}/rollout-f.jsonl`, [codexMeta("ffff", "/w/app"), codexTurn("gpt-test"), codexTokenCount(u1, u1, 10)]);
    const report = await buildCostReport({ days: 30, harness: "codex" }, { CODEX_HOME: s.root }, NOW);
    const json = costJson(report) as { claude?: unknown; codex: { unit: string; models: { model: string; requests: number }[] } };
    expect(json.claude).toBeUndefined();
    expect(json.codex.unit).toBe("relative");
    expect(json.codex.models).toEqual([expect.objectContaining({ model: "gpt-test", requests: 1 })]);
  });
});
