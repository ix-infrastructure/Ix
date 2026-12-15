// Copyright 2026 Ix Infrastructure Inc.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { compactOutput, compactSearch, compactTestLog, looksLikeSearch } from "../compact.js";
import { runtimeConfig } from "../config.js";
import { dedupLines, lineKeys } from "../dedup.js";
import type { Emission } from "../dedup.js";
import { CODEX_VISIBLE_BYTES, isSearchCommand, isShowCommand, MAX_TRANSFORM_BYTES, transformText } from "../engine.js";
import type { Store } from "../engine.js";
import { processExecOutput, signalStatus } from "../exec.js";
import { handleClaudeRuntimeEvent } from "../hook.js";
import { emptyState } from "../state.js";
import { normalizeLine } from "../text.js";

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
      "[ix: 9 lines identical to lines 1-9 of an earlier 30-line output; full output: x]",
      "[ix: 16 lines identical to lines 15-30 of an earlier 30-line output; full output: x]",
    ]);
  });

  it("shows a listing that lost files by the gaps in its ranges", () => {
    const before = lines(20, (i) => `src/components/widget-${i}.tsx`);
    const after = before.filter((_, i) => i !== 7 && i !== 13);
    const r = dedupLines(after, memoOf(before), { minRunLines: 5, outputId: "x" });
    expect(r.lines.join("\n")).toContain("lines 1-7 of an earlier 20-line output");
    expect(r.lines.join("\n")).toContain("lines 9-13 of an earlier 20-line output");
  });

  it("never stitches one slice from text that came from different places (round 2, finding 3)", () => {
    const block = (name: string) => [`func ${name}() error {`, `\tv, err := load${name}()`, "\tif err != nil {", "\t\treturn err", "\t}", `\treturn use${name}(v)`, "}"];
    const before = [...block("A"), ...block("B"), ...block("C"), ...block("D")];
    const after = [...block("A"), ...block("D")];
    const r = dedupLines(after, memoOf(before), { minRunLines: 5, outputId: "x" });
    // A is lines 1-7 and D is lines 22-28: never one 14-line slice.
    expect(r.lines).toEqual([
      "[ix: 7 lines identical to lines 1-7 of an earlier 28-line output; full output: x]",
      "[ix: 7 lines identical to lines 22-28 of an earlier 28-line output; full output: x]",
    ]);
  });

  it("says where a slice sits in the earlier output, so a cut start or end is visible (finding 4)", () => {
    const before = lines(40);
    const r = dedupLines(before.slice(0, 20), memoOf(before), { minRunLines: 8, outputId: "x" });
    expect(r.lines).toEqual(["[ix: 20 lines identical to lines 1-20 of an earlier 40-line output; full output: x]"]);
    const r2 = dedupLines(before.slice(20), memoOf(before), { minRunLines: 8, outputId: "x" });
    expect(r2.lines).toEqual(["[ix: 20 lines identical to lines 21-40 of an earlier 40-line output; full output: x]"]);
  });

  it("re-reading an unchanged file is one slice, with no note of a change (finding 5)", () => {
    const file = lines(60, (i) => (i % 3 === 0 ? "}" : i % 3 === 1 ? "" : `  step${i}(x);`));
    const r = dedupLines(file, memoOf(file), { minRunLines: 8, outputId: "x" });
    expect(r.lines).toEqual(["[ix: 60 lines identical to lines 1-60 of an earlier 60-line output; full output: x]"]);
  });

  it("never matches across one of its own markers", () => {
    const sent = [...lines(5), "[ix: 40 lines identical to lines 1-40 of an earlier 40-line output]", ...lines(5).map((l) => `${l} // b`)];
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
    expect(out.text).toMatch(/^\[ix: 31 lines identical to lines 150-180 of an earlier 200-line output/);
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
      .toMatch(/^\[ix: 20 lines identical to lines 1981-2000 of an earlier 2000-line output/);
  });

  it("for Claude Code, records a long output whole: the model was shown all of it", () => {
    const state = emptyState();
    const big = lines(2000);
    transformText(big.join("\n"), state, { ...cfg, compact: false }, store(), "a");
    expect(transformText(big.slice(900, 1000).join("\n"), state, { ...cfg, compact: false }, store(), "b").text)
      .toMatch(/^\[ix: 100 lines identical to lines 901-1000 of an earlier 2000-line output/);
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

// --- review round 3 ----------------------------------------------------------

describe("round 3: compiler and linter output is never compacted as search results", () => {
  const go = ["# example.com/app/internal/server",
    ...Array.from({ length: 30 }, (_, i) => `./internal/server/handler.go:${10 + i * 3}:${2 + (i % 7)}: undefined: helperFunction${i} in call to processRequest`),
    ...Array.from({ length: 10 }, (_, i) => `./internal/server/routes.go:${20 + i}:5: cannot use v${i} (variable of type int) as string value in argument to register`)];

  it("keeps every go build error when the request was not a search", () => {
    const o = transformText(`${go.join("\n")}\n`, emptyState(), cfg, store(), "go");
    expect(o.kind).not.toBe("search");
    for (let i = 0; i < 30; i++) expect(o.text ?? go.join("\n")).toContain(`helperFunction${i} `);
  });

  it("decides search from the request: a grep filtering a build is not one", () => {
    expect(isSearchCommand("rg -n foo src")).toBe(true);
    expect(isSearchCommand("cd repo && git grep -n foo")).toBe(true);
    expect(isSearchCommand("LC_ALL=C grep -rn foo . | head -50")).toBe(true);
    expect(isSearchCommand("go build ./... 2>&1 | grep undefined")).toBe(false);
    expect(isSearchCommand("npm test")).toBe(false);
  });

  it("never folds a line that reports an error into a count, even in a search", () => {
    const es = Array.from({ length: 20 }, (_, i) => `/repo/src/app.js:${i + 1}:10: 'var${i}' is assigned a value but never used. [Error/no-unused-vars]`);
    const r = compactSearch(es);
    expect(r === undefined || r.lines.filter((l) => l.includes("[Error/")).length === 20).toBe(true);
  });
});

describe("round 3: Codex visibility counts the bytes of Ix's own markers", () => {
  it("never stubs text from the middle Codex cut, even when stubs filled the head", () => {
    const where = "/Users/someone/.ix/runtime/out/0123456789ab.txt (or: ix show 0123456789ab)";
    const st: Store = { save: () => where };
    const s = emptyState();
    const old = (g: number) => Array.from({ length: 12 }, (_, i) => `old block ${g} line ${i} xxxxxxxxxxxxxxxxxxxx`);
    const neu = (g: number) => Array.from({ length: 8 }, (_, i) => `new ${g}.${i} yyyyyyyyyyyyyyyyy`);
    for (let g = 0; g < 60; g++) { s.n++; transformText(`${old(g).join("\n")}\n`, s, cfg, st, `o${g}`, false, CODEX_VISIBLE_BYTES); }
    s.n++;
    const big: string[] = [];
    for (let g = 0; g < 60; g++) big.push(...neu(g), ...old(g));
    const sent = transformText(`${big.join("\n")}\n`, s, cfg, st, "big", false, CODEX_VISIBLE_BYTES).text!;
    expect(Buffer.byteLength(sent)).toBeGreaterThan(CODEX_VISIBLE_BYTES);
    const head = Buffer.from(sent).subarray(0, CODEX_VISIBLE_BYTES / 2).toString();
    const lastVisible = Math.max(...[...head.matchAll(/new (\d+)\.7/g)].map((m) => Number(m[1])));
    s.n++;
    const again = transformText(["header", ...neu(lastVisible + 2), "trailer"].join("\n"), s, cfg, st, "x", false, CODEX_VISIBLE_BYTES);
    expect(again.text ?? "").not.toContain("identical to");
  });
});

describe("round 3: what was sent is tracked, not reconstructed", () => {
  it("cites the copy of a repeated block the model saw, not the one compacted away", () => {
    const banner = Array.from({ length: 10 }, (_, i) => `  shared setup step ${i}: configuring environment variable SETTING_${i}`);
    const log = ["> monorepo@1.0.0 test", "> turbo run test", "", "PASS packages/a/src/a.test.ts",
      ...Array.from({ length: 6 }, (_, i) => `  filler a ${i}`), ...banner,
      ...Array.from({ length: 55 }, (_, i) => `  ✓ package a test case number ${i} works (${i} ms)`), ...banner,
      "PASS packages/b/src/b.test.ts", ...Array.from({ length: 9 }, (_, i) => `  ✓ package b case ${i}`),
      "Test Files  2 passed (2)", "     Tests  64 passed (64)", "  Duration  1.2s", "", "done"];
    const s = emptyState(); s.n = 1;
    const first = transformText(`${log.join("\n")}\n`, s, cfg, store(), "a");
    expect(first.kind).toBe("test");
    const keys = s.emissions[0].keys;
    expect(keys.slice(10, 20).every((k) => k === "~")).toBe(true);
    s.n = 2;
    const later = transformText(["Some other command output:", ...banner, "end of config dump here"].join("\n"), s, cfg, store(), "b");
    if (later.text !== undefined) expect(later.text).not.toMatch(/identical to lines 11-20 /);
  });
});

describe("round 3: decoration is only what a tool adds", () => {
  it("keeps timestamps, record fields and id columns as text", () => {
    expect(normalizeLine("[10:00:03] msg")).toBe("[10:00:03] msg");
    expect(normalizeLine("user:1001:email")).toBe("user:1001:email");
    expect(normalizeLine("101\tname")).toBe("101\tname");
    expect(normalizeLine("    12\tconst x")).toBe("const x");
    expect(normalizeLine("src/my-file.ts-13-ctx")).toBe("ctx");
  });

  it("does not call a newer log tail identical to an older one", () => {
    const log = (h: number) => Array.from({ length: 12 }, (_, i) => `[${h}:${String(i).padStart(2, "0")}:03] worker heartbeat ok queue_depth=0`);
    const s = emptyState();
    s.n = 1; transformText(log(10).join("\n"), s, cfg, store(), "a");
    s.n = 2;
    expect(transformText(["tail -n 12 worker.log (later):", ...log(14)].join("\n"), s, cfg, store(), "b").text).toBeUndefined();
    const rows = (base: number) => ["id\tname\tbalance", ...Array.from({ length: 10 }, (_, i) => `${base + i}\tcustomer_${i}\tbalance_ok`)];
    const t = emptyState();
    t.n = 1; transformText(rows(1).join("\n"), t, cfg, store(), "a");
    t.n = 2;
    expect(transformText(["query 2:", ...rows(500)].join("\n"), t, cfg, store(), "b").text).toBeUndefined();
  });
});

describe("round 3: asking again never records what Claude Code cut", () => {
  it("does not stub lines past Claude Code's preview", () => {
    const e = env();
    const ev = (command: string, stdout: string, extra: Record<string, unknown> = {}) => JSON.stringify({
      hook_event_name: "PostToolUse", session_id: "s1", cwd: "/tmp", tool_name: "Bash", tool_input: { command },
      tool_response: { stdout, stderr: "", interrupted: false, ...extra },
    });
    const file = Array.from({ length: 60 }, (_, i) => `function handler_${i}() { return compute_value_${i}(input); }`);
    handleClaudeRuntimeEvent(ev("sed -n 1,60p app.js", `${file.join("\n")}\n`), { host: "claude", env: e });
    const grown = [...file, ...Array.from({ length: 30 }, (_, i) => `extra_${i}`)];
    expect(handleClaudeRuntimeEvent(ev("cat app.log", `${grown.join("\n")}\n`), { host: "claude", env: e })).toBeDefined();
    const big = [...grown, ...Array.from({ length: 600 }, (_, i) => `later log line ${i} with payload abcdefghijklmnop`)];
    const bigText = `${big.join("\n")}\n`;
    handleClaudeRuntimeEvent(ev("cat app.log", bigText.slice(0, 30000), { persistedOutputPath: "/tmp/x.txt" }), { host: "claude", env: e });
    expect(handleClaudeRuntimeEvent(ev("sed -n 300,320p app.log", `${big.slice(299, 320).join("\n")}\n`), { host: "claude", env: e })).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("round 3: a repeated signal keeps the output", () => {
  it("prints the partial output when a second SIGTERM arrives during the grace period", async () => {
    const main = path.join(__dirname, "..", "..", "main.ts");
    const child = spawn(process.execPath, ["--import", "tsx", main, "x", "--session", "twice", "--", "trap '' TERM; echo start; sleep 30"], {
      env: { ...env(), PATH: process.env.PATH, SHELL: "/bin/sh" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    await new Promise((r) => setTimeout(r, 2500));
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    child.kill("SIGTERM");
    const status = await new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    expect(out).toContain("start");
    expect(status).toBe(143);
  }, 20000);
});

// --- review round 4 ----------------------------------------------------------

describe("round 4: decoration is judged on the whole output", () => {
  const run = (a: string[], b: string[]) => {
    const s = emptyState();
    s.n++; transformText(a.join("\n"), s, cfg, store(), "a", false, undefined, { label: "ls a" });
    s.n++; return transformText(b.join("\n"), s, cfg, store(), "b", false, undefined, { label: "ls b" }).text;
  };
  it("never calls two listings of dated or numbered files identical", () => {
    const month = (m: string, n: number) => Array.from({ length: n }, (_, i) => `2024-${m}-${String(i + 1).padStart(2, "0")}.md`);
    expect(run(month("01", 31), month("02", 28))).toBeUndefined();
    const logs = (m: string) => Array.from({ length: 20 }, (_, i) => `./logs/2024-${m}-${String(i + 1).padStart(2, "0")}.md`);
    expect(run(logs("01"), logs("02"))).toBeUndefined();
  });
  it("keeps numbered status lines as text", () => {
    const status = (base: number) => Array.from({ length: 10 }, (_, i) => `${base + i}: worker pool healthy, queue depth nominal`);
    expect(run(status(0), status(100))).toBeUndefined();
  });
});

describe("round 4: a stub says which run of a repeated command it means", () => {
  it("names an older run as older", () => {
    const v1 = lines(50);
    const v2 = [...v1.slice(0, 10), ...lines(40, (i) => `export const changed${i} = other(${i});`)];
    const s = emptyState();
    s.n++; transformText(v1.join("\n"), s, cfg, store(), "1", false, undefined, { label: "cat src/items.ts" });
    s.n++; transformText(v2.join("\n"), s, cfg, store(), "2", false, undefined, { label: "cat src/items.ts" });
    s.n++;
    const o = transformText(v1.join("\n"), s, cfg, store(), "3", false, undefined, { label: "git show HEAD~1:src/items.ts" });
    expect(o.text).toContain("of `cat src/items.ts` from the run before its latest (not the latest)");
  });
});

describe("round 4: a search is a command that only searches", () => {
  it("does not take a mixed command for a search", () => {
    expect(isSearchCommand("grep -q 'go 1.22' go.mod && go vet ./...")).toBe(false);
    expect(isSearchCommand("rg -l TODO || golangci-lint run")).toBe(false);
    expect(isSearchCommand('git commit -m "wip; grep later"')).toBe(false);
    expect(isSearchCommand("cd src && rg -n foo")).toBe(true);
  });
  it("accounts for matches that carry no line numbers", () => {
    const hits = [...lines(20, (i) => `src/server/routes.ts:  router.get("/api/v1/resource${i}", handler${i}); // TODO`),
      ...Array.from({ length: 5 }, () => "src/server/app.ts:  app.use(legacyMiddleware); // TODO remove legacy path")];
    const r = compactSearch(hits)!;
    expect(r.lines.join("\n")).toContain("+14 more matches in src/server/routes.ts (no line numbers in this output)");
    expect(r.lines.join("\n")).toContain("the same line 4 more times in src/server/app.ts");
  });
  it("leaves search output with context lines whole", () => {
    const withContext = Array.from({ length: 12 }, (_, i) => (i % 3 === 1 ? `src/a.ts:${i + 10}:  const hit${i} = 1;` : `src/a.ts-${i + 10}-  const near${i} = 2;`));
    expect(compactSearch(withContext)).toBeUndefined();
  });
  it("compacts a search request only as a search", () => {
    const logs = Array.from({ length: 60 }, (_, i) => `ci-logs/run-${1000 + i}.log:${200 + i}: Test Files  30 passed | 1 skipped (31)`);
    const c = compactOutput(logs, { minBytes: 100, search: true });
    expect(c?.kind ?? "search").toBe("search");
  });
});

describe("round 4: an omission count counts the output's own lines", () => {
  it("keeps a dedup stub out of the omitted range", () => {
    const stub = "[ix: 120 lines identical to lines 1-120 of the 120-line output of `node seed.js`; full output: /o]";
    const log = [" RUN  v4.1.12 /repo", ...lines(60, (i) => `  ✓ src/pre${i}.test.ts (4 tests) 7ms`), stub,
      ...lines(60, (i) => `  ✓ src/mod${i}.test.ts (4 tests) 7ms`), " Test Files  120 passed (120)", "      Tests  480 passed (480)"];
    const c = compactTestLog(log)!;
    expect(c.lines).toContain(stub);
    const omitted = c.lines.map((l) => /^\[ix: (\d+) lines omitted\]$/.exec(l)).filter(Boolean).reduce((n, m) => n + Number(m![1]), 0);
    expect(omitted + c.lines.filter((l) => !/^\[ix: \d+ lines omitted\]$/.test(l)).length).toBe(log.length);
  });
});

describe.skipIf(process.platform === "win32")("round 4: a signal ends a write nobody reads", () => {
  it("exits on a signal while its output is blocked on a full pipe", async () => {
    const main = path.join(__dirname, "..", "..", "main.ts");
    const child = spawn(process.execPath, ["--import", "tsx", main, "x", "--session", "blocked", "--", "head -c 3000000 /dev/zero | tr '\\0' a"], {
      env: { ...env(), PATH: process.env.PATH, SHELL: "/bin/sh" }, stdio: ["ignore", "pipe", "ignore"],
    });
    child.stdout.pause();
    await new Promise((r) => setTimeout(r, 4000));
    child.kill("SIGTERM");
    const status = await new Promise<number | null>((r) => {
      const t = setTimeout(() => { child.kill("SIGKILL"); r(-1); }, 5000);
      child.on("exit", (code) => { clearTimeout(t); r(code); });
    });
    expect(status).toBe(143);
  }, 20000);
});

// --- review of ix-codex-plugin#49: commands that keep running ----------------

describe.skipIf(process.platform === "win32")("plugin review: a command that keeps running is seen while it runs", () => {
  it("streams the output of a command still running after IX_RT_STREAM_AFTER_MS, and keeps its status", async () => {
    const main = path.join(__dirname, "..", "..", "main.ts");
    const started = Date.now();
    const child = spawn(process.execPath, ["--import", "tsx", main, "x", "--session", "stream", "--", "echo 'listening on :3000'; sleep 6; echo bye; exit 3"], {
      env: { ...env(), PATH: process.env.PATH, SHELL: "/bin/sh", IX_RT_STREAM_AFTER_MS: "1500" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let firstAt = 0;
    child.stdout.on("data", (c) => { if (!firstAt) firstAt = Date.now(); out += c; });
    const status = await new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    expect(out).toBe("listening on :3000\nbye\n");
    expect(firstAt - started).toBeLessThan(6000);
    expect(status).toBe(3);
  }, 30000);

  it("never wraps a server, a follower, a watcher or a REPL", async () => {
    const { isLongRunning } = await import("../hook.js");
    for (const c of ["npm run dev", "tail -f app.log", "kubectl logs -f pod", "docker compose up", "vitest --watch", "psql", "journalctl -fu x"]) {
      expect(isLongRunning(c), c).toBe(true);
    }
    for (const c of ["npm test", "go test ./...", "docker compose up -d", "tail -n 50 app.log", "rg -w foo", "git log -p -5"]) {
      expect(isLongRunning(c), c).toBe(false);
    }
  });
});
