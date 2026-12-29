// Copyright 2026 Ix Infrastructure Inc.

import { createReadStream } from "node:fs";

/**
 * Reading the JSON-lines transcripts `ix cost` works from: a line at a time,
 * and each value checked for the shape it is used as, since a transcript is
 * whatever the harness that wrote it wrote.
 */

export type Json = Record<string, unknown>;

/** `v` as an object, or undefined for anything else (an array included). */
export function obj(v: unknown): Json | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;
}

/** `v` as a token count: a positive finite number, else 0. */
export function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * The lines of a file, without holding the file in memory. Pieces of a line
 * longer than a chunk are joined once, at its end, rather than re-flattened
 * on every chunk.
 */
export async function* readLines(path: string): AsyncGenerator<string> {
  let parts: string[] = [];
  for await (const chunk of createReadStream(path, { encoding: "utf8", highWaterMark: 1 << 20 }) as AsyncIterable<string>) {
    let start = 0;
    let nl = chunk.indexOf("\n");
    while (nl !== -1) {
      parts.push(chunk.slice(start, nl));
      yield parts.length === 1 ? parts[0] : parts.join("");
      parts = [];
      start = nl + 1;
      nl = chunk.indexOf("\n", start);
    }
    if (start < chunk.length) parts.push(chunk.slice(start));
  }
  if (parts.length > 0) yield parts.join("");
}
