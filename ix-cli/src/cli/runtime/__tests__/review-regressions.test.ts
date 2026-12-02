// Copyright 2026 Ix Infrastructure Inc.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { compactOutput, compactSearch, compactTestLog, looksLikeSearch } from "../compact.js";
import { runtimeConfig } from "../config.js";
import { dedupLines, shingleKeys } from "../dedup.js";
import { isShowCommand, MAX_TRANSFORM_BYTES, transformText } from "../engine.js";
import type { Store } from "../engine.js";
import { processExecOutput, signalStatus } from "../exec.js";
import { handleClaudeRuntimeEvent } from "../hook.js";
import { emptyState } from "../state.js";

/**
 * One test per finding of the review of #1200: each failure mode where the
 * runtime could hide or misreport something the model needs.
 */

const cfg = { ...runtimeConfig({}), holdout: 0 };
const store = (): Store => ({ save: () => "abcdefabcdef" });
const lines = (n: number, f = (i: number) => `export const item${i} = makeThing(${i}, "value-${i}");`) => Array.from({ length: n }, (_, i) => f(i + 1));

function env(): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-rt-review-"));
  return { IX_HOME: home, IX_HOOK_STATE_DIR: path.join(home, "hook-state"), IX_RT_HOLDOUT: "0" };
}

describe("dedup never hides a change to text already shown", () => {
  it("shows where lines were deleted", () => {
    const before = lines(30);
    const after = [...before.slice(0, 9), ...before.slice(14)];
    const r = dedupLines(after, new Set(shingleKeys(before)), { minRunLines: 8, outputId: "x" });
    const text = r.lines.join("\n");
    // Neither stub spans the deletion: the run before it ends at line 9, and says what is missing.
    expect(r.lines[0]).toMatch(/^\[ix: 9 unchanged lines .*the next lines were not next to these before/);
    expect(text).toContain("16 unchanged lines");
  });

  it("does not let a listing that lost files read as unchanged", () => {
    const before = lines(20, (i) => `src/components/widget-${i}.tsx`);
    const after = before.filter((_, i) => i !== 7 && i !== 13);
    const r = dedupLines(after, new Set(shingleKeys(before)), { minRunLines: 5, outputId: "x" });
    expect(r.lines.filter((l) => l.includes("the next lines were not next to these before"))).toHaveLength(2);
  });

  it("sees a change to a trivial line (a deleted closing brace)", () => {
    const before = lines(30, (i) => (i % 4 === 0 ? "}" : `  call${i}(argument${i});`));
    const after = [...before.slice(0, 11), ...before.slice(12)];
    const r = dedupLines(after, new Set(shingleKeys(before)), { minRunLines: 8, outputId: "x" });
    expect(r.lines.join("\n")).toContain("the next lines were not next to these before");
  });

  it("never makes a window across one of its own markers", () => {
    const sent = [...lines(5), "[ix: 40 unchanged lines already shown]", ...lines(5).map((l) => `${l} // b`)];
    const keys = new Set(shingleKeys(sent));
    const joined = [...lines(5).slice(3), ...lines(5).map((l) => `${l} // b`).slice(0, 2)];
    expect(dedupLines(joined, keys, { minRunLines: 3, outputId: "x" }).collapsedLines).toBe(0);
  });
});

describe("ix show is never shortened again", () => {
  it("recognises ix show however it is run", () => {
    expect(isShowCommand("ix show 0123456789ab")).toBe(true);
    expect(isShowCommand("cd /repo && ix show 0123456789ab | head")).toBe(true);
    expect(isShowCommand("'/usr/bin/node' '/opt/ix/dist/cli/main.js' show 0123456789ab")).toBe(true);
    expect(isShowCommand("echo ix show me")).toBe(false);
    expect(isShowCommand("cat /home/u/.ix/runtime/out/0123456789ab.txt")).toBe(true);
  });

  it("passes Claude Code's Bash output of ix show through", () => {
    const e = env();
    const big = lines(80).join("\n");
    const bash = (command: string) => JSON.stringify({
      session_id: "s", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command },
      tool_response: { stdout: big, stderr: "", interrupted: false, isImage: false },
    });
    handleClaudeRuntimeEvent(bash("cat a.ts"), { host: "claude", env: e });
    expect(handleClaudeRuntimeEvent(bash("ix show 0123456789ab"), { host: "claude", env: e })).toBeUndefined();
  });

  it("points every marker at the original's file, which reads back whole", () => {
    const e = env();
    const big = lines(80).join("\n");
    const bash = (command: string) => JSON.stringify({
      session_id: "s", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command },
      tool_response: { stdout: big, stderr: "", interrupted: false, isImage: false },
    });
    handleClaudeRuntimeEvent(bash("cat a.ts"), { host: "claude", env: e });
    const stub = JSON.parse(handleClaudeRuntimeEvent(bash("cat a.ts | head -80"), { host: "claude", env: e })!).hookSpecificOutput.updatedToolOutput.stdout;
    const file = /full output: (\S+\.txt) \(or: ix show [0-9a-f]{12}\)/.exec(stub)![1];
    expect(fs.readFileSync(file, "utf-8")).toBe(big);
    const read = JSON.stringify({
      session_id: "s", hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: file },
      tool_response: { type: "text", file: { filePath: file, content: big, numLines: 80, startLine: 1, totalLines: 80 } },
    });
    expect(handleClaudeRuntimeEvent(read, { host: "claude", env: e })).toBeUndefined();
  });

  it("passes Codex's ix show and an immediate repeat of a shortened command through", () => {
    const e = env();
    const file = lines(80).join("\n");
    expect(processExecOutput(file, { session: "c", command: "cat a.ts", env: e })).toBe(file);
    expect(processExecOutput(file, { session: "c", command: "ix show 0123456789ab", env: e })).toBe(file);
    expect(processExecOutput(file, { session: "c", command: "sed -n 1,80p a.ts", env: e })).not.toBe(file);
    expect(processExecOutput(file, { session: "c", command: "sed -n 1,80p a.ts", env: e })).toBe(file);
  });
});

describe("test and build output is never mistaken for search", () => {
  it("keeps a pytest -v failure, its traceback and the totals", () => {
    const log = [
      "============================= test session starts ==============================",
      ...lines(60, (i) => `tests/test_api.py::test_case_${i} PASSED                          [ ${i}%]`),
      "tests/test_api.py::test_broken FAILED                         [100%]",
      "=================================== FAILURES ===================================",
      "_________________________________ test_broken __________________________________",
      "    def test_broken():",
      ">       assert compute(2) == 5",
      "E       assert 4 == 5",
      "tests/test_api.py:42: AssertionError",
      "=========================== short test summary info ============================",
      "FAILED tests/test_api.py::test_broken - assert 4 == 5",
      "========================= 1 failed, 60 passed in 0.52s =========================",
    ];
    expect(looksLikeSearch(log)).toBe(false);
    const r = compactOutput(log)!;
    expect(r.kind).toBe("test");
    const text = r.lines.join("\n");
    for (const s of ["assert 4 == 5", "tests/test_api.py:42: AssertionError", "1 failed, 60 passed", "FAILED tests/test_api.py::test_broken"]) {
      expect(text).toContain(s);
    }
  });

  it("leaves compiler diagnostics whole: every error and its location", () => {
    const tsc = lines(60, (i) => `src/mod${i}.ts:${i}:5: error TS2322: Type 'string' is not assignable to type 'number'.`);
    expect(looksLikeSearch(tsc)).toBe(false);
    expect(compactSearch(tsc)).toBeUndefined();
  });

  it("keeps every failure even past the context budget, and never calls them passing", () => {
    const log = [" RUN  v4.1.0 /repo"];
    for (let f = 0; f < 120; f++) {
      log.push(` FAIL  src/t${f}.test.ts > case ${f}`, `AssertionError: expected ${f} to be ${f + 1}`);
      for (let k = 0; k < 6; k++) log.push(`    at frame${k} (src/t${f}.test.ts:${k + 1}:1)`);
      for (let k = 0; k < 10; k++) log.push(` ✓ src/ok${f}-${k}.test.ts > fine (1 ms)`);
    }
    log.push(" Test Files  120 failed | 1200 passed (1320)");
    const r = compactTestLog(log)!;
    const text = r.lines.join("\n");
    for (let f = 0; f < 120; f++) expect(text).toContain(`FAIL  src/t${f}.test.ts > case ${f}`);
    expect(text).not.toContain("passing or progress");
  });

  it("knows TypeError, KeyError and a Rust panic for failures", () => {
    const tail = ["Traceback (most recent call last):", '  File "app.py", line 3, in <module>', "    main()", "KeyError: 'user_id'"];
    const log = [" RUN  pytest", ...lines(100, (i) => `tests/t.py::case_${i} PASSED`), ...tail, ...lines(40, (i) => `tests/u.py::more_${i} PASSED`), "1 failed, 140 passed"];
    expect(compactTestLog(log)!.lines.join("\n")).toContain("KeyError: 'user_id'");
    const rust = ["running 50 tests", ...lines(50, (i) => `test t${i} ... ok`), "thread 'main' panicked at src/lib.rs:12:5:", "test result: FAILED. 49 passed; 1 failed"];
    expect(compactTestLog(rust)?.lines.join("\n") ?? rust.join("\n")).toContain("panicked at src/lib.rs:12:5");
  });
});

describe("search compaction keeps every location", () => {
  it("keeps the line numbers of a line repeated in one file", () => {
    const grep = lines(40, (i) => `src/db/tx.ts:${i * 3}:    await tx.commit();`);
    const text = compactSearch(grep)!.lines.join("\n");
    expect(text).toContain("src/db/tx.ts:3:");
    expect(text).toContain(`lines ${Array.from({ length: 39 }, (_, i) => (i + 2) * 3).join(",")}`);
  });

  it("names the files past the cap", () => {
    const grep = Array.from({ length: 40 }, (_, f) => lines(2, (i) => `src/f${f}.ts:${i}:  useThing(${f});`)).flat();
    expect(compactSearch(grep)!.lines.at(-1)).toContain("src/f39.ts (2)");
  });
});

describe("nothing is replaced without a stored original, or past the size bound", () => {
  it("passes through when the original could not be stored", () => {
    const state = emptyState();
    const text = lines(80).join("\n");
    const broken: Store = { save: () => undefined };
    transformText(text, state, cfg, broken, "a");
    expect(transformText(text, state, cfg, broken, "b").text).toBeUndefined();
  });

  it("passes very large outputs through", () => {
    const state = emptyState();
    const huge = "x".repeat(MAX_TRANSFORM_BYTES + 1);
    expect(transformText(huge, state, cfg, store(), "a").text).toBeUndefined();
  });
});

describe("a subagent's reads are not the main agent's", () => {
  it("keeps separate memos per agent_id", () => {
    const e = env();
    const content = lines(120).join("\n");
    const read = (agent?: string) => JSON.stringify({
      session_id: "s", ...(agent ? { agent_id: agent } : {}), hook_event_name: "PostToolUse", tool_name: "Read",
      tool_input: { file_path: "/r/a.ts" }, tool_response: { type: "text", file: { filePath: "/r/a.ts", content, numLines: 120, startLine: 1, totalLines: 120 } },
    });
    handleClaudeRuntimeEvent(read("sub-1"), { host: "claude", env: e });
    expect(handleClaudeRuntimeEvent(read(), { host: "claude", env: e })).toBeUndefined();
    expect(handleClaudeRuntimeEvent(read("sub-1"), { host: "claude", env: e })).toBeDefined();
  });
});

// POSIX signal numbers: ix x runs only where Codex runs a POSIX shell, never on Windows.
describe.skipIf(process.platform === "win32")("ix x exit statuses", () => {
  it("reports a signal the way a shell does", () => {
    expect(signalStatus("SIGTERM")).toBe(143);
    expect(signalStatus("SIGSEGV")).toBe(139);
    expect(signalStatus("SIGPIPE")).toBe(141);
  });
});
