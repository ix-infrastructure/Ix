// Copyright 2026 Ix Infrastructure Inc.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..", "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");
const formula = read("Formula/ix.rb");
const release = read(".github/workflows/release.yml");

describe("Homebrew formula remains additive to the release package", () => {
  it("uses npm ci and the release build script for both packages", () => {
    expect(formula).not.toMatch(/"npm",\s*"install"/);
    expect(formula).toContain('system "npm", "ci", "--silent"');
    expect(formula).toContain('system "npm", "run", "build"');
    expect(formula).not.toMatch(/"npx",\s*"tsc"/);
    expect(formula).toContain('system "npm", "prune", "--omit=dev"');
    expect(release).toContain("(cd core-ingestion && npm prune --omit=dev)");
    expect(release).toContain("(cd ix-cli && npm prune --omit=dev)");
  });

  it("removes parser-authoring tooling and retains runtime grammar dependencies", () => {
    expect(formula).toContain("node_modules/tree-sitter-cli");
    expect(formula).toContain("node_modules/.bin/tree-sitter");
    expect(formula).toContain('(prefix/"core-ingestion").install');
  });

  it("keeps the #1190 runtime assets, skill installer and legacy archive fallback", () => {
    expect(formula).toContain('runtime_files = Dir["runtime/*"]');
    expect(formula).toContain('libexec/"runtime/archive-safety.mjs"');
    expect(formula).toContain('"scripts/render-logo.mjs", "scripts/render-logo.d.mts"');
    expect(formula).toContain('(libexec/"runtime").install runtime_files');
    expect(formula).toContain('runtime_files = Dir["runtime/*"]');
    expect(formula).toContain('cp_r "skills/ix", libexec/"skills"');
    expect(formula).toContain('libexec/"runtime/install-skill.mjs"');
  });

  it("tests actual core-ingestion parsing and excludes build-time tests from dist", () => {
    expect(formula).toContain("parseFile");
    expect(formula).toContain("__tests__");
    expect(formula).toContain("docker-compose.standalone.yml");
  });

  it("documents the Compass installation path", () => {
    expect(formula).toContain("ix view");
    expect(formula).toContain("ix upgrade");
  });

  it("keeps a single source URL and SHA for the release workflow rewrite", () => {
    expect(formula.split("\n").filter((line) => /url ".*"/.test(line))).toHaveLength(1);
    expect(formula.split("\n").filter((line) => /sha256 ".*"|# sha256 /.test(line))).toHaveLength(1);
  });
});
