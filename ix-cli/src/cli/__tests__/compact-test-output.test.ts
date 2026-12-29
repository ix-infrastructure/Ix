// Copyright 2026 Ix Infrastructure Inc.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compactTestOutput, FALLBACK_CAP, MAX_FAILURES } from "../test-output/compact.js";
import { shellWords, testRunner, type TestRunner } from "../test-output/detect.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../../test/fixtures/test-output");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf-8");
const LOG = "/state/test-logs/abc/1.log";
const POINTER = /\n\[ix: compacted test output, (\d+) of (\d+) chars; full log: \/state\/test-logs\/abc\/1\.log\]$/;

function compact(name: string, runner: TestRunner | undefined) {
  const text = fixture(name);
  const out = compactTestOutput(text, runner, { logPath: LOG, root: "/work" });
  return { text, out };
}

/** Every fixture: what must survive (names, messages, project frames, summary) and what must not (library frames). */
const CASES: Array<{ file: string; runner: TestRunner; keep: string[]; drop: string[] }> = [
  {
    file: "vitest.txt", runner: "vitest",
    keep: [
      " FAIL  vt/calc.test.js > add > adds large numbers",
      "AssertionError: expected 152 to be 151 // Object.is equality",
      " ❯ vt/calc.test.js:11:25",
      "     11|     expect(add(150, 1)).toBe(151);",
      " FAIL  vt/calc.test.js > loadConfig > reads a config with a trailing comma",
      "SyntaxError: Expected double-quoted property name in JSON at position 12 (line 1 column 13)",
      " ❯ loadConfig src/calc.js:6:23",
      " ❯ vt/calc.test.js:20:12",
      "      Tests  2 failed | 102 passed (104)",
      " Test Files  1 failed (1)",
    ],
    drop: ["✓ adds 0 and 1", "      9|   }", "Duration"],
  },
  {
    file: "jest.txt", runner: "jest",
    keep: [
      "  ● add › adds large numbers",
      "    expect(received).toBe(expected) // Object.is equality",
      "    Expected: 151",
      "    Received: 152",
      "      at Object.toBe (test/calc.test.js:10:25)",
      "  ● loadConfig › reads a config with a trailing comma",
      "    SyntaxError: Expected double-quoted property name in JSON at position 12 (line 1 column 13)",
      "      at parse (src/calc.js:6:23)",
      "      at Object.loadConfig (test/calc.test.js:19:12)",
      "Tests:       2 failed, 102 passed, 104 total",
    ],
    drop: ["at JSON.parse (<anonymous>)", "✓ adds 0 and 1"],
  },
  {
    file: "mocha.txt", runner: "mocha",
    keep: [
      "  1) add",
      "       adds large numbers:",
      "      AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
      "152 !== 151",
      "      at Context.<anonymous> (mt/calc.spec.js:11:12)",
      "  2) loadConfig",
      "     SyntaxError: Expected double-quoted property name in JSON at position 12 (line 1 column 13)",
      "      at loadConfig (src/calc.js:6:23)",
      "      at Context.<anonymous> (mt/calc.spec.js:20:24)",
      "  102 passing (9ms)",
      "  2 failing",
    ],
    drop: ["node:internal/timers", "at JSON.parse (<anonymous>)", "✔ adds 0 and 1"],
  },
  {
    file: "node-test-tap.txt", runner: "node-test",
    keep: [
      "    not ok 101 - adds large numbers",
      "        152 !== 151",
      "        TestContext.<anonymous> (/work/test/calc.node.test.js:12:12)",
      "    not ok 2 - reads a config with a trailing comma",
      "      error: 'Expected double-quoted property name in JSON at position 12 (line 1 column 13)'",
      "        loadConfig (/work/src/calc.js:6:23)",
      "        TestContext.<anonymous> (/work/test/calc.node.test.js:21:24)",
      "# fail 2",
      "# pass 102",
    ],
    drop: ["node:internal/test_runner", "node:async_hooks", "JSON.parse (<anonymous>)", "ok 1 - adds 0 and 1", "duration_ms: 0.6", "not ok 1 - add\n"],
  },
  {
    file: "pytest.txt", runner: "pytest",
    keep: [
      "____________________________ test_add_large_numbers ____________________________",
      ">       assert add(150, 1) == 151",
      "E       assert 152 == 151",
      "tests/test_calc.py:12: AssertionError",
      "_______________________ test_load_config_trailing_comma ________________________",
      "calc/__init__.py:9: in load_config",
      "    parsed = json.loads(text)",
      "E           json.decoder.JSONDecodeError: Expecting property name enclosed in double quotes: line 1 column 14 (char 13)",
      "FAILED tests/test_calc.py::test_add_large_numbers - assert 152 == 151",
      "======================== 2 failed, 101 passed in 0.06s =========================",
    ],
    drop: ["/usr/local/lib/python3.12/json", "def raw_decode", "return _default_decoder.decode(s)", "....."],
  },
  {
    file: "go-test.txt", runner: "go",
    keep: [
      "--- FAIL: TestAddLarge (0.00s)",
      "    calc_test.go:20: Add(150, 1) = 152, want 151",
      "--- FAIL: TestFirstWordEmpty (0.00s)",
      "panic: runtime error: index out of range [0] with length 0 [recovered, repanicked]",
      "example.com/calcdemo/calc.FirstWord(...)\n\t/work/calc/calc.go:13",
      "\t/work/calc/calc_test.go:25 +0x7d",
      "FAIL\texample.com/calcdemo/calc\t0.037s",
    ],
    drop: ["/usr/local/go/src/", "testing.tRunner"],
  },
  {
    file: "go-test-v.txt", runner: "go",
    keep: [
      "--- FAIL: TestAddLarge (0.00s)\n    calc_test.go:20: Add(150, 1) = 152, want 151",
      "--- FAIL: TestFirstWordEmpty (0.00s)",
      "panic: runtime error: index out of range [0] with length 0 [recovered, repanicked]",
      "\t/work/calc/calc.go:13",
      "FAIL\texample.com/calcdemo/calc\t0.005s",
    ],
    drop: ["/usr/local/go/src/", "--- PASS: TestAdd/adds_1 ", "=== RUN"],
  },
  {
    file: "cargo.txt", runner: "cargo",
    keep: [
      "---- tests::adds_large_numbers stdout ----",
      "thread 'tests::adds_large_numbers' (143) panicked at src/lib.rs:32:9:",
      "assertion `left == right` failed",
      "  left: 152",
      " right: 151",
      "             at ./src/lib.rs:32:9",
      "---- tests::first_word_of_empty stdout ----",
      "called `Option::unwrap()` on a `None` value",
      "   5: calcdemo::first_word\n             at ./src/lib.rs:10:33",
      "test result: FAILED. 40 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s",
    ],
    drop: ["/rustc/", "core::panicking", "test tests::adds_0 ... ok"],
  },
  {
    file: "mvn.txt", runner: "maven",
    keep: [
      "[ERROR] com.example.calc.CalcTest.firstWordOfOneWord -- Time elapsed: 0.014 s <<< ERROR!",
      "java.lang.ArrayIndexOutOfBoundsException: Index 1 out of bounds for length 1",
      "\tat com.example.calc.Calc.firstWord(Calc.java:11)",
      "\tat com.example.calc.CalcTest.firstWordOfOneWord(CalcTest.java:28)",
      "[ERROR] com.example.calc.CalcTest.addsLargeNumbers -- Time elapsed: 0.003 s <<< FAILURE!",
      "org.opentest4j.AssertionFailedError: expected: <151> but was: <152>",
      "\tat com.example.calc.CalcTest.addsLargeNumbers(CalcTest.java:23)",
      "[ERROR] Tests run: 102, Failures: 1, Errors: 1, Skipped: 0",
    ],
    drop: ["org.junit.jupiter.api.AssertionFailureBuilder", "java.base/", "Downloading from central", "[INFO] --- compiler"],
  },
  {
    file: "gradle.txt", runner: "gradle",
    keep: [
      "CalcTest > firstWordOfOneWord() FAILED",
      "    java.lang.ArrayIndexOutOfBoundsException at CalcTest.java:28",
      "CalcTest > addsLargeNumbers() FAILED",
      "    org.opentest4j.AssertionFailedError at CalcTest.java:23",
      "102 tests completed, 2 failed",
    ],
    drop: ["Welcome to Gradle", "> Task :compileJava"],
  },
];

describe("compactTestOutput on real runner output", () => {
  it.each(CASES)("$file: keeps every failure's name, message and project frames; drops library frames", ({ file, runner, keep, drop }) => {
    const { text, out } = compact(file, runner);
    for (const k of keep) expect(out, k).toContain(k);
    for (const d of drop) expect(out, d).not.toContain(d);
    const m = POINTER.exec(out);
    expect(m, "ends with the full-log pointer").not.toBeNull();
    expect(Number(m![1])).toBe(out.length);
    expect(Number(m![2])).toBe(text.length);
    expect(out.length).toBeLessThan(text.length);
  });

  it.each(CASES)("$file: read the same when the command was a test script, runner unknown", ({ file, runner }) => {
    expect(compact(file, "script").out).toBe(compact(file, runner).out);
  });

  it("shows the first failures and counts the rest, naming the full log", () => {
    const { text, out } = compact("vitest-many.txt", "vitest");
    const total = text.split("\n").filter((l) => /^ FAIL {2}vt\/calc\.test\.js > /.test(l)).length;
    expect(total).toBeGreaterThan(MAX_FAILURES);
    expect(out.split("\n").filter((l) => /^ FAIL {2}/.test(l))).toHaveLength(MAX_FAILURES);
    expect(out).toContain(`… and ${total - MAX_FAILURES} more failures (full log: ${LOG})`);
    expect(out).toMatch(/Tests {2}\d+ failed \| \d+ passed/);
  });

  it("reduces a passing run to its summary", () => {
    const { text, out } = compact("pytest-pass.txt", "pytest");
    expect(out).toBe(
      "====================== 101 passed, 2 deselected in 0.05s =======================\n\n"
      + `[ix: compacted test output, ${out.length} of ${text.length} chars; full log: ${LOG}]`,
    );
  });

  it("falls back to failure windows and the tail for output no reader knows", () => {
    const noise = Array.from({ length: 2000 }, (_, i) => `step ${i}: fine`);
    noise[700] = "custom-runner: ERROR widget did not frobnicate";
    const text = `${noise.join("\n")}\nall done: 1 problem`;
    const out = compactTestOutput(text, "sbt", { logPath: LOG });
    expect(out).toContain("custom-runner: ERROR widget did not frobnicate");
    expect(out).toContain("step 698: fine"); // two lines before
    expect(out).toContain("step 706: fine"); // six lines after
    expect(out).not.toContain("step 707: fine\n");
    expect(out).toContain("[log tail]");
    expect(out).toContain("all done: 1 problem");
    expect(out).toMatch(POINTER);
    expect(out.length).toBeLessThanOrEqual(FALLBACK_CAP + 200);
  });

  it("drops absolute frames outside the project root", () => {
    const text = [
      "  ● suite › case",
      "",
      "    Error: boom",
      "      at helper (/elsewhere/lib/x.js:1:1)",
      "      at Object.<anonymous> (/work/src/a.test.js:3:4)",
      "",
      "Tests:       1 failed, 1 total",
    ].join("\n");
    const out = compactTestOutput(text, "jest", { logPath: LOG, root: "/work" });
    expect(out).toContain("/work/src/a.test.js:3:4");
    expect(out).not.toContain("/elsewhere/");
  });
});

describe("testRunner", () => {
  const yes: Array<[string, TestRunner]> = [
    ["npx vitest run src/a.test.ts", "vitest"],
    ["vitest run", "vitest"],
    ["cd ix-cli && npx vitest run --maxWorkers=2 x.test.ts", "vitest"],
    ["cd a && cd b && CI=1 FORCE_COLOR=0 npx jest -t 'parses x'", "jest"],
    ["env NODE_ENV=test ./node_modules/.bin/mocha test", "mocha"],
    ["node --test test/", "node-test"],
    ["node --experimental-strip-types --test a.test.ts", "node-test"],
    ["pytest -q tests/test_a.py::test_b", "pytest"],
    ["python3 -m pytest -x", "pytest"],
    ["uv run pytest", "pytest"],
    ["go test ./... -run '^TestX$'", "go"],
    ["cargo test my_test", "cargo"],
    ["mvn -q test -Dtest=CalcTest", "maven"],
    ["./mvnw verify", "maven"],
    ["./gradlew test --tests 'com.x.CalcTest'", "gradle"],
    ["gradle :app:test", "gradle"],
    ["sbt 'testOnly com.x.CalcSpec'", "sbt"],
    ["npm test", "script"],
    ["npm run test:unit -- a.test.ts 2>&1 | tail -50", "script"],
    ["pnpm test", "script"],
    ["yarn run test", "script"],
  ];
  it.each(yes)("%s -> %s", (cmd, runner) => {
    expect(testRunner(cmd)).toBe(runner);
  });

  const no = [
    "ls -la", "git status", "npm run build && npx vitest run", "go build ./...", "cargo build",
    "mvn package -DskipTests", "gradle build", "node scripts/x.mjs", "cat test.log", "grep -r test src",
    "echo 'npx vitest run'", "", "cd ix-cli", "python3 -c 'import pytest'",
  ];
  it.each(no)("%j is not a test run", (cmd) => {
    expect(testRunner(cmd)).toBeUndefined();
  });

  it("reads quotes, escapes and operators like the shell", () => {
    expect(shellWords(`a 'b c' "d \\"e\\"" f\\ g&&h|i;j # note`)).toEqual(["a", "b c", "d \"e\"", "f g", "&&", "h", "|", "i", ";", "j"]);
  });
});

describe("a failure's cause outside the usual failure block", () => {
  const run = (lines: string[], runner: TestRunner) => compactTestOutput(lines.join("\n"), runner, { logPath: LOG, root: "/work" });

  it("keeps the compiler errors of a Go package that did not build", () => {
    const out = run([
      "=== RUN   TestAdd", "--- PASS: TestAdd (0.00s)", "PASS", "ok  \texample.com/demo/a\t0.226s",
      "FAIL\texample.com/demo/b [build failed]", "FAIL",
      "# example.com/demo/b [example.com/demo/b.test]", "b/x_test.go:6:5: undefined: Mull",
    ], "go");
    expect(out).toContain("b/x_test.go:6:5: undefined: Mull");
    expect(out).toContain("FAIL\texample.com/demo/b [build failed]");
    expect(out).not.toContain("TestAdd");
  });

  it("keeps a vitest error raised outside a test", () => {
    const out = run([
      " ✓ test/a.test.js > passes 1ms", "",
      "⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯", "", "Vitest caught 1 unhandled error during the test run.", "",
      "⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯", "Error: config value missing: retries", " ❯ src/config.js:3:9", "",
      " Test Files  1 passed (1)", "      Tests  1 passed (1)", "     Errors  1 error",
    ], "vitest");
    expect(out).toContain("Error: config value missing: retries");
    expect(out).toContain(" ❯ src/config.js:3:9");
    expect(out).not.toContain("✓");
  });

  it("keeps the exception of a `pytest --tb=native` traceback", () => {
    const out = run([
      "=================================== FAILURES ===================================",
      "__________________________________ test_parse __________________________________",
      "Traceback (most recent call last):",
      '  File "/work/tests/test_parse.py", line 5, in test_parse', '    assert parse("x") == 1',
      '  File "/usr/lib/python3.12/json/decoder.py", line 9, in decode', "    raise err",
      "ValueError: invalid literal for int() with base 10: 'x'",
      "=========================== short test summary info ============================",
      "FAILED tests/test_parse.py::test_parse - ValueError: invalid liter...",
      "========================= 1 failed, 1 passed in 0.02s ==========================",
    ], "pytest");
    expect(out).toContain('  File "/work/tests/test_parse.py", line 5, in test_parse');
    expect(out).toContain("ValueError: invalid literal for int() with base 10: 'x'");
    expect(out).not.toContain("decoder.py");
  });

  it("keeps the exception below the marked and multi-line source of Python 3.11+", () => {
    // Real `pytest --tb=native` output on Python 3.13.
    const out = compact("pytest-native.txt", "pytest").out;
    expect(out).toContain("\njson.decoder.JSONDecodeError: Expecting value: line 1 column 1 (char 0)\n");
    expect(out).toContain('  File "/work/tests/test_parse.py", line 19, in test_parse');
    expect(out).toContain('    assert settings("x") == 1');
    // Neither the library's frames nor what they print under their source line.
    expect(out).not.toContain("site-packages");
    expect(out).not.toContain("self._hookimpls.copy()");
  });

  it("keeps the import cycle of a Go package whose setup failed", () => {
    const out = run([
      "# example.com/demo/d", "package example.com/demo/d",
      "\timports example.com/demo/c from d_test.go",
      "\timports example.com/demo/d from c.go: import cycle not allowed in test",
      "FAIL\texample.com/demo/d [setup failed]", "ok  \texample.com/demo/a\t0.007s", "FAIL",
    ], "go");
    expect(out).toContain([
      "# example.com/demo/d", "package example.com/demo/d",
      "\timports example.com/demo/c from d_test.go",
      "\timports example.com/demo/d from c.go: import cycle not allowed in test",
    ].join("\n"));
    expect(out).toContain("FAIL\texample.com/demo/d [setup failed]");
  });

  it("keeps numbered message lines, and still drops the frames of a Rust backtrace", () => {
    const js = run([
      "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯", "", " FAIL  test/y.test.js > validates",
      "Error: validation failed:", "  1: name is required", "  2: age must be a number", " ❯ test/y.test.js:4:9", "",
      " Test Files  1 failed (1)",
    ], "vitest");
    expect(js).toContain("  1: name is required\n  2: age must be a number");

    const rust = run([
      "---- tests::parses stdout ----", "thread 'tests::parses' panicked at src/lib.rs:9:5:", "boom", "stack backtrace:",
      "   0: std::panicking::begin_panic", "   1: demo::parse", "             at ./src/lib.rs:9:5", "   2: core::ops::call_once", "",
      "test result: FAILED. 0 passed; 1 failed; 0 ignored",
    ], "cargo");
    expect(rust).toContain("   1: demo::parse");
    expect(rust).not.toContain("begin_panic");
    expect(rust).not.toContain("call_once");
  });
});

describe("a runner that lists tests or prints help", () => {
  it.each([
    "pytest --collect-only -q", "python -m pytest --co", "pytest --help", "npx vitest list", "npx jest --listTests",
    "go test -list . ./...", "go test -list=. ./...", "cargo test -- --list", "cargo nextest list", "gradle --version test",
  ])("is not a test run: %s", (command) => {
    expect(testRunner(command)).toBeUndefined();
  });
});
