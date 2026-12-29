// Copyright 2026 Ix Infrastructure Inc.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { cochangePartners, type CochangePartner } from "./cochange.js";
import { PROTO_STITCH_PREFIX } from "./stitch-proto.js";
import { repositoryKey } from "./workspace.js";

/**
 * The other repositories a `.proto` file's services reach, and what changes
 * there with them.
 *
 * The stitcher links each repository's declaration of a gRPC service to every
 * other's (stitch-proto.ts). For `ix impact` on a .proto that is the answer to
 * "where else does this change land": the other repository's copy, and --
 * from that repository's own history -- the files that changed with that copy
 * before (cochange.ts): the client wrapper, the store and the service code a
 * new RPC is taken up in, none of which any call or import leads to yet.
 */

export interface RepoPeer {
  /** The service, as the stitcher named it: `proto:<package>.<Service>`. */
  via: string;
  /** The peer's file, as the graph records it (workspace-relative). */
  path: string;
  /** The peer's workspace and checkout, when it is registered on this machine. */
  workspaceId?: string;
  root?: string;
  /** Files changed with the peer's copy in its repository's history. */
  changesWith?: CochangePartner[];
}

interface NodeLike { id: string; kind?: string; name?: string; provenance?: { sourceUri?: string; source_uri?: string } }
interface EdgeLike { src: string; dst: string; attrs?: Record<string, unknown> }
export interface PeerDeps {
  expand(id: string, opts: { direction: string; predicates: string[] }): Promise<{ nodes: NodeLike[]; edges: EdgeLike[] }>;
  /** This machine's registered workspaces (config.yaml). */
  workspaces(): Array<{ workspace_id: string; root_path: string }>;
  /** The id ingest gives a symbol (core-ingestion's symbolNodeId). */
  symbolNodeId(workspaceId: string, path: string, qualifiedKey: string): string;
  /** Co-change partners of a file on disk; cochangePartners unless a test says otherwise. */
  cochange?(file: string, limit: number): Promise<CochangePartner[] | undefined>;
  /** A checkout's repository identity; repositoryKey unless a test says otherwise. */
  repoKey?(root: string): string | undefined;
}

const MAX_SERVICES = 20;

/** The stitched peers of the services among `members` (a .proto file's), each located and with its co-change partners. */
export async function protoPeers(members: NodeLike[], deps: PeerDeps, limit = 10): Promise<RepoPeer[]> {
  const services = members.filter((m) => String(m.kind ?? "").toLowerCase() === "interface").slice(0, MAX_SERVICES);
  if (services.length === 0) return [];
  const expansions = await Promise.all(services.map((s) => deps.expand(s.id, { direction: "both", predicates: ["IMPORTS"] })
    .then((r) => ({ s, r }), () => undefined)));
  const peers = new Map<string, { node: NodeLike; via: string }>();
  for (const e of expansions) {
    if (!e) continue;
    const byId = new Map(e.r.nodes.map((n) => [n.id, n]));
    for (const edge of e.r.edges) {
      const via = String(edge.attrs?.pkg ?? "");
      if (edge.attrs?.stitched !== true || !via.startsWith(PROTO_STITCH_PREFIX)) continue;
      const other = edge.src === e.s.id ? edge.dst : edge.dst === e.s.id ? edge.src : undefined;
      const node = other ? byId.get(other) : undefined;
      if (node && !peers.has(node.id)) peers.set(node.id, { node, via });
    }
  }
  const workspaces = deps.workspaces();
  // Ids are derived from (workspace, path, name): the workspace whose id
  // reproduces a node's is the one that ingested it.
  const locate = (node: NodeLike) => {
    const path = node.provenance?.sourceUri ?? node.provenance?.source_uri;
    return path && node.name ? workspaces.find((w) => deps.symbolNodeId(w.workspace_id, path, node.name!) === node.id) : undefined;
  };
  // Another checkout of this same repository (a worktree, a clone) declares
  // the same services and, on a backend that ignores the stitch's repoKey, is
  // linked like a peer. It is not another repository: leave it out.
  const repoKey = deps.repoKey ?? repositoryKey;
  const ownKeys = new Set(services.map(locate).flatMap((w) => {
    const key = w ? repoKey(w.root_path) : undefined;
    return key ? [key] : [];
  }));
  const cochange = deps.cochange ?? (async (file: string, n: number) => (await cochangePartners(file, { limit: n }))?.partners);
  const out = await Promise.all([...peers.values()].map(async ({ node, via }): Promise<RepoPeer | undefined> => {
    const path = node.provenance?.sourceUri ?? node.provenance?.source_uri;
    if (!path || !node.name) return undefined;
    const ws = locate(node);
    if (!ws) return { via, path };
    const key = ownKeys.size > 0 ? repoKey(ws.root_path) : undefined;
    if (key && ownKeys.has(key)) return undefined;
    const file = join(ws.root_path, path);
    const changesWith = existsSync(file) ? await cochange(file, limit) : undefined;
    return { via, path, workspaceId: ws.workspace_id, root: ws.root_path, ...(changesWith && changesWith.length > 0 ? { changesWith } : {}) };
  }));
  return out.filter((p): p is RepoPeer => p !== undefined).sort((a, b) => a.via.localeCompare(b.via) || a.path.localeCompare(b.path));
}
