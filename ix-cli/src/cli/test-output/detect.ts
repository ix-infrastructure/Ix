// Copyright 2026 Ix Infrastructure Inc.

/**
 * Which test runner a shell command runs, read from the command text alone:
 * no files, no processes. `ix hook claude-test-output` asks this of every Bash
 * call, and nearly every answer is "not a test run", so it is one tokenizer
 * pass and a few comparisons.
 *
 * Only the command that leads the line counts, after any `cd <dir> &&`
 * steps, environment assignments and the wrappers that only start a runner
 * (`npx`, `python -m`, `./gradlew`, ...): `npm run build && npx vitest run`
 * leads with a build, and its output is a build's as much as a test run's.
 */

export type TestRunner =
  | "vitest" | "jest" | "mocha" | "node-test" | "pytest" | "go" | "cargo"
  | "maven" | "gradle" | "sbt"
  /** `npm test`, `pnpm run test:unit`, ...: the runner is whatever the script runs. */
  | "script";

const OPERATORS = new Set(["&&", "||", ";", "|", "&", "|&", "\n"]);

/**
 * The command's words, with quotes removed, and its control operators as
 * words of their own. Enough of the shell for reading what runs first;
 * substitutions and redirections are left as words.
 */
export function shellWords(command: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  const flush = () => { if (inWord) words.push(cur); cur = ""; inWord = false; };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end < 0 ? command.length : end;
      cur += command.slice(i + 1, stop);
      inWord = true;
      i = stop;
    } else if (ch === "\"") {
      inWord = true;
      for (i++; i < command.length && command[i] !== "\""; i++) {
        if (command[i] === "\\" && i + 1 < command.length && "\"\\$`".includes(command[i + 1])) i++;
        cur += command[i];
      }
    } else if (ch === "\\" && i + 1 < command.length) {
      if (command[i + 1] !== "\n") { cur += command[i + 1]; inWord = true; }
      i++;
    } else if (ch === "\n" || ch === ";") {
      flush();
      words.push(ch);
    } else if (ch === "&" || ch === "|") {
      flush();
      const two = command.slice(i, i + 2);
      if (two === "&&" || two === "||" || two === "|&") { words.push(two); i++; }
      else words.push(ch);
    } else if (ch === " " || ch === "\t") {
      flush();
    } else if (ch === "#" && !inWord) {
      const nl = command.indexOf("\n", i);
      i = nl < 0 ? command.length : nl - 1;
    } else {
      cur += ch;
      inWord = true;
    }
  }
  flush();
  return words;
}

/** The words of each simple command in `command`, in order. */
function segments(command: string): string[][] {
  const out: string[][] = [[]];
  for (const w of shellWords(command)) {
    if (OPERATORS.has(w)) out.push([]);
    else out[out.length - 1].push(w);
  }
  return out.filter((s) => s.length > 0);
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** `words` without the prefixes that only set up or start the real program. */
function unwrap(words: string[]): string[] {
  let w = words;
  for (let guard = 0; guard < 8 && w.length > 0; guard++) {
    const head = w[0];
    if (ASSIGNMENT.test(head)) { w = w.slice(1); continue; }
    if (head === "env" || head === "command" || head === "exec" || head === "time" || head === "nice") {
      w = w.slice(1);
      while (w.length > 0 && w[0].startsWith("-")) w = w.slice(1);
      continue;
    }
    if (head === "npx" || head === "bunx" || head === "pnpx") {
      w = w.slice(1);
      while (w.length > 0 && w[0].startsWith("-")) w = w.slice(1);
      continue;
    }
    if ((head === "pnpm" || head === "yarn" || head === "bun") && (w[1] === "exec" || w[1] === "dlx" || w[1] === "x")) {
      w = w.slice(2);
      continue;
    }
    if ((head === "uv" || head === "poetry" || head === "pipenv" || head === "hatch") && w[1] === "run") {
      w = w.slice(2);
      continue;
    }
    if (/^python(\d+(\.\d+)?)?$/.test(baseName(head)) && w[1] === "-m" && w[2] !== undefined) {
      w = w.slice(2);
      continue;
    }
    break;
  }
  return w;
}

function baseName(word: string): string {
  const slash = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
  return slash >= 0 ? word.slice(slash + 1) : word;
}

const MAVEN_TEST_GOALS = /^(test|verify|integration-test|surefire:test|failsafe:integration-test)$/;
const GRADLE_TEST_TASK = /(^|:)(test\w*|check)$/;
const SBT_TEST_TASK = /^(test|testOnly|testQuick|[\w-]+\/(test|testOnly|testQuick))(\s|$)/;

// Arguments that make a runner print a listing or its help instead of running tests.
const NOT_A_RUN = /^(--help|-h|--version|--collect-only|--co|--list|--listTests|-list(=.*)?)$/;

/** The runner `command` leads with, or undefined when it is not a test run. */
export function testRunner(command: string): TestRunner | undefined {
  const segs = segments(command);
  let i = 0;
  while (i < segs.length && (segs[i][0] === "cd" || segs[i][0] === "pushd")) i++;
  if (i >= segs.length) return undefined;
  const w = unwrap(segs[i]);
  if (w.length === 0) return undefined;
  const prog = baseName(w[0]).replace(/\.(cmd|exe|bat)$/i, "");
  const args = w.slice(1);
  if (args.some((a) => NOT_A_RUN.test(a))) return undefined;
  switch (prog) {
    case "vitest": return args[0] === "list" ? undefined : "vitest";
    case "jest": return "jest";
    case "mocha": return "mocha";
    case "pytest": case "py.test": return "pytest";
    case "node": case "bun": case "deno":
      if (prog === "node" && args.some((a) => a === "--test" || a.startsWith("--test="))) return "node-test";
      if (prog !== "node" && args[0] === "test") return "script";
      break;
    case "go": return args[0] === "test" ? "go" : undefined;
    case "cargo": return args[0] === "test" || (args[0] === "nextest" && args[1] !== "list") ? "cargo" : undefined;
    case "mvn": case "mvnw":
      return args.some((a) => MAVEN_TEST_GOALS.test(a)) ? "maven" : undefined;
    case "gradle": case "gradlew":
      return args.some((a) => !a.startsWith("-") && GRADLE_TEST_TASK.test(a)) ? "gradle" : undefined;
    case "sbt":
      return args.some((a) => SBT_TEST_TASK.test(a)) ? "sbt" : undefined;
    case "npm":
      if (args[0] === "test" || args[0] === "t" || args[0] === "tst") return "script";
      if ((args[0] === "run" || args[0] === "run-script") && args[1]?.startsWith("test")) return "script";
      break;
    case "pnpm": case "yarn":
      if (args[0]?.startsWith("test")) return "script";
      if (args[0] === "run" && args[1]?.startsWith("test")) return "script";
      break;
  }
  return undefined;
}
