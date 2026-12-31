// Copyright 2026 Ix Infrastructure Inc.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The real `gatherAround` runs over a mocked backend and a real git repository.
vi.mock("../resolve.js", async (orig) => ({
  ...(await orig<typeof import("../resolve.js")>()),
  ensureReadScope: vi.fn(async () => undefined),
  activeReadScope: () => ({ workspaceId: "ws-test" }),
}));

import { gatherAround } from "../around.js";
import { runStopHook } from "../hook/claude-stop.js";
import { runPostEditHook, type EntryDeps } from "../hook/entry.js";

/**
 * What both hooks say about the callers of a function whose declaration
 * changed (#1280): only that they were not edited, not that they are wrong.
 */

const text = (...lines: string[]) => `${lines.join("\n")}\n`;

interface Caller { name: string; path: string; lines: [number, number]; kind?: string }
/** A project: one declaring file with its functions, and who calls the first of them. */
interface Project {
  declares: string;
  functions: Array<{ name: string; lines: [number, number] }>;
  files: Record<string, string>;
  callers: Caller[];
  importers?: string[];
}

const SEND = text("export function sendEvent(name: string): string { return name; }");
const NOTIFY = text("import { sendEvent } from './send';", "export function notify(): string { return sendEvent('a'); }");
const REPORT = text("import { sendEvent } from './send';", "export function report(): string {", "  return sendEvent(", "    'a',", "  );", "}");
const TEST = text("import { sendEvent } from '../src/send';",
  "function checkSend(): void { if (sendEvent('a') !== 'a') throw new Error('x'); }", "checkSend();");

/** The project of the issue: one single-line caller, one multi-line one, one in a test file. */
const ISSUE: Project = {
  declares: "src/send.ts",
  functions: [{ name: "sendEvent", lines: [1, 1] }],
  files: { "src/send.ts": SEND, "src/notify.ts": NOTIFY, "src/report.ts": REPORT, "test/send.test.ts": TEST },
  callers: [
    { name: "notify", path: "src/notify.ts", lines: [2, 2] },
    { name: "report", path: "src/report.ts", lines: [2, 6] },
    { name: "checkSend", path: "test/send.test.ts", lines: [2, 2] },
  ],
  importers: ["src/notify.ts", "src/report.ts", "test/send.test.ts"],
};

const node = (id: string, kind: string, name: string, path: string, lines?: [number, number]) => ({
  id, kind, name, provenance: { sourceUri: path }, attrs: lines ? { line_start: lines[0], line_end: lines[1] } : {},
});

function backend(p: Project) {
  const defs = p.functions.map((f) => node(`d-${f.name}`, "function", f.name, p.declares, f.lines));
  const callers = p.callers.map((c) => node(`c-${c.path}-${c.name}`, c.kind ?? "function", c.name, c.path, c.lines));
  return {
    endpoint: "http://mock",
    search: vi.fn(async (_q: string, opts: any) => (opts?.scope === p.declares ? [node("file", "file", p.declares, p.declares)] : [])),
    workspaceSystem: vi.fn(async () => ({ systemId: null })),
    currentRevision: vi.fn(async () => ({ rev: 1 })),
    stats: vi.fn(async () => ({})),
    expand: vi.fn(async (id: string, opts: any) => {
      const preds = (opts?.predicates ?? []).join(",");
      if (preds === "CONTAINS") return { nodes: defs, edges: defs.map((d) => ({ src: "file", dst: d.id, predicate: "CONTAINS" })) };
      if (preds === "IMPORTS") return { nodes: (p.importers ?? []).map((f) => node(`f-${f}`, "file", f, f)), edges: [] };
      if (preds === "CALLS,REFERENCES" && id === defs[0].id) {
        return {
          nodes: callers,
          edges: callers.map((c) => ({ src: c.id, dst: id, predicate: "CALLS", attrs: { confidence: 0.95, tier: "import" } })),
        };
      }
      return { nodes: [], edges: [] };
    }),
  };
}

let repo: string;
let stateDir: string;
let project: Project;

const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
const write = (file: string, content: string) => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), content);
};
function start(p: Project): void {
  project = p;
  for (const [file, content] of Object.entries(p.files)) write(file, content);
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "base");
}
const deps = (): EntryDeps => ({
  gather: (req) => gatherAround(backend(project) as any, req), chdir: () => {}, workspaceRoot: () => repo,
});
const env = () => ({ env: { IX_HOOK_STATE_DIR: stateDir, IX_HOOK_TESTS: "off" } });
/** What `ix hook claude-post-edit` tells the agent, or undefined for nothing. */
async function afterEdit(session = "s1"): Promise<string | undefined> {
  const out = await runPostEditHook(JSON.stringify({
    session_id: session, hook_event_name: "PostToolUse", cwd: repo, tool_name: "Bash", tool_input: { command: "x" }, tool_response: {},
  }), env(), deps());
  return out && JSON.parse(out).hookSpecificOutput.additionalContext;
}
/** What `ix hook claude-stop` tells it. */
async function atStop(session = "stop"): Promise<string | undefined> {
  const out = await runStopHook(JSON.stringify({
    session_id: session, hook_event_name: "Stop", cwd: repo, stop_hook_active: false,
  }), env(), deps());
  return out && JSON.parse(out).reason;
}

const savedHealth = process.env.IX_GRAPH_HEALTH;
beforeAll(() => { process.env.IX_GRAPH_HEALTH = "0"; });
afterAll(() => { if (savedHealth === undefined) delete process.env.IX_GRAPH_HEALTH; else process.env.IX_GRAPH_HEALTH = savedHealth; });
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "ix-hook-callers-"));
  stateDir = mkdtempSync(join(tmpdir(), "ix-hook-callers-state-"));
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

const REQUIRED = SEND.replace("(name: string)", "(name: string, retries: number)");
const WITH_DEFAULT = SEND.replace("(name: string)", "(name: string, retries = 3)");
const LEAD = [
  "Ix: you changed the signature of `sendEvent` (src/send.ts:1).",
  "  was: export function sendEvent(name: string): string",
];

describe("the two cases of #1280", () => {
  beforeEach(() => start(ISSUE));

  it("case 1: a new parameter with a default needs no caller, and the test caller is counted", async () => {
    write("src/send.ts", WITH_DEFAULT);
    const out = await afterEdit();
    expect(out).toBe([
      ...LEAD,
      "  now: export function sendEvent(name: string, retries = 3): string",
      "2 callers may not need a change: only an optional parameter was added.",
      "1 caller in a test file is not shown.",
    ].join("\n"));
    expect(out).not.toMatch(/old signature|still use|not edited/);
    expect(await atStop()).toBeUndefined();
  });

  it("case 2: a multi-line call that was updated is not listed, and the test caller is counted", async () => {
    write("src/send.ts", REQUIRED);
    write("src/notify.ts", NOTIFY.replace("sendEvent('a')", "sendEvent('a', 1)"));
    write("src/report.ts", REPORT.replace("    'a',\n", "    'a',\n    1,\n"));
    expect(await afterEdit()).toBe([
      ...LEAD,
      "  now: export function sendEvent(name: string, retries: number): string",
      "1 caller in a test file is not shown.",
    ].join("\n"));
    expect(await atStop()).toBeUndefined();
  });

  it("a required parameter lists every caller that was not edited, in both hooks", async () => {
    write("src/send.ts", REQUIRED);
    const block = [
      ...LEAD,
      "  now: export function sendEvent(name: string, retries: number): string",
      "2 callers not edited since:",
      "  src/notify.ts:2 export function notify(): string { return sendEvent('a'); }",
      "  src/report.ts:3 return sendEvent( 'a', );",
      "1 caller in a test file is not shown.",
    ];
    expect(await afterEdit()).toBe(block.join("\n"));
    expect(await atStop()).toBe([
      "Ix: before you finish, 2 call sites may still use the old form of what you changed:",
      ...block,
      "If these are intended, say so and stop.",
    ].join("\n"));
  });

  it("says nothing more once the test caller is edited too", async () => {
    write("src/send.ts", REQUIRED);
    write("src/notify.ts", NOTIFY.replace("sendEvent('a')", "sendEvent('a', 1)"));
    write("src/report.ts", REPORT.replace("    'a',\n", "    'a',\n    1,\n"));
    write("test/send.test.ts", TEST.replace("sendEvent('a')", "sendEvent('a', 1)"));
    expect(await afterEdit()).toBeUndefined();
  });

  it("reports a removed or renamed function as before, whatever the tests do", async () => {
    write("src/send.ts", SEND.replace("sendEvent", "emitEvent"));
    write("src/notify.ts", NOTIFY.replaceAll("sendEvent", "emitEvent"));
    // An argument edited, the old name still called: this call is not done.
    write("src/report.ts", REPORT.replace("    'a',\n", "    'a',\n    1,\n"));
    const removed = "Ix: you removed `sendEvent` (was src/send.ts:1); 1 call site still uses it:\n  src/report.ts:3 return sendEvent( 'a', 1,";
    expect(await afterEdit()).toBe(removed);
    expect(await atStop()).toContain(`${removed}\nIf these are intended`);
  });
});

describe("a removed function whose caller is no product source", () => {
  // In a test file such a caller was never listed; in these it always was.
  const CALLER = (to: string) => text(`import { sendEvent } from '${to}';`, "export function demo(): string {", "  const x = 1;", "  return sendEvent('a');", "}");
  for (const file of ["examples/demo.ts", "docs/demo.ts", "benchmarks/demo.ts"]) {
    it(`is still listed after an edit next to the call or to its argument: ${file}`, async () => {
      const demo = CALLER("../src/send");
      start({ ...ISSUE, files: { "src/send.ts": SEND, [file]: demo }, callers: [{ name: "demo", path: file, lines: [2, 5] }], importers: [file] });
      write("src/send.ts", text("export const nothing = 1;"));
      for (const [i, [from, to, line]] of [["x = 1", "x = 2", "return sendEvent('a');"], ["'a'", "'b'", "return sendEvent('b');"]].entries()) {
        write(file, demo.replace(from, to));
        const removed = `Ix: you removed \`sendEvent\` (was src/send.ts:1); 1 call site still uses it:\n  ${file}:4 ${line}`;
        expect(await afterEdit(`edit-${i}`)).toBe(removed);
        expect(await atStop(`stop-${i}`)).toContain(`${removed}\nIf these are intended`);
      }
    });
  }

  it("after a changed signature, though, an edit there counts as the update", async () => {
    const demo = CALLER("../src/send");
    start({ ...ISSUE, files: { "src/send.ts": SEND, "docs/demo.ts": demo }, callers: [{ name: "demo", path: "docs/demo.ts", lines: [2, 5] }], importers: [] });
    write("src/send.ts", REQUIRED);
    write("docs/demo.ts", demo.replace("'a'", "'a', 1"));
    expect(await afterEdit()).toBeUndefined();
  });
});

describe("compatible changes", () => {
  it("a changed default value, in TypeScript and in Python", async () => {
    start({
      ...ISSUE,
      files: { ...ISSUE.files, "src/send.ts": WITH_DEFAULT },
    });
    write("src/send.ts", WITH_DEFAULT.replace("retries = 3", "retries = 5"));
    expect(await afterEdit()).toMatch(/^2 callers may not need a change: only a default value changed\.\n1 caller in a test file is not shown\.$/m);
    expect(await atStop()).toBeUndefined();
  });

  const PY: Project = {
    declares: "pkg/send.py",
    functions: [{ name: "send_event", lines: [1, 2] }],
    files: {
      "pkg/send.py": text("def send_event(name, retries=3):", "    return name"),
      "pkg/notify.py": text("from pkg.send import send_event", "def notify():", "    return list(map(send_event, [send_event('a')]))"),
    },
    callers: [{ name: "notify", path: "pkg/notify.py", lines: [2, 3] }],
  };

  it("a changed default value or a new one, in Python", async () => {
    start(PY);
    write("pkg/send.py", PY.files["pkg/send.py"].replace("retries=3", "retries=5"));
    expect(await afterEdit("s1")).toMatch(/^1 caller may not need a change: only a default value changed\.$/m);
    write("pkg/send.py", PY.files["pkg/send.py"].replace("retries=3", "retries=5, delay=0"));
    expect(await afterEdit("s2")).toMatch(/^1 caller may not need a change: only an optional parameter was added and a default value changed\.$/m);
    expect(await atStop()).toBeUndefined();
  });

  it("the same change in another language keeps the neutral list", async () => {
    start({
      declares: "src/Send.kt",
      functions: [{ name: "sendEvent", lines: [1, 3] }],
      files: {
        "src/Send.kt": text("fun sendEvent(name: String): String {", "  return name", "}"),
        "src/Notify.kt": text("fun notify(): String {", "  return sendEvent(\"a\")", "}"),
      },
      callers: [{ name: "notify", path: "src/Notify.kt", lines: [1, 3] }],
    });
    write("src/Send.kt", text("fun sendEvent(name: String, retries: Int = 3): String {", "  return name", "}"));
    expect(await afterEdit()).toMatch(/\n1 caller not edited since:\n {2}src\/Notify\.kt:2 return sendEvent\("a"\)$/);
  });

  it("a header that cannot be split keeps the neutral list", async () => {
    start(ISSUE);
    write("src/send.ts", SEND.replace("(name: string)", "(name: string, less = 1 < 2)"));
    const out = await afterEdit();
    expect(out).toMatch(/^2 callers not edited since:\n {2}src\/notify\.ts:2 .*\n {2}src\/report\.ts:3 /m);
    expect(out).not.toMatch(/may not need/);
    expect(await atStop()).toMatch(/2 callers not edited since:/);
  });

  it("lists a caller that passes the function by value: it may fill the new parameter", async () => {
    start({
      ...ISSUE,
      files: {
        ...ISSUE.files,
        "src/notify.ts": text("import { sendEvent } from './send';", "export function notify(): string[] {",
          "  sendEvent('sendEvent');", "  return ['a'].map(sendEvent);", "}"),
      },
      callers: [{ name: "notify", path: "src/notify.ts", lines: [2, 5] }, ISSUE.callers[1]],
    });
    write("src/send.ts", WITH_DEFAULT);
    expect(await afterEdit()).toMatch(new RegExp([
      "^1 caller may not need a change: only an optional parameter was added\\.",
      "1 caller passes it as a value and may now fill the added parameter:",
      "  src/notify\\.ts:4 return \\['a'\\]\\.map\\(sendEvent\\);$",
    ].join("\n"), "m"));
  });

  it("is told once, and does not hide a later change the callers have to follow", async () => {
    start(ISSUE);
    write("src/send.ts", WITH_DEFAULT);
    expect(await afterEdit()).toMatch(/may not need a change/);
    write("src/send.ts", WITH_DEFAULT.replace("return name", "return `${name}`"));
    expect(await afterEdit()).toBeUndefined();
    write("src/send.ts", REQUIRED);
    expect(await afterEdit()).toMatch(/^2 callers not edited since:$/m);
    // That one is told once as well.
    write("src/send.ts", REQUIRED.replace("return name", "return `${name}`"));
    expect(await afterEdit()).toBeUndefined();
  });

  it("does not keep the place of a function edited later", async () => {
    const names = ["sendEvent", "b", "c", "d"];
    const lib = (...params: string[]) => text(...names.map((n, i) => `export function ${n}(a: string${params[i] ?? ""}): string { return a; }`));
    const p: Project = { ...ISSUE, importers: [], functions: names.map((name, i) => ({ name, lines: [i + 1, i + 1] })), files: { ...ISSUE.files, "src/send.ts": lib() } };
    start(p);
    // Only the first function has callers in the mock: make it the one edited last.
    p.functions.unshift(p.functions.pop()!);
    p.callers = [{ name: "use", path: "src/use.ts", lines: [1, 1] }];
    write("src/use.ts", text("export function use(): string { return d('a'); }"));
    write("src/send.ts", lib(", n = 1", ", n = 1", ", n = 1"));
    expect(await afterEdit()).toBeUndefined();
    write("src/send.ts", lib(", n = 1", ", n = 1", ", n = 1", ", n: number"));
    expect(await afterEdit()).toMatch(/^1 caller not edited since:\n {2}src\/use\.ts:1 /m);
  });
});

describe("which calls count as edited", () => {
  const TWICE = text("import { sendEvent } from './send';", "export function notify(): void {",
    "  sendEvent(", "    'a',", "  );", "", "  const x = 1;", "", "  sendEvent(", "    'b',", "  );", "}");
  const p: Project = {
    ...ISSUE,
    files: { ...ISSUE.files, "src/notify.ts": TWICE },
    callers: [{ name: "notify", path: "src/notify.ts", lines: [2, 12] }],
    importers: ["src/notify.ts"],
  };

  it("one edited call does not stand for another in the same function", async () => {
    start(p);
    write("src/send.ts", REQUIRED);
    write("src/notify.ts", TWICE.replace("    'a',\n", "    'a',\n    1,\n"));
    expect(await afterEdit()).toMatch(/^1 caller not edited since:\n {2}src\/notify\.ts:10 sendEvent\( 'b', \);$/m);
    write("src/notify.ts", TWICE.replace("    'a',\n", "    'a',\n    1,\n").replace("    'b',\n", "    'b',\n    1,\n"));
    expect(await afterEdit("s2")).toBeUndefined();
  });

  it("a line deleted inside a call is an edit to it; one below the call is not", async () => {
    const long = text("import { sendEvent } from './send';", "export function notify(): void {",
      "  sendEvent(", "    'a',", "    // one", "    // two", "  );", "  const x = 1;", "  const y = 2;", "  done(x);", "}");
    start({ ...p, files: { ...p.files, "src/notify.ts": long } });
    write("src/send.ts", REQUIRED);
    write("src/notify.ts", long.replace("    // two\n", ""));
    expect(await afterEdit("s1")).toBeUndefined();
    write("src/notify.ts", long.replace("  const y = 2;\n", "  const y = 3;\n"));
    expect(await afterEdit("s2")).toMatch(/src\/notify\.ts:3 sendEvent\(/);
  });

  /** What the edit hook lists after a new required parameter and this edit to the one caller. */
  async function listed(before: string, after: string): Promise<string | undefined> {
    const caller = (body: string) => text("import { sendEvent } from './send';", "export function notify(): string {", ...body.split("\n"), "}");
    start({ ...p, files: { ...p.files, "src/notify.ts": caller(before) }, callers: [{ name: "notify", path: "src/notify.ts", lines: [2, before.split("\n").length + 3] }] });
    write("src/send.ts", REQUIRED);
    write("src/notify.ts", caller(after));
    const out = await afterEdit();
    expect(await atStop()).toEqual(out === undefined ? undefined : expect.stringContaining(out));
    return out;
  }

  it("an edit to the second call on a line does not stand for the first", async () => {
    const before = "  return sendEvent('a') + sendEvent(\n    'b',\n    // x\n  );";
    expect(await listed(before, before.replace("// x\n", "// x\n    1,\n"))).toMatch(/^1 caller not edited since:\n {2}src\/notify\.ts:3 return sendEvent\('a'\) \+ sendEvent\(/m);
  });

  it("... nor one to a call that starts where the first ends", async () => {
    const before = "  return sendEvent(\n    'a',\n    // x\n  ) + sendEvent('b');";
    expect(await listed(before, before.replace("'b'", "'b', 1"))).toMatch(/^1 caller not edited since:\n {2}src\/notify\.ts:3 /m);
  });

  it("... and an edit to every one of them leaves nothing to list", async () => {
    const before = "  return sendEvent('a') + sendEvent(\n    'b',\n    // x\n  );";
    expect(await listed(before, before.replace("'a'", "'a', 1").replace("// x\n", "// x\n    1,\n"))).toBeUndefined();
  });

  it("an edit behind the closing parenthesis is not one to the call", async () => {
    const before = "  return sendEvent(\n    'a',\n    // x\n  ).trim();";
    expect(await listed(before, before.replace("trim", "trimEnd"))).toMatch(/^1 caller not edited since:$/m);
  });
});

describe("a curried function", () => {
  const curried = (outer: string, inner: string) => text(`export const sendEvent = (${outer}) => (${inner}): string => {`, "  return name + to;", "};");
  const p: Project = {
    ...ISSUE,
    functions: [{ name: "sendEvent", lines: [1, 3] }],
    files: { "src/send.ts": curried("name: string", "to: string"), "src/notify.ts": NOTIFY.replace("sendEvent('a')", "sendEvent('a')('b')") },
    callers: [ISSUE.callers[0]],
    importers: ["src/notify.ts"],
  };

  it("lists the callers when the inner function takes something else now", async () => {
    start(p);
    for (const [i, inner] of ["to: string, cc: string", "to: number"].entries()) {
      write("src/send.ts", curried("name: string, retries = 3", inner));
      expect(await afterEdit(`edit-${i}`)).toMatch(/^1 caller not edited since:\n {2}src\/notify\.ts:2 /m);
      expect(await atStop(`stop-${i}`)).toMatch(/^1 caller not edited since:$/m);
    }
    write("src/send.ts", curried("name: string, retries = 3", "to: string"));
    expect(await afterEdit("same")).toMatch(/^1 caller may not need a change: only an optional parameter was added\.$/m);
    expect(await atStop("same-stop")).toBeUndefined();
  });
});
