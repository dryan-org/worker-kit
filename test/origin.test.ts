import { describe, expect, it } from "vitest";

import {
  isTransientOriginError,
  isTransientOriginStatus,
} from "../src/origin.ts";
import {
  groupCloudflareErrors,
  TRANSIENT_FINGERPRINT,
  type SentryEventLike,
} from "../src/sentry.ts";

describe("isTransientOriginStatus", () => {
  it.each([408, 425, 429, 500, 502, 503, 504, 520, 522, 524, 530])(
    "retries %i",
    (status) => {
      expect(isTransientOriginStatus(status)).toBe(true);
    },
  );
  it.each([200, 301, 400, 401, 403, 404, 409, 422, 531, 599])(
    "does not retry %i",
    (status) => {
      expect(isTransientOriginStatus(status)).toBe(false);
    },
  );
});

describe("isTransientOriginError", () => {
  it("reads status and statusCode", () => {
    expect(
      isTransientOriginError(Object.assign(new Error("x"), { status: 503 })),
    ).toBe(true);
    expect(
      isTransientOriginError(
        Object.assign(new Error("x"), { statusCode: 522 }),
      ),
    ).toBe(true);
    expect(
      isTransientOriginError(Object.assign(new Error("x"), { status: 404 })),
    ).toBe(false);
    expect(
      isTransientOriginError(Object.assign(new Error("x"), { status: "503" })),
    ).toBe(false);
  });

  it("recognises fetch network failures", () => {
    expect(isTransientOriginError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientOriginError(new TypeError("Failed to fetch"))).toBe(true);
    expect(
      isTransientOriginError(new TypeError("Network connection lost.")),
    ).toBe(true);
    expect(isTransientOriginError(new TypeError("x is not a function"))).toBe(
      false,
    );
    expect(isTransientOriginError(new Error("fetch failed"))).toBe(false);
  });

  it("recognises timeouts and aborts", () => {
    expect(
      isTransientOriginError(new DOMException("timed out", "TimeoutError")),
    ).toBe(true);
    expect(
      isTransientOriginError(new DOMException("aborted", "AbortError")),
    ).toBe(true);
    const named = new Error("t");
    named.name = "TimeoutError";
    expect(isTransientOriginError(named)).toBe(true);
  });

  it("walks cause", () => {
    const error = new Error("sync failed", {
      cause: new TypeError("fetch failed", { cause: new Error("ECONNRESET") }),
    });
    expect(isTransientOriginError(error)).toBe(true);
    expect(
      isTransientOriginError(new Error("outer", { cause: new Error("inner") })),
    ).toBe(false);
  });

  it("requires every AggregateError member to be transient", () => {
    const bad = Object.assign(new Error("x"), { status: 502 });
    expect(isTransientOriginError(new AggregateError([bad, bad], "f"))).toBe(
      true,
    );
    expect(
      isTransientOriginError(new AggregateError([bad, new Error("y")], "f")),
    ).toBe(false);
    expect(isTransientOriginError(new AggregateError([], "f"))).toBe(false);
  });

  it("ignores non-objects", () => {
    expect(isTransientOriginError(503)).toBe(false);
    expect(isTransientOriginError(undefined)).toBe(false);
    expect(isTransientOriginError(null)).toBe(false);
  });
});

describe("groupCloudflareErrors with origin errors", () => {
  const fingerprintOf = (error: unknown) =>
    groupCloudflareErrors<SentryEventLike>({}, { originalException: error })
      .fingerprint;
  const named = (name: string, message: string, extra: object = {}) =>
    Object.assign(new Error(message), { name, ...extra });
  const github = (status: number, body = "") =>
    named("GitHubApiError", `GitHub GET /pulls/13 -> ${status}: ${body}`, {
      status,
    });

  it("groups an origin error by name and status, not by message", () => {
    expect(fingerprintOf(github(522, "a"))).toEqual([
      "origin-transient",
      "GitHubApiError",
      "522",
    ]);
    expect(fingerprintOf(github(522, "b"))).toEqual(
      fingerprintOf(github(522, "a")),
    );
    expect(fingerprintOf(github(503))).not.toEqual(fingerprintOf(github(522)));
  });

  it("does not read an upstream's message as a Cloudflare one", () => {
    expect(fingerprintOf(github(503, "Service Unavailable"))).toEqual([
      "origin-transient",
      "GitHubApiError",
      "503",
    ]);
  });

  it("leaves a persistent status alone, whatever its message says", () => {
    expect(fingerprintOf(github(404, "Service Unavailable"))).toBeUndefined();
  });

  it("groups a timeout and a failed fetch", () => {
    expect(fingerprintOf(named("TimeoutError", "timed out"))).toEqual([
      "origin-transient",
      "TimeoutError",
      "TimeoutError",
    ]);
    expect(fingerprintOf(new TypeError("fetch failed"))).toEqual([
      "origin-transient",
      "TypeError",
      "network",
    ]);
  });

  it("keeps a lost network connection with Cloudflare", () => {
    const lost = new TypeError("Network connection lost.");
    expect(fingerprintOf(lost)).toEqual(TRANSIENT_FINGERPRINT);
    expect(fingerprintOf(new Error("wrapped", { cause: lost }))).toEqual(
      TRANSIENT_FINGERPRINT,
    );
  });

  it("follows the cause of a wrapper with no status", () => {
    const wrapper = named("UpstreamError", "nws failed", {
      status: null,
      cause: named("TimeoutError", "timed out"),
    });
    expect(fingerprintOf(wrapper)).toEqual([
      "origin-transient",
      "TimeoutError",
      "TimeoutError",
    ]);
  });

  it("reads a status on a cause that is not an Error", () => {
    expect(
      fingerprintOf(new Error("wrapped", { cause: { status: 502 } })),
    ).toEqual(["origin-transient", "Error", "502"]);
  });

  it("keeps the shared fingerprint of an AggregateError that agrees", () => {
    expect(
      fingerprintOf(new AggregateError([github(502), github(502)])),
    ).toEqual(["origin-transient", "GitHubApiError", "502"]);
  });

  it("puts a mix of transient failures in one group", () => {
    for (const other of [github(503), new Error("D1_ERROR: internal error")]) {
      expect(fingerprintOf(new AggregateError([github(502), other]))).toEqual([
        "origin-transient",
        "mixed",
      ]);
    }
  });

  it("leaves an AggregateError with a real bug alone", () => {
    expect(
      fingerprintOf(new AggregateError([github(502), new Error("bug")])),
    ).toBeUndefined();
  });
});
