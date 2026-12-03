// Copyright 2026 Ix Infrastructure Inc.

import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command, CommanderError } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCacheSettings, registerCostCommand, runPolicy, type PolicyDeps } from "../commands/cost.js";
import { readCacheSettings } from "../cost/settings.js";
import { assistant, NOW, scratch, type Scratch } from "./helpers/cost-fixtures.js";

let s: Scratch;
let out: string[];
let err: string[];

beforeEach(() => {
  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
});

afterEach(() => {
  vi.restoreAllMocks();
  s?.cleanup();
});

/** A per-token interactive session that idles 10 minutes between requests: cheaper on the 1-hour cache. */
function idleSession(): void {
  s.write("projects/-w/s1.jsonl", [
    assistant({ id: "a", t: 0, w5: 100_000, out: 100 }),
    assistant({ id: "b", t: 600, w5: 101_000, out: 100 }),
    assistant({ id: "c", t: 1_200, w5: 102_000, out: 100 }),
  ]);
}

/** A per-token interactive session that never pauses: the 1-hour cache only costs more. */
function busySession(): void {
  s.write("projects/-w/s1.jsonl", [
    assistant({ id: "a", t: 0, w5: 100_000, out: 100 }),
    assistant({ id: "b", t: 30, read: 100_000, w5: 1_000, out: 100 }),
    assistant({ id: "c", t: 60, read: 101_000, w5: 1_000, out: 100 }),
  ]);
}

/** A subscription main conversation (1-hour writes): promptCacheTtl has nothing to change. */
function subscriptionSession(): void {
  s.write("projects/-w/s1.jsonl", [
    assistant({ id: "a", t: 0, w1: 100_000, out: 100 }),
    assistant({ id: "b", t: 600, read: 100_000, w1: 1_000, out: 100 }),
  ]);
}

/** Subagents of s1 that wait 10 minutes on a tool call between requests, on the 5-minute cache. */
function idleSubagents(): void {
  for (const n of [1, 2]) {
    s.write(`projects/-w/s1/subagents/agent-a${n}.jsonl`, [
      assistant({ id: `a${n}0`, t: 0, w5: 100_000, out: 100, sidechain: true }),
      assistant({ id: `a${n}1`, t: 600, w5: 101_000, out: 100, sidechain: true }),
      assistant({ id: `a${n}2`, t: 1_200, w5: 102_000, out: 100, sidechain: true }),
    ]);
  }
}

/** Subagents that never pause: the 1-hour cache only costs them more. */
function busySubagents(): void {
  s.write("projects/-w/s1/subagents/agent-b1.jsonl", [
    assistant({ id: "b10", t: 0, w5: 100_000, out: 100, sidechain: true }),
    assistant({ id: "b11", t: 20, read: 100_000, w5: 1_000, out: 100, sidechain: true }),
  ]);
}

function backups(): string[] {
  return readdirSync(s.root).filter((f) => f.startsWith("settings.json.bak-ix-"));
}

/** A terminal that answers each question with `answer(question)`; null is no answer (Ctrl-C, end of input). */
function answering(answer: (question: string) => string | null): PolicyDeps["terminal"] {
  return () => ({ ask: async (question: string) => answer(question), close: () => {} });
}

function deps(over: Partial<PolicyDeps> = {}): PolicyDeps {
  return { env: { CLAUDE_CONFIG_DIR: s.root }, now: () => NOW, interactive: false, terminal: answering(() => "n"), ixHome: () => join(s.root, "ix-home"), ...over };
}

const settingsPath = () => join(s.root, "settings.json");

const EXISTING = {
  model: "opus",
  permissions: { allow: ["Bash(npm test)"], deny: [] },
  env: { FOO: "1" },
  hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "x" }] }] },
};

describe("applyCacheSettings", () => {
  it("adds promptCacheTtl, leaves every other key as it was, and backs up the old file", () => {
    s = scratch();
    const original = `${JSON.stringify(EXISTING, null, 4)}\n`;
    writeFileSync(settingsPath(), original);
    const result = applyCacheSettings(settingsPath(), { promptCacheTtl: "1h" }, new Date(NOW));
    expect(result.changed).toEqual(["promptCacheTtl"]);
    expect(result.backup).toBe(`${settingsPath()}.bak-ix-20261121T000000Z`);
    expect(readFileSync(result.backup!, "utf8")).toBe(original);
    const after = JSON.parse(readFileSync(settingsPath(), "utf8"));
    expect(after).toEqual({ ...EXISTING, promptCacheTtl: "1h" });
    expect(Object.keys(after)).toEqual([...Object.keys(EXISTING), "promptCacheTtl"]);
  });

  it("replaces another value in place and creates a missing file", () => {
    s = scratch();
    writeFileSync(settingsPath(), JSON.stringify({ a: 1, promptCacheTtl: "5m", b: 2 }));
    applyCacheSettings(settingsPath(), { promptCacheTtl: "1h" }, new Date(NOW));
    expect(Object.entries(JSON.parse(readFileSync(settingsPath(), "utf8")))).toEqual([["a", 1], ["promptCacheTtl", "1h"], ["b", 2]]);

    const fresh = join(s.root, "new", "settings.json");
    expect(applyCacheSettings(fresh, { promptCacheTtl: "1h" }, new Date(NOW))).toEqual({ changed: ["promptCacheTtl"], backup: undefined });
    expect(JSON.parse(readFileSync(fresh, "utf8"))).toEqual({ promptCacheTtl: "1h" });
  });

  it("changes nothing when it is already set, and refuses a file that is not a JSON object", () => {
    s = scratch();
    writeFileSync(settingsPath(), JSON.stringify({ promptCacheTtl: "1h" }));
    expect(applyCacheSettings(settingsPath(), { promptCacheTtl: "1h" })).toEqual({ changed: [] });
    writeFileSync(settingsPath(), "{ broken");
    expect(() => applyCacheSettings(settingsPath(), { promptCacheTtl: "1h" })).toThrow();
    expect(readFileSync(settingsPath(), "utf8")).toBe("{ broken");
    expect(readdirSync(s.root).filter((f) => f.includes(".bak-ix-"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("writes through a symlinked settings file and keeps the link and the file's mode", () => {
    s = scratch();
    const dotfiles = join(s.root, "dotfiles");
    mkdirSync(dotfiles);
    const real = join(dotfiles, "claude-settings.json");
    writeFileSync(real, JSON.stringify(EXISTING), { mode: 0o600 });
    chmodSync(real, 0o600);
    symlinkSync(real, settingsPath());
    const result = applyCacheSettings(settingsPath(), { promptCacheTtl: "1h" }, new Date(NOW));
    expect(lstatSync(settingsPath()).isSymbolicLink()).toBe(true);
    expect(readlinkSync(settingsPath())).toBe(real);
    expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ ...EXISTING, promptCacheTtl: "1h" });
    expect(statSync(real).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(result.backup!, "utf8"))).toEqual(EXISTING);
    expect(readdirSync(dotfiles)).toEqual(["claude-settings.json"]);

    // A link to a file that does not exist yet: the file is created where the link points.
    const later = join(dotfiles, "later.json");
    const link = join(s.root, "linked.json");
    symlinkSync(later, link);
    applyCacheSettings(link, { subagentPromptCacheTtl: "1h" }, new Date(NOW));
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(later, "utf8"))).toEqual({ subagentPromptCacheTtl: "1h" });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("leaves the old file and no temp file when the write fails", () => {
    s = scratch();
    const locked = join(s.root, "locked");
    mkdirSync(locked);
    const real = join(locked, "settings.json");
    writeFileSync(real, JSON.stringify(EXISTING));
    symlinkSync(real, settingsPath());
    chmodSync(locked, 0o500);
    try {
      expect(() => applyCacheSettings(settingsPath(), { promptCacheTtl: "1h" }, new Date(NOW))).toThrow();
      expect(readdirSync(locked)).toEqual(["settings.json"]);
      expect(JSON.parse(readFileSync(real, "utf8"))).toEqual(EXISTING);
      expect(readdirSync(s.root).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("sets several keys with one backup, and changes only the ones that differ", () => {
    s = scratch();
    writeFileSync(settingsPath(), JSON.stringify({ ...EXISTING, promptCacheTtl: "1h" }));
    const result = applyCacheSettings(settingsPath(), { promptCacheTtl: "1h", subagentPromptCacheTtl: "1h" }, new Date(NOW));
    expect(result.changed).toEqual(["subagentPromptCacheTtl"]);
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ ...EXISTING, promptCacheTtl: "1h", subagentPromptCacheTtl: "1h" });
    expect(backups()).toHaveLength(1);
  });
});

describe("ix cost policy --apply", () => {
  it("recommends the 1-hour cache and writes it with --yes", async () => {
    s = scratch();
    idleSession();
    writeFileSync(settingsPath(), JSON.stringify(EXISTING));
    expect(await runPolicy({ days: 30, apply: true, yes: true }, deps())).toBe(0);
    expect(out.join("\n")).toContain('"promptCacheTtl": "1h"');
    expect(out.join("\n")).toContain("CLAUDE_CODE_PROMPT_CACHE_TTL=5m");
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ ...EXISTING, promptCacheTtl: "1h" });
    expect(readdirSync(s.root).filter((f) => f.startsWith("settings.json.bak-ix-"))).toHaveLength(1);
  });

  it("refuses without --yes when there is no terminal to ask on", async () => {
    s = scratch();
    idleSession();
    writeFileSync(settingsPath(), JSON.stringify(EXISTING));
    const terminal = vi.fn(answering(() => "y"));
    expect(await runPolicy({ days: 30, apply: true }, deps({ interactive: false, terminal }))).toBe(1);
    expect(terminal).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual(EXISTING);
    expect(out.join("\n")).toMatch(/Not applied:.*--yes/);
  });

  it("asks on a terminal, and leaves the file alone on no", async () => {
    s = scratch();
    idleSession();
    expect(await runPolicy({ days: 30, apply: true }, deps({ interactive: true, terminal: answering(() => "n") }))).toBe(0);
    expect(existsSync(settingsPath())).toBe(false);
    expect(await runPolicy({ days: 30, apply: true }, deps({ interactive: true, terminal: answering(() => "yes") }))).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ promptCacheTtl: "1h" });
  });

  it("refuses when the replay says the 1-hour cache is not cheaper, even with --yes", async () => {
    s = scratch();
    busySession();
    writeFileSync(settingsPath(), JSON.stringify(EXISTING));
    expect(await runPolicy({ days: 30, apply: true, yes: true, json: true }, deps())).toBe(1);
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual(EXISTING);
    const json = JSON.parse(out.join("\n"));
    expect(json.recommendations.promptCacheTtl.value).toBeNull();
    expect(json.apply.settings.promptCacheTtl.status).toBe("refused");
  });

  it("refuses for a subscription user, whose main conversation is already on the 1-hour cache", async () => {
    s = scratch();
    s.write("projects/-w/s1.jsonl", [
      assistant({ id: "a", t: 0, w1: 100_000, out: 100 }),
      assistant({ id: "b", t: 600, read: 100_000, w1: 1_000, out: 100 }),
    ]);
    expect(await runPolicy({ days: 30, apply: true, yes: true }, deps())).toBe(1);
    expect(existsSync(settingsPath())).toBe(false);
    expect(out.join("\n")).toContain("already 1h within plan usage; overage drops to 5m");
  });
});

describe("ix cost policy --apply with subagents", () => {
  it("writes only subagentPromptCacheTtl for a subscription whose subagents idle past 5 minutes", async () => {
    s = scratch();
    subscriptionSession();
    idleSubagents();
    writeFileSync(settingsPath(), JSON.stringify(EXISTING));
    expect(await runPolicy({ days: 30, apply: true, yes: true, json: true }, deps())).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ ...EXISTING, subagentPromptCacheTtl: "1h" });
    expect(backups()).toHaveLength(1);
    const json = JSON.parse(out.join("\n"));
    expect(json.groups.map((g: { scope: string; billing: string }) => `${g.scope}/${g.billing}`)).toEqual(["main/1h", "subagent/5m"]);
    expect(json.recommendations.promptCacheTtl.value).toBeNull();
    expect(json.recommendations.subagentPromptCacheTtl.value).toBe("1h");
    expect(json.apply.settings).toEqual({
      promptCacheTtl: { status: "refused", reason: expect.stringContaining("no per-token interactive sessions") },
      subagentPromptCacheTtl: { status: "applied" },
    });
    expect(json.apply.backupPath).toBe(join(s.root, backups()[0]));
  });

  it("writes both keys, with one backup, when both replays say the 1-hour cache is cheaper", async () => {
    s = scratch();
    idleSession();
    idleSubagents();
    writeFileSync(settingsPath(), JSON.stringify(EXISTING));
    expect(await runPolicy({ days: 30, apply: true, yes: true }, deps())).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ ...EXISTING, promptCacheTtl: "1h", subagentPromptCacheTtl: "1h" });
    expect(backups()).toHaveLength(1);
    expect(out.join("\n")).toContain('Set "promptCacheTtl": "1h" and "subagentPromptCacheTtl": "1h"');
  });

  it("asks for each key on its own and writes only what was accepted", async () => {
    s = scratch();
    idleSession();
    idleSubagents();
    const asked: string[] = [];
    const terminal = answering((q) => {
      asked.push(q);
      return q.includes('"promptCacheTtl"') ? "y" : "n";
    });
    expect(await runPolicy({ days: 30, apply: true, json: true }, deps({ interactive: true, terminal }))).toBe(0);
    expect(asked).toHaveLength(2);
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ promptCacheTtl: "1h" });
    expect(JSON.parse(out.join("\n")).apply.settings).toEqual({
      promptCacheTtl: { status: "applied" },
      subagentPromptCacheTtl: { status: "declined" },
    });
  });

  it("takes no answer (Ctrl-C, end of input) as no, and still reports", async () => {
    s = scratch();
    idleSession();
    idleSubagents();
    const closed = vi.fn();
    const terminal = () => ({ ask: async () => null, close: closed });
    expect(await runPolicy({ days: 30, apply: true, json: true }, deps({ interactive: true, terminal }))).toBe(0);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(existsSync(settingsPath())).toBe(false);
    expect(JSON.parse(out.join("\n")).apply.settings).toEqual({
      promptCacheTtl: { status: "declined" },
      subagentPromptCacheTtl: { status: "declined" },
    });
  });

  it("writes promptCacheTtl alone when the subagents' replay is not cheaper", async () => {
    s = scratch();
    idleSession();
    busySubagents();
    writeFileSync(settingsPath(), JSON.stringify(EXISTING));
    expect(await runPolicy({ days: 30, apply: true, yes: true }, deps())).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual({ ...EXISTING, promptCacheTtl: "1h" });
    expect(out.join("\n")).toMatch(/Not applied: subagentPromptCacheTtl: the replay says the 1-hour cache would not have been cheaper/);
  });

  it("writes nothing when neither replay is cheaper, or without a terminal and --yes", async () => {
    s = scratch();
    busySession();
    busySubagents();
    writeFileSync(settingsPath(), JSON.stringify(EXISTING));
    expect(await runPolicy({ days: 30, apply: true, yes: true }, deps())).toBe(1);
    expect(JSON.parse(readFileSync(settingsPath(), "utf8"))).toEqual(EXISTING);
    s.cleanup();

    s = scratch();
    idleSession();
    idleSubagents();
    out.length = 0;
    expect(await runPolicy({ days: 30, apply: true, json: true }, deps({ interactive: false }))).toBe(1);
    expect(existsSync(settingsPath())).toBe(false);
    const settings = JSON.parse(out.join("\n")).apply.settings;
    expect(settings.promptCacheTtl.status).toBe("refused");
    expect(settings.subagentPromptCacheTtl.status).toBe("refused");
  });

  it("explains the per-token row in a footnote", async () => {
    s = scratch();
    idleSession();
    expect(await runPolicy({ days: 30 }, deps())).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("5m (per-token)*");
    expect(text).toContain("CLAUDE_CODE_PROMPT_CACHE_TTL=5m or FORCE_PROMPT_CACHING_5M");
  });
});

describe("a 1-hour cache the user configured", () => {
  it("is not taken for a subscription after --apply set it for a per-token user", async () => {
    s = scratch();
    idleSession();
    expect(await runPolicy({ days: 30, apply: true, yes: true }, deps())).toBe(0);
    const state = JSON.parse(readFileSync(join(s.root, "ix-home", "cost-policy.json"), "utf8"));
    expect(state.promptCacheTtl).toEqual({ appliedAt: new Date(NOW).toISOString(), billing: "per-token" });

    // The sessions after the change write to the 1-hour cache.
    s.write("projects/-w/s2.jsonl", [
      assistant({ id: "x0", t: 90_000, w1: 100_000, out: 100 }),
      assistant({ id: "x1", t: 90_600, read: 100_000, w1: 1_000, out: 100 }),
    ]);
    const later = deps({ now: () => NOW + 2 * 86_400_000 });
    out.length = 0;
    expect(await runPolicy({ days: 30, json: true }, later)).toBe(0);
    const json = JSON.parse(out.join("\n"));
    expect(json.groups.map((g: { mode: string; billing: string }) => `${g.mode}/${g.billing}`)).toEqual(["interactive/5m", "interactive/1h-configured"]);
    expect(json.subscription).toBeUndefined();
    expect(json.recommendations.promptCacheTtl.configured).toBe("settings.json");

    out.length = 0;
    expect(await runPolicy({ days: 30 }, later)).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("interactive, 1h (configured)");
    expect(text).toContain('Configured: "promptCacheTtl": "1h" is set (settings.json). On it your interactive sessions came to');
    expect(text).not.toContain("within plan usage");

    out.length = 0;
    expect(await runPolicy({ days: 30, apply: true, yes: true, json: true }, later)).toBe(0);
    expect(JSON.parse(out.join("\n")).apply.settings.promptCacheTtl).toEqual({ status: "already-set", reason: "set in settings.json" });
  });

  it("is read from the settings, their env block and the environment, and Ix's record", () => {
    s = scratch();
    const state = join(s.root, "ix-home", "cost-policy.json");
    const read = (settings: unknown, env: Record<string, string> = {}) => {
      writeFileSync(settingsPath(), JSON.stringify(settings));
      return readCacheSettings(settingsPath(), env, state);
    };
    expect(read({})).toEqual({ main: undefined, subagents: undefined });
    expect(read({ promptCacheTtl: "1h", subagentPromptCacheTtl: "1h" })).toEqual({ main: "settings.json", subagents: "settings.json" });
    expect(read({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } }).main).toBe("CLAUDE_CODE_PROMPT_CACHE_TTL");
    expect(read({}, { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }).main).toBe("CLAUDE_CODE_PROMPT_CACHE_TTL");
    expect(read({}, { ENABLE_PROMPT_CACHING_1H: "1" }).main).toBe("ENABLE_PROMPT_CACHING_1H");
    expect(read({}, { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h" }).subagents).toBe("CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL");
    // An explicit 5 minutes in the environment wins over the setting.
    expect(read({ promptCacheTtl: "1h" }, { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" }).main).toBeUndefined();
    mkdirSync(join(s.root, "ix-home"), { recursive: true });
    writeFileSync(state, JSON.stringify({ promptCacheTtl: { appliedAt: "2026-11-20T12:00:00.000Z", billing: "per-token" } }));
    expect(read({}).appliedPerTokenAt).toBe(Date.parse("2026-11-20T12:00:00.000Z"));
  });

  it("is labelled configured when only the environment asks for it", async () => {
    s = scratch();
    s.write("projects/-w/s1.jsonl", [
      assistant({ id: "a", t: 0, w1: 100_000, out: 100 }),
      assistant({ id: "b", t: 600, read: 100_000, w1: 1_000, out: 100 }),
    ]);
    const env = { CLAUDE_CONFIG_DIR: s.root, CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" };
    expect(await runPolicy({ days: 30, apply: true, yes: true, json: true }, deps({ env }))).toBe(0);
    const json = JSON.parse(out.join("\n"));
    expect(json.groups.map((g: { billing: string }) => g.billing)).toEqual(["1h-configured"]);
    expect(json.apply.settings.promptCacheTtl.status).toBe("already-set");
    expect(existsSync(settingsPath())).toBe(false);
  });
});

describe("the ix cost policy command line", () => {
  let saved: string | undefined;
  let stdinTTY: PropertyDescriptor | undefined;
  const CACHE_VARIABLES = ["CLAUDE_CODE_PROMPT_CACHE_TTL", "ENABLE_PROMPT_CACHING_1H", "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL"];
  const savedCache: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.exitCode = undefined;
    // The command reads the real environment: keep a developer's own cache settings out of it.
    for (const name of CACHE_VARIABLES) {
      savedCache[name] = process.env[name];
      delete process.env[name];
    }
    // Whatever runs the suite, there is no person to answer here.
    stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    for (const name of CACHE_VARIABLES) {
      if (savedCache[name] === undefined) delete process.env[name];
      else process.env[name] = savedCache[name];
    }
    process.exitCode = undefined;
    if (stdinTTY) Object.defineProperty(process.stdin, "isTTY", stdinTTY);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  });

  async function ix(...args: string[]): Promise<void> {
    const program = new Command().exitOverride();
    registerCostCommand(program);
    // As run-cli.ts sets it, once every command is registered.
    program.enablePositionalOptions();
    await program.parseAsync(["node", "ix", ...args]);
  }

  it("takes --days and --json after the subcommand, and refuses --apply without a terminal or --yes", async () => {
    s = scratch();
    idleSession();
    process.env.CLAUDE_CONFIG_DIR = s.root;
    await ix("cost", "policy", "--days", "3650", "--json");
    const json = JSON.parse(out.join("\n"));
    expect(json.window.days).toBe(3650);
    expect(json.recommendations.promptCacheTtl.value).toBe("1h");

    out.length = 0;
    await ix("cost", "policy", "--days", "3650", "--apply");
    expect(process.exitCode).toBe(1);
    expect(out.join("\n")).toMatch(/Not applied: no terminal to confirm on; pass --yes/);
    expect(existsSync(settingsPath())).toBe(false);
  });

  it("gives each command the options typed after it", async () => {
    s = scratch();
    idleSession();
    process.env.CLAUDE_CONFIG_DIR = s.root;
    await ix("cost", "--days", "7", "policy", "--days", "3650", "--json");
    expect(JSON.parse(out.join("\n")).window.days).toBe(3650);
    out.length = 0;
    // Before the subcommand, --days is ix cost's, and the policy keeps its own default.
    await ix("cost", "--days", "3650", "policy", "--json");
    expect(JSON.parse(out.join("\n")).window.days).toBe(30);
  });

  it("rejects ix cost's filters on the policy", async () => {
    s = scratch();
    process.env.CLAUDE_CONFIG_DIR = s.root;
    const error = await ix("cost", "policy", "--project", "x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CommanderError);
    expect((error as CommanderError).code).toBe("commander.unknownOption");
  });

  it("refuses --yes without --apply", async () => {
    s = scratch();
    idleSession();
    process.env.CLAUDE_CONFIG_DIR = s.root;
    await ix("cost", "policy", "--yes");
    expect(process.exitCode).toBe(1);
    expect(err.join("\n")).toContain("--yes only goes with --apply");
    expect(out).toEqual([]);
    expect(existsSync(settingsPath())).toBe(false);
  });
});
