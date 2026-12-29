// Copyright 2026 Ix Infrastructure Inc.

import { isIxHttpError } from "./http-error.js";

/**
 * Failure codes that mean the request never reached the server.
 *
 * The connection was refused, the host did not resolve, or the connect phase
 * timed out — in every case nothing was transmitted, so a destructive request
 * provably did not run. That judgement is what lets `reset` distinguish "your
 * backend is not running" from "something may have been deleted".
 *
 * `UND_ERR_SOCKET` is deliberately NOT here even though `cli/errors.ts` counts
 * it as unreachable for rendering purposes. It means an established socket
 * closed without answering, so the request may well have been transmitted and
 * acted on — exactly the ambiguous case reset must not wave through.
 * `ECONNRESET` and `ETIMEDOUT` are absent for the same reason.
 *
 * Lives in `client/` rather than `cli/` so the HTTP client can use it without
 * pulling the CLI's presentation layer (chalk) into the `./client/*` export.
 */
export const PRE_CONNECTION_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * True when `err` (or any error in its `cause` chain — undici wraps the real
 * code one level down in a `TypeError: fetch failed`) proves nothing was sent.
 */
/**
 * `name` on the errors reset raises when an operation's outcome is unknown.
 *
 * These carry a `cause` so IX_DEBUG can show the transport failure, which puts
 * a code like UND_ERR_SOCKET one level below an error whose OWN message is the
 * thing the user must read. Without this marker `isBackendUnreachable` matches
 * on that cause and renders "start the backend, then check status" — turning
 * "do not repeat this reset" into an instruction to retry.
 */
export const RESET_RECONCILIATION_ERROR = "ResetReconciliationError";

export function isPreConnectionFailure(err: unknown): boolean {
  for (let e: unknown = err, hops = 0; e && hops < 5; hops++) {
    // The server answered: its body's `code` is not a socket code.
    if (isIxHttpError(e)) return false;
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && PRE_CONNECTION_CODES.has(code)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Failure codes for a connection that dropped AFTER the request was sent and
 * while its response was still in flight: the socket closed without a complete
 * answer. Unlike {@link PRE_CONNECTION_CODES}, the request may well have
 * reached the backend and been acted on, so these are not "the backend is not
 * running".
 *
 * This is the load signature behind Ix#1216: `ix verify` fans out one read per
 * (file, kind), and a busy/slow backend closes queued or slow connections,
 * which undici reports as `UND_ERR_SOCKET` (wrapped in `TypeError: fetch
 * failed`). The read path retries these once; callers classify a persistent
 * drop.
 *
 * This is the single canonical set: `api.ts` uses it for the one-shot read
 * retry and the verify command uses it for the `backend_connection_dropped`
 * classification, so the two cannot drift.
 */
export const DROPPED_CONNECTION_CODES: ReadonlySet<string> = new Set([
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "EPIPE",
]);

/**
 * True when `err` (or any error in its `cause` chain, up to five hops) carries
 * one of `codes`. undici wraps the real code one level down in a
 * `TypeError: fetch failed`; an Ix HTTP error (the server answered with a body
 * `code`) short-circuits the walk.
 */
export function hasConnectionErrorCode(
  err: unknown,
  codes: ReadonlySet<string> = DROPPED_CONNECTION_CODES,
): boolean {
  for (let e: unknown = err, hops = 0; e && hops < 5; hops++) {
    // The server answered: its body's `code` is not a socket code.
    if (isIxHttpError(e)) return false;
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && codes.has(code)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
