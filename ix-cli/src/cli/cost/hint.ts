// Copyright 2026 Ix Infrastructure Inc.

import { join } from "node:path";
import { claudeConfigDir, findClaudeTranscripts, scanClaude } from "./claude.js";
import { policyReport, type Recommendation } from "./replay.js";
import { costPolicyStatePath, readCacheSettings } from "./settings.js";

/**
 * The prompt-cache recommendation `ix install` prints after it has done its
 * own work: the same replay as `ix cost policy`, over the last 30 days of
 * Claude Code transcripts but only the most recent `limit` of them, so an
 * install does not wait on a full history. Nothing is applied: it names the
 * command that would. Empty when there is nothing to recommend, no transcript
 * to read, or the replay fails.
 */

const DAY_MS = 86_400_000;
export const HINT_DAYS = 30;
export const HINT_TRANSCRIPTS = 200;

function usd(n: number): string {
  return n >= 100 ? `$${Math.round(n).toLocaleString("en-US")}` : `$${n.toFixed(2)}`;
}

export async function policyHint(env: NodeJS.ProcessEnv, now: number, ixHomeDir?: string, limit = HINT_TRANSCRIPTS): Promise<string[]> {
  try {
    const sinceMs = now - HINT_DAYS * DAY_MS;
    const all = findClaudeTranscripts(join(claudeConfigDir(env), "projects"), { sinceMs });
    if (all.length === 0) return [];
    const recent = new Set([...all].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit));
    // Kept in the scan's own order: main conversations before subagents, oldest first.
    const scan = await scanClaude(all.filter((f) => recent.has(f)), sinceMs);
    const settingsPath = join(claudeConfigDir(env), "settings.json");
    const report = policyReport(scan, readCacheSettings(settingsPath, env, costPolicyStatePath(ixHomeDir)));
    const lines: string[] = [];
    const say = (key: string, rec: Recommendation, who: string) => {
      if (!rec.recommend || rec.configured || !rec.basis) return;
      // Against what those sessions recorded: the more conservative of the two comparisons.
      lines.push(`  "${key}": "1h" would have saved about ${usd(rec.savingVsRecordedUsd)} (${Math.round(rec.savingVsRecordedPct * 100)}%) on ${who}.`);
    };
    say("promptCacheTtl", report.main, "your interactive sessions");
    say("subagentPromptCacheTtl", report.subagents, "subagents");
    if (lines.length === 0) return [];
    const read = Math.min(limit, all.length);
    return [
      "",
      `Prompt cache: a replay of your ${read} most recent Claude Code transcripts from the last ${HINT_DAYS} days, at list prices:`,
      ...lines,
      "  Nothing was changed. To set it: ix cost policy --apply   (details: ix cost policy)",
    ];
  } catch {
    return [];
  }
}
