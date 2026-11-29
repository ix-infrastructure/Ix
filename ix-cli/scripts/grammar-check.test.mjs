// Copyright 2026 Ix Infrastructure Inc.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ciIsSet, failureMessage, grammarPackages, grammarProblems } from "./grammar-check.mjs";

const coreDir = resolve(fileURLToPath(new URL("../../core-ingestion", import.meta.url)));
const packages = grammarPackages(JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8")));
const built = existsSync(join(coreDir, "dist", "index.js"));

describe("ciIsSet", () => {
  it("is on for CI=true and off when unset, empty, false or 0", () => {
    for (const CI of ["true", "1", "TRUE"]) expect(ciIsSet({ CI }), CI).toBe(true);
    for (const CI of [undefined, "", " ", "false", "0"]) expect(ciIsSet({ CI }), String(CI)).toBe(false);
  });
});

describe("grammarPackages", () => {
  it("lists required, optional and scoped grammars, but not tree-sitter or dev dependencies", () => {
    expect(grammarPackages({
      dependencies: { "tree-sitter": "1", "tree-sitter-go": "1" },
      optionalDependencies: { "@scope/tree-sitter-r": "1", other: "1" },
      devDependencies: { "tree-sitter-dev": "1" },
    })).toEqual(["@scope/tree-sitter-r", "tree-sitter-go"]);
  });

  it("finds the 27 grammars core-ingestion depends on", () => {
    expect(packages).toHaveLength(27);
    expect(packages).toEqual(expect.arrayContaining(["tree-sitter-kotlin", "tree-sitter-c-sharp", "@davisvaughan/tree-sitter-r"]));
  });
});

describe("grammarProblems", () => {
  const listed = ["tree-sitter-c", "tree-sitter-c-sharp", "tree-sitter-kotlin"];
  const good = [
    { language: "c", loaded: true },
    { language: "csharp", loaded: true },
    { language: "kotlin", loaded: true, package: "tree-sitter-kotlin" },
  ];

  it("finds nothing wrong when every listed grammar loaded", () => {
    expect(grammarProblems(good, listed)).toEqual([]);
  });

  it("names a grammar that did not load, with its reason", () => {
    const status = [...good.slice(0, 2), { ...good[2], loaded: false, reason: "Cannot find module" }];
    expect(grammarProblems(status, listed)).toEqual(["tree-sitter-kotlin (kotlin) did not load: Cannot find module"]);
  });

  it("names a listed grammar that no language uses", () => {
    expect(grammarProblems(good.slice(0, 2), listed))
      .toEqual(["tree-sitter-kotlin is in package.json, but no language in grammarStatus() uses it"]);
    // Statically imported grammars are compared as well.
    expect(grammarProblems([good[0], good[2]], listed))
      .toEqual(["tree-sitter-c-sharp is in package.json, but no language in grammarStatus() uses it"]);
  });

  it("names a language whose package is not listed", () => {
    expect(grammarProblems(good, listed.slice(0, 2)))
      .toEqual(["kotlin uses tree-sitter-kotlin, which package.json does not list"]);
    expect(grammarProblems(good, ["tree-sitter-c", "tree-sitter-kotlin"]))
      .toEqual(["csharp uses an unknown package, which package.json does not list"]);
  });
});

describe("failureMessage", () => {
  it("gives the count, every problem and the cache hint", () => {
    const text = failureMessage({ loaded: 25, total: 27, problems: ["first problem", "second problem"] });
    expect(text).toContain("25 of 27 grammars loaded");
    expect(text).toContain("  - first problem\n  - second problem");
    expect(text).toContain("cache");
  });
});

// The real core-ingestion build, each run in its own process. CI builds it
// before the unit tests.
describe.skipIf(!built)("checkGrammars on the built core-ingestion", () => {
  let dir;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "ix-grammar-check-")); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  /** Runs the check; `missing` is a package that cannot be found, as when npm removed it. */
  function check(missing) {
    const args = ["--input-type=module", "-e", `
      const { checkGrammars } = await import(${JSON.stringify(new URL("./grammar-check.mjs", import.meta.url).href)});
      console.log("RESULT " + JSON.stringify(await checkGrammars(${JSON.stringify(coreDir)})));
    `];
    if (missing) {
      const hook = join(dir, "missing.mjs");
      writeFileSync(hook, `
        import Module from "node:module";
        const find = Module._resolveFilename;
        Module._resolveFilename = function (request, ...rest) {
          if (request === ${JSON.stringify(missing)}) {
            throw Object.assign(new Error("Cannot find module '" + request + "'"), { code: "MODULE_NOT_FOUND" });
          }
          return find.call(this, request, ...rest);
        };
      `);
      args.unshift("--import", pathToFileURL(hook).href);
    }
    const run = spawnSync(process.execPath, args, { encoding: "utf8" });
    const line = run.stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT "));
    expect(line, run.stderr).toBeDefined();
    return JSON.parse(line.slice("RESULT ".length));
  }

  it("reports Kotlin when its package is missing", () => {
    const result = check("tree-sitter-kotlin");
    expect(result.loaded).toBeLessThan(result.total);
    expect(result.problems).toEqual(expect.arrayContaining([
      "tree-sitter-kotlin (kotlin) did not load: Cannot find module 'tree-sitter-kotlin'",
      "parsing a Kotlin file did not find `GrammarCheck`",
    ]));
  });

  // Only in CI: a local install may be missing an optional grammar.
  it.runIf(ciIsSet(process.env))("loads all 27 grammars and parses Kotlin in CI", () => {
    expect(check()).toEqual({ loaded: 27, total: 27, problems: [] });
  });
});
