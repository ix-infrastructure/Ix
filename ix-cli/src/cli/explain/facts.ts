// Copyright 2026 Ix Infrastructure Inc.

import type { IxClient } from "../../client/api.js";
import type { EntityRef, Diagnostic } from "../format.js";
import { EXPAND_MAX_EDGES, expandCapped, relativePath } from "../format.js";
import { isRawId } from "../resolve.js";
import { isFileStale } from "../stale.js";
import { buildDependencyTree } from "../commands/depends.js";
import { getSystemPath } from "../hierarchy.js";
import type { CommitRef } from "./history.js";
import { degreeCounts } from "./degree-counts.js";
import { isTestPath, type RelatedRef } from "./related-files.js";
import { hint, suggestedCommand } from "../next-step.js";
import { CALLABLE_KINDS, TYPE_KINDS, type GraphKind, type KindSet } from "../graph-model.js";
import { featureOff, markFeatureOff, routeMissing } from "../../client/features.js";

/** A related entity and where it is defined. */
export interface EntityLocation {
  id: string;
  name: string;
  kind: string;
  path?: string;
  lineStart?: number;
  lineEnd?: number;
  /**
   * Distinct entities with an inbound CALLS, REFERENCES or IMPORTS edge, capped
   * at `MEMBER_USE_CAP`. Only measured for members, and only by `ix context`.
   */
  usedBy?: number;
  /** How many of those live in a different file. */
  usedFromFiles?: number;
  /** True when the probe hit `MEMBER_USE_CAP`: `usedBy` is a floor, not a count. */
  usedByCapped?: boolean;
}

export interface EntityFacts {
  // Identity
  id: string;
  name: string;
  kind: string;
  path?: string;
  /**
   * The target's own line range — the one location in a bundle that was a bare
   * path. Read off the same `attrs` the members' ranges come from, so it costs
   * no request; absent for a file, whose span says nothing its path does not.
   */
  lineStart?: number;
  lineEnd?: number;
  signature?: string;
  docstring?: string;

  // Structural context
  /**
   * The container, located. It was a bare `{ kind, name }`, which is the one
   * evidence row in a bundle that named something with no way to open it — and
   * the node it is read from was already in hand, so the path cost nothing.
   */
  container?: EntityLocation;
  members: string[];
  /** The same members with their locations, in the same order as `members`. */
  memberRefs?: EntityLocation[];
  memberCount: number;

  // Relationship counts
  callerCount: number;
  calleeCount: number;
  dependentCount: number;
  importerCount: number;
  /** True when the corresponding expand hit the server's edge cap (count is a lower bound). */
  callersCapped?: boolean;
  calleesCapped?: boolean;
  dependentsCapped?: boolean;
  importersCapped?: boolean;
  membersCapped?: boolean;

  // Transitive downstream (via dependency tree)
  downstreamDependents: number;
  downstreamDepth: number;

  // Named usage examples (up to 3 each)
  topCallers: string[];
  topDependents: string[];
  /** The entities behind `topCallers` / `topDependents`, same order. */
  topCallerRefs?: EntityLocation[];
  topDependentRefs?: EntityLocation[];
  /**
   * Distinct entities among the callers and dependents together: the total the
   * `topCallers` / `topDependents` samples are drawn from, as the backend
   * returned them. The expands ask for no limit; should the backend cap one by
   * default, this is a floor rather than a total (rendering it as one is
   * CL-08). `ix context` only.
   */
  usedByCount?: number;
  /**
   * The callers, dependents and callees the neighbour and related-file walks
   * start from: the backend's first few, as before the display lists were
   * ranked. Ranking picks one per file, and each distinct file is another
   * walk, so seeding from the ranked lists made `ix context` fetch noticeably
   * more for rows the agent never sees. `ix context` only.
   */
  walkSeeds?: { callers: EntityLocation[]; dependents: EntityLocation[]; callees: EntityLocation[] };
  /**
   * Files two steps out, ranked (`collectRelatedFiles`). Filled by `ix context`
   * only: the walk costs a second round of requests that `explain` does not need.
   */
  relatedRefs?: RelatedRef[];
  /** The target file's latest commits, newest first. `ix context` only. */
  recentCommits?: CommitRef[];

  /**
   * What the target itself reaches: the files it imports and the functions it
   * calls. Everything else here points *inward* -- what contains the target,
   * what calls it, what it defines -- and an agent starting from a command or
   * an entry point has to go the other way to find an implementation.
   */
  importRefs?: EntityLocation[];
  calleeRefs?: EntityLocation[];
  /**
   * For a class-like target: what its methods call outside it. The parser
   * attributes a call to the innermost function, method or constant around
   * it, and to the class only for a call outside all of those (a class-level
   * initialiser), so `calleeRefs` is empty or nearly so for a class, and a
   * bundle could not say what the class uses (#1138). A callee may be in both
   * lists; the bundle shows it once. Read by `ix context` only, and not for
   * file targets.
   */
  memberCalleeRefs?: EntityLocation[];
  /** The member -> callee CALLS edges behind `memberCalleeRefs`, for the bundle's relationships. */
  memberCalls?: Array<{ src: string; dst: string; predicate: "CALLS" }>;

  /**
   * What the neighbouring files define. Members are otherwise collected for the
   * target alone, so a bundle answered "which function does X" with a file name
   * and nothing in it: measured over 11 benchmark tasks, symbol recall was 0.00
   * on 10 of them even where the right file was returned.
   */
  neighbourRefs?: EntityLocation[];

  // History
  introducedRev?: number;
  historyLength: number;

  // Call details
  callList?: EntityRef[];
  /**
   * Calls the target makes that the graph has no node for -- builtins,
   * library functions, names that resolved nowhere. Ingest writes no edge for
   * them, so they are read off the target's own attrs (`unresolvedCallsOf`).
   */
  unresolvedCalls?: UnresolvedCalls;

  // Hierarchy (scene graph)
  systemPath?: Array<{ name: string; kind: string }>;
  subsystemName?: string;
  moduleName?: string;

  // Staleness
  stale: boolean;

  // Diagnostics
  diagnostics: Diagnostic[];
}

/**
 * Calls a node makes that no edge records. `names` is capped at ingest (in
 * source order); `total` counts every distinct name, so `total > names.length`
 * means the list was cut.
 */
export interface UnresolvedCalls {
  names: string[];
  total: number;
}

/**
 * The unresolved calls ingest recorded on a node (`unresolved_calls`,
 * `unresolved_call_count`; tree-sitter/1.28 on), or undefined when it recorded
 * none. A graph built before then has dangling CALLS edges instead, which
 * `resolveCallList` still reports.
 */
export function unresolvedCallsOf(attrs: unknown): UnresolvedCalls | undefined {
  const a = (attrs ?? {}) as { unresolved_calls?: unknown; unresolved_call_count?: unknown };
  const names = Array.isArray(a.unresolved_calls)
    ? a.unresolved_calls.filter((n): n is string => typeof n === "string" && n.length > 0)
    : [];
  const count = typeof a.unresolved_call_count === "number" ? a.unresolved_call_count : 0;
  const total = Math.max(count, names.length);
  return total > 0 ? { names, total } : undefined;
}

/** `a, b, c` -- or `a, b, c and 4 more` when the list was cut. */
export function unresolvedCallNames(calls: UnresolvedCalls): string {
  const more = calls.total - calls.names.length;
  return calls.names.join(", ") + (more > 0 ? `${calls.names.length > 0 ? " and " : ""}${more} more` : "");
}

/** Facts only `ix explain` renders. */
type ExplainOnlyFact =
  | "downstreamDependents"
  | "downstreamDepth"
  | "callList"
  | "unresolvedCalls"
  | "systemPath"
  | "subsystemName"
  | "moduleName";

/**
 * The facts `ix context` reads. The explain-only ones are absent from the type
 * rather than zeroed, so nothing can render a skipped fact as a real count.
 * `provenance` is the raw `/v1/provenance` response the history length was
 * read from, handed on so the caller does not fetch it a second time.
 */
export type ContextFacts = Omit<EntityFacts, ExplainOnlyFact> & { provenance?: unknown };

const NO_DOWNSTREAM = { tree: [], truncated: false, nodesVisited: 0, maxDepthReached: 0 };

/** Neighbouring files opened one level deep, and how many of each one's members are kept. */
const MAX_NEIGHBOUR_FILES = 5;
const MAX_NEIGHBOUR_MEMBERS = 4;
/** Members of a neighbour whose use is measured before the best are kept. */
const NEIGHBOUR_USE_POOL = 8;

/** Outbound facts kept: enough to navigate by, few enough to leave room for the rest. */
const MAX_IMPORT_REFS = 12;
const MAX_CALLEE_REFS = 4;
/**
 * A class-like target's member callees kept, and the callable members whose
 * outbound calls are read. More than `MAX_CALLEE_REFS`: a class that wires
 * other things together is defined by what it calls.
 */
const MAX_MEMBER_CALLEE_REFS = 8;
const MEMBER_CALLEE_POOL = 20;
/**
 * Callees read per member. Bounds each of the up to `MEMBER_CALLEE_POOL`
 * expands the way `MEMBER_USE_CAP` bounds the usage probes: a generated or
 * dispatch-table method can call hundreds of things, and only the
 * `MAX_MEMBER_CALLEE_REFS` most-called across the members are kept.
 */
const MEMBER_CALLEE_CAP = 50;
/**
 * Members whose outbound calls are read: the callable kinds, and constants,
 * which the parser also makes the source of the calls in their initialisers.
 */
const CALL_SOURCE_KINDS: KindSet = new Set<GraphKind>([...CALLABLE_KINDS, "constant"]);

/** Members probed for usage; the rest keep their structural order after them. */
const MEMBER_USE_POOL = 40;
/** Inbound edges read per member. Enough to rank by; a hub is a hub at 50. */
const MEMBER_USE_CAP = 50;
const MEMBER_USE_CONCURRENCY = 6;
const USE_PREDICATES = ["CALLS", "REFERENCES", "IMPORTS"];

/** Kinds a reader navigates by. Everything else ranks after them. */
const PRIMARY_MEMBER_KINDS: KindSet = new Set<GraphKind>([
  "class", "interface", "function", "method", "type", "enum", "trait", "struct", "object", "module",
]);

function lineOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function toLocation(n: any): EntityLocation {
  const kind = n.kind || "unknown";
  // A file's line span is the whole file, which says nothing a path does not.
  const lines = kind === "file" ? {} : { lineStart: lineOf(n.attrs?.line_start), lineEnd: lineOf(n.attrs?.line_end) };
  return {
    id: n.id,
    name: n.name || n.attrs?.name || "(unnamed)",
    kind,
    path: relativePath(n.provenance?.sourceUri ?? n.provenance?.source_uri),
    ...lines,
  };
}

/**
 * Order members so the ones a reader needs survive the cut.
 *
 * `ix context` shows the first ten members, and the backend returns them in no
 * particular order. On `config.ts` in the Ix repo that dropped
 * `resolveWorkspaceRoot` -- 13 callers, the function the file exists for --
 * while showing `real`, a two-line helper.
 *
 * Usage is measured, not guessed: one bounded inbound expand per member, for at
 * most `MEMBER_USE_POOL` of them, chosen by kind and then by size. Members used
 * from other files rank first, then by total uses; ties keep the structural
 * order, which is itself deterministic.
 */
/** Members a reader navigates by first: declaration kinds, then the big ones.
 * Deterministic, and costs nothing -- unlike the usage ranking, which pays an
 * expand per member and is reserved for the target's own. */
function structuralMemberOrder(members: EntityLocation[]): EntityLocation[] {
  const span = (m: EntityLocation) =>
    m.lineStart !== undefined && m.lineEnd !== undefined ? m.lineEnd - m.lineStart : 0;
  return members
    .map((m, index) => ({ m, index }))
    .sort((a, b) =>
      Number(!PRIMARY_MEMBER_KINDS.has(a.m.kind)) - Number(!PRIMARY_MEMBER_KINDS.has(b.m.kind)) ||
      span(b.m) - span(a.m) ||
      (a.m.name < b.m.name ? -1 : a.m.name > b.m.name ? 1 : 0) ||
      a.index - b.index)
    .map(({ m }) => m);
}

/**
 * What the files around the target define.
 *
 * One `CONTAINS` expand per neighbouring file, for at most
 * `MAX_NEIGHBOUR_FILES` of them, keeping `MAX_NEIGHBOUR_MEMBERS` each in
 * structural order. Bounded on purpose: this is the hop that turns "the answer
 * is in config.ts" into "resolveWorkspaceRoot, config.ts:322".
 */
async function collectNeighbourMembers(
  client: IxClient, neighbours: EntityLocation[], targetId: string,
): Promise<EntityLocation[]> {
  const files = neighbours
    .filter(ref => ref.kind === "file" && ref.id !== targetId)
    .slice(0, MAX_NEIGHBOUR_FILES);
  // Each file ranks its own members, so the files are independent and run
  // together; `found` stays in file order however they finish. The requests
  // they make are bounded by the query client's in-flight cap.
  const found: EntityLocation[][] = await Promise.all(files.map(async (file) => {
    try {
      const result = await client.expand(file.id, { direction: "out", predicates: ["CONTAINS"] });
      const direct = structuralMemberOrder((result.nodes ?? [])
        .filter((n: any) => n?.id && n.id !== file.id)
        .map(toLocation));
      // A class's methods hang off the class, not the file: `api.ts` contains
      // `IxClient`, and `reset`, `resetCode` and `deleteWorkspace` -- three of
      // one task's four answers -- hang off that. One level down, for the
      // leading container only.
      // Type kinds only: a file's nested module is not one more hop.
      const container = direct.find(m => TYPE_KINDS.has(m.kind));
      let nested: EntityLocation[] = [];
      if (container) {
        try {
          const inner = await client.expand(container.id, { direction: "out", predicates: ["CONTAINS"] });
          nested = structuralMemberOrder((inner.nodes ?? [])
            .filter((n: any) => n?.id && n.id !== container.id)
            .map(toLocation));
        } catch {
          nested = [];
        }
      }
      const candidates = [...direct, ...nested].slice(0, NEIGHBOUR_USE_POOL);
      // Ranked by measured use, like the target's own members: by size alone
      // `config.ts` offered `saveConfig` (48 lines, 5 users) ahead of
      // `resolveWorkspaceRoot` (20 lines, 12 users, and the answer).
      return (await rankMembersByUse(client, candidates)).slice(0, MAX_NEIGHBOUR_MEMBERS);
    } catch {
      return [];  // one unreadable neighbour must not lose the others
    }
  }));
  // One member from each file before a second from any: the evidence budget cut
  // the tail, and four members of the first import crowded out every other
  // file's -- including the one holding the answer.
  const interleaved: EntityLocation[] = [];
  for (let rank = 0; rank < MAX_NEIGHBOUR_MEMBERS; rank++) {
    for (const members of found) {
      if (members[rank]) interleaved.push(members[rank]);
    }
  }
  return interleaved;
}

async function rankMembersByUse(client: IxClient, members: EntityLocation[]): Promise<EntityLocation[]> {
  const structural = structuralMemberOrder(members);

  const pool = structural.slice(0, MEMBER_USE_POOL);
  const measured: EntityLocation[] = new Array(pool.length);
  // One count for the whole pool first: a member nothing calls, references or
  // imports has no users -- exactly what its expand would have found -- so
  // only the members something uses are expanded to see who and from where.
  const counts = await degreeCounts(client, pool.map((m) => m.id), { direction: "in", predicates: USE_PREDICATES });
  let next = 0;
  const worker = async () => {
    while (next < pool.length) {
      const index = next++;
      const member = pool[index];
      if (counts.get(member.id) === 0) {
        measured[index] = { ...member, usedBy: 0, usedFromFiles: 0 };
        continue;
      }
      try {
        const result = await client.expand(member.id, {
          direction: "in", predicates: USE_PREDICATES, limit: MEMBER_USE_CAP,
        });
        const users = new Map<string, string | undefined>();
        for (const n of result.nodes ?? []) {
          if (n?.id && n.id !== member.id) users.set(n.id, relativePath(n.provenance?.sourceUri ?? n.provenance?.source_uri));
        }
        const files = new Set([...users.values()].filter((p) => p && p !== member.path));
        // At the cap the count is where the probe stopped, not how many there are.
        const capped = (result.nodes ?? []).length >= MEMBER_USE_CAP || (result.edges ?? []).length >= MEMBER_USE_CAP;
        measured[index] = { ...member, usedBy: users.size, usedFromFiles: files.size, ...(capped ? { usedByCapped: true } : {}) };
      } catch {
        // Unmeasured, not zero: it keeps its structural place below.
        measured[index] = member;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MEMBER_USE_CONCURRENCY, pool.length) }, worker));

  const ranked = measured
    .map((m, index) => ({ m, index }))
    .sort((a, b) =>
      (b.m.usedFromFiles ?? -1) - (a.m.usedFromFiles ?? -1) ||
      (b.m.usedBy ?? -1) - (a.m.usedBy ?? -1) ||
      a.index - b.index)
    .map(({ m }) => m);
  return [...ranked, ...structural.slice(MEMBER_USE_POOL)];
}

function uniqueById(nodes: any[] | undefined): any[] {
  const seen = new Set<string>();
  return (nodes ?? []).filter((n: any) => {
    if (!n?.id || seen.has(n.id)) return false;
    seen.add(n.id);
    return true;
  });
}

function dirOf(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

/**
 * Callers, dependents or callees, most useful first, whatever order the
 * backend returned them in. Keys, in order: not a test; the first from its
 * file before a second from any file; in the target's directory; most edges in
 * this response (how many ways it is tied to the target); then path, name and
 * id, so the order is total.
 */
function rankUsers(nodes: any[], edges: any[] | undefined, targetPath: string | undefined): any[] {
  const degree = new Map<string, number>();
  for (const e of edges ?? []) {
    for (const end of new Set([e?.src, e?.dst])) {
      if (typeof end === "string") degree.set(end, (degree.get(end) ?? 0) + 1);
    }
  }
  const targetDir = dirOf(targetPath);
  const keyed = nodes.map((n: any) => {
    const path = relativePath(n.provenance?.sourceUri ?? n.provenance?.source_uri) ?? "";
    return {
      n, path,
      name: String(n.name || n.attrs?.name || ""),
      test: path ? isTestPath(path) : false,
      sameDir: targetDir !== undefined && path !== "" && dirOf(path) === targetDir,
      degree: degree.get(n.id) ?? 0,
      fileRank: 0,
    };
  });
  type Keyed = (typeof keyed)[number];
  const str = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const within = (a: Keyed, b: Keyed) =>
    Number(b.sameDir) - Number(a.sameDir) || b.degree - a.degree ||
    str(a.path, b.path) || str(a.name, b.name) || str(String(a.n.id), String(b.n.id));
  // Which of its file's entries each one is, best first.
  const perFile = new Map<string, number>();
  for (const k of [...keyed].sort(within)) {
    const rank = perFile.get(k.path) ?? 0;
    k.fileRank = k.path ? rank : 0;
    perFile.set(k.path, rank + 1);
  }
  return keyed
    .sort((a, b) => Number(a.test) - Number(b.test) || a.fileRank - b.fileRank || within(a, b))
    .map((k) => k.n);
}

/**
 * What a class-like target's methods call outside it (#1138).
 *
 * One outbound CALLS expand per callable or constant member, for at most
 * `MEMBER_CALLEE_POOL` of them in structural order (declarations, then the
 * big ones), so it runs alongside the usage ranking rather than after it.
 * Calls that stay inside the target -- to one of its members, or to anything
 * defined within its span -- are dropped. The rest are ranked like callees
 * (`rankUsers`), with the number of members calling one as its degree, and the
 * first `MAX_MEMBER_CALLEE_REFS` kept with the edges that reach them.
 */
async function collectMemberCallees(
  client: IxClient,
  target: { id: string; path?: string; lineStart?: number; lineEnd?: number },
  members: EntityLocation[],
): Promise<{ refs: EntityLocation[]; edges: Array<{ src: string; dst: string; predicate: "CALLS" }> }> {
  const memberIds = new Set(members.map((m) => m.id));
  const pool = structuralMemberOrder(members.filter((m) => CALL_SOURCE_KINDS.has(m.kind))).slice(0, MEMBER_CALLEE_POOL);
  const inside = (n: any): boolean => {
    if (target.lineStart === undefined || target.lineEnd === undefined) return false;
    const path = relativePath(n.provenance?.sourceUri ?? n.provenance?.source_uri);
    const line = lineOf(n.attrs?.line_start);
    return path !== undefined && path === target.path && line !== undefined &&
      line >= target.lineStart && line <= target.lineEnd;
  };
  const found: any[][] = new Array(pool.length);
  let next = 0;
  const worker = async () => {
    while (next < pool.length) {
      const index = next++;
      try {
        const result = await client.expand(pool[index].id, {
          direction: "out", predicates: ["CALLS"], limit: MEMBER_CALLEE_CAP,
        });
        found[index] = uniqueById(result.nodes).filter((n: any) =>
          n.id !== target.id && !memberIds.has(n.id) && !inside(n));
      } catch {
        found[index] = [];  // one unreadable member must not lose the others
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MEMBER_USE_CONCURRENCY, pool.length) }, worker));

  const edges: Array<{ src: string; dst: string; predicate: "CALLS" }> = [];
  const callees = new Map<string, any>();
  pool.forEach((member, index) => {
    for (const n of found[index] ?? []) {
      if (!callees.has(n.id)) callees.set(n.id, n);
      edges.push({ src: member.id, dst: n.id, predicate: "CALLS" });
    }
  });
  const refs: EntityLocation[] = [];
  for (const n of rankUsers([...callees.values()], edges, target.path)) {
    if (refs.length >= MAX_MEMBER_CALLEE_REFS) break;
    const name = n.name || n.attrs?.name || "";
    if (name && !isRawId(name)) refs.push(toLocation(n));
  }
  const kept = new Set(refs.map((r) => r.id));
  const str = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    refs,
    edges: edges.filter((e) => kept.has(e.dst)).sort((a, b) => str(a.src, b.src) || str(a.dst, b.dst)),
  };
}

/** The entity that contains the target, or undefined when it cannot be read. */
async function lookUpContainer(client: IxClient, containerId: string): Promise<EntityLocation | undefined> {
  try {
    const containerDetails = await client.entity(containerId);
    return toLocation(containerDetails.node);
  } catch {
    return undefined; // no container
  }
}

/**
 * How long a backend that does not serve `POST /v1/nodes` is read one entity
 * at a time before the batched read is tried again, so a long-lived `ix mcp`
 * server picks it up after a backend upgrade.
 */
const BATCH_NODES_OFF_TTL_MS = 10 * 60_000;

/**
 * The callees in one `POST /v1/nodes` read (Ix-memory 1.0.33+), by id. Empty
 * when the read is not used: the route is missing (remembered for this backend
 * for `BATCH_NODES_OFF_TTL_MS`), the read fails, or the answer is not the
 * expected shape. A node without a provenance object is left out, so it is
 * read on its own and keeps the path the entity read gives it; so is every
 * id the read does not return (`missing`: no live node behind it).
 *
 * Removable fallback: once MIN_BACKEND_VERSION reaches 1.0.33 (`batchNodes`
 * in client/features.ts) the route-missing branch can go.
 */
async function batchReadCallees(client: IxClient, ids: string[]): Promise<Map<string, any>> {
  const found = new Map<string, any>();
  const endpoint = String(client.endpoint);
  if (ids.length === 0 || featureOff("batchNodes", endpoint)) return found;
  let answer: unknown;
  try {
    answer = await client.nodes(ids, "full");
  } catch (err) {
    if (routeMissing("batchNodes", err)) markFeatureOff("batchNodes", endpoint, BATCH_NODES_OFF_TTL_MS);
    return found;
  }
  const nodes = (answer as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes)) return found;
  for (const n of nodes) {
    if (n === null || typeof n !== "object") continue;
    const node = n as any;
    if (typeof node.id !== "string") continue;
    if (node.provenance === null || typeof node.provenance !== "object") continue;
    if (!found.has(node.id)) found.set(node.id, node);
  }
  return found;
}

/**
 * The target's callees by name, in edge order. Read in one batched read when
 * the backend serves it, and one entity read each for whatever that leaves out
 * (Ix#931); either way each callee is described from the same node. A callee
 * with no usable name, or one that cannot be read, is listed unresolved with a
 * text-search suggestion. `ix explain` and `collectFacts` both use this one.
 */
export async function resolveCallList(client: IxClient, calleeEdges: any[]): Promise<EntityRef[]> {
  const batched = await batchReadCallees(
    client,
    [...new Set(calleeEdges.map((e: any) => e.dst).filter((id: unknown): id is string => typeof id === "string"))],
  );
  return Promise.all(
    calleeEdges.map(async (e: any): Promise<EntityRef> => {
      try {
        const calleeNode = batched.get(e.dst) ?? ((await client.entity(e.dst)).node as any);
        const name = calleeNode.name || calleeNode.attrs?.name || "";
        if (!name || isRawId(name)) {
          return {
            name: name || e.dst,
            kind: calleeNode.kind,
            resolved: false,
            ...suggestedCommand({ action: "text", pattern: e.dst.slice(0, 8), quote: true }),
          };
        }
        return {
          name,
          kind: calleeNode.kind,
          id: e.dst,
          resolved: true,
          path: relativePath(calleeNode.provenance?.source_uri ?? calleeNode.provenance?.sourceUri),
          ...suggestedCommand({ action: "explain", symbol: name, quote: true }),
        };
      } catch {
        return {
          name: e.dst,
          resolved: false,
          diagnostic: "unresolved_call_target",
          ...suggestedCommand({ action: "text", pattern: e.dst.slice(0, 8), quote: true }),
        } as EntityRef;
      }
    }),
  );
}

/**
 * Collect the structural facts about one entity.
 *
 * `scope` exists because the explain-only facts are by far the most expensive.
 * The downstream dependency tree walks up to 100 nodes with five expands each:
 * measured on `ix context config.ts` against the Ix repo's own graph, 230 of
 * the command's 246 HTTP requests and ~6 of its ~10 seconds, for two numbers
 * `ix context` never reads. `"context"` skips that tree, the system path and
 * the per-callee lookups.
 */
export function collectFacts(
  client: IxClient,
  targetId: string,
  targetName: string,
  targetKind: string,
): Promise<EntityFacts>;
export function collectFacts(
  client: IxClient,
  targetId: string,
  targetName: string,
  targetKind: string,
  scope: "context",
): Promise<ContextFacts>;
export async function collectFacts(
  client: IxClient,
  targetId: string,
  targetName: string,
  targetKind: string,
  scope: "explain" | "context" = "explain",
): Promise<EntityFacts | ContextFacts> {
  const diagnostics: Diagnostic[] = [];
  const forExplain = scope === "explain";

  // Run parallel graph queries (including, for explain, a bounded downstream tree)
  const [details, callersResult, calleesResult, importsResult, dependentsResult, importersResult, membersResult, provenance, downstream, hierarchyPath] =
    await Promise.all([
      client.entity(targetId),
      client.expand(targetId, { direction: "in", predicates: ["CALLS"] }),
      client.expand(targetId, { direction: "out", predicates: ["CALLS"] }),
      client.expand(targetId, { direction: "out", predicates: ["IMPORTS"] }),
      client.expand(targetId, { direction: "in", predicates: ["CALLS", "IMPORTS", "REFERENCES"] }),
      client.expand(targetId, { direction: "in", predicates: ["IMPORTS"] }),
      client.expand(targetId, { direction: "out", predicates: ["CONTAINS"] }),
      client.provenance(targetId).catch(() => ({ entityId: targetId, chain: [] })),
      forExplain
        ? buildDependencyTree(client, targetId, { maxDepth: 4, maxNodes: 100 }).catch(() => NO_DOWNSTREAM)
        : Promise.resolve(NO_DOWNSTREAM),
      forExplain ? getSystemPath(client, targetId).catch(() => []) : Promise.resolve([]),
    ]);

  const node = details.node as any;
  const edges = (details.edges ?? []) as any[];

  // Extract path
  const path = relativePath(node.provenance?.source_uri ?? node.provenance?.sourceUri) ?? undefined;

  // Extract container from CONTAINS edge (where this entity is the dst)
  const containsEdge = edges.find(
    (e: any) => e.predicate === "CONTAINS" && e.dst === targetId,
  );

  // Deduplicate dependents by node ID
  const uniqueDependents = uniqueById(dependentsResult.nodes);
  const uniqueCallers = uniqueById(callersResult.nodes);
  const usedByCount = new Set([...uniqueCallers, ...uniqueDependents].map((n: any) => n.id)).size;

  // Named usage examples (up to 3 resolved names from callers/dependents)
  const extractRefs = (nodes: any[], limit: number): EntityLocation[] => {
    const refs: EntityLocation[] = [];
    for (const n of nodes) {
      if (refs.length >= limit) break;
      const name = n.name || n.attrs?.name || "";
      if (name && !isRawId(name)) refs.push(toLocation(n));
    }
    return refs;
  };
  // Ranked before the cut: the backend returns them in id order, which chose
  // the three an agent sees by uuid.
  // `ix context` only: `ix explain` keeps the backend's order, so its prose
  // ("called from X") and JSON are what they were.
  const ranked = (nodes: any[], rankEdges: any[] | undefined) =>
    forExplain ? nodes : rankUsers(nodes, rankEdges, path);
  const topCallerRefs = extractRefs(forExplain ? callersResult.nodes : ranked(uniqueCallers, callersResult.edges), 3);
  const topDependentRefs = extractRefs(ranked(uniqueDependents, dependentsResult.edges), 3);
  // Where the target leads. Self-edges are dropped: a file that imports its own
  // directory index resolves back to itself and says nothing.
  const outward = (nodes: any[], limit: number): EntityLocation[] =>
    extractRefs(nodes.filter((n: any) => n?.id !== targetId), limit);
  // Repository files first. `ingest.ts` imports 26 modules, a third of them
  // packages (`node:os`, `chalk`) that no question is ever answered in, and in
  // graph order they pushed `supported-extensions.ts` -- the answer to "which
  // extensions does the walker use" -- past the cut. An external package is a
  // `module` node; its provenance names the file that imports it, not the
  // package, so the path cannot be used to tell the two apart.
  const importRefs = outward(
    [...importsResult.nodes].sort((a: any, b: any) =>
      Number(a?.kind !== "file") - Number(b?.kind !== "file")),
    MAX_IMPORT_REFS);
  const calleeRefs = outward(
    forExplain ? calleesResult.nodes : ranked(uniqueById(calleesResult.nodes), calleesResult.edges), MAX_CALLEE_REFS);
  // What the walks below fan out from: unranked, so they fetch what they did.
  const walkSeeds = {
    callers: extractRefs(callersResult.nodes, 3),
    dependents: extractRefs(uniqueDependents, 3),
    callees: outward(calleesResult.nodes, MAX_CALLEE_REFS),
  };

  // Build callList from outgoing CALLS edges (reuse logic from explain.ts)
  const calleeEdges = edges.filter(
    (e: any) => e.predicate === "CALLS" && e.src === targetId,
  );

  const targetKindName = node.kind || targetKind;
  const targetLines = targetKindName === "file"
    ? {}
    : { lineStart: lineOf(node.attrs?.line_start), lineEnd: lineOf(node.attrs?.line_end) };
  const memberLocations = membersResult.nodes.map(toLocation);

  // The second round of reads. Each step needs only the first round, not the
  // others, so they run together: this used to be three or four round trips
  // one after another, plus one per neighbouring file.
  const [container, memberRefs, neighbourRefs, callList, memberCallees] = await Promise.all([
    containsEdge ? lookUpContainer(client, containsEdge.src) : Promise.resolve(undefined),
    // Members. `ix context` ranks them by use; `ix explain` keeps graph order.
    forExplain
      ? Promise.resolve(memberLocations)
      : rankMembersByUse(client, memberLocations),
    // One level into the files around the target -- imports first, then the
    // files that import it. `ix explain` describes one entity and does not need
    // it, so it is not paid for there.
    forExplain
      ? Promise.resolve(undefined)
      : collectNeighbourMembers(client, [...importRefs, ...walkSeeds.dependents], targetId),
    forExplain && calleeEdges.length > 0 && calleeEdges.length <= 20
      ? resolveCallList(client, calleeEdges)
      : Promise.resolve(undefined),
    // What a class's methods call: the class node's own CALLS edges are only
    // its class-level calls, if any. `ix context` only, and not for files, whose bundles reach their
    // members' calls through the related-files walk.
    !forExplain && TYPE_KINDS.has(targetKindName)
      ? collectMemberCallees(client, { id: targetId, path, ...targetLines }, memberLocations)
          .catch(() => undefined)
      : Promise.resolve(undefined),
  ]);
  const memberNames = memberRefs.map((m) => m.name);
  const topCallers = topCallerRefs.map((r) => r.name);
  const topDependents = topDependentRefs.map((r) => r.name);

  // Calls with no node behind them. Since tree-sitter/1.28 ingest writes no
  // edge for those and names them on the caller instead; a graph built before
  // then still has them as dangling edges, which the call list finds.
  const unresolvedCalls = unresolvedCallsOf(node.attrs);
  const danglingCallees = callList?.filter((r) => !r.resolved).length ?? 0;
  if (unresolvedCalls || danglingCallees > 0) {
    const parts: string[] = [];
    if (unresolvedCalls) {
      parts.push(`${unresolvedCalls.total} called name(s) have no definition in the graph: ${unresolvedCallNames(unresolvedCalls)}.`);
    }
    if (danglingCallees > 0) parts.push(`${danglingCallees} callee(s) could not be resolved to named entities.`);
    // Only dangling edges means a graph built before tree-sitter/1.28; the next
    // map rebuilds it. llm output prints no notes, so the hint lives here.
    const mapStep = unresolvedCalls ? undefined : hint({ action: "map" });
    if (mapStep) parts.push(`Run \`${mapStep}\` to improve coverage.`);
    diagnostics.push({ code: "unresolved_call_target", message: parts.join(" ") });
  }

  // Detect backend edge-cap truncation (EXPAND_MAX_EDGES) so counts are
  // reported as lower bounds rather than exact totals.
  const callersCapped = expandCapped(callersResult);
  const calleesCapped = expandCapped(calleesResult);
  const dependentsCapped = expandCapped(dependentsResult);
  const importersCapped = expandCapped(importersResult);
  const membersCapped = expandCapped(membersResult);
  if (callersCapped) {
    diagnostics.push({
      code: "results_truncated",
      message: `At least ${callersResult.nodes.length} callers (the server returns at most ${EXPAND_MAX_EDGES} edges).`,
    });
  }
  if (calleesCapped) {
    diagnostics.push({
      code: "results_truncated",
      message: `At least ${calleesResult.nodes.length} callees (the server returns at most ${EXPAND_MAX_EDGES} edges).`,
    });
  }
  if (dependentsCapped && !callersCapped) {
    diagnostics.push({
      code: "results_truncated",
      message: `At least ${uniqueDependents.length} dependents (the server returns at most ${EXPAND_MAX_EDGES} edges).`,
    });
  }
  if (importersCapped) {
    diagnostics.push({
      code: "results_truncated",
      message: `At least ${importersResult.nodes.length} importers (the server returns at most ${EXPAND_MAX_EDGES} edges).`,
    });
  }
  if (membersCapped) {
    diagnostics.push({
      code: "results_truncated",
      message: `At least ${membersResult.nodes.length} members (the server returns at most ${EXPAND_MAX_EDGES} edges).`,
    });
  }

  // Staleness
  let stale = false;
  if (path) {
    try {
      stale = isFileStale(path);
    } catch {
      /* ignore */
    }
  }
  if (stale) {
    diagnostics.push({
      code: "stale_source",
      message: "Results may be stale; file has changed since last ingest.",
    });
  }

  const signature = node.attrs?.signature || node.attrs?.summary || undefined;
  const docstring = node.attrs?.docstring || node.attrs?.description || undefined;
  const history = provenance as any;

  // Extract hierarchy info
  const systemPathMapped = hierarchyPath.length > 0
    ? hierarchyPath.map((n: any) => ({ name: n.name, kind: n.kind }))
    : undefined;
  const subsystemName = hierarchyPath.find((n: any) => n.kind === "subsystem")?.name;
  const moduleName = hierarchyPath.find((n: any) => n.kind === "module")?.name;

  const facts: EntityFacts = {
    id: targetId,
    name: node.name || node.attrs?.name || targetName,
    kind: targetKindName,
    path,
    ...targetLines,
    signature,
    docstring,
    container,
    members: memberNames,
    memberRefs,
    memberCount: membersResult.nodes.length,
    callerCount: callersResult.nodes.length,
    calleeCount: calleesResult.nodes.length,
    dependentCount: uniqueDependents.length,
    importerCount: importersResult.nodes.length,
    ...(callersCapped ? { callersCapped: true } : {}),
    ...(calleesCapped ? { calleesCapped: true } : {}),
    ...(dependentsCapped ? { dependentsCapped: true } : {}),
    ...(importersCapped ? { importersCapped: true } : {}),
    ...(membersCapped ? { membersCapped: true } : {}),
    downstreamDependents: downstream.nodesVisited,
    downstreamDepth: downstream.maxDepthReached,
    topCallers,
    topDependents,
    topCallerRefs,
    topDependentRefs,
    importRefs,
    calleeRefs,
    ...(memberCallees ? { memberCalleeRefs: memberCallees.refs, memberCalls: memberCallees.edges } : {}),
    neighbourRefs,
    introducedRev: node.createdRev ?? node.created_rev,
    historyLength: history?.chain?.length ?? 0,
    callList,
    unresolvedCalls,
    systemPath: systemPathMapped,
    subsystemName,
    moduleName,
    stale,
    diagnostics,
  };
  if (forExplain) return facts;
  const {
    downstreamDependents: _downstreamDependents,
    downstreamDepth: _downstreamDepth,
    callList: _callList,
    unresolvedCalls: _unresolvedCalls,
    systemPath: _systemPath,
    subsystemName: _subsystemName,
    moduleName: _moduleName,
    ...contextFacts
  } = facts;
  return { ...contextFacts, usedByCount, walkSeeds, provenance };
}
