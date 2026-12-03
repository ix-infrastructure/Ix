// Copyright 2026 Ix Infrastructure Inc.

import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NOW, scratch, type Scratch } from "./helpers/cost-fixtures.js";

const found = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../cost/claude.js", async (original) => {
  const actual = await original<typeof import("../cost/claude.js")>();
  return {
    ...actual,
    findClaudeTranscripts: (...args: Parameters<typeof actual.findClaudeTranscripts>) => {
      found.calls += 1;
      return actual.findClaudeTranscripts(...args);
    },
  };
});

const { policyHint } = await import("../cost/hint.js");

let s: Scratch;
afterEach(() => {
  s?.cleanup();
  found.calls = 0;
});

describe("ix install's prompt-cache hint reads the settings first", () => {
  it("does not look for transcripts when both settings are already 1 hour", async () => {
    s = scratch();
    const env = { CLAUDE_CONFIG_DIR: s.root, CLAUDE_CODE_PROMPT_CACHE_TTL: "1h", CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h" };
    expect(await policyHint(env, NOW, join(s.root, "ix-home"))).toEqual([]);
    expect(found.calls).toBe(0);
  });

  it("still looks when only one of them is", async () => {
    s = scratch();
    await policyHint({ CLAUDE_CONFIG_DIR: s.root, CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }, NOW, join(s.root, "ix-home"));
    expect(found.calls).toBe(1);
  });
});
