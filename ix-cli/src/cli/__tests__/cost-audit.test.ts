// Copyright 2026 Ix Infrastructure Inc.

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditJson, buildAudit, registerCostCommand, renderAuditText } from "../commands/cost.js";
import { startupInstructions } from "../cost/audit.js";
import { policyHint } from "../cost/hint.js";
import {
  assistant,
  at,
  codexMeta,
  codexRecord,
  codexTurn,
  compactBoundary,
  NOW,
  scratch,
  user,
  type Scratch,
} from "./helpers/cost-fixtures.js";

let s: Scratch;
afterEach(() => s?.cleanup());

const SECRET = "SECRET-MARKER-9c1e";

function attachment(a: Record<string, unknown>, t: number, cwd: string): string {
  return JSON.stringify({ type: "attachment", isSidechain: false, cwd, attachment: a, timestamp: at(t) });
}

/**
 * A main conversation started in `cwd`: the harness attaches the memory index,
 * the skill listing and an MCP server's instructions up front, a nested
 * CLAUDE.md before the third request; there is one compaction.
 */
function session(cwd: string): string[] {
  const line = (a: Parameters<typeof assistant>[0]) => {
    const o = JSON.parse(assistant(a));
    o.cwd = cwd;
    return JSON.stringify(o);
  };
  return [
    attachment({ type: "instructions", files: [{ path: "/w/.claude/projects/-w/memory/MEMORY.md", type: "AutoMem", content: `${SECRET} ${"m".repeat(4_000 - SECRET.length - 1)}` }] }, 0, cwd),
    attachment({ type: "skill_listing", skillCount: 2, names: ["big", "small"], content: `- big: ${SECRET}${"b".repeat(1_000)}\n- small: s` }, 0, cwd),
    attachment({ type: "mcp_instructions_delta", addedNames: ["docs"], addedBlocks: [`${SECRET}${"d".repeat(400)}`], removedNames: [] }, 0, cwd),
    user("do the thing", 1),
    line({ id: "m1", t: 2, w5: 30_000, out: 10 }),
    line({ id: "m2", t: 30, read: 30_000, w5: 1_000, out: 10 }),
    attachment({ type: "nested_memory", path: "/w/app/sub/CLAUDE.md", displayPath: "sub/CLAUDE.md", content: { path: "/w/app/sub/CLAUDE.md", type: "Project", content: `${SECRET}${"n".repeat(800)}` } }, 40, cwd),
    compactBoundary(50),
    line({ id: "m3", t: 60, w5: 20_000, out: 10 }),
  ];
}

describe("ix cost audit, Claude Code", () => {
  it("attributes what the harness injected, prices it per month and suggests a trim, printing no content", async () => {
    s = scratch();
    const project = join(s.root, "repo");
    mkdirSync(join(project, "docs"), { recursive: true });
    const claudeMd = `${SECRET}\nSee @docs/extra.md for more.\n${"c".repeat(1_960)}`;
    writeFileSync(join(project, "CLAUDE.md"), claudeMd);
    writeFileSync(join(project, "docs", "extra.md"), `${SECRET}${"e".repeat(1_183)}`);
    const before = statSync(join(project, "CLAUDE.md")).mtimeMs;
    s.write("projects/-repo/s1.jsonl", session(project));

    const a = await buildAudit(30, { CLAUDE_CONFIG_DIR: s.root, CODEX_HOME: join(s.root, "none") }, NOW);
    expect(a.claude.sessions).toBe(1);
    const item = (label: string) => a.claude.items.find((i) => i.label.startsWith(label))!;

    // The memory index: 4,000 characters = 1,000 tokens, written at the start and
    // after the compaction (Claude Opus 5.5, 5-minute writes: $5/MTok) and read by
    // all three requests ($0.20/MTok); per 30 days over a 30-day window.
    const memory = item("auto-memory index");
    expect(memory.tokens).toBe(1_000);
    expect(memory.perMonth).toBeCloseTo((1_000 * (2 * 5 + 3 * 0.2)) / 1e6, 12);
    expect(memory.suggestion).toMatch(/one short line per entry/);

    // The nested CLAUDE.md came before the third request only: written, written
    // again after the compaction that follows it, and read by that one request.
    const nested = item("CLAUDE.md (nested");
    expect(nested.perMonth).toBeCloseTo(((SECRET.length + 800) / 4) * (2 * 5 + 0.2) / 1e6, 12);

    // The project CLAUDE.md and its @import are read from disk.
    expect(item("CLAUDE.md (project").tokens).toBe(claudeMd.length / 4);
    expect(item("extra.md (@import)").tokens).toBe((SECRET.length + 1_183) / 4);
    expect(item("skill listing").suggestion).toMatch(/longest: big/);
    expect(item("MCP instructions: docs").suggestion).toMatch(/disable it/);

    // What the first request carried beyond the attributed sources and the user's words.
    const attributed = a.claude.items.filter((i) => !i.label.startsWith("CLAUDE.md (nested") && i.kind !== "built-in").reduce((n, i) => n + i.tokens, 0);
    expect(item("Claude Code system prompt").tokens).toBeCloseTo(30_000 - attributed - "do the thing".length / 4, 9);
    expect(a.claude.startTokens).toBe(30_000);

    // Largest first; sizes and paths only.
    const costs = a.claude.items.map((i) => i.perMonth);
    expect(costs).toEqual([...costs].sort((x, y) => y - x));
    expect(JSON.stringify(auditJson(a))).not.toContain(SECRET);
    expect(renderAuditText(a).join("\n")).not.toContain(SECRET);
    // Nothing was edited.
    expect(statSync(join(project, "CLAUDE.md")).mtimeMs).toBe(before);
    expect(readFileSync(join(project, "CLAUDE.md"), "utf8").startsWith(SECRET)).toBe(true);
  });

  it("finds the CLAUDE.md files of the directory and its parents, the user's, and their imports", () => {
    s = scratch();
    const user = join(s.root, "claude-home");
    const deep = join(s.root, "a", "b");
    mkdirSync(join(deep, ".claude"), { recursive: true });
    mkdirSync(user, { recursive: true });
    writeFileSync(join(user, "CLAUDE.md"), "user rules @~/does-not-exist.md");
    writeFileSync(join(s.root, "a", "CLAUDE.md"), "parent");
    writeFileSync(join(deep, "CLAUDE.local.md"), "local, see @notes.md and `@ignored.md`");
    writeFileSync(join(deep, "notes.md"), "notes");
    writeFileSync(join(deep, ".claude", "CLAUDE.md"), "dot-claude");
    const found = startupInstructions(deep, user).map((f) => [f.path.slice(s.root.length), f.imported]);
    expect(found).toEqual([
      ["/claude-home/CLAUDE.md", false],
      ["/a/b/CLAUDE.local.md", false],
      ["/a/b/notes.md", true],
      ["/a/b/.claude/CLAUDE.md", false],
      ["/a/CLAUDE.md", false],
    ]);
  });
});

describe("ix cost audit, Codex", () => {
  it("prices the base instructions and the tagged blocks in relative units", async () => {
    s = scratch();
    const dev = (text: string, role = "developer") =>
      JSON.stringify({ timestamp: at(1), type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text }] } });
    const meta = JSON.parse(codexMeta("cccc", "/w/app"));
    meta.payload.base_instructions = { text: "b".repeat(4_000) };
    s.write("sessions/2026/11/20/rollout-c.jsonl", [
      JSON.stringify(meta),
      codexTurn("gpt-test"),
      dev(`<skills_instructions>${"k".repeat(2_000 - "<skills_instructions>".length)}`),
      dev(`# AGENTS.md instructions for /w/app\n${"a".repeat(800)}`, "user"),
      dev(`<environment_context>${"e".repeat(379)}`, "user"),
      dev("please fix the bug", "user"),
      codexRecord("r1", { input: 10_000, cached: 0, output: 10 }, 10),
      codexRecord("r2", { input: 11_000, cached: 10_000, output: 10 }, 20),
      codexRecord("r3", { input: 12_000, cached: 11_000, output: 10 }, 30),
    ]);
    const a = await buildAudit(30, { CLAUDE_CONFIG_DIR: join(s.root, "none"), CODEX_HOME: s.root }, NOW);
    expect(a.codex.sessions).toBe(1);
    const byLabel = Object.fromEntries(a.codex.items.map((i) => [i.label, i]));
    // Uncached once (input 1), cached on the two other requests (0.05).
    expect(byLabel["Codex base instructions"].perMonth).toBeCloseTo((1_000 * (1 + 2 * 0.05)) / 1e6, 12);
    expect(byLabel["skills list"].tokens).toBe(500);
    expect(byLabel["AGENTS.md (user instructions)"].tokens).toBeCloseTo(("# AGENTS.md instructions for /w/app\n".length + 800) / 4, 9);
    expect(byLabel["environment context"].tokens).toBe(100);
    // What the user typed is not setup.
    expect(a.codex.items).toHaveLength(4);
  });
});

describe("ix install's prompt-cache hint", () => {
  /** A per-token session idling 10 minutes between requests: the 1-hour cache would have been cheaper. */
  const idle = (id: string, t0 = 0) => [
    assistant({ id: `${id}0`, t: t0, w5: 100_000, out: 100 }),
    assistant({ id: `${id}1`, t: t0 + 600, w5: 101_000, out: 100 }),
  ];

  it("names the saving and the command that sets it, without setting anything", async () => {
    s = scratch();
    s.write("projects/-w/s1.jsonl", idle("a"));
    const lines = await policyHint({ CLAUDE_CONFIG_DIR: s.root }, NOW, join(s.root, "ix-home"));
    expect(lines.join("\n")).toContain('"promptCacheTtl": "1h" would have saved about');
    expect(lines.join("\n")).toContain("ix cost policy --apply");
    expect(lines.join("\n")).toContain("1 most recent Claude Code transcripts");
    expect(() => readFileSync(join(s.root, "settings.json"))).toThrow();
  });

  it("says nothing without transcripts, when nothing is recommended, or when it is already set", async () => {
    s = scratch();
    expect(await policyHint({ CLAUDE_CONFIG_DIR: s.root }, NOW)).toEqual([]);
    s.write("projects/-w/s1.jsonl", [assistant({ id: "b0", t: 0, w5: 100_000, out: 100 }), assistant({ id: "b1", t: 20, read: 100_000, w5: 1_000, out: 100 })]);
    expect(await policyHint({ CLAUDE_CONFIG_DIR: s.root }, NOW, join(s.root, "ix-home"))).toEqual([]);
    s.write("projects/-w/s2.jsonl", idle("c"));
    expect(await policyHint({ CLAUDE_CONFIG_DIR: s.root, CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }, NOW, join(s.root, "ix-home"))).toEqual([]);
  });

  it("reads only the most recent transcripts", async () => {
    s = scratch();
    // An older, busy session on a large context, where the 1-hour cache would only cost more.
    s.write("projects/-w/old.jsonl", [assistant({ id: "o0", t: 0, w5: 1_000_000, out: 100 }), assistant({ id: "o1", t: 20, read: 1_000_000, w5: 1_000, out: 100 })], NOW - 3 * 3_600_000);
    s.write("projects/-w/new.jsonl", idle("n"));
    // With a cap of one only the recent, idle session is read; with both, the busy one outweighs it.
    expect((await policyHint({ CLAUDE_CONFIG_DIR: s.root }, NOW, join(s.root, "ix-home"), 1)).length).toBeGreaterThan(0);
    expect(await policyHint({ CLAUDE_CONFIG_DIR: s.root }, NOW, join(s.root, "ix-home"), 2)).toEqual([]);
  });
});

describe("the ix cost audit command line", () => {
  let out: string[];
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    out = [];
    saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("takes --days and --json after the subcommand", async () => {
    s = scratch();
    s.write("projects/-repo/s1.jsonl", session(join(s.root, "repo")));
    process.env.CLAUDE_CONFIG_DIR = s.root;
    process.env.CODEX_HOME = join(s.root, "none");
    const program = new Command().exitOverride();
    registerCostCommand(program);
    program.enablePositionalOptions();
    await program.parseAsync(["node", "ix", "cost", "audit", "--days", "3650", "--json"]);
    const json = JSON.parse(out.join("\n"));
    expect(json.window.days).toBe(3650);
    expect(json.claude.items.length).toBeGreaterThan(3);
  });
});
