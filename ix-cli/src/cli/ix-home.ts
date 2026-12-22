// Copyright 2026 Ix Infrastructure Inc.

import { homedir } from "node:os";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/**
 * The directory Ix keeps its state in: `$IX_HOME` when set, else `~/.ix`.
 *
 * Single source of truth. Before this existed, `~/.ix` was spelled out in nine
 * places across three idioms -- some honouring IX_HOME, some not -- and the
 * ones that did not were `config.ts` (config.yaml, the workspace registry,
 * ingest mtimes, map baselines, stitch scopes) and `bootstrap.ts`. That is
 * nearly all of the state a run reads and writes, so a harness that set
 * IX_HOME to isolate itself still drove the developer's real config: it took
 * its endpoint from `~/.ix/config.yaml` and registered its throwaway
 * worktrees there as workspaces. A stale endpoint in that file then failed
 * every Ix-mode run of an outside benchmark while its baseline arm passed,
 * which reads like an Ix regression rather than a leaked environment.
 *
 * Resolved on every call, deliberately not cached in a module-level const.
 * A `const IX_HOME = process.env.IX_HOME || ...` binds at import time, which
 * makes isolation a module-registry problem rather than an environment one:
 * a test that sets IX_HOME in `beforeEach` is isolated when its file runs
 * alone and not when another file imported the module first. That is exactly
 * how #498 wrote a bogus `99.0.0` upgrade notice into a real `~/.ix`. The last
 * five modules that bound it that way (`backend-status`, `backend-version`,
 * `docker`, `upgrade`, `view`) now derive their paths from this on each call;
 * `__tests__/backend-version-home.test.ts` pins that. Do not reintroduce a
 * module-level path built from it.
 */
export function ixHome(): string {
  return process.env.IX_HOME || join(homedir(), ".ix");
}

/**
 * Resolve the boundary above IX_HOME. Components above this boundary (e.g.
 * /home when it is a symlink to /data/home) are allowed: only the path from
 * IX_HOME downward is checked for symlinks. The boundary itself is resolved
 * with realpath so that a symlinked ancestor is followed once, not rejected.
 */
export function resolveIxHomeBoundary(): string {
  const home = ixHome();
  const parent = resolve(home, "..");
  try {
    return realpathSync(parent);
  } catch {
    return parent;
  }
}

/**
 * Resolve a path and reject every existing symbolic-link/reparse component
 * below the given boundary. Components at or above the boundary are allowed
 * (they may be legitimate host symlinks such as /home -> /data/home).
 * Missing components are allowed so callers can safely create a new IX_HOME.
 *
 * When no boundary is given, defaults to the IX_HOME parent boundary.
 */
export function assertNoSymlinkComponents(path: string, boundary?: string): string {
  if (typeof path !== "string" || path.trim() === "") throw new Error("path must be a non-empty string");
  const absolute = resolve(path);
  const limit = resolve(boundary ?? resolveIxHomeBoundary());
  const root = parse(absolute).root;

  // Only check components below the boundary.
  const relativeToBoundary = relative(limit, absolute);
  if (relativeToBoundary === "" || relativeToBoundary.startsWith("..") || isAbsolute(relativeToBoundary)) {
    // Path is at or above the boundary: nothing to check below it.
    return absolute;
  }
  const components = relativeToBoundary.split(sep).filter(Boolean);
  let current = limit;

  for (let index = 0; index < components.length; index += 1) {
    current = join(current, components[index]);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw new Error(`cannot inspect path component ${current}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`refusing path with a symbolic-link/reparse component: ${current}`);
    }
    if (index < components.length - 1 && !stat.isDirectory()) {
      throw new Error(`path component is not a directory: ${current}`);
    }
  }
  return absolute;
}

/** Return true only when child is a strict descendant of parent. */
export function isPathWithin(parent: string, child: string): boolean {
  const relativePath = relative(resolve(parent), resolve(child));
  return relativePath !== "" && relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}
