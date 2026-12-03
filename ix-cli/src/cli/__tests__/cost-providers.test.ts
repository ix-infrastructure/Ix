// Copyright 2026 Ix Infrastructure Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { buildCostReport, costJson, renderCostText, runPolicy } from "../commands/cost.js";
import { claudeRates, normalizeModel, providerOf } from "../cost/price.js";
import { assistant, NOW, scratch, type Scratch } from "./helpers/cost-fixtures.js";

let s: Scratch;
afterEach(() => s?.cleanup());

describe("Bedrock and Vertex model ids", () => {
  it.each([
    ["us.anthropic.claude-opus-5-5-20260401-v1:0", "", "claude-opus-5-5", "bedrock"],
    ["global.anthropic.claude-sonnet-5-5-v1:0", "", "claude-sonnet-5-5", "bedrock"],
    ["anthropic.claude-haiku-4-5-20251001-v1:0", "", "claude-haiku-4-5", "bedrock"],
    ["arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-5-v1:0", "", "claude-opus-5-5", "bedrock"],
    ["arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-opus-4-8-v1:0", "", "claude-opus-4-8", "bedrock"],
    ["claude-opus-5-5@20260401", "", "claude-opus-5-5", "vertex"],
    ["publishers/anthropic/models/claude-opus-4-8@20260101", "", "claude-opus-4-8", "vertex"],
    ["claude-opus-5-5", "msg_vrtx_01abc", "claude-opus-5-5", "vertex"],
    ["claude-opus-5-5", "msg_bdrk_01abc", "claude-opus-5-5", "bedrock"],
    ["claude-opus-5-5", "msg_01abc", "claude-opus-5-5", "anthropic"],
    ["claude-opus-5-5", "", "claude-opus-5-5", undefined],
    ["us-gov.anthropic.claude-opus-5-5-v1:0", "", "claude-opus-5-5", "bedrock"],
    ["arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/us-gov.anthropic.claude-opus-5-5-v1:0", "", "claude-opus-5-5", "bedrock"],
  ])("%s (%s) is %s on %s", (model, id, normalized, provider) => {
    expect(normalizeModel(model)).toBe(normalized);
    expect(providerOf(model, id)).toBe(provider);
    expect(claudeRates(model)).toEqual(claudeRates(normalized));
  });

  it("leaves an application inference profile, which names no model, unpriced", () => {
    const arn = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4";
    expect(providerOf(arn)).toBe("bedrock");
    expect(claudeRates(arn)).toBeUndefined();
    // Which profile it is stays readable, and two profiles stay apart.
    expect(normalizeModel(arn)).toBe("application-inference-profile us-east-1 …9012 a1b2c3d4");
    expect(normalizeModel(arn.replace("us-east-1", "eu-west-1"))).not.toBe(normalizeModel(arn));
  });

  it("reports two application inference profiles as two rows", async () => {
    s = scratch();
    const arn = (id: string) => `arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/${id}`;
    s.write("projects/-w/s1.jsonl", [assistant({ id: "msg_bdrk_1", t: 0, model: arn("aaaa"), write: 1_000, out: 10 })]);
    s.write("projects/-w/s2.jsonl", [assistant({ id: "msg_bdrk_2", t: 0, model: arn("bbbb"), write: 1_000, out: 10 })]);
    const report = await buildCostReport({ days: 30, harness: "claude" }, { CLAUDE_CONFIG_DIR: s.root }, NOW);
    expect(report.claude!.totals.map((t) => t.model).sort()).toEqual([
      "application-inference-profile us-east-1 …9012 aaaa",
      "application-inference-profile us-east-1 …9012 bbbb",
    ]);
  });
});

describe("ix cost on Bedrock and Vertex", () => {
  it("prices a Bedrock session as the Claude model it ran, and says where it ran", async () => {
    s = scratch();
    s.write("projects/-w/s1.jsonl", [
      assistant({ id: "msg_bdrk_1", t: 0, model: "us.anthropic.claude-opus-5-5-20260401-v1:0", write: 10_000, out: 100 }),
      assistant({ id: "msg_bdrk_2", t: 30, model: "us.anthropic.claude-opus-5-5-20260401-v1:0", read: 10_000, w5: 500, out: 100 }),
    ]);
    s.write("projects/-w/s2.jsonl", [assistant({ id: "msg_vrtx_1", t: 0, model: "claude-opus-5-5", write: 2_000, out: 10 })]);
    const report = await buildCostReport({ days: 30, harness: "claude" }, { CLAUDE_CONFIG_DIR: s.root }, NOW);
    const rows = report.claude!.totals.map((t) => [t.provider, t.model, t.requests]);
    expect(rows).toEqual([["bedrock", "claude-opus-5-5", 2], ["vertex", "claude-opus-5-5", 1]]);
    // Anthropic's list price for Claude Opus 5.5.
    const bedrock = (10_000 * 5 + 100 * 20 + 10_000 * 0.2 + 500 * 5 + 100 * 20) / 1e6;
    expect(report.claude!.totals[0].usd.input + report.claude!.totals[0].usd.cacheRead + report.claude!.totals[0].usd.write5m + report.claude!.totals[0].usd.output)
      .toBeCloseTo(bedrock, 12);
    const text = renderCostText(report).join("\n");
    expect(text).toContain("claude-opus-5-5 on Bedrock");
    expect(text).toContain("claude-opus-5-5 on Vertex AI");
    expect(text).toContain("Bedrock and Vertex AI rows are at Anthropic's list prices");
    expect((costJson(report) as { claude: { models: { provider: string }[] } }).claude.models.map((m) => m.provider)).toEqual(["bedrock", "vertex"]);
  });

  it("takes the provider from CLAUDE_CODE_USE_BEDROCK when the ids do not say", async () => {
    s = scratch();
    s.write("projects/-w/s1.jsonl", [assistant({ id: "m1", t: 0, write: 1_000, out: 10 })]);
    const env = { CLAUDE_CONFIG_DIR: s.root, CLAUDE_CODE_USE_BEDROCK: "1" };
    expect((await buildCostReport({ days: 30, harness: "claude" }, env, NOW)).claude!.totals[0].provider).toBe("bedrock");
    expect((await buildCostReport({ days: 30, harness: "claude" }, { CLAUDE_CONFIG_DIR: s.root }, NOW)).claude!.totals[0].provider).toBe("anthropic");
  });

  it("never lets the settings override what the transcript proves", async () => {
    s = scratch();
    // Anthropic's own message ids: the session ran on Anthropic's API, whatever the settings say now.
    s.write("projects/-w/s1.jsonl", [assistant({ id: "msg_01abc", t: 0, write: 1_000, out: 10 })]);
    const env = { CLAUDE_CONFIG_DIR: s.root, CLAUDE_CODE_USE_BEDROCK: "1" };
    expect((await buildCostReport({ days: 30, harness: "claude" }, env, NOW)).claude!.totals[0].provider).toBe("anthropic");
  });
});

describe("ix cost policy on Bedrock", () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("tells the user to check that the 1-hour cache is offered for the model and region", async () => {
    s = scratch();
    const model = "us.anthropic.claude-opus-5-5-v1:0";
    s.write("projects/-w/s1.jsonl", [
      assistant({ id: "msg_bdrk_a", t: 0, model, w5: 100_000, out: 100 }),
      assistant({ id: "msg_bdrk_b", t: 600, model, w5: 101_000, out: 100 }),
      assistant({ id: "msg_bdrk_c", t: 1_200, model, w5: 102_000, out: 100 }),
    ]);
    const deps = {
      env: { CLAUDE_CONFIG_DIR: s.root }, now: () => NOW, interactive: false,
      terminal: () => ({ ask: async () => null, close: () => {} }), ixHome: () => join(s.root, "ix-home"),
    };
    expect(await runPolicy({ days: 30, apply: true, yes: true }, deps)).toBe(0);
    const text = out.join("\n");
    expect(text).toContain('"promptCacheTtl": "1h"');
    expect(text).toContain("Bedrock sessions: whether the 1-hour cache is offered depends on the model and the region");
    expect(text).toContain('claude -p "hello" --output-format json');
    expect(text).toMatch(/ephemeral_1h_input_tokens above 0/);
  });
});
