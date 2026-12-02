// Copyright 2026 Ix Infrastructure Inc.

import { afterEach, describe, expect, it, vi } from "vitest";
import { rankEntity } from "../resolve.js";

// Resolution, not scoping: the test directory counts as mapped.
vi.mock("../bootstrap.js", async (orig) => ({
  ...(await orig<typeof import("../bootstrap.js")>()),
  resolveWorkspaceId: () => "ws-test",
}));

/**
 * The resolver asks for the exact name first (Ix-memory#427's index lookup)
 * and falls back to the name-only search only when that answer cannot settle.
 */
const def = (name: string, path = "src/a.ts") => ({
  id: `${path}#${name}`, kind: "function", name, attrs: {},
  provenance: { sourceUri: path, extractor: "tree-sitter", sourceType: "code", observedAt: "" },
});

function client(answer: (term: string, opts: any) => any[]) {
  const calls: any[] = [];
  return {
    calls,
    search: vi.fn(async (term: string, opts: any) => { calls.push({ term, ...opts }); return answer(term, opts); }),
    expand: vi.fn(async () => ({ nodes: [], edges: [] })),
    entity: vi.fn(async () => ({})),
    workspaceSystem: vi.fn(async () => null),
    endpoint: "http://test",
  } as any;
}

describe("exact name first", () => {
  afterEach(() => { delete process.env.IX_SEARCH_EXACT; });

  it("settles on the exact answer when it holds a definition: one request", async () => {
    const c = client((_t, o) => (o.exact ? [def("parseBudget")] : [def("parseBudget"), def("parseBudgetOptions")]));
    const r = await rankEntity(c, "parseBudget", [], { suggest: false } as any);
    expect(r.resolved).toBe(true);
    expect(c.calls.filter((x: any) => !x.kind || x.kind !== "file").map((x: any) => !!x.exact)).toEqual([true]);
  });

  it("falls back to the name-only search when the exact answer has no definition", async () => {
    const c = client((_t, o) => (o.exact ? [] : [def("parsebudget")]));
    await rankEntity(c, "parseBudget", [], { suggest: false } as any);
    expect(c.calls.map((x: any) => !!x.exact).slice(0, 2)).toEqual([true, false]);
  });

  it("does not ask twice when an older backend ignored `exact`", async () => {
    const c = client(() => [def("parseBudgetOptions")]);
    await rankEntity(c, "parseBudget", [], { suggest: false } as any);
    expect(c.calls.filter((x: any) => x.term === "parseBudget" && x.kind !== "file")).toHaveLength(1);
  });

  it("IX_SEARCH_EXACT=0 asks only the name-only search", async () => {
    process.env.IX_SEARCH_EXACT = "0";
    const c = client(() => [def("parseBudget")]);
    await rankEntity(c, "parseBudget", [], { suggest: false } as any);
    expect(c.calls.some((x: any) => x.exact)).toBe(false);
  });
});
