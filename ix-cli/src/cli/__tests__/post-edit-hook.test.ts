// Copyright 2026 Ix Infrastructure Inc.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Only the interface suite at the end runs the real `gatherAround`, over a mocked backend.
vi.mock("../resolve.js", async (orig) => ({
  ...(await orig<typeof import("../resolve.js")>()),
  ensureReadScope: vi.fn(async () => undefined),
  activeReadScope: () => ({ workspaceId: "ws-test" }),
}));

import { answerWithin, parseHookArgs, runPostEditHook, type EntryDeps } from "../hook/entry.js";
import { postToolUseOutput, withDeadline } from "../hook/io.js";
import { fingerprint, loadState, parseUnifiedDiff, pruneStates, saveState, statePath } from "../hook/session.js";
import { HOOK_CAPS, INTERFACE_CAPS, reportToolEdit, summarize, type PostToolUseInput } from "../hook/claude-post-edit.js";
import { estimateTokens, gatherAround, type AroundRequest, type AroundResult, type AroundSymbol } from "../around.js";
import { WorkspaceNotMappedError } from "../errors.js";

// ── Diff parsing ────────────────────────────────────────────────────────────

describe("parseUnifiedDiff", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1..2 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -2 +2 @@ export function a() {",
    "-  return 1;",
    "+  return 2;",
    "@@ -10,0 +11,2 @@",
    "+x",
    "+y",
    "@@ -20,3 +21,0 @@",
    "-p",
    "-q",
    "-r",
    "diff --git a/src/gone.ts b/src/gone.ts",
    "deleted file mode 100644",
    "--- a/src/gone.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-a",
    "-b",
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/new.ts",
    "@@ -0,0 +1 @@",
    "+n",
    "diff --git \"a/src/sp\\303\\251cial.ts\" \"b/src/sp\\303\\251cial.ts\"",
    "--- \"a/src/sp\\303\\251cial.ts\"",
    "+++ \"b/src/sp\\303\\251cial.ts\"",
    "@@ -1 +1 @@",
    "-a",
    "+b",
  ].join("\n");

  it("reads each hunk's old side: replacements, insertion points and deletions", () => {
    const files = parseUnifiedDiff(diff);
    expect(files[0]).toEqual({
      oldPath: "src/a.ts", newPath: "src/a.ts",
      oldRanges: [{ start: 2, end: 2 }, { start: 10, end: 11, insertion: true }, { start: 20, end: 22 }],
      newRanges: [{ start: 2, end: 2 }, { start: 11, end: 12 }, { start: 21, end: 22, insertion: true }],
    });
  });

  it("keeps a deleted file (its symbols had dependents) and a new file without an old path", () => {
    const files = parseUnifiedDiff(diff);
    expect(files[1]).toEqual({
      oldPath: "src/gone.ts", newPath: undefined, oldRanges: [{ start: 1, end: 2 }], newRanges: [{ start: 1, end: 1, insertion: true }],
    });
    expect(files[2].oldPath).toBeUndefined();
  });

  it("parses a quoted path", () => {
    expect(parseUnifiedDiff(diff)[3].oldPath).toBe("src/spécial.ts");
    expect(parseUnifiedDiff(diff)[3].newPath).toBe("src/spécial.ts");
  });

  it("does not take a removed `-- ` line or an added `++ ` line for a file header", () => {
    const files = parseUnifiedDiff([
      "diff --git a/src/q.py b/src/q.py",
      "--- a/src/q.py",
      "+++ b/src/q.py",
      "@@ -3,2 +3,2 @@",
      "--- select 1",
      "-x = 1",
      "+++ select 2",
      "+x = 2",
    ].join("\n"));
    expect(files).toEqual([{ oldPath: "src/q.py", newPath: "src/q.py", oldRanges: [{ start: 3, end: 4 }], newRanges: [{ start: 3, end: 4 }] }]);
  });
});

describe("parseHookArgs", () => {
  it("reads both flag spellings and ignores the rest", () => {
    expect(parseHookArgs(["--graph-root", "/g", "--worktree=/w", "--budget", "200", "--other"]))
      .toEqual({ graphRoot: "/g", worktree: "/w", budget: 200 });
    expect(parseHookArgs(["--budget", "abc"])).toEqual({});
  });
});

// ── The diff-based hook over a real git repository ──────────────────────────

const LIB = [
  "export function alpha(x) {", // 1
  "  return x + 1;", //            2
  "}", //                          3
  "", //                           4
  "export function beta(y) {", //  5
  "  return y * 2;", //            6
  "}", //                          7
  "", //                           8
  "export function gamma() {", //  9
  "  return 0;", //               10
  "}", //                         11
].join("\n");

const SYMBOLS: Array<[string, number, number]> = [["alpha", 1, 3], ["beta", 5, 7], ["gamma", 9, 11]];

/** The graph, mocked: every symbol whose span the ranges touch, unless excluded, with one caller. */
function fakeGather(calls: AroundRequest[], opts: { noDependents?: string[] } = {}) {
  return vi.fn(async (req: AroundRequest): Promise<AroundResult> => {
    calls.push(req);
    const symbols: AroundSymbol[] = SYMBOLS
      .filter(([name, s, e]) => !req.exclude?.has(name) && (req.ranges ?? []).some((r) => r.start <= e && r.end >= s))
      .map(([name, s, e]) => ({
        id: name, name, kind: "function", path: req.relPath, lineStart: s, lineEnd: e,
        callers: opts.noDependents?.includes(name)
          ? { total: 0, rows: [] }
          : { total: 1, rows: [{ path: "src/app.js", line: 3, snippet: `${name}(1);` }] },
        users: { total: 0, rows: [] }, tests: { total: 0, rows: [] }, sameName: [],
      }));
    return { path: req.relPath, symbols, importers: { total: 1, tests: 0, rows: [] } };
  });
}

let repo: string;
let stateDir: string;

function git(...args: string[]): void {
  execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "ix-hook-repo-"));
  stateDir = mkdtempSync(join(tmpdir(), "ix-hook-state-"));
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/lib.js"), LIB);
  writeFileSync(join(repo, "README.md"), "# r\n");
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

const bash = (session = "s1"): string => JSON.stringify({
  session_id: session, hook_event_name: "PostToolUse", cwd: repo, tool_name: "Bash",
  tool_input: { command: "python3 - <<'E'\n...\nE" }, tool_response: { stdout: "", stderr: "" },
});

function deps(calls: AroundRequest[], over: Partial<EntryDeps> = {}): EntryDeps {
  return { gather: fakeGather(calls), chdir: () => {}, workspaceRoot: () => repo, ...over };
}

// These suites pin the report on every edited symbol, which IX_HOOK_REPORT=all
// keeps; the default (interface changes only) is tested further down.
const ALL = { IX_HOOK_REPORT: "all" };
const run = (raw: string, d: EntryDeps) => runPostEditHook(raw, { env: { IX_HOOK_STATE_DIR: stateDir, ...ALL } }, d);
const context = (out: string | undefined) => JSON.parse(out!).hookSpecificOutput.additionalContext as string;
const edit = (from: string, to: string) => writeFileSync(join(repo, "src/lib.js"), LIB.replace(from, to));

describe("runPostEditHook: the diff path (IX_HOOK_REPORT=all)", () => {
  it("reports an edit made through Bash, located by the old side in HEAD's text", async () => {
    edit("  return y * 2;", "  const z = y * 2;\n  return z;");
    const calls: AroundRequest[] = [];
    const out = await run(bash(), deps(calls));
    expect(context(out)).toBe([
      "Ix: you changed `beta` (src/lib.js:5-7).",
      "callers (1):",
      "  src/app.js:3 beta(1);",
      "lib.js is imported by 1 file.",
      "These may need updating to match your edit.",
    ].join("\n"));
    expect(calls).toHaveLength(1);
    expect(calls[0].relPath).toBe("src/lib.js");
    expect(calls[0].ranges).toEqual([{ start: 6, end: 6 }]);
    expect(calls[0].anchorLines).toEqual(LIB.split("\n"));
    expect(calls[0].currentLines).toContain("  const z = y * 2;");
  });

  it("reports a symbol once per session, across repeated calls and repeat edits", async () => {
    const calls: AroundRequest[] = [];
    const d = deps(calls);
    edit("  return y * 2;", "  return y * 3;");
    expect(await run(bash(), d)).toBeDefined();
    // The same diff again: answered from the fingerprint, without the graph.
    expect(await run(bash(), d)).toBeUndefined();
    expect(calls).toHaveLength(1);
    // Editing the same function again: the graph is asked, the symbol excluded.
    edit("  return y * 2;", "  return y * 4;");
    expect(await run(bash(), d)).toBeUndefined();
    expect(calls[1].exclude).toEqual(new Set(["beta"]));
    // A newly edited function is reported.
    writeFileSync(join(repo, "src/lib.js"), LIB.replace("  return y * 2;", "  return y * 4;").replace("  return x + 1;", "  return x + 2;"));
    expect(context(await run(bash(), d))).toMatch(/^Ix: you changed `alpha`/);
  });

  it("keys its memory by session", async () => {
    edit("  return y * 2;", "  return y * 3;");
    const calls: AroundRequest[] = [];
    expect(await run(bash("s1"), deps(calls))).toBeDefined();
    expect(await run(bash("s1"), deps(calls))).toBeUndefined();
    expect(await run(bash("s2"), deps(calls))).toBeDefined();
    expect(statePath("s1", repo, { IX_HOOK_STATE_DIR: stateDir })).not.toBe(statePath("s2", repo, { IX_HOOK_STATE_DIR: stateDir }));
  });

  it("prints nothing, without loading the graph, for a Bash call that changed nothing", async () => {
    const calls: AroundRequest[] = [];
    const started = Date.now();
    expect(await run(bash(), deps(calls))).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
    expect(calls).toHaveLength(0);
  });

  it("prints nothing for a new untracked file, or a changed non-code file", async () => {
    writeFileSync(join(repo, "src/fresh.js"), "export function fresh() {}\n");
    writeFileSync(join(repo, "README.md"), "# changed\n");
    const calls: AroundRequest[] = [];
    expect(await run(bash(), deps(calls))).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("locates deleted lines, and a deleted file", async () => {
    edit("  return 0;\n", "");
    const calls: AroundRequest[] = [];
    expect(context(await run(bash(), deps(calls)))).toMatch(/^Ix: you changed `gamma`/);
    expect(calls[0].ranges).toEqual([{ start: 10, end: 10 }]);

    unlinkSync(join(repo, "src/lib.js"));
    expect(context(await run(bash("s2"), deps(calls)))).toMatch(/`alpha`.*`beta`.*`gamma`/);
    expect(calls[1].currentLines).toEqual([""]);
  });

  it("remembers a symbol with nothing depending on it, without reporting it", async () => {
    writeFileSync(join(repo, "src/lib.js"), LIB.replace("x + 1", "x + 9").replace("y * 2", "y * 9").replace("return 0", "return 9"));
    const calls: AroundRequest[] = [];
    const out = context(await run(bash(), deps(calls, { gather: fakeGather(calls, { noDependents: ["gamma"] }) })));
    expect(out).toMatch(/`alpha`.*`beta`/s);
    expect(out).not.toMatch(/gamma/);
    expect(loadState(statePath("s1", repo, { IX_HOOK_STATE_DIR: stateDir })).reported.sort())
      .toEqual(["src/lib.js#alpha", "src/lib.js#beta", "src/lib.js#gamma"]);
  });

  it("caps the symbols per call and reports the rest on the next, even if nothing else changed", async () => {
    SYMBOLS.push(["delta", 1, 11]);
    try {
      writeFileSync(join(repo, "src/lib.js"), LIB.replace("x + 1", "x + 9").replace("y * 2", "y * 9").replace("return 0", "return 9"));
      const calls: AroundRequest[] = [];
      const first = context(await run(bash(), deps(calls)));
      expect(first).toMatch(/`alpha`.*`beta`.*`gamma`/s);
      expect(first).not.toMatch(/delta/);
      expect(context(await run(bash(), deps(calls)))).toMatch(/^Ix: you changed `delta`/);
      expect(await run(bash(), deps(calls))).toBeUndefined();
    } finally {
      SYMBOLS.pop();
    }
  });

  it("prints nothing when the backend is down, the workspace unmapped, or the file not in the graph", async () => {
    edit("  return y * 2;", "  return y * 3;");
    for (const err of [new TypeError("fetch failed"), new WorkspaceNotMappedError(repo), new Error("not in graph")]) {
      const out = await runPostEditHook(bash(`s-${err.message}`), { env: { IX_HOOK_STATE_DIR: stateDir, ...ALL } },
        { chdir: () => {}, workspaceRoot: () => repo, gather: vi.fn(async () => { throw err; }) });
      expect(out).toBeUndefined();
    }
  });

  it("prints nothing for input that is not JSON, or outside a mapped workspace", async () => {
    expect(await run("not json", deps([]))).toBeUndefined();
    edit("  return y * 2;", "  return y * 3;");
    expect(await run(bash(), deps([], { workspaceRoot: () => join(repo, "elsewhere") }))).toBeUndefined();
  });

  it("maps --worktree onto --graph-root", async () => {
    edit("  return y * 2;", "  return y * 3;");
    const calls: AroundRequest[] = [];
    const chdir = vi.fn();
    const out = await runPostEditHook(bash(), { graphRoot: "/graph", worktree: repo, env: { IX_HOOK_STATE_DIR: stateDir, ...ALL } },
      { ...deps(calls), chdir, workspaceRoot: () => "/graph" });
    expect(out).toBeDefined();
    expect(chdir).toHaveBeenCalledWith(resolve("/graph"));
    expect(calls[0].relPath).toBe("src/lib.js");
  });

  // git names the top level with links resolved; the roots the hook is handed
  // are as someone typed them. macOS's temp directory is such a link.
  it.skipIf(process.platform === "win32")("reports an edit in a checkout reached through a symlink", async () => {
    const link = `${repo}-link`;
    symlinkSync(repo, link, "dir");
    try {
      edit("  return y * 2;", "  return y * 3;");
      const calls: AroundRequest[] = [];
      const input = JSON.stringify({ ...JSON.parse(bash()), cwd: link });
      const out = await runPostEditHook(input, { env: { IX_HOOK_STATE_DIR: stateDir, ...ALL } },
        deps(calls, { workspaceRoot: () => link }));
      expect(context(out)).toMatch(/^Ix: you changed `beta`/);
      expect(calls[0].relPath).toBe("src/lib.js");
      // One checkout, one memory, whichever way it was reached.
      expect(statePath("s1", link, { IX_HOOK_STATE_DIR: stateDir }))
        .toBe(statePath("s1", repo, { IX_HOOK_STATE_DIR: stateDir }));
    } finally {
      unlinkSync(link);
    }
  });

  it("reads the diff whatever prefixes the user's git config asks for", async () => {
    git("config", "diff.mnemonicPrefix", "true");
    edit("  return y * 2;", "  return y * 3;");
    const calls: AroundRequest[] = [];
    expect(await run(bash(), deps(calls))).toBeDefined();
    expect(calls.map((c) => c.relPath)).toEqual(["src/lib.js"]);
  });

  it("stores the diff's fingerprint once everything in it was reported", async () => {
    edit("  return y * 2;", "  return y * 3;");
    await run(bash(), deps([]));
    const diff = execFileSync("git", ["-C", repo, "diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", "HEAD", "--"], { encoding: "utf-8" });
    expect(loadState(statePath("s1", repo, { IX_HOOK_STATE_DIR: stateDir })).fingerprint).toBe(fingerprint(diff));
  });

  it("keeps its memory under IX_HOME, not in the shared temp directory", () => {
    const home = join(stateDir, "home");
    expect(dirname(statePath("s1", repo, { IX_HOME: home }))).toBe(join(home, "hook-state"));
    expect(dirname(statePath("s1", repo, { IX_HOME: home, IX_HOOK_STATE_DIR: stateDir }))).toBe(stateDir);
  });

  it("drops a session's file a week after its last write, and keeps the rest", () => {
    const fresh = join(stateDir, "fresh.json");
    const stale = join(stateDir, "stale.json");
    const other = join(stateDir, "notes.txt");
    for (const f of [fresh, stale, other]) writeFileSync(f, "{}");
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(stale, eightDaysAgo, eightDaysAgo);
    utimesSync(other, eightDaysAgo, eightDaysAgo);
    pruneStates(stateDir);
    expect(readdirSync(stateDir).sort()).toEqual(["fresh.json", "notes.txt"]);
  });
});

// ── Outside git: the Edit tool's own patch ──────────────────────────────────

describe("reportToolEdit (no git repository, IX_HOOK_REPORT=all)", () => {
  const input: PostToolUseInput = {
    session_id: "s", cwd: "/ws", tool_name: "Edit",
    tool_input: { file_path: "/ws/src/lib.js", old_string: "  return y * 2;", new_string: "  return y * 3;" },
    tool_response: {
      originalFile: LIB,
      structuredPatch: [{ oldStart: 6, oldLines: 1, newStart: 6, newLines: 1, lines: ["-  return y * 2;", "+  return y * 3;"] }],
    },
  };
  const d = (calls: AroundRequest[]) => ({
    gather: fakeGather(calls), chdir: () => {}, workspaceRoot: () => "/ws", readFile: () => LIB.replace("y * 2", "y * 3"),
  });

  it("reports from the old side of the tool's patch, and remembers what it reported", async () => {
    const calls: AroundRequest[] = [];
    const outcome = await reportToolEdit(input, new Set(), { env: ALL }, d(calls));
    expect(context(outcome.output)).toMatch(/^Ix: you changed `beta` \(src\/lib\.js:5-7\)/);
    expect(calls[0].ranges).toEqual([{ start: 6, end: 6 }]);
    expect(outcome.reported).toEqual(["src/lib.js#beta"]);
  });

  it("still reports an edit to protobuf output: only issue ranking drops *_pb2.py", async () => {
    const calls: AroundRequest[] = [];
    await reportToolEdit({ ...input, tool_input: { ...input.tool_input, file_path: "/ws/src/messages_pb2.py" } }, new Set(), {}, d(calls));
    expect(calls.map((c) => c.relPath)).toEqual(["src/messages_pb2.py"]);
  });

  it("prints nothing for a non-edit tool, a non-code file, or a symbol already reported", async () => {
    expect((await reportToolEdit({ ...input, tool_name: "Read" }, new Set(), {}, d([]))).output).toBeUndefined();
    expect((await reportToolEdit({ ...input, tool_input: { file_path: "/ws/README.md" } }, new Set(), {}, d([]))).output).toBeUndefined();
    expect((await reportToolEdit(input, new Set(["src/lib.js#beta"]), { env: ALL }, d([]))).output).toBeUndefined();
  });
});

// ── Output ──────────────────────────────────────────────────────────────────

describe("output", () => {
  it("is exactly the PostToolUse shape", () => {
    expect(JSON.parse(postToolUseOutput("ctx"))).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "ctx" },
    });
  });

  it("stays under the token budget across several large files", () => {
    const many = (n: number, p: string) => Array.from({ length: n }, (_, i) => ({
      path: `src/some/deeply/nested/${p}${i}.ts`, line: 10 + i, snippet: `return await computeSomethingLong(${i}, alpha, beta, gamma);`,
    }));
    const results: AroundResult[] = ["a", "b"].map((f) => ({
      path: `src/${f}.ts`,
      symbols: ["x", "y"].map((name) => ({
        id: `${f}${name}`, name, kind: "function", path: `src/${f}.ts`, lineStart: 1, lineEnd: 9,
        callers: { total: 30, rows: many(8, `${f}${name}c`) }, users: { total: 6, rows: many(5, `${f}${name}u`) },
        tests: { total: 9, rows: many(5, `${f}${name}t`) }, sameName: [],
      })),
      importers: { total: 40, tests: 3, rows: many(5, `${f}i`) },
    }));
    const outcome = summarize(results, 300);
    expect(estimateTokens(context(outcome.output))).toBeLessThanOrEqual(300);
    expect(outcome.complete).toBe(false); // four symbols, three shown
    expect(outcome.reported).toEqual(["src/a.ts#ax", "src/a.ts#ay", "src/b.ts#bx"]);
  });

  it("drops an answer that misses the deadline", async () => {
    expect(await withDeadline(new Promise((r) => setTimeout(() => r("late"), 200)), 10)).toBeUndefined();
    expect(await withDeadline(Promise.reject(new Error("x")), 50)).toBeUndefined();
    expect(await withDeadline(Promise.resolve("ok"), 50)).toBe("ok");
  });
});

describe("the hook's row caps and its log", () => {
  it("asks for the hook's caps: the nearest two callers and users, one test", async () => {
    edit("  return y * 2;", "  return y * 3;");
    const calls: AroundRequest[] = [];
    await runPostEditHook(bash(), { env: { IX_HOOK_STATE_DIR: stateDir, ...ALL, IX_HOOK_TESTS: "off" } }, deps(calls));
    expect(calls[0].caps).toEqual(HOOK_CAPS);
    expect(HOOK_CAPS).toMatchObject({ callers: 2, users: 2, tests: 1 });
    // The test line asks for more test rows and their evidence; the report still shows one.
    await run(bash("s2"), deps(calls));
    expect(calls[1].caps).toEqual({ ...HOOK_CAPS, tests: 5 });
    expect(calls[1]).toMatchObject({ heuristicTests: true, testEvidence: true });
  });

  const logged = (file: string) => readFileSync(file, "utf-8").trim().split("\n").map((l) => JSON.parse(l));

  it("logs one line per call saying why nothing was printed, or what was", async () => {
    const log = join(stateDir, "hook.log");
    const env = { IX_HOOK_STATE_DIR: stateDir, IX_HOOK_LOG: log, ...ALL };
    const calls: AroundRequest[] = [];
    await runPostEditHook(bash(), { env }, deps(calls)); // nothing changed yet
    edit("  return y * 2;", "  return y * 3;");
    await runPostEditHook(bash(), { env }, deps(calls)); // reports beta
    await runPostEditHook(bash(), { env }, deps(calls)); // same diff again
    const lines = logged(log);
    expect(lines.map((l) => l.path)).toEqual(["no_changes", "reported", "diff_unchanged"]);
    expect(lines[1].notes).toContain("src/lib.js#beta: reported");
    expect(lines[1].chars).toBeGreaterThan(0);
    expect(lines[1]).toMatchObject({ session: "s1", tool: "Bash", files: 1 });
    expect(typeof lines[1].ms).toBe("number");
  });

  it("logs a symbol with no dependents as the reason for silence", async () => {
    const log = join(stateDir, "hook.log");
    edit("  return y * 2;", "  return y * 3;");
    const calls: AroundRequest[] = [];
    const out = await runPostEditHook(bash(), { env: { IX_HOOK_STATE_DIR: stateDir, IX_HOOK_LOG: log, ...ALL } },
      deps(calls, { gather: fakeGather(calls, { noDependents: ["beta"] }) }));
    expect(out).toBeUndefined();
    const [line] = logged(log);
    expect(line.path).toBe("silent");
    expect(line.notes).toContain("src/lib.js#beta: no_dependents");
  });

  it("still says why on IX_HOOK_DEBUG when nothing changed", async () => {
    const said: string[] = [];
    await run(bash(), deps([], { debug: (m) => said.push(m) }));
    edit("  return y * 2;", "  return y * 3;");
    await run(bash(), deps([], { debug: (m) => said.push(m) }));
    await run(bash(), deps([], { debug: (m) => said.push(m) }));
    expect(said).toContain("no tracked changes");
    expect(said).toContain("diff unchanged since last report");
  });

  it("logs an edit inside a symbol it already reported as that, not as outside every definition", () => {
    const empty = { symbols: [], importers: { total: 0, tests: 0, rows: [] } };
    expect(summarize([{ path: "src/a.ts", ...empty, excluded: 1 }], 300).notes).toEqual(["src/a.ts: already_reported"]);
    expect(summarize([{ path: "src/a.ts", ...empty }], 300).notes).toEqual(["src/a.ts: no_definition_covers"]);
  });

  it("logs a call the deadline cut off", async () => {
    const log = join(stateDir, "hook.log");
    edit("  return y * 2;", "  return y * 3;");
    const never = vi.fn(() => new Promise<AroundResult>(() => {}));
    const out = await answerWithin(bash(), { env: { IX_HOOK_STATE_DIR: stateDir, IX_HOOK_LOG: log, ...ALL } }, 50,
      deps([], { gather: never }));
    expect(out).toBeUndefined();
    expect(never).toHaveBeenCalled();
    expect(logged(log).map((l) => l.path)).toEqual(["timeout"]);
  });

  it("writes no log without IX_HOOK_LOG", async () => {
    edit("  return y * 2;", "  return y * 3;");
    await run(bash(), deps([]));
    expect(() => readFileSync(join(stateDir, "hook.log"))).toThrow();
  });
});

// ── The default: interface changes only (IX_HOOK_REPORT=interface) ──────────

describe("the default mode: interface changes, confident and untouched dependents", () => {
  const LIB2 = [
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

  const node = (id: string, kind: string, name: string, path: string, lines?: [number, number]) => ({
    id, kind, name, provenance: { sourceUri: path }, attrs: lines ? { line_start: lines[0], line_end: lines[1] } : {},
  });
  const call = (src: string, dst: string, attrs: Record<string, unknown> = {}) => ({ src, dst, predicate: "CALLS", attrs });

  /**
   * The graph as of the base commit: who calls `beta` and references `Color`,
   * and how sure it is. `extra` adds callers (test functions) per definition.
   */
  function backend(extra: Record<string, { nodes: any[]; edges: any[] }> = {}) {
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
    for (const [id, more] of Object.entries(extra)) {
      const base = callersOf[id] ?? { nodes: [], edges: [] };
      callersOf[id] = { nodes: [...base.nodes, ...more.nodes], edges: [...base.edges, ...more.edges] };
    }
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

  const savedHealth = process.env.IX_GRAPH_HEALTH;
  beforeAll(() => { process.env.IX_GRAPH_HEALTH = "0"; });
  afterAll(() => { if (savedHealth === undefined) delete process.env.IX_GRAPH_HEALTH; else process.env.IX_GRAPH_HEALTH = savedHealth; });

  beforeEach(() => {
    writeFileSync(join(repo, "src/lib.js"), LIB2);
    writeFileSync(join(repo, "src/app.js"), APP);
    writeFileSync(join(repo, "src/far.js"), FAR);
    writeFileSync(join(repo, "src/color.ts"), COLOR);
    writeFileSync(join(repo, "src/paint.ts"), PAINT);
    git("-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
    git("-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "graph base");
  });

  const real = (over: Partial<EntryDeps> = {}): EntryDeps => ({
    gather: (req) => gatherAround(backend() as any, req), chdir: () => {}, workspaceRoot: () => repo, ...over,
  });
  const write = (file: string, text: string) => writeFileSync(join(repo, file), text);
  const runIn = (env: Record<string, string>, session = "s1", d: EntryDeps = real()) =>
    runPostEditHook(bash(session), { env: { IX_HOOK_STATE_DIR: stateDir, ...env } }, d);
  const logged = (file: string) => readFileSync(file, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  const SIGNATURE = LIB2.replace("export function beta(y) {", "export function beta(y, z) {");

  it("prints nothing for a body-only edit and logs it as body_only", async () => {
    const log = join(stateDir, "hook.log");
    write("src/lib.js", LIB2.replace("  return y * 2;", "  return y * 3;"));
    expect(await runIn({ IX_HOOK_LOG: log })).toBeUndefined();
    const [line] = logged(log);
    expect(line.path).toBe("silent");
    expect(line.notes).toContain("src/lib.js#beta: body_only");
    expect(line.symbols).toEqual([
      { symbol: "src/lib.js#beta", change: "body", shown: 0, below_bar: 1, touched: 0, body_only: true, tiers: [] },
    ]);
    // Counted as told: the same symbol is not examined again this session.
    expect(loadState(statePath("s1", repo, { IX_HOOK_STATE_DIR: stateDir })).reported).toEqual(["src/lib.js#d-beta"]);
  });

  it("prints today's report for the same edit with IX_HOOK_REPORT=all", async () => {
    write("src/lib.js", LIB2.replace("  return y * 2;", "  return y * 3;"));
    expect(context(await runIn({ IX_HOOK_REPORT: "all" }))).toBe([
      "Ix: you changed `beta` (src/lib.js:5-7).",
      "callers (2 of 3):",
      "  src/app.js:3 return beta(1);",
      "  src/far.js:3 return lib.beta(2);",
      "lib.js is imported by 2 files.",
      "These may need updating to match your edit.",
    ].join("\n"));
  });

  it("asks for the interface caps and the classification", async () => {
    write("src/lib.js", SIGNATURE);
    const calls: AroundRequest[] = [];
    await runIn({ IX_HOOK_TESTS: "off" }, "s1", real({ gather: (req) => { calls.push(req); return gatherAround(backend() as any, req); } }));
    expect(calls[0].caps).toEqual(INTERFACE_CAPS);
    expect(calls[0].heuristicTests).toBeUndefined();
    expect(calls[0].classify?.minConfidence).toBe(0.8);
    await runIn({}, "s2", real({ gather: (req) => { calls.push(req); return gatherAround(backend() as any, req); } }));
    expect(calls[1].caps).toEqual({ ...INTERFACE_CAPS, tests: 5 });
    expect(calls[1]).toMatchObject({ heuristicTests: true, testEvidence: true });
  });

  it("reports a signature change with was/now and only same-file or confident callers", async () => {
    const log = join(stateDir, "hook.log");
    write("src/lib.js", SIGNATURE);
    const out = context(await runIn({ IX_HOOK_LOG: log }));
    expect(out).toBe([
      "Ix: you changed the signature of `beta` (src/lib.js:5).",
      "  was: export function beta(y)",
      "  now: export function beta(y, z)",
      "2 callers not edited since:",
      "  src/app.js:3 return beta(1);",
      "  src/lib.js:10 return beta(0);",
    ].join("\n"));
    expect(out).not.toMatch(/far\.js/); // its edge is a 0.5 `global` guess
    const [line] = logged(log);
    expect(line.symbols).toEqual([{
      symbol: "src/lib.js#beta", change: "signature", shown: 2, below_bar: 1, touched: 0, body_only: false, tiers: ["import", "same_file"],
    }]);
    expect(line.rendered_tokens).toBe(estimateTokens(out));
    const state = loadState(statePath("s1", repo, { IX_HOOK_STATE_DIR: stateDir }));
    expect(state.pending).toEqual([{
      key: "src/lib.js#d-beta", path: "src/lib.js", name: "beta",
      change: { kind: "signature", before: ["export function beta(y)"], after: ["export function beta(y, z)"] },
    }]);
  });

  it("lowers the bar with IX_HOOK_MIN_CONFIDENCE", async () => {
    write("src/lib.js", SIGNATURE);
    expect(context(await runIn({ IX_HOOK_MIN_CONFIDENCE: "0.4" }))).toMatch(/^3 callers not edited since:$/m);
  });

  it("leaves out a call site the agent already edited, but not one in a file edited elsewhere", async () => {
    write("src/lib.js", SIGNATURE);
    write("src/app.js", APP.replace("  return beta(1);", "  return beta(1, 2);"));
    const touched = context(await runIn({}, "s1"));
    expect(touched).not.toMatch(/app\.js/);
    expect(touched).toMatch(/^1 caller not edited since:\n {2}src\/lib\.js:10/m);

    write("src/app.js", APP.replace("import { beta } from \"./lib.js\";", "import { beta } from \"./lib.js\"; // unrelated"));
    expect(context(await runIn({}, "s2"))).toMatch(/src\/app\.js:3 return beta\(1\);/);
  });

  it("lists the call sites of a removed name that still say it", async () => {
    write("src/lib.js", LIB2.replace("export function beta(y) {", "export function aim(y) {").replace("  return beta(0);", "  return aim(0);"));
    expect(context(await runIn({}))).toBe([
      "Ix: you removed `beta` (was src/lib.js:5); 1 call site still uses it:",
      "  src/app.js:3 return beta(1);",
    ].join("\n"));
  });

  it("reports an enum constant added to its untouched users", async () => {
    write("src/color.ts", COLOR.replace("  Green,", "  Green,\n  Blue,"));
    expect(context(await runIn({}))).toBe([
      "Ix: you changed the declarations of `Color` (src/color.ts:3).",
      "  now: Blue,",
      "1 user not edited since:",
      "  src/paint.ts:2 export const c = Color.Red;",
    ].join("\n"));
    write("src/paint.ts", PAINT.replace("Color.Red", "Color.Blue"));
    expect(await runIn({}, "s2")).toBeUndefined();
  });

  it("outside git, counts a file the edit tools wrote earlier this session as updated", async () => {
    const noGit = real({ gitTopLevel: () => undefined });
    const editOf = (file: string, before: string, after: string, at: number) => JSON.stringify({
      session_id: "s1", hook_event_name: "PostToolUse", cwd: repo, tool_name: "Edit",
      tool_input: { file_path: join(repo, file), old_string: "x", new_string: "y" },
      tool_response: {
        filePath: join(repo, file), originalFile: before,
        structuredPatch: [{ oldStart: at, oldLines: 1, newStart: at, newLines: 1, lines: [`-${before.split("\n")[at - 1]}`, `+${after.split("\n")[at - 1]}`] }],
      },
    });
    const env = { env: { IX_HOOK_STATE_DIR: stateDir } };
    const appAfter = APP.replace("  return beta(1);", "  return beta(1, 2);");
    write("src/app.js", appAfter);
    expect(await runPostEditHook(editOf("src/app.js", APP, appAfter, 3), env, noGit)).toBeUndefined();
    expect(loadState(statePath("s1", repo, { IX_HOOK_STATE_DIR: stateDir })).editedFiles).toEqual([join(repo, "src/app.js")]);
    write("src/lib.js", SIGNATURE);
    const out = context(await runPostEditHook(editOf("src/lib.js", LIB2, SIGNATURE, 5), env, noGit));
    expect(out).toMatch(/^1 caller not edited since:\n {2}src\/lib\.js:10/m);
    expect(out).not.toMatch(/app\.js/);
  });

  it("prints nothing while the graph is degraded or empty", () => {
    const s: AroundSymbol = {
      id: "b", name: "beta", kind: "function", path: "src/lib.js", lineStart: 5, lineEnd: 7,
      callers: { total: 1, rows: [{ path: "src/app.js", line: 3, snippet: "beta(1);" }] },
      users: { total: 0, rows: [] }, tests: { total: 0, rows: [] }, sameName: [],
      change: { kind: "signature", before: ["a"], after: ["b"] }, filtered: { belowBar: 0, touched: 0 },
    };
    const base = { path: "src/lib.js", symbols: [s], importers: { total: 0, tests: 0, rows: [] } };
    expect(summarize([base], 300, "interface").output).toBeDefined();
    for (const status of ["degraded", "empty"] as const) {
      const outcome = summarize([{ ...base, graph: { status } as any }], 300, "interface");
      expect(outcome.output).toBeUndefined();
      expect(outcome.notes).toEqual([`src/lib.js: graph_${status}`]);
    }
  });

  it("stays within 300 tokens with three symbols of five long sites each, cutting was/now before rows", () => {
    const long = (i: number) => `const result${i} = await computeSomethingVeryLong(${"argument, ".repeat(18)}final);`.slice(0, 200);
    const symbol = (n: string): AroundSymbol => ({
      id: n, name: n, kind: "function", path: `src/deeply/nested/module/${n}.ts`, lineStart: 10, lineEnd: 30,
      callers: { total: 5, rows: Array.from({ length: 5 }, (_, i) => ({ path: `src/some/other/place/caller${i}.ts`, line: 100 + i, snippet: long(i), tier: "type" })) },
      users: { total: 0, rows: [] }, tests: { total: 0, rows: [] }, sameName: [],
      change: { kind: "signature", before: [`export function ${n}(${"a: string, ".repeat(12)})`], after: [`export function ${n}(${"b: number, ".repeat(12)})`] },
      filtered: { belowBar: 0, touched: 0 },
    });
    const results: AroundResult[] = ["one", "two", "three"].map((n) => ({
      path: `src/deeply/nested/module/${n}.ts`, symbols: [symbol(n)], importers: { total: 0, tests: 0, rows: [] },
    }));
    const outcome = summarize(results, 300, "interface");
    const text = context(outcome.output);
    expect(estimateTokens(text)).toBeLessThanOrEqual(300);
    expect(text).not.toMatch(/was:|now:/);
    for (const n of ["one", "two", "three"]) expect(text).toContain(`Ix: you changed the signature of \`${n}\``);
    expect(text).toMatch(/of 5 callers not edited since:/);
    expect(outcome.reported).toHaveLength(3);
    expect(outcome.complete).toBe(true);
    // With room to spare, was/now stays.
    expect(context(summarize(results.slice(0, 1), 2000, "interface").output)).toMatch(/was:.*\n.*now:/);
  });

  it("loads a state file written before the new fields", () => {
    const file = statePath("old", repo, { IX_HOOK_STATE_DIR: stateDir });
    saveState(file, { fingerprint: "abc", reported: ["src/a.ts#x"] });
    expect(loadState(file)).toEqual({ fingerprint: "abc", reported: ["src/a.ts#x"] });
    writeFileSync(file, JSON.stringify({ reported: ["k"], editedFiles: ["/a", 3], pending: [{ key: "k" }, { key: "k", path: "p", name: "n", change: { kind: "removed" } }] }));
    expect(loadState(file)).toEqual({
      fingerprint: undefined, reported: ["k"], editedFiles: ["/a"], pending: [{ key: "k", path: "p", name: "n", change: { kind: "removed" } }],
    });
  });

  describe("the test line", () => {
    const TEST_FILE = "src/__tests__/lib.test.js";
    const COMMAND = `npx vitest run ${TEST_FILE}`;
    const LINE = `Tests that reach this: ${COMMAND}`;
    /** A test function in `file` calling `ids`, with this edge confidence. */
    const testCalls = (file: string, confidence: number, ids: string[]) => Object.fromEntries(ids.map((id) => [id, {
      nodes: [node("t-lib", "function", "checksLib", file, [3, 9])],
      edges: [call("t-lib", id, { confidence, tier: "import" })],
    }]));
    const testsIn = (file: string, confidence: number, ...ids: string[]) =>
      real({ gather: (req) => gatherAround(backend(testCalls(file, confidence, ids)) as any, req) });
    const withTests = (confidence: number, ...ids: string[]) => testsIn(TEST_FILE, confidence, ...ids);
    const lines = (text: string) => text.split("\n").filter((l) => l.startsWith("Tests that reach this:"));

    beforeEach(() => {
      write("package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
      mkdirSync(join(repo, "src/__tests__"), { recursive: true });
      write(TEST_FILE, "import { beta } from \"../lib.js\";\n");
    });

    it("ends the report with exactly one line naming the command", async () => {
      const log = join(stateDir, "hook.log");
      write("src/lib.js", SIGNATURE);
      const out = context(await runIn({ IX_HOOK_LOG: log }, "s1", withTests(0.9, "d-beta")));
      expect(out).toBe([
        "Ix: you changed the signature of `beta` (src/lib.js:5).",
        "  was: export function beta(y)",
        "  now: export function beta(y, z)",
        "2 callers not edited since:",
        "  src/app.js:3 return beta(1);",
        "  src/lib.js:10 return beta(0);",
        "1 caller in a test file is not shown.",
        LINE,
      ].join("\n"));
      expect(lines(out)).toHaveLength(1);
      expect(estimateTokens(out)).toBeLessThanOrEqual(300);
      const [line] = logged(log);
      expect(line.tests_suggested).toEqual({ command: COMMAND, tests: [{ path: TEST_FILE, evidence: "direct" }] });
      expect(line.rendered_tokens).toBe(estimateTokens(out));
      expect(loadState(statePath("s1", repo, { IX_HOOK_STATE_DIR: stateDir })).suggestedTests).toEqual([COMMAND]);
    });

    it("prints the line on its own after a body-only edit, once per session per command", async () => {
      const d = withTests(0.9, "d-beta", "d-alpha");
      write("src/lib.js", LIB2.replace("  return y * 2;", "  return y * 3;"));
      expect(context(await runIn({}, "s1", d))).toBe(LINE);
      // Another edit the same test reaches: the same command, not repeated.
      write("src/lib.js", LIB2.replace("  return y * 2;", "  return y * 3;").replace("  return x + 1;", "  return x + 2;"));
      expect(await runIn({}, "s1", d)).toBeUndefined();
      // A new session is told again.
      expect(context(await runIn({}, "s2", d))).toBe(LINE);
    });

    it("is removed by IX_HOOK_TESTS=off", async () => {
      write("src/lib.js", LIB2.replace("  return y * 2;", "  return y * 3;"));
      expect(await runIn({ IX_HOOK_TESTS: "off" }, "s1", withTests(0.9, "d-beta"))).toBeUndefined();
      write("src/lib.js", SIGNATURE);
      const out = context(await runIn({ IX_HOOK_TESTS: "off" }, "s2", withTests(0.9, "d-beta")));
      expect(out).toMatch(/^Ix: you changed the signature of `beta`/);
      expect(lines(out)).toHaveLength(0);
    });

    it("says nothing for a test whose edge is a guess, or with no known runner", async () => {
      write("src/lib.js", LIB2.replace("  return y * 2;", "  return y * 3;"));
      // Neither imports lib.js nor is named for it, and no other test is: nothing agrees with the 0.5 edge.
      unlinkSync(join(repo, TEST_FILE));
      write("src/__tests__/other.test.js", "export {};\n");
      expect(await runIn({}, "s1", testsIn("src/__tests__/other.test.js", 0.5, "d-beta"))).toBeUndefined();
      // The same edge with file-level evidence agreeing (lib.test.js imports lib.js) is enough.
      write(TEST_FILE, "import { beta } from \"../lib.js\";\n");
      expect(context(await runIn({}, "s1b", withTests(0.5, "d-beta")))).toBe(LINE);
      write("package.json", JSON.stringify({ scripts: { test: "make test" } }));
      expect(await runIn({}, "s2", withTests(0.9, "d-beta"))).toBeUndefined();
      // And the report without a test line ends with the count of test callers.
      write("src/lib.js", SIGNATURE);
      expect(context(await runIn({}, "s3", withTests(0.9, "d-beta")))).toMatch(/src\/lib\.js:10 return beta\(0\);\n1 caller in a test file is not shown\.$/);
    });

    it("ends the IX_HOOK_REPORT=all report too", async () => {
      write("src/lib.js", LIB2.replace("  return y * 2;", "  return y * 3;"));
      const out = context(await runIn({ IX_HOOK_REPORT: "all" }, "s1", withTests(0.9, "d-beta")));
      expect(out.split("\n").slice(-2)).toEqual(["These may need updating to match your edit.", LINE]);
      expect(out).not.toMatch(/\[graph/);
    });

    it("keeps the whole within 300 tokens: rows are cut, the line is kept", async () => {
      const long = (i: number) => `const result${i} = await computeSomethingVeryLong(${"argument, ".repeat(18)}final);`.slice(0, 200);
      const big = vi.fn(async (req: AroundRequest): Promise<AroundResult> => ({
        path: req.relPath,
        importers: { total: 0, tests: 0, rows: [] },
        symbols: ["one", "two", "three"].map((n): AroundSymbol => ({
          id: n, name: n, kind: "function", path: req.relPath, lineStart: 5, lineEnd: 7,
          callers: { total: 5, rows: Array.from({ length: 5 }, (_, i) => ({ path: `src/some/other/place/caller${i}.ts`, line: 100 + i, snippet: long(i), tier: "type" })) },
          users: { total: 0, rows: [] }, sameName: [],
          tests: { total: 1, rows: [{ path: TEST_FILE, name: "checksLib", line: 4, tier: "import", confidence: 0.95, sources: ["graph"] }] },
          change: { kind: "signature", before: [`export function ${n}(${"a: string, ".repeat(12)})`], after: [`export function ${n}(${"b: number, ".repeat(12)})`] },
          filtered: { belowBar: 0, touched: 0 },
        })),
      }));
      write("src/lib.js", SIGNATURE);
      const out = context(await runIn({}, "s1", real({ gather: big })));
      expect(estimateTokens(out)).toBeLessThanOrEqual(300);
      expect(out.split("\n").at(-1)).toBe(LINE);
      expect(lines(out)).toHaveLength(1);
      expect(out).toMatch(/of 5 callers not edited since:/);
    });
  });
});
