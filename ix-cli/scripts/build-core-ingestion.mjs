// Copyright 2026 Ix Infrastructure Inc.

import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const coreIngestionDir = resolve(process.cwd(), '../core-ingestion');
const nodeModules = resolve(coreIngestionDir, 'node_modules');

// Reinstall only when deps are missing (or when forced). This makes the build
// idempotent: a cached node_modules (CI cache hit, or a normal local checkout)
// skips the native tree-sitter recompile, which is the slowest and most
// failure-prone step. Set IX_FORCE_INSTALL=1 to force a clean `npm ci`.
if (process.env.IX_FORCE_INSTALL === '1' || !existsSync(nodeModules)) {
  // Errors only, not --silent: --silent also hides why an install failed. npm
  // reports errors on stderr, with a failed package's build output (node-gyp's,
  // say); stdout only has its summary, so dropping it keeps a success quiet.
  execSync(`${npmCmd} ci --loglevel=error`, {
    cwd: coreIngestionDir,
    shell: true,
    stdio: ['inherit', 'ignore', 'inherit'],
  });
}

execSync(`${npmCmd} run build`, {
  cwd: coreIngestionDir,
  shell: true,
  stdio: 'inherit',
});
