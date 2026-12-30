// Copyright 2026 Ix Infrastructure Inc.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const runtime = fileURLToPath(new URL("../../../runtime/install-skill.mjs", import.meta.url));
const ixCliDir = fileURLToPath(new URL("../../..", import.meta.url));
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchHome(createClaude = true): string {
  const home = mkdtempSync(join(tmpdir(), "ix-skill-runtime-"));
  scratch.push(home);
  if (createClaude) mkdirSync(join(home, ".claude"), { recursive: true });
  return home;
}

function runtimeEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    HARNESS_HOME: home,
    TOOLSCAN_PATH: "",
  };
}

function runRuntime(home: string, args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [runtime, ...args], {
    encoding: "utf8",
    env: runtimeEnv(home),
  });
}

describe("ix install runtime", () => {
  it("prints POSIX destination paths in human output", () => {
    const home = scratchHome();
    const result = runRuntime(home, ["--dry-run", "claude"]);

    expect(result.status, result.stderr).toBe(0);
    const line = result.stdout
      .split(/\r?\n/)
      .find((entry) => entry.startsWith("would install [claude]: "));
    expect(line).toBeDefined();
    expect(line).toMatch(/.*\/\.claude\/skills\/ix$/);
    expect(line?.slice("would install [claude]: ".length)).not.toContain("\\");
  });

  it("dry-run and the real run both exit 1 when the destination is a foreign skill", () => {
    const home = scratchHome();
    const destination = join(home, ".claude", "skills", "ix");
    mkdirSync(destination, { recursive: true });
    writeFileSync(join(destination, "SKILL.md"), "---\nname: foreign\n---\n", "utf8");

    const dryRun = runRuntime(home, ["--dry-run", "--json", "claude"]);
    const realRun = runRuntime(home, ["--json", "claude"]);

    expect(dryRun.status, dryRun.stderr).toBe(1);
    expect(realRun.status, realRun.stderr).toBe(1);
    expect(JSON.parse(dryRun.stdout).hosts[0].action).toBe("would-refuse");
    expect(JSON.parse(realRun.stdout).hosts[0].action).toBe("refused");
  });

  it.skipIf(process.platform === "win32")("refuses a group/world-writable skill destination parent", () => {
    const home = scratchHome();
    const parent = join(home, ".claude", "skills");
    mkdirSync(parent, { recursive: true });
    chmodSync(parent, 0o777);

    const result = runRuntime(home, ["--json", "claude"]);

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("group/world-writable skill destination directory");
    expect(existsSync(join(parent, "ix"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("refuses a group/world-writable ancestor of the skill destination", () => {
    const home = scratchHome();
    const config = join(home, ".claude");
    mkdirSync(join(config, "skills"), { recursive: true });
    chmodSync(config, 0o777);

    const result = runRuntime(home, ["--json", "claude"]);

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("group/world-writable skill destination directory");
    expect(existsSync(join(config, "skills", "ix"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("refuses a 775 skills directory under umask 002", () => {
    const home = scratchHome();
    chmodSync(join(home, ".claude"), 0o775);
    const result = spawnSync(
      "sh",
      ["-c", "umask 002; exec node runtime/install-skill.mjs --json claude"],
      { encoding: "utf8", env: runtimeEnv(home), cwd: ixCliDir },
    );

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("group/world-writable skill destination directory");
    expect(result.stderr).toContain("0775");
    expect(existsSync(join(home, ".claude", "skills", "ix", "SKILL.md"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("installs through a symlinked ~/.claude", () => {
    const home = scratchHome(false);
    const target = mkdtempSync(join(tmpdir(), "ix-skill-runtime-target-"));
    scratch.push(target);
    symlinkSync(target, join(home, ".claude"), "dir");

    const result = runRuntime(home, ["--json", "claude"]);

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).hosts[0].action).toBe("installed");
    expect(existsSync(join(target, "skills", "ix", "SKILL.md"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a symlinked destination without writing outside",
    () => {
      const home = scratchHome();
      const outside = mkdtempSync(join(tmpdir(), "ix-skill-runtime-outside-"));
      scratch.push(outside);
      mkdirSync(join(home, ".claude", "skills"), { recursive: true });
      symlinkSync(outside, join(home, ".claude", "skills", "ix"), "dir");

      const result = runRuntime(home, ["--json", "--force", "claude"]);

      expect(result.status, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout).hosts[0].action).toBe("failed");
      expect(existsSync(join(outside, "SKILL.md"))).toBe(false);
    },
  );
});
