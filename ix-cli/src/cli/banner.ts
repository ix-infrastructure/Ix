// Copyright 2026 Ix Infrastructure Inc.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BANNER_ANSI, BANNER_ASCII } from "./banner-art.js";

type RenderLogo = (opts: { width: number; color: boolean }) => string;

/**
 * The Ix logo as a terminal banner.
 *
 * The art is frozen into `banner-art.ts` at build time from the packaged
 * `assets/logo.png` by `scripts/generate-banner-art.mjs`, so printing the
 * banner needs no file read and no PNG decode. That matters in the one place
 * it is most visible: `ix install` from a release archive, where the old
 * runtime lookup found neither the renderer nor the asset and the banner
 * silently degraded to a bare heading.
 *
 * Contract (mirrors emitSetupNotice):
 * - stderr-only surface: this returns a string for the caller to emit to
 *   stderr; it never writes to stdout (machine-readable output stays clean).
 * - absent-safe: the frozen art always exists, so this returns null only if
 *   the generated constant is empty — a build defect, not a layout quirk.
 * - honours NO_COLOR / TERM=dumb / FORCE_COLOR=0: the ASCII copy is used and
 *   carries no escapes.
 * - one escape hatch for development: `IX_BANNER_DYNAMIC=1` re-renders from
 *   `runtime/render-logo.mjs` + `assets/logo.png` when both are present, so a
 *   logo edit can be previewed without regenerating.
 */
let renderLogoFn: RenderLogo | null = null;
try {
  const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  if (
    process.env.IX_BANNER_DYNAMIC === "1" &&
    existsSync(join(pkgDir, "runtime", "render-logo.mjs")) &&
    existsSync(join(pkgDir, "assets", "logo.png"))
  ) {
    // @ts-ignore -- optional runtime renderer, present only in source/dev layouts
    renderLogoFn = (await import("../../runtime/render-logo.mjs")).renderLogo;
  }
} catch {
  renderLogoFn = null;
}

let cache: string | null | undefined;

/**
 * Whether to print the colour art. Mirrors `resolveColorMode` in
 * `runtime/render-logo.mjs`, so the frozen and dynamic paths agree: an
 * explicit no-colour signal wins, an explicit colour signal is honoured, and
 * otherwise a declared TERM means colour.
 */
export function useColor(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NO_COLOR || env.TERM === "dumb") return false;
  if (env.FORCE_COLOR === "0") return false;
  if ((env.COLORTERM ?? "").includes("truecolor") || env.FORCE_COLOR === "3") return true;
  return Boolean(env.TERM) || Boolean(env.FORCE_COLOR);
}

/** Indent the art to align with the notice text block. */
function indent(text: string): string {
  return text
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => (line.trim() ? `  ${line}` : line))
    .join("\n");
}

export function renderBanner(): string | null {
  // The setup notice prints at most once per run; the module-level cache makes
  // a second call free.
  if (cache !== undefined) return cache;

  if (renderLogoFn) {
    try {
      const out = renderLogoFn({ width: 48, color: true });
      // renderLogo returns the ANSI string (or a JSON block when asked — never
      // here). A render that produced no visible cells would silently corrupt
      // the notice block; treat either as failure and use the frozen art.
      if (typeof out === "string" && out.trim()) return (cache = indent(out));
    } catch {
      // Fall through to the frozen art.
    }
  }

  const art = useColor() ? BANNER_ANSI : BANNER_ASCII;
  return (cache = art.trim() ? indent(art) : null);
}

/** Test hook: reset the memoized banner result. */
export function resetBannerCacheForTests(): void {
  cache = undefined;
}
