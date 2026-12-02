// Copyright 2026 Ix Infrastructure Inc.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { repositoryKey } from "../workspace.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });

function repoWithCommit(dir: string, content: string): void {
  git(dir, "init", "-q");
  writeFileSync(join(dir, "a.txt"), content);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
}

describe("repositoryKey", () => {
  let tmp: string;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "ix-repokey-")); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  it("is the same for every checkout of one repository and differs across repositories", () => {
    const a = join(tmp, "a"), wt = join(tmp, "a-wt"), clone = join(tmp, "a-clone"), b = join(tmp, "b");
    execFileSync("mkdir", ["-p", a, b]);
    repoWithCommit(a, "one");
    repoWithCommit(b, "two");
    git(a, "worktree", "add", "-q", "-b", "side", wt);
    git(tmp, "clone", "-q", a, clone);
    // A later commit on one checkout does not change its roots.
    writeFileSync(join(wt, "c.txt"), "more");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "more");

    const key = repositoryKey(a);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(repositoryKey(wt)).toBe(key);
    expect(repositoryKey(clone)).toBe(key);
    expect(repositoryKey(b)).not.toBe(key);
  });

  it("is undefined outside a repository and before the first commit", () => {
    expect(repositoryKey(tmp)).toBeUndefined();
    git(tmp, "init", "-q");
    expect(repositoryKey(tmp)).toBeUndefined();
  });
});
