// Copyright 2026 Ix Infrastructure Inc.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { BANNER_ANSI, BANNER_ASCII, BANNER_WIDTH } from "../banner-art.js";
import { renderBanner, resetBannerCacheForTests, useColor } from "../banner.js";

/**
 * One banner, four surfaces.
 *
 * `assets/logo.png` is the only art; `generate-banner-art.mjs` freezes it into
 * the CLI constant and into both first-install scripts. This test is the
 * oracle for "same banner everywhere": if any copy drifts, it fails and names
 * the file.
 */

const CLI_ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const REPO_ROOT = join(CLI_ROOT, "..");
const INSTALL_DIR = join(REPO_ROOT, "scripts", "install");

const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const reference = () => read(join(INSTALL_DIR, "banner.txt")).replace(/\n+$/, "");

/** The lines between the `ix-banner` markers in a first-install script. */
function markerLines(file: string): string[] {
  const text = read(join(INSTALL_DIR, file));
  const start = text.indexOf("# >>> ix-banner");
  expect(start, `${file}: start marker`).toBeGreaterThanOrEqual(0);
  const end = text.indexOf("# <<< ix-banner <<<", start);
  expect(end, `${file}: end marker`).toBeGreaterThan(start);
  return text.slice(text.indexOf("\n", start) + 1, end).replace(/\n$/, "").split("\n");
}

/** Drops the one assignment line above and the closing quote below the art. */
const artInside = (lines: string[]) => lines.slice(1, -1).join("\n");

const ANSI = /\u001b\[/;

afterEach(() => {
  resetBannerCacheForTests();
  vi.unstubAllEnvs();
});

describe("the art is one copy", () => {
  it("the CLI constant, the reference file and both installers agree byte for byte", () => {
    const art = reference();
    expect(art.trim()).not.toBe("");
    expect(art.split("\n").length).toBeGreaterThan(4);

    expect(BANNER_ASCII).toBe(art);
    expect(artInside(markerLines("install.sh"))).toBe(art);
    expect(artInside(markerLines("install.ps1"))).toBe(art);
  });

  it("is ASCII art with no escapes and no control characters", () => {
    expect(BANNER_WIDTH).toBe(48);
    for (const line of BANNER_ASCII.split("\n")) {
      expect(line).not.toMatch(ANSI);
      // eslint-disable-next-line no-control-regex
      expect(line).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
    }
    // The banner must survive a pipe, a log file and `TERM=dumb` unchanged.
    expect(BANNER_ASCII).not.toContain("\u001b");
  });

  it("keeps a colour copy that differs from the ASCII one", () => {
    expect(BANNER_ANSI).toMatch(ANSI);
    expect(BANNER_ANSI).not.toBe(BANNER_ASCII);
  });
});

describe("renderBanner uses the frozen art", () => {
  it("prints colour when the terminal declares one", () => {
    vi.stubEnv("TERM", "xterm-256color");
    vi.stubEnv("NO_COLOR", "");
    vi.stubEnv("FORCE_COLOR", "");
    vi.stubEnv("COLORTERM", "");
    resetBannerCacheForTests();

    const banner = renderBanner();
    expect(banner).not.toBeNull();
    expect(banner).toMatch(ANSI);
    expect(banner!.includes("\u2580")).toBe(true); // half-block cells
  });

  it("prints plain ASCII under NO_COLOR / TERM=dumb", () => {
    for (const env of [{ NO_COLOR: "1" }, { TERM: "dumb" }, { FORCE_COLOR: "0" }]) {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      resetBannerCacheForTests();

      const banner = renderBanner();
      expect(banner).not.toBeNull();
      expect(banner).not.toMatch(ANSI);
      expect(banner!.includes("##")).toBe(true);
      vi.unstubAllEnvs();
    }
  });

  it("indents every non-empty line for the notice block", () => {
    vi.stubEnv("NO_COLOR", "1");
    resetBannerCacheForTests();
    for (const line of renderBanner()!.split("\n")) {
      if (line.trim()) expect(line.startsWith("  ")).toBe(true);
    }
  });
});

describe("useColor mirrors the renderer", () => {
  it("treats an explicit no-colour signal as final", () => {
    expect(useColor({ NO_COLOR: "1", TERM: "xterm-256color" })).toBe(false);
    expect(useColor({ TERM: "dumb" })).toBe(false);
    expect(useColor({ FORCE_COLOR: "0", TERM: "xterm" })).toBe(false);
  });

  it("honours an explicit colour signal and a declared TERM", () => {
    expect(useColor({})).toBe(false);
    expect(useColor({ TERM: "xterm-256color" })).toBe(true);
    expect(useColor({ FORCE_COLOR: "3" })).toBe(true);
    expect(useColor({ COLORTERM: "truecolor" })).toBe(true);
  });
});

describe("ix install emits the banner before it checks anything", () => {
  it("renders the banner ahead of the runtime lookup in the command action", () => {
    const source = read(join(CLI_ROOT, "src", "cli", "commands", "install.ts"));
    const bannerAt = source.indexOf("const banner = renderBanner()");
    const locateAt = source.indexOf("menu.locateSkillInstaller()");
    const errorAt = source.indexOf("could not find its bundled runtime");

    expect(bannerAt).toBeGreaterThanOrEqual(0);
    expect(locateAt).toBeGreaterThan(bannerAt);
    expect(errorAt).toBeGreaterThan(bannerAt);
  });
});
