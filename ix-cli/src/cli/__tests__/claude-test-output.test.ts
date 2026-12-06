// Copyright 2026 Ix Infrastructure Inc.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MIN_CHARS, pruneTestLogs, runTestOutputHook, saveTestLog, testLogRoot,
} from "../hook/claude-test-output.js";
import { compactTestOutput } from "../test-output/compact.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../../test/fixtures/test-output");
const VITEST = readFileSync(join(FIXTURES, "vitest-many.txt"), "utf-8");
const isWindows = process.platform === "win32";

let state: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "ix-test-output-"));
  env = { IX_HOOK_STATE_DIR: state };
});
afterEach(() => rmSync(state, { recursive: true, force: true }));

function payload(over: Record<string, unknown> = {}, response: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: "sess-1",
    cwd: "/work",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "cd /work && npx vitest run vt", description: "Run tests" },
    tool_response: { stdout: VITEST, stderr: "", interrupted: false, isImage: false, ...response },
    ...over,
  });
}

function logs(): string[] {
  const root = testLogRoot(env);
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((s) => readdirSync(join(root, s)).map((f) => join(root, s, f)));
}

describe("ix hook claude-test-output", () => {
  it("replaces a long test run's output with exactly the updatedToolOutput JSON", () => {
    const out = runTestOutputHook(payload(), env);
    expect(out).toBeDefined();
    const [log] = logs();
    expect(log).toBeDefined();
    const expected = compactTestOutput(VITEST, "vitest", { logPath: log, root: "/work" });
    expect(out).toBe(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        updatedToolOutput: { stdout: expected, stderr: "", interrupted: false, isImage: false },
      },
    }));
    expect(expected.endsWith(`full log: ${log}]`)).toBe(true);
    expect(expected.length).toBeLessThanOrEqual(VITEST.length * 0.7);
  });

  it("passes interrupted through", () => {
    const out = JSON.parse(runTestOutputHook(payload({}, { interrupted: true }), env)!);
    expect(out.hookSpecificOutput.updatedToolOutput.interrupted).toBe(true);
  });

  it("saves the full stdout and stderr, owner-only, under the hook state dir", () => {
    runTestOutputHook(payload({}, { stdout: VITEST, stderr: "npm warn something" }), env);
    const [log] = logs();
    expect(log.startsWith(join(state, "test-logs") + sep)).toBe(true);
    expect(readFileSync(log, "utf-8")).toBe(`${VITEST}\nnpm warn something`);
    if (!isWindows) {
      expect(statSync(log).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(log)).mode & 0o777).toBe(0o700);
    }
    // The next run of the session gets the next number.
    runTestOutputHook(payload(), env);
    expect(logs().map((l) => l.slice(dirname(l).length + 1)).sort()).toEqual(["1.log", "2.log"]);
  });

  it("prints nothing for a command that is not a test run", () => {
    for (const command of ["ls -la", "npm run build", "cat vitest.log", "git log"]) {
      expect(runTestOutputHook(payload({ tool_input: { command } }), env)).toBeUndefined();
    }
    expect(logs()).toEqual([]);
  });

  it("prints nothing when the output is not over the threshold", () => {
    const short = VITEST.slice(0, DEFAULT_MIN_CHARS);
    expect(runTestOutputHook(payload({}, { stdout: short }), env)).toBeUndefined();
    expect(runTestOutputHook(payload(), { ...env, IX_TEST_OUTPUT_MIN_CHARS: String(VITEST.length) })).toBeUndefined();
    expect(runTestOutputHook(payload(), { ...env, IX_TEST_OUTPUT_MIN_CHARS: "100" })).toBeDefined();
    expect(logs()).toHaveLength(1);
  });

  it("prints nothing, and keeps no log, when compaction saves less than 30%", () => {
    // Nothing but failures, each one's message in full: there is little to drop.
    const dense = Array.from({ length: 8 }, (_, i) => [
      ` FAIL  a.test.ts > case ${i}`,
      `AssertionError: expected the rendered table for case ${i} to match`,
      ...Array.from({ length: 10 }, (_, k) => `- row ${k}: expected value for column ${k} in case ${i}`),
      ` ❯ a.test.ts:${i + 1}:5`,
    ].join("\n")).join("\n\n") + "\n\n Test Files  1 failed (1)\n      Tests  8 failed (8)\n";
    expect(dense.length).toBeGreaterThan(DEFAULT_MIN_CHARS);
    const kept = compactTestOutput(dense, "vitest", { logPath: "/x/1.log", root: "/work" });
    expect(kept.length).toBeGreaterThan(dense.length * 0.7);
    expect(runTestOutputHook(payload({}, { stdout: dense }), env)).toBeUndefined();
    expect(logs()).toEqual([]);
  });

  it("is turned off by IX_TEST_OUTPUT=off", () => {
    expect(runTestOutputHook(payload(), { ...env, IX_TEST_OUTPUT: "off" })).toBeUndefined();
  });

  it("prints nothing for bad JSON, another tool, another event, an image, or no tool_response", () => {
    const noResponse = JSON.parse(payload());
    delete noResponse.tool_response;
    for (const raw of [
      "", "not json", "null", "[]", "42", "{}",
      payload({ tool_name: "Read" }),
      payload({ hook_event_name: "PreToolUse" }),
      payload({ tool_input: "npx vitest run" }),
      payload({}, { isImage: true }),
      JSON.stringify(noResponse),
      payload({ tool_response: "text" }),
    ]) {
      expect(runTestOutputHook(raw, env), raw.slice(0, 60)).toBeUndefined();
    }
  });

  it("prints nothing when the full log cannot be saved", () => {
    // A file where the state directory should be.
    const blocked = join(state, "file");
    writeFileSync(blocked, "");
    expect(runTestOutputHook(payload(), { IX_HOOK_STATE_DIR: blocked })).toBeUndefined();
  });

  it("logs one IX_HOOK_LOG line per test run, none for other commands", () => {
    const hookLog = join(state, "hook.log");
    runTestOutputHook(payload(), { ...env, IX_HOOK_LOG: hookLog });
    runTestOutputHook(payload({ tool_input: { command: "ls" } }), { ...env, IX_HOOK_LOG: hookLog });
    const lines = readFileSync(hookLog, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ hook: "claude-test-output", runner: "vitest", path: "compacted", chars: VITEST.length });
    expect(lines[0].compacted).toBeLessThan(VITEST.length);
  });
});

describe("test logs", () => {
  it("are pruned with the hook state: a week after they were written", () => {
    const root = testLogRoot(env);
    const now = Date.now();
    const old = saveTestLog(root, "old-session", "old", now)!;
    const fresh = saveTestLog(root, "new-session", "new", now)!;
    const eightDaysAgo = (now - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(old, eightDaysAgo, eightDaysAgo);
    pruneTestLogs(root, now);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(dirname(old))).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("never write over an existing log", () => {
    const root = testLogRoot(env);
    const first = saveTestLog(root, "s", "one")!;
    mkdirSync(dirname(first), { recursive: true });
    writeFileSync(join(dirname(first), "2.log"), "someone else's");
    rmSync(first);
    // Count says 2; 2 exists; it moves on.
    const next = saveTestLog(root, "s", "two")!;
    expect(readFileSync(join(dirname(first), "2.log"), "utf-8")).toBe("someone else's");
    expect(readFileSync(next, "utf-8")).toBe("two");
  });
});

describe("ix hook claude-test-output as a process", () => {
  const MAIN = resolve(dirname(fileURLToPath(import.meta.url)), "../main.ts");
  const TSX = pathToFileURL(nodeModule.createRequire(import.meta.url).resolve("tsx")).href;

  function childEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const e: NodeJS.ProcessEnv = { ...process.env, IX_HOME: home, IX_NO_UPDATE_CHECK: "1", NO_COLOR: "1", IX_ENDPOINT: "http://127.0.0.1:1", ...extra };
    for (const k of ["FORCE_COLOR", "IX_FORMAT", "IX_HOOK_STATE_DIR", "IX_HOOK_DEBUG", "IX_HOOK_LOG", "IX_TEST_OUTPUT", "IX_TEST_OUTPUT_MIN_CHARS"]) {
      if (!(k in extra)) delete e[k];
    }
    return e;
  }

  it("prints the replacement and exits 0 for a long test run", () => {
    const home = mkdtempSync(join(tmpdir(), "ix-hook-home-"));
    try {
      const r = spawnSync(process.execPath, ["--import", TSX, MAIN, "hook", "claude-test-output"], {
        input: payload(), env: childEnv(home), encoding: "utf-8", timeout: 60_000,
      });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      const out = JSON.parse(r.stdout);
      expect(Object.keys(out.hookSpecificOutput)).toEqual(["hookEventName", "updatedToolOutput"]);
      expect(out.hookSpecificOutput.updatedToolOutput.stdout).toMatch(/full log: .*hook-state.*test-logs.*1\.log\]$/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it("prints nothing and exits 0 when stdin does not arrive before the deadline", async () => {
    const home = mkdtempSync(join(tmpdir(), "ix-hook-home-"));
    try {
      const child = spawn(process.execPath, ["--import", TSX, MAIN, "hook", "claude-test-output"], {
        env: childEnv(home, { IX_HOOK_TIMEOUT_MS: "300" }), stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      child.stdout.on("data", (c: Buffer) => { stdout += c.toString(); });
      // Half a payload, and stdin left open.
      child.stdin.write(payload().slice(0, 200));
      const status = await new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
      child.stdin.destroy();
      expect(status).toBe(0);
      expect(stdout).toBe("");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);
});
