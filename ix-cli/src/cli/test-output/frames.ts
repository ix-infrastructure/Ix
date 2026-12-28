// Copyright 2026 Ix Infrastructure Inc.

/**
 * Stack frames in test output, and whether each points into the project or
 * into a library, the runtime or the runner itself. Only the project's frames
 * say where to look; the rest is noise the agent pays for.
 */

/** A frame: how many lines it takes, and the file or qualified name it points at. */
export interface Frame {
  lines: number;
  /** A file path (`src/a.ts`, `/work/a.py`) or, for a JVM frame, the qualified method. */
  where: string;
  /** True when `where` is a JVM qualified name rather than a path. */
  jvm?: boolean;
}

// `at fn (path:1:2)`, `at path:1:2`, `at async fn (file:///path:1:2)`.
const JS_AT = /^\s*at (?:async )?(?:.*? \((.+?)(?::\d+){0,2}\)|(.+?)(?::\d+){1,2})\s*$/;
// vitest: ` ❯ fn path:1:2` or ` ❯ path:1:2`.
const VITEST_FRAME = /^\s*❯ (?:\S+ )?(\S+?)(?::\d+){1,2}\s*$/;
// node --test's TAP `stack: |-` lines: `fn (path:1:2)`, no `at`.
const TAP_FRAME = /^\s+(?:async )?[\w$.<>[\]\s]+ \(((?:.+?)(?::\d+){1,2}|<anonymous>|native|index \d+)\)\s*$/;
// Python traceback: `File "path", line 3, in fn`.
const PY_FILE = /^\s*File "(.+?)", line \d+/;
// JVM: `at pkg.Class.method(File.java:12)`, `at java.base/java.util.X.y(X.java:1)`.
const JVM_AT = /^\s*at ((?:[\w$-]+(?:\.[\w$-]+)*\/)?[\w$.<>]+)\((?:[^)]*)\)\s*$/;
// Go: `pkg.Func(...)` then `\t/path/file.go:12 +0x1f`.
const GO_FUNC = /^\S.*\)$|^created by /;
const GO_PATH = /^\t(\S+\.go):\d+/;
// Rust backtrace: `  4: crate::fn` then `             at ./src/lib.rs:3:9`.
const RUST_FN = /^\s+\d+: \S/;
const RUST_AT = /^\s+at (\S+?)(?::\d+){1,2}\s*$/;

const RUST_BACKTRACE = /^\s*stack backtrace:\s*$/i;

/** Whether `lines[i]` is under a `stack backtrace:` line, with only frames between. */
function inRustBacktrace(lines: readonly string[], i: number): boolean {
  let j = i - 1;
  while (j >= 0 && (RUST_FN.test(lines[j]) || RUST_AT.test(lines[j]))) j--;
  return j >= 0 && RUST_BACKTRACE.test(lines[j]);
}

const MAX_FRAME_LINE = 1000;

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** The frame starting at `lines[i]`, if one does. */
export function frameAt(lines: readonly string[], i: number): Frame | undefined {
  const line = lines[i];
  // No frame is this long, and the patterns below should not have to find out.
  if (line.length > MAX_FRAME_LINE) return undefined;
  let m = VITEST_FRAME.exec(line);
  if (m) return { lines: 1, where: m[1] };
  m = JVM_AT.exec(line);
  if (m && !line.includes("(/") && !line.includes(" (") && !/\.(?:[cm]?[jt]sx?)\b/.test(m[1])) {
    return { lines: 1, where: m[1], jvm: true };
  }
  m = JS_AT.exec(line);
  if (m) return { lines: 1, where: m[1] ?? m[2] };
  m = PY_FILE.exec(line);
  if (m) {
    // Python prints the source under the location, deeper than it: one line, and
    // since 3.11 a `~~~^^^` line marking the part that raised. Since 3.13 a
    // statement over several lines is printed whole, each line with its marks.
    const next = lines[i + 1];
    if (next === undefined || !/^\s{4,}\S/.test(next) || PY_FILE.test(next)) return { lines: 1, where: m[1] };
    const depth = indentOf(line);
    let end = i + 2;
    while (end < lines.length && lines[end].trim() !== "" && indentOf(lines[end]) > depth && !PY_FILE.test(lines[end])) end++;
    return { lines: end - i, where: m[1] };
  }
  if (RUST_FN.test(line)) {
    const at = lines[i + 1] === undefined ? null : RUST_AT.exec(lines[i + 1]);
    if (at) return { lines: 2, where: at[1] };
    // A numbered line elsewhere is part of a message (`  1: name is required`).
    if (inRustBacktrace(lines, i)) return { lines: 1, where: "<unknown>" };
  }
  m = GO_PATH.exec(line);
  if (m) return { lines: 1, where: m[1] };
  if (GO_FUNC.test(line) && lines[i + 1] !== undefined) {
    const path = GO_PATH.exec(lines[i + 1]);
    if (path) return { lines: 2, where: path[1] };
  }
  m = TAP_FRAME.exec(line);
  if (m) return { lines: 1, where: m[1] };
  return undefined;
}

const LIBRARY_PATH = [
  /(^|[\\/])node_modules[\\/]/,
  /^node:/,
  /^internal[\\/]/,
  /<anonymous>/,
  /^native$/,
  /^index \d+$/,
  /[\\/](site|dist)-packages[\\/]/,
  /^\/usr\/(local\/)?lib\//,
  /[\\/]lib[\\/]python\d/,
  /^<frozen /,
  /[\\/]go[\\/]src[\\/]/,
  /[\\/]pkg[\\/]mod[\\/]/,
  /^\/rustc\//,
  /[\\/]\.cargo[\\/]registry[\\/]/,
  /[\\/]\.rustup[\\/]/,
  /^<unknown>$/,
];

// Packages of the JDK, the test frameworks and the build tools.
const LIBRARY_JVM = /^(?:[\w.$-]+\/)?(?:java|javax|jdk|sun|com\.sun|org\.junit|junit|org\.opentest4j|org\.testng|org\.apache\.maven|org\.gradle|worker\.org\.gradle|kotlin|kotlinx|scala|org\.scalatest|munit|sbt|org\.hamcrest|org\.assertj|org\.mockito|net\.bytebuddy)\./;

/** True when `frame` points outside the project: a library, the runtime, the runner. */
export function isLibraryFrame(frame: Frame): boolean {
  if (frame.jvm) return LIBRARY_JVM.test(frame.where);
  return LIBRARY_PATH.some((re) => re.test(frame.where));
}

/**
 * True when `frame` points into the project at `root`: not a library frame,
 * and its path is relative or, when `root` is known, under it.
 */
export function isWorkspaceFrame(frame: Frame, root?: string): boolean {
  if (isLibraryFrame(frame)) return false;
  if (frame.jvm || !root) return true;
  let where = frame.where;
  if (where.startsWith("file://")) {
    try { where = decodeURIComponent(new URL(where).pathname); } catch { return false; }
  }
  const absolute = where.startsWith("/") || /^[A-Za-z]:[\\/]/.test(where);
  if (!absolute) return true;
  const base = root.replace(/[\\/]+$/, "");
  return where === base || where.startsWith(`${base}/`) || where.startsWith(`${base}\\`);
}
