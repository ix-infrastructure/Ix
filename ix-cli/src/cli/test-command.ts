// Copyright 2026 Ix Infrastructure Inc.

import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The command that runs a test file, read from the project's own runner
 * configuration -- a suggestion only. Nothing here runs anything: only known
 * configuration files inside the workspace are read, each size-bounded, and a
 * setup that is unknown, unsafe to restate or malformed gets no command.
 *
 * Used by the post-edit hook's "Tests that reach this:" line and by
 * `ix around --tests`.
 */

/** A test file to run, workspace-relative; `name` narrows it to one test where the runner allows. */
export interface TestTarget {
  path: string;
  name?: string;
  /** `file` means the whole file even when a name is given. */
  kind?: string;
}

type Runner = "vitest" | "jest" | "mocha" | "node" | "pytest" | "go" | "mvn" | "gradle" | "sbt" | "cargo";

/** One test run: a runner in a directory, over one or more targets. */
export interface TestRun {
  /** Absolute directory the command runs in. */
  dir: string;
  runner: Runner;
  /** The executable, where it varies (`./gradlew`, `gradle`). */
  exe?: string;
  items: Array<{ target: string; name?: string }>;
}

/** Config files larger than this are not read. */
const MAX_CONFIG_BYTES = 256 * 1024;
const JS_TEST = /\.[cm]?[jt]sx?$/;
const JVM_TEST = /\.(java|kt|kts|scala|groovy)$/;

/** POSIX shell quoting, only when the word needs it. */
export function shellQuote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'"'"'`)}'`;
}

// The native realpath, as the hook's roots use (`canonicalPath`): on Windows it
// expands 8.3 short names (RUNNER~1), so two spellings of one directory compare.
const realpath = (p: string): string => fs.realpathSync.native(p);

function canonical(p: string): string {
  try { return realpath(p); } catch { return path.resolve(p); }
}

function inside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * A file's text when it is a regular file inside `root` (links resolved) and
 * no larger than the bound; undefined otherwise.
 */
function readBounded(root: string, file: string): string | undefined {
  try {
    const real = realpath(file);
    if (!inside(root, real)) return undefined;
    const fd = fs.openSync(real, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return undefined;
      return fs.readFileSync(fd, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function exists(root: string, file: string): boolean {
  try {
    return inside(root, realpath(file));
  } catch {
    return false;
  }
}

/** The directories from the test's own up to the root, nearest first. */
function upward(root: string, from: string): string[] {
  const out: string[] = [];
  let dir = from;
  for (;;) {
    out.push(dir);
    if (dir === root) return out;
    const parent = path.dirname(dir);
    if (parent === dir || !inside(root, parent)) return out;
    dir = parent;
  }
}

const posixRel = (from: string, to: string): string => path.relative(from, to).split(path.sep).join("/");

/**
 * The runner a package.json test script names, when the script is plain
 * enough to restate: one command, no chaining or redirection, no watch or
 * coverage mode. `test` first, then `test:unit`.
 */
function jsRunner(pkgText: string): Runner | undefined {
  let scripts: Record<string, unknown>;
  try {
    const parsed = JSON.parse(pkgText) as { scripts?: Record<string, unknown> };
    scripts = parsed && typeof parsed === "object" && parsed.scripts && typeof parsed.scripts === "object" ? parsed.scripts : {};
  } catch {
    return undefined;
  }
  for (const key of ["test", "test:unit"]) {
    const script = scripts[key];
    if (typeof script !== "string") continue;
    if (/[;&|<>`$\n]/.test(script) || /\b(watch|coverage)\b/.test(script)) continue;
    if (/\bvitest\b/.test(script)) return "vitest";
    if (/\bjest\b/.test(script)) return "jest";
    if (/\bmocha\b/.test(script)) return "mocha";
    if (/\bnode\s+(?:[^\s]+\s+)*--test\b/.test(script)) return "node";
  }
  return undefined;
}

function pytestConfigured(root: string, dir: string): boolean {
  if (exists(root, path.join(dir, "pytest.ini"))) return true;
  if (/^\s*\[tool\.pytest(\.ini_options)?\]/m.test(readBounded(root, path.join(dir, "pyproject.toml")) ?? "")) return true;
  if (/^\s*\[tool:pytest\]/m.test(readBounded(root, path.join(dir, "setup.cfg")) ?? "")) return true;
  return /^\s*\[pytest\]/m.test(readBounded(root, path.join(dir, "tox.ini")) ?? "");
}

/** The JVM class a test file declares, package included. */
function jvmClass(root: string, abs: string): string | undefined {
  const cls = path.basename(abs).replace(/\.[^.]+$/, "");
  if (!/^\w+$/.test(cls)) return undefined;
  const source = readBounded(root, abs);
  if (source === undefined) return undefined;
  const pkg = /^\s*package\s+([\w.]+)/m.exec(source)?.[1];
  return pkg ? `${pkg}.${cls}` : cls;
}

/** The last segment of a qualified name: `Suite.test_x` -> `test_x`, `mod::case` -> `case`. */
function lastSegment(name: string): string {
  return name.split(/::|\.|#/).filter(Boolean).pop() ?? name;
}

/**
 * Where and how a test file runs, or undefined when the setup is unknown.
 * The nearest package (package.json, go.mod, a build file) is the runner
 * boundary: a nested package with no usable test script gets no command
 * rather than its parent's.
 */
export function testRunFor(root: string, test: TestTarget): TestRun | undefined {
  if (!test.path) return undefined;
  const realRoot = canonical(root);
  const abs = path.resolve(realRoot, test.path);
  if (!inside(realRoot, abs) || abs === realRoot) return undefined;
  const name = test.kind === "file" ? undefined : test.name?.trim() || undefined;
  const dirs = upward(realRoot, path.dirname(abs));

  if (JS_TEST.test(abs)) {
    for (const dir of dirs) {
      const pkg = readBounded(realRoot, path.join(dir, "package.json"));
      if (pkg === undefined) continue;
      const runner = jsRunner(pkg);
      if (!runner) return undefined;
      return { dir, runner, items: [{ target: posixRel(dir, abs), name: runner === "vitest" || runner === "jest" ? name : undefined }] };
    }
    return undefined;
  }

  if (abs.endsWith(".py")) {
    let conftest = false;
    for (const dir of dirs) {
      if (pytestConfigured(realRoot, dir)) return pytestRun(realRoot, dir, abs, name);
      conftest ||= exists(realRoot, path.join(dir, "conftest.py"));
    }
    return conftest ? pytestRun(realRoot, realRoot, abs, name) : undefined;
  }

  if (abs.endsWith("_test.go")) {
    for (const dir of dirs) {
      if (!exists(realRoot, path.join(dir, "go.mod"))) continue;
      const pkg = posixRel(dir, path.dirname(abs));
      const goName = name && /^Test\w*$/.test(lastSegment(name)) ? lastSegment(name) : undefined;
      return { dir, runner: "go", items: [{ target: pkg ? `./${pkg}` : "./", name: goName }] };
    }
    return undefined;
  }

  if (JVM_TEST.test(abs)) {
    for (const dir of dirs) {
      const maven = exists(realRoot, path.join(dir, "pom.xml"));
      const gradle = exists(realRoot, path.join(dir, "build.gradle")) || exists(realRoot, path.join(dir, "build.gradle.kts"));
      const sbt = exists(realRoot, path.join(dir, "build.sbt"));
      if (!maven && !gradle && !sbt) continue;
      const fqcn = jvmClass(realRoot, abs);
      if (!fqcn) return undefined;
      const method = name && /^\w+$/.test(lastSegment(name)) && lastSegment(name) !== fqcn.split(".").pop() ? lastSegment(name) : undefined;
      if (maven) return { dir, runner: "mvn", items: [{ target: fqcn.split(".").pop()!, name: method }] };
      if (gradle) {
        const wrapperDir = dirs.slice(dirs.indexOf(dir)).find((d) => exists(realRoot, path.join(d, "gradlew")));
        const exe = wrapperDir === undefined ? "gradle" : `${posixRel(dir, wrapperDir) || "."}/gradlew`;
        return { dir, runner: "gradle", exe, items: [{ target: fqcn, name: method }] };
      }
      return { dir, runner: "sbt", items: [{ target: fqcn }] };
    }
    return undefined;
  }

  if (abs.endsWith(".rs")) {
    const rustName = name && /^\w+$/.test(lastSegment(name)) ? lastSegment(name) : undefined;
    if (!rustName) return undefined;
    for (const dir of dirs) {
      if (exists(realRoot, path.join(dir, "Cargo.toml"))) return { dir, runner: "cargo", items: [{ target: rustName }] };
    }
    return undefined;
  }
  return undefined;
}

// `if`, `try`, `with`: a block that ends a class at its own indent. The `:` or
// open bracket keeps prose in a docstring (`for example`) from reading as one.
const PY_BLOCK = /^([ \t]*)(?:if|elif|else|try|except|finally|for|while|with)\b.*[:([{\\]/;

/**
 * The node id under its file of the test function `name`: `test_x`, or
 * `TestCart::test_x` in a class. Undefined when the file declares it more than
 * once, so the whole file runs instead of a guess at which one was meant.
 */
function pytestNodeName(text: string, name: string): string | undefined {
  const found: string[] = [];
  let scopes: Array<{ indent: number; name: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^([ \t]*)(?:class|(?:async[ \t]+)?(def))[ \t]+(\w+)/.exec(line);
    const block = m ? null : PY_BLOCK.exec(line);
    if (!m && !block) continue;
    const indent = (m ?? block)![1].length;
    scopes = scopes.filter((s) => s.indent < indent);
    if (!m) continue;
    if (m[2] && m[3] === name) found.push([...scopes.map((s) => s.name), name].join("::"));
    scopes.push({ indent, name: m[3] });
  }
  return found.length > 1 ? undefined : found[0] ?? name;
}

function pytestRun(root: string, dir: string, abs: string, name: string | undefined): TestRun {
  let testName: string | undefined;
  if (name && /^[A-Za-z_][\w.]*$/.test(name) && /^test/i.test(lastSegment(name))) {
    // The graph names a method without its class.
    testName = name.includes(".") ? name.replace(/\./g, "::") : pytestNodeName(readBounded(root, abs) ?? "", name);
  }
  return { dir, runner: "pytest", items: [{ target: posixRel(dir, abs), name: testName }] };
}

/** Runs that can share one command: same runner, same directory (a cargo filter takes one name). */
function mergeKey(run: TestRun): string {
  return [run.dir, run.runner, run.exe ?? "", run.runner === "cargo" ? run.items[0]?.target : ""].join("\0");
}

/** The runs, those with the same runner and directory merged into one, in first-seen order. */
export function mergeRuns(runs: TestRun[]): TestRun[] {
  const out = new Map<string, TestRun>();
  for (const run of runs) {
    const key = mergeKey(run);
    const prev = out.get(key);
    if (!prev) { out.set(key, { ...run, items: [...run.items] }); continue; }
    for (const item of run.items) {
      if (!prev.items.some((i) => i.target === item.target && i.name === item.name)) prev.items.push(item);
    }
  }
  return [...out.values()];
}

/** The one name every item shares, or undefined. */
function sharedName(items: TestRun["items"]): string | undefined {
  const names = new Set(items.map((i) => i.name));
  return names.size === 1 ? items[0].name : undefined;
}

const unique = (xs: string[]): string[] => [...new Set(xs)];

function commandBody(run: TestRun): string | undefined {
  const q = shellQuote;
  const files = unique(run.items.map((i) => i.target)).map(q).join(" ");
  switch (run.runner) {
    case "vitest":
    case "jest": {
      const name = sharedName(run.items);
      const head = run.runner === "vitest" ? "npx vitest run" : "npx jest";
      return `${head} ${files}${name ? ` -t ${q(name)}` : ""}`;
    }
    case "mocha": return `npx mocha ${files}`;
    case "node": return `node --test ${files}`;
    case "pytest":
      return `python -m pytest ${unique(run.items.map((i) => (i.name ? `${i.target}::${i.name}` : i.target))).map(q).join(" ")} -q`;
    case "go": {
      const names = run.items.every((i) => i.name) ? unique(run.items.map((i) => i.name!)) : [];
      const pattern = names.length === 1 ? `^${names[0]}$` : names.length > 1 ? `^(${names.join("|")})$` : undefined;
      return `go test ${files}${pattern ? ` -run ${q(pattern)}` : ""}`;
    }
    case "mvn":
      return `mvn -q test -Dtest=${q(unique(run.items.map((i) => (i.name ? `${i.target}#${i.name}` : i.target))).join(","))}`;
    case "gradle":
      return `${run.exe ?? "gradle"} test ${unique(run.items.map((i) => (i.name ? `${i.target}.${i.name}` : i.target))).map((t) => `--tests ${q(t)}`).join(" ")}`;
    case "sbt": return `sbt ${q(`testOnly ${files}`)}`;
    case "cargo": return `cargo test ${q(run.items[0].target)}`;
    default: return undefined;
  }
}

/** The run as a shell command, from `from` (a `cd` first when the run's directory is another). */
export function renderRun(run: TestRun, from: string): string | undefined {
  const body = commandBody(run);
  if (!body) return undefined;
  const rel = posixRel(canonical(from), run.dir);
  return rel ? `cd ${shellQuote(rel)} && ${body}` : body;
}

/**
 * The command that runs `test` (workspace-relative under `root`), from the
 * root, or undefined for an unknown or unsafe setup. Never executes anything.
 */
export function inferTestCommand(root: string, test: TestTarget): string | undefined {
  const run = testRunFor(root, test);
  return run ? renderRun(run, root) : undefined;
}
