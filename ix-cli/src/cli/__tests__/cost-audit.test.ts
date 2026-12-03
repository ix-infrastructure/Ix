// Copyright 2026 Ix Infrastructure Inc.

import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditJson, buildAudit, registerCostCommand, renderAuditText } from "../commands/cost.js";
import { startupInstructions } from "../cost/audit.js";
import { findClaudeTranscripts } from "../cost/claude.js";
import { hintTranscripts, policyHint } from "../cost/hint.js";
import {
  assistant,
  at,
  codexMeta,
  codexRecord,
  codexTurn,
  compactBoundary,
  NOW,
  scratch,
  text,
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

    // The memory index: 4,000 characters = 1,000 tokens, written by the first
    // request and by the first after the compaction (Claude Opus 5.5, 5-minute
    // writes: $5/MTok) and read by the one other request ($0.20/MTok): a
    // request that writes it does not also read it. Per 30 days over 30 days.
    const memory = item("auto-memory index");
    expect(memory.tokens).toBe(1_000);
    expect(memory.perMonth).toBeCloseTo((1_000 * (2 * 5 + 1 * 0.2)) / 1e6, 12);
    expect(memory.suggestion).toMatch(/one short line per entry/);

    // The nested CLAUDE.md came before the third request only: written once, by it.
    const nested = item("CLAUDE.md (nested");
    expect(nested.perMonth).toBeCloseTo(((SECRET.length + 800) / 4) * 5 / 1e6, 12);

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

  it("charges no write for a request before the window, only the reads inside it", async () => {
    s = scratch();
    const cwd = join(s.root, "repo");
    s.write("projects/-repo/s1.jsonl", [
      attachment({ type: "instructions", files: [{ path: "/w/memory/MEMORY.md", type: "AutoMem", content: "m".repeat(4_000) }] }, 0, cwd),
      assistant({ id: "w0", t: 0, w5: 30_000, out: 10 }),
      assistant({ id: "w1", t: 150, read: 30_000, w5: 100, out: 10 }),
      assistant({ id: "w2", t: 200, read: 30_100, w5: 100, out: 10 }),
    ]);
    // The window opens at second 100: the first request, which wrote the index, is outside it.
    const days = (NOW - Date.parse(at(100))) / 86_400_000;
    const a = await buildAudit(days, { CLAUDE_CONFIG_DIR: s.root, CODEX_HOME: join(s.root, "none") }, NOW);
    const memory = a.claude.items.find((i) => i.kind === "memory")!;
    expect(memory.perMonth).toBeCloseTo(((1_000 * 2 * 0.2) / 1e6) * (30 / days), 12);
    // The session did not start in the window, so it says nothing about what a new one carries.
    expect(a.claude.items.find((i) => i.kind === "built-in")).toBeUndefined();
  });

  it("takes a listing re-sent after a compaction as the whole list, not more of it", async () => {
    s = scratch();
    const cwd = join(s.root, "repo");
    const tools = ["mcp__docs__search", "mcp__docs__fetch"];
    const len = tools.reduce((n, l) => n + l.length + 1, 0);
    s.write("projects/-repo/s1.jsonl", [
      attachment({ type: "deferred_tools_delta", addedLines: [tools[0]] }, 0, cwd),
      attachment({ type: "deferred_tools_delta", addedLines: [tools[1]] }, 0, cwd),
      assistant({ id: "d0", t: 1, w5: 30_000, out: 10 }),
      compactBoundary(10),
      attachment({ type: "deferred_tools_delta", addedLines: tools }, 11, cwd),
      assistant({ id: "d1", t: 12, w5: 5_000, out: 10 }),
    ]);
    const a = await buildAudit(30, { CLAUDE_CONFIG_DIR: s.root, CODEX_HOME: join(s.root, "none") }, NOW);
    const listing = a.claude.items.find((i) => i.kind === "tools")!;
    // Deltas add up until the compaction; the list sent after it replaces them.
    expect(listing.tokens).toBe(len / 4);
    expect(listing.perMonth).toBeCloseTo(((len / 4) * 2 * 5) / 1e6, 12);
  });

  it("charges each delta of a listing from the request that carried it", async () => {
    s = scratch();
    const cwd = join(s.root, "repo");
    const [first, later] = ["mcp__docs__search", "mcp__docs__fetch_page_contents"];
    s.write("projects/-repo/s1.jsonl", [
      attachment({ type: "deferred_tools_delta", addedLines: [first] }, 0, cwd),
      assistant({ id: "l0", t: 1, w5: 30_000, out: 10 }),
      attachment({ type: "deferred_tools_delta", addedLines: [later] }, 2, cwd),
      assistant({ id: "l1", t: 3, read: 30_000, w5: 100, out: 10 }),
      assistant({ id: "l2", t: 4, read: 30_100, w5: 100, out: 10 }),
    ]);
    const a = await buildAudit(30, { CLAUDE_CONFIG_DIR: s.root, CODEX_HOME: join(s.root, "none") }, NOW);
    const listing = a.claude.items.find((i) => i.kind === "tools")!;
    const t1 = (first.length + 1) / 4;
    const t2 = (later.length + 1) / 4;
    // The first: written by l0, read by l1 and l2. The later one: written by l1, read by l2.
    expect(listing.perMonth).toBeCloseTo((t1 * (5 + 2 * 0.2) + t2 * (5 + 0.2)) / 1e6, 12);
    expect(listing.tokens).toBe(t1 + t2);
  });

  it("charges a source sent again at its new size from its own request, and leaves it out of the first request's remainder", async () => {
    s = scratch();
    const cwd = join(s.root, "repo");
    const listing = (chars: number) => `- big: ${"b".repeat(chars - 7)}`;
    s.write("projects/-repo/s1.jsonl", [
      attachment({ type: "skill_listing", skillCount: 1, content: listing(400) }, 0, cwd),
      assistant({ id: "k0", t: 1, w5: 30_000, out: 10 }),
      assistant({ id: "k1", t: 2, read: 30_000, w5: 100, out: 10 }),
      attachment({ type: "skill_listing", skillCount: 1, content: listing(800) }, 3, cwd),
      assistant({ id: "k2", t: 4, read: 30_100, w5: 200, out: 10 }),
      assistant({ id: "k3", t: 5, read: 30_300, w5: 100, out: 10 }),
    ]);
    const a = await buildAudit(30, { CLAUDE_CONFIG_DIR: s.root, CODEX_HOME: join(s.root, "none") }, NOW);
    const skills = a.claude.items.find((i) => i.kind === "skills")!;
    // 100 tokens written by k0 and read by k1; 200 written by k2 and read by k3.
    expect(skills.perMonth).toBeCloseTo((100 * (5 + 0.2) + 200 * (5 + 0.2)) / 1e6, 12);
    expect(skills.tokens).toBe(200);
    // The first request carried the 100-token listing, not the later 200.
    expect(a.claude.items.find((i) => i.kind === "built-in")!.tokens).toBe(30_000 - 100);
  });

  it("matches a CLAUDE.md on disk to the transcript's copy through a symbolic link", async () => {
    s = scratch();
    const real = join(s.root, "repo");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "CLAUDE.md"), "r".repeat(400));
    symlinkSync(real, join(s.root, "link"));
    s.write("projects/-repo/s1.jsonl", [
      attachment({ type: "instructions", files: [{ path: join(s.root, "link", "CLAUDE.md"), type: "Project", content: "r".repeat(400) }] }, 0, real),
      JSON.stringify({ ...JSON.parse(assistant({ id: "y0", t: 1, w5: 30_000, out: 10 })), cwd: real }),
    ]);
    const a = await buildAudit(30, { CLAUDE_CONFIG_DIR: s.root, CODEX_HOME: join(s.root, "none") }, NOW);
    // One item, the transcript's: not a second one from disk under the other path.
    expect(a.claude.items.filter((i) => i.label.startsWith("CLAUDE.md")).map((i) => i.label)).toEqual(["CLAUDE.md (project)"]);
  });

  it("ends a legacy Contents-of section where the reminder moves on to other context", async () => {
    s = scratch();
    const cwd = join(s.root, "repo");
    const reminder = [
      "<system-reminder>",
      "As you answer the user's questions, you can use the following context:",
      "# claudeMd",
      "Codebase and user instructions are shown below.",
      "",
      "Contents of /w/app/CLAUDE.md (project instructions, checked into the codebase):",
      "",
      `# Rules\n${"c".repeat(791)}`,
      "# currentDate",
      `Today's date is 2026-11-20.${"x".repeat(2_000)}`,
      "",
      "      IMPORTANT: this context may or may not be relevant to your tasks.",
      "</system-reminder>",
    ].join("\n");
    s.write("projects/-repo/s1.jsonl", [
      JSON.stringify({ ...JSON.parse(user([text(reminder), text("hi")], 0)), cwd }),
      assistant({ id: "z0", t: 1, w5: 30_000, out: 10 }),
    ]);
    const a = await buildAudit(30, { CLAUDE_CONFIG_DIR: s.root, CODEX_HOME: join(s.root, "none") }, NOW);
    // The file's 800 characters, not the date and the note after it.
    expect(a.claude.items.find((i) => i.path === "/w/app/CLAUDE.md")!.tokens).toBe(800 / 4);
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

describe("ix cost audit, Codex copies and compactions", () => {
  const msg = (id: string, text: string, t: number, role = "developer") =>
    JSON.stringify({ timestamp: at(t), type: "response_item", payload: { type: "message", id, role, content: [{ type: "input_text", text }] } });
  const env = (s: Scratch) => ({ CLAUDE_CONFIG_DIR: join(s.root, "none"), CODEX_HOME: s.root });

  it("charges each copy of a block from the request that first carries it, and again after a compaction", async () => {
    s = scratch();
    s.write("sessions/2026/11/20/rollout-e.jsonl", [
      codexMeta("eeee", "/w/app"),
      msg("i1", `<environment_context>${"e".repeat(400 - 21)}`, 1, "user"),
      codexRecord("r1", { input: 10_000, cached: 0, output: 10 }, 10),
      codexRecord("r2", { input: 11_000, cached: 10_000, output: 10 }, 20),
      msg("i2", `<environment_context>${"f".repeat(800 - 21)}`, 21, "user"),
      codexRecord("r3", { input: 12_000, cached: 11_000, output: 10 }, 30),
      JSON.stringify({ timestamp: at(35), type: "compacted", payload: { message: "summary" } }),
      codexRecord("r4", { input: 3_000, cached: 0, output: 10 }, 40),
    ]);
    const a = await buildAudit(30, env(s), NOW);
    const item = a.codex.items.find((i) => i.label === "environment context")!;
    // Copy one (100 tokens): uncached on r1, cached on r2 and r3. Copy two (200):
    // uncached on r3. After the compaction only the latest copy, uncached on r4.
    expect(item.perMonth).toBeCloseTo((100 * (1 + 2 * 0.05) + 200 * 1 + 200 * 1) / 1e6, 12);
    // Tokens are one copy's size (the larger); the cost above covers every copy.
    expect(item.tokens).toBe(200);
  });

  it("does not charge a resumed rollout again for what it copied from the earlier one", async () => {
    s = scratch();
    const meta = JSON.parse(codexMeta("pppp", "/w/app"));
    meta.payload.base_instructions = { text: "b".repeat(4_000) };
    const parent = [JSON.stringify(meta), msg("k1", `<skills_instructions>${"k".repeat(400 - 21)}`, 1), codexRecord("r1", { input: 10_000, cached: 0, output: 10 }, 10)];
    s.write("sessions/2026/11/20/rollout-p.jsonl", parent, NOW - 120_000);
    s.write("sessions/2026/11/20/rollout-q.jsonl", [...parent, codexRecord("r2", { input: 11_000, cached: 10_000, output: 10 }, 20)]);
    const a = await buildAudit(30, env(s), NOW);
    expect(a.codex.sessions).toBe(2);
    const byLabel = Object.fromEntries(a.codex.items.map((i) => [i.label, i]));
    // Sent once, uncached, by r1; r2 (the resumed rollout's one new request) reads it cached.
    expect(byLabel["Codex base instructions"].perMonth).toBeCloseTo((1_000 * (1 + 0.05)) / 1e6, 12);
    expect(byLabel["skills list"].perMonth).toBeCloseTo((100 * (1 + 0.05)) / 1e6, 12);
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
    expect(lines.join("\n")).toContain("your 1 most recent Claude Code conversation from the last 30 days (plus 0 subagent transcripts)");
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

  it("caps main conversations, not transcripts: keeps their subagents and the conversations they resumed", async () => {
    s = scratch();
    const withSession = (line: string, sessionId: string) => JSON.stringify({ ...JSON.parse(line), sessionId });
    const hour = 3_600_000;
    s.write("projects/-w/old.jsonl", [withSession(assistant({ id: "x0", t: 0, w5: 1_000, out: 1 }), "old")], NOW - 5 * hour);
    s.write("projects/-w/old/subagents/agent-o.jsonl", [assistant({ id: "x1", t: 1, w5: 1_000, out: 1, sidechain: true })], NOW - 5 * hour);
    s.write("projects/-w/parent.jsonl", [withSession(assistant({ id: "p0", t: 0, w5: 1_000, out: 1 }), "parent")], NOW - 4 * hour);
    s.write("projects/-w/child.jsonl", [
      withSession(assistant({ id: "p0", t: 0, w5: 1_000, out: 1 }), "parent"),
      withSession(assistant({ id: "c0", t: 50, w5: 1_000, out: 1 }), "child"),
    ]);
    for (const n of [1, 2, 3]) s.write(`projects/-w/child/subagents/agent-${n}.jsonl`, [assistant({ id: `a${n}`, t: n, w5: 1_000, out: 1, sidechain: true })], NOW - 1_000 * n);
    const all = findClaudeTranscripts(join(s.root, "projects"), { sinceMs: NOW - 30 * 86_400_000 });
    const picked = await hintTranscripts(all, 1);
    const names = picked.files.map((f) => f.path.slice(s.root.length));
    // The newest main conversation, the one it was resumed from, and all three of its subagents.
    expect(names).toEqual([
      "/projects/-w/parent.jsonl",
      "/projects/-w/child.jsonl",
      "/projects/-w/child/subagents/agent-3.jsonl",
      "/projects/-w/child/subagents/agent-2.jsonl",
      "/projects/-w/child/subagents/agent-1.jsonl",
    ]);
    expect(picked).toMatchObject({ main: 1, resumed: 1, subagents: 3 });

    // A chain: the parent was itself resumed from an earlier conversation.
    s.write("projects/-w/grand.jsonl", [withSession(assistant({ id: "g0", t: 0, w5: 1_000, out: 1 }), "grand")], NOW - 6 * hour);
    s.write("projects/-w/parent.jsonl", [
      withSession(assistant({ id: "g0", t: 0, w5: 1_000, out: 1 }), "grand"),
      withSession(assistant({ id: "p0", t: 0, w5: 1_000, out: 1 }), "parent"),
    ], NOW - 4 * hour);
    const chained = await hintTranscripts(findClaudeTranscripts(join(s.root, "projects"), { sinceMs: NOW - 30 * 86_400_000 }), 1);
    expect(chained).toMatchObject({ main: 1, resumed: 2, subagents: 3 });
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
