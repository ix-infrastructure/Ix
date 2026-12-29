// Copyright 2026 Ix Infrastructure Inc.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inferTestCommand, mergeRuns, renderRun, shellQuote, testRunFor } from "../test-command.js";

let root = "";
const roots: string[] = [];

/** A fresh workspace holding `files` (path -> text). */
function workspace(files: Record<string, string>): string {
  root = mkdtempSync(join(tmpdir(), "ix-test-command-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: "p", scripts });

describe("inferTestCommand", () => {
  it("runs a JS/TS test file with the runner its test script names, a name only for vitest and jest", () => {
    const cases: Array<[Record<string, string>, string | undefined, string]> = [
      [{ test: "vitest run" }, "parses strict", "npx vitest run src/a.test.ts -t 'parses strict'"],
      [{ test: "vitest" }, undefined, "npx vitest run src/a.test.ts"],
      [{ test: "jest --runInBand" }, "adds", "npx jest src/a.test.ts -t adds"],
      [{ test: "mocha" }, "ignored", "npx mocha src/a.test.ts"],
      [{ test: "node --test" }, undefined, "node --test src/a.test.ts"],
      [{ test: "node --import tsx --test" }, undefined, "node --test src/a.test.ts"],
      // `test` builds first; `test:unit` is plain.
      [{ test: "npm run build && vitest run", "test:unit": "vitest run" }, undefined, "npx vitest run src/a.test.ts"],
    ];
    for (const [scripts, name, want] of cases) {
      const ws = workspace({ "package.json": pkg(scripts), "src/a.test.ts": "" });
      expect(inferTestCommand(ws, { path: "src/a.test.ts", name }), JSON.stringify(scripts)).toBe(want);
    }
  });

  it("gives no command for a script it cannot restate, an unknown runner, or malformed JSON", () => {
    for (const scripts of [
      { test: "npm run build && vitest run" }, { test: "vitest run; echo done" }, { test: "vitest | tee log" },
      { test: "vitest --watch" }, { test: "jest --coverage" }, { test: "make test" }, { test: "vitest run $FILES" },
    ]) {
      const ws = workspace({ "package.json": pkg(scripts), "src/a.test.ts": "" });
      expect(inferTestCommand(ws, { path: "src/a.test.ts" }), JSON.stringify(scripts)).toBeUndefined();
    }
    const bad = workspace({ "package.json": "{ not json", "src/a.test.ts": "" });
    expect(inferTestCommand(bad, { path: "src/a.test.ts" })).toBeUndefined();
    const none = workspace({ "src/a.test.ts": "" });
    expect(inferTestCommand(none, { path: "src/a.test.ts" })).toBeUndefined();
  });

  it("treats a nested package as the runner boundary and runs it from its own directory", () => {
    const ws = workspace({
      "package.json": pkg({ test: "jest" }),
      "packages/web/package.json": pkg({ test: "vitest run" }),
      "packages/web/src/b.test.ts": "",
      "packages/api/package.json": pkg({ build: "tsc" }),
      "packages/api/src/c.test.ts": "",
      "src/d.test.ts": "",
    });
    expect(inferTestCommand(ws, { path: "packages/web/src/b.test.ts" })).toBe("cd packages/web && npx vitest run src/b.test.ts");
    // A nested package with no usable script gets nothing, not its parent's runner.
    expect(inferTestCommand(ws, { path: "packages/api/src/c.test.ts" })).toBeUndefined();
    expect(inferTestCommand(ws, { path: "src/d.test.ts" })).toBe("npx jest src/d.test.ts");
  });

  it("runs pytest from the directory its config is in, with a test name when it is one", () => {
    for (const [file, text] of [
      ["pytest.ini", "[pytest]\n"], ["pyproject.toml", "[tool.pytest.ini_options]\naddopts = \"-q\"\n"],
      ["setup.cfg", "[tool:pytest]\n"], ["tox.ini", "[pytest]\n"],
    ]) {
      const ws = workspace({ [file]: text, "tests/test_api.py": "" });
      expect(inferTestCommand(ws, { path: "tests/test_api.py", name: "test_get" }), file).toBe("python -m pytest tests/test_api.py::test_get -q");
    }
    const ws = workspace({ "pyproject.toml": "[project]\nname = \"x\"\n", "tests/conftest.py": "", "tests/test_api.py": "" });
    expect(inferTestCommand(ws, { path: "tests/test_api.py", name: "TestApi.test_get" })).toBe("python -m pytest tests/test_api.py::TestApi::test_get -q");
    expect(inferTestCommand(ws, { path: "tests/test_api.py", name: "helper" })).toBe("python -m pytest tests/test_api.py -q");
    expect(inferTestCommand(workspace({ "tests/test_api.py": "" }), { path: "tests/test_api.py" })).toBeUndefined();
  });

  it("names a pytest method with the class that holds it, and the whole file when two hold it", () => {
    const run = (text: string) => inferTestCommand(
      workspace({ "pytest.ini": "[pytest]\n", "tests/test_cart.py": text }), { path: "tests/test_cart.py", name: "test_total" });
    expect(run("class TestCart:\n    def test_total(self):\n        pass\n")).toBe("python -m pytest tests/test_cart.py::TestCart::test_total -q");
    expect(run("class TestCart:\n    class TestEmpty:\n        async def test_total(self):\n            pass\n"))
      .toBe("python -m pytest tests/test_cart.py::TestCart::TestEmpty::test_total -q");
    expect(run("class TestCart:\n    def test_other(self):\n        pass\n\n\ndef test_total():\n    pass\n"))
      .toBe("python -m pytest tests/test_cart.py::test_total -q");
    expect(run("class TestA:\n    def test_total(self): pass\n\n\nclass TestB:\n    def test_total(self): pass\n"))
      .toBe("python -m pytest tests/test_cart.py -q");
  });

  it("leaves the class out for a module-level pytest test in a block after it", () => {
    const run = (text: string) => inferTestCommand(
      workspace({ "pytest.ini": "[pytest]\n", "tests/test_cart.py": text }), { path: "tests/test_cart.py", name: "test_discount" });
    const other = "class TestOther:\n    def test_other(self):\n        pass\n\n\n";
    const test = "    def test_discount():\n        assert discount(100, 0.1) == 90\n";
    const alone = "python -m pytest tests/test_cart.py::test_discount -q";
    expect(run(`import sys\nfrom shop.cart import discount\n\n\n${other}if sys.version_info >= (3, 8):\n${test}`)).toBe(alone);
    expect(run(`${other}if (\n    sys.version_info >= (3, 8)\n):\n${test}`)).toBe(alone);
    expect(run(`${other}try:\n    import numpy\nexcept ImportError:\n    pass\nelse:\n${test}`)).toBe(alone);
    expect(run(`${other}with warnings.catch_warnings():\n${test}`)).toBe(alone);

    // A block inside the class, or text at column 0 in a string, does not end it.
    const inClass = "python -m pytest tests/test_cart.py::TestOther::test_discount -q";
    expect(run("class TestOther:\n    if sys.version_info >= (3, 8):\n        def test_discount(self):\n            pass\n")).toBe(inClass);
    expect(run('class TestOther:\n    """Prices,\nfor example\n"""\n    def test_discount(self):\n        pass\n')).toBe(inClass);
  });

  it("runs go test on the package, a Test function by name", () => {
    const ws = workspace({ "go.mod": "module x\n", "pkg/api/api_test.go": "" });
    expect(inferTestCommand(ws, { path: "pkg/api/api_test.go", name: "TestGet" })).toBe("go test ./pkg/api -run '^TestGet$'");
    expect(inferTestCommand(ws, { path: "pkg/api/api_test.go", name: "helper" })).toBe("go test ./pkg/api");
    expect(inferTestCommand(workspace({ "api_test.go": "" }), { path: "api_test.go" })).toBeUndefined();
  });

  it("runs a JVM test class with maven, gradle or sbt, package read from the source", () => {
    const src = "package com.acme.api;\n\nclass ApiTest {}\n";
    const path = "src/test/java/com/acme/api/ApiTest.java";
    expect(inferTestCommand(workspace({ "pom.xml": "<project/>", [path]: src }), { path, name: "testGet" }))
      .toBe("mvn -q test -Dtest='ApiTest#testGet'");
    expect(inferTestCommand(workspace({ "build.gradle.kts": "", gradlew: "", [path]: src }), { path, name: "testGet" }))
      .toBe("./gradlew test --tests com.acme.api.ApiTest.testGet");
    expect(inferTestCommand(workspace({ "build.gradle": "", [path]: src }), { path }))
      .toBe("gradle test --tests com.acme.api.ApiTest");
    // A module's build file with the wrapper at the root.
    expect(inferTestCommand(workspace({ "settings.gradle": "", gradlew: "", "core/build.gradle": "", [`core/${path}`]: src }), { path: `core/${path}` }))
      .toBe("cd core && ../gradlew test --tests com.acme.api.ApiTest");
    const scala = "src/test/scala/a/SpecSuite.scala";
    expect(inferTestCommand(workspace({ "build.sbt": "", [scala]: "package a\n" }), { path: scala }))
      .toBe("sbt 'testOnly a.SpecSuite'");
  });

  it("runs cargo test only for a named test", () => {
    const ws = workspace({ "Cargo.toml": "[package]\n", "tests/api.rs": "" });
    expect(inferTestCommand(ws, { path: "tests/api.rs", name: "api::gets_one" })).toBe("cargo test gets_one");
    expect(inferTestCommand(ws, { path: "tests/api.rs" })).toBeUndefined();
  });

  it("quotes paths with spaces and quotes", () => {
    const ws = workspace({ "my app/package.json": pkg({ test: "vitest run" }), "my app/src/it's.test.ts": "" });
    expect(inferTestCommand(ws, { path: "my app/src/it's.test.ts", name: "a 'b'" }))
      .toBe(`cd 'my app' && npx vitest run 'src/it'"'"'s.test.ts' -t 'a '"'"'b'"'"''`);
    expect(shellQuote("plain/path.ts")).toBe("plain/path.ts");
  });

  // Creating a link needs a privilege Windows runners may not grant.
  it.skipIf(process.platform === "win32")("never reads a config that links outside the workspace, or a test outside it", () => {
    const outside = mkdtempSync(join(tmpdir(), "ix-test-command-out-"));
    roots.push(outside);
    writeFileSync(join(outside, "package.json"), pkg({ test: "vitest run" }));
    const ws = workspace({ "src/a.test.ts": "" });
    symlinkSync(join(outside, "package.json"), join(ws, "package.json"));
    expect(inferTestCommand(ws, { path: "src/a.test.ts" })).toBeUndefined();
    expect(inferTestCommand(ws, { path: "../elsewhere/a.test.ts" })).toBeUndefined();
  });

  it("does not read an oversized config", () => {
    const ws = workspace({ "package.json": JSON.stringify({ scripts: { test: "vitest run" }, pad: "x".repeat(300 * 1024) }), "a.test.ts": "" });
    expect(inferTestCommand(ws, { path: "a.test.ts" })).toBeUndefined();
  });
});

describe("mergeRuns", () => {
  it("merges tests with the same runner and directory into one command", () => {
    const ws = workspace({ "package.json": pkg({ test: "vitest run" }), "a.test.ts": "", "b.test.ts": "", "go.mod": "", "x/x_test.go": "", "y/y_test.go": "" });
    const js = mergeRuns([testRunFor(ws, { path: "a.test.ts" })!, testRunFor(ws, { path: "b.test.ts" })!]);
    expect(js).toHaveLength(1);
    expect(renderRun(js[0], ws)).toBe("npx vitest run a.test.ts b.test.ts");
    const go = mergeRuns([testRunFor(ws, { path: "x/x_test.go", name: "TestX" })!, testRunFor(ws, { path: "y/y_test.go", name: "TestY" })!]);
    expect(renderRun(go[0], ws)).toBe("go test ./x ./y -run '^(TestX|TestY)$'");
    // Different names for vitest: whole files, no -t.
    const named = mergeRuns([testRunFor(ws, { path: "a.test.ts", name: "one" })!, testRunFor(ws, { path: "b.test.ts", name: "two" })!]);
    expect(renderRun(named[0], ws)).toBe("npx vitest run a.test.ts b.test.ts");
  });

  it("writes the command for the directory it is run from", () => {
    const ws = workspace({ "web/package.json": pkg({ test: "vitest run" }), "web/a.test.ts": "", "docs/index.md": "" });
    const run = testRunFor(ws, { path: "web/a.test.ts" })!;
    expect(renderRun(run, join(ws, "web"))).toBe("npx vitest run a.test.ts");
    expect(renderRun(run, join(ws, "docs"))).toBe("cd ../web && npx vitest run a.test.ts");
  });
});
