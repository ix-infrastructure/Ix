// Copyright 2026 Ix Infrastructure Inc.

#!/usr/bin/env node
// Copyright 2026 Ix Infrastructure Inc.

/**
 * Generate the one banner every first-install surface prints.
 *
 * `assets/logo.png` + `runtime/render-logo.mjs` stay the only art. This script
 * renders that art once, at build time, and writes the three places that need
 * it without a runtime decode:
 *
 *   ix-cli/src/cli/banner-art.ts   `renderBanner()` in the CLI (no asset I/O)
 *   scripts/install/banner.txt     the reference copy the tests compare
 *   scripts/install/install.sh     between the `ix-banner` markers
 *   scripts/install/install.ps1    between the `ix-banner` markers
 *
 * Run: `node ix-cli/scripts/generate-banner-art.mjs` from the repo root (or
 * from ix-cli). Regenerate whenever the logo changes; `banner-one-art.test.ts`
 * fails when the checked-in copies drift from the PNG.
 *
 * ASCII is the floor (no escapes, no colour, any terminal). The colour copy is
 * the renderer's 256-colour output, which is what the CLI printed before the
 * art was frozen.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { renderLogo } from "../runtime/render-logo.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const cliRoot = resolve(here, "..");

const WIDTH = 48;
const START = "# >>> ix-banner (generated from assets/logo.png — do not edit) >>>";
const END = "# <<< ix-banner <<<";

/**
 * The renderer pads the cell grid with blank rows; they are not art. A colour
 * row still carries SGR escapes, so "blank" is judged on the visible text.
 */
const visible = (line) => line.replace(/\u001b\[[0-9;]*m/g, "");

function trimTrailingBlank(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && visible(lines[lines.length - 1]).trim() === "") lines.pop();
  return lines.join("\n");
}

const ascii = trimTrailingBlank(renderLogo({ width: WIDTH, color: "ascii" }));
// The colour copy keeps the renderer's own row count (blank rows included) so
// the frozen banner stays byte-identical to what `--width 48 --color 256`
// prints today; the CLI contract pins that equality.
const color = String(renderLogo({ width: WIDTH, color: "256" }))
  .replace(/\r\n/g, "\n")
  .replace(/\n$/, "");

if (!ascii.trim()) throw new Error("the renderer produced no ASCII banner");
if (!color.trim()) throw new Error("the renderer produced no colour banner");

const bannerArt = `// Copyright 2026 Ix Infrastructure Inc.
//
// GENERATED FILE — do not edit by hand.
// Source of truth: assets/logo.png, rendered by runtime/render-logo.mjs.
// Regenerate: node ix-cli/scripts/generate-banner-art.mjs
//
// Why a frozen copy: \`ix install\` must print the same banner from an installed
// tree as from a checkout. Looking the renderer and the PNG up at print time
// made the banner disappear in any layout that shipped dist/ without them, and
// cost a PNG decode on the one command that should feel instant.

/** Width the art below was rendered at. */
export const BANNER_WIDTH = ${WIDTH};

/** Plain art: no escapes, safe for any terminal, log or CI. */
export const BANNER_ASCII = ${JSON.stringify(ascii)};

/** 256-colour art, the renderer's terminal default at this width. */
export const BANNER_ANSI = ${JSON.stringify(color)};
`;

writeFileSync(join(cliRoot, "src", "cli", "banner-art.ts"), bannerArt, "utf8");
writeFileSync(join(repoRoot, "scripts", "install", "banner.txt"), `${ascii}\n`, "utf8");

/**
 * Replace the lines between the banner markers in a shell/PowerShell installer.
 * The markers are the contract; missing either one is a hard error, so a future
 * edit to these scripts cannot silently drop the banner.
 */
function inject(file, block) {
  const path = join(repoRoot, "scripts", "install", file);
  // Splice in place, never re-encode the whole file. install.ps1 is committed
  // with mixed endings (mostly CRLF, a few LF lines), so normalising it to one
  // style turns a three-line banner injection into a 2,000-line PR diff.
  const raw = readFileSync(path, "utf8");
  const start = raw.indexOf(START);
  const end = raw.indexOf(END, start + START.length);
  if (start < 0 || end < 0) {
    throw new Error(`${file}: banner markers not found (${START} ... ${END})`);
  }
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const body = block.split("\n").join(eol);
  const next = raw.slice(0, start + START.length) + eol + body + eol + raw.slice(end);
  writeFileSync(path, next, "utf8");
}

inject(
  "install.sh",
  `IX_BANNER='\n${ascii}\n'`,
);
inject(
  "install.ps1",
  `$IxBanner = @'\n${ascii}\n'@`,
);

process.stdout.write(
  `banner: ${ascii.split("\n").length} lines at ${WIDTH} columns -> ` +
    "banner-art.ts, banner.txt, install.sh, install.ps1\n",
);
