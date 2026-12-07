// Copyright 2026 Ix Infrastructure Inc.

import { describe, expect, it } from "vitest";
import { IxHttpError } from "../http-error.js";
import { isInFlightConnectionDrop, isPreConnectionFailure } from "../transport.js";

function withCode(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

describe("isInFlightConnectionDrop (Ix#1216)", () => {
  it("matches UND_ERR_SOCKET directly and wrapped in `fetch failed`", () => {
    const socket = withCode("UND_ERR_SOCKET", "other side closed");
    socket.name = "SocketError";
    expect(isInFlightConnectionDrop(socket)).toBe(true);

    const fetchFailed = new TypeError("fetch failed");
    (fetchFailed as { cause?: unknown }).cause = socket;
    expect(isInFlightConnectionDrop(fetchFailed)).toBe(true);
  });

  it("matches ECONNRESET and EPIPE, including ECONNRESET wrapped in `fetch failed`", () => {
    expect(isInFlightConnectionDrop(withCode("ECONNRESET", "read ECONNRESET"))).toBe(true);
    const reset = withCode("ECONNRESET", "read ECONNRESET");
    const fetchFailed = new TypeError("fetch failed");
    (fetchFailed as { cause?: unknown }).cause = reset;
    expect(isInFlightConnectionDrop(fetchFailed)).toBe(true);
    expect(isInFlightConnectionDrop(withCode("EPIPE", "write EPIPE"))).toBe(true);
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
      expect(isInFlightConnectionDrop(withCode(code))).toBe(false);
    }
  });

  it("does not classify timeouts as connection drops", () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(isInFlightConnectionDrop(timeout)).toBe(false);
    expect(isInFlightConnectionDrop(withCode("UND_ERR_HEADERS_TIMEOUT"))).toBe(false);
    expect(isInFlightConnectionDrop(withCode("UND_ERR_BODY_TIMEOUT"))).toBe(false);
  });

  it("stops at an HTTP error the backend answered, even with a body code", () => {
    const answered = new IxHttpError(500, JSON.stringify({ code: "query_timeout" }));
    expect(isInFlightConnectionDrop(answered)).toBe(false);
  });

  it("returns false for non-error values", () => {
    expect(isInFlightConnectionDrop(null)).toBe(false);
    expect(isInFlightConnectionDrop("boom")).toBe(false);
    expect(isInFlightConnectionDrop({})).toBe(false);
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
