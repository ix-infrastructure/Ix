// Copyright 2026 Ix Infrastructure Inc.

import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findClaudeTranscripts, scanClaude } from "../cost/claude.js";
import { claudeRates } from "../cost/price.js";
import { billingOf, modeOf, policyReport, replayUsd, supportsPromptCacheTtl, type ReplayStep } from "../cost/replay.js";
import { assistant, at, scratch, type Scratch } from "./helpers/cost-fixtures.js";

const opus = claudeRates("claude-opus-5-5")!;

function step(seconds: number, ctx: number, output = 100, counted = true): ReplayStep {
  return { t: seconds * 1000, model: "claude-opus-5-5", ctx, output, rates: opus, counted };
}

describe("replayUsd", () => {
  // Claude Opus 5.5: read 0.20, write 5m 5, write 1h 8, output 20 ($/MTok).
  const steps = [
    step(0, 10_000),
    step(60, 12_000), // 60 s later: warm under both lifetimes
    step(460, 13_000), // 400 s later: cold at 5 minutes, warm at 1 hour
    step(490, 5_000), // the context shrank (a compaction): a full write under both
  ];

  it("charges the 5-minute replay by hand", () => {
    const expected =
      10_000 * 5 + 100 * 20 +
      (10_000 * 0.2 + 2_000 * 5) + 100 * 20 +
      13_000 * 5 + 100 * 20 +
      5_000 * 5 + 100 * 20;
    expect(replayUsd(steps, "5m")).toBeCloseTo(expected / 1e6, 12);
  });

  it("charges the 1-hour replay by hand", () => {
    const expected =
      10_000 * 8 + 100 * 20 +
      (10_000 * 0.2 + 2_000 * 8) + 100 * 20 +
      (12_000 * 0.2 + 1_000 * 8) + 100 * 20 +
      5_000 * 8 + 100 * 20;
    expect(replayUsd(steps, "1h")).toBeCloseTo(expected / 1e6, 12);
  });

  it("treats a gap over 0.97 of the lifetime as expired", () => {
    const warm = replayUsd([step(0, 10_000, 0), step(291, 10_000, 0)], "5m");
    const cold = replayUsd([step(0, 10_000, 0), step(292, 10_000, 0)], "5m");
    expect(warm).toBeCloseTo((10_000 * 5 + 10_000 * 0.2) / 1e6, 12);
    expect(cold).toBeCloseTo((2 * 10_000 * 5) / 1e6, 12);
    expect(replayUsd([step(0, 10_000, 0), step(3_493, 10_000, 0)], "1h")).toBeCloseTo((2 * 10_000 * 8) / 1e6, 12);
  });

  it("writes the whole context after a switch of model or speed, whatever the gap", () => {
    const sonnet = claudeRates("claude-sonnet-5-5")!;
    // Claude Sonnet 5.5: read 0.10, write 5m 2.5, write 1h 4, output 10 ($/MTok).
    const switched: ReplayStep[] = [step(0, 10_000, 0), { ...step(30, 12_000, 0), model: "claude-sonnet-5-5", rates: sonnet }];
    expect(replayUsd(switched, "5m")).toBeCloseTo((10_000 * 5 + 12_000 * 2.5) / 1e6, 12);
    expect(replayUsd(switched, "1h")).toBeCloseTo((10_000 * 8 + 12_000 * 4) / 1e6, 12);
    const fast: ReplayStep[] = [{ ...step(0, 10_000, 0), speed: "standard" }, { ...step(30, 12_000, 0), speed: "fast" }];
    expect(replayUsd(fast, "5m")).toBeCloseTo((10_000 * 5 + 12_000 * 5) / 1e6, 12);
    // A transcript that records no speed is not a switch to or from one that does.
    const unrecorded: ReplayStep[] = [{ ...step(0, 10_000, 0), speed: undefined }, { ...step(30, 12_000, 0), speed: "standard" }];
    expect(replayUsd(unrecorded, "5m")).toBeCloseTo((10_000 * 5 + 10_000 * 0.2 + 2_000 * 5) / 1e6, 12);
    // Back on the same model and speed, the cache is warm again.
    expect(replayUsd([step(0, 10_000, 0), step(30, 12_000, 0)], "5m")).toBeCloseTo((10_000 * 5 + 10_000 * 0.2 + 2_000 * 5) / 1e6, 12);
  });

  it("adds only counted steps, but lets an uncounted one warm the cache for the next", () => {
    const usd = replayUsd([step(0, 10_000, 0, false), step(30, 11_000, 0)], "5m");
    expect(usd).toBeCloseTo((10_000 * 0.2 + 1_000 * 5) / 1e6, 12);
  });
});

describe("policy", () => {
  let s: Scratch;
  afterEach(() => s?.cleanup());

  it("classifies billing by the 1-hour writes and mode by the entrypoint", async () => {
    expect(modeOf("cli")).toBe("interactive");
    expect(modeOf("claude-vscode")).toBe("interactive");
    expect(modeOf(undefined)).toBe("interactive");
    expect(modeOf("sdk-cli")).toBe("headless");
    expect(supportsPromptCacheTtl("2.1.242")).toBe(true);
    expect(supportsPromptCacheTtl("2.1.300")).toBe(true);
    expect(supportsPromptCacheTtl("2.1.99")).toBe(false);
    expect(supportsPromptCacheTtl("2.0.999")).toBe(false);
    // A pre-release comes before its release.
    expect(supportsPromptCacheTtl("2.1.242-beta.1")).toBe(false);
    expect(supportsPromptCacheTtl("2.1.243-rc.1")).toBe(true);

    s = scratch();
    s.write("projects/-w/sub.jsonl", [assistant({ id: "a", t: 0, w1: 20_000, out: 10 }), assistant({ id: "b", t: 10, read: 20_000, w1: 10, out: 10 })]);
    s.write("projects/-w/api.jsonl", [assistant({ id: "c", t: 0, w5: 20_000, out: 10, entrypoint: "sdk-cli" })]);
    const scan = await scanClaude(findClaudeTranscripts(join(s.root, "projects"), { sinceMs: 0 }), 0);
    const byId = Object.fromEntries(scan.sessions.map((x) => [x.sessionId, x]));
    expect(billingOf(byId.sub)).toBe("1h");
    expect(billingOf(byId.api)).toBe("5m");
    const report = policyReport(scan);
    expect(report.groups.map((g) => [g.mode, g.billing, g.sessions])).toEqual([
      ["interactive", "1h", 1],
      ["headless", "5m", 1],
    ]);
    // Nothing to recommend: no per-token interactive sessions, no subagents.
    expect(report.main).toEqual({ recommend: false, savingUsd: 0, savingPct: 0, savingVsRecordedUsd: 0, savingVsRecordedPct: 0 });
    expect(report.subagents.recommend).toBe(false);
  });

  it("recommends the 1-hour cache when per-token interactive sessions idle past 5 minutes", async () => {
    s = scratch();
    // A per-token session (5-minute writes) with 10-minute pauses on a 100k context.
    s.write("projects/-w/s1.jsonl", [
      assistant({ id: "a", t: 0, w5: 100_000, out: 100 }),
      assistant({ id: "b", t: 600, w5: 101_000, out: 100 }),
      assistant({ id: "c", t: 1_200, w5: 102_000, out: 100 }),
    ]);
    const report = policyReport(await scanClaude(findClaudeTranscripts(join(s.root, "projects"), { sinceMs: 0 }), 0));
    const g = report.groups[0];
    expect(g).toMatchObject({ mode: "interactive", billing: "5m", sessions: 1, requests: 3 });
    expect(g.replay5mUsd).toBeCloseTo((303_000 * 5 + 300 * 20) / 1e6, 12);
    expect(g.replay1hUsd).toBeCloseTo((100_000 * 8 + (100_000 * 0.2 + 1_000 * 8) + (101_000 * 0.2 + 1_000 * 8) + 300 * 20) / 1e6, 12);
    expect(g.billedUsd).toBeCloseTo(g.replay5mUsd, 12);
    expect(report.main.recommend).toBe(true);
    expect(report.main.basis).toBe(g);
    expect(report.main.savingUsd).toBeCloseTo(g.replay5mUsd - g.replay1hUsd, 12);
    expect(report.main.savingVsRecordedUsd).toBeCloseTo(g.billedUsd - g.replay1hUsd, 12);
  });

  /**
   * Three requests on a growing 100k context, `gap` seconds apart, recorded as
   * the cache would have billed them: on the 5-minute cache (or the 1-hour one
   * with `w1h`), a request after a gap past the lifetime writes everything.
   */
  function transcript(gap: number, opts: { w1h?: boolean; sidechain?: boolean; id: string }): string[] {
    const warm = gap <= 0.97 * (opts.w1h ? 3_600 : 300);
    const write = (n: number) => (opts.w1h ? { w1: n } : { w5: n });
    return [0, 1, 2].map((k) => {
      const ctx = 100_000 + k * 1_000;
      const usage = k === 0 || !warm ? write(ctx) : { read: ctx - 1_000, ...write(1_000) };
      return assistant({ id: `${opts.id}${k}`, t: k * gap, ...usage, out: 100, sidechain: opts.sidechain });
    });
  }

  it("replays subagents as their own rows and decides subagentPromptCacheTtl on its own", async () => {
    s = scratch();
    // A subscription main conversation (1-hour writes): nothing to change there.
    s.write("projects/-w/s1.jsonl", transcript(30, { id: "m", w1h: true }));
    // Its subagents wait 10 minutes on a tool call between requests, on the 5-minute cache.
    s.write("projects/-w/s1/subagents/agent-a1.jsonl", transcript(600, { id: "a", sidechain: true }));
    s.write("projects/-w/s1/subagents/agent-a2.jsonl", transcript(600, { id: "b", sidechain: true }));
    const report = policyReport(await scanClaude(findClaudeTranscripts(join(s.root, "projects"), { sinceMs: 0 }), 0));
    expect(report.groups.map((g) => [g.scope, g.mode, g.billing, g.sessions, g.requests])).toEqual([
      ["main", "interactive", "1h", 1, 3],
      ["subagent", undefined, "5m", 2, 6],
    ]);
    const sub = report.groups[1];
    // The same replay as a main conversation's, on the subagent's own requests.
    const one5m = (100_000 + 101_000 + 102_000) * 5 + 300 * 20; // every request after a 600 s gap writes it all
    const one1h = 100_000 * 8 + (100_000 * 0.2 + 1_000 * 8) + (101_000 * 0.2 + 1_000 * 8) + 300 * 20;
    expect(sub.replay5mUsd).toBeCloseTo((2 * one5m) / 1e6, 12);
    expect(sub.replay1hUsd).toBeCloseTo((2 * one1h) / 1e6, 12);
    expect(report.main.recommend).toBe(false);
    expect(report.subagents).toMatchObject({ recommend: true, basis: sub });
    expect(report.subagents.savingUsd).toBeCloseTo(sub.replay5mUsd - sub.replay1hUsd, 12);
  });

  it("recommends promptCacheTtl and not subagentPromptCacheTtl when only the main conversation idles", async () => {
    s = scratch();
    s.write("projects/-w/s1.jsonl", transcript(600, { id: "m" }));
    s.write("projects/-w/s1/subagents/agent-a1.jsonl", transcript(20, { id: "a", sidechain: true }));
    const report = policyReport(await scanClaude(findClaudeTranscripts(join(s.root, "projects"), { sinceMs: 0 }), 0));
    expect(report.main.recommend).toBe(true);
    expect(report.subagents.recommend).toBe(false);
    expect(report.subagents.savingUsd).toBeLessThan(0);
  });

  it("does not recommend a setting whose 1-hour replay beats the 5-minute replay but not what was recorded", async () => {
    s = scratch();
    // 300 s apart: past the replay's 291 s, but the subagent recorded a warm read (the transcript's clock trails the request).
    s.write("projects/-w/s1/subagents/agent-a1.jsonl", [
      assistant({ id: "a0", t: 0, w5: 100_000, out: 100, sidechain: true }),
      assistant({ id: "a1", t: 300, read: 100_000, w5: 1_000, out: 100, sidechain: true }),
    ]);
    const report = policyReport(await scanClaude(findClaudeTranscripts(join(s.root, "projects"), { sinceMs: 0 }), 0));
    const g = report.groups[0];
    expect(g.billedUsd).toBeCloseTo((100_000 * 5 + 100 * 20 + 100_000 * 0.2 + 1_000 * 5 + 100 * 20) / 1e6, 12);
    expect(g.replay5mUsd).toBeCloseTo((100_000 * 5 + 101_000 * 5 + 200 * 20) / 1e6, 12);
    expect(g.replay1hUsd).toBeCloseTo((100_000 * 8 + 100_000 * 0.2 + 1_000 * 8 + 200 * 20) / 1e6, 12);
    expect(report.subagents.savingUsd).toBeGreaterThan(0);
    expect(report.subagents.savingVsRecordedUsd).toBeLessThan(0);
    expect(report.subagents.recommend).toBe(false);
  });

  it("names the newest version by semver, a release above its pre-release", async () => {
    s = scratch();
    s.write("projects/-w/a.jsonl", [assistant({ id: "a", t: 0, w5: 1_000, out: 1, version: "2.1.250-rc.1" })]);
    s.write("projects/-w/b.jsonl", [assistant({ id: "b", t: 0, w5: 1_000, out: 1, version: "2.1.250" })]);
    s.write("projects/-w/c.jsonl", [assistant({ id: "c", t: 0, w5: 1_000, out: 1, version: "2.1.249" })]);
    const report = policyReport(await scanClaude(findClaudeTranscripts(join(s.root, "projects"), { sinceMs: 0 }), 0));
    expect(report.latestVersion).toBe("2.1.250");
  });

  it("prices recorded and replayed alike, from a request's billed parts, and leaves out one with an unpriced part", async () => {
    s = scratch();
    const iteration = (model: string, read: number, w5: number, out: number) => ({
      type: "message", model, input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: w5,
      cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: 0 }, output_tokens: out,
    });
    s.write("projects/-w/s1.jsonl", [
      assistant({ id: "a", t: 0, w5: 10_000, out: 100 }),
      // Its first iteration ran on a model with no list price: out of all three totals.
      assistant({ id: "b", t: 30, read: 10_000, w5: 1_000, out: 100, iterations: [iteration("claude-opus-4-5", 10_000, 500, 50), iteration("claude-opus-5-5", 10_000, 1_000, 100)] }),
      // Both iterations priced: billed and replayed from the same two parts.
      assistant({ id: "c", t: 60, read: 11_000, w5: 1_000, out: 100, iterations: [iteration("claude-sonnet-5-5", 0, 12_000, 40), iteration("claude-opus-5-5", 11_000, 1_000, 100)] }),
    ]);
    const report = policyReport(await scanClaude(findClaudeTranscripts(join(s.root, "projects"), { sinceMs: 0 }), 0));
    const g = report.groups[0];
    expect(g.requests).toBe(2);
    // Recorded: a, and c's two parts at their own prices (Sonnet 5.5: write 5m 2.5, output 10).
    const a = 10_000 * 5 + 100 * 20;
    const c = 12_000 * 2.5 + 40 * 10 + (11_000 * 0.2 + 1_000 * 5 + 100 * 20);
    expect(g.billedUsd).toBeCloseTo((a + c) / 1e6, 12);
    // Replayed: c's Sonnet part is a new model (a full write), its Opus part follows the Sonnet one (another).
    const c5m = 12_000 * 2.5 + 40 * 10 + (12_000 * 5 + 100 * 20);
    expect(g.replay5mUsd).toBeCloseTo((a + c5m) / 1e6, 12);
  });

  it("takes 1-hour writes for a configured cache, not a subscription, when the user asked for it", async () => {
    s = scratch();
    s.write("projects/-w/early.jsonl", [assistant({ id: "e", t: 0, w1: 20_000, out: 10 })]);
    s.write("projects/-w/late.jsonl", [assistant({ id: "l", t: 7_200, w1: 20_000, out: 10 })]);
    const scan = await scanClaude(findClaudeTranscripts(join(s.root, "projects"), { sinceMs: 0 }), 0);
    const byId = Object.fromEntries(scan.sessions.map((x) => [x.sessionId, x]));
    // Nothing configured: a subscription.
    expect(billingOf(byId.early)).toBe("1h");
    // The setting in force: every 1-hour session is the setting's.
    expect(billingOf(byId.early, { main: "settings.json" })).toBe("1h-configured");
    // The setting gone, but Ix set it for a per-token user an hour in: only sessions that started after.
    const applied = { appliedPerTokenAt: Date.parse(at(3_600)) };
    expect(billingOf(byId.early, applied)).toBe("1h");
    expect(billingOf(byId.late, applied)).toBe("1h-configured");
    const report = policyReport(scan, { main: "settings.json" });
    expect(report.groups.map((x) => x.billing)).toEqual(["1h-configured"]);
    expect(report.main).toMatchObject({ configured: "settings.json", basis: report.groups[0] });
  });

  it("takes a subagent's billing from its own requests, not the history it copied", async () => {
    s = scratch();
    // The parent ran on the 1-hour cache; a forked subagent starts with a copy of that history.
    const parent = transcript(30, { id: "m", w1h: true });
    s.write("projects/-w/s1.jsonl", parent, Date.parse("2026-11-20T12:00:00.000Z"));
    const copied = parent.map((line) => line.replace('"isSidechain":false', '"isSidechain":true'));
    s.write("projects/-w/s1/subagents/agent-f1.jsonl", [...copied, assistant({ id: "f0", t: 100, read: 102_000, w5: 1_000, out: 10, sidechain: true })]);
    const scan = await scanClaude(findClaudeTranscripts(join(s.root, "projects"), { sinceMs: 0 }), 0);
    const fork = scan.sessions.find((x) => x.scope === "subagent")!;
    expect(fork.requests.map((r) => r.copy)).toEqual([true, true, true, false]);
    expect(billingOf(fork)).toBe("5m");
    const sub = policyReport(scan).groups.find((g) => g.scope === "subagent")!;
    expect(sub).toMatchObject({ billing: "5m", sessions: 1, requests: 1 });
    // The copied history warms the cache for the fork's first request of its own: it reads the parent's 102k.
    expect(sub.replay5mUsd).toBeCloseTo((102_000 * 0.2 + 1_000 * 5 + 10 * 20) / 1e6, 12);
    expect(sub.replay1hUsd).toBeCloseTo((102_000 * 0.2 + 1_000 * 8 + 10 * 20) / 1e6, 12);
  });
});
