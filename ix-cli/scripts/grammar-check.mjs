// Copyright 2026 Ix Infrastructure Inc.

// Checks that core-ingestion can load every tree-sitter grammar it depends on.
// build-core-ingestion.mjs runs this when CI is set.
//
// Most grammars are optionalDependencies. If one's install script fails, npm
// removes the package and still exits 0, so a build can pass without a parser
// that users need. This turns that into a build failure. Local builds skip the
// check: optional grammars may be missing there, and `ix doctor` reports them.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Whether CI is set (GitHub Actions sets `CI=true`); `false` and `0` count as unset. */
export function ciIsSet(env) {
  const value = (env.CI ?? '').trim().toLowerCase();
  return value !== '' && value !== 'false' && value !== '0';
}

/** The grammar packages a package.json lists, required and optional (not `tree-sitter` itself). */
export function grammarPackages(pkg) {
  return Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })
    .filter((name) => /^(@[^/]+\/)?tree-sitter-/.test(name))
    .sort();
}

const letters = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The package that provides a `grammarStatus()` entry. Statically imported
 * grammars do not name theirs, so it is found by language: `csharp` is
 * `tree-sitter-c-sharp`.
 */
function packageOf(entry, packages) {
  if (entry.package) return entry.package;
  return packages.find((name) => letters(name.replace(/^.*tree-sitter-/, '')) === letters(entry.language));
}

/**
 * What is wrong, one line each, given `grammarStatus()` and the packages
 * package.json lists. Both directions are compared, so taking a grammar out of
 * index.ts does not hide it.
 */
export function grammarProblems(status, packages) {
  const problems = [];
  const seen = new Set();
  for (const entry of status) {
    const name = packageOf(entry, packages);
    if (name) seen.add(name);
    if (!entry.loaded) {
      problems.push(`${name ?? entry.language} (${entry.language}) did not load: ${entry.reason ?? 'no reason given'}`);
    }
    if (!name || !packages.includes(name)) {
      problems.push(`${entry.language} uses ${name ?? 'an unknown package'}, which package.json does not list`);
    }
  }
  for (const name of packages) {
    if (!seen.has(name)) problems.push(`${name} is in package.json, but no language in grammarStatus() uses it`);
  }
  return problems;
}

/** Loading a grammar is not parsing with it, so two optional grammars each parse a file too. */
const SAMPLES = [
  { language: 'Kotlin', file: 'GrammarCheck.kt', source: 'class GrammarCheck {\n  fun run(): Int = 1\n}\n' },
  { language: 'Swift', file: 'GrammarCheck.swift', source: 'struct GrammarCheck {\n  func run() -> Int { return 1 }\n}\n' },
];

/** What went wrong parsing each sample: both must give `GrammarCheck` and `run`. */
export function parseProblems(parseFile) {
  return SAMPLES.flatMap(({ language, file, source }) => {
    let names;
    try {
      names = (parseFile(file, source)?.entities ?? []).map((entity) => entity.name);
    } catch (err) {
      return [`parsing a ${language} file failed: ${err instanceof Error ? err.message : String(err)}`];
    }
    return ['GrammarCheck', 'run']
      .filter((name) => !names.includes(name))
      .map((name) => `parsing a ${language} file did not find \`${name}\``);
  });
}

/**
 * Where npm writes its debug logs. This does not ask npm: every npm command
 * writes a log and deletes the oldest, which could be the one needed here.
 * `npm run` passes its non-default settings on as `npm_config_*`.
 */
export function npmLogsDir(env, platform = process.platform, home = homedir()) {
  const setting = (name) =>
    Object.entries(env).find(([key, value]) => value && key.toLowerCase() === `npm_config_${name}`)?.[1];
  const defaultCache = platform === 'win32' ? join(env.LOCALAPPDATA || home, 'npm-cache') : join(home, '.npm');
  return setting('logs_dir') ?? join(setting('cache') ?? defaultCache, '_logs');
}

const LOG_NAME = /^(\d{4}-\d\d-\d\d)T(\d\d)_(\d\d)_(\d\d)_(\d{3})Z-debug-0\.log$/;

/**
 * The lines of the npm log of the install that made `dir`/node_modules, or
 * undefined unless exactly one log matches. The folder can hold other installs'
 * logs (from a restored cache, say), so a recent log is not enough. npm writes
 * node_modules/.package-lock.json during the install, after the install
 * scripts, so that file's time must fall inside the log's.
 */
export function findInstallLog(dir, logsDir) {
  const installed = statSync(join(dir, 'node_modules', '.package-lock.json')).mtimeMs;
  const matches = [];
  for (const file of readdirSync(logsDir)) {
    const name = LOG_NAME.exec(file);
    if (!name) continue;
    const [, day, hour, minute, second, ms] = name;
    const started = Date.parse(`${day}T${hour}:${minute}:${second}.${ms}Z`);
    const path = join(logsDir, file);
    if (!(started <= installed && installed <= statSync(path).mtimeMs)) continue;
    const lines = readFileSync(path, 'utf8').split(/\r?\n/);
    const isInstall = lines.some((line) => /^\d+ verbose title npm (ci|install)$/.test(line));
    // ix-cli's install does not have tree-sitter.
    const isCoreIngestion = lines.some((line) => /^\d+ info run tree-sitter@\S+ install /.test(line));
    if (isInstall && isCoreIngestion) matches.push(lines);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

const EXIT_CODE = /^(-?\d{1,10}|null|undefined|'[A-Z][A-Z0-9_]{1,31}')$/;
const SIGNAL = /^(null|undefined|'SIG[A-Z0-9]{1,12}')$/;

/**
 * What an npm install log says about the tree-sitter packages. Every value is
 * checked before it is used, and no log line is copied, so nothing else in the
 * log (a path, a URL, a script's output, a secret) can be printed.
 */
export function describeInstallLog(lines, packages) {
  const known = new Set([...packages, 'tree-sitter', 'tree-sitter-cli']);
  const passed = new Set();
  const failed = new Set();
  const dropped = new Set();
  for (const line of lines) {
    const run = /^\d+ info run (\S+)@[^\s@]+ install \{ code: (.+), signal: (.+) \}$/.exec(line);
    if (run && known.has(run[1])) {
      const [, name, code, signal] = run;
      if (code === '0') {
        passed.add(name);
      } else {
        const shownCode = EXIT_CODE.test(code) ? code : 'unreadable';
        const shownSignal = SIGNAL.test(signal) ? signal : 'unreadable';
        failed.add(`${name}: install script failed (code ${shownCode}, signal ${shownSignal})`);
      }
    }
    const drop = /^\d+ verbose reify failed optional dependency (.+)$/.exec(line);
    if (drop) {
      const name = drop[1].replaceAll('\\', '/').split('node_modules/').pop();
      if (known.has(name)) dropped.add(name);
    }
  }
  const list = (names) => [...names].sort().join(', ');
  const report = [...failed].sort();
  // npm logs every package it drops, not only the one that failed, so their
  // order says nothing about the cause. A script's exit code does.
  if (dropped.size > 0) report.push(`npm dropped: ${list(dropped)}`);
  if (failed.size === 0) report.push('no install script is logged as failing, so the log does not show why a grammar is missing');
  if (passed.size > 0) report.push(`install scripts that exited 0: ${list(passed)}`);
  return report;
}

const NO_LOG = 'no npm log clearly matches this install';

/** Extra detail for a failed check. It never throws, so it cannot change the check's result. */
export function installDetails(dir, packages, env = process.env) {
  try {
    const lines = findInstallLog(dir, npmLogsDir(env));
    return lines ? describeInstallLog(lines, packages) : [NO_LOG];
  } catch {
    return [NO_LOG];
  }
}

/**
 * Checks the built core-ingestion in `dir`. Returns how many of its grammars
 * loaded, how many package.json lists, and what is wrong (empty when all is
 * well). When something is wrong, `install` says what npm logged.
 */
export async function checkGrammars(dir) {
  const packages = grammarPackages(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')));
  const result = await runChecks(dir, packages);
  return result.problems.length > 0 ? { ...result, install: installDetails(dir, packages) } : result;
}

async function runChecks(dir, packages) {
  let core;
  try {
    core = await import(pathToFileURL(join(dir, 'dist', 'index.js')).href);
  } catch (err) {
    // A required grammar is imported statically, so a broken one lands here.
    const message = err instanceof Error ? err.message : String(err);
    return { loaded: 0, total: packages.length, problems: [`core-ingestion did not load: ${message}`] };
  }
  const status = core.grammarStatus();
  return {
    loaded: status.filter((entry) => entry.loaded).length,
    total: packages.length,
    problems: [...grammarProblems(status, packages), ...parseProblems(core.parseFile)],
  };
}

/** The message for a failed check. */
export function failureMessage({ loaded, total, problems, install = [NO_LOG] }) {
  return [
    `core-ingestion grammar check failed (${loaded} of ${total} grammars loaded):`,
    ...problems.map((problem) => `  - ${problem}`),
    '',
    'From npm\'s log of the install:',
    ...install.map((detail) => `  - ${detail}`),
    '',
    'npm removes an optional grammar whose install script fails and still exits 0.',
    'If this job restored core-ingestion/node_modules from a cache, the cached copy may be missing',
    'the grammar. Rerunning restores the same copy, so delete that cache entry first.',
    'For the install error, run `npm ci --loglevel=verbose` in core-ingestion.',
  ].join('\n');
}
