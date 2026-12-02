// Copyright 2026 Ix Infrastructure Inc.

import { describe, expect, it } from "vitest";

import type { IxClient } from "../../client/api.js";
import { featureOff, markFeatureOff } from "../../client/features.js";
import { IxHttpError } from "../../client/http-error.js";
import type { ExpandManyResponse, ExpandResponse } from "../../client/types.js";
import { expandEach, EXPAND_MANY_MAX_IDS, type ExpandArgs } from "../explain/expand-many.js";
import { collectFacts } from "../explain/facts.js";
import { collectRelatedFiles } from "../explain/related-files.js";

/**
 * `expandEach` answers every id as `client.expand` would, in as few
 * `POST /v1/expand/many` requests as the backend allows, and falls back to one
 * expand per id wherever the batch is missing, fails or leaves an id out. The
 * callers built on it (`ix context`'s member ranking, member callees,
 * neighbouring files and related-files walks) return the same facts either way.
 */

type Expand = (id: string, args: ExpandArgs) => Promise<ExpandResponse>;

const node = (id: string, kind = "function", path = `src/${id}.ts`, line = 1) =>
  ({ id, name: id, kind, attrs: { line_start: line, line_end: line + 9 }, provenance: { sourceUri: path } });

/**
 * A client whose `expandMany` answers from its own `expand`, as the backend's
 * does, at most `maxIds` ids per request (the rest omitted), and that counts
 * both kinds of request.
 */
function batching(expand: Expand, opts: { maxIds?: number; fail?: unknown } = {}) {
  const calls = { expand: 0, expandMany: 0, manyIds: [] as string[][] };
  const client = {
    endpoint: `http://batch-${Math.random()}`,
    async expand(id: string, args: ExpandArgs) {
      calls.expand++;
      return expand(id, args);
    },
    async expandMany(ids: string[], args: ExpandArgs): Promise<ExpandManyResponse> {
      calls.expandMany++;
      calls.manyIds.push(ids);
      if (opts.fail) throw opts.fail;
      const distinct = [...new Set(ids)];
      const max = opts.maxIds ?? EXPAND_MANY_MAX_IDS;
      const taken = distinct.slice(0, max);
      const results = await Promise.all(taken.map(async (id) => ({ nodeId: id, ...(await expand(id, args)) })));
      return { rev: 1, results, omittedIds: distinct.slice(max), maxIds: max };
    },
  };
  return { client, calls };
}

const echo: Expand = async (id, args) =>
  ({ nodes: [node(`${id}:${args.direction}:${(args.predicates ?? []).join("+")}`)], edges: [] }) as never;

describe("expandEach", () => {
  const ARGS: ExpandArgs = { direction: "in", predicates: ["CALLS"], limit: 50 };

  it("answers every id in one request, in order, duplicates included", async () => {
    const { client, calls } = batching(echo);
    const got = await expandEach(client, ["a", "b", "a", "c"], ARGS, 4);
    const want = await Promise.all(["a", "b", "a", "c"].map((id) => echo(id, ARGS)));
    expect(got).toEqual(want.map((value) => ({ ok: true, value: expect.objectContaining(value) })));
    expect(calls).toMatchObject({ expand: 0, expandMany: 1 });
    expect(calls.manyIds[0]).toEqual(["a", "b", "c"]);
  });

  it("asks again for the ids an answer leaves out, at the size the backend reported", async () => {
    const { client, calls } = batching(echo, { maxIds: 3 });
    const ids = Array.from({ length: 8 }, (_, i) => `n${i}`);
    const got = await expandEach(client, ids, ARGS, 4);
    expect(got.every((r) => r.ok)).toBe(true);
    expect(calls.expand).toBe(0);
    expect(calls.manyIds).toEqual([ids, ids.slice(3, 6), ids.slice(6)]);
  });

  it("splits more than one request's worth of ids", async () => {
    const { client, calls } = batching(echo);
    const ids = Array.from({ length: EXPAND_MANY_MAX_IDS + 5 }, (_, i) => `n${i}`);
    await expandEach(client, ids, ARGS, 4);
    expect(calls.manyIds.map((c) => c.length)).toEqual([EXPAND_MANY_MAX_IDS, 5]);
  });

  // Each client has its own endpoint, so a feature mark never leaks between tests.
  describe("without the route", () => {
    it("expands one id at a time on a 404, and stops asking that backend", async () => {
      const { client, calls } = batching(echo, { fail: new IxHttpError(404, "no such endpoint") });
      const got = await expandEach(client, ["a", "b"], ARGS, 2);
      expect(got.map((r) => r.ok)).toEqual([true, true]);
      expect(calls).toMatchObject({ expand: 2, expandMany: 1 });
      expect(featureOff("expandMany", client.endpoint)).toBe(true);
      await expandEach(client, ["c"], ARGS, 2);
      expect(calls).toMatchObject({ expand: 3, expandMany: 1 });
    });

    it("falls back without remembering on any other failure", async () => {
      const { client, calls } = batching(echo, { fail: new IxHttpError(500, "boom") });
      await expandEach(client, ["a"], ARGS, 2);
      expect(featureOff("expandMany", client.endpoint)).toBe(false);
      await expandEach(client, ["b"], ARGS, 2);
      expect(calls).toMatchObject({ expand: 2, expandMany: 2 });
    });

    it("uses expand alone for a client that has no expandMany, or a backend marked off", async () => {
      const plain = { endpoint: "http://plain", expand: async (id: string, args: ExpandArgs) => echo(id, args) };
      expect((await expandEach(plain, ["a"], ARGS, 1))[0]).toEqual({ ok: true, value: await echo("a", ARGS) });
      const { client, calls } = batching(echo);
      markFeatureOff("expandMany", client.endpoint, 60_000);
      await expandEach(client, ["a"], ARGS, 1);
      expect(calls).toMatchObject({ expand: 1, expandMany: 0 });
    });
  });

  it("keeps one id's failure to that id, and expands an id the answer skipped on its own", async () => {
    const failing: Expand = async (id, args) => {
      if (id === "bad") throw new Error("unreadable");
      return echo(id, args);
    };
    // The batch answers everything but "skipped"; "bad" then fails on its own.
    const { client, calls } = batching(failing);
    const inner = client.expandMany.bind(client);
    client.expandMany = async (ids, args) => {
      const res = await inner(ids.filter((id) => id !== "skipped" && id !== "bad"), args);
      return { ...res, omittedIds: [] };
    };
    const got = await expandEach(client, ["a", "skipped", "bad"], ARGS, 2);
    expect(got.map((r) => r.ok)).toEqual([true, true, false]);
    expect(calls.expand).toBe(2);
  });
});

/**
 * A class target with ten methods in a file, two neighbouring files (one with
 * a class of its own), and calls between all of them: every batched call site
 * of `collectFacts` and `collectRelatedFiles` has something to read.
 */
function graph() {
  const nodes = new Map<string, ReturnType<typeof node>>();
  const edges: Array<{ src: string; dst: string; predicate: string }> = [];
  const add = (n: ReturnType<typeof node>) => nodes.set(n.id, n);
  const edge = (src: string, dst: string, predicate: string) => edges.push({ src, dst, predicate });
  add(node("api.ts", "file", "src/api.ts"));
  add(node("Client", "class", "src/api.ts", 1));
  edge("api.ts", "Client", "CONTAINS");
  for (let i = 0; i < 10; i++) {
    add(node(`m${i}`, "method", "src/api.ts", 2 + i * 3));
    edge("Client", `m${i}`, "CONTAINS");
  }
  for (const f of ["a", "b"]) {
    add(node(`${f}.ts`, "file", `src/${f}.ts`));
    // From the class, so its bundle reads these files as its neighbours.
    edge("Client", `${f}.ts`, "IMPORTS");
    add(node(`${f}K`, "class", `src/${f}.ts`, 1));
    edge(`${f}.ts`, `${f}K`, "CONTAINS");
    for (let i = 0; i < 4; i++) {
      add(node(`${f}${i}`, "function", `src/${f}.ts`, 10 + i * 5));
      edge(`${f}K`, `${f}${i}`, "CONTAINS");
    }
  }
  // Users and callees, unevenly, so the rankings have something to order.
  const users = ["a0", "a1", "b0", "b2", "b3"];
  for (let i = 0; i < 10; i++) {
    for (let u = 0; u < i % 4; u++) edge(users[(i + u) % users.length]!, `m${i}`, "CALLS");
    edge(`m${i}`, users[i % users.length]!, "CALLS");
    if (i % 3 === 0) edge(`m${i}`, `b${i % 4}`, "REFERENCES");
  }
  edge("a2", "b1", "CALLS");
  edge("b1", "a3", "IMPORTS");

  const expand: Expand = async (id, args) => {
    const direction = args.direction ?? "both";
    const hops = args.hops ?? 1;
    const allowed = (e: (typeof edges)[number]) => !args.predicates || args.predicates.includes(e.predicate);
    const seen = new Set([id]);
    const found: typeof edges = [];
    let frontier = [id];
    for (let hop = 0; hop < hops; hop++) {
      const next: string[] = [];
      for (const at of frontier) {
        for (const e of edges.filter(allowed)) {
          const other = direction !== "in" && e.src === at ? e.dst : direction !== "out" && e.dst === at ? e.src : undefined;
          if (!other) continue;
          if (args.limit !== undefined && found.length >= args.limit) break;
          if (!found.includes(e)) found.push(e);
          if (!seen.has(other)) {
            seen.add(other);
            next.push(other);
          }
        }
      }
      frontier = next;
    }
    seen.delete(id);
    return { nodes: [...seen].map((n) => nodes.get(n)!).filter(Boolean), edges: found } as never;
  };
  const extra = {
    async entity(id: string) {
      return { node: nodes.get(id), claims: [], edges: edges.filter((e) => e.src === id || e.dst === id) };
    },
    async provenance(id: string) {
      return { entityId: id, chain: [] };
    },
  };
  return { expand, extra };
}

describe("ix context's reads through expandEach", () => {
  it("collect the same facts and related files with the batch route as without it, in fewer requests", async () => {
    const { expand, extra } = graph();
    const run = async (withBatch: boolean) => {
      const { client, calls } = batching(expand);
      const c = (withBatch ? { ...extra, ...client } : { ...extra, endpoint: client.endpoint, expand: client.expand }) as unknown as IxClient;
      const facts = await collectFacts(c, "Client", "Client", "class", "context");
      const related = await collectRelatedFiles(c, { id: "Client", kind: "class" }, facts);
      return { out: JSON.stringify({ facts, related }), calls };
    };
    const plain = await run(false);
    const batched = await run(true);
    expect(batched.out).toBe(plain.out);
    // The batched run makes one expandMany per call site and keeps only the
    // target's own first-round expands.
    expect(plain.calls.expandMany).toBe(0);
    expect(batched.calls.expandMany).toBeGreaterThan(0);
    expect(batched.calls.expand + batched.calls.expandMany).toBeLessThan(plain.calls.expand / 2);
    // Sanity: the run really ranked members, read member callees and walked.
    const facts = JSON.parse(batched.out).facts;
    expect(facts.memberRefs.some((m: { usedBy?: number }) => (m.usedBy ?? 0) > 0)).toBe(true);
    expect(facts.memberCalleeRefs.length).toBeGreaterThan(0);
    expect(facts.neighbourRefs.length).toBeGreaterThan(0);
  });
});
