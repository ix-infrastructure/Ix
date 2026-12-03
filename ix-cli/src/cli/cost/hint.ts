// Copyright 2026 Ix Infrastructure Inc.

import { closeSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { claudeConfigDir, findClaudeTranscripts, scanClaude, type TranscriptFile } from "./claude.js";
import { DAY_MS, usd } from "./format.js";
import { policyReport, type Recommendation } from "./replay.js";
import { costPolicyStatePath, readCacheSettings } from "./settings.js";

/**
 * The prompt-cache recommendation `ix install` prints after it has done its
 * own work: the same replay as `ix cost policy`, over the last 30 days of
 * Claude Code transcripts but only the `limit` most recent main
 * conversations, with their subagents and the earlier conversations they
 * were resumed from, so an install does not wait on a full history. Nothing
 * is applied: it names the command that would. Empty when there is nothing to
 * recommend, no transcript to read, or the replay fails.
 */

export const HINT_DAYS = 30;
export const HINT_TRANSCRIPTS = 200;

const HEAD_BYTES = 256 * 1024;

/**
 * The sessions a main conversation was resumed from: a resumed conversation
 * starts with the history it copied, each line under its original session id.
 * Read from the head of the file only.
 */
function resumedFrom(file: TranscriptFile): string[] {
  let head: string;
  try {
    const fd = openSync(file.path, "r");
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      head = buf.subarray(0, readSync(fd, buf, 0, HEAD_BYTES, 0)).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
  const ids = new Set<string>();
  for (const m of head.matchAll(/"sessionId":"([\w-]{1,128})"/g)) if (m[1] !== file.sessionId) ids.add(m[1]);
  return [...ids];
}

/** The `limit` most recent main conversations, the ones they were resumed from, and all their subagents. */
export function hintTranscripts(all: readonly TranscriptFile[], limit: number): { files: TranscriptFile[]; main: number; resumed: number; subagents: number } {
  const mains = all.filter((f) => f.scope === "main");
  const byPath = new Map(mains.map((f) => [f.path, f]));
  const chosen = new Set([...mains].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit));
  const main = chosen.size;
  const queue = [...chosen];
  for (let f = queue.shift(); f; f = queue.shift()) {
    for (const id of resumedFrom(f)) {
      const parent = byPath.get(join(dirname(f.path), `${id}.jsonl`));
      if (parent && !chosen.has(parent)) {
        chosen.add(parent);
        queue.push(parent);
      }
    }
  }
  const sessions = new Set([...chosen].map((f) => `${dirname(f.path)}|${f.sessionId}`));
  const subs = all.filter((f) => f.scope === "subagent" && sessions.has(`${dirname(dirname(dirname(f.path)))}|${f.sessionId}`));
  // Kept in the scan's own order: main conversations before subagents, oldest first.
  const keep = new Set([...chosen, ...subs]);
  return { files: all.filter((f) => keep.has(f)), main, resumed: chosen.size - main, subagents: subs.length };
}

export async function policyHint(env: NodeJS.ProcessEnv, now: number, ixHomeDir?: string, limit = HINT_TRANSCRIPTS): Promise<string[]> {
  try {
    const sinceMs = now - HINT_DAYS * DAY_MS;
    const all = findClaudeTranscripts(join(claudeConfigDir(env), "projects"), { sinceMs });
    if (all.length === 0) return [];
    const picked = hintTranscripts(all, limit);
    const scan = await scanClaude(picked.files, sinceMs);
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
    const extra = [
      ...(picked.resumed > 0 ? [`${picked.resumed} they were resumed from`] : []),
      `${picked.subagents} subagent transcript${picked.subagents === 1 ? "" : "s"}`,
    ];
    return [
      "",
      `Prompt cache: a replay at list prices of your ${picked.main} most recent Claude Code conversation${picked.main === 1 ? "" : "s"} from the last ${HINT_DAYS} days (plus ${extra.join(" and ")}):`,
      ...lines,
      "  Nothing was changed. To set it: ix cost policy --apply   (details: ix cost policy)",
    ];
  } catch {
    return [];
  }
}
