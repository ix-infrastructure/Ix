// Copyright 2026 Ix Infrastructure Inc.

import { InvalidArgumentError } from "commander";

/**
 * List prices for `ix cost`, in dollars per million tokens.
 *
 * Claude prices are the model reference bundled with Claude Code's claude-api
 * skill (models.md and its model table, cached 2026-11-03): input and output
 * per model, and the cache-read price where the reference names one. Cache
 * writes are the standard multiples of the input price, 1.25x for the
 * 5-minute cache and 2x for the 1-hour cache, which is exactly what the
 * reference lists where it spells them out (Claude Opus 5.5: $5 and $8 on a
 * $4 input; Claude Fable 5.2: $10 and $16 on $8). A cache read it does not
 * name is the standard 0.1x. A model missing from the table is reported in
 * tokens only: no price is better than a guessed one.
 *
 * OpenAI's prices for Codex's models are not in a form this file can cite, so
 * Codex is priced in relative units (input 1, cached input 0.05, output 8 per
 * million tokens) unless the caller supplies prices, and its units are never
 * added to Claude's dollars.
 */

/** Dollars per million tokens for each way a token is billed. */
export interface Rates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly write5m: number;
  readonly write1h: number;
}

interface ModelPrice {
  readonly base: Rates;
  /** Fast mode (`usage.speed: "fast"`) multiplies every rate by this. */
  readonly fast?: number;
  /** A prompt above `threshold` tokens multiplies every rate by `factor`. */
  readonly longPrompt?: { readonly threshold: number; readonly factor: number };
}

function rates(input: number, output: number, cacheRead = input * 0.1): Rates {
  return { input, output, cacheRead, write5m: input * 1.25, write1h: input * 2 };
}

const CLAUDE_PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-fable-5-2": { base: rates(8, 40, 0.2), fast: 2 },
  "claude-mythos-5-2": { base: rates(8, 40, 0.2), fast: 2 },
  "claude-fable-5-1": { base: rates(10, 50, 0.25) },
  "claude-mythos-5-1": { base: rates(10, 50, 0.25) },
  "claude-fable-5": { base: rates(10, 50, 1) },
  "claude-mythos-5": { base: rates(10, 50, 1) },
  "claude-opus-5-5": { base: rates(4, 20, 0.2), fast: 2 },
  "claude-opus-5": { base: rates(5, 25), fast: 2 },
  "claude-opus-4-8": { base: rates(5, 25), fast: 2 },
  "claude-opus-4-7": { base: rates(5, 25) },
  "claude-opus-4-6": { base: rates(5, 25) },
  "claude-sonnet-5-5": { base: rates(2, 10, 0.1) },
  "claude-sonnet-5": { base: rates(2, 10) },
  "claude-sonnet-4-6": { base: rates(3, 15) },
  "claude-haiku-5-5": { base: rates(0.1, 0.5), longPrompt: { threshold: 100_000, factor: 5 } },
  "claude-haiku-4-5": { base: rates(1, 5) },
};

/**
 * The model id a price is listed under: lower case, without a date snapshot
 * (`-20251001`), a context suffix (`[1m]`), or a cloud provider's wrapping:
 * Amazon Bedrock's `us.`/`us-gov.`/`eu.`/`apac.`/`global.anthropic.…-v1:0` and the ARN
 * of a foundation model or inference profile around it, Vertex AI's
 * `…@20251101` and `publishers/anthropic/models/…`.
 */
export function normalizeModel(model: string): string {
  // An application inference profile names no model: keep which profile it is
  // (region, the account's last digits, the profile id), so two do not merge.
  const app = /^arn:aws[\w-]*:bedrock:([^:]*):(\d*):application-inference-profile\/(.+)$/i.exec(model.trim());
  if (app) return `application-inference-profile ${app[1]}${app[2] ? ` …${app[2].slice(-4)}` : ""} ${app[3]}`.toLowerCase();
  return model
    .trim()
    .toLowerCase()
    .replace(/^.*\//, "") // an ARN or a resource path: the id is its last part
    .replace(/\[[^\]]*\]$/, "")
    .replace(/^(?:[a-z]{2,6}(?:-[a-z]+)?\.)?anthropic\./, "")
    .replace(/@.*$/, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/-\d{8}$/, "");
}

/** Where Claude ran: Anthropic's own API, Amazon Bedrock or Google's Vertex AI. */
export type Provider = "anthropic" | "bedrock" | "vertex";

export const PROVIDER_NAMES: Readonly<Record<Provider, string>> = { anthropic: "Anthropic", bedrock: "Bedrock", vertex: "Vertex AI" };

/**
 * The provider a request's model id or message id proves, if any: Bedrock's
 * ids (`anthropic.` with a region prefix, a `-v1:0` version, a `bedrock` ARN)
 * and message ids (`msg_bdrk_`), Vertex's `@` dates, `publishers/anthropic/`
 * paths and message ids (`msg_vrtx_`), and Anthropic's own message ids
 * (`msg_01…`, unprefixed). Current models on Vertex use the bare model id, so
 * a plain model id proves nothing on its own; then the message id decides.
 * Undefined when neither does: only then may the settings say.
 */
export function providerOf(model: string, messageId = ""): Provider | undefined {
  const m = model.trim().toLowerCase();
  if (/^arn:aws[\w-]*:bedrock:|^(?:[a-z]{2,6}(?:-[a-z]+)?\.)?anthropic\.|-v\d+:\d+$/.test(m) || messageId.startsWith("msg_bdrk_")) return "bedrock";
  if (m.includes("@") || m.startsWith("publishers/") || m.includes("/publishers/anthropic/") || messageId.startsWith("msg_vrtx_")) return "vertex";
  if (/^msg_[0-9A-Za-z]/.test(messageId)) return "anthropic";
  return undefined;
}

/** Each model string a transcript names, looked up once: a scan asks for the same few thousands of times. */
const lookedUp = new Map<string, ModelPrice | null>();

function priceOf(model: string): ModelPrice | undefined {
  let price = lookedUp.get(model);
  if (price === undefined) {
    price = CLAUDE_PRICES[normalizeModel(model)] ?? null;
    lookedUp.set(model, price);
  }
  return price ?? undefined;
}

/**
 * What one request of `model` costs per million tokens, or undefined for a
 * model with no list price here. `promptTokens` (input, cache reads and cache
 * writes together) matters only for a model priced by prompt size.
 */
export function claudeRates(model: string, speed?: string, promptTokens = 0): Rates | undefined {
  const price = priceOf(model);
  if (!price) return undefined;
  let factor = 1;
  if (speed === "fast" && price.fast) factor *= price.fast;
  if (price.longPrompt && promptTokens > price.longPrompt.threshold) factor *= price.longPrompt.factor;
  if (factor === 1) return price.base;
  const b = price.base;
  return {
    input: b.input * factor,
    output: b.output * factor,
    cacheRead: b.cacheRead * factor,
    write5m: b.write5m * factor,
    write1h: b.write1h * factor,
  };
}

/** A Claude request's tokens, by how they are billed. */
export interface ClaudeTokens {
  input: number;
  cacheRead: number;
  write5m: number;
  write1h: number;
  output: number;
}

export function emptyClaudeTokens(): ClaudeTokens {
  return { input: 0, cacheRead: 0, write5m: 0, write1h: 0, output: 0 };
}

/** Dollars for `tokens` at `r`, split the same way. */
export function claudeDollars(r: Rates, tokens: ClaudeTokens): ClaudeTokens {
  return {
    input: (tokens.input * r.input) / 1e6,
    cacheRead: (tokens.cacheRead * r.cacheRead) / 1e6,
    write5m: (tokens.write5m * r.write5m) / 1e6,
    write1h: (tokens.write1h * r.write1h) / 1e6,
    output: (tokens.output * r.output) / 1e6,
  };
}

export function addInto(into: ClaudeTokens, add: ClaudeTokens): void {
  into.input += add.input;
  into.cacheRead += add.cacheRead;
  into.write5m += add.write5m;
  into.write1h += add.write1h;
  into.output += add.output;
}

/** Codex prices per million tokens: uncached input, cached input, output (reasoning included). */
export interface CodexPrices {
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  /** False for the built-in relative units, true when the caller supplied prices. */
  readonly custom: boolean;
}

export const RELATIVE_CODEX_PRICES: CodexPrices = { input: 1, cached: 0.05, output: 8, custom: false };

/** Parse `--codex-prices input,cached,output`. */
export function parseCodexPrices(value: string): CodexPrices {
  const parts = value.split(",").map((p) => p.trim());
  const nums = parts.map((p) => (/^\d+(?:\.\d+)?$/.test(p) ? Number(p) : Number.NaN));
  if (nums.length !== 3 || nums.some((n) => !Number.isFinite(n))) {
    throw new InvalidArgumentError("must be three non-negative numbers, input,cached,output per million tokens (for example, 1.25,0.125,10)");
  }
  return { input: nums[0], cached: nums[1], output: nums[2], custom: true };
}
