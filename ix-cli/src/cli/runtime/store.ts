// Copyright 2026 Ix Infrastructure Inc.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Originals of every output the runtime changed, so the model -- or a person --
 * can see exactly what the tool printed: `ix show <id>`. Content-addressed,
 * so the same output stored twice is one file. Kept for a week.
 */

const ID = /^[0-9a-f]{12}$/;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export function outputStoreDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.IX_HOME || path.join(os.homedir(), ".ix"), "runtime", "out");
}

export function outputId(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** Store `text` and return its id. Best-effort: a failed write still returns the id. */
export function saveOriginal(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const id = outputId(text);
  const dir = outputStoreDir(env);
  const file = path.join(dir, `${id}.txt`);
  try {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, file);
      if (Math.random() < 0.02) pruneOutputs(dir);
    }
  } catch { /* the stub still names the id; ix show reports it as gone */ }
  return id;
}

/** The stored original for `id`, or undefined when it is unknown or expired. */
export function readOriginal(id: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!ID.test(id)) return undefined;
  try { return fs.readFileSync(path.join(outputStoreDir(env), `${id}.txt`), "utf-8"); } catch { return undefined; }
}

export function pruneOutputs(dir: string, now = Date.now()): void {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const file = path.join(dir, name);
    try { if (now - fs.statSync(file).mtimeMs > KEEP_MS) fs.unlinkSync(file); } catch { /* raced */ }
  }
}
