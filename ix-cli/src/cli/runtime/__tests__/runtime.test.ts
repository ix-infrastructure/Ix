// Copyright 2026 Ix Infrastructure Inc.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { compactOutput, compactSearch, compactTestLog } from "../compact.js";
import { armFor, runtimeConfig } from "../config.js";
import { dedupLines, lineKeys } from "../dedup.js";
import type { Emission } from "../dedup.js";

const memoOf = (...outputs: string[][]): Emission[] => outputs.map((o, k) => ({ step: k + 1, keys: lineKeys(o) }));
import { transformRead, transformText } from "../engine.js";
import type { Store } from "../engine.js";
import { handleClaudeRuntimeEvent } from "../hook.js";
import { emptyState, loadRuntimeState, runtimeStatePath } from "../state.js";
import { readOriginal, saveOriginal } from "../store.js";
import { normalizeLine, undecorate } from "../text.js";

const cfg = { ...runtimeConfig({}), holdout: 0 };
const memStore = (): Store & { saved: string[] } => {
  const saved: string[] = [];
  return { saved, save: (t: string) => { saved.push(t); return `id${saved.length.toString().padStart(10, "0")}`; } };
};

/** A plausible source file: distinct, significant lines. */
function source(n: number, tag = "f"): string[] {
  const out: string[] = [];
  for (let i = 1; i <= n; i++) {
    out.push(i % 7 === 0 ? "}" : `  const ${tag}${i} = compute${i}(input.value${i}, options);`);
  }
  return out;
}

describe("text primitives", () => {
  it("strips the decoration cat -n, nl and rg -n add", () => {
    expect(normalizeLine("    12\tconst a = 1;")).toBe("const a = 1;");
    expect(normalizeLine("src/a.ts:12:const a = 1;")).toBe("const a = 1;");
    expect(normalizeLine("src/a.ts-13-const a = 1;")).toBe("const a = 1;");
    expect(normalizeLine("const a = 1;   ")).toBe("const a = 1;");
  });

  it("reads the source line numbers of a decorated output, and only of one", () => {
    expect(undecorate(["   40\tfoo", "   41\tbar"]).numbers).toEqual([40, 41]);
    expect(undecorate(["src/a.ts:41:foo", "src/a.ts:45:bar"]).numbers).toEqual([41, 45]);
    expect(undecorate(["plain"]).numbers).toEqual([undefined]);
    // A listing whose names look like `path-N-`, with numbers that do not run as a tool's would.
    expect(undecorate(["./logs/2024-01-15.md", "./logs/2024-01-16.md", "./logs/2024-01-17.md"]).text[0]).toBe("./logs/2024-01-15.md");
  });
});

describe("dedupLines", () => {
  it("collapses a slice the session already received, whichever tool printed it, and says which", () => {
    const file = source(40);
    const memo = memoOf(file.map((l, i) => `src/a.ts:${i + 1}:${l}`));
    const catN = file.map((l, i) => `${String(i + 1).padStart(6)}\t${l}`);
    const r = dedupLines(catN, memo, { minRunLines: 8, outputId: "abc123abc123" });
    expect(r.collapsedLines).toBe(40);
    expect(r.lines).toEqual([
      "[ix: 40 lines (source lines 1-40) identical to lines 1-40 of an earlier 40-line output; full output: abc123abc123]",
    ]);
  });

  it("keeps new lines and names both slices around them", () => {
    const file = source(30);
    const edited = [...file.slice(0, 15), "  const brandNew = somethingElse(42);", ...file.slice(15)];
    const r = dedupLines(edited, memoOf(file), { minRunLines: 8, outputId: "x" });
    expect(r.lines).toEqual([
      "[ix: 15 lines identical to lines 1-15 of an earlier 30-line output; full output: x]",
      "  const brandNew = somethingElse(42);",
      "[ix: 15 lines identical to lines 16-30 of an earlier 30-line output; full output: x]",
    ]);
  });

  it("never collapses a short run, or text the session has not received", () => {
    expect(dedupLines(source(5), memoOf(source(5)), { minRunLines: 8, outputId: "x" }).collapsedLines).toBe(0);
    expect(dedupLines(source(30, "g"), memoOf(source(30)), { minRunLines: 8, outputId: "x" }).collapsedLines).toBe(0);
  });

  it("does not treat lone braces and blank lines as known text", () => {
    const trivial = Array.from({ length: 30 }, (_, i) => (i % 2 ? "}" : ""));
    expect(dedupLines(trivial, memoOf(trivial), { minRunLines: 8, outputId: "x" }).collapsedLines).toBe(0);
  });
});

describe("compactSearch", () => {
  it("groups by file, caps each file with a count and folds vendored matches", () => {
    const lines: string[] = [];
    for (let i = 1; i <= 20; i++) lines.push(`src/server/routes.ts:${i * 3}:  router.get("/v1/item${i}", handler${i});`);
    for (let i = 1; i <= 4; i++) lines.push(`src/client/api.ts:${i}:  return fetch("/v1/item${i}");`);
    for (let i = 1; i <= 15; i++) lines.push(`node_modules/express/lib/router/index.js:${i}:  router.get(path${i})`);
    const r = compactSearch(lines)!;
    expect(r.kind).toBe("search");
    expect(r.lines.filter((l) => l.startsWith("src/server/routes.ts:"))).toHaveLength(6);
    expect(r.lines).toContain("  [ix: +14 more matches in src/server/routes.ts at lines 21,24,27,30,33,36,39,42,45,48,51,54,57,60]");
    expect(r.lines.filter((l) => l.startsWith("src/client/api.ts:"))).toHaveLength(4);
    expect(r.lines.at(-1)).toBe("[ix: 15 matches in 1 generated or vendored files: node_modules/express/lib/router/index.js (15)]");
  });

  it("ignores output that is not search output", () => {
    expect(compactSearch(source(30))).toBeUndefined();
  });
});

describe("compactTestLog", () => {
  it("keeps the failure, its assertion and stack and the summary; drops what passed", () => {
    const lines = ["", " RUN  v4.1.0 /repo", ""];
    for (let i = 0; i < 200; i++) lines.push(` ✓ src/a${i}.test.ts > case ${i} (3 ms)`);
    lines.push(" FAIL  src/z.test.ts > adds numbers", "AssertionError: expected 3 to be 4", "    at src/z.test.ts:12:5", "    at runTest (node_modules/vitest/dist/x.js:1:1)");
    for (let i = 0; i < 30; i++) lines.push(` ✓ src/b${i}.test.ts > case ${i} (1 ms)`);
    lines.push("", " Test Files  1 failed | 230 passed (231)", "      Tests  1 failed | 230 passed (231)");
    const r = compactTestLog(lines)!;
    expect(r.kind).toBe("test");
    const text = r.lines.join("\n");
    expect(text).toContain("FAIL  src/z.test.ts > adds numbers");
    expect(text).toContain("AssertionError: expected 3 to be 4");
    expect(text).toContain("at src/z.test.ts:12:5");
    expect(text).toContain("Test Files  1 failed | 230 passed (231)");
    expect(text).not.toContain("case 100");
    expect(r.lines.length).toBeLessThan(lines.length / 4);
  });

  it("is not applied when it would not save a quarter", () => {
    const small = ["PASS a", "PASS b", ...source(10)];
    expect(compactOutput(small)).toBeUndefined();
  });
});

describe("engine", () => {
  it("stubs the second sight of the same text and records only what was sent", () => {
    const state = emptyState();
    const store = memStore();
    const text = `${source(60).join("\n")}\n`;
    const first = transformText(text, state, cfg, store, "s1");
    expect(first.text).toBeUndefined();
    const second = transformText(text, state, cfg, store, "s2");
    expect(second.text).toMatch(/^\[ix: 60 lines identical to lines 1-60 of an earlier 60-line output/);
    expect(second.bytesOut).toBeLessThan(second.bytesIn / 10);
    expect(store.saved[0]).toBe(text);
    expect(state.lastStub?.sig).toBe("s2");
  });

  it("never dedups search results: which lines match is the answer", () => {
    const state = emptyState();
    const store = memStore();
    const file = source(60);
    transformText(file.join("\n"), state, cfg, store, "read");
    const grep = file.filter((l) => l.includes("const")).map((l, i) => `src/a.ts:${i + 1}:${l}`).join("\n");
    const out = transformText(grep, state, cfg, store, "grep", false, undefined, { search: true });
    expect(out.kind).toBe("search");
    expect(out.text).not.toContain("unchanged lines");
    expect(out.text).toContain("src/a.ts:1:");
  });

  it("never stubs lines the model was not sent (compacted away)", () => {
    const state = emptyState();
    const store = memStore();
    const log = [" RUN  v4.1.0 /repo"];
    for (let i = 0; i < 200; i++) log.push(` ✓ src/a${i}.test.ts > unique passing case number ${i} (3 ms)`);
    log.push(" FAIL  src/z.test.ts > adds", "AssertionError: expected 3 to be 4", " Test Files  1 failed | 200 passed (201)");
    const first = transformText(log.join("\n"), state, cfg, store, "t1");
    expect(first.kind).toBe("test");
    // The passing lines were compacted away, so the model never saw them: a later
    // print of them is new text, not a repeat.
    const passing = log.slice(1, 120).join("\n");
    const second = transformText(passing, state, { ...cfg, compact: false }, store, "t2");
    expect(second.text).toBeUndefined();
  });

  it("measures without applying in the holdout arm", () => {
    const state = emptyState();
    const store = memStore();
    const text = source(60).join("\n");
    transformText(text, state, cfg, store, "a", true);
    const second = transformText(text, state, cfg, store, "b", true);
    expect(second.text).toBeUndefined();
    expect(second.kind).toBe("dedup");
    expect(state.stats["holdout:dedup"].calls).toBe(1);
    expect(state.lastStub).toBeUndefined();
  });

  it("stubs an exact re-read of an unchanged range, and only that", () => {
    const state = emptyState();
    const store = memStore();
    const content = source(80).join("\n");
    expect(transformRead("a.ts|1|80", content, state, cfg, store, "r1").text).toBeUndefined();
    state.n++;
    expect(transformRead("a.ts|1|80", content, state, cfg, store, "r2").text).toMatch(/unchanged since you last read it/);
    expect(transformRead("a.ts|1|80", `${content}\n// edited`, state, cfg, store, "r3").text).toBeUndefined();
  });

  it("leaves a long file dump whole unless IX_RT_LONG=1", () => {
    const state = emptyState();
    const dump = source(800).join("\n");
    expect(transformText(dump, state, cfg, memStore(), "cat").text).toBeUndefined();
    expect(transformText(dump, emptyState(), runtimeConfig({ IX_RT_LONG: "1" }), memStore(), "cat").kind).toBe("long");
  });

  it("turns everything off with IX_RT_* switches", () => {
    expect(runtimeConfig({ IX_RT: "0" }).enabled).toBe(false);
    expect(runtimeConfig({ IX_RT_DEDUP: "0" }).dedup).toBe(false);
    expect(runtimeConfig({ IX_RT_HOLDOUT: "0.25" }).holdout).toBe(0.25);
    expect(runtimeConfig({ IX_RT_HOLDOUT: "7" }).holdout).toBe(1);
  });

  it("puts a stable share of sessions in the holdout", () => {
    let held = 0;
    for (let i = 0; i < 4000; i++) if (armFor(`session-${i}`, 0.1) === "holdout") held++;
    expect(held / 4000).toBeGreaterThan(0.08);
    expect(held / 4000).toBeLessThan(0.12);
    expect(armFor("same", 0.1)).toBe(armFor("same", 0.1));
  });
});

describe("ix hook runtime --host claude", () => {
  function env(): NodeJS.ProcessEnv {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-rt-"));
    return { IX_HOME: home, IX_HOOK_STATE_DIR: path.join(home, "hook-state"), IX_RT_HOLDOUT: "0" };
  }
  const post = (tool: string, input: unknown, response: unknown, session = "s-1") => JSON.stringify({
    session_id: session, cwd: "/repo", hook_event_name: "PostToolUse", tool_name: tool, tool_input: input, tool_response: response,
  });
  const readResponse = (content: string) => ({
    type: "text", file: { filePath: "/repo/big.ts", content, numLines: content.split("\n").length, startLine: 1, totalLines: 400 },
  });

  it("replaces a repeated Read with a stub in Claude Code's own shape, and shows the original on request", () => {
    const e = env();
    const content = source(120).join("\n");
    expect(handleClaudeRuntimeEvent(post("Read", { file_path: "/repo/big.ts" }, readResponse(content)), { host: "claude", env: e })).toBeUndefined();
    const out = handleClaudeRuntimeEvent(post("Read", { file_path: "/repo/big.ts" }, readResponse(content)), { host: "claude", env: e });
    const parsed = JSON.parse(out!);
    const replaced = parsed.hookSpecificOutput.updatedToolOutput;
    expect(parsed.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(replaced.type).toBe("text");
    expect(replaced.file.filePath).toBe("/repo/big.ts");
    expect(replaced.file.content).toMatch(/^\[ix: unchanged since you last read it in this session/);
    const id = /ix show ([0-9a-f]{12})/.exec(replaced.file.content)![1];
    expect(readOriginal(id, e)).toBe(content);
  });

  it("gives the full text when the model asks again right after a stub", () => {
    const e = env();
    const content = source(120).join("\n");
    const ev = post("Read", { file_path: "/repo/big.ts" }, readResponse(content));
    handleClaudeRuntimeEvent(ev, { host: "claude", env: e });
    expect(handleClaudeRuntimeEvent(ev, { host: "claude", env: e })).toBeDefined();
    expect(handleClaudeRuntimeEvent(ev, { host: "claude", env: e })).toBeUndefined();
  });

  it("dedups Bash output against an earlier Read, keeping the Bash shape", () => {
    const e = env();
    const content = source(100).join("\n");
    handleClaudeRuntimeEvent(post("Read", { file_path: "/repo/big.ts" }, readResponse(content)), { host: "claude", env: e });
    const catN = `${source(100).map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join("\n")}\n`;
    const out = handleClaudeRuntimeEvent(post("Bash", { command: "cat -n big.ts" }, {
      stdout: catN, stderr: "", interrupted: false, isImage: false, noOutputExpected: false,
    }), { host: "claude", env: e });
    const replaced = JSON.parse(out!).hookSpecificOutput.updatedToolOutput;
    expect(replaced.stdout).toMatch(/\[ix: 100 lines \(source lines 1-100\) identical to lines 1-100 of the 100-line output of `Read \/repo\/big.ts`/);
    expect(replaced).toMatchObject({ stderr: "", interrupted: false, isImage: false, noOutputExpected: false });
  });

  it("forgets what was sent when the context is compacted", () => {
    const e = env();
    const content = source(120).join("\n");
    const ev = post("Read", { file_path: "/repo/big.ts" }, readResponse(content));
    handleClaudeRuntimeEvent(ev, { host: "claude", env: e });
    handleClaudeRuntimeEvent(JSON.stringify({ session_id: "s-1", hook_event_name: "PreCompact", trigger: "auto" }), { host: "claude", env: e });
    expect(handleClaudeRuntimeEvent(ev, { host: "claude", env: e })).toBeUndefined();
    const state = loadRuntimeState(runtimeStatePath("claude", "s-1", e));
    expect(state.stats.pass.calls).toBeGreaterThanOrEqual(2);
  });

  it("passes everything through when IX_RT=0, and on payloads it does not understand", () => {
    const e = { ...env(), IX_RT: "0" };
    const content = source(120).join("\n");
    const ev = post("Read", { file_path: "/repo/big.ts" }, readResponse(content));
    handleClaudeRuntimeEvent(ev, { host: "claude", env: e });
    expect(handleClaudeRuntimeEvent(ev, { host: "claude", env: e })).toBeUndefined();
    expect(handleClaudeRuntimeEvent("not json", { host: "claude", env: env() })).toBeUndefined();
    expect(handleClaudeRuntimeEvent(post("Glob", {}, { filenames: ["a"] }), { host: "claude", env: env() })).toBeUndefined();
  });

  it("keeps Grep's shape when it compacts a search", () => {
    const e = env();
    const content = Array.from({ length: 60 }, (_, i) => `src/routes.ts:${i + 1}:  router.get("/v1/thing${i}", handle${i});`).join("\n");
    const out = handleClaudeRuntimeEvent(post("Grep", { pattern: "router.get", output_mode: "content" }, {
      mode: "content", numFiles: 1, filenames: [], content, numLines: 60, totalLines: 60,
    }), { host: "claude", env: e });
    const replaced = JSON.parse(out!).hookSpecificOutput.updatedToolOutput;
    expect(replaced.mode).toBe("content");
    expect(replaced.content).toContain("[ix: +54 more matches in src/routes.ts at lines 7,8,9,");
    expect(replaced.numLines).toBe(replaced.content.split("\n").length);
  });
});

describe("output store", () => {
  it("stores by content and refuses ids it never issued", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-store-"));
    const e = { IX_HOME: home };
    const id = saveOriginal("hello", e)!;
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(saveOriginal("hello", e)).toBe(id);
    expect(readOriginal(id, e)).toBe("hello");
    expect(readOriginal("../../etc/passwd", e)).toBeUndefined();
  });
});
