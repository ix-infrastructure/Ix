// Copyright 2026 Ix Infrastructure Inc.

import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeClaude, findClaudeTranscripts, scanClaude, type ClaudeScan } from "../cost/claude.js";
import { buildCostReport, costJson, renderCostText } from "../commands/cost.js";
import { assistant, compactBoundary, NOW, scratch, text, toolResult, toolUse, user, type Scratch } from "./helpers/cost-fixtures.js";

let s: Scratch;
afterEach(() => s?.cleanup());

async function scan(sinceMs = 0): Promise<ClaudeScan> {
  return scanClaude(findClaudeTranscripts(join(s.root, "projects"), { sinceMs }), sinceMs);
}

const READ_INPUT = { file_path: "/w/a.ts" };

describe("reading a Claude Code transcript", () => {
  it("counts a message id once, with the largest output any of its lines carries", async () => {
    s = scratch();
    s.write("projects/-w-app/s1.jsonl", [
      user("please fix it", 0),
      assistant({ id: "m1", t: 1, input: 10, write: 20_000, out: 10, content: [{ type: "thinking", thinking: "", signature: "sig" }] }),
      assistant({ id: "m1", t: 2, input: 10, write: 20_000, out: 50, content: [text("Looking.")] }),
      assistant({ id: "m1", t: 3, input: 10, write: 20_000, out: 120, content: [toolUse("tu1", "Read", READ_INPUT)] }),
      // The same block written again, with a smaller count: neither counts twice.
      assistant({ id: "m1", t: 3, input: 10, write: 20_000, out: 90, content: [toolUse("tu1", "Read", READ_INPUT)] }),
      "{ not json",
      user([toolResult("tu1", "x".repeat(400))], 4),
      assistant({ id: "m2", t: 10, input: 5, read: 20_000, w1: 3_000, out: 500, content: [text("Done.")] }),
    ]);
    const result = await scan();
    expect(result.sessions).toHaveLength(1);
    const [m1, m2] = result.sessions[0].requests;
    expect(result.sessions[0].requests).toHaveLength(2);
    expect(m1.tokens).toEqual({ input: 10, cacheRead: 0, write5m: 20_000, write1h: 0, output: 120 });
    expect(m1.visibleChars).toBe("Looking.".length + JSON.stringify(READ_INPUT).length);
    expect(m2.tokens).toEqual({ input: 5, cacheRead: 20_000, write5m: 0, write1h: 3_000, output: 500 });
    expect(m2.appended.tool).toEqual({ "read-whole": 400 });
    expect(result.toolOutput["read-whole"]).toEqual({ calls: 1, chars: 400 });
  });

  it("prices a small session exactly as by hand", async () => {
    s = scratch();
    s.write("projects/-w-app/s1.jsonl", [
      assistant({ id: "m1", t: 1, input: 10, write: 20_000, out: 120 }),
      assistant({ id: "m2", t: 10, input: 5, read: 20_000, w1: 3_000, out: 500 }),
      assistant({ id: "m3", t: 20, model: "claude-opus-4-5", input: 7, read: 1_000, out: 9 }),
      assistant({ id: "err", t: 21, model: "<synthetic>", input: 0, out: 0 }),
    ]);
    const a = analyzeClaude(await scan());
    // Claude Opus 5.5, $/MTok: input 4, cache read 0.20, write 5m 5 (no split recorded), write 1h 8, output 20.
    const m1 = 10 * 4 + 20_000 * 5 + 120 * 20; // 102,440
    const m2 = 5 * 4 + 20_000 * 0.2 + 3_000 * 8 + 500 * 20; // 38,020
    expect(a.usd).toBeCloseTo((m1 + m2) / 1e6, 10);
    const opus = a.totals.find((t) => t.model === "claude-opus-5-5")!;
    expect(opus).toMatchObject({ scope: "main", sessions: 1, requests: 2, priced: true });
    expect(opus.tokens).toEqual({ input: 15, cacheRead: 20_000, write5m: 20_000, write1h: 3_000, output: 620 });
    expect(opus.usd.write5m).toBeCloseTo(0.1, 10);
    expect(opus.usd.write1h).toBeCloseTo(0.024, 10);
    // No list price: reported in tokens only, never guessed.
    const unknown = a.totals.find((t) => t.model === "claude-opus-4-5")!;
    expect(unknown).toMatchObject({ priced: false, requests: 1 });
    expect(unknown.usd).toEqual({ input: 0, cacheRead: 0, write5m: 0, write1h: 0, output: 0 });
    expect(a.totals.some((t) => t.model === "<synthetic>")).toBe(false);
  });

  it("bills every iteration of a request a server-side fallback moved to another model", async () => {
    s = scratch();
    s.write("projects/-w-app/s1.jsonl", [
      assistant({
        id: "m1", t: 1, model: "claude-opus-5-5", input: 2, read: 400_000, out: 575,
        iterations: [
          { type: "message", model: "claude-fable-5-2", input_tokens: 2, cache_read_input_tokens: 500_000, cache_creation_input_tokens: 3_000,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 3_000 }, output_tokens: 200 },
          { type: "fallback_message", model: "claude-opus-5-5", input_tokens: 2, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 0,
            output_tokens: 575 },
        ],
      }),
    ]);
    const result = await scan();
    const [r] = result.sessions[0].requests;
    expect(r.tokens).toEqual({ input: 4, cacheRead: 900_000, write5m: 0, write1h: 3_000, output: 775 });
    expect(r.ctx).toBe(400_002);
    const a = analyzeClaude(result);
    const fable = (2 * 8 + 500_000 * 0.2 + 3_000 * 16 + 200 * 40) / 1e6;
    const opus = (2 * 4 + 400_000 * 0.2 + 575 * 20) / 1e6;
    expect(a.totals.map((t) => t.model).sort()).toEqual(["claude-fable-5-2", "claude-opus-5-5"]);
    expect(a.usd).toBeCloseTo(fable + opus, 10);
  });

  it("prices each iteration on its own prompt, so two 60k iterations stay under Haiku 5.5's 100k tier", async () => {
    s = scratch();
    const iteration = { type: "message", input_tokens: 60_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100 };
    s.write("projects/-w-app/s1.jsonl", [
      assistant({ id: "m1", t: 1, model: "claude-haiku-5-5", input: 60_000, out: 100, iterations: [iteration, { ...iteration, type: "compaction" }] }),
    ]);
    const a = analyzeClaude(await scan());
    // $0.10 / $0.50 per MTok up to a 100k prompt; each iteration's prompt is 60k.
    expect(a.usd).toBeCloseTo((2 * (60_000 * 0.1 + 100 * 0.5)) / 1e6, 12);
    expect(a.totals).toEqual([expect.objectContaining({ model: "claude-haiku-5-5", requests: 1 })]);
    expect(a.totals[0].tokens).toMatchObject({ input: 120_000, output: 200 });
  });

  it("counts a request shared by two files once, in the older file, and keeps the copy as context", async () => {
    s = scratch();
    const first = [
      assistant({ id: "m1", t: 0, write: 30_000, out: 10 }),
      assistant({ id: "m2", t: 60, read: 30_000, w5: 1_000, out: 10 }),
    ];
    s.write("projects/-w-app/original.jsonl", first, NOW - 3_600_000);
    s.write("projects/-w-app/resumed.jsonl", [...first, user("and now this", 100), assistant({ id: "m3", t: 120, read: 31_000, w5: 2_000, out: 10 })]);
    const result = await scan();
    const a = analyzeClaude(result);
    expect(a.totals).toHaveLength(1);
    expect(a.totals[0]).toMatchObject({ requests: 3, sessions: 2 });
    const resumed = result.sessions.find((x) => x.sessionId === "resumed")!;
    expect(resumed.requests.map((r) => r.counted)).toEqual([false, false, true]);
    // m3's growth was measured against the copy of m2 before it.
    expect(a.growth.requests).toBe(2);
  });

  it("tells a message's blocks apart by their index, never by their text", async () => {
    s = scratch();
    const same = "x".repeat(100);
    s.write("projects/-w-app/s1.jsonl", [
      // Two different blocks whose text starts alike and is as long: both count.
      assistant({ id: "m1", t: 1, write: 1_000, out: 500, block: 0, content: [text(`${same}A`)] }),
      assistant({ id: "m1", t: 1, write: 1_000, out: 500, block: 1, content: [text(`${same}B`)] }),
      // The block at index 1 written again: once.
      assistant({ id: "m1", t: 1, write: 1_000, out: 500, block: 1, content: [text(`${same}B`)] }),
      // Two tool calls with no id, in a transcript without block indexes: both count.
      assistant({ id: "m2", t: 2, read: 1_000, write: 10, out: 50, content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] }),
      assistant({ id: "m2", t: 2, read: 1_000, write: 10, out: 50, content: [{ type: "tool_use", name: "Bash", input: { command: "pwd" } }] }),
    ]);
    const [m1, m2] = (await scan()).sessions[0].requests;
    expect(m1.visibleChars).toBe(2 * 101);
    expect(m2.visibleChars).toBe(JSON.stringify({ command: "ls" }).length + JSON.stringify({ command: "pwd" }).length);
  });

  it("does not charge a selected session for the history it copied from one outside the filter", async () => {
    s = scratch();
    const history = [assistant({ id: "p1", t: 0, write: 30_000, out: 10 }), assistant({ id: "p2", t: 60, read: 30_000, w5: 1_000, out: 10 })];
    // The parent ran in another directory; the resumed session copies its history.
    s.write("projects/-w-other/parent.jsonl", history, NOW - 3_600_000);
    s.write("projects/-w-app/child.jsonl", [...history, assistant({ id: "c1", t: 120, read: 31_000, w5: 2_000, out: 10 })]);
    const env = { CLAUDE_CONFIG_DIR: s.root };
    const requests = async (filter: { project?: string; session?: string }) =>
      (await buildCostReport({ days: 30, harness: "claude", ...filter }, env, NOW)).claude!.totals.reduce((n, t) => n + t.requests, 0);
    expect(await requests({ session: "child" })).toBe(1);
    expect(await requests({ project: "w-app" })).toBe(1);
    expect(await requests({ session: "parent" })).toBe(2);
    expect(await requests({})).toBe(3);
  });

  it("reports subagents apart from the main conversation", async () => {
    s = scratch();
    s.write("projects/-w-app/s1.jsonl", [assistant({ id: "m1", t: 0, write: 1_000, out: 10 })]);
    s.write("projects/-w-app/s1/subagents/agent-a1.jsonl", [assistant({ id: "a1", t: 5, model: "claude-sonnet-5-5", write: 2_000, out: 20 })]);
    const a = analyzeClaude(await scan());
    expect(a.totals.map((t) => [t.scope, t.model])).toEqual([["main", "claude-opus-5-5"], ["subagent", "claude-sonnet-5-5"]]);
  });

  it("reads a subagent's file as one conversation, whatever its copied lines say about isSidechain", async () => {
    s = scratch();
    const history = [assistant({ id: "m1", t: 0, w1: 30_000, out: 10 }), assistant({ id: "m2", t: 60, read: 30_000, w1: 1_000, out: 10 })];
    s.write("projects/-w-app/s1.jsonl", history);
    s.write("projects/-w-app/s1/subagents/agent-f1.jsonl", [...history, assistant({ id: "f1", t: 90, read: 31_000, w5: 500, out: 10, sidechain: true })]);
    const result = await scan();
    const agents = result.sessions.filter((x) => x.scope === "subagent");
    expect(agents).toHaveLength(1);
    expect(agents[0].requests.map((r) => [r.id, r.copy, r.counted])).toEqual([["m1", true, false], ["m2", true, false], ["f1", false, true]]);
  });

  it("counts nothing before the window, but still measures the first request inside it against the one before", async () => {
    s = scratch();
    s.write("projects/-w-app/s1.jsonl", [
      assistant({ id: "m1", t: 0, write: 30_000, out: 10 }),
      assistant({ id: "m2", t: 7_200, read: 30_000, w5: 1_000, out: 10 }),
    ]);
    const since = Date.parse("2026-11-20T11:00:00.000Z");
    const a = analyzeClaude(await scan(since));
    expect(a.totals[0].requests).toBe(1);
    expect(a.growth.requests).toBe(1);
  });
});

describe("what the analysis attributes", () => {
  it("finds the cache-expiry tax, splits context growth by source and prices switches", async () => {
    s = scratch();
    const bash = { command: "cd repo && npm test" };
    s.write("projects/-w-app/s1.jsonl", [
      user("start", 0),
      assistant({ id: "m1", t: 1, effort: "high", w1: 60_000, out: 1_000, content: [text("a".repeat(400)), toolUse("tu1", "Bash", bash)] }),
      user([toolResult("tu1", "t".repeat(800)), text("<system-reminder>harness says hi</system-reminder>please go on")], 20),
      assistant({ id: "m2", t: 30, effort: "high", read: 60_000, w1: 2_000, out: 50 }),
      // 4,000 s later: past the 1-hour cache, a full rewrite.
      assistant({ id: "m3", t: 4_030, effort: "high", w1: 70_000, out: 10 }),
      // A model and effort switch: the cache starts again.
      assistant({ id: "m4", t: 4_040, model: "claude-sonnet-5-5", effort: "medium", w5: 30_000, out: 10 }),
      compactBoundary(4_050),
      // After a compaction a rewrite is expected, not a tax, even past the 5-minute lifetime.
      assistant({ id: "m5", t: 4_400, model: "claude-sonnet-5-5", effort: "medium", w5: 60_000, out: 10 }),
    ]);
    const a = analyzeClaude(await scan());

    expect(a.expiry.total).toEqual({ count: 1, usd: (70_000 * 8) / 1e6 });
    expect(a.expiry["1h"].count).toBe(1);
    expect(a.expiry["5m"].count).toBe(0);

    // m2's 2,000-token write: the test output (800 chars), m1's visible output
    // (400 chars of text + the Bash input's JSON), m1's hidden thinking (its
    // output beyond that) and what the user typed; the harness is the rest.
    const visible = (400 + JSON.stringify(bash).length) / 4;
    const expected = {
      "tool results": 200,
      "assistant output": visible,
      "hidden thinking": 1_000 - visible,
      "user text": "please go on".length / 4,
    };
    const harness = 2_000 - Object.values(expected).reduce((n, v) => n + v, 0);
    expect(a.growth.requests).toBe(1);
    for (const [k, v] of Object.entries(expected)) expect(a.growth.tokens[k as keyof typeof expected]).toBeCloseTo(v, 9);
    expect(a.growth.tokens.harness).toBeCloseTo(harness, 9);
    expect(a.growth.toolTokens["test/build"]).toBeCloseTo(200, 9);
    expect(a.growth.usd["tool results"]).toBeCloseTo((200 * 8) / 1e6, 12);

    const sonnetWrite = (30_000 * 2.5) / 1e6;
    expect(a.switches.model).toEqual({ count: 1, usd: sonnetWrite });
    expect(a.switches.effort).toEqual({ count: 1, usd: sonnetWrite });
    expect(a.switches.any).toEqual({ count: 1, usd: sonnetWrite });
  });

  it("scales the attribution down to the write when the estimates overshoot it", async () => {
    s = scratch();
    s.write("projects/-w-app/s1.jsonl", [
      assistant({ id: "m1", t: 1, write: 60_000, out: 10, content: [toolUse("tu1", "Grep", { pattern: "x" })] }),
      user([toolResult("tu1", "r".repeat(40_000))], 2),
      assistant({ id: "m2", t: 3, read: 60_000, write: 5_000, out: 10 }),
    ]);
    const a = analyzeClaude(await scan());
    const total = Object.values(a.growth.tokens).reduce((n, v) => n + v, 0);
    expect(total).toBeCloseTo(5_000, 6);
    expect(a.growth.tokens.harness).toBeCloseTo(0, 6);
    expect(a.growth.toolTokens.search).toBeGreaterThan(4_900);
  });

  it("splits output into hidden thinking, edit payloads and the rest", async () => {
    s = scratch();
    const edit = { file_path: "/w/a.ts", old_string: "a".repeat(200), new_string: "b".repeat(200) };
    s.write("projects/-w-app/s1.jsonl", [
      assistant({ id: "m1", t: 1, write: 1_000, out: 500, content: [text("c".repeat(80)), toolUse("tu1", "Edit", edit)] }),
    ]);
    const a = analyzeClaude(await scan());
    const editTokens = JSON.stringify(edit).length / 4;
    const visible = 80 / 4 + editTokens;
    expect(a.output.tokens.thinking).toBeCloseTo(500 - visible, 9);
    expect(a.output.tokens.edit).toBeCloseTo(editTokens, 9);
    expect(a.output.tokens.other).toBeCloseTo(20, 9);
    expect(a.output.usd.thinking + a.output.usd.edit + a.output.usd.other).toBeCloseTo((500 * 20) / 1e6, 12);
  });
});

describe("ix cost output", () => {
  it("prints numbers, never what was said in a session", async () => {
    s = scratch();
    const marker = "TRANSCRIPT-TEXT-MARKER";
    s.write("projects/-w-app/s1.jsonl", [
      user(`the user typed ${marker}`, 0),
      assistant({ id: "m1", t: 1, write: 30_000, out: 300, content: [text(`echo ${marker}`), toolUse("tu1", "Bash", { command: `cat ${marker}.txt` })] }),
      user([toolResult("tu1", `${marker} contents`)], 2),
      assistant({ id: "m2", t: 3, read: 30_000, w5: 500, out: 20, content: [text(marker)] }),
    ]);
    const report = await buildCostReport({ days: 30, harness: "claude" }, { CLAUDE_CONFIG_DIR: s.root }, NOW);
    const json = JSON.stringify(costJson(report));
    expect(json).not.toContain(marker);
    expect(renderCostText(report).join("\n")).not.toContain(marker);
    const parsed = JSON.parse(json);
    expect(parsed.claude.models[0]).toMatchObject({ model: "claude-opus-5-5", requests: 2 });
    expect(parsed.codex).toBeUndefined();
  });

  it("filters by project and session", async () => {
    s = scratch();
    s.write("projects/-w-app/s1.jsonl", [assistant({ id: "m1", t: 1, write: 1_000, out: 1 })]);
    s.write("projects/-w-app/s2.jsonl", [assistant({ id: "m2", t: 1, write: 1_000, out: 1 })]);
    s.write("projects/-w-other/s3.jsonl", [assistant({ id: "m3", t: 1, write: 1_000, out: 1 })]);
    const env = { CLAUDE_CONFIG_DIR: s.root };
    const requests = async (project?: string, session?: string) =>
      (await buildCostReport({ days: 30, harness: "claude", project, session }, env, NOW)).claude!.totals.reduce((n, t) => n + t.requests, 0);
    expect(await requests()).toBe(3);
    expect(await requests("W-APP")).toBe(2);
    expect(await requests("/w/app")).toBe(2);
    expect(await requests(undefined, "s2")).toBe(1);
    expect(await requests("other", "s1")).toBe(0);
  });
});
