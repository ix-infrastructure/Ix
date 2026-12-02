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

/**
 * Store `text` and return its id, or undefined when it could not be stored --
 * then nothing may be replaced, since the stub's pointer would lead nowhere.
 * Storing the same text again refreshes its age, so a fresh id is never
 * pruned minutes after it was handed out.
 */
export function saveOriginal(text: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const id = outputId(text);
  const dir = outputStoreDir(env);
  const file = path.join(dir, `${id}.txt`);
  try {
    if (fs.existsSync(file)) {
      const now = new Date();
      fs.utimesSync(file, now, now);
      return id;
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
    if (Math.random() < 0.02) pruneOutputs(dir);
    return id;
  } catch {
    return undefined;
  }
}

/**
 * How a marker points to a stored original: its file, which any tool can
 * read, and `ix show`, which needs this version of Ix on PATH.
 */
export function originalPointer(id: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${path.join(outputStoreDir(env), `${id}.txt`)} (or: ix show ${id})`;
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
