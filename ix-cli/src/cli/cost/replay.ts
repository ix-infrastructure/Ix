// Copyright 2026 Ix Infrastructure Inc.

import { isNewer } from "../semver.js";
import { priced, type ClaudeScan, type ClaudeSession, type Scope } from "./claude.js";
import type { Provider, Rates } from "./price.js";

/**
 * Replaying a Claude Code session's request timing under a different prompt
 * cache lifetime, for `ix cost policy`.
 *
 * Each request k sends a context of ctx_k tokens (input + cache reads + cache
 * writes) after a gap of g_k seconds. Under a lifetime of T seconds:
 *
 * - the first request, one after a gap over 0.97 T, one whose context shrank
 *   (a compaction), or one on another model or speed than the request before
 *   (each has its own cache) writes its whole context: ctx_k x write price;
 * - any other reads the previous context and writes the new tail:
 *   ctx_{k-1} x read price + (ctx_k - ctx_{k-1}) x write price;
 * - and every request pays for its output.
 *
 * The write price is the 5-minute one for T = 300 s and the 1-hour one for
 * T = 3600 s. The 0.97 leaves a margin for the clock skew between the
 * transcript's timestamps and the cache's.
 */

export const TTL_SECONDS = { "5m": 300, "1h": 3600 } as const;
export type Ttl = keyof typeof TTL_SECONDS;

export interface ReplayStep {
  /** ms since the epoch. */
  readonly t: number;
  /** The model, and fast mode or not: a change of either starts a new cache. */
  readonly model: string;
  readonly speed?: string;
  readonly ctx: number;
  readonly output: number;
  /** Undefined for a model with no list price: the step can only set up the next one. */
  readonly rates?: Rates;
  /** Adds to the total; an uncounted step (a copy, before the window, unpriced) only sets up the next one. */
  readonly counted: boolean;
}

/** Dollars the counted steps would cost with every cache entry living `ttl`. */
export function replayUsd(steps: readonly ReplayStep[], ttl: Ttl): number {
  const seconds = TTL_SECONDS[ttl];
  let usd = 0;
  let prev: ReplayStep | undefined;
  for (const s of steps) {
    const warm =
      prev !== undefined &&
      prev.model === s.model &&
      // Older transcripts record no speed: unknown is not a switch.
      (prev.speed === undefined || s.speed === undefined || prev.speed === s.speed) &&
      (s.t - prev.t) / 1000 <= 0.97 * seconds &&
      s.ctx >= prev.ctx;
    if (s.counted && s.rates) {
      const write = ttl === "1h" ? s.rates.write1h : s.rates.write5m;
      const input = warm ? prev!.ctx * s.rates.cacheRead + (s.ctx - prev!.ctx) * write : s.ctx * write;
      usd += (input + s.output * s.rates.output) / 1e6;
    }
    prev = s;
  }
  return usd;
}

/** A session ready to replay, with what the same requests cost as recorded. */
export interface SessionReplay {
  readonly steps: ReplayStep[];
  /** Requests that count: inside the window, not copies, and priced in every part. */
  readonly requests: number;
  /** What those requests cost as recorded, at list price. */
  readonly billedUsd: number;
}

/**
 * A session as replay steps, each request priced from the parts it was billed
 * for: one step for a request that ran once, one per iteration (each on its
 * own model) for one a server-side fallback ran twice. A request with a part
 * on a model without a list price counts in none of the three totals --
 * recorded, or either replay -- so they compare the same requests; its steps
 * still set up the cache for the request after it.
 */
export function replaySession(session: ClaudeSession): SessionReplay {
  const steps: ReplayStep[] = [];
  let requests = 0;
  let billedUsd = 0;
  for (const r of session.requests) {
    const cost = priced(r);
    const counted = r.counted && cost.usd !== undefined;
    if (counted) {
      requests += 1;
      billedUsd += cost.usd!;
    }
    if (!r.parts) {
      steps.push({ t: r.t, model: r.model, speed: r.speed, ctx: r.ctx, output: r.tokens.output, rates: cost.rates, counted });
      continue;
    }
    for (const part of cost.parts) {
      const tk = part.tokens;
      steps.push({ t: r.t, model: part.model, speed: r.speed, ctx: tk.input + tk.cacheRead + tk.write5m + tk.write1h, output: tk.output, rates: part.rates, counted });
    }
  }
  return { steps, requests, billedUsd };
}

/** Where the user asked Claude Code for the 1-hour cache, as `ix cost policy` can tell. */
export interface CacheSettings {
  /** For the main conversation: `settings.json` or the environment variable that asks for it; undefined if nothing does. */
  readonly main?: string;
  /** For subagents, likewise. */
  readonly subagents?: string;
  /** When `ix cost policy --apply` set `promptCacheTtl` for a user who was billed per token (ms since the epoch). */
  readonly appliedPerTokenAt?: number;
  /** The provider the settings or environment choose (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`), for sessions whose ids do not say. */
  readonly provider?: Provider;
}

/**
 * Which cache a transcript wrote its own requests to (copied history aside),
 * and what that says about the plan:
 *
 * - `5m`: per-token billing, for a main conversation (or a subscription told
 *   to use 5 minutes, which the report's footnote says).
 * - `1h-configured`: the 1-hour cache, because the user asked for it: the
 *   setting is in force now, or the session started after `ix cost policy
 *   --apply` set it for a per-token user. Not evidence of a subscription.
 * - `1h`: the 1-hour cache, asked for by nothing Ix can see: for a main
 *   conversation, a Claude subscription within plan usage.
 *
 * Subagents get the 5-minute cache on every plan unless
 * `subagentPromptCacheTtl` says otherwise.
 */
export type Billing = "5m" | "1h" | "1h-configured";
/** How Claude Code was started: a person at a terminal, IDE or desktop app, or `claude -p` and the SDKs. */
export type Mode = "interactive" | "headless";

export function billingOf(session: ClaudeSession, settings: CacheSettings = {}): Billing {
  const own = session.requests.filter((r) => !r.copy);
  if (!own.some((r) => r.tokens.write1h > 0)) return "5m";
  if (session.scope === "subagent") return settings.subagents ? "1h-configured" : "1h";
  if (settings.main) return "1h-configured";
  const start = own.find((r) => Number.isFinite(r.t))?.t;
  if (settings.appliedPerTokenAt !== undefined && start !== undefined && start >= settings.appliedPerTokenAt) return "1h-configured";
  return "1h";
}

export function modeOf(entrypoint: string | undefined): Mode {
  return entrypoint !== undefined && /^sdk/.test(entrypoint) ? "headless" : "interactive";
}

export interface PolicyGroup {
  readonly scope: Scope;
  /** Main conversations only: subagents are grouped by the cache they wrote alone. */
  readonly mode?: Mode;
  readonly billing: Billing;
  /** Transcripts: main conversations, or subagents. */
  sessions: number;
  requests: number;
  /** What the counted requests cost as recorded, at list price. */
  billedUsd: number;
  replay5mUsd: number;
  replay1hUsd: number;
}

/**
 * Whether the 1-hour cache pays for one group of transcripts.
 *
 * What the group recorded is one side of the comparison as it happened -- the
 * 5-minute side for a group that ran on 5 minutes, the 1-hour side for one
 * that ran on 1 hour -- so the 1-hour cache has to come out ahead against it
 * as well as replay against replay. The 5-minute replay runs high: after a gap
 * it writes the whole context again, where the system prompt and tool
 * definitions other transcripts share are often still cached, and the
 * transcript's timestamps trail the request a little.
 */
export interface Recommendation {
  /** The group exists and the 1-hour cache comes out cheaper both replay against replay and against what it recorded. */
  readonly recommend: boolean;
  /** Where the setting is already in force (`settings.json`, or an environment variable), if it is. */
  readonly configured?: string;
  /** The group's 5-minute replay minus its 1-hour replay; negative when the 1-hour cache costs more. */
  readonly savingUsd: number;
  readonly savingPct: number;
  /** The same against what the group recorded: recorded minus the 1-hour replay, or the 5-minute replay minus recorded for a group on 1 hour. */
  readonly savingVsRecordedUsd: number;
  readonly savingVsRecordedPct: number;
  /** The group the decision was made on, when there is one. */
  readonly basis?: PolicyGroup;
}

export interface PolicyReport {
  /**
   * Main conversations (interactive, then headless; each per-token, then
   * configured, then subscription), then subagents; empty groups left out.
   */
  readonly groups: PolicyGroup[];
  /**
   * `promptCacheTtl: "1h"`, decided on per-token interactive main
   * conversations, or, where it is configured, on those that ran on it.
   */
  readonly main: Recommendation;
  /** `subagentPromptCacheTtl: "1h"`, decided on the subagents on the 5-minute cache, on any plan, or on those on the setting. */
  readonly subagents: Recommendation;
  /** The newest Claude Code version the sessions were written by. */
  readonly latestVersion?: string;
  /** Transcripts replayed, by where they ran. */
  readonly providers: Record<Provider, number>;
}

/** Whether Claude Code `version` reads `promptCacheTtl` and `subagentPromptCacheTtl` (2.1.242 and later; not its pre-releases). */
export function supportsPromptCacheTtl(version: string): boolean {
  return !isNewer("2.1.242", version);
}

function recommendation(basis: PolicyGroup | undefined, configured: string | undefined): Recommendation {
  if (!basis) return { recommend: false, configured, savingUsd: 0, savingPct: 0, savingVsRecordedUsd: 0, savingVsRecordedPct: 0 };
  const savingUsd = basis.replay5mUsd - basis.replay1hUsd;
  const on1h = basis.billing !== "5m";
  const savingVsRecordedUsd = on1h ? basis.replay5mUsd - basis.billedUsd : basis.billedUsd - basis.replay1hUsd;
  const against = on1h ? basis.replay5mUsd : basis.billedUsd;
  return {
    recommend: savingUsd > 0 && savingVsRecordedUsd > 0,
    configured,
    savingUsd,
    savingPct: basis.replay5mUsd > 0 ? savingUsd / basis.replay5mUsd : 0,
    savingVsRecordedUsd,
    savingVsRecordedPct: against > 0 ? savingVsRecordedUsd / against : 0,
    basis,
  };
}

const GROUP_ORDER = [
  "main/interactive/5m", "main/interactive/1h-configured", "main/interactive/1h",
  "main/headless/5m", "main/headless/1h-configured", "main/headless/1h",
  "subagent/5m", "subagent/1h-configured", "subagent/1h",
];

/**
 * Replay every main conversation and every subagent transcript in `scan`
 * under both cache lifetimes, grouped, and decide each setting on its own
 * group: `promptCacheTtl` on per-token interactive main conversations,
 * `subagentPromptCacheTtl` on the subagents on the 5-minute cache. Where a
 * setting is already configured, it is judged on the transcripts that ran on
 * it instead (or, before any has, on those that ran before it).
 */
export function policyReport(scan: ClaudeScan, settings: CacheSettings = {}): PolicyReport {
  const groups = new Map<string, PolicyGroup>();
  const providers: Record<Provider, number> = { anthropic: 0, bedrock: 0, vertex: 0 };
  let latestVersion: string | undefined;
  for (const s of scan.sessions) {
    const replay = replaySession(s);
    if (replay.requests === 0) continue;
    providers[s.provider ?? settings.provider ?? "anthropic"] += 1;
    if (s.version && (!latestVersion || isNewer(s.version, latestVersion))) latestVersion = s.version;
    const billing = billingOf(s, settings);
    const mode = s.scope === "main" ? modeOf(s.entrypoint) : undefined;
    const key = mode ? `main/${mode}/${billing}` : `subagent/${billing}`;
    let g = groups.get(key);
    if (!g) {
      g = { scope: s.scope, mode, billing, sessions: 0, requests: 0, billedUsd: 0, replay5mUsd: 0, replay1hUsd: 0 };
      groups.set(key, g);
    }
    g.sessions += 1;
    g.requests += replay.requests;
    g.billedUsd += replay.billedUsd;
    g.replay5mUsd += replayUsd(replay.steps, "5m");
    g.replay1hUsd += replayUsd(replay.steps, "1h");
  }
  const basis = (configured: string | undefined, on: string, before: string) =>
    configured ? (groups.get(on) ?? groups.get(before)) : groups.get(before);
  return {
    groups: GROUP_ORDER.map((k) => groups.get(k)).filter((g): g is PolicyGroup => g !== undefined),
    main: recommendation(basis(settings.main, "main/interactive/1h-configured", "main/interactive/5m"), settings.main),
    subagents: recommendation(basis(settings.subagents, "subagent/1h-configured", "subagent/5m"), settings.subagents),
    latestVersion,
    providers,
  };
}
