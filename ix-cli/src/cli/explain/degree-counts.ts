// Copyright 2026 Ix Infrastructure Inc.

import type { IxClient } from "../../client/api.js";
import { featureOff, markFeatureOff, routeMissing } from "../../client/features.js";

/** As `ix rank`: a backend without POST /v1/degree is not asked again for this long. */
const DEGREE_UNUSABLE_TTL_MS = 10 * 60 * 1000;

/**
 * Distinct one-hop neighbours of each of `ids` over `predicates`, in one
 * request (POST /v1/degree, backend >= 1.0.33). Empty -- the caller measures
 * each node itself, as it did before -- when the client has no `degree`, the
 * backend lacks the route, the request fails, or the answer was cut short. A
 * node missing from the map is not known to be zero.
 */
export async function degreeCounts(
  client: Partial<Pick<IxClient, "degree" | "endpoint">>,
  ids: string[],
  opts: { direction: string; predicates: string[] },
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0 || typeof client.degree !== "function") return out;
  const endpoint = String(client.endpoint);
  if (featureOff("degree", endpoint)) return out;
  try {
    const res = await client.degree.call(client, [...new Set(ids)], { ...opts, distinct: true });
    if (!res || res.truncated === true || typeof res.counts !== "object" || res.counts === null) return out;
    for (const [id, n] of Object.entries(res.counts)) {
      if (typeof n === "number" && Number.isFinite(n) && n >= 0) out.set(id, n);
    }
  } catch (err) {
    if (routeMissing("degree", err)) markFeatureOff("degree", endpoint, DEGREE_UNUSABLE_TTL_MS);
  }
  return out;
}
