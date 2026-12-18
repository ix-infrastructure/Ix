// Copyright 2026 Ix Infrastructure Inc.

/**
 * Expands asked for at about the same moment, sent together.
 *
 * `ix context` and `ix trace` build their answer from many small expands, most
 * of them started together (a `Promise.all` over files or members, a walk's
 * next level). Each used to be its own `POST /v1/expand`. `expandSoon` takes
 * the same arguments as `IxClient.expand`, holds the request for a few
 * microtask turns while the rest of the burst arrives, and hands the burst to
 * `IxClient.expandEach`, which sends it as `POST /v1/expand/batch` requests
 * and falls back to single expands where the batch route cannot answer.
 *
 * Only for a caller that reads nothing but the nodes and the edges walked from
 * the seed, in the requested direction: a batch answer has no induced edges
 * (see `expandEach`). An edge from a neighbour back to the seed touches the
 * seed but is induced, not walked, on an `in` or `out` expand.
 *
 * A burst of one is sent as the single expand it always was, and so is every
 * expand once the backend is known not to serve the batch route. A client
 * without `expandEach` (a test double standing in for `IxClient`) gets plain
 * `expand` calls.
 */

import type { IxClient } from "./api.js";
import { featureOff } from "./features.js";
import type { ExpandRequest, ExpandResponse } from "./types.js";

/**
 * Microtask turns a burst may take to arrive: it is sent once it stops
 * growing for two turns, or after this many. Microtasks, not a timer, so a
 * test's fake timers cannot hold an expand back.
 */
const MAX_SETTLE_TURNS = 32;

/**
 * How many expands a walk keeps open once the batch route has answered: they
 * share requests, so more of them open costs round trips nothing. Bounded so a
 * capped walk does not fetch far past where it stops.
 */
export const EXPAND_BATCH_WINDOW = 64;

type ExpandOptions = Omit<ExpandRequest, "nodeId">;

/** What `expandSoon` needs of a client: `expand`, and the batch methods when it has them. */
type ExpandClient = Pick<IxClient, "expand"> & Partial<Pick<IxClient, "expandEach" | "expandBatchServed" | "endpoint">>;

interface Waiting {
  req: ExpandRequest;
  resolve: (answer: ExpandResponse) => void;
  reject: (err: unknown) => void;
}

interface Burst {
  waiting: Waiting[];
  scheduled: boolean;
}

const bursts = new WeakMap<object, Burst>();

function batchable(client: ExpandClient): client is ExpandClient & Pick<IxClient, "expandEach"> {
  return typeof client.expandEach === "function"
    && !featureOff("expandBatch", String(client.endpoint));
}

/** `client.expand(nodeId, opts)`, sent with the other expands asked for in the same burst. */
export function expandSoon(client: ExpandClient, nodeId: string, opts?: ExpandOptions): Promise<ExpandResponse> {
  if (!batchable(client)) return client.expand(nodeId, opts);
  let burst = bursts.get(client);
  if (!burst) bursts.set(client, (burst = { waiting: [], scheduled: false }));
  const promise = new Promise<ExpandResponse>((resolve, reject) => {
    burst.waiting.push({ req: { ...opts, nodeId }, resolve, reject });
  });
  schedule(client, burst);
  return promise;
}

function schedule(client: ExpandClient & Pick<IxClient, "expandEach">, burst: Burst): void {
  if (burst.scheduled) return;
  burst.scheduled = true;
  let seen = burst.waiting.length;
  let quiet = 0;
  let turns = 0;
  const turn = (): void => {
    turns++;
    if (burst.waiting.length === seen) quiet++;
    else { seen = burst.waiting.length; quiet = 0; }
    if (quiet < 2 && turns < MAX_SETTLE_TURNS) {
      queueMicrotask(turn);
      return;
    }
    burst.scheduled = false;
    flush(client, burst.waiting.splice(0));
  };
  queueMicrotask(turn);
}

function flush(client: ExpandClient & Pick<IxClient, "expandEach">, waiting: Waiting[]): void {
  if (waiting.length === 0) return;
  const alone = (w: Waiting): void => {
    const { nodeId, ...opts } = w.req;
    // A rejection reaches the caller; settle here, not inside a caller's then.
    let answer: Promise<ExpandResponse>;
    try {
      answer = client.expand(nodeId, opts);
    } catch (err) {
      w.reject(err);
      return;
    }
    answer.then(w.resolve, w.reject);
  };
  if (waiting.length === 1) {
    alone(waiting[0]!);
    return;
  }
  let answers: unknown;
  try {
    answers = client.expandEach(waiting.map((w) => w.req));
  } catch {
    answers = undefined;
  }
  // Anything but one answer per request (a stand-in for IxClient, say): ask
  // each one alone, as before.
  if (!Array.isArray(answers) || answers.length !== waiting.length) {
    for (const w of waiting) alone(w);
    return;
  }
  const each = answers as unknown[];
  waiting.forEach((w, i) => {
    Promise.resolve(each[i] as Promise<ExpandResponse>).then(w.resolve, w.reject);
  });
}

/**
 * How many expands to keep open at once: `normal` (what the caller always
 * used), or `EXPAND_BATCH_WINDOW` once this client's batch requests are being
 * answered. Until then the caller works as it always did, so a backend without
 * the route sees the same requests in the same rhythm.
 */
export function expandWidth(client: ExpandClient, normal: number): number {
  return client.expandBatchServed === true ? Math.max(normal, EXPAND_BATCH_WINDOW) : normal;
}
