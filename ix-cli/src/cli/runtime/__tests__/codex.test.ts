// Copyright 2026 Ix Infrastructure Inc.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parseExecArgs, processExecOutput, runCaptured } from "../exec.js";
import { handleCodexRuntimeEvent, shellQuote } from "../hook.js";

const IX = ["/usr/bin/node", "/opt/ix/main.js"];

function env(): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ix-rt-codex-"));
  return { IX_HOME: home, IX_HOOK_STATE_DIR: path.join(home, "hook-state"), IX_RT_HOLDOUT: "0" };
}

const pre = (command: string, mode = "bypassPermissions", session = "sess-1") => JSON.stringify({
  session_id: session, turn_id: "t", cwd: "/repo", hook_event_name: "PreToolUse", model: "gpt", permission_mode: mode,
  tool_name: "Bash", tool_input: { command }, tool_use_id: "exec-1",
});

const posix = process.platform !== "win32";

describe.skipIf(!posix)("ix hook runtime --host codex", () => {
  it("rewrites a Bash command to run through ix x, and the rewrite runs the same command", () => {
    const original = `rg -n 'it\\'s "quoted"' src && echo done`;
    const out = JSON.parse(handleCodexRuntimeEvent(pre(original), { host: "codex", env: env(), ixCommand: IX })!);
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput.permissionDecision).toBe("allow");
    const rewritten: string = out.hookSpecificOutput.updatedInput.command;
    expect(rewritten.startsWith("'/usr/bin/node' '/opt/ix/main.js' x --session 'sess-1' -- ")).toBe(true);
    // The shell hands ix x the original command back, byte for byte.
    const argv = execFileSync("/bin/sh", ["-c", `printf '%s\\0' ${rewritten.slice(rewritten.indexOf(" -- ") + 4)}`]).toString().split("\0");
    expect(argv[0]).toBe(original);
  });

  it("leaves the command alone unless Codex runs with approvals off", () => {
    expect(handleCodexRuntimeEvent(pre("ls", "default"), { host: "codex", env: env(), ixCommand: IX })).toBeUndefined();
    expect(handleCodexRuntimeEvent(pre("ls", "acceptEdits"), { host: "codex", env: env(), ixCommand: IX })).toBeUndefined();
    // No override exists: an approve-and-rewrite would bypass the user's approvals.
    const forced = { ...env(), IX_RT_CODEX_REWRITE: "always" };
    expect(handleCodexRuntimeEvent(pre("ls", "default"), { host: "codex", env: forced, ixCommand: IX })).toBeUndefined();
  });

  it("does not rewrite on Windows, where Codex runs PowerShell", () => {
    expect(handleCodexRuntimeEvent(pre("dir"), { host: "codex", env: env(), ixCommand: IX, platform: "win32" })).toBeUndefined();
  });

  it("never wraps a command twice, and does nothing when IX_RT=0", () => {
    const once = JSON.parse(handleCodexRuntimeEvent(pre("ls"), { host: "codex", env: env(), ixCommand: IX })!).hookSpecificOutput.updatedInput.command;
    expect(handleCodexRuntimeEvent(pre(once), { host: "codex", env: env(), ixCommand: IX })).toBeUndefined();
    expect(handleCodexRuntimeEvent(pre("ls"), { host: "codex", env: { ...env(), IX_RT: "0" }, ixCommand: IX })).toBeUndefined();
    expect(handleCodexRuntimeEvent("garbage", { host: "codex", env: env(), ixCommand: IX })).toBeUndefined();
  });

  it("quotes any string into one shell word", () => {
    for (const s of ["a b", "it's", "'", "$(rm -rf /)", "`x`", "a\nb"]) {
      expect(execFileSync("/bin/sh", ["-c", `printf %s ${shellQuote(s)}`]).toString()).toBe(s);
    }
  });
});

describe.skipIf(!posix)("ix x", () => {
  it("parses --session and the command after --", () => {
    expect(parseExecArgs(["--session", "s", "--", "echo hi"])).toEqual({ session: "s", command: "echo hi" });
    expect(parseExecArgs(["--session=", "--", "ls", "-la"])).toEqual({ session: undefined, command: "ls -la" });
    expect(parseExecArgs(["--bogus", "--", "ls"])).toBeUndefined();
    expect(parseExecArgs(["--"])).toBeUndefined();
  });

  it("runs as its own process: prints the output and exits with the command's status", () => {
    // Regression: the drain timer was unref'd, so a real process exited 13
    // (unsettled top-level await) before printing anything.
    const main = path.join(__dirname, "..", "..", "main.ts");
    const r = spawnSync(process.execPath, ["--import", "tsx", main, "x", "--session", "proc", "--", "echo hello; exit 4"], {
      env: { ...env(), PATH: process.env.PATH, SHELL: "/bin/sh" }, encoding: "utf-8", timeout: 20000,
    });
    expect(r.stdout).toContain("hello");
    expect(r.status).toBe(4);
  });

  it("prints what the command printed so far when it is killed, and forwards the signal", async () => {
    const main = path.join(__dirname, "..", "..", "main.ts");
    const child = spawn(process.execPath, ["--import", "tsx", main, "x", "--session", "kill", "--", "echo partial-output; sleep 30"], {
      env: { ...env(), PATH: process.env.PATH, SHELL: "/bin/sh" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    await new Promise((r) => setTimeout(r, 2500));
    child.kill("SIGTERM");
    const status = await new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    expect(out).toContain("partial-output");
    expect(status).toBe(143);
  }, 20000);

  it("keeps the exit status and merges stdout and stderr", async () => {
    const r = await runCaptured("echo out; echo err 1>&2; exit 3", "/bin/sh", process.env);
    expect(r.status).toBe(3);
    expect(r.output).toContain("out");
    expect(r.output).toContain("err");
  });

  it("returns when the shell exits, even if it left a background job holding the pipe", async () => {
    const started = Date.now();
    const r = await runCaptured("sleep 5 & echo started", "/bin/sh", process.env);
    expect(r.output).toContain("started");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("dedups a repeated print within a session and only compacts without one", () => {
    const e = env();
    const file = Array.from({ length: 80 }, (_, i) => `  const value${i} = compute${i}(input, options${i});`).join("\n");
    expect(processExecOutput(file, { session: "s", command: "cat a.ts", env: e })).toBe(file);
    expect(processExecOutput(file, { session: "s", command: "cat a.ts", env: e })).toMatch(/^\[ix: 80 lines identical to lines 1-80 of the 80-line output of `cat a.ts`/);
    expect(processExecOutput(file, { command: "cat a.ts", env: e })).toBe(file);
    expect(processExecOutput(file, { session: "s", command: "cat a.ts", env: { ...e, IX_RT: "0" } })).toBe(file);
  });
});
