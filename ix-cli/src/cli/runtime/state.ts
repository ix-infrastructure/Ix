// Copyright 2026 Ix Infrastructure Inc.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { hookStateDir } from "../hook/session.js";

/**
 * What the runtime remembers about one agent session: which text the model
 * has already been sent (as shingle keys), which file reads it has seen,
 * and how many bytes each intervention saved. One small JSON file per
 * session; a lost update when two hooks race only costs a missed stub.
 */

export interface KindStats { calls: number; bytesIn: number; bytesOut: number }

export interface RuntimeState {
  v: 1;
  /** Tool results seen in this session (the ordinal of the next one is n + 1). */
  n: number;
  /** Shingle keys already sent, oldest first. */
  shingles: string[];
  /** File reads already sent: `path|start|lines` -> content hash and ordinal. */
  reads: Record<string, { sha: string; n: number }>;
  /** The last request answered with a stub, so asking again gets the full text. */
  lastStub?: { sig: string; n: number };
  stats: Record<string, KindStats>;
}

export const MAX_SHINGLES = 120_000;

export function emptyState(): RuntimeState {
  return { v: 1, n: 0, shingles: [], reads: {}, stats: {} };
}

export function runtimeStatePath(host: string, sessionId: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const key = createHash("sha256").update(`${host}\0${sessionId ?? "no-session"}`).digest("hex").slice(0, 20);
  return path.join(hookStateDir(env), "runtime", `${key}.json`);
}

export function loadRuntimeState(file: string): RuntimeState {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf-8")) as RuntimeState;
    if (s && s.v === 1 && Array.isArray(s.shingles) && s.reads && s.stats) return s;
  } catch { /* new session */ }
  return emptyState();
}

export function saveRuntimeState(file: string, state: RuntimeState): void {
  try {
    if (state.shingles.length > MAX_SHINGLES) state.shingles = state.shingles.slice(-MAX_SHINGLES);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* state is an optimisation */ }
}

/** Forget what the model was sent: its context was compacted or cleared. Statistics stay. */
export function forgetContext(state: RuntimeState): RuntimeState {
  return { ...state, shingles: [], reads: {}, lastStub: undefined };
}

export function addStats(state: RuntimeState, kind: string, bytesIn: number, bytesOut: number): void {
  const s = state.stats[kind] ?? { calls: 0, bytesIn: 0, bytesOut: 0 };
  s.calls++; s.bytesIn += bytesIn; s.bytesOut += bytesOut;
  state.stats[kind] = s;
}
