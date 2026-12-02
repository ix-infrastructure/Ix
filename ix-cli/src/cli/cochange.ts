// Copyright 2026 Ix Infrastructure Inc.

import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Files that change together with a file, from its repository's history.
 *
 * Code that must change with a change is often nowhere in its call graph: a
 * new RPC in a service's .proto lands in the client wrapper, the store, the
 * service that uses it and their tests, none of which calls anything new yet.
 * The commits that changed the file before say where such changes went. On
 * the enterprise-bench cross-repository tasks (a db-gateway proto change and
 * the kOS code that followed it) the files changed with the vendored proto in
 * earlier commits held 37% of the downstream files in their top 10 and 44% in
 * their top 20, where a grep of the RPC names reached 58% only across ~1,700
 * files a task.
 *
 * Recent commits weigh more (0.97 per commit back), and a commit's weight is
 * shared by its files (1/sqrt(n)), so a sweeping refactor says little about
 * any one pair. Commits touching more than MAX_COMMIT_FILES files are skipped,
 * as are generated files and files no longer in the tree.
 */

export interface CochangePartner {
  /** Repository-relative path. */
  path: string;
  /** Commits that changed both. */
  commits: number;
  score: number;
}

export interface CochangeOptions {
  /** Commits of the file's history read, newest first. */
  maxCommits?: number;
  limit?: number;
  /** Partners seen in fewer commits are left out: one shared commit is chance. */
  minCommits?: number;
  timeoutMs?: number;
}

const MAX_COMMIT_FILES = 80;
const DECAY = 0.97;
const GENERATED = /(\.pb\.go|_pb2(_grpc)?\.pyi?|\.pb\.(ts|js)|_grpc\.pb\.go|\.lock|-lock\.json|\.sum|\.min\.(js|css)|\.snap|\.map)$|(^|\/)(vendor|node_modules|dist|build|target|__generated__)\//;

/** Weighted co-change partners of the commits that touched `target`, best first. Pure: for tests and the CLI. */
export function rankPartners(target: string, commits: string[][], tracked: ReadonlySet<string> | undefined, opts: CochangeOptions = {}): CochangePartner[] {
  const score = new Map<string, { s: number; n: number }>();
  commits.forEach((files, i) => {
    if (files.length > MAX_COMMIT_FILES || files.length < 2) return;
    const w = DECAY ** i / Math.sqrt(files.length);
    for (const f of new Set(files)) {
      if (f === target || GENERATED.test(f) || (tracked && !tracked.has(f))) continue;
      const e = score.get(f) ?? { s: 0, n: 0 };
      e.s += w; e.n++;
      score.set(f, e);
    }
  });
  const min = opts.minCommits ?? 2;
  return [...score.entries()]
    .filter(([, e]) => e.n >= min)
    .sort((a, b) => b[1].s - a[1].s || a[0].localeCompare(b[0]))
    .slice(0, opts.limit ?? 10)
    .map(([path, e]) => ({ path, commits: e.n, score: Math.round(e.s * 1000) / 1000 }));
}

/** The commits of `log` (`--format=%x00 --name-only`) as file lists. */
export function parseLog(log: string): string[][] {
  return log.split("\0").map((c) => c.split("\n").map((l) => l.trim()).filter(Boolean)).filter((c) => c.length > 0);
}

/**
 * Co-change partners of the file at `file` (absolute or cwd-relative), or
 * undefined when it is not in a git repository or git is unavailable. Two git
 * processes: the history of the file with every commit's full file list, and
 * the tracked files now.
 */
export async function cochangePartners(file: string, opts: CochangeOptions = {}): Promise<{ root: string; target: string; partners: CochangePartner[] } | undefined> {
  const timeout = opts.timeoutMs ?? 5000;
  try {
    // git names the top level by its real path; a symlinked checkout (macOS's
    // /var) or a Windows 8.3 short name (RUNNER~1) would not match. The native
    // realpath resolves both.
    const abs = realpathSync.native(resolve(file));
    const top = realpathSync.native((await run("git", ["-C", dirname(abs), "rev-parse", "--show-toplevel"], { timeout })).stdout.trim());
    if (!top) return undefined;
    const target = relative(top, abs).split("\\").join("/");
    const [log, files] = await Promise.all([
      run("git", ["-C", top, "log", "--no-merges", `-n${opts.maxCommits ?? 200}`, "--format=%x00", "--name-only", "--full-diff", "--", target],
        { timeout, maxBuffer: 64 * 1024 * 1024 }),
      run("git", ["-C", top, "ls-files", "-z"], { timeout, maxBuffer: 256 * 1024 * 1024 }),
    ]);
    const tracked = new Set(files.stdout.split("\0").filter(Boolean));
    return { root: top, target, partners: rankPartners(target, parseLog(log.stdout), tracked, opts) };
  } catch {
    return undefined;
  }
}

/**
 * Where a graph path is on disk, if it is here: an absolute path as it is, a
 * workspace-relative one under the current directory or its repository's top
 * level.
 */
export async function localFile(path: string | undefined, cwd = process.cwd()): Promise<string | undefined> {
  if (!path) return undefined;
  if (isAbsolute(path)) return existsSync(path) ? path : undefined;
  if (existsSync(join(cwd, path))) return join(cwd, path);
  try {
    const top = (await run("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 2000 })).stdout.trim();
    return top && existsSync(join(top, path)) ? join(top, path) : undefined;
  } catch {
    return undefined;
  }
}

/** `ix impact <file>`'s co-change answer: undefined when off, not a file here, or no history. */
export async function impactCochange(path: string | undefined, limit: number, env: NodeJS.ProcessEnv = process.env): Promise<CochangePartner[] | undefined> {
  if (env.IX_IMPACT_COCHANGE === "0") return undefined;
  const file = await localFile(path);
  if (!file) return undefined;
  const r = await cochangePartners(file, { limit });
  return r && r.partners.length > 0 ? r.partners : undefined;
}
