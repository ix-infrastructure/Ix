// Copyright 2026 Ix Infrastructure Inc.

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { IxClient } from "../api.js";

let server: http.Server | undefined;

afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

/** A backend that records each /v1/expand body and answers with no neighbours. */
async function recordingBackend(): Promise<{ endpoint: string; bodies: Record<string, unknown>[] }> {
  const bodies: Record<string, unknown>[] = [];
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(JSON.parse(raw || "{}"));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ nodes: [], edges: [] }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { endpoint: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, bodies };
}

describe("IxClient.expand lean", () => {
  it("asks the server to skip the induced edges and the file projection", async () => {
    const { endpoint, bodies } = await recordingBackend();
    await new IxClient(endpoint).expand("n1", { direction: "in", predicates: ["CALLS"], lean: true });
    expect(bodies[0]).toMatchObject({ nodeId: "n1", direction: "in", predicates: ["CALLS"], hops: 1, induced: false, projection: false });
  });

  it("sends the body it always did without it", async () => {
    const { endpoint, bodies } = await recordingBackend();
    await new IxClient(endpoint).expand("n1", { direction: "in" });
    expect(bodies[0]).not.toHaveProperty("induced");
    expect(bodies[0]).not.toHaveProperty("projection");
  });
});
