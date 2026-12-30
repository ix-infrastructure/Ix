// Copyright 2026 Ix Infrastructure Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";

import { registerDependsCommand } from "../commands/depends.js";
import { registerTraceCommand } from "../commands/trace.js";
import { expandAnswer } from "./helpers/expand-answer.js";

/**
 * `--tests-only` and `--depth` on `ix depends` and `ix trace` (#1281), through
 * the registered commands and the real resolver, over the two graphs of the
 * issue. `--tests-only` used to filter the candidates for the target, so it
 * said that a production function does not exist.
 */

vi.mock("../bootstrap.js", async (orig) => ({
  ...(await orig<typeof import("../bootstrap.js")>()),
  resolveWorkspaceId: () => "ws-test",
}));

const { search, expand } = vi.hoisted(() => ({ search: vi.fn(), expand: vi.fn() }));

vi.mock("../../client/api.js", () => ({
  IxClient: class {
    async workspaceSystem() { return { systemId: null }; }
    async search(...args: unknown[]) { return search(...args); }
    async expand(...args: unknown[]) { return expand(...args); }
  },
}));

vi.mock("../config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../config.js")>(),
  readStitchScope: () => undefined,
  writeStitchScope: vi.fn(),
}));

const node = (name: string, path: string, role = "production", kind = "function") =>
  ({ id: `${name}-id`, name, kind, attrs: { role }, provenance: { sourceUri: path } });

const PARSE = node("parseAmount", "src/money.ts");
const INVOICE = node("invoice", "src/invoice.ts");
const RUN_CHECKS = node("runChecks", "test/money.test.ts", "test");
const TEST_FILE = node("money.test.ts", "test/money.test.ts", "test", "file");
const UNTESTED = node("roundAmount", "src/round.ts");
const REPORT = node("report", "src/report.ts");
// A test helper with a similar name: --tests-only used to answer for it.
const CHECK_PARSE = node("checkParseAmount", "test/helpers.ts", "test");
const BASE = node("base", "src/chain.ts");
const NEAR = node("near1", "src/chain.ts");
const BOTH = node("both1", "src/chain.ts");
const TOP = node("top1", "src/chain.ts");

const NODES = [PARSE, INVOICE, RUN_CHECKS, TEST_FILE, UNTESTED, REPORT, CHECK_PARSE, BASE, NEAR, BOTH, TOP];

/** Callers by callee. */
const CALLERS: Record<string, any[]> = {
  [PARSE.id]: [INVOICE, RUN_CHECKS],
  [RUN_CHECKS.id]: [TEST_FILE],
  [UNTESTED.id]: [REPORT],
  // near1 comes first, so both1 is first met at depth 2.
  [BASE.id]: [NEAR, BOTH],
  [NEAR.id]: [BOTH],
  [BOTH.id]: [TOP],
};

async function run(args: string[]): Promise<{ stdout: string; exitCode: typeof process.exitCode }> {
  const program = new Command().name("ix").exitOverride();
  registerDependsCommand(program);
  registerTraceCommand(program);
  const stdout: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...parts) => { stdout.push(parts.join(" ")); });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
  await program.parseAsync(args, { from: "user" });
  return { stdout: stdout.join("\n").replace(/\x1b\[[0-9;]*m/g, ""), exitCode: process.exitCode };
}

let savedExitCode: typeof process.exitCode;

beforeEach(() => {
  savedExitCode = process.exitCode;
  process.exitCode = undefined;
  search.mockReset().mockImplementation(async (term: string, opts?: { kind?: string }) =>
    NODES.filter((n) => n.name.toLowerCase().includes(term.toLowerCase()) && (!opts?.kind || n.kind === opts.kind)));
  expand.mockReset().mockImplementation(async (id: string, opts: { direction: string; predicates: string[] }) =>
    expandAnswer(id, opts.direction, {
      CALLS: opts.direction === "in" ? CALLERS[id] ?? [] : NODES.filter((n) => CALLERS[n.id]?.some((c) => c.id === id)),
    }, opts.predicates));
});

afterEach(() => {
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
});

const COMMANDS: Array<[string, (symbol: string) => string[]]> = [
  ["ix depends", (s) => ["depends", s]],
  ["ix trace --upstream", (s) => ["trace", s, "--upstream"]],
  ["ix trace", (s) => ["trace", s]],
];
const FORMATS = ["text", "llm", "json"];

describe.each(COMMANDS)("%s --tests-only", (_name, command) => {
  it.each(FORMATS)("answers for a production target with its tests, not its other callers (%s)", async (format) => {
    const { stdout, exitCode } = await run([...command("parseAmount"), "--tests-only", "--format", format]);
    expect(exitCode).toBeUndefined();
    expect(stdout).toContain("parseAmount");
    expect(stdout).toContain("runChecks");
    expect(stdout).toContain("money.test.ts");
    expect(stdout).not.toContain("invoice");
    expect(stdout).not.toContain("checkParseAmount");
    expect(stdout).not.toMatch(/no tests found/i);
  });

  it.each(FORMATS)("says that no tests were found, with a found target's exit code (%s)", async (format) => {
    const { stdout, exitCode } = await run([...command("roundAmount"), "--tests-only", "--format", format]);
    expect(exitCode).toBeUndefined();
    expect(stdout).toContain("No tests found for roundAmount");
    expect(stdout).not.toContain("report");
    expect(stdout).not.toMatch(/No entity found|unresolved_target|no_edges/);
    if (format === "llm") expect(stdout).toContain("diagnostic code=no_tests");
    if (format === "json") expect(JSON.parse(stdout).diagnostics.map((d: { code: string }) => d.code)).toEqual(["no_tests"]);
  });

  it("resolves the target as it does without the option", async () => {
    const target = async (extra: string[]) => {
      const out = JSON.parse((await run([...command("parseAmount"), "--format", "json", ...extra])).stdout);
      return out.resolvedTarget ?? out.target;
    };
    expect(await target(["--tests-only"])).toEqual(await target([]));
  });

  it("changes nothing without it: every caller is listed, no test count is added", async () => {
    const { stdout } = await run([...command("parseAmount"), "--format", "llm"]);
    for (const name of ["invoice", "runChecks", "money.test.ts"]) expect(stdout).toContain(`name=${name}`);
    expect(stdout).not.toContain("tests_found");
  });

  it("still says that a bound stopped the walk when it found no tests", async () => {
    for (const format of ["llm", "json"]) {
      const { stdout } = await run([...command("base"), "--tests-only", "--depth", "1", "--format", format]);
      expect(stdout).toContain("no_tests");
      expect(stdout).toContain("depth_limited");
    }
  });
});

describe.each(COMMANDS.slice(0, 2))("%s --depth", (_name, command) => {
  const listed = async (args: string[]) =>
    [...(await run([...command("base"), ...args, "--format", "llm"])).stdout.matchAll(/name=(\w+)/g)].map((m) => m[1]);

  it("lists an entity within the depth whose caller was first met at the limit", async () => {
    // top1 -> both1 -> base is two steps; both1 is met first under near1.
    expect(await listed(["--depth", "2"])).toEqual(["near1", "both1", "both1", "top1"]);
    expect(new Set(await listed(["--depth", "3"]))).toEqual(new Set(["near1", "both1", "top1"]));
  });
});
