// Copyright 2026 Ix Infrastructure Inc.

import { hash53 } from "./text.js";

/**
 * The runtime's switches. Everything is on unless turned off, one variable
 * per intervention, so a user -- or a benchmark ablation -- can remove exactly
 * one. `IX_RT=0` turns the runtime off entirely: every result passes through.
 */
export interface RuntimeConfig {
  enabled: boolean;
  /** Collapse runs of lines already shown this session. */
  dedup: boolean;
  /** Stub an exact re-read of an unchanged file range. */
  rereads: boolean;
  /** Compact search, test and long output. */
  compact: boolean;
  /** Share of sessions left untouched for measurement (0..1). */
  holdout: number;
  /** Shortest run of known lines worth a stub. */
  minRunLines: number;
  /** Head + failures + tail for unrecognised output above this many bytes; undefined (the default): never. */
  longBytes?: number;
}

function on(v: string | undefined): boolean {
  return v !== "0" && v !== "false" && v !== "off";
}

function fraction(v: string | undefined, fallback: number): number {
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
}

export const DEFAULT_HOLDOUT = 0.1;

export function runtimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const minRun = Number(env.IX_RT_MIN_RUN);
  return {
    enabled: on(env.IX_RT),
    dedup: on(env.IX_RT_DEDUP),
    rereads: on(env.IX_RT_REREADS),
    compact: on(env.IX_RT_COMPACT),
    holdout: fraction(env.IX_RT_HOLDOUT, DEFAULT_HOLDOUT),
    minRunLines: Number.isSafeInteger(minRun) && minRun >= 3 ? minRun : 8,
    longBytes: on(env.IX_RT_LONG) && env.IX_RT_LONG !== undefined ? 24000 : undefined,
  };
}

export type Arm = "runtime" | "holdout";

/**
 * A session's arm, fixed by its id: the same session always gets the same
 * answer, and about `holdout` of all sessions are left untouched so their
 * cost can be compared with the rest.
 */
export function armFor(sessionId: string | undefined, holdout: number): Arm {
  if (holdout <= 0 || sessionId === undefined) return "runtime";
  if (holdout >= 1) return "holdout";
  return hash53(sessionId, 0x1d) / 2 ** 53 < holdout ? "holdout" : "runtime";
}
