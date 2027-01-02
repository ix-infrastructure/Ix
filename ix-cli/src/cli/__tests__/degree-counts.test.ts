// Copyright 2026 Ix Infrastructure Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IxClient } from "../../client/api.js";
import { IxHttpError } from "../../client/http-error.js";
import { DEGREE_TIMEOUT_MS, degreeCounts } from "../explain/degree-counts.js";
import { collectFacts } from "../explain/facts.js";
import { collectRelatedFiles } from "../explain/related-files.js";

/**
 * The counts `ix context` ranks members and related files by: one
 * `POST /v1/degree` for a whole pool, and one `/v1/expand` per node whenever
 * that request gives no answer. A failed count must cost requests, never
 * change what is shown.
 */

type Edge = { src: string; dst: string; predicate: string };
type ExpandOpts = { direction?: string; predicates?: string[]; hops?: number };
type DegreeOpts = { direction: string; predicates: string[]; distinct?: boolean; timeoutMs?: number };

const NODES = new Map<string, { id: string; name: string; kind: string; provenance: { sourceUri: string } }>();
const EDGES: Edge[] = [];

function file(name: string): string {
  const id = `file:${name}`;
  NODES.set(id, { id, name: `${name}.ts`, kind: "file", provenance: { sourceUri: `src/${name}.ts` } });
  return id;
}

function fn(fileName: string, name: string): string {
  const id = `fn:${name}`;
  NODES.set(id, { id, name, kind: "function", provenance: { sourceUri: `src/${fileName}.ts` } });
  EDGES.push({ src: `file:${fileName}`, dst: id, predicate: "CONTAINS" });
  return id;
}

// target.ts defines three functions: `popular` has two callers in other files,
// `once` has one, `unused` none.
const TARGET = file("target");
const UNUSED = fn("target", "unused");
const ONCE = fn("target", "once");
const POPULAR = fn("target", "popular");
file("a");
file("b");
EDGES.push(
  { src: fn("a", "callerA"), dst: POPULAR, predicate: "CALLS" },
  { src: fn("b", "callerB"), dst: POPULAR, predicate: "CALLS" },
  { src: "fn:callerB", dst: ONCE, predicate: "CALLS" },
);
// Two files the target reaches through mid.ts. `hub` comes first by name and
// ties on the walk alone; only its whole-graph import count, which the two-hop
// walk cannot see, puts it behind `rare`.
const MID = file("mid");
const HUB = file("hub");
const RARE = file("rare");
EDGES.push(
  { src: TARGET, dst: MID, predicate: "IMPORTS" },
  { src: MID, dst: HUB, predicate: "IMPORTS" },
  { src: MID, dst: RARE, predicate: "IMPORTS" },
);
for (let i = 0; i < 20; i++) EDGES.push({ src: file(`importer${i}`), dst: HUB, predicate: "IMPORTS" });

/** `/v1/expand`: breadth-first over the given predicates and direction, the seed left out. */
function expandGraph(id: string, opts: ExpandOpts = {}) {
  const seen = new Set([id]);
  const edges = new Set<Edge>();
  let frontier = [id];
  for (let hop = 0; hop < (opts.hops ?? 1); hop++) {
    const next: string[] = [];
    for (const at of frontier) {
      for (const e of EDGES) {
        if (opts.predicates && !opts.predicates.includes(e.predicate)) continue;
        const ends = [
          ...(opts.direction !== "in" && e.src === at ? [e.dst] : []),
          ...(opts.direction !== "out" && e.dst === at ? [e.src] : []),
        ];
        for (const other of ends) {
          edges.add(e);
          if (!seen.has(other)) {
            seen.add(other);
            next.push(other);
          }
        }
      }
    }
    frontier = next;
  }
  seen.delete(id);
  return { nodes: [...seen].map((n) => NODES.get(n)!), edges: [...edges] };
}

/** `/v1/degree`: each id's distinct neighbours. */
function degreeAnswer(ids: string[], opts: ExpandOpts) {
  return { rev: 1, truncated: false, counts: Object.fromEntries(ids.map((id) => [id, expandGraph(id, opts).nodes.length])) };
}

let endpointSeq = 0;
/** A fresh endpoint per client, so the "route missing" memo starts empty. */
const freshEndpoint = () => `http://degree-test-${++endpointSeq}:8090`;

/** A client over the graph; without `degree` it is the one that only expands. */
function graphClient(degree?: (ids: string[], opts: DegreeOpts) => Promise<unknown>) {
  const expand = vi.fn(async (id: string, opts?: ExpandOpts) => expandGraph(id, opts));
  const client = {
    endpoint: freshEndpoint(),
    expand,
    entity: async (id: string) => ({ node: NODES.get(id), claims: [], edges: [] }),
    provenance: async (id: string) => ({ entityId: id, chain: [] }),
    ...(degree ? { degree } : {}),
  } as unknown as IxClient;
  return { client, expand };
}

/** Ids expanded to be measured: inbound uses of a member, or a file's imports. */
function measuredByExpand(expand: ReturnType<typeof graphClient>["expand"]): string[] {
  return expand.mock.calls
    .filter(([, o]) => (o?.hops ?? 1) === 1 && (
      (o?.direction === "in" && o.predicates?.length === 3)
      || (o?.direction === "both" && o.predicates?.join() === "IMPORTS")))
    .map(([id]) => id);
}

/** A target file's members in shown order with their use, and its related files in shown order. */
async function ranked(client: IxClient) {
  const facts = await collectFacts(client, TARGET, "target.ts", "file", "context");
  const related = await collectRelatedFiles(client, { id: TARGET, kind: "file" }, facts);
  return {
    members: facts.memberRefs!.map((m) => ({ id: m.id, usedBy: m.usedBy, usedFromFiles: m.usedFromFiles })),
    related: related.map((r) => ({ path: r.path, score: r.score })),
  };
}

/** What the ranking is with no degree request at all. */
const expandOnly = () => ranked(graphClient().client);

/** A `degree` that never answers and gives up as `IxClient` does, once `timeoutMs` has passed. */
const stalledDegree = () => vi.fn((_ids: string[], opts: DegreeOpts) => new Promise<unknown>((_resolve, reject) => {
  if (opts.timeoutMs !== undefined) {
    setTimeout(() => reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")), opts.timeoutMs);
  }
}));

const OPTS = { direction: "in", predicates: ["CALLS"] };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("degree counts answered", () => {
  it("counts every id in one request, each id once, with rank's time limit", async () => {
    const degree = vi.fn(async (ids: string[], opts: DegreeOpts) => degreeAnswer(ids, opts));
    const { client } = graphClient(degree);

    const counts = await degreeCounts(client, [POPULAR, ONCE, UNUSED, POPULAR], OPTS);

    expect([...counts]).toEqual([[POPULAR, 2], [ONCE, 1], [UNUSED, 0]]);
    expect(degree).toHaveBeenCalledTimes(1);
    expect(degree).toHaveBeenCalledWith([POPULAR, ONCE, UNUSED], { ...OPTS, distinct: true, timeoutMs: DEGREE_TIMEOUT_MS });
  });

  it("ranks as the per-node expands do, expanding only the members something uses", async () => {
    const expected = await expandOnly();
    expect(expected.members).toEqual([
      { id: POPULAR, usedBy: 2, usedFromFiles: 2 },
      { id: ONCE, usedBy: 1, usedFromFiles: 1 },
      { id: UNUSED, usedBy: 0, usedFromFiles: 0 },
    ]);
    expect(expected.related.map((r) => r.path).filter((p) => p === "src/hub.ts" || p === "src/rare.ts"))
      .toEqual(["src/rare.ts", "src/hub.ts"]);

    const { client, expand } = graphClient(async (ids, opts) => degreeAnswer(ids, opts));
    expect(await ranked(client)).toEqual(expected);
    const measured = measuredByExpand(expand);
    expect(measured).toEqual(expect.arrayContaining([POPULAR, ONCE]));
    expect(measured).not.toContain(UNUSED);
    expect(measured).not.toContain(HUB);
    expect(measured).not.toContain(RARE);
  });

  it("measures a node the answer leaves out, instead of reading it as zero", async () => {
    const expected = await expandOnly();
    const { client, expand } = graphClient(async (ids, opts) => {
      const answer = degreeAnswer(ids, opts);
      delete answer.counts[POPULAR];
      delete answer.counts[HUB];
      return answer;
    });
    expect(await ranked(client)).toEqual(expected);
    expect(measuredByExpand(expand)).toEqual(expect.arrayContaining([POPULAR, HUB]));
  });
});

describe("degree counts that time out", () => {
  // `AbortSignal.timeout` runs on Node's own timers, which fake timers do not
  // reach; this one does the same on the faked `setTimeout`.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
      return controller.signal;
    });
  });

  it("aborts the real client's request at the limit, and says nothing is known", async () => {
    const fetchMock = vi.fn((_url: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    // Retrying, as every command's client is: a time-out must not be sent again.
    const client = new IxClient(freshEndpoint(), undefined, { retryReads: true, readDeadlineMs: 60_000 });
    let counts: Map<string, number> | undefined;
    const done = degreeCounts(client, [POPULAR], OPTS).then((c) => { counts = c; });

    await vi.advanceTimersByTimeAsync(DEGREE_TIMEOUT_MS - 1);
    expect(counts).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(counts).toEqual(new Map());
    await done;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/v1/degree");
  });

  it("falls back to one expand per node, with the same ranking and no count shown as zero", async () => {
    const expected = await expandOnly();
    const degree = stalledDegree();
    const { client, expand } = graphClient(degree);
    let result: Awaited<ReturnType<typeof ranked>> | undefined;
    const done = ranked(client).then((r) => { result = r; });

    // Members first, related files after them: two waits, one limit each.
    await vi.advanceTimersByTimeAsync(2 * DEGREE_TIMEOUT_MS);
    expect(result).toEqual(expected);
    await done;
    expect(measuredByExpand(expand)).toEqual(expect.arrayContaining([POPULAR, ONCE, UNUSED, HUB, RARE]));
  });

  it("does not take a time-out for a missing route: the next call asks again", async () => {
    const degree = stalledDegree();
    const { client } = graphClient(degree);
    for (let call = 1; call <= 2; call++) {
      const counts = degreeCounts(client, [POPULAR], OPTS);
      await vi.advanceTimersByTimeAsync(DEGREE_TIMEOUT_MS);
      expect(await counts).toEqual(new Map());
      expect(degree).toHaveBeenCalledTimes(call);
    }
  });
});

describe("degree counts that fail", () => {
  it.each([
    ["404", () => Promise.reject(new IxHttpError(404, "not found")), true],
    ["405", () => Promise.reject(new IxHttpError(405, "Method Not Allowed")), true],
    ["413", () => Promise.reject(new IxHttpError(413, "Payload Too Large")), false],
    ["a transport error", () => Promise.reject(new TypeError("fetch failed")), false],
    ["a truncated answer", () => Promise.resolve({ rev: 1, truncated: true, counts: { [POPULAR]: 0, [HUB]: 0 } }), false],
    ["a malformed answer", () => Promise.resolve({ rev: 1 }), false],
  ] as const)("%s: one expand per node, same ranking", async (_label, answer, remembered) => {
    const expected = await expandOnly();
    const degree = vi.fn(answer);
    const { client, expand } = graphClient(degree);

    expect(await ranked(client)).toEqual(expected);
    expect(measuredByExpand(expand)).toEqual(expect.arrayContaining([POPULAR, ONCE, UNUSED, HUB, RARE]));

    degree.mockClear();
    expect(await degreeCounts(client, [POPULAR], OPTS)).toEqual(new Map());
    expect(degree).toHaveBeenCalledTimes(remembered ? 0 : 1);
  });
});
