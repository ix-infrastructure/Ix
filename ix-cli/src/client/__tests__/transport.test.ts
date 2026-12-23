// Copyright 2026 Ix Infrastructure Inc.

import { describe, expect, it } from "vitest";
import { IxHttpError } from "../http-error.js";
import { DROPPED_CONNECTION_CODES, hasConnectionErrorCode, isPreConnectionFailure } from "../transport.js";

function withCode(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

describe("hasConnectionErrorCode and the shared DROPPED_CONNECTION_CODES (Ix#1216)", () => {
  it("matches UND_ERR_SOCKET directly and wrapped in `fetch failed`", () => {
    const socket = withCode("UND_ERR_SOCKET", "other side closed");
    socket.name = "SocketError";
    expect(hasConnectionErrorCode(socket)).toBe(true);

    const fetchFailed = new TypeError("fetch failed");
    (fetchFailed as { cause?: unknown }).cause = socket;
    expect(hasConnectionErrorCode(fetchFailed)).toBe(true);
  });

  it("matches ECONNRESET and EPIPE, including ECONNRESET wrapped in `fetch failed`", () => {
    expect(hasConnectionErrorCode(withCode("ECONNRESET", "read ECONNRESET"))).toBe(true);
    const reset = withCode("ECONNRESET", "read ECONNRESET");
    const fetchFailed = new TypeError("fetch failed");
    (fetchFailed as { cause?: unknown }).cause = reset;
    expect(hasConnectionErrorCode(fetchFailed)).toBe(true);
    expect(hasConnectionErrorCode(withCode("EPIPE", "write EPIPE"))).toBe(true);
  });

  it("does not classify pre-connection codes as in-flight drops", () => {
    for (const code of [
      "ECONNREFUSED",
      "ENOTFOUND",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "EAI_AGAIN",
      "UND_ERR_CONNECT_TIMEOUT",
    ]) {
      expect(hasConnectionErrorCode(withCode(code))).toBe(false);
    }
  });

  it("does not classify timeouts as connection drops", () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(hasConnectionErrorCode(timeout)).toBe(false);
    expect(hasConnectionErrorCode(withCode("UND_ERR_HEADERS_TIMEOUT"))).toBe(false);
    expect(hasConnectionErrorCode(withCode("UND_ERR_BODY_TIMEOUT"))).toBe(false);
  });

  it("stops at an HTTP error the backend answered, even with a body code", () => {
    const answered = new IxHttpError(500, JSON.stringify({ code: "query_timeout" }));
    expect(hasConnectionErrorCode(answered)).toBe(false);
  });

  it("returns false for non-error values", () => {
    expect(hasConnectionErrorCode(null)).toBe(false);
    expect(hasConnectionErrorCode("boom")).toBe(false);
    expect(hasConnectionErrorCode({})).toBe(false);
  });

  it("exports one canonical set the retry path and verify share", () => {
    expect([...DROPPED_CONNECTION_CODES].sort()).toEqual(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);
    for (const code of DROPPED_CONNECTION_CODES) {
      expect(hasConnectionErrorCode(withCode(code))).toBe(true);
    }
    // An explicit subset is honored (the generic helper is not locked to the default).
    expect(hasConnectionErrorCode(withCode("EPIPE"), new Set(["EPIPE"]))).toBe(true);
    expect(hasConnectionErrorCode(withCode("ECONNRESET"), new Set(["EPIPE"]))).toBe(false);
  });
});

describe("isPreConnectionFailure keeps the connect-phase boundary", () => {
  it("matches ECONNREFUSED wrapped in `fetch failed`", () => {
    const refused = withCode("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:1");
    const fetchFailed = new TypeError("fetch failed");
    (fetchFailed as { cause?: unknown }).cause = refused;
    expect(isPreConnectionFailure(fetchFailed)).toBe(true);
  });

  it("does not match UND_ERR_SOCKET (the request may have been sent)", () => {
    expect(isPreConnectionFailure(withCode("UND_ERR_SOCKET", "other side closed"))).toBe(false);
  });
});
