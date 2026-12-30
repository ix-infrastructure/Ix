#!/usr/bin/env node
// Copyright 2026 Ix Infrastructure Inc.

/**
 * Runtime installer for the Ix skill. This file and skills/ix are shipped in
 * release archives and the Homebrew prefix, so `ix install` does not depend on
 * a source checkout, Bash, or Git Bash on Windows.
 *
 * The harness registry remains the single existing registry, packaged beside
 * this module as runtime/skill-harnesses.mjs. The source-checkout path under
 * scripts/ is only a compatibility entry point. This installer uses the
 * registry's PATH/config-directory probes and does not introduce another table.
 */

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { probePresent, readHarnesses, runToolscanOnce } from "./skill-harnesses.mjs";

const home = process.env.HOME || homedir();
const runtimeDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = dirname(runtimeDir);

function findSkillSource() {
  const candidates = [join(packageRoot, "skills", "ix"), join(packageRoot, "..", "skills", "ix")];
  return candidates.find((candidate) => existsSync(join(candidate, "SKILL.md"))) ?? null;
}

function expandHome(value) {
  if (value === "~") return home;
  return value.startsWith("~/") ? join(home, value.slice(2)) : value;
}

function posixPath(value) {
  return value.split(sep).join("/");
}

function pathEntry(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

function assertNoSymlinkComponents(path) {
  const absolute = resolve(path);
  const { root } = parse(absolute);
  let current = root;
  for (const component of absolute.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, component);
    const entry = pathEntry(current);
    // macOS reaches every TMPDIR through the system symlinks /var and /tmp,
    // which are part of the platform rather than an attack on the destination.
    if (entry?.isSymbolicLink() && current !== "/var" && current !== "/tmp") {
      throw new Error(`refusing to write through a symlinked destination component: ${current}`);
    }
  }
}

function assertNotSymlink(path) {
  const entry = pathEntry(path);
  if (entry?.isSymbolicLink()) {
    throw new Error(`refusing to write through a symlinked destination component: ${path}`);
  }
}

// A harness may legitimately manage its skills directory through a symlink that
// stays inside the user's home (for example a relocated skills root). Refuse
// only when a symlinked component resolves outside the home root, so a link
// cannot redirect the install into an unrelated directory.
function assertDestinationSymlinkStaysInsideRoot(parent, homeRoot) {
  const homePath = resolve(homeRoot);
  const parentPath = resolve(parent);
  const relativePath = relative(homePath, parentPath);
  if (relativePath === "" || relativePath.startsWith(`..${sep}`) || relativePath === ".." || isAbsolute(relativePath)) {
    return;
  }
  const components = relativePath.split(sep).filter(Boolean);
  let cursor = homePath;
  let symlinkComponent = null;
  for (const component of components) {
    cursor = join(cursor, component);
    const entry = pathEntry(cursor);
    if (entry?.isSymbolicLink()) {
      symlinkComponent = cursor;
      break;
    }
  }
  if (!symlinkComponent) return;
  let realHome;
  let realParent;
  try {
    realHome = realpathSync(homePath);
    realParent = realpathSync(parentPath);
  } catch {
    return;
  }
  const realRelative = relative(realHome, realParent);
  if (realRelative === "" || realRelative === ".." || realRelative.startsWith(`..${sep}`) || isAbsolute(realRelative)) {
    throw new Error(`refusing to write through a symlinked destination component: ${symlinkComponent}`);
  }
}

function assertNoSymlinkTree(path) {
  const entry = pathEntry(path);
  if (!entry || entry.isSymbolicLink()) {
    throw new Error(`refusing to use a missing or symlinked skill tree entry: ${path}`);
  }
  if (entry.isDirectory()) {
    for (const name of readdirSync(path)) assertNoSymlinkTree(join(path, name));
  } else if (!entry.isFile()) {
    throw new Error(`refusing to use a special file in the skill tree: ${path}`);
  }
}

function assertOwnedDirectory(path) {
  if (process.platform === "win32" || typeof process.getuid !== "function") return;
  const entry = statSync(path);
  if (entry.uid !== process.getuid()) {
    throw new Error(`refusing to write to a skill destination directory not owned by the current user: ${path}`);
  }
  if ((entry.mode & 0o022) !== 0) {
    throw new Error(`refusing to write to a group/world-writable skill destination directory: ${path}`);
  }
}

function assertOwnedDirectoryChain(path, homeRoot) {
  if (process.platform === "win32" || typeof process.getuid !== "function") return;
  const homePath = resolve(homeRoot);
  let current = resolve(path);
  const relativePath = relative(homePath, current);
  const insideHome = relativePath === "" || (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !relativePath.startsWith(sep));
  if (!insideHome) {
    assertOwnedDirectory(current);
    return;
  }
  while (true) {
    assertOwnedDirectory(current);
    if (current === homePath) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function isIxSkill(path) {
  const entry = pathEntry(path);
  if (!entry || entry.isSymbolicLink() || !entry.isDirectory()) return false;
  try {
    const skillFile = pathEntry(join(path, "SKILL.md"));
    if (!skillFile || skillFile.isSymbolicLink() || !skillFile.isFile()) return false;
    const content = readFileSync(join(path, "SKILL.md"), "utf8");
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
    if (!frontmatter || !/^name:\s*ix\s*$/m.test(frontmatter)) return false;
    const metadata = /^metadata:\s*\r?\n((?:[ \t]+[^\r\n]*(?:\r?\n|$))*)/m.exec(frontmatter)?.[1];
    return !!metadata && /^  source:\s*https:\/\/github\.com\/ix-infrastructure\/Ix\s*$/m.test(metadata);
  } catch {
    return false;
  }
}

function usage() {
  const ids = readHarnesses().map((row) => row.id).join(" ");
  return [
    "Usage: ix install [options] [harness-ids...]",
    "  --force     overwrite a same-name foreign skill",
    "  --dry-run   show the targets, write nothing",
    "  --json      machine-readable report (same shape as ix mcp install)",
    "  --help      this message",
    `Valid harness ids: ${ids}`,
  ].join("\n");
}

function parseArgs(argv) {
  const options = { force: false, dryRun: false, json: false, ids: [] };
  for (const arg of argv) {
    switch (arg) {
      case "--force":
        options.force = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`);
        options.ids.push(arg);
    }
  }
  return options;
}

function writeHuman(message, json) {
  if (!json) process.stdout.write(`${message}\n`);
}

function installSkill(source, destination) {
  const parent = dirname(destination);
  assertNoSymlinkComponents(source);
  assertNoSymlinkTree(source);
  // A symlinked harness skills directory (for example ~/.claude/skills that the
  // harness itself manages) is a valid existing configuration. The owner check
  // follows the link and checks the directory it resolves to.
  mkdirSync(parent, { recursive: true });
  assertDestinationSymlinkStaysInsideRoot(parent, home);
  assertOwnedDirectoryChain(parent, home);

  // Stage beside the destination so the final rename stays on one filesystem.
  // If replacing an existing Ix skill fails, restore the previous directory.
  const stageRoot = mkdtempSync(join(parent, ".ix-skill-install-"));
  const staged = join(stageRoot, "ix");
  const backup = join(stageRoot, "previous");
  let backedUp = false;
  let preserveStageRoot = false;
  let primaryError = null;
  try {
    assertNotSymlink(stageRoot);
    assertNotSymlink(destination);
    cpSync(source, staged, { recursive: true, dereference: false, force: true });
    assertNoSymlinkTree(staged);
    assertNotSymlink(destination);
    if (pathEntry(destination)) {
      assertNoSymlinkTree(destination);
      renameSync(destination, backup);
      backedUp = true;
    }
    try {
      renameSync(staged, destination);
    } catch (error) {
      if (backedUp) {
        try {
          assertNotSymlink(stageRoot);
          assertNoSymlinkTree(backup);
          assertNotSymlink(destination);
          renameSync(backup, destination);
          backedUp = false;
        } catch (restoreError) {
          preserveStageRoot = true;
          error.message += `; previous skill is preserved at ${backup} (restore failed: ${restoreError.message})`;
        }
      }
      throw error;
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    if (!preserveStageRoot) {
      try {
        assertNotSymlink(stageRoot);
        assertNoSymlinkTree(stageRoot);
        rmSync(stageRoot, { recursive: true, force: true });
      } catch (cleanupError) {
        preserveStageRoot = true;
        const message = `skill staging/backup cleanup was refused; preserved at ${stageRoot}: ${cleanupError.message}`;
        if (primaryError) primaryError.message += `; ${message}`;
        else process.stderr.write(`warning: ${message}\n`);
      }
    }
  }
}

function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n       try: ix install --help\n`);
    return 1;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  // Keep config-directory presence checks and install destinations anchored to
  // the same home when a caller explicitly overrides HOME.
  if (!process.env.HARNESS_HOME) process.env.HARNESS_HOME = home;

  const source = findSkillSource();
  if (!source) {
    process.stderr.write(
      `error: bundled Ix skill assets are missing beside ${packageRoot}; reinstall Ix from an official package\n`,
    );
    return 1;
  }

  const rows = readHarnesses();
  if (rows.length === 0) {
    process.stderr.write("error: harness registry produced no entries\n");
    return 1;
  }

  const known = new Set(rows.map((row) => row.id));
  const unknown = options.ids.find((id) => !known.has(id));
  if (unknown) {
    process.stderr.write(`error: unknown harness id '${unknown}'\n`);
    process.stderr.write(`       valid ids: ${[...known].join(" ")}\n`);
    return 1;
  }

  const selected = options.ids.length > 0 ? new Set(options.ids) : null;
  // Preserve the existing opt-in discovery seam without adding a Toolscan
  // dependency: runToolscanOnce returns null unless TOOLSCAN_PATH is explicit.
  const toolscanNames = runToolscanOnce();
  const decisions = [];
  let installed = 0;
  let conflicts = 0;

  for (const row of rows) {
    if (selected && !selected.has(row.id)) continue;
    const probe = probePresent(row, { toolscanNames });
    const destination = join(expandHome(row.skill), "ix");
    if (!probe.present) {
      writeHuman(
        row.bin
          ? `skip: ${row.id} — no ${row.bin} CLI or config at ${posixPath(expandHome(row.cfg))}`
          : `skip: ${row.id} — no config at ${posixPath(expandHome(row.cfg))}`,
        options.json,
      );
      decisions.push({ id: row.id, action: "skip", dest: null, detectedVia: probe.via });
      continue;
    }

    try {
      assertNotSymlink(destination);
    } catch (error) {
      process.stderr.write(`error: ${error.message}\n`);
      decisions.push({ id: row.id, action: "failed", dest: posixPath(destination), detectedVia: probe.via });
      conflicts += 1;
      continue;
    }

    const existing = pathEntry(destination);
    if (existing && !options.force && !isIxSkill(destination)) {
      if (options.dryRun) {
        writeHuman(`would refuse: ${posixPath(destination)} — exists and is not an Ix skill install (use --force)`, options.json);
        decisions.push({ id: row.id, action: "would-refuse", dest: posixPath(destination), detectedVia: probe.via });
      } else {
        process.stderr.write(`error: ${posixPath(destination)} exists and is not an Ix skill install.\n`);
        process.stderr.write("       Move it aside, or re-run with --force to overwrite it.\n");
        decisions.push({ id: row.id, action: "refused", dest: posixPath(destination), detectedVia: probe.via });
      }
      conflicts += 1;
      continue;
    }

    if (options.dryRun) {
      // Run the same ownership check the real install performs so a preview
      // never promises an install that would be refused. A missing parent is
      // allowed here because the real install creates it as the current user.
      const parent = dirname(destination);
      if (pathEntry(parent)) {
        try {
          assertOwnedDirectoryChain(parent, home);
        } catch (error) {
          process.stderr.write(`error: could not install the Ix skill for ${row.id} at ${posixPath(destination)}: ${error.message}\n`);
          decisions.push({ id: row.id, action: "failed", dest: posixPath(destination), detectedVia: probe.via });
          conflicts += 1;
          continue;
        }
      }
      writeHuman(`would install [${row.id}]: ${posixPath(destination)}`, options.json);
      decisions.push({ id: row.id, action: "would-install", dest: posixPath(destination), detectedVia: probe.via });
      installed += 1;
      continue;
    }

    try {
      installSkill(source, destination);
      writeHuman(`Installed [${row.id}]: ${posixPath(destination)}`, options.json);
      decisions.push({ id: row.id, action: "installed", dest: posixPath(destination), detectedVia: probe.via });
      installed += 1;
    } catch (error) {
      process.stderr.write(`error: could not install the Ix skill for ${row.id} at ${posixPath(destination)}: ${error.message}\n`);
      decisions.push({ id: row.id, action: "failed", dest: posixPath(destination), detectedVia: probe.via });
      conflicts += 1;
    }
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify({ dryRun: options.dryRun, hosts: decisions }, null, 2)}\n`);
  } else if (options.dryRun) {
    process.stdout.write(`\nDry run: ${installed} harness(es) would receive the skill.\n`);
    process.stdout.write("Add --json for a machine-readable report (same shape as ix mcp install).\n");
  } else if (installed === 0 && conflicts === 0) {
    process.stdout.write(`\nNo agent harness found. Install one of: ${rows.map((row) => row.id).join(" ")} — or pass ids:\n`);
    process.stdout.write(`  ix install ${rows[0].id}\n`);
  } else {
    process.stdout.write("\n");
    process.stdout.write(
      conflicts === 0
        ? `Ix skill installed for ${installed} harness(es).\n`
        : `Ix skill installed for ${installed} harness(es); ${conflicts} destination(s) refused or failed.\n`,
    );
    process.stdout.write("Start a new session so the agent picks it up, then ask it to use Ix:\n");
    process.stdout.write('  "Set up Ix and map this repo"\n');
  }
  return conflicts === 0 ? 0 : 1;
}

process.exit(main());
