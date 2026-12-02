// Copyright 2026 Ix Infrastructure Inc.

import type { IxClient } from "../../client/api.js";
import { featureOff, markFeatureOff, routeMissing } from "../../client/features.js";
import type { ExpandResponse } from "../../client/types.js";

/** As `degree`: a backend without POST /v1/expand/many is not asked again for this long. */
const EXPAND_MANY_OFF_TTL_MS = 10 * 60 * 1000;

/**
 * Ids per request: Ix-memory's `expand_many_max_ids`. A backend that answers
 * fewer (it does at a high `limit`) lists the rest in `omittedIds`, and the
 * next request asks for them at the size it reported (`maxIds`).
 */
export const EXPAND_MANY_MAX_IDS = 200;

/** The arguments `client.expand` takes, shared by every id of one call. */
export interface ExpandArgs {
  direction: string;
  predicates?: string[];
  hops?: number;
  limit?: number;
}

/** One id's expand: what `client.expand` returned for it, or what it threw. */
export type Expanded = { ok: true; value: ExpandResponse } | { ok: false; error: unknown };

type ExpandClient = Pick<IxClient, "expand"> & Partial<Pick<IxClient, "expandMany" | "endpoint">>;

/**
 * `client.expand(id, args)` for every id, answered in order, in as few
 * requests as the backend allows: one `POST /v1/expand/many` per
 * `EXPAND_MANY_MAX_IDS` distinct ids, where it was one `/v1/expand` each. The
 * backend answers each id exactly as `/v1/expand` would, at one revision, so
 * callers see the same nodes and edges in the same order.
 *
 * Every id the batch does not answer is expanded on its own, `concurrency` at
 * a time, as the callers did before: all of them when the client has no
 * `expandMany`, the backend lacks the route (remembered for this endpoint for
 * `EXPAND_MANY_OFF_TTL_MS`) or the batch fails; the rest when an answer leaves
 * some out. One id's failure is that id's alone (`ok: false`), as it was.
 *
 * Removable fallback: once MIN_BACKEND_VERSION reaches the release that serves
 * `expand_many` (`expandMany` in client/features.ts), only the per-id retry of
 * unanswered ids needs to stay.
 */
export async function expandEach(
  client: ExpandClient,
  ids: string[],
  args: ExpandArgs,
  concurrency: number,
): Promise<Expanded[]> {
  if (ids.length === 0) return [];
  const distinct = [...new Set(ids)];
  const answered = await expandBatched(client, distinct, args);
  const rest = distinct.filter((id) => !answered.has(id));
  const singles = await mapLimit(rest, concurrency, (id) =>
    client.expand(id, args).then(
      (value): Expanded => ({ ok: true, value }),
      (error: unknown): Expanded => ({ ok: false, error }),
    ));
  rest.forEach((id, i) => answered.set(id, singles[i]!));
  return ids.map((id) => answered.get(id)!);
}

/** What the batch route answered, by id; empty when it was not used or failed. */
async function expandBatched(client: ExpandClient, ids: string[], args: ExpandArgs): Promise<Map<string, Expanded>> {
  const out = new Map<string, Expanded>();
  if (typeof client.expandMany !== "function") return out;
  const endpoint = String(client.endpoint);
  if (featureOff("expandMany", endpoint)) return out;
  let queue = ids;
  let size = EXPAND_MANY_MAX_IDS;
  try {
    while (queue.length > 0) {
      const chunk = queue.slice(0, size);
      const res = await client.expandMany.call(client, chunk, args);
      const asked = new Set(chunk);
      let progress = false;
      for (const result of res.results) {
        if (!asked.has(result.nodeId) || out.has(result.nodeId)) continue;
        out.set(result.nodeId, { ok: true, value: result });
        progress = true;
      }
      // An answer that answers nothing would loop forever; what is left is
      // expanded one id at a time.
      if (!progress) break;
      if (typeof res.maxIds === "number" && Number.isInteger(res.maxIds) && res.maxIds > 0) {
        size = Math.min(size, res.maxIds);
      }
      queue = [...chunk.filter((id) => !out.has(id)), ...queue.slice(chunk.length)];
    }
  } catch (err) {
    if (routeMissing("expandMany", err)) markFeatureOff("expandMany", endpoint, EXPAND_MANY_OFF_TTL_MS);
  }
  return out;
}

/** `fn` over `items`, at most `limit` at a time, results in order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}
