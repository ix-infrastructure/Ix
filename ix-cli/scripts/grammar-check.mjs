// Copyright 2026 Ix Infrastructure Inc.

// Checks that core-ingestion can load every tree-sitter grammar it depends on.
// build-core-ingestion.mjs runs this when CI is set.
//
// Most grammars are optionalDependencies. If one's install script fails, npm
// removes the package and still exits 0, so a build can pass without a parser
// that users need. This turns that into a build failure. Local builds skip the
// check: optional grammars may be missing there, and `ix doctor` reports them.

import { readFileSync } from 'node:fs';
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

const KOTLIN = 'class GrammarCheck {\n  fun run(): Int = 1\n}\n';

/** Loading a grammar is not parsing with it, so one always-compiled grammar parses a file too. */
function kotlinProblems(parseFile) {
  let names;
  try {
    names = (parseFile('GrammarCheck.kt', KOTLIN)?.entities ?? []).map((entity) => entity.name);
  } catch (err) {
    return [`parsing a Kotlin file failed: ${err instanceof Error ? err.message : String(err)}`];
  }
  return ['GrammarCheck', 'run']
    .filter((name) => !names.includes(name))
    .map((name) => `parsing a Kotlin file did not find \`${name}\``);
}

/**
 * Checks the built core-ingestion in `dir`. Returns how many of its grammars
 * loaded, how many package.json lists, and what is wrong (empty when all is well).
 */
export async function checkGrammars(dir) {
  const packages = grammarPackages(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')));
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
    problems: [...grammarProblems(status, packages), ...kotlinProblems(core.parseFile)],
  };
}

/** The message for a failed check. */
export function failureMessage({ loaded, total, problems }) {
  return [
    `core-ingestion grammar check failed (${loaded} of ${total} grammars loaded):`,
    ...problems.map((problem) => `  - ${problem}`),
    '',
    'npm removes an optional grammar whose install script fails and still exits 0.',
    'If this job restored core-ingestion/node_modules from a cache, the cached copy may be missing',
    'the grammar. Rerunning restores the same copy, so delete that cache entry first.',
    'For the install error, run `npm ci --loglevel=verbose` in core-ingestion.',
  ].join('\n');
}
