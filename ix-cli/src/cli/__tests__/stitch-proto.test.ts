// Copyright 2026 Ix Infrastructure Inc.

import { describe, expect, it } from "vitest";
import { protoServices } from "../stitch-proto.js";

describe("protoServices", () => {
  const file = (filePath: string, pkg: string | undefined, services: string[]) => ({
    filePath,
    entities: [
      ...(pkg ? [{ name: pkg, kind: "module" }] : []),
      ...services.map((name) => ({ name, kind: "interface" })),
      { name: "Req", kind: "class" },
      { name: "Nested", kind: "interface", container: "Outer" },
    ],
  });

  it("names each top-level service by package and name", () => {
    expect(protoServices(file("go/proto/graphstore.write.proto", "ix.graphstore.v1", ["GraphWriter", "GraphAdmin"])).map((s) => s.name))
      .toEqual(["proto:ix.graphstore.v1.GraphWriter", "proto:ix.graphstore.v1.GraphAdmin"]);
  });

  it("registers nothing without a package, for shared infrastructure packages, or outside .proto files", () => {
    expect(protoServices(file("a.proto", undefined, ["Svc"]))).toEqual([]);
    expect(protoServices(file("health.proto", "grpc.health.v1", ["Health"]))).toEqual([]);
    expect(protoServices(file("api.proto", "google.api", ["Svc"]))).toEqual([]);
    expect(protoServices(file("svc.ts", "ix.v1", ["Svc"]))).toEqual([]);
  });
});
