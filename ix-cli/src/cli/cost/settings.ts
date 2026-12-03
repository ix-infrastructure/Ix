// Copyright 2026 Ix Infrastructure Inc.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ixHome } from "../ix-home.js";
import { writeFileAtomic } from "../workspace-state.js";
import { obj, type Json } from "./json.js";
import type { Provider } from "./price.js";
import type { CacheSettings } from "./replay.js";

/** The variable a single run uses to choose the subagents' cache lifetime. */
export const SUBAGENT_ENV = "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL";

function readJsonObject(path: string): Json | undefined {
  try {
    return obj(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

const TRUTHY = /^(?:1|true|yes|on)$/i;

/** Ix's own record of what `ix cost policy --apply` set, under IX_HOME. */
export function costPolicyStatePath(home: string = ixHome()): string {
  return join(home, "cost-policy.json");
}

/**
 * Where the user asked Claude Code for the 1-hour cache: an environment
 * variable (this environment, or the `env` block Claude Code applies from its
 * settings), else the setting itself. A variable that says `5m` wins over a
 * setting that says `1h`, as Ix's own advice for headless runs relies on.
 * Plus Ix's record of setting `promptCacheTtl` for a per-token user, which
 * still explains a session's 1-hour writes once the setting is gone.
 */
export function readCacheSettings(settingsPath: string, env: NodeJS.ProcessEnv, statePath: string): CacheSettings {
  const { settings, variable } = claudeSettings(settingsPath, env);
  let main: string | undefined;
  const ttl = variable("CLAUDE_CODE_PROMPT_CACHE_TTL");
  if (ttl !== undefined) main = ttl === "1h" ? "CLAUDE_CODE_PROMPT_CACHE_TTL" : undefined;
  else if (TRUTHY.test(variable("ENABLE_PROMPT_CACHING_1H") ?? "")) main = "ENABLE_PROMPT_CACHING_1H";
  else if (settings.promptCacheTtl === "1h") main = "settings.json";
  let subagents: string | undefined;
  const subTtl = variable(SUBAGENT_ENV);
  if (subTtl !== undefined) subagents = subTtl === "1h" ? SUBAGENT_ENV : undefined;
  else if (settings.subagentPromptCacheTtl === "1h") subagents = "settings.json";
  const applied = obj(readJsonObject(statePath)?.promptCacheTtl);
  const at = applied?.billing === "per-token" && typeof applied.appliedAt === "string" ? Date.parse(applied.appliedAt) : Number.NaN;
  const provider = providerFrom(variable);
  return { main, subagents, ...(Number.isFinite(at) ? { appliedPerTokenAt: at } : {}), ...(provider ? { provider } : {}) };
}

/**
 * Claude Code's settings file, parsed once, and the value a variable has for
 * it: this environment's, else the one its `env` block sets.
 */
function claudeSettings(settingsPath: string, env: NodeJS.ProcessEnv): { settings: Json; variable: (name: string) => string | undefined } {
  const settings = readJsonObject(settingsPath) ?? {};
  const settingsEnv = obj(settings.env) ?? {};
  const variable = (name: string): string | undefined => {
    const v = env[name] ?? settingsEnv[name];
    return typeof v === "string" ? v.trim() : undefined;
  };
  return { settings, variable };
}

function providerFrom(variable: (name: string) => string | undefined): Provider | undefined {
  if (TRUTHY.test(variable("CLAUDE_CODE_USE_BEDROCK") ?? "")) return "bedrock";
  if (TRUTHY.test(variable("CLAUDE_CODE_USE_VERTEX") ?? "")) return "vertex";
  return undefined;
}

/**
 * The provider Claude Code is set to use, from this environment over the
 * settings' `env` block: `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_USE_VERTEX`.
 * Undefined for neither (Anthropic's API).
 */
export function settingsProvider(settingsPath: string, env: NodeJS.ProcessEnv): Provider | undefined {
  return providerFrom(claudeSettings(settingsPath, env).variable);
}

/** Record that `promptCacheTtl` was set for a per-token user, so their 1-hour sessions are not taken for a subscription later. */
export function recordPerTokenApply(statePath: string, now: Date): void {
  const state = readJsonObject(statePath) ?? {};
  state.promptCacheTtl = { appliedAt: now.toISOString(), billing: "per-token" };
  writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
}
