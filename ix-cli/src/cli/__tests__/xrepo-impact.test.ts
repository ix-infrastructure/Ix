// Copyright 2026 Ix Infrastructure Inc.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { protoPeers, type PeerDeps } from "../xrepo-impact.js";

describe("protoPeers", () => {
  const root = mkdtempSync(join(tmpdir(), "ix-peer-"));
  mkdirSync(join(root, "shared/proto"), { recursive: true });
  writeFileSync(join(root, "shared/proto/graphstore.proto"), "service GraphWriter {}\n");
  const id = (ws: string, path: string, name: string) => `${ws}:${path}:${name}`;
  const deps = (edges: PeerDeps["expand"]): PeerDeps => ({
    expand: edges,
    workspaces: () => [{ workspace_id: "other", root_path: "/nowhere" }, { workspace_id: "svc-b", root_path: root }],
    symbolNodeId: id,
    cochange: async () => [{ path: "src/ServiceClient.scala", commits: 5, score: 1 }],
  });
  const peer = { id: id("svc-b", "shared/proto/graphstore.proto", "GraphWriter"), kind: "interface", name: "GraphWriter",
    provenance: { sourceUri: "shared/proto/graphstore.proto" } };
  const unknown = { id: "x", kind: "interface", name: "GraphWriter", provenance: { sourceUri: "proto/gw.proto" } };

  it("finds each stitched copy of a service, its checkout and what changes with it there", async () => {
    const r = await protoPeers([{ id: "svc", kind: "interface", name: "GraphWriter" }, { id: "msg", kind: "class", name: "Req" }], deps(async (sid) => ({
      nodes: [peer, unknown, { id: "plain", kind: "file", name: "x.ts" }],
      edges: [
        { src: sid, dst: peer.id, attrs: { stitched: true, pkg: "proto:ix.gs.v1.GraphWriter" } },
        { src: unknown.id, dst: sid, attrs: { stitched: true, pkg: "proto:ix.gs.v1.GraphWriter" } },
        { src: "plain", dst: sid, attrs: { stitched: true, pkg: "left-pad" } },
        { src: "plain", dst: sid, attrs: {} },
      ],
    })));
    expect(r).toEqual([
      { via: "proto:ix.gs.v1.GraphWriter", path: "proto/gw.proto" },
      { via: "proto:ix.gs.v1.GraphWriter", path: "shared/proto/graphstore.proto", workspaceId: "svc-b", root,
        changesWith: [{ path: "src/ServiceClient.scala", commits: 5, score: 1 }] },
    ]);
  });

  it("asks nothing for a file without services, and survives a failed expand", async () => {
    let asked = 0;
    expect(await protoPeers([{ id: "m", kind: "class" }], deps(async () => { asked++; return { nodes: [], edges: [] }; }))).toEqual([]);
    expect(asked).toBe(0);
    expect(await protoPeers([{ id: "s", kind: "interface" }], deps(async () => { throw new Error("down"); }))).toEqual([]);
  });

  it("leaves out another checkout of the same repository", async () => {
    // A worktree of svc-b declares the same services as svc-b; an older backend
    // stitches the two. Same root commits: not another repository.
    const own = { id: id("wt", "shared/proto/graphstore.proto", "GraphWriter"), kind: "interface", name: "GraphWriter",
      provenance: { sourceUri: "shared/proto/graphstore.proto" } };
    const withKeys = (keys: Record<string, string>): PeerDeps => ({
      ...deps(async (sid) => ({ nodes: [peer], edges: [{ src: sid, dst: peer.id, attrs: { stitched: true, pkg: "proto:ix.gs.v1.GraphWriter" } }] })),
      workspaces: () => [{ workspace_id: "wt", root_path: "/wt" }, { workspace_id: "svc-b", root_path: root }],
      repoKey: (r) => keys[r],
    });
    expect(await protoPeers([own], withKeys({ "/wt": "k1", [root]: "k1" }))).toEqual([]);
    expect((await protoPeers([own], withKeys({ "/wt": "k1", [root]: "k2" }))).map((p) => p.workspaceId)).toEqual(["svc-b"]);
    // Unknown identity on either side: listed, as before.
    expect((await protoPeers([own], withKeys({ [root]: "k1" }))).map((p) => p.workspaceId)).toEqual(["svc-b"]);
  });
});
