// Copyright 2026 Ix Infrastructure Inc.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The real `gatherAround` runs over a mocked backend.
vi.mock("../resolve.js", async (orig) => ({
  ...(await orig<typeof import("../resolve.js")>()),
  ensureReadScope: vi.fn(async () => undefined),
  activeReadScope: () => ({ workspaceId: "ws-test" }),
}));

import { MAX_STOP_BLOCKS, runStopHook, stopAnswerWithin, stopMode } from "../hook/claude-stop.js";
import { runPostEditHook, type EntryDeps } from "../hook/entry.js";
import { fingerprint, gitDiffHead, loadState, saveState, statePath } from "../hook/session.js";
import { claudeCodeAdapter } from "../hook/hosts/claude.js";
import { cursorAdapter } from "../hook/hosts/cursor.js";
import { geminiCliAdapter } from "../hook/hosts/gemini.js";
import { estimateTokens, gatherAround, type AroundRequest, type AroundResult, type AroundSymbol } from "../around.js";

const LIB = [
  "export function alpha(x) {", //  1
  "  return x + 1;", //              2
  "}", //                            3
  "", //                             4
  "export function beta(y) {", //   5
  "  return y * 2;", //              6
  "}", //                            7
  "", //                             8
  "export function gamma() {", //   9
  "  return beta(0);", //           10
  "}", //                           11
].join("\n");
const APP = ["import { beta } from \"./lib.js\";", "export function run() {", "  return beta(1);", "}"].join("\n");
const FAR = ["import * as lib from \"./lib.js\";", "export function far() {", "  return lib.beta(2);", "}"].join("\n");
const COLOR = ["export enum Color {", "  Red,", "  Green,", "}"].join("\n");
const PAINT = ["import { Color } from \"./color.js\";", "export const c = Color.Red;"].join("\n");
const SIGNATURE = LIB.replace("export function beta(y) {", "export function beta(y, z) {");

const node = (id: string, kind: string, name: string, path: string, lines?: [number, number]) => ({
  id, kind, name, provenance: { sourceUri: path }, attrs: lines ? { line_start: lines[0], line_end: lines[1] } : {},
});
const call = (src: string, dst: string, attrs: Record<string, unknown> = {}) => ({ src, dst, predicate: "CALLS", attrs });

/** The graph as of the base commit: who calls `beta` and references `Color`, and how sure it is. */
function backend() {
  const files: Record<string, any> = {
    "src/lib.js": node("f-lib", "file", "lib.js", "src/lib.js"),
    "src/color.ts": node("f-color", "file", "color.ts", "src/color.ts"),
  };
  const defs: Record<string, any[]> = {
    "f-lib": [
      node("d-alpha", "function", "alpha", "src/lib.js", [1, 3]),
      node("d-beta", "function", "beta", "src/lib.js", [5, 7]),
      node("d-gamma", "function", "gamma", "src/lib.js", [9, 11]),
    ],
    "f-color": [node("d-color", "enum", "Color", "src/color.ts", [1, 4])],
  };
  const callersOf: Record<string, { nodes: any[]; edges: any[] }> = {
    "d-beta": {
      nodes: [
        node("d-run", "function", "run", "src/app.js", [2, 4]),
        node("d-far", "function", "far", "src/far.js", [2, 4]),
        node("d-gamma", "function", "gamma", "src/lib.js", [9, 11]),
      ],
      edges: [
        call("d-run", "d-beta", { confidence: 0.95, tier: "import" }),
        call("d-far", "d-beta", { confidence: 0.5, tier: "global" }),
        call("d-gamma", "d-beta"),
      ],
    },
    "d-color": {
      nodes: [node("d-c", "variable", "c", "src/paint.ts", [2, 2])],
      edges: [{ src: "d-c", dst: "d-color", predicate: "REFERENCES", attrs: { confidence: 0.95, tier: "type" } }],
    },
  };
  const importers: Record<string, any[]> = {
    "f-lib": [node("f-app", "file", "app.js", "src/app.js"), node("f-far", "file", "far.js", "src/far.js")],
    "f-color": [node("f-paint", "file", "paint.ts", "src/paint.ts")],
  };
  return {
    endpoint: "http://mock",
    search: vi.fn(async (_q: string, opts: any) => (files[opts?.scope] ? [files[opts.scope]] : [])),
    workspaceSystem: vi.fn(async () => ({ systemId: null })),
    currentRevision: vi.fn(async () => ({ rev: 1 })),
    stats: vi.fn(async () => ({})),
    expand: vi.fn(async (id: string, opts: any) => {
      const preds = (opts?.predicates ?? []).join(",");
      if (preds === "CONTAINS") {
        return { nodes: defs[id] ?? [], edges: (defs[id] ?? []).map((d) => ({ src: id, dst: d.id, predicate: "CONTAINS" })) };
      }
      if (preds === "IMPORTS") return { nodes: importers[id] ?? [], edges: [] };
      if (preds === "CALLS,REFERENCES") return callersOf[id] ?? { nodes: [], edges: [] };
      return { nodes: [], edges: [] };
    }),
  };
}

let repo: string;
let stateDir: string;

function git(...args: string[]): void {
  execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
}

const savedHealth = process.env.IX_GRAPH_HEALTH;
beforeAll(() => { process.env.IX_GRAPH_HEALTH = "0"; });
afterAll(() => { if (savedHealth === undefined) delete process.env.IX_GRAPH_HEALTH; else process.env.IX_GRAPH_HEALTH = savedHealth; });

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "ix-stop-repo-"));
  stateDir = mkdtempSync(join(tmpdir(), "ix-stop-state-"));
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/lib.js"), LIB);
  writeFileSync(join(repo, "src/app.js"), APP);
  writeFileSync(join(repo, "src/far.js"), FAR);
  writeFileSync(join(repo, "src/color.ts"), COLOR);
  writeFileSync(join(repo, "src/paint.ts"), PAINT);
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

const stopPayload = (session = "s1", active = false): string => JSON.stringify({
  session_id: session, hook_event_name: "Stop", cwd: repo, stop_hook_active: active,
});
const real = (over: Partial<EntryDeps> = {}): EntryDeps => ({
  gather: (req) => gatherAround(backend() as any, req), chdir: () => {}, workspaceRoot: () => repo, ...over,
});
const write = (file: string, text: string) => writeFileSync(join(repo, file), text);
const envOf = (extra: Record<string, string> = {}) => ({ env: { IX_HOOK_STATE_DIR: stateDir, ...extra } });
const stop = (extra: Record<string, string> = {}, session = "s1", d: EntryDeps = real(), active = false) =>
  runStopHook(stopPayload(session, active), envOf(extra), d);
const reason = (out: string | undefined) => JSON.parse(out!).reason as string;
const stateOf = (session = "s1") => loadState(statePath(session, repo, { IX_HOOK_STATE_DIR: stateDir }));
const logged = (file: string) => readFileSync(file, "utf-8").trim().split("\n").map((l) => JSON.parse(l));

const BETA_BLOCK = [
  "Ix: before you finish, 2 call sites may still use the old form of what you changed:",
  "Ix: you changed the signature of `beta` (src/lib.js:5).",
  "  was: export function beta(y)",
  "  now: export function beta(y, z)",
  "2 callers still use the old signature:",
  "  src/app.js:3 return beta(1);",
  "  src/lib.js:10 return beta(0);",
  "If these are intended, say so and stop.",
].join("\n");

describe("ix hook claude-stop: blocking on unresolved interface changes", () => {
  it("prints exactly Claude Code's Stop block for an unresolved signature change", async () => {
    write("src/lib.js", SIGNATURE);
    const out = await stop();
    expect(out).toBe(JSON.stringify({ decision: "block", reason: BETA_BLOCK }));
    expect(Object.keys(JSON.parse(out!))).toEqual(["decision", "reason"]);
    expect(stateOf().stop?.blocks).toBe(1);
  });

  it("raises the same unresolved set once", async () => {
    write("src/lib.js", SIGNATURE);
    expect(await stop()).toBeDefined();
    expect(await stop()).toBeUndefined();
    expect(stateOf().stop?.blocks).toBe(1);
  });

  it("prints nothing once the agent has updated every call site", async () => {
    write("src/lib.js", SIGNATURE.replace("  return beta(0);", "  return beta(0, 1);"));
    write("src/app.js", APP.replace("  return beta(1);", "  return beta(1, 2);"));
    expect(await stop()).toBeUndefined();
    expect(stateOf().stop).toBeUndefined();
  });

  it("blocks at most twice a session, even on a new unresolved set", async () => {
    write("src/lib.js", SIGNATURE);
    expect(await stop()).toBeDefined();
    write("src/color.ts", COLOR.replace("  Green,", "  Green,\n  Blue,"));
    expect(reason(await stop())).toMatch(/declarations of `Color`/);
    expect(stateOf().stop?.blocks).toBe(MAX_STOP_BLOCKS);
    // A third, different set: the agent has been told twice, let it stop.
    write("src/app.js", APP.replace("  return beta(1);", "  return beta(1, 2);"));
    expect(await stop()).toBeUndefined();
    expect(stateOf().stop?.blocks).toBe(2);
    // Another session starts afresh.
    expect(await stop({}, "s2")).toBeDefined();
  });

  it("lists a removed name's call sites that still say it", async () => {
    write("src/lib.js", LIB.replace("export function beta(y) {", "export function aim(y) {").replace("  return beta(0);", "  return aim(0);"));
    expect(reason(await stop())).toBe([
      "Ix: before you finish, 1 call site may still use the old form of what you changed:",
      "Ix: you removed `beta` (was src/lib.js:5); 1 call site still uses it:",
      "  src/app.js:3 return beta(1);",
      "If these are intended, say so and stop.",
    ].join("\n"));
  });

  it("is silent for a body-only edit, and leaves below-bar callers out", async () => {
    write("src/lib.js", LIB.replace("  return y * 2;", "  return y * 3;"));
    expect(await stop()).toBeUndefined();
    write("src/lib.js", SIGNATURE);
    expect(reason(await stop())).not.toMatch(/far\.js/); // a 0.5 `global` edge
    expect(reason(await stop({ IX_HOOK_MIN_CONFIDENCE: "0.4" }, "s2"))).toMatch(/src\/far\.js:3/);
  });
});

describe("ix hook claude-stop: when it stays silent", () => {
  it("prints nothing when stop_hook_active is true", async () => {
    write("src/lib.js", SIGNATURE);
    const calls: AroundRequest[] = [];
    const d = real({ gather: (req) => { calls.push(req); return gatherAround(backend() as any, req); } });
    expect(await stop({}, "s1", d, true)).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(stateOf().stop).toBeUndefined();
  });

  it("prints nothing for an empty diff, without loading the graph code", async () => {
    const log = join(stateDir, "hook.log");
    const calls: AroundRequest[] = [];
    const d = real({ gather: (req) => { calls.push(req); return gatherAround(backend() as any, req); } });
    expect(await stop({ IX_HOOK_LOG: log }, "s1", d)).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(logged(log)[0]).toMatchObject({ hook: "claude-stop", path: "no_changes" });
    expect(logged(log)[0].symbols).toBeUndefined();
  });

  it("prints nothing outside git", async () => {
    write("src/lib.js", SIGNATURE);
    expect(await stop({}, "s1", real({ gitTopLevel: () => undefined }))).toBeUndefined();
  });

  it("prints nothing, and exits cleanly, when the backend is down", async () => {
    write("src/lib.js", SIGNATURE);
    const down = real({ gather: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8090"); } });
    expect(await stop({}, "s1", down)).toBeUndefined();
    expect(stateOf().stop).toBeUndefined();
  });

  it("prints nothing past the deadline, and does not count the block it never printed", async () => {
    write("src/lib.js", SIGNATURE);
    const log = join(stateDir, "hook.log");
    const slow = real({ gather: () => new Promise<AroundResult>(() => {}) });
    expect(await stopAnswerWithin(stopPayload(), envOf({ IX_HOOK_LOG: log }), 50, slow)).toBeUndefined();
    expect(stateOf().stop).toBeUndefined();
    expect(logged(log).map((l) => l.path)).toEqual(["timeout"]);
    // Within the deadline the same check blocks.
    expect(reason(await stopAnswerWithin(stopPayload(), envOf(), 10_000, real()))).toBe(BETA_BLOCK);
  });

  it("prints nothing when the graph is degraded", async () => {
    write("src/lib.js", SIGNATURE);
    const degraded = real({
      gather: async (req) => ({ ...(await gatherAround(backend() as any, req)), graph: { status: "degraded" } as any }),
    });
    expect(await stop({}, "s1", degraded)).toBeUndefined();
  });
});

describe("ix hook claude-stop: what the post-edit hook missed", () => {
  it("catches a change the post-edit hook never reported", async () => {
    write("src/lib.js", SIGNATURE);
    // The post-edit hook's memory says this diff was already dealt with (as
    // after a call whose symbol cap was full), so it says nothing more...
    const file = statePath("s1", repo, { IX_HOOK_STATE_DIR: stateDir });
    saveState(file, { fingerprint: fingerprint(gitDiffHead(repo)), reported: [] });
    const bash = JSON.stringify({ session_id: "s1", hook_event_name: "PostToolUse", cwd: repo, tool_name: "Bash", tool_input: {}, tool_response: {} });
    expect(await runPostEditHook(bash, envOf(), real())).toBeUndefined();
    // ...and Stop re-checks the whole diff anyway.
    const log = join(stateDir, "hook.log");
    expect(reason(await stop({ IX_HOOK_LOG: log }))).toBe(BETA_BLOCK);
    expect(logged(log)[0]).toMatchObject({ path: "blocked", seen_before: 0, sites: 2 });
  });

  it("re-checks a symbol the post-edit hook already reported, and keeps the post-edit memory", async () => {
    write("src/lib.js", SIGNATURE);
    const bash = JSON.stringify({ session_id: "s1", hook_event_name: "PostToolUse", cwd: repo, tool_name: "Bash", tool_input: {}, tool_response: {} });
    expect(await runPostEditHook(bash, envOf(), real())).toBeDefined();
    const before = stateOf();
    const log = join(stateDir, "hook.log");
    expect(reason(await stop({ IX_HOOK_LOG: log }))).toBe(BETA_BLOCK);
    expect(logged(log)[0]).toMatchObject({ path: "blocked", seen_before: 1 });
    const after = stateOf();
    expect({ ...after, stop: undefined }).toEqual({ ...before, stop: undefined });
    // A later post-edit call keeps Stop's record.
    write("src/color.ts", COLOR.replace("  Green,", "  Green,\n  Blue,"));
    await runPostEditHook(bash, envOf(), real());
    expect(stateOf().stop?.blocks).toBe(1);
  });
});

describe("ix hook claude-stop: IX_STOP_MODE", () => {
  it("reads block (the default), context and off", () => {
    expect(stopMode({})).toBe("block");
    expect(stopMode({ IX_STOP_MODE: " Context " })).toBe("context");
    expect(stopMode({ IX_STOP_MODE: "off" })).toBe("off");
    expect(stopMode({ IX_STOP_MODE: "bogus" })).toBe("block");
  });

  it("off prints nothing, without reading git", async () => {
    write("src/lib.js", SIGNATURE);
    const top = vi.fn(() => repo);
    expect(await stop({ IX_STOP_MODE: "off" }, "s1", real({ gitTopLevel: top }))).toBeUndefined();
    expect(top).not.toHaveBeenCalled();
  });

  it("context hands the same list back as Stop additionalContext", async () => {
    write("src/lib.js", SIGNATURE);
    const out = await stop({ IX_STOP_MODE: "context" });
    expect(JSON.parse(out!)).toEqual({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: BETA_BLOCK } });
    expect(await stop({ IX_STOP_MODE: "context" })).toBeUndefined();
  });
});

describe("ix hook claude-stop: output size", () => {
  it("stays within 300 tokens with five symbols of five long sites each", async () => {
    write("src/lib.js", SIGNATURE);
    const long = (i: number) => `const result${i} = await computeSomethingVeryLong(${"argument, ".repeat(18)}final);`.slice(0, 200);
    const symbol = (n: string): AroundSymbol => ({
      id: n, name: n, kind: "function", path: "src/lib.js", lineStart: 10, lineEnd: 30,
      callers: { total: 5, rows: Array.from({ length: 5 }, (_, i) => ({ path: `src/some/other/place/caller${i}.ts`, line: 100 + i, snippet: long(i), tier: "type" })) },
      users: { total: 0, rows: [] }, tests: { total: 0, rows: [] }, sameName: [],
      change: { kind: "signature", before: [`export function ${n}(${"a: string, ".repeat(12)})`], after: [`export function ${n}(${"b: number, ".repeat(12)})`] },
      filtered: { belowBar: 0, touched: 0 },
    });
    const big = real({
      gather: async (req) => ({
        path: req.relPath, symbols: ["one", "two", "three", "four", "five"].map(symbol), importers: { total: 0, tests: 0, rows: [] },
      }),
    });
    const text = reason(await stop({}, "s1", big));
    expect(estimateTokens(text)).toBeLessThanOrEqual(300);
    expect(text).toMatch(/^Ix: before you finish, \d+ call sites may still use the old form of what you changed:\n/);
    expect(text.endsWith("\nIf these are intended, say so and stop.")).toBe(true);
    expect(text).toContain("Ix: you changed the signature of `one`");
  });

  it("asks for up to five callers and three users per symbol, with every symbol of the diff", async () => {
    write("src/lib.js", SIGNATURE);
    const calls: AroundRequest[] = [];
    // The post-edit hook reported beta already: Stop does not exclude it.
    saveState(statePath("s1", repo, { IX_HOOK_STATE_DIR: stateDir }), { reported: ["src/lib.js#beta"] });
    await stop({}, "s1", real({ gather: (req) => { calls.push(req); return gatherAround(backend() as any, req); } }));
    expect(calls[0].caps).toMatchObject({ callers: 5, users: 3, symbols: 5 });
    expect(calls[0].exclude).toEqual(new Set());
    expect(calls[0].classify?.minConfidence).toBe(0.8);
  });
});

describe("hosts: the Stop block", () => {
  it("only Claude Code's adapter can block a Stop", () => {
    expect(claudeCodeAdapter.writeStopBlock?.("why")).toBe("{\"decision\":\"block\",\"reason\":\"why\"}");
    expect(cursorAdapter.writeStopBlock).toBeUndefined();
    expect(geminiCliAdapter.writeStopBlock).toBeUndefined();
  });

  it("keeps a state file without a Stop record loading as before, and drops a malformed one", () => {
    const file = statePath("old", repo, { IX_HOOK_STATE_DIR: stateDir });
    saveState(file, { reported: ["k"] });
    expect(loadState(file)).toEqual({ fingerprint: undefined, reported: ["k"] });
    writeFileSync(file, JSON.stringify({ reported: [], stop: { blocks: "2", fingerprints: [] } }));
    expect(loadState(file).stop).toBeUndefined();
    writeFileSync(file, JSON.stringify({ reported: [], stop: { blocks: 1, fingerprints: ["f"] } }));
    expect(loadState(file).stop).toEqual({ blocks: 1, fingerprints: ["f"] });
    expect(existsSync(file)).toBe(true);
  });
});
