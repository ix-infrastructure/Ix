// Copyright 2026 Ix Infrastructure Inc.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { answeredByBatch, IxClient } from "../api.js";
import { expandSoon, expandWidth, EXPAND_BATCH_WINDOW } from "../expand-coalescer.js";
import { featureOff } from "../features.js";
import type { ExpandRequest } from "../types.js";

/**
 * `IxClient.expandBatch` / `expandEach` against a recording backend: chunked
 * by the batch route's cap, answered in request order, and falling back to
 * single `POST /v1/expand` requests wherever the batch route cannot answer.
 */

interface Seen {
  path: string;
  body: any;
}

type Handler = (path: string, body: any) => { status: number; payload: unknown };

const servers: Server[] = [];

async function backend(handler: Handler, seen: Seen[]): Promise<string> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      const path = new URL(req.url ?? "/", "http://x").pathname;
      seen.push({ path, body });
      const { status, payload } = handler(path, body);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => {
    s.closeAllConnections();
    s.close(() => r());
  })));
});

/** The neighbourhood a fake answers for `nodeId`: one neighbour named after it. */
function answerFor(nodeId: string, tag: string) {
  const other = `${nodeId}-n`;
  return {
    nodes: [{ id: other, kind: "function", name: `${tag}:${nodeId}`, attrs: {} }],
    edges: [{ src: nodeId, dst: other, predicate: "CALLS" }],
  };
}

/** A backend that serves both routes, tagging each answer with the route that gave it. */
function servesBoth(opts: { truncate?: Set<string>; batchStatus?: number } = {}): Handler {
  return (path, body) => {
    if (path === "/v1/expand") return { status: 200, payload: answerFor(body.nodeId, "single") };
    if (path === "/v1/expand/batch") {
      if (opts.batchStatus !== undefined) return { status: opts.batchStatus, payload: { error: "Not Found" } };
      return {
        status: 200,
        payload: {
          rev: 1,
          results: (body.requests as any[]).map((r) => ({
            nodeId: r.nodeId,
            ...answerFor(r.nodeId, "batch"),
            truncated: opts.truncate?.has(r.nodeId) ?? false,
            effectiveHops: r.hops,
            depthLimited: false,
          })),
        },
      };
    }
    return { status: 404, payload: { error: "unknown" } };
  };
}

const reqs = (n: number): ExpandRequest[] =>
  Array.from({ length: n }, (_, i) => ({ nodeId: `id${i}`, direction: "in", predicates: ["CALLS"] }));

describe("IxClient.expandBatch", () => {
  it("splits a long list into requests of at most the backend's cap, and answers in request order", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend(servesBoth(), seen));
    const answers = await client.expandBatch(reqs(7), { maxPerRequest: 3 });

    expect(answers.map((a) => a.nodes[0]!.name)).toEqual(reqs(7).map((r) => `batch:${r.nodeId}`));
    const batches = seen.filter((s) => s.path === "/v1/expand/batch");
    expect(batches.map((b) => b.body.requests.length).sort()).toEqual([1, 3, 3]);
    expect(seen.filter((s) => s.path === "/v1/expand")).toEqual([]);
    // Each item is the body a single expand would have sent.
    expect(batches.flatMap((b) => b.body.requests).find((r: any) => r.nodeId === "id0"))
      .toEqual({ nodeId: "id0", direction: "in", predicates: ["CALLS"], hops: 1 });
    expect(answeredByBatch(answers[0]!)).toBe(true);
    expect(client.expandBatchServed).toBe(true);
  });

  it("uses 256 requests per batch by default", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend(servesBoth(), seen));
    const answers = await client.expandBatch(reqs(300));
    expect(answers).toHaveLength(300);
    expect(seen.map((s) => s.body.requests.length).sort((a, b) => a - b)).toEqual([44, 256]);
  });

  it("sends a lone expand as the single expand it always was", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend(servesBoth(), seen));
    const [answer] = await client.expandBatch(reqs(1));
    expect(answer!.nodes[0]!.name).toBe("single:id0");
    expect(seen.map((s) => s.path)).toEqual(["/v1/expand"]);
    expect(answeredByBatch(answer!)).toBe(false);
  });

  it("falls back to single expands on a backend without the route, and remembers it", async () => {
    const seen: Seen[] = [];
    const endpoint = await backend(servesBoth({ batchStatus: 404 }), seen);
    const client = new IxClient(endpoint);

    const answers = await client.expandBatch(reqs(3));
    expect(answers.map((a) => a.nodes[0]!.name)).toEqual(["single:id0", "single:id1", "single:id2"]);
    expect(seen.map((s) => s.path)).toEqual(["/v1/expand/batch", "/v1/expand", "/v1/expand", "/v1/expand"]);
    expect(featureOff("expandBatch", endpoint)).toBe(true);
    expect(client.expandBatchServed).toBe(false);

    // Remembered for the endpoint: the next call asks no batch route at all.
    seen.length = 0;
    await new IxClient(endpoint).expandBatch(reqs(2));
    expect(seen.map((s) => s.path)).toEqual(["/v1/expand", "/v1/expand"]);
  });

  it("falls back to single expands, without remembering, when a batch fails for another reason", async () => {
    const seen: Seen[] = [];
    const endpoint = await backend(servesBoth({ batchStatus: 500 }), seen);
    const answers = await new IxClient(endpoint).expandBatch(reqs(2));
    expect(answers.map((a) => a.nodes[0]!.name)).toEqual(["single:id0", "single:id1"]);
    expect(featureOff("expandBatch", endpoint)).toBe(false);
  });

  it("asks a truncated answer again as a single expand, and keeps the rest", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend(servesBoth({ truncate: new Set(["id1"]) }), seen));
    const answers = await client.expandBatch(reqs(3));
    expect(answers.map((a) => a.nodes[0]!.name)).toEqual(["batch:id0", "single:id1", "batch:id2"]);
    expect(seen.filter((s) => s.path === "/v1/expand").map((s) => s.body.nodeId)).toEqual(["id1"]);
    expect(answeredByBatch(answers[1]!)).toBe(false);
  });

  it("asks an answer the batch could not match to its request again alone", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend((path, body) => {
      if (path !== "/v1/expand/batch") return servesBoth()(path, body);
      const results = (body.requests as any[]).map((r) => ({ nodeId: r.nodeId, ...answerFor(r.nodeId, "batch") }));
      results[0] = { nodeId: "someone-else", nodes: [], edges: [] };
      results[1] = { nodeId: results[1]!.nodeId, nodes: "not a list", edges: [] } as any;
      return { status: 200, payload: { rev: 1, results } };
    }, seen));
    const answers = await client.expandBatch(reqs(3));
    expect(answers.map((a) => a.nodes[0]!.name)).toEqual(["single:id0", "single:id1", "batch:id2"]);
  });

  it("settles each expand on its own: one failing single fallback fails only that one", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend((path, body) => {
      if (path === "/v1/expand" && body.nodeId === "id1") return { status: 400, payload: { error: "bad" } };
      return servesBoth({ batchStatus: 404 })(path, body);
    }, seen));
    const settled = await Promise.allSettled(client.expandEach(reqs(3)));
    expect(settled.map((s) => s.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    await expect(client.expandBatch(reqs(3))).rejects.toThrow();
  });

  it("under shareReads, sends an expand asked for twice once, and never answers a single expand from a batch", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend(servesBoth(), seen), undefined, { shareReads: true });
    const first = await client.expandBatch([...reqs(2), reqs(1)[0]!]);
    expect(first.map((a) => a.nodes[0]!.name)).toEqual(["batch:id0", "batch:id1", "batch:id0"]);
    await client.expandBatch(reqs(2));
    expect(seen.filter((s) => s.path === "/v1/expand/batch").map((s) => s.body.requests.length)).toEqual([2]);
    // A single expand of the same request is its own read: it has induced edges.
    const single = await client.expand("id0", { direction: "in", predicates: ["CALLS"] });
    expect(single.nodes[0]!.name).toBe("single:id0");
    // Each caller gets its own copy.
    first[0]!.nodes.length = 0;
    expect((await client.expandBatch(reqs(2)))[0]!.nodes).toHaveLength(1);
  });
});

describe("expandSoon", () => {
  it("sends the expands asked for together as one batch", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend(servesBoth(), seen));
    const answers = await Promise.all(reqs(5).map((r) => expandSoon(client, r.nodeId, { direction: "in", predicates: ["CALLS"] })));
    expect(answers.map((a) => a.nodes[0]!.name)).toEqual(reqs(5).map((r) => `batch:${r.nodeId}`));
    expect(seen.map((s) => s.path)).toEqual(["/v1/expand/batch"]);
  });

  it("collects expands that start a few turns apart", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend(servesBoth(), seen));
    const later = async (r: ExpandRequest, turns: number) => {
      for (let i = 0; i < turns; i++) await Promise.resolve();
      return expandSoon(client, r.nodeId, r);
    };
    await Promise.all(reqs(4).map((r, i) => later(r, i)));
    expect(seen.map((s) => s.path)).toEqual(["/v1/expand/batch"]);
    expect(seen[0]!.body.requests).toHaveLength(4);
  });

  it("sends a lone expand as a single expand", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend(servesBoth(), seen));
    await expandSoon(client, "id0", { direction: "in" });
    expect(seen.map((s) => s.path)).toEqual(["/v1/expand"]);
    expect(seen[0]!.body).toEqual({ nodeId: "id0", direction: "in", hops: 1 });
  });

  it("calls a client's own expand when it has no batch methods", async () => {
    const calls: unknown[][] = [];
    const double = {
      expand: async (...args: unknown[]) => {
        calls.push(args);
        return { nodes: [], edges: [] };
      },
    };
    const opts = { direction: "out", predicates: ["CONTAINS"] };
    await Promise.all([expandSoon(double, "a", opts), expandSoon(double, "b", opts)]);
    expect(calls).toEqual([["a", opts], ["b", opts]]);
  });
});

describe("expandWidth", () => {
  it("is the caller's own bound until the batch route has answered, and wider after", async () => {
    const seen: Seen[] = [];
    const client = new IxClient(await backend(servesBoth(), seen));
    expect(expandWidth(client, 8)).toBe(8);
    await client.expandBatch(reqs(2));
    expect(expandWidth(client, 8)).toBe(EXPAND_BATCH_WINDOW);
    expect(expandWidth({ expand: client.expand.bind(client) }, 8)).toBe(8);
  });
});
