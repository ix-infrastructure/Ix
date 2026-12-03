// Copyright 2026 Ix Infrastructure Inc.

import { constants, copyFileSync, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import chalk from "chalk";
import { Option, type Command } from "commander";
import { terminalAsk } from "../install-menu.js";
import { ixHome } from "../ix-home.js";
import { printJson } from "../output/json.js";
import { choiceOption, parseBudgetOption } from "../options.js";
import { writeFileAtomic } from "../workspace-state.js";
import { TOOL_KIND_ORDER, type ToolKind } from "../cost/classify.js";
import {
  analyzeClaude,
  claudeConfigDir,
  emptyKindTotals,
  findClaudeTranscripts,
  GROWTH_SOURCES,
  scanClaude,
  totalUsd,
  type ClaudeAnalysis,
  type CountAndUsd,
  type GrowthSource,
  type KindTotals,
} from "../cost/claude.js";
import { auditClaude, auditCodex, type AuditItem, type ClaudeAudit, type CodexAudit } from "../cost/audit.js";
import { analyzeCodex, codexHome, findCodexRollouts, scanCodex, type CodexAnalysis } from "../cost/codex.js";
import { costPolicyStatePath, readCacheSettings, recordPerTokenApply, settingsProvider, SUBAGENT_ENV } from "../cost/settings.js";
import { parseCodexPrices, PROVIDER_NAMES, RELATIVE_CODEX_PRICES, type CodexPrices } from "../cost/price.js";
import { policyReport, supportsPromptCacheTtl, type CacheSettings, type PolicyGroup, type PolicyReport, type Recommendation } from "../cost/replay.js";

/**
 * `ix cost`: what coding agents spent, from the transcripts Claude Code and
 * Codex keep on this machine, at list prices. Local only: no network, no Ix
 * backend.
 *
 * `ix cost policy` replays the Claude Code sessions under a 5-minute and a
 * 1-hour prompt cache and recommends the cheaper lifetime; `--apply` writes it
 * to Claude Code's settings.json.
 *
 * `--json` prints numbers and labels only, never anything said in a session.
 */

type Harness = "claude" | "codex" | "all";

export interface CostOptions {
  readonly days: number;
  readonly project?: string;
  readonly session?: string;
  readonly harness: Harness;
  readonly codexPrices?: CodexPrices;
}

export interface CostReport {
  readonly days: number;
  readonly sinceMs: number;
  readonly untilMs: number;
  claude?: ClaudeAnalysis & { readonly transcripts: number };
  codex?: CodexAnalysis & { readonly rollouts: number };
}

const DAY_MS = 86_400_000;

export async function buildCostReport(opts: CostOptions, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<CostReport> {
  const sinceMs = now - opts.days * DAY_MS;
  const readClaude = async (): Promise<CostReport["claude"]> => {
    const files = findClaudeTranscripts(join(claudeConfigDir(env), "projects"), { sinceMs, project: opts.project, session: opts.session });
    const scan = await scanClaude(files, sinceMs);
    const provider = settingsProvider(join(claudeConfigDir(env), "settings.json"), env) ?? "anthropic";
    return { transcripts: scan.files, ...analyzeClaude(scan, provider) };
  };
  const readCodex = async (): Promise<CostReport["codex"]> => {
    const files = findCodexRollouts(join(codexHome(env), "sessions"), sinceMs);
    const scan = await scanCodex(files, { sinceMs, project: opts.project, session: opts.session });
    return { rollouts: scan.files, ...analyzeCodex(scan, opts.codexPrices ?? RELATIVE_CODEX_PRICES) };
  };
  // Both at once: each spends much of its time waiting on its own files.
  const [claude, codex] = await Promise.all([
    opts.harness !== "codex" ? readClaude() : undefined,
    opts.harness !== "claude" ? readCodex() : undefined,
  ]);
  return { days: opts.days, sinceMs, untilMs: now, claude, codex };
}

// ── Formatting ──────────────────────────────────────────────────────────────

function grouped(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function usd(n: number): string {
  const abs = Math.abs(n);
  return `${n < 0 ? "-" : ""}$${abs >= 100 ? grouped(abs) : abs.toFixed(2)}`;
}

function units(n: number): string {
  return n >= 100 ? grouped(n) : n.toFixed(2);
}

function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : "-";
}

function signedPct(part: number, whole: number): string {
  if (whole <= 0) return "-";
  const p = Math.round((part / whole) * 100);
  return `${p > 0 ? "+" : ""}${p}%`;
}

/** Rows under a dim header, the first column left-aligned and the rest right-aligned. */
function table(head: readonly string[], rows: readonly string[][], indent = "  "): string[] {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: readonly string[]) =>
    indent + cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ").trimEnd();
  return [chalk.dim(line(head)), ...rows.map(line)];
}

function round(n: number, places = 4): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

const GROWTH_KEYS: Record<GrowthSource, string> = {
  "tool results": "toolResults",
  "assistant output": "assistantOutput",
  "hidden thinking": "hiddenThinking",
  "user text": "userText",
  harness: "harness",
};

function kindRows(totals: Record<ToolKind, KindTotals>): { kind: ToolKind; calls: number; tokens: number }[] {
  return TOOL_KIND_ORDER.map((kind) => ({ kind, calls: totals[kind].calls, tokens: totals[kind].chars / 4 }))
    .filter((r) => r.calls > 0)
    .sort((a, b) => b.tokens - a.tokens);
}

function countAndUsd(c: CountAndUsd): { count: number; usd: number } {
  return { count: c.count, usd: round(c.usd) };
}

// ── ix cost: text ───────────────────────────────────────────────────────────

function renderClaude(c: NonNullable<CostReport["claude"]>, out: string[]): void {
  const priced = c.totals.filter((t) => t.priced);
  const unpriced = c.totals.filter((t) => !t.priced);
  if (c.totals.length === 0) {
    out.push(chalk.dim(`  No Claude Code requests (${grouped(c.transcripts)} transcripts read).`));
    return;
  }

  out.push(chalk.bold("Claude Code spend by model"));
  const label = (t: (typeof c.totals)[number]) =>
    `${t.model}${t.provider === "anthropic" ? "" : ` on ${PROVIDER_NAMES[t.provider]}`}${t.scope === "subagent" ? " (subagents)" : ""}`;
  out.push(...table(
    ["model", "sessions", "requests", "input", "cache read", "write 5m", "write 1h", "output", "total"],
    priced.map((t) => [
      label(t), grouped(t.sessions), grouped(t.requests),
      usd(t.usd.input), usd(t.usd.cacheRead), usd(t.usd.write5m), usd(t.usd.write1h), usd(t.usd.output), usd(totalUsd(t)),
    ]),
  ));
  const sum = { input: 0, cacheRead: 0, write5m: 0, write1h: 0, output: 0 };
  for (const t of priced) for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += t.usd[k];
  out.push(`  ${chalk.bold("total")} ${usd(c.usd)}: input ${pct(sum.input, c.usd)}, cache read ${pct(sum.cacheRead, c.usd)}, ` +
    `cache write ${pct(sum.write5m + sum.write1h, c.usd)}, output ${pct(sum.output, c.usd)}`);
  for (const t of unpriced) {
    out.push(chalk.dim(`  ${label(t)} (unknown model: tokens only): ${grouped(t.requests)} requests, input ${tokens(t.tokens.input)}, ` +
      `cache read ${tokens(t.tokens.cacheRead)}, cache write ${tokens(t.tokens.write5m + t.tokens.write1h)}, output ${tokens(t.tokens.output)}`));
  }
  const clouds = [...new Set(c.totals.map((t) => t.provider).filter((p) => p !== "anthropic"))].map((p) => PROVIDER_NAMES[p]);
  if (clouds.length > 0) {
    out.push(chalk.dim(`  ${clouds.join(" and ")} rows are at Anthropic's list prices: the provider bills its own, which can differ (a regional endpoint can cost more).`));
  }

  out.push("", chalk.bold("Cache-expiry tax") + chalk.dim("  main conversations: a 50k+ token rewrite after a gap longer than the cache lifetime"));
  const e = c.expiry;
  out.push(e.total.count === 0
    ? "  none"
    : `  ${grouped(e.total.count)} rewrites, ${usd(e.total.usd)} (${pct(e.total.usd, c.usd)} of Claude spend): ` +
      `5m cache ${grouped(e["5m"].count)} (${usd(e["5m"].usd)}), 1h cache ${grouped(e["1h"].count)} (${usd(e["1h"].usd)})`);

  const g = c.growth;
  const grown = GROWTH_SOURCES.reduce((n, s) => n + g.tokens[s], 0);
  out.push("", chalk.bold("Context growth by source") +
    chalk.dim(`  main conversations: what ${grouped(g.requests)} cache writes under 50k tokens added`));
  if (g.requests === 0) out.push("  none");
  else {
    const toolKinds = TOOL_KIND_ORDER.filter((k) => g.toolTokens[k] > 0).sort((a, b) => g.toolTokens[b] - g.toolTokens[a]);
    out.push(...table(
      ["source", "tokens", "share", "cost"],
      [...GROWTH_SOURCES].sort((a, b) => g.tokens[b] - g.tokens[a]).map((s) => [s, tokens(g.tokens[s]), pct(g.tokens[s], grown), usd(g.usd[s])]),
    ));
    if (toolKinds.length > 0) {
      out.push(chalk.dim(`  tool results by kind: ${toolKinds.map((k) => `${k} ${pct(g.toolTokens[k], grown)}`).join(", ")}`));
    }
  }

  const o = c.output;
  const outTokens = o.tokens.thinking + o.tokens.edit + o.tokens.other;
  out.push("", chalk.bold("Output") + chalk.dim("  hidden thinking is output tokens beyond the visible text and tool calls"));
  out.push(...table(
    ["part", "tokens", "share", "cost"],
    ([["hidden thinking", "thinking"], ["edit payloads", "edit"], ["other", "other"]] as const)
      .map(([name, k]) => [name, tokens(o.tokens[k]), pct(o.tokens[k], outTokens), usd(o.usd[k])]),
  ));

  const s = c.switches;
  out.push("", chalk.bold("Cache resets from switches") + chalk.dim("  main conversations: the cache write right after a change"));
  const rows = ([["model", s.model], ["effort", s.effort], ["fast mode", s.speed]] as const).filter(([, v]) => v.count > 0);
  if (rows.length === 0) out.push("  none");
  else out.push(...table(["switch", "count", "cost"], rows.map(([name, v]) => [name, grouped(v.count), usd(v.usd)])));
}

function renderCodex(c: NonNullable<CostReport["codex"]>, out: string[]): void {
  const unit = c.prices.custom ? "at your --codex-prices" : "relative units, not dollars";
  out.push(chalk.bold("Codex spend by model") +
    chalk.dim(`  ${unit}: input ${c.prices.input}, cached ${c.prices.cached}, output ${c.prices.output} per million tokens`));
  if (c.totals.length === 0) {
    out.push(chalk.dim(`  No Codex requests (${grouped(c.rollouts)} rollouts read).`));
    return;
  }
  out.push(...table(
    ["model", "sessions", "requests", "input", "cached", "output", "total"],
    c.totals.map((t) => [t.model, grouped(t.sessions), grouped(t.requests), units(t.cost.input), units(t.cost.cached), units(t.cost.output),
      units(t.cost.input + t.cost.cached + t.cost.output)]),
  ));
  const o = c.output.tokens;
  const all = o.thinking + o.edit + o.other;
  out.push(chalk.dim(`  output ${tokens(all)} tokens: reasoning ${pct(o.thinking, all)}, edit payloads ${pct(o.edit, all)}, other ${pct(o.other, all)}`));
}

function renderToolOutput(report: CostReport, out: string[]): void {
  const sum = emptyKindTotals();
  for (const part of [report.claude?.toolOutput, report.codex?.toolOutput]) {
    if (!part) continue;
    for (const k of TOOL_KIND_ORDER) {
      sum[k].calls += part[k].calls;
      sum[k].chars += part[k].chars;
    }
  }
  const rows = kindRows(sum);
  const all = rows.reduce((n, r) => n + r.tokens, 0);
  if (out[out.length - 1] !== "") out.push("");
  out.push(chalk.bold("Tool output by kind") + chalk.dim("  every tool result, tokens estimated as characters / 4"));
  if (rows.length === 0) out.push("  none");
  else out.push(...table(["kind", "calls", "tokens", "share"], rows.map((r) => [r.kind, grouped(r.calls), tokens(r.tokens), pct(r.tokens, all)])));
}

export function renderCostText(report: CostReport): string[] {
  const out: string[] = [];
  const since = new Date(report.sinceMs).toISOString().slice(0, 10);
  out.push(chalk.bold(`ix cost`) + chalk.dim(`  last ${report.days} days (since ${since}), list prices, from this machine's transcripts`), "");
  if (report.claude) {
    renderClaude(report.claude, out);
    out.push("");
  }
  if (report.codex) {
    renderCodex(report.codex, out);
  }
  renderToolOutput(report, out);
  if (report.claude && report.claude.totals.length > 0) {
    out.push("", chalk.dim("Prompt-cache lifetime: `ix cost policy` replays these sessions under a 5-minute and a 1-hour cache."));
  }
  return out;
}

// ── ix cost: json ───────────────────────────────────────────────────────────

export function costJson(report: CostReport): unknown {
  const c = report.claude;
  const x = report.codex;
  const kindJson = (t: Record<ToolKind, KindTotals>) =>
    Object.fromEntries(kindRows(t).map((r) => [r.kind, { calls: r.calls, tokens: Math.round(r.tokens) }]));
  const growthJson = (rec: Record<GrowthSource, number>, f: (n: number) => number) =>
    Object.fromEntries(GROWTH_SOURCES.map((s) => [GROWTH_KEYS[s], f(rec[s])]));
  return {
    schema: "ix-cost/1",
    window: { days: report.days, since: new Date(report.sinceMs).toISOString(), until: new Date(report.untilMs).toISOString() },
    claude: c && {
      transcripts: c.transcripts,
      usd: round(c.usd),
      models: c.totals.map((t) => ({
        model: t.model,
        provider: t.provider,
        scope: t.scope,
        priced: t.priced,
        sessions: t.sessions,
        requests: t.requests,
        tokens: { ...t.tokens },
        usd: t.priced ? { input: round(t.usd.input), cacheRead: round(t.usd.cacheRead), write5m: round(t.usd.write5m), write1h: round(t.usd.write1h), output: round(t.usd.output), total: round(totalUsd(t)) } : null,
      })),
      cacheExpiry: { total: countAndUsd(c.expiry.total), ttl5m: countAndUsd(c.expiry["5m"]), ttl1h: countAndUsd(c.expiry["1h"]) },
      contextGrowth: {
        requests: c.growth.requests,
        tokens: growthJson(c.growth.tokens, Math.round),
        usd: growthJson(c.growth.usd, round),
        toolResultTokens: Object.fromEntries(TOOL_KIND_ORDER.filter((k) => c.growth.toolTokens[k] > 0).map((k) => [k, Math.round(c.growth.toolTokens[k])])),
      },
      output: {
        tokens: { thinking: Math.round(c.output.tokens.thinking), edit: Math.round(c.output.tokens.edit), other: Math.round(c.output.tokens.other) },
        usd: { thinking: round(c.output.usd.thinking), edit: round(c.output.usd.edit), other: round(c.output.usd.other) },
        unpricedTokens: c.output.unpricedTokens,
      },
      switches: { model: countAndUsd(c.switches.model), effort: countAndUsd(c.switches.effort), speed: countAndUsd(c.switches.speed), any: countAndUsd(c.switches.any) },
      toolOutput: kindJson(c.toolOutput),
    },
    codex: x && {
      rollouts: x.rollouts,
      unit: x.prices.custom ? "custom" : "relative",
      prices: { input: x.prices.input, cached: x.prices.cached, output: x.prices.output },
      cost: round(x.cost),
      models: x.totals.map((t) => ({
        model: t.model,
        sessions: t.sessions,
        requests: t.requests,
        tokens: { ...t.tokens },
        cost: { input: round(t.cost.input), cached: round(t.cost.cached), output: round(t.cost.output) },
      })),
      output: {
        tokens: { thinking: Math.round(x.output.tokens.thinking), edit: Math.round(x.output.tokens.edit), other: Math.round(x.output.tokens.other) },
        cost: { thinking: round(x.output.cost.thinking), edit: round(x.output.cost.edit), other: round(x.output.cost.other) },
      },
      toolOutput: kindJson(x.toolOutput),
    },
  };
}

// ── ix cost policy ──────────────────────────────────────────────────────────

/** The settings `ix cost policy` recommends, in the order it reports and applies them. */
const SETTING_KEYS = ["promptCacheTtl", "subagentPromptCacheTtl"] as const;
type SettingKey = (typeof SETTING_KEYS)[number];

const HEADLESS_ENV = "CLAUDE_CODE_PROMPT_CACHE_TTL=5m";

export interface PolicyResult {
  readonly days: number;
  readonly sinceMs: number;
  readonly untilMs: number;
  readonly report: PolicyReport;
}

export async function buildPolicy(
  days: number,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
  settings: CacheSettings = {},
): Promise<PolicyResult> {
  const sinceMs = now - days * DAY_MS;
  const files = findClaudeTranscripts(join(claudeConfigDir(env), "projects"), { sinceMs });
  const scan = await scanClaude(files, sinceMs);
  return { days, sinceMs, untilMs: now, report: policyReport(scan, settings) };
}

function recommendationFor(report: PolicyReport, key: SettingKey): Recommendation {
  return key === "promptCacheTtl" ? report.main : report.subagents;
}

/** Main conversations on the 1-hour cache: a subscription within plan usage. */
function subscriptionTotals(report: PolicyReport): { sessions: number; replay5mUsd: number; replay1hUsd: number } | undefined {
  const subs = report.groups.filter((g) => g.scope === "main" && g.billing === "1h");
  if (subs.length === 0) return undefined;
  return {
    sessions: subs.reduce((n, g) => n + g.sessions, 0),
    replay5mUsd: subs.reduce((n, g) => n + g.replay5mUsd, 0),
    replay1hUsd: subs.reduce((n, g) => n + g.replay1hUsd, 0),
  };
}

/** Claude Code's own check that a run writes to the 1-hour cache. */
const VERIFY_1H = 'claude -p "hello" --output-format json';

/** "Bedrock sessions" / "Bedrock and Vertex AI sessions" when any were replayed, else undefined. */
function cloudSessions(report: PolicyReport): string | undefined {
  const names = (["bedrock", "vertex"] as const).filter((p) => report.providers[p] > 0).map((p) => PROVIDER_NAMES[p]);
  return names.length > 0 ? `${names.join(" and ")} sessions` : undefined;
}

const PER_TOKEN_NOTE =
  "* A main conversation counts as per-token when it wrote only 5-minute cache entries. A subscription session run with " +
  "CLAUDE_CODE_PROMPT_CACHE_TTL=5m or FORCE_PROMPT_CACHING_5M writes those too, so it can land in a 5m (per-token) row.";

function groupLabel(g: PolicyGroup): string {
  const configured = g.billing === "1h-configured";
  if (g.scope === "subagent") return `subagents, ${configured ? "1h (configured)" : g.billing}`;
  return `${g.mode}, ${g.billing === "5m" ? "5m (per-token)*" : configured ? "1h (configured)" : "1h (subscription)"}`;
}

/** Why `key` is not recommended, in words. */
function notRecommended(key: SettingKey, rec: Recommendation): string {
  const who = key === "promptCacheTtl" ? "your interactive sessions" : "your subagents";
  if (!rec.basis) {
    return key === "promptCacheTtl"
      ? "there are no per-token interactive sessions to change (a subscription already gets the 1-hour cache)"
      : "there are no subagents on the 5-minute cache to change";
  }
  return rec.savingUsd > 0
    ? `the 1-hour replay beats the 5-minute replay but not what ${who} recorded on the 5-minute cache`
    : `the replay says the 1-hour cache would not have been cheaper for ${who}`;
}

export function renderPolicyText(p: PolicyResult, settingsPath: string): string[] {
  const { report } = p;
  const out: string[] = [chalk.bold("ix cost policy") +
    chalk.dim(`  Claude Code prompt-cache lifetime, last ${p.days} days, main conversations and subagents replayed at list prices`), ""];
  if (report.groups.length === 0) {
    out.push(`No Claude Code sessions with a priced request in the last ${p.days} days.`);
    return out;
  }
  out.push(...table(
    ["transcripts", "count", "requests", "as recorded", "replay 5m", "replay 1h", "1h vs 5m"],
    report.groups.map((g) => [groupLabel(g), grouped(g.sessions), grouped(g.requests), usd(g.billedUsd), usd(g.replay5mUsd), usd(g.replay1hUsd),
      signedPct(g.replay1hUsd - g.replay5mUsd, g.replay5mUsd)]),
  ), "");

  // How the 1-hour cache compares, for a group that ran on 5 minutes:
  // "$1,419 over these 30 days, against $1,949 replayed on the 5-minute cache (-27%) and $1,830 as recorded (-22%)";
  // and for one that ran on the 1-hour cache, where what it recorded is the 1-hour side.
  const versus = (rec: Recommendation): string => {
    const g = rec.basis!;
    if (g.billing === "5m") {
      return `${usd(g.replay1hUsd)} over these ${p.days} days, against ${usd(g.replay5mUsd)} replayed on the 5-minute cache ` +
        `(${signedPct(-rec.savingUsd, g.replay5mUsd)}) and ${usd(g.billedUsd)} as recorded (${signedPct(-rec.savingVsRecordedUsd, g.billedUsd)})`;
    }
    return `${usd(g.billedUsd)} as recorded over these ${p.days} days (${usd(g.replay1hUsd)} replayed), against ${usd(g.replay5mUsd)} ` +
      `replayed on the 5-minute cache (${signedPct(-rec.savingVsRecordedUsd, g.replay5mUsd)} as recorded, ${signedPct(-rec.savingUsd, g.replay5mUsd)} replayed)`;
  };
  // A setting already in force: what it does for the transcripts that ran on it.
  const configuredLine = (rec: Recommendation, key: SettingKey, who: string): string => {
    const where = `${chalk.cyan(`"${key}": "1h"`)} is set (${rec.configured})`;
    if (!rec.basis) return `${chalk.bold("Configured:")} ${where}; no ${who} in these ${p.days} days to measure it on.`;
    if (rec.basis.billing === "5m") {
      return `${chalk.bold("Configured:")} ${where}, after these sessions ran. On the 1-hour cache your ${who} come to ${versus(rec)}.`;
    }
    return `${chalk.bold("Configured:")} ${where}. On it your ${who} came to ${versus(rec)}.` +
      (rec.recommend ? "" : " The 5-minute cache would have been cheaper for them.");
  };

  const main = report.main;
  if (main.configured) {
    out.push(configuredLine(main, "promptCacheTtl", "interactive sessions"));
  } else if (main.basis) {
    if (main.recommend) {
      out.push(`${chalk.bold("Per-token:")} set ${chalk.cyan('"promptCacheTtl": "1h"')} in ${settingsPath}. ` +
        `On the 1-hour cache your interactive sessions come to ${versus(main)}.`);
      out.push(`  Headless and CI runs (claude -p, the SDKs) should keep the 5-minute cache: set ${chalk.cyan(HEADLESS_ENV)} there.`);
    } else {
      out.push(`${chalk.bold("Per-token:")} no change. On the 1-hour cache your interactive sessions come to ${versus(main)}.`);
    }
  }
  const subs = subscriptionTotals(report);
  if (subs) {
    out.push(`${chalk.bold("Subscription:")} already 1h within plan usage; overage drops to 5m. ` +
      `On the 5-minute cache, these ${grouped(subs.sessions)} sessions would have cost ${usd(subs.replay5mUsd)} (${usd(subs.replay1hUsd)} on the 1-hour cache).`);
  }

  const sub = report.subagents;
  if (sub.configured) {
    out.push(configuredLine(sub, "subagentPromptCacheTtl", "subagents"));
  } else if (sub.basis) {
    const count = grouped(sub.basis.sessions);
    if (sub.recommend) {
      out.push(`${chalk.bold("Subagents:")} set ${chalk.cyan('"subagentPromptCacheTtl": "1h"')} in ${settingsPath}. Claude Code gives subagents ` +
        `the 5-minute cache on every plan; on the 1-hour cache these ${count} subagents come to ${versus(sub)}.`);
      out.push(`  One run can still choose its own with ${chalk.cyan(SUBAGENT_ENV)}.`);
    } else {
      out.push(`${chalk.bold("Subagents:")} no change. On the 1-hour cache these ${count} subagents come to ${versus(sub)}.`);
    }
  }
  if ((main.recommend && !main.configured) || (sub.recommend && !sub.configured)) {
    out.push(chalk.dim("Apply with: ix cost policy --apply (each setting is confirmed on its own)"));
  }
  if (report.latestVersion && !supportsPromptCacheTtl(report.latestVersion)) {
    out.push(chalk.yellow(`promptCacheTtl and subagentPromptCacheTtl need Claude Code 2.1.242 or later; the newest session here was written by ${report.latestVersion}.`));
  }
  const partner = cloudSessions(report);
  if (partner) {
    out.push(chalk.yellow(`${partner}: whether the 1-hour cache is offered depends on the model and the region. ` +
      `After setting it, check that a new run writes to it: \`${VERIFY_1H}\` should show usage.cache_creation.ephemeral_1h_input_tokens above 0.`));
  }
  if (report.groups.some((g) => g.scope === "main" && g.billing === "5m")) out.push("", chalk.dim(PER_TOKEN_NOTE));
  return out;
}

export function policyJson(p: PolicyResult): Record<string, unknown> {
  const { report } = p;
  const subs = subscriptionTotals(report);
  const rec = (key: SettingKey, extra: Record<string, unknown> = {}) => {
    const r = recommendationFor(report, key);
    return {
      value: r.recommend ? "1h" : null,
      configured: r.configured ?? null,
      savingUsd: round(r.savingUsd),
      savingPct: round(r.savingPct),
      savingVsRecordedUsd: round(r.savingVsRecordedUsd),
      savingVsRecordedPct: round(r.savingVsRecordedPct),
      ...extra,
    };
  };
  return {
    schema: "ix-cost-policy/1",
    window: { days: p.days, since: new Date(p.sinceMs).toISOString(), until: new Date(p.untilMs).toISOString() },
    groups: report.groups.map((g) => ({
      scope: g.scope,
      mode: g.mode ?? null,
      billing: g.billing,
      sessions: g.sessions,
      requests: g.requests,
      billedUsd: round(g.billedUsd),
      replay5mUsd: round(g.replay5mUsd),
      replay1hUsd: round(g.replay1hUsd),
    })),
    recommendations: {
      promptCacheTtl: rec("promptCacheTtl", { headlessEnv: report.main.recommend && !report.main.configured ? HEADLESS_ENV : null }),
      subagentPromptCacheTtl: rec("subagentPromptCacheTtl"),
    },
    subscription: subs && { sessions: subs.sessions, replay5mUsd: round(subs.replay5mUsd), replay1hUsd: round(subs.replay1hUsd) },
    claudeCodeVersion: report.latestVersion ?? null,
  };
}

/** `20261202T171530Z`: the moment, sortable, safe in a file name. */
function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

export interface ApplyResult {
  /** The keys whose value this changed; empty when the file already had every value. */
  readonly changed: readonly string[];
  /** The copy of the file as it was, when there was one and something changed. */
  readonly backup?: string;
}

/**
 * The file `path` names: through any symbolic link, so a settings file kept
 * in a dotfiles repository (stow, chezmoi) is written where it lives instead
 * of being replaced by a copy. A link to a file not created yet resolves to
 * where that file will be.
 */
function realTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  let target = path;
  for (let hops = 0; hops < 40; hops++) {
    let link: string;
    try {
      if (!lstatSync(target).isSymbolicLink()) return target;
      link = readlinkSync(target);
    } catch {
      return target;
    }
    target = resolve(dirname(target), link);
  }
  throw new Error(`${path}: too many levels of symbolic links`);
}

/**
 * Set `values` in a Claude Code settings file and nothing else: every other
 * key keeps its value and place, and a key already set keeps its place. The
 * old file is copied to `<path>.bak-ix-<time>` first, once, whatever number
 * of keys change; a file that does not exist is created. The new file
 * replaces the old one in a single rename, with the old one's permissions and
 * through a symbolic link if `path` is one; a failed write leaves the old
 * file and no temp file. A file that is not a JSON object is left alone (the
 * error says why).
 */
export function applyCacheSettings(path: string, values: Readonly<Record<string, string>>, now: Date = new Date()): ApplyResult {
  const target = realTarget(path);
  let text: string | undefined;
  try {
    text = readFileSync(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  let settings: Record<string, unknown> = {};
  if (text !== undefined && text.trim() !== "") {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${path} does not hold a JSON object`);
    settings = parsed as Record<string, unknown>;
  }
  const changed = Object.keys(values).filter((key) => settings[key] !== values[key]);
  if (changed.length === 0) return { changed };

  let backup: string | undefined;
  let mode: number | undefined;
  if (text !== undefined) {
    mode = statSync(target).mode & 0o777;
    const base = `${path}.bak-ix-${stamp(now)}`;
    backup = base;
    for (let i = 1; existsSync(backup); i++) backup = `${base}-${i}`;
    copyFileSync(target, backup, constants.COPYFILE_EXCL);
  }
  for (const key of changed) settings[key] = values[key];
  writeFileAtomic(target, `${JSON.stringify(settings, null, 2)}\n`, mode);
  return { changed, backup };
}

export interface PolicyDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => number;
  /** Whether a person can answer a question on this terminal. */
  readonly interactive: boolean;
  /**
   * The terminal for this run's questions. `ask` resolves null for no answer
   * (Ctrl-C, end of input), which counts as no; once it has, every later
   * question gets null too.
   */
  readonly terminal: () => { ask: (question: string) => Promise<string | null>; close: () => void };
  /** Where Ix keeps its state (`costPolicyStatePath` is under it). */
  readonly ixHome: () => string;
}

const DEFAULT_DEPS: PolicyDeps = {
  env: process.env,
  now: () => Date.now(),
  ixHome,
  get interactive() {
    return process.stdin.isTTY === true;
  },
  terminal: terminalAsk,
};

export interface PolicyCommandOptions {
  readonly days: number;
  readonly apply?: boolean;
  readonly yes?: boolean;
  readonly json?: boolean;
}

type ApplyStatus = "applied" | "already-set" | "declined" | "refused";

/**
 * `ix cost policy`. Returns the exit code: 1 for `--yes` without `--apply`,
 * and when `--apply` changed nothing because nothing was recommended (and
 * nothing was already in force), there was no terminal to confirm on, or the
 * file could not be written; 0 otherwise, a person declining (or giving no
 * answer) included.
 */
export async function runPolicy(opts: PolicyCommandOptions, deps: PolicyDeps = DEFAULT_DEPS): Promise<number> {
  if (opts.yes && !opts.apply) {
    console.error(chalk.red("Error:"), "--yes only goes with --apply: it applies the recommended settings without asking. Nothing was changed.");
    return 1;
  }
  const settingsPath = join(claudeConfigDir(deps.env), "settings.json");
  const statePath = costPolicyStatePath(deps.ixHome());
  const result = await buildPolicy(opts.days, deps.env, deps.now(), readCacheSettings(settingsPath, deps.env, statePath));
  const say = (line: string) => (opts.json ? console.error(line) : console.log(line));
  if (!opts.json) for (const line of renderPolicyText(result, settingsPath)) console.log(line);
  if (!opts.apply) {
    if (opts.json) printJson(policyJson(result));
    return 0;
  }

  const status: Partial<Record<SettingKey, { status: ApplyStatus; reason?: string }>> = {};
  const finish = (code: number, backupPath?: string): number => {
    if (opts.json) {
      printJson({ ...policyJson(result), apply: { settingsPath, ...(backupPath ? { backupPath } : {}), settings: status } });
    }
    return code;
  };
  if (!opts.json) console.log("");

  const wanted: SettingKey[] = [];
  let inForce = 0;
  for (const key of SETTING_KEYS) {
    const rec = recommendationFor(result.report, key);
    if (rec.configured) {
      // Nothing to write: it is already asked for, in the settings or the environment.
      status[key] = { status: "already-set", reason: `set in ${rec.configured}` };
      say(`${key} is already "1h" (${rec.configured}).`);
      inForce += 1;
      continue;
    }
    if (rec.recommend) {
      wanted.push(key);
      continue;
    }
    const reason = notRecommended(key, rec);
    status[key] = { status: "refused", reason };
    say(chalk.red("Not applied:") + ` ${key}: ${reason}.`);
  }
  if (wanted.length === 0) return finish(inForce > 0 ? 0 : 1);
  if (!opts.yes && !deps.interactive) {
    const reason = "no terminal to confirm on; pass --yes to apply without asking";
    for (const key of wanted) status[key] = { status: "refused", reason };
    say(chalk.red("Not applied:") + ` ${reason}.`);
    return finish(1);
  }

  const accepted: SettingKey[] = [];
  const terminal = opts.yes ? undefined : deps.terminal();
  try {
    for (const key of wanted) {
      const answer = terminal ? await terminal.ask(`Set "${key}": "1h" in ${settingsPath}? [y/N] `) : "y";
      if (answer !== null && /^y(es)?$/i.test(answer.trim())) accepted.push(key);
      else status[key] = { status: "declined" };
    }
  } finally {
    terminal?.close();
  }
  if (accepted.length === 0) {
    say("Left unchanged.");
    return finish(0);
  }

  let applied: ApplyResult;
  try {
    applied = applyCacheSettings(settingsPath, Object.fromEntries(accepted.map((key) => [key, "1h"])), new Date(deps.now()));
  } catch (err) {
    const reason = `could not update ${settingsPath}: ${(err as Error).message}`;
    for (const key of accepted) status[key] = { status: "refused", reason };
    say(chalk.red("Not applied:") + ` ${reason}`);
    return finish(1);
  }
  const changed = accepted.filter((key) => applied.changed.includes(key));
  for (const key of accepted) {
    status[key] = { status: changed.includes(key) ? "applied" : "already-set" };
    if (!changed.includes(key)) say(`${settingsPath} already sets "${key}": "1h".`);
  }
  if (changed.length > 0) {
    say(chalk.green(`Set ${changed.map((key) => `"${key}": "1h"`).join(" and ")} in ${settingsPath}`) +
      (applied.backup ? chalk.dim(` (previous file: ${applied.backup})`) : "") + ".");
    say("New Claude Code sessions pick it up." + (changed.includes("promptCacheTtl") ? ` For headless and CI runs, set ${HEADLESS_ENV}.` : ""));
    const partner = cloudSessions(result.report);
    if (partner) say(`${partner}: check that the 1-hour cache is offered for your model and region: \`${VERIFY_1H}\` should show ephemeral_1h_input_tokens above 0.`);
  }
  if (changed.includes("promptCacheTtl")) {
    // The sessions that follow write to the 1-hour cache because of this, not a subscription.
    try {
      recordPerTokenApply(statePath, new Date(deps.now()));
    } catch (err) {
      say(chalk.yellow(`Could not record the change in ${statePath}: ${(err as Error).message}`));
    }
  }
  return finish(0, applied.backup);
}

// ── ix cost audit ───────────────────────────────────────────────────────────

export interface AuditResult {
  readonly days: number;
  readonly sinceMs: number;
  readonly untilMs: number;
  readonly claude: ClaudeAudit;
  readonly codex: CodexAudit;
  readonly codexPrices: CodexPrices;
}

export async function buildAudit(days: number, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<AuditResult> {
  const sinceMs = now - days * DAY_MS;
  const [claude, codex] = await Promise.all([
    auditClaude(findClaudeTranscripts(join(claudeConfigDir(env), "projects"), { sinceMs }), sinceMs, days, claudeConfigDir(env)),
    auditCodex(findCodexRollouts(join(codexHome(env), "sessions"), sinceMs), sinceMs, days, RELATIVE_CODEX_PRICES),
  ]);
  return { days, sinceMs, untilMs: now, claude, codex, codexPrices: RELATIVE_CODEX_PRICES };
}

const AUDIT_ROWS = 15;

function auditRows(all: readonly AuditItem[], money: (n: number) => string, out: string[]): void {
  const items = all.slice(0, AUDIT_ROWS);
  const rows = items.map((i) => [i.label, grouped(i.sessions), tokens(i.tokens), money(i.perMonth)]);
  const [head, ...lines] = table(["item", "sessions", "tokens each", "per month"], rows);
  out.push(head);
  lines.forEach((line, n) => {
    const item = items[n];
    out.push(line, chalk.dim(`      ${item.path ? `${item.path}: ` : ""}${item.suggestion}`));
  });
  const rest = all.slice(AUDIT_ROWS);
  if (rest.length > 0) {
    out.push(chalk.dim(`  ${rest.length} smaller items, ${money(rest.reduce((n, i) => n + i.perMonth, 0))} per month together (--json lists them).`));
  }
}

/** Codex's relative units: small numbers keep two significant digits. */
function smallUnits(n: number): string {
  return n > 0 && n < 1 ? n.toPrecision(2) : units(n);
}

export function renderAuditText(a: AuditResult): string[] {
  const out: string[] = [chalk.bold("ix cost audit") +
    chalk.dim(`  what your own setup puts into every session, last ${a.days} days, cost per 30 days (nothing is changed)`), ""];
  out.push(chalk.bold("Claude Code") + chalk.dim("  main conversations, at list prices"));
  if (a.claude.sessions === 0) out.push(chalk.dim("  No Claude Code sessions in the window."));
  else {
    out.push(`  ${grouped(a.claude.sessions)} sessions; a new session's first request carries ${tokens(a.claude.startTokens)} tokens (median).`);
    out.push(chalk.dim("  Each item is written to the cache when it appears and after each compaction, and read on every request after."));
    auditRows(a.claude.items, usd, out);
  }
  out.push("", chalk.bold("Codex") + chalk.dim(`  relative units, not dollars: input ${a.codexPrices.input}, cached ${a.codexPrices.cached} per million tokens`));
  if (a.codex.sessions === 0) out.push(chalk.dim("  No Codex sessions in the window."));
  else {
    out.push(`  ${grouped(a.codex.sessions)} sessions.`);
    auditRows(a.codex.items, smallUnits, out);
  }
  return out;
}

export function auditJson(a: AuditResult): unknown {
  const item = (i: AuditItem, money: string) => ({
    kind: i.kind,
    label: i.label,
    path: i.path ?? null,
    sessions: i.sessions,
    tokens: Math.round(i.tokens),
    [money]: round(i.perMonth),
    suggestion: i.suggestion,
  });
  return {
    schema: "ix-cost-audit/1",
    window: { days: a.days, since: new Date(a.sinceMs).toISOString(), until: new Date(a.untilMs).toISOString() },
    claude: { sessions: a.claude.sessions, startTokens: Math.round(a.claude.startTokens), items: a.claude.items.map((i) => item(i, "usdPerMonth")) },
    codex: {
      sessions: a.codex.sessions,
      unit: "relative",
      prices: { input: a.codexPrices.input, cached: a.codexPrices.cached },
      items: a.codex.items.map((i) => item(i, "costPerMonth")),
    },
  };
}

// ── Registration ────────────────────────────────────────────────────────────

function daysOption(): Option {
  return new Option("--days <n>", "Days of history to read").default(30).argParser((v) => parseBudgetOption(v, "30"));
}

function jsonOption(): Option {
  return new Option("--json", "Print numbers as JSON (never transcript content)");
}

interface CostCommandOptions {
  days: number;
  project?: string;
  session?: string;
  harness: Harness;
  codexPrices?: CodexPrices;
  json?: boolean;
}

export function registerCostCommand(program: Command): void {
  const cmd = program
    .command("cost")
    .description("Coding-agent spend from the Claude Code and Codex transcripts on this machine, at list prices")
    .addOption(daysOption())
    .option("--project <substring>", "Only projects whose directory (Claude Code) or working directory (Codex) contains this")
    .option("--session <id>", "Only the session with this id (or id prefix)")
    .addOption(choiceOption("--harness <name>", "Which transcripts to read (claude|codex|all)", ["claude", "codex", "all"], "all"))
    .addOption(new Option("--codex-prices <list>", "Codex prices per million tokens as input,cached,output (default 1,0.05,8: relative units, not dollars)")
      .argParser(parseCodexPrices))
    .addOption(jsonOption())
    // Options before `policy` are this command's and options after it the
    // policy's own: `ix cost --days 7 policy --days 14` replays 14 days.
    .enablePositionalOptions()
    .action(async (opts: CostCommandOptions) => {
      const report = await buildCostReport(opts);
      if (opts.json) printJson(costJson(report));
      else for (const line of renderCostText(report)) console.log(line);
    });

  cmd
    .command("audit")
    .description("What your own setup (CLAUDE.md, memory, skills, MCP servers, Codex instructions) puts into every session, and what it costs")
    .addOption(daysOption())
    .addOption(jsonOption())
    .action(async (opts: { days: number; json?: boolean }) => {
      const result = await buildAudit(opts.days);
      if (opts.json) printJson(auditJson(result));
      else for (const line of renderAuditText(result)) console.log(line);
    });

  cmd
    .command("policy")
    .description("Replay Claude Code main conversations and subagents under a 5-minute and a 1-hour prompt cache and recommend the cheaper lifetime for each")
    .addOption(daysOption())
    .option("--apply", "Write the recommended promptCacheTtl and subagentPromptCacheTtl to Claude Code's settings.json, each confirmed on its own (backs up the old file)")
    .option("--yes", "Apply without asking (required when there is no terminal)")
    .addOption(jsonOption())
    .action(async (opts: PolicyCommandOptions) => {
      process.exitCode = await runPolicy(opts);
    });
}
