// Copyright 2026 Ix Infrastructure Inc.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { resolveDefaultRunner, runCurrentIx } from "../../mcp/runner.js";
import { createIxMcpServer, type IxRunner } from "../../mcp/server.js";

/**
 * `ix_decisions` with `IX_MCP_SUBPROCESS=1`, where each call is a real `ix`
 * process: the fallback to `decide list` depends on what that process prints
 * for an unknown command, which is not what the in-process runner captures.
 *
 * The child loads a stand-in for `@ix/pro`, put in place by a module hook, so
 * nothing is written to node_modules. Its commands copy the shapes of Pro's;
 * this does not test Pro itself.
 */

const TSX = pathToFileURL(nodeModule.createRequire(import.meta.url).resolve("tsx")).href;

const FAKE_PRO = `
export async function registerProCommands(program) {
  const shape = process.env.IX_TEST_PRO_SHAPE;
  const decide = program.command("decide <title>").option("--format <fmt>", "Output format", "text");
  if (shape === "older") {
    decide.requiredOption("--rationale <text>").action(() => console.log("RECORDED"));
  } else {
    decide.option("--rationale <text>");
    decide.command("list").option("--limit <n>").option("--topic <topic>")
      .option("--format <fmt>", "Output format", "text")
      .action((opts, cmd) => console.log(JSON.stringify(
        [{ via: "decide list", topic: opts.topic, format: cmd.optsWithGlobals().format }])));
  }
  if (shape === "newer") return;
  program.command("decisions").option("--limit <n>").option("--topic <topic>")
    .option("--format <fmt>", "Output format", "text")
    .action((opts) => {
      if (shape === "failing") {
        console.error("error: unknown command 'decisions'");
        console.log(JSON.stringify({ error: "backend_unreachable", message: "down" }));
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify([{ via: "decisions", topic: opts.topic, format: opts.format }]));
    });
}
`;

let dir: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "NODE_OPTIONS", "IX_MCP_SUBPROCESS", "IX_NO_UPDATE_CHECK", "IX_TEST_PRO_SHAPE",
  "IX_FORMAT", "FORCE_COLOR", "IX_LOAD_ALL_COMMANDS",
];
const clients: Client[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ix-mcp-decisions-"));
  const pro = join(dir, "pro.mjs");
  writeFileSync(pro, FAKE_PRO);
  writeFileSync(join(dir, "hooks.mjs"),
    "export async function resolve(specifier, context, next) {\n" +
    `  if (specifier === "@ix/pro/register") return { url: ${JSON.stringify(pathToFileURL(pro).href)}, shortCircuit: true };\n` +
    "  return next(specifier, context);\n" +
    "}\n");
  writeFileSync(join(dir, "register.mjs"),
    'import { register } from "node:module";\nregister(new URL("./hooks.mjs", import.meta.url));\n');

  for (const key of ENV_KEYS) saved[key] = process.env[key];
  for (const key of ["IX_FORMAT", "FORCE_COLOR", "IX_LOAD_ALL_COMMANDS"]) delete process.env[key];
  // For the child: run the CLI from source, with the stand-in for Pro.
  process.env.NODE_OPTIONS = `--import=${TSX} --import=${pathToFileURL(join(dir, "register.mjs")).href}`;
  process.env.IX_MCP_SUBPROCESS = "1";
  process.env.IX_NO_UPDATE_CHECK = "1";
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

async function listDecisions(shape: "older" | "newer" | "failing"): Promise<{ calls: string[][]; result: CallToolResult; text: string }> {
  process.env.IX_TEST_PRO_SHAPE = shape;
  const run = resolveDefaultRunner();
  expect(run).toBe(runCurrentIx);
  const calls: string[][] = [];
  const runIx: IxRunner = (args, timeoutMs) => {
    calls.push(args);
    return run(args, timeoutMs);
  };
  const server = createIxMcpServer({ version: "test", runIx, tools: "all", proAvailable: true });
  const client = new Client({ name: "ix-mcp-decisions-subprocess-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  clients.push(client);
  const result = (await client.callTool({ name: "ix_decisions", arguments: { topic: "auth", limit: 5 } })) as CallToolResult;
  const first = result.content[0];
  return { calls, result, text: first?.type === "text" ? first.text : "" };
}

const DECISIONS = ["decisions", "--topic=auth", "--limit=5", "--format=json"];
const DECIDE_LIST = ["decide", "list", "--topic=auth", "--limit=5", "--format=json"];

describe("ix_decisions with IX_MCP_SUBPROCESS=1", () => {
  it("uses `decisions` where Pro has it", async () => {
    const { calls, result, text } = await listDecisions("older");
    expect(result.isError, text).toBeUndefined();
    expect(JSON.parse(text)).toEqual([{ via: "decisions", topic: "auth", format: "json" }]);
    expect(calls).toEqual([DECISIONS]);
  }, 60_000);

  it("falls back to `decide list` on the real CLI's unknown-command error", async () => {
    const { calls, result, text } = await listDecisions("newer");
    expect(result.isError, text).toBeUndefined();
    expect(JSON.parse(text)).toEqual([{ via: "decide list", topic: "auth", format: "json" }]);
    expect(calls).toEqual([DECISIONS, DECIDE_LIST]);
  }, 60_000);

  it("shows a JSON error from stdout, whatever stderr says, and does not fall back", async () => {
    const { calls, result, text } = await listDecisions("failing");
    expect(result.isError).toBe(true);
    expect(JSON.parse(text)).toEqual({ error: "backend_unreachable", message: "down" });
    expect(calls).toEqual([DECISIONS]);
  }, 60_000);
});
