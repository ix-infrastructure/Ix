// Copyright 2026 Ix Infrastructure Inc.

import type { TestRunner } from "./detect.js";

/**
 * Per-runner readers of test output. Each finds its runner's failures (the
 * lines from a failing test's name to the end of its report) and its summary
 * lines; `compact.ts` decides what of each failure to keep.
 */

export interface Failure {
  /** The failure's report, its first line naming the test. */
  lines: string[];
  /** How this runner lays out a failure's body (`compact.ts`). */
  style: "generic" | "pytest";
}

export interface Parsed {
  format: OutputFormat;
  failures: Failure[];
  /** The runner's own summary lines, kept verbatim. */
  summary: string[];
}

export type OutputFormat = "vitest" | "jest" | "mocha" | "node-tap" | "pytest" | "go" | "cargo" | "maven" | "gradle";

interface Reader {
  format: OutputFormat;
  /** True when `text` looks like this runner's output. */
  looks: (text: string) => boolean;
  read: (lines: string[]) => Omit<Parsed, "format">;
}

/** Lines from `start` up to (not including) the first index in (start, end) where `stop` holds. */
function until(lines: string[], start: number, stop: (line: string, i: number) => boolean, end = lines.length): string[] {
  let j = start + 1;
  while (j < end && !stop(lines[j], j)) j++;
  return lines.slice(start, j);
}

function blocks(lines: string[], from: number, starts: (l: string) => boolean, stop: (l: string) => boolean, end = lines.length): string[][] {
  const out: string[][] = [];
  for (let i = from; i < end; i++) {
    if (starts(lines[i])) {
      const block = until(lines, i, (l) => starts(l) || stop(l), end);
      out.push(block);
      i += block.length - 1;
    }
  }
  return out;
}

function matching(lines: string[], re: RegExp): string[] {
  return lines.filter((l) => re.test(l));
}

const generic = (b: string[]): Failure => ({ lines: b, style: "generic" });

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ── JavaScript ─────────────────────────────────────────────────────────────

const vitest: Reader = {
  format: "vitest",
  looks: (t) => /^\s*Test Files\s+\d/m.test(t) || /^ (FAIL|❯) .+ > /m.test(t) || /⎯ Failed (Tests|Suites) \d+ ⎯/.test(t),
  read(lines) {
    // Failures are reported in full after the "Failed Tests" rule; before it,
    // ` FAIL ` lines only list them.
    let from = lines.findIndex((l) => /⎯ Failed (Tests|Suites) \d+ ⎯/.test(l));
    if (from < 0) from = 0;
    const failures = blocks(lines, from,
      (l) => /^ FAIL {2}\S/.test(l),
      (l) => /^⎯+(\[\d+\/\d+\])?⎯*\s*$/.test(l) || /⎯ Failed (Tests|Suites) \d+ ⎯/.test(l) || /^\s*Test Files\s/.test(l))
      .map(generic);
    // An error outside any test fails the run with no ` FAIL ` block of its own.
    const unhandled = blocks(lines, 0,
      (l) => /^⎯+ (Unhandled (Error|Rejection)|Uncaught Exception) ⎯+\s*$/.test(l),
      (l) => /^⎯{3,}/.test(l) || /^\s*Test Files\s/.test(l))
      .map(generic);
    failures.push(...unhandled);
    return { failures, summary: matching(lines, /^\s*(Test Files|Tests|Errors)\s{2,}\d/) };
  },
};

const jest: Reader = {
  format: "jest",
  looks: (t) => /^Tests:\s+\d/m.test(t),
  read(lines) {
    const failures = blocks(lines, 0,
      (l) => /^\s{2}● /.test(l),
      (l) => /^(Test Suites:|Tests:|PASS |FAIL |Summary of all failing tests)/.test(l))
      .map(generic);
    return { failures, summary: matching(lines, /^(Test Suites|Tests|Snapshots):\s+\d/) };
  },
};

const mocha: Reader = {
  format: "mocha",
  looks: (t) => /^\s+\d+ passing \(/m.test(t) || /^\s+\d+ failing$/m.test(t),
  read(lines) {
    const from = lines.findIndex((l) => /^\s+\d+ failing$/.test(l));
    const failures = from < 0 ? [] : blocks(lines, from + 1, (l) => /^\s{2}\d+\) /.test(l), () => false).map(generic);
    return { failures, summary: matching(lines, /^\s+\d+ (passing|failing|pending)\b/) };
  },
};

const nodeTap: Reader = {
  format: "node-tap",
  looks: (t) => /^# tests \d+$/m.test(t) && /^\s*(not )?ok \d+ /m.test(t),
  read(lines) {
    const failures: Failure[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!/^\s*not ok \d+ /.test(lines[i])) continue;
      const indent = /^\s*/.exec(lines[i])![0];
      // The YAML block runs from `---` to `...` at the test's indent + 2.
      const end = lines.findIndex((l, j) => j > i && l === `${indent}  ...`);
      const block = lines.slice(i, end < 0 ? Math.min(lines.length, i + 40) : end + 1);
      // A suite that failed because a test in it failed repeats nothing new.
      if (block.some((l) => /failureType: 'subtestsFailed'/.test(l))) continue;
      failures.push(generic(block));
    }
    return { failures, summary: matching(lines, /^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) /) };
  },
};

// ── Python ─────────────────────────────────────────────────────────────────

const pytest: Reader = {
  format: "pytest",
  looks: (t) => /^=+ .*\b(passed|failed|error|errors|no tests ran)\b.* in [\d.]+s/m.test(t) || /^=+ (FAILURES|ERRORS) =+$/m.test(t),
  read(lines) {
    const from = lines.findIndex((l) => /^=+ (FAILURES|ERRORS) =+$/.test(l));
    const failures = from < 0 ? [] : blocks(lines, from + 1,
      (l) => /^_{3,} .+ _{3,}$/.test(l),
      (l) => /^=+ .* =+$/.test(l) || /^-+ Captured /.test(l))
      // `--tb=native` prints a plain Python traceback, without pytest's `E` lines.
      .map((b): Failure => ({ lines: b, style: b.some((l) => /^E\s/.test(l)) ? "pytest" : "generic" }));
    const summary = [
      ...matching(lines, /^(FAILED|ERROR) \S/).slice(0, 30),
      ...matching(lines, /^=+ .*\b(passed|failed|errors?|no tests ran)\b.* in [\d.]+s.* =+$/),
    ];
    return { failures, summary };
  },
};

// ── Go ─────────────────────────────────────────────────────────────────────

// A package that did not build: `# pkg [pkg.test]`, then the compiler's lines,
// or for an import cycle the `package pkg` / `imports ...` chain, with no position.
const GO_BUILD_HEAD = /^# \S+( \[\S+\])?$/;
const GO_BUILD_ERROR = /^(vet: )?\S+\.go:\d+(:\d+)?: |^package \S+$/;
const GO_BOUNDARY = /^\s*(--- (FAIL|PASS|SKIP)|=== (RUN|CONT|PAUSE|NAME))|^(FAIL|ok|PASS)\b|^panic: /;

const goTest: Reader = {
  format: "go",
  looks: (t) => /^\s*--- FAIL: /m.test(t) || /^(ok|FAIL)\s+\S+\s+[\d.]+s/m.test(t) || /^ok\s+\S+\s+\(cached\)/m.test(t),
  read(lines) {
    const failures: Failure[] = [];
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)--- FAIL: (\S+)/.exec(lines[i]);
      if (m) {
        // `go test`: the test's log lines follow its FAIL line; `go test -v`:
        // they come between its `=== RUN` and its FAIL line.
        const after = until(lines, i, (l) => GO_BOUNDARY.test(l)).slice(1);
        let body = after;
        if (body.length === 0) {
          const before: string[] = [];
          let j = i - 1;
          for (; j >= 0 && !GO_BOUNDARY.test(lines[j]); j--) before.unshift(lines[j]);
          // Only this test's own lines: the ones after its `=== RUN`.
          const own = j >= 0 && new RegExp(`^\\s*=== (RUN|CONT|NAME)\\s+${escapeRe(m[2])}\\s*$`).test(lines[j]);
          body = own ? before : [];
        }
        failures.push(generic([lines[i], ...body]));
        continue;
      }
      if (GO_BUILD_HEAD.test(lines[i]) && GO_BUILD_ERROR.test(lines[i + 1] ?? "")) {
        const block = until(lines, i, (l) => GO_BOUNDARY.test(l) || GO_BUILD_HEAD.test(l));
        failures.push(generic(block));
        i += block.length - 1;
        continue;
      }
      if (/^panic: /.test(lines[i])) {
        const block = until(lines, i, (l) => /^(FAIL|ok)\b|^exit status /.test(l));
        failures.push(generic(block));
        i += block.length - 1;
      }
    }
    return { failures, summary: matching(lines, /^(ok|FAIL)\s+\S+\s+([\d.]+s|\(cached\))|^FAIL\s+\S+ \[(build|setup) failed\]$|^(FAIL|ok)$/) };
  },
};

// ── Rust ───────────────────────────────────────────────────────────────────

const cargo: Reader = {
  format: "cargo",
  looks: (t) => /^test result: /m.test(t),
  read(lines) {
    const failures = blocks(lines, 0,
      (l) => /^---- .+ stdout ----$/.test(l),
      (l) => /^failures:$/.test(l) || /^test result: /.test(l))
      .map(generic);
    return { failures, summary: matching(lines, /^test result: |^error: test failed/) };
  },
};

// ── JVM ────────────────────────────────────────────────────────────────────

const maven: Reader = {
  format: "maven",
  looks: (t) => /^\[(INFO|ERROR|WARNING)\] Tests run: \d+/m.test(t),
  read(lines) {
    const failures = blocks(lines, 0,
      (l) => /^\[ERROR\] .*<<< (FAILURE|ERROR)!$/.test(l) && !/ Tests run: /.test(l),
      (l) => l.trim() === "" || /^\[(INFO|ERROR|WARNING)\]/.test(l))
      .map(generic);
    // The Results section's one line per failure, and the totals.
    const results = lines.findIndex((l) => /^\[(INFO|ERROR)\] Results:$/.test(l));
    const summary: string[] = [];
    if (results >= 0) {
      for (let i = results + 1; i < lines.length && summary.length < 40; i++) {
        const l = lines[i];
        if (/^\[(INFO|ERROR|WARNING)\]\s*$/.test(l)) continue;
        summary.push(l);
        if (/Tests run: \d+/.test(l)) break;
      }
    } else {
      summary.push(...matching(lines, /^\[(INFO|ERROR|WARNING)\] Tests run: \d+.*(?<! -- in \S+)$/).slice(-1));
    }
    summary.push(...matching(lines, /^\[(INFO|ERROR)\] BUILD (FAILURE|SUCCESS)$/));
    return { failures, summary };
  },
};

const gradle: Reader = {
  format: "gradle",
  looks: (t) => /^\d+ tests? completed/m.test(t) || /^\S.* > .+ FAILED$/m.test(t),
  read(lines) {
    const failures = blocks(lines, 0,
      (l) => /^\S.* > .+ FAILED$/.test(l),
      (l) => l.trim() === "" || /^\S/.test(l))
      .map(generic);
    return { failures, summary: matching(lines, /^\d+ tests? completed|^BUILD (FAILED|SUCCESSFUL)\b|^> There were failing tests/) };
  },
};

const READERS: Reader[] = [vitest, jest, mocha, nodeTap, pytest, goTest, cargo, maven, gradle];

const BY_RUNNER: Partial<Record<TestRunner, OutputFormat>> = {
  vitest: "vitest", jest: "jest", mocha: "mocha", "node-test": "node-tap", pytest: "pytest",
  go: "go", cargo: "cargo", maven: "maven", gradle: "gradle",
};

/**
 * `text` read as `runner`'s output, else as whichever runner's it looks like
 * (`npm test` runs any of them); undefined when no reader recognises it.
 */
export function parseTestOutput(text: string, runner?: TestRunner): Parsed | undefined {
  const lines = text.split(/\r?\n/);
  const hinted = runner ? READERS.find((r) => r.format === BY_RUNNER[runner]) : undefined;
  const order = hinted ? [hinted, ...READERS.filter((r) => r !== hinted)] : READERS;
  for (const reader of order) {
    if (!reader.looks(text)) continue;
    const parsed = reader.read(lines);
    if (parsed.failures.length > 0 || parsed.summary.length > 0) return { format: reader.format, ...parsed };
  }
  return undefined;
}
