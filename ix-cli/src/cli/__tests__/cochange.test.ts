// Copyright 2026 Ix Infrastructure Inc.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cochangePartners, parseLog, rankPartners } from "../cochange.js";

describe("rankPartners", () => {
  it("ranks files by recent shared commits, needs two, and skips generated, gone and sweeping changes", () => {
    const commits = [
      ["proto/svc.proto", "src/client.scala", "src/store.scala", "gen/svc.pb.go"],
      ["proto/svc.proto", "src/client.scala", "src/old.scala"],
      ["proto/svc.proto", "src/store.scala", "src/client.scala"],
      ["proto/svc.proto", ...Array.from({ length: 100 }, (_, i) => `src/f${i}.scala`)],
      ["proto/svc.proto", "src/once.scala"],
    ];
    const tracked = new Set(["proto/svc.proto", "src/client.scala", "src/store.scala", "src/once.scala"]);
    const r = rankPartners("proto/svc.proto", commits, tracked);
    expect(r.map((p) => p.path)).toEqual(["src/client.scala", "src/store.scala"]);
    expect(r[0].commits).toBe(3);
  });

  it("parses a --format=%x00 --name-only log", () => {
    expect(parseLog("\0\na.ts\nb.ts\n\0\nb.ts\n")).toEqual([["a.ts", "b.ts"], ["b.ts"]]);
  });
});

describe("cochangePartners", () => {
  it("reads a repository's history for a file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ix-cochange-"));
    const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(dir, "src"));
    const commit = (files: Record<string, string>, msg: string) => {
      for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
      git("add", "-A");
      git("commit", "-q", "-m", msg);
    };
    commit({ "svc.proto": "a", "src/client.ts": "1", "src/other.ts": "x" }, "one");
    commit({ "svc.proto": "b", "src/client.ts": "2" }, "two");
    commit({ "src/other.ts": "y" }, "unrelated");
    const r = await cochangePartners(join(dir, "svc.proto"));
    expect(r?.target).toBe("svc.proto");
    expect(r?.partners.map((p) => p.path)).toEqual(["src/client.ts"]);
    expect(await cochangePartners(join(tmpdir(), "definitely-not-a-repo", "x.ts"))).toBeUndefined();
  });
});
