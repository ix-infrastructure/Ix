// Copyright 2026 Ix Infrastructure Inc.

import type { AroundRef, AroundResult } from "./around.js";
import { mergeRuns, renderRun, testRunFor, type TestRun } from "./test-command.js";

/**
 * Which tests reach the code just changed, best evidence first, for the
 * post-edit hook's "Tests that reach this:" line and `ix around --tests`.
 *
 * Reads only what `gatherAround` already returned (asked with
 * `testEvidence` and `heuristicTests`); no graph calls of its own.
 */

/**
 * Why a test was selected, strongest first:
 * 1 `direct` -- it calls the symbol, same file or an edge at the bar;
 * 2 `agreeing` -- the graph links it and a file-level source agrees;
 * 3 `via_caller` -- it calls a caller, both edges together at the bar squared;
 * 4 `importer` -- it imports the file and uses the name;
 * 5 `file_level` -- it imports the file and is named for it, with no graph link.
 */
export type TestEvidence = "direct" | "agreeing" | "via_caller" | "importer" | "file_level";

const RANK: Record<TestEvidence, number> = { direct: 1, agreeing: 2, via_caller: 3, importer: 4, file_level: 5 };

export interface SelectedTest {
  path: string;
  /** The test function the graph names, where the runner can select it by name. */
  name?: string;
  evidence: TestEvidence;
}

export interface SelectOptions {
  /** A direct caller's edge needs at least this confidence; one through a caller, its square. */
  minConfidence?: number;
  /** Test files kept; 3 by default. */
  max?: number;
}

export const DEFAULT_TEST_CONFIDENCE = 0.8;
export const MAX_SELECTED_TESTS = 3;

/** The evidence a test row carries, or undefined when it is not enough to suggest running it. */
function classify(row: AroundRef, min: number): TestEvidence | undefined {
  const agreeing = (row.sources?.length ?? 0) > 1;
  if (row.via) {
    if ((row.confidence ?? -1) >= min * min) return "via_caller";
    return agreeing ? "agreeing" : undefined;
  }
  if (row.tier === "importer") return agreeing ? "agreeing" : "importer";
  if (row.tier === "same_file" || (row.confidence ?? -1) >= min) return "direct";
  return agreeing ? "agreeing" : undefined;
}

/**
 * The graph names the function a call sits in. In Python, Go, the JVM
 * languages and Rust that is the test itself when it follows the naming
 * convention; in JavaScript and TypeScript it is a helper or an anonymous
 * callback, not the `it()` title a runner selects by, so no name is kept.
 */
function testName(row: AroundRef): string | undefined {
  const name = row.name?.trim();
  if (!name || /\.[cm]?[jt]sx?$/.test(row.path)) return undefined;
  const last = name.split(/::|\.|#/).filter(Boolean).pop() ?? name;
  if (/\.py$/.test(row.path)) return /^test/i.test(last) ? name : undefined;
  if (/_test\.go$/.test(row.path)) return /^Test/.test(last) ? last : undefined;
  if (/\.(java|kt|kts|scala|groovy)$/.test(row.path)) return /^test/i.test(last) ? last : undefined;
  if (/\.rs$/.test(row.path)) return /^\w+$/.test(last) ? last : undefined;
  return undefined;
}

/**
 * Up to `max` test files that reach the changed symbols, best evidence first,
 * then in the order `gatherAround` ranked them. A degraded graph contributes
 * nothing. Nothing qualifies -> an empty list.
 */
export function selectTests(results: AroundResult[], opts: SelectOptions = {}): SelectedTest[] {
  const min = opts.minConfidence ?? DEFAULT_TEST_CONFIDENCE;
  const max = opts.max ?? MAX_SELECTED_TESTS;
  const best = new Map<string, SelectedTest & { order: number }>();
  let order = 0;
  const offer = (t: SelectedTest) => {
    const prev = best.get(t.path);
    if (!prev || RANK[t.evidence] < RANK[prev.evidence]) best.set(t.path, { ...t, order: prev?.order ?? order++ });
  };
  for (const r of results) {
    if (r.graph) continue;
    for (const s of r.symbols) {
      for (const row of s.tests.rows) {
        const evidence = classify(row, min);
        if (!evidence) continue;
        const name = evidence === "direct" || evidence === "via_caller" ? testName(row) : undefined;
        offer({ path: row.path, evidence, ...(name ? { name } : {}) });
      }
    }
    for (const row of r.fileTests?.rows ?? []) {
      if (row.sources?.includes("import") && row.sources.includes("naming")) offer({ path: row.path, evidence: "file_level" });
    }
  }
  return [...best.values()]
    .sort((a, b) => RANK[a.evidence] - RANK[b.evidence] || a.order - b.order)
    .slice(0, max)
    .map(({ order: _order, ...t }) => t);
}

export interface TestSuggestion {
  /** One shell command, run from `from`. */
  command: string;
  /** The selected tests it runs. */
  tests: SelectedTest[];
}

/**
 * The one command for the selected tests: the best test's runner and
 * directory, with every other selected test the same command can run. Tests
 * with no known command are left out; none known -> undefined.
 */
export function suggestTestCommand(root: string, tests: SelectedTest[], from: string = root): TestSuggestion | undefined {
  const runs: Array<{ run: TestRun; test: SelectedTest }> = [];
  for (const t of tests) {
    const run = testRunFor(root, { path: t.path, name: t.name });
    if (run) runs.push({ run, test: t });
  }
  if (runs.length === 0) return undefined;
  // The merge keeps first-seen order, so the best test's group is first.
  const group = mergeRuns(runs.map((r) => r.run))[0];
  const command = renderRun(group, from);
  if (!command) return undefined;
  const key = (r: TestRun) => `${r.dir}\0${r.runner}\0${r.exe ?? ""}`;
  const inGroup = runs.filter((r) => key(r.run) === key(group)
    && (group.runner !== "cargo" || r.run.items[0]?.target === group.items[0]?.target));
  return { command, tests: inGroup.map((r) => r.test) };
}

/** The hook's line for a suggestion. */
export const TESTS_LEAD = "Tests that reach this:";

export function testLine(command: string): string {
  return `${TESTS_LEAD} ${command}`;
}
