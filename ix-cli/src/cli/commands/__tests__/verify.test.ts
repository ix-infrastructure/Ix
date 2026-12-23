// Copyright 2026 Ix Infrastructure Inc.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FakeBackend } from "../../__tests__/helpers/fake-backend.js";
import { runInProcess } from "../../__tests__/helpers/run-command.js";
import { loadIngestionModules } from "../ingestion-loader.js";
import { saveIngestBaseline } from "../../ingest-baseline.js";
import { verifyRecordPath } from "../../config.js";

/**
 * CL-24A: `ix verify` end to end, through `runInProcess`, against the shared
 * `FakeBackend` holding what the parser would have committed. Every verdict
 * exits 0; only a usage error or an unreachable backend exits 1, the way
 * `ix status` does.
 */

let backend: FakeBackend;
let home: string;
let repo: string;
let savedHome: string | undefined;

beforeEach(async () => {
  backend = new FakeBackend({ semantics: "head" });
  await backend.start();
  // realpathSync.native, as ingest canonicalizes its root: plain realpathSync
  // keeps a Windows 8.3 name (RUNNER~1) that `ix verify` expands.
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "ix-verify-cmd-")));
  repo = join(home, "repo");
  mkdirSync(repo);
  savedHome = process.env.IX_HOME;
  process.env.IX_HOME = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.IX_HOME;
  else process.env.IX_HOME = savedHome;
  await backend.stop();
  expect(backend.unknownPaths, "endpoints the fake does not implement").toEqual([]);
  rmSync(home, { recursive: true, force: true });
});

const sha = (s: string) => createHash("sha256").update(Buffer.from(s)).digest("hex");

/**
 * A mapped one-file workspace: the parser's own patch for it, committed to the
 * backend through `/v1/patch`, and the baseline `ix map` leaves.
 * `dropFunction` commits it without the function node (a graph that lost one);
 * `staleHash` records an older source hash than the file on disk.
 */
async function mapped(opts: { dropFunction?: boolean; staleHash?: boolean } = {}): Promise<void> {
  writeFileSync(join(home, "config.yaml"),
    `endpoint: ${backend.url}\nformat: text\nworkspaces:\n  - workspace_id: "ws1"\n    workspace_name: repo\n    root_path: ${repo}\n    default: true\n`);
  const src = "export function greet() { return 'hi'; }\n";
  writeFileSync(join(repo, "a.ts"), src);
  const [{ parseFile }, { buildPatchWithResolution, extractorName }] = await loadIngestionModules();
  const build = buildPatchWithResolution as (...a: unknown[]) => {
    source: { sourceHash?: string }; ops: Array<Record<string, unknown>>;
  };
  const patch = build(parseFile("a.ts", src), sha(src), "ws1", [], undefined, undefined);
  if (opts.staleHash) patch.source.sourceHash = "older";
  if (opts.dropFunction) patch.ops = patch.ops.filter((o) => !(o.type === "UpsertNode" && o.kind === "function"));
  const res = await fetch(`${backend.url}/v1/patch`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
  });
  expect(res.status).toBe(200);
  saveIngestBaseline(repo, new Map([[join(repo, "a.ts"), 1]]), 3, new Date(), new Map(), extractorName());
}

const verify = (...args: string[]) =>
  runInProcess(["verify", ...args], { endpoint: backend.url!, cwd: repo, env: { IX_HOME: home } });

/**
 * A raw backend that accepts a connection and closes it without answering.
 * `dropFromFirst: false` answers verify's first read (`POST /v1/source-hashes`)
 * with an empty array, then destroys every later socket — the drop that lands
 * once stats or the per-file fan-out has started. `dropFromFirst: true`
 * destroys on the very first request too — the still-booting container / dead
 * port-forward shape, which must stay `backend_unreachable`.
 */
function droppingBackend(dropFromFirst: boolean, firstStatus?: number): Promise<{ port: number; close: () => Promise<void> }> {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    const call = calls++;
    if (!dropFromFirst && call === 0) {
      // An error status is still an answer: the backend is up (older route
      // absent / 5xx). Callers that arm "backend up" on any non-unreachable
      // error must treat this like a successful first read.
      if (firstStatus) {
        res.writeHead(firstStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "boom" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
      return;
    }
    setTimeout(() => {
      try {
        res.socket?.destroy();
      } catch {
        // The socket may already be gone; the rejection is what we drive.
      }
    }, 50);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}

const dropVerify = (port: number, args: string[]) =>
  runInProcess(["verify", ...args], { endpoint: `http://127.0.0.1:${port}`, cwd: repo, env: { IX_HOME: home } });

describe("ix verify output", () => {
  it("clean: one llm record, exit 0", async () => {
    await mapped();
    const { stdout, exitCode } = await verify("--format", "llm");
    expect(stdout).toMatch(/^verify graph=clean files=1 clean=1 stale=0 diverged=0 unverified=0$/m);
    expect(stdout).not.toMatch(/^file /m);
    expect(exitCode).toBe(0);
  });

  it("stale: the file is listed, the graph is stale -- not diverged, not clean", async () => {
    await mapped({ staleHash: true });
    const { stdout, exitCode } = await verify("--format", "llm");
    expect(stdout).toMatch(/^verify graph=stale files=1 clean=0 stale=1 diverged=0 unverified=0 fix="ix map"$/m);
    expect(stdout).toMatch(/^file path=a\.ts state=stale/m);
    expect(exitCode).toBe(0);
  });

  it("diverged: llm, json and text all name the fix, exit 0", async () => {
    await mapped({ dropFunction: true });
    const llm = await verify("--format", "llm");
    expect(llm.stdout).toMatch(/^verify graph=diverged files=1 clean=0 stale=0 diverged=1 unverified=0 fix="ix reset --workspace --yes --ingest"$/m);
    expect(llm.stdout).toMatch(/^file path=a\.ts state=diverged missing=1 extra=0 changed=0$/m);
    expect(llm.exitCode).toBe(0);

    const json = await verify("--format", "json");
    const parsed = JSON.parse(json.stdout);
    expect(parsed).toMatchObject({ graph: "diverged", counts: { diverged: 1 }, fix: "ix reset --workspace --yes --ingest" });
    expect(parsed.files[0].missing[0]).toMatchObject({ kind: "function", name: "greet" });
    expect(json.exitCode).toBe(0);

    const text = await verify();
    expect(text.stdout).toMatch(/Graph:?\s+diverged/);
    expect(text.stdout).toMatch(/ix reset --workspace --yes --ingest/);
    expect(text.stdout).toMatch(/edges are not compared/);
    expect(text.exitCode).toBe(0);
  });

  it("unverified/not_mapped with no workspace, exit 0", async () => {
    const { stdout, exitCode } = await verify("--format", "llm");
    expect(stdout).toMatch(/^verify graph=unverified reason=not_mapped files=0 .*fix="ix map"/m);
    expect(exitCode).toBe(0);
  });

  it("says the same with and without the by-file read", async () => {
    await mapped({ dropFunction: true });
    const withRoute = await verify("--format", "llm");
    expect(withRoute.stdout).toMatch(/^verify graph=diverged/m);
    expect(backend.nodesByFileReads).toBe(1);
    backend.serveNodesByFile = false;
    const without = await verify("--format", "llm");
    expect(backend.nodesByFileReads).toBe(2);
    // The time of the run is the only thing that may differ.
    const timeless = (s: string) => s.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME");
    expect(timeless(without.stdout)).toBe(timeless(withRoute.stdout));
    expect(without.stderr).toBe(withRoute.stderr);
    expect(without.exitCode).toBe(withRoute.exitCode);
  });

  it("a 404 or 500 on /v1/list makes the file unverified, not a crash", async () => {
    // The per-kind lists are what a backend without the by-file read gets.
    backend.serveNodesByFile = false;
    await mapped();
    for (const status of [404, 500]) {
      backend.failList = status;
      const { stdout, exitCode } = await verify("--format", "llm");
      expect(stdout).toMatch(/^file path=a\.ts state=unverified reason=list_failed/m);
      expect(exitCode).toBe(0);
    }
  });

  it("writes the record ix status reads", async () => {
    await mapped({ dropFunction: true });
    await verify("--format", "llm");
    expect(JSON.parse(readFileSync(verifyRecordPath(repo), "utf-8"))).toMatchObject({ graph: "diverged", diverged: 1 });
  });
});

describe("ix verify roots and the record", () => {
  it("a named path does not replace the record ix status reads", async () => {
    await mapped({ dropFunction: true });
    await verify("a.ts", "--format", "llm");
    expect(existsSync(verifyRecordPath(repo))).toBe(false);
  });

  it("a deleted file named through a symlinked path is stale, not outside the workspace", async () => {
    await mapped();
    rmSync(join(repo, "a.ts"));
    // macOS's /tmp and /var are such links. realpath cannot resolve a path
    // that no longer exists, so its existing parent has to be resolved instead.
    const link = join(home, "link");
    symlinkSync(repo, link, "junction");
    expect((await verify(join(link, "a.ts"), "--format", "llm")).stdout)
      .toMatch(/^file path=a\.ts state=stale reason=missing_on_disk/m);
  });

  it("--root . and --root with a trailing slash find the mapped workspace", async () => {
    await mapped();
    for (const root of [".", `${repo}/`]) {
      expect((await verify("--root", root, "--format", "llm")).stdout).toMatch(/^verify graph=clean files=1 clean=1/m);
    }
  });
});

describe("ix verify errors", () => {
  it("--sample 0 and --sample abc are usage errors: exit 1, the message, no stack trace", async () => {
    for (const bad of ["0", "abc"]) {
      const { stdout, stderr, exitCode } = await verify("--sample", bad);
      expect(exitCode).toBe(1);
      expect(stdout + stderr).toMatch(/--sample/);
      expect(stdout + stderr).not.toMatch(/at .*verify\.ts/);
    }
    const llm = await verify("--sample", "0", "--format", "llm");
    expect(llm.exitCode).toBe(1);
    expect(llm.stdout).toMatch(/^error code=usage_error message=.*--sample/m);
  });

  it("an unreachable backend gives the uniform llm error record and exit 1, like status", async () => {
    await mapped();
    // A port nothing listens on (port 1 is one fetch refuses to dial at all).
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as { port: number }).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const { stdout, exitCode } = await runInProcess(["verify", "--format", "llm"], {
      endpoint: `http://127.0.0.1:${port}`, cwd: repo, env: { IX_HOME: home },
    });
    expect(exitCode).toBe(1);
    expect(stdout).toMatch(/^error code=backend_unreachable message=/m);
  });

  it("a socket drop on the FIRST request stays backend_unreachable, not dropped (Ix#1216 review)", async () => {
    await mapped();
    // Every request is destroyed before answering, so the very first read
    // (`/v1/source-hashes`) never succeeds. This is the container-still-booting
    // / dead port-forward shape: the user must be told to start the backend,
    // not to shrink --sample.
    const drop = await droppingBackend(true);
    try {
      const { stdout, stderr, exitCode } = await dropVerify(drop.port, ["--format", "llm"]);
      expect(exitCode).toBe(1);
      expect(stdout).toMatch(/^error code=backend_unreachable message=/m);
      expect(stdout).not.toMatch(/backend_connection_dropped/);
      expect(stdout + stderr).toMatch(/not reachable|Check your network|docker start/i);
    } finally {
      await drop.close();
    }
  });

  it("a socket drop AFTER the first read succeeded is backend_connection_dropped (Ix#1216)", async () => {
    await mapped();
    // The first read is answered; a later one (stats or the fan-out) is dropped.
    // Under verify's thousands of fan-out reads this is the busy/overload
    // signature: undici rejects with `fetch failed` wrapping UND_ERR_SOCKET.
    const drop = await droppingBackend(false);
    try {
      const { stdout, stderr, exitCode } = await dropVerify(drop.port, ["--format", "llm"]);
      expect(exitCode).toBe(1);
      expect(stdout).toMatch(/^error code=backend_connection_dropped message=/m);
      expect(stdout).not.toMatch(/backend_unreachable/);
      // The endpoint is correct and the backend is dropping an in-flight load,
      // so the "check your network/endpoint" diagnosis must not appear.
      expect(stdout + stderr).not.toMatch(/Check your network/);
    } finally {
      await drop.close();
    }
  });

  it("an error status on the first read still arms dropped classification for a later drop (Ix#1231 optional)", async () => {
    await mapped();
    // The first read (`/v1/source-hashes`) is answered with 500 (an older
    // backend without the route, or a 5xx). The transport reached the backend,
    // so the "backend is up" flag must arm from the non-unreachable catch too;
    // the later socket destroy is then an in-flight drop, not a dead backend.
    const drop = await droppingBackend(false, 500);
    try {
      const { stdout, exitCode } = await dropVerify(drop.port, ["--format", "llm"]);
      expect(exitCode).toBe(1);
      expect(stdout).toMatch(/^error code=backend_connection_dropped message=/m);
      expect(stdout).not.toMatch(/backend_unreachable/);
    } finally {
      await drop.close();
    }
  });

  it("a post-first-read socket drop also gets the honest json record (Ix#1216)", async () => {
    await mapped();
    const drop = await droppingBackend(false);
    try {
      const { stdout, exitCode } = await dropVerify(drop.port, ["--format", "json"]);
      expect(exitCode).toBe(1);
      const record = JSON.parse(stdout.trim().split("\n").find((line) => line.startsWith("{")) ?? "{}");
      expect(record.error).toBe("backend_connection_dropped");
      expect(record.message).toMatch(/busy|dropped|timed out|in flight/i);
      expect(record.next).toMatch(/--sample|retry|status|doctor/i);
    } finally {
      await drop.close();
    }
  });
});
