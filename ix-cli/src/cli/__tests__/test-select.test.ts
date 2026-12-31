// Copyright 2026 Ix Infrastructure Inc.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AroundRef, AroundResult, AroundSymbol } from "../around.js";
import { selectTests, suggestTestCommand, testLine } from "../test-select.js";

const symbol = (tests: AroundRef[], name = "beta"): AroundSymbol => ({
  id: name, name, kind: "function", path: "src/lib.ts", lineStart: 1, lineEnd: 3,
  callers: { total: 0, rows: [] }, users: { total: 0, rows: [] }, sameName: [],
  tests: { total: tests.length, rows: tests },
});
const result = (symbols: AroundSymbol[], fileTests: AroundRef[] = []): AroundResult => ({
  path: "src/lib.ts", symbols, importers: { total: 0, tests: 0, rows: [] },
  ...(fileTests.length > 0 ? { fileTests: { total: fileTests.length, rows: fileTests } } : {}),
});

describe("selectTests", () => {
  it("ranks a confident direct test before one through a caller, before importer and file-level ones", () => {
    const picked = selectTests([result([symbol([
      { path: "t/hop2.test.ts", via: "run", tier: "via_caller", confidence: 0.9 * 0.9 },
      { path: "t/importer.test.ts", tier: "importer" },
      { path: "t/direct.test.ts", tier: "import", confidence: 0.95 },
    ])], [{ path: "t/lib.test.ts", sources: ["import", "naming"] }])], { max: 5 });
    expect(picked.map((t) => [t.path, t.evidence])).toEqual([
      ["t/direct.test.ts", "direct"], ["t/hop2.test.ts", "via_caller"], ["t/importer.test.ts", "importer"], ["t/lib.test.ts", "file_level"],
    ]);
  });

  it("puts agreeing graph and file-level evidence second", () => {
    const picked = selectTests([result([symbol([
      { path: "t/hop2.test.ts", via: "run", tier: "via_caller", confidence: 0.81 },
      { path: "t/agree.test.ts", tier: "global", confidence: 0.5, sources: ["graph", "import"] },
      { path: "t/direct.test.ts", tier: "same_file" },
    ])])]);
    expect(picked.map((t) => t.evidence)).toEqual(["direct", "agreeing", "via_caller"]);
  });

  it("leaves out a guessed edge, a weak two-hop path, an edge with no confidence and a file-level hit of one kind", () => {
    expect(selectTests([result([symbol([
      { path: "t/guess.test.ts", tier: "global", confidence: 0.5 },
      { path: "t/far.test.ts", via: "run", tier: "via_caller", confidence: 0.6 },
      { path: "t/old.test.ts", tier: "unknown" },
    ])], [{ path: "t/naming.test.ts", sources: ["naming"] }, { path: "t/import.test.ts", sources: ["import"] }])])).toEqual([]);
  });

  it("keeps at most three test files, each once with its best evidence", () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i): AroundRef => ({ path: `t/${i}.test.ts`, tier: "import", confidence: 0.9 }));
    expect(selectTests([result([symbol(rows(5))])])).toHaveLength(3);
    const twice = selectTests([result([
      symbol([{ path: "t/a.test.ts", tier: "importer" }], "one"),
      symbol([{ path: "t/a.test.ts", tier: "import", confidence: 0.9 }], "two"),
    ])]);
    expect(twice).toEqual([{ path: "t/a.test.ts", evidence: "direct" }]);
  });

  it("follows the confidence bar it is given", () => {
    const r = [result([symbol([{ path: "t/a.test.ts", tier: "import", confidence: 0.6 }])])];
    expect(selectTests(r)).toEqual([]);
    expect(selectTests(r, { minConfidence: 0.5 })).toHaveLength(1);
  });

  it("keeps a test function's name where the runner selects by it, never for JS/TS", () => {
    const picked = selectTests([result([symbol([
      { path: "tests/test_api.py", tier: "import", confidence: 0.9, name: "test_get" },
      { path: "pkg/api_test.go", tier: "import", confidence: 0.9, name: "TestGet" },
      { path: "src/a.test.ts", tier: "import", confidence: 0.9, name: "setup" },
    ])])]);
    expect(picked.map((t) => t.name)).toEqual(["test_get", "TestGet", undefined]);
  });

  it("says nothing about a degraded graph", () => {
    const r = result([symbol([{ path: "t/a.test.ts", tier: "same_file" }])]);
    expect(selectTests([{ ...r, graph: { status: "degraded" } as any }])).toEqual([]);
  });
});

describe("suggestTestCommand", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const workspace = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "ix-test-select-"));
    dirs.push(root);
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return root;
  };

  it("merges the selected tests one runner can run into one command, the best test's runner first", () => {
    const ws = workspace({
      "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
      "pytest.ini": "[pytest]\n",
    });
    const s = suggestTestCommand(ws, [
      { path: "src/a.test.ts", evidence: "direct" },
      { path: "tests/test_x.py", name: "test_x", evidence: "direct" },
      { path: "src/b.test.ts", evidence: "via_caller" },
    ]);
    expect(s?.command).toBe("npx vitest run src/a.test.ts src/b.test.ts");
    expect(s?.tests.map((t) => t.path)).toEqual(["src/a.test.ts", "src/b.test.ts"]);
    expect(testLine(s!.command)).toBe("Tests that reach this: npx vitest run src/a.test.ts src/b.test.ts");
  });

  it("skips a test with no known command and gives up when none has one", () => {
    const ws = workspace({ "pytest.ini": "[pytest]\n" });
    expect(suggestTestCommand(ws, [{ path: "src/a.test.ts", evidence: "direct" }, { path: "tests/test_x.py", evidence: "importer" }])?.command)
      .toBe("python -m pytest tests/test_x.py -q");
    expect(suggestTestCommand(ws, [{ path: "src/a.test.ts", evidence: "direct" }])).toBeUndefined();
  });
});
