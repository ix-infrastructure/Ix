// Copyright 2026 Ix Infrastructure Inc.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { compactOutput, compactSearch, compactTestLog, looksLikeSearch } from "../compact.js";
import { runtimeConfig } from "../config.js";
import { dedupLines, lineKeys } from "../dedup.js";
import type { Emission } from "../dedup.js";
import { CODEX_VISIBLE_BYTES, isShowCommand, MAX_TRANSFORM_BYTES, transformText } from "../engine.js";
import type { Store } from "../engine.js";
import { processExecOutput, signalStatus } from "../exec.js";
import { handleClaudeRuntimeEvent } from "../hook.js";
import { emptyState } from "../state.js";

/**
 * One test per finding of the review of #1200: each failure mode where the
 * runtime could hide or misreport something the model needs.
 */

const cfg = { ...runtimeConfig({}), holdout: 0 };
const memoOf = (...outputs: string[][]): Emission[] => outputs.map((o, k) => ({ step: k + 1, keys: lineKeys(o) }));
const store = (): Store => ({ save: () => "abcdefabcdef" });
const lines = (n: number, f = (i: number) => `export const item${i} = makeThing(${i}, "value-${i}");`) => Array.from({ length: n }, (_, i) => f(i + 1));

function env(): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-rt-review-"));
  return { IX_HOME: home, IX_HOOK_STATE_DIR: path.join(home, "hook-state"), IX_RT_HOLDOUT: "0" };
}

describe("dedup never hides a change to text already shown", () => {
  it("shows a deletion as two slices whose earlier line ranges do not meet", () => {
    const before = lines(30);
    const after = [...before.slice(0, 9), ...before.slice(14)];
    const r = dedupLines(after, memoOf(before), { minRunLines: 8, outputId: "x" });
    expect(r.lines).toEqual([
      "[ix: 9 lines identical to lines 1-9 of the 30-line output at step 1; full output: x]",
      "[ix: 16 lines identical to lines 15-30 of the 30-line output at step 1; full output: x]",
    ]);
  });

  it("shows a listing that lost files by the gaps in its ranges", () => {
    const before = lines(20, (i) => `src/components/widget-${i}.tsx`);
    const after = before.filter((_, i) => i !== 7 && i !== 13);
    const r = dedupLines(after, memoOf(before), { minRunLines: 5, outputId: "x" });
    expect(r.lines.join("\n")).toContain("lines 1-7 of the 20-line output");
    expect(r.lines.join("\n")).toContain("lines 9-13 of the 20-line output");
  });

  it("never stitches one slice from text that came from different places (round 2, finding 3)", () => {
    const block = (name: string) => [`func ${name}() error {`, `\tv, err := load${name}()`, "\tif err != nil {", "\t\treturn err", "\t}", `\treturn use${name}(v)`, "}"];
    const before = [...block("A"), ...block("B"), ...block("C"), ...block("D")];
    const after = [...block("A"), ...block("D")];
    const r = dedupLines(after, memoOf(before), { minRunLines: 5, outputId: "x" });
    // A is lines 1-7 and D is lines 22-28: never one 14-line slice.
    expect(r.lines).toEqual([
      "[ix: 7 lines identical to lines 1-7 of the 28-line output at step 1; full output: x]",
      "[ix: 7 lines identical to lines 22-28 of the 28-line output at step 1; full output: x]",
    ]);
  });

  it("says where a slice sits in the earlier output, so a cut start or end is visible (finding 4)", () => {
    const before = lines(40);
    const r = dedupLines(before.slice(0, 20), memoOf(before), { minRunLines: 8, outputId: "x" });
    expect(r.lines).toEqual(["[ix: 20 lines identical to lines 1-20 of the 40-line output at step 1; full output: x]"]);
    const r2 = dedupLines(before.slice(20), memoOf(before), { minRunLines: 8, outputId: "x" });
    expect(r2.lines).toEqual(["[ix: 20 lines identical to lines 21-40 of the 40-line output at step 1; full output: x]"]);
  });

  it("re-reading an unchanged file is one slice, with no note of a change (finding 5)", () => {
    const file = lines(60, (i) => (i % 3 === 0 ? "}" : i % 3 === 1 ? "" : `  step${i}(x);`));
    const r = dedupLines(file, memoOf(file), { minRunLines: 8, outputId: "x" });
    expect(r.lines).toEqual(["[ix: 60 lines identical to lines 1-60 of the 60-line output at step 1; full output: x]"]);
  });

  it("never matches across one of its own markers", () => {
    const sent = [...lines(5), "[ix: 40 lines identical to lines 1-40 of the 40-line output at step 1]", ...lines(5).map((l) => `${l} // b`)];
    const joined = [...lines(5).slice(3), ...lines(5).map((l) => `${l} // b`).slice(0, 2)];
    expect(dedupLines(joined, memoOf(sent), { minRunLines: 3, outputId: "x" }).collapsedLines).toBe(0);
  });

  it("never dedups output that reports a failure: a repeated failure reads as a failure (finding 2)", () => {
    const state = emptyState();
    const log = [" RUN  v4.1.0 /repo", ...lines(30, (i) => ` ✓ src/a${i}.test.ts > ok (1 ms)`), " FAIL  src/z.test.ts > adds", "AssertionError: expected 3 to be 4",
      "    at src/z.test.ts:12:5", " Test Files  1 failed | 30 passed (31)", "      Tests  1 failed | 30 passed (31)"];
    transformText(log.join("\n"), state, { ...cfg, compact: false }, store(), "t1");
    const again = transformText(log.join("\n"), state, { ...cfg, compact: false }, store(), "t2");
    expect(again.text).toBeUndefined();
  });
});

describe("stubs cite the line numbers of the output itself", () => {
  it("numbers a slice of a partly shortened output as that output's own lines", () => {
    const state = emptyState();
    const file = lines(200);
    state.n = 1; transformText(file.slice(0, 80).join("\n"), state, { ...cfg, compact: false }, store(), "a");
    state.n = 2; transformText(file.join("\n"), state, { ...cfg, compact: false }, store(), "b");
    state.n = 3;
    const out = transformText(file.slice(149, 180).join("\n"), state, { ...cfg, compact: false }, store(), "c");
    expect(out.text).toMatch(/^\[ix: 31 lines identical to lines 150-180 of the 200-line output at step 2/);
  });
});

describe("output the host cut is never treated as seen (round 2, finding 1)", () => {
  it("passes Claude Code output it persisted to disk through, and records none of it", () => {
    const e = env();
    const head = lines(500).join("\n").slice(0, 30_000);
    const bash = (stdout: string, extra: Record<string, unknown> = {}) => JSON.stringify({
      session_id: "s", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "seq 1 100000" },
      tool_response: { stdout, stderr: "", interrupted: false, isImage: false, ...extra },
    });
    expect(handleClaudeRuntimeEvent(bash(head, { persistedOutputPath: "/tmp/x.txt", persistedOutputSize: 588895 }), { host: "claude", env: e })).toBeUndefined();
    // The model saw a 2 KB preview at most: a later print of the same lines is new to it.
    expect(handleClaudeRuntimeEvent(bash(lines(120).join("\n")), { host: "claude", env: e })).toBeUndefined();
  });

  it("for Codex, records only the head and tail of an output too long to be shown whole, with true line numbers", () => {
    const state = emptyState();
    const big = lines(2000);
    transformText(big.join("\n"), state, { ...cfg, compact: false }, store(), "a", false, CODEX_VISIBLE_BYTES);
    const middle = big.slice(900, 1000).join("\n");
    expect(transformText(middle, state, { ...cfg, compact: false }, store(), "b", false, CODEX_VISIBLE_BYTES).text).toBeUndefined();
    const tail = big.slice(1980).join("\n");
    expect(transformText(tail, state, { ...cfg, compact: false }, store(), "c", false, CODEX_VISIBLE_BYTES).text)
      .toMatch(/^\[ix: 20 lines identical to lines 1981-2000 of the 2000-line output at step 0/);
  });

  it("for Claude Code, records a long output whole: the model was shown all of it", () => {
    const state = emptyState();
    const big = lines(2000);
    transformText(big.join("\n"), state, { ...cfg, compact: false }, store(), "a");
    expect(transformText(big.slice(900, 1000).join("\n"), state, { ...cfg, compact: false }, store(), "b").text)
      .toMatch(/^\[ix: 100 lines identical to lines 901-1000 of the 2000-line output/);
  });
});

describe("ix show is never shortened again", () => {
  it("recognises ix show however it is run", () => {
    expect(isShowCommand("ix show 0123456789ab")).toBe(true);
    expect(isShowCommand("cd /repo && ix show 0123456789ab | head")).toBe(true);
    expect(isShowCommand("'/usr/bin/node' '/opt/ix/dist/cli/main.js' show 0123456789ab")).toBe(true);
    expect(isShowCommand("echo ix show me")).toBe(false);
    expect(isShowCommand("cat /home/u/.ix/runtime/out/0123456789ab.txt")).toBe(true);
    expect(isShowCommand('x=`ix show 0123456789ab`; echo "$x"')).toBe(true);
    expect(isShowCommand('x=$(ix show 0123456789ab)')).toBe(true);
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

  it("leaves mypy and ruff output whole (round 2, finding 6)", () => {
    const mypy = lines(20, (i) => `app/service.py:${50 + i}: error: Incompatible return value type (got "str", expected "int")  [return-value]`);
    const ruff = lines(20, (i) => `app/models.py:${i}:1: F401 \`os\` imported but unused`);
    for (const out of [mypy, ruff]) {
      expect(looksLikeSearch(out)).toBe(false);
      expect(compactSearch(out)).toBeUndefined();
    }
    // An identifier that happens to end in digits is still a search hit.
    expect(looksLikeSearch(lines(10, (i) => `src/a.ts:${i}:item12 = load(${i});`))).toBe(true);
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
