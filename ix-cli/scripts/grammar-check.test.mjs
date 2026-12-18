// Copyright 2026 Ix Infrastructure Inc.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ciIsSet,
  describeInstallLog,
  failureMessage,
  findInstallLog,
  grammarPackages,
  grammarProblems,
  installDetails,
  npmLogsDir,
  parseProblems,
} from "./grammar-check.mjs";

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
    expect(text).toContain("no npm log clearly matches this install");
  });

  it("includes what npm logged", () => {
    const text = failureMessage({ loaded: 26, total: 27, problems: ["a problem"], install: ["first detail", "second detail"] });
    expect(text).toContain("  - first detail\n  - second detail");
    expect(text).not.toContain("no npm log clearly matches");
  });
});

describe("parseProblems", () => {
  const good = () => ({ entities: [{ name: "GrammarCheck" }, { name: "run" }] });

  it("finds nothing wrong when both files parse", () => {
    expect(parseProblems(good)).toEqual([]);
  });

  it("names Swift when its file does not parse", () => {
    expect(parseProblems((file) => (file.endsWith(".swift") ? null : good()))).toEqual([
      "parsing a Swift file did not find `GrammarCheck`",
      "parsing a Swift file did not find `run`",
    ]);
    expect(parseProblems((file) => {
      if (file.endsWith(".swift")) throw new Error("bad parse");
      return good();
    })).toEqual(["parsing a Swift file failed: bad parse"]);
  });
});

describe("npmLogsDir", () => {
  it("uses npm's logs-dir, then its cache, then its default", () => {
    expect(npmLogsDir({ npm_config_logs_dir: "/logs", npm_config_cache: "/cache" }, "linux", "/home/me")).toBe("/logs");
    expect(npmLogsDir({ NPM_CONFIG_CACHE: "/cache", npm_config_logs_dir: "" }, "linux", "/home/me")).toBe(join("/cache", "_logs"));
    expect(npmLogsDir({}, "darwin", "/home/me")).toBe(join("/home/me", ".npm", "_logs"));
    expect(npmLogsDir({ LOCALAPPDATA: "/local" }, "win32", "/home/me")).toBe(join("/local", "npm-cache", "_logs"));
    expect(npmLogsDir({}, "win32", "/home/me")).toBe(join("/home/me", "npm-cache", "_logs"));
  });
});

describe("findInstallLog", () => {
  const INSTALL = [
    "7 verbose title npm ci",
    "420 info run tree-sitter@0.25.1 install node_modules/tree-sitter node-gyp-build",
  ];
  const START = Date.parse("2026-01-02T03:04:05.678Z");
  let dir;
  let logs;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ix-npm-log-"));
    logs = join(dir, "logs");
    mkdirSync(logs);
    mkdirSync(join(dir, "node_modules"));
    // The install finished 60 seconds after START.
    writeWithTime(join(dir, "node_modules", ".package-lock.json"), "{}", START + 60_000);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function writeWithTime(path, text, time) {
    writeFileSync(path, text);
    utimesSync(path, new Date(time), new Date(time));
  }

  /** Writes a log as npm names it; `start` and `end` are ms after START. */
  function writeLog(lines, start, end) {
    const name = new Date(START + start).toISOString().replace(/[:.]/g, "_");
    writeWithTime(join(logs, `${name}-debug-0.log`), lines.join("\n"), START + end);
  }

  it("finds the one install log that covers the install, for ci and install", () => {
    writeLog(INSTALL, 0, 61_000);
    expect(findInstallLog(dir, logs)).toEqual(INSTALL);
    rmSync(logs, { recursive: true });
    mkdirSync(logs);
    const npmInstall = ["7 verbose title npm install", INSTALL[1]];
    writeLog(npmInstall, 0, 61_000);
    expect(findInstallLog(dir, logs)).toEqual(npmInstall);
  });

  it("reads a log with Windows line endings", () => {
    writeLog([INSTALL.join("\r\n")], 0, 61_000);
    expect(findInstallLog(dir, logs)).toEqual(INSTALL);
  });

  it("ignores logs that ended before the install or started after it", () => {
    writeLog(INSTALL, -600_000, -500_000);
    writeLog(INSTALL, 61_000, 120_000);
    expect(findInstallLog(dir, logs)).toBeUndefined();
  });

  it("ignores ix-cli's install, other commands and other files, even at the right time", () => {
    writeLog(["7 verbose title npm ci", "90 info run esbuild@0.28.1 postinstall node_modules/esbuild node install.js"], 0, 61_000);
    writeLog(["7 verbose title npm run build", INSTALL[1]], 1, 61_000);
    writeLog(["7 verbose title npm prune", INSTALL[1]], 2, 61_000);
    writeWithTime(join(logs, "notes.log"), INSTALL.join("\n"), START + 61_000);
    expect(findInstallLog(dir, logs)).toBeUndefined();
  });

  it("uses neither log when two match", () => {
    writeLog(INSTALL, 0, 61_000);
    writeLog(INSTALL, 1_000, 62_000);
    expect(findInstallLog(dir, logs)).toBeUndefined();
    expect(installDetails(dir, packages, { npm_config_logs_dir: logs })).toEqual(["no npm log clearly matches this install"]);
  });

  it("installDetails describes the matching log", () => {
    writeLog([...INSTALL, "500 info run tree-sitter-cli@0.23.2 install { code: 1, signal: null }"], 0, 61_000);
    expect(installDetails(dir, packages, { npm_config_logs_dir: logs }))
      .toEqual(["tree-sitter-cli: install script failed (code 1, signal null)"]);
  });

  it("installDetails never throws, with no logs, no log folder or no node_modules", () => {
    const none = ["no npm log clearly matches this install"];
    expect(installDetails(dir, packages, { npm_config_logs_dir: logs })).toEqual(none);
    expect(installDetails(dir, packages, { npm_config_logs_dir: join(dir, "missing") })).toEqual(none);
    rmSync(join(dir, "node_modules"), { recursive: true });
    expect(installDetails(dir, packages, { npm_config_logs_dir: logs })).toEqual(none);
  });
});

describe("describeInstallLog", () => {
  const result = (name, code, signal = "null") => `9 info run ${name}@1.2.3 install { code: ${code}, signal: ${signal} }`;
  const drop = (path) => `9 verbose reify failed optional dependency ${path}`;

  it("gives a failed script's code and signal, numeric or not", () => {
    expect(describeInstallLog([
      result("tree-sitter-cli", "1"),
      result("tree-sitter-kotlin", "127"),
      result("tree-sitter-sas", "'ENOENT'", "undefined"),
      result("@davisvaughan/tree-sitter-r", "null", "'SIGKILL'"),
      result("tree-sitter", "0"),
    ], packages)).toEqual([
      "@davisvaughan/tree-sitter-r: install script failed (code null, signal 'SIGKILL')",
      "tree-sitter-cli: install script failed (code 1, signal null)",
      "tree-sitter-kotlin: install script failed (code 127, signal null)",
      "tree-sitter-sas: install script failed (code 'ENOENT', signal undefined)",
      "install scripts that exited 0: tree-sitter",
    ]);
  });

  it("lists every tree-sitter package npm dropped, and ignores other packages", () => {
    expect(describeInstallLog([
      result("tree-sitter-cli", "1"),
      drop("/w/node_modules/tree-sitter-swift"),
      drop("C:\\w\\node_modules\\tree-sitter-swift\\node_modules\\tree-sitter-cli"),
      drop("/w/node_modules/@davisvaughan/tree-sitter-r"),
      drop("/w/node_modules/fsevents"),
      drop("/w/node_modules/lightningcss-darwin-arm64"),
    ], packages)).toEqual([
      "tree-sitter-cli: install script failed (code 1, signal null)",
      "npm dropped: @davisvaughan/tree-sitter-r, tree-sitter-cli, tree-sitter-swift",
    ]);
  });

  it("says so when no script failed", () => {
    expect(describeInstallLog([drop("/w/node_modules/tree-sitter-swift")], packages)).toEqual([
      "npm dropped: tree-sitter-swift",
      "no install script is logged as failing, so the log does not show why a grammar is missing",
    ]);
  });

  it("never prints a value it does not recognise", () => {
    const planted = "do_not_print_me";
    const report = describeInstallLog([
      `1 verbose argv "ci" "--//registry.example/:_authToken=${planted}"`,
      `2 error ${planted}`,
      result(planted, "1"),
      result(`tree-sitter-${planted}`, "1"),
      result("tree-sitter-swift", `'${planted}'`, `'SIG${planted}'`),
      result("tree-sitter-kotlin", "1", `null, env: '${planted}'`),
      `9 info run tree-sitter-sas@1.2.3-${planted} install { code: 2, signal: null }`,
      `9 info run tree-sitter-go@1.2.3 install node_modules/tree-sitter-go ${planted}`,
      drop(`/w/${planted}/node_modules/tree-sitter-swift`),
      drop(`/w/node_modules/${planted}`),
      drop(`/w/node_modules/tree-sitter-swift/${planted}`),
      `output: 9 info run tree-sitter-go@1.2.3 install { code: 1, signal: null }`,
    ], packages);
    expect(report).toEqual([
      "tree-sitter-kotlin: install script failed (code 1, signal unreadable)",
      "tree-sitter-sas: install script failed (code 2, signal null)",
      "tree-sitter-swift: install script failed (code unreadable, signal unreadable)",
      "npm dropped: tree-sitter-swift",
    ]);
    expect(failureMessage({ loaded: 26, total: 27, problems: [], install: report })).not.toContain(planted);
  });
});

// tree-sitter-swift depends on tree-sitter-cli, a tool for writing grammars
// that nothing here runs. The real package downloads a program when it is
// installed, and if that fails, npm can drop Swift too. So core-ingestion's
// package.json overrides it with node-addon-api, which Swift needs anyway and
// which has no install script. If a grammar ever needs the real tool, change
// the override and this test together.
describe("core-ingestion's lockfile", () => {
  const lock = JSON.parse(readFileSync(join(coreDir, "package-lock.json"), "utf8")).packages;
  const nameOf = (path, entry) => entry.name ?? path.split("node_modules/").pop();

  it("replaces tree-sitter-cli with node-addon-api", () => {
    const found = Object.keys(lock).filter((path) => path.endsWith("node_modules/tree-sitter-cli"));
    expect(found).toHaveLength(1);
    const entry = lock[found[0]];
    // npm checks only an alias's version, so the package name is checked here.
    expect(entry).toMatchObject({
      name: "node-addon-api",
      version: "8.8.0",
      integrity: "sha512-c5Ko1fZJIJmzhFIkhRN76WTq+fC6tWnGy9CXA0fA+XygsWZmEwG8vmbkNqxMyoaa0Tin4djul49NzdVcJJcjeA==",
    });
    expect(entry).not.toHaveProperty("hasInstallScript");
    expect(entry).not.toHaveProperty("bin");
  });

  it("has install scripts only in tree-sitter, the grammars and fsevents (dev only)", () => {
    // By name, not `tree-sitter-*`, which the real tree-sitter-cli would match.
    const allowed = new Set(["tree-sitter", ...packages]);
    const unexpected = Object.entries(lock)
      .filter(([, entry]) => entry.hasInstallScript)
      .filter(([path, entry]) => {
        const name = nameOf(path, entry);
        return !allowed.has(name) && !(name === "fsevents" && entry.dev);
      })
      .map(([path]) => path);
    expect(unexpected).toEqual([]);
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

  it("reports Swift when its package is missing, without changing the result", () => {
    const result = check("tree-sitter-swift");
    expect(result.loaded).toBeLessThan(result.total);
    expect(result.problems).toEqual(expect.arrayContaining([
      "tree-sitter-swift (swift) did not load: Cannot find module 'tree-sitter-swift'",
      "parsing a Swift file did not find `GrammarCheck`",
      "parsing a Swift file did not find `run`",
    ]));
    expect(result.install.length).toBeGreaterThan(0);
  });

  // Only in CI: a local install may be missing an optional grammar.
  it.runIf(ciIsSet(process.env))("loads all 27 grammars and parses Kotlin and Swift in CI", () => {
    expect(check()).toEqual({ loaded: 27, total: 27, problems: [] });
  });
});
