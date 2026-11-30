import { isTransientD1Error } from "./d1.ts";
import { originFailureOf, statusOf } from "./origin.ts";
import { isTransientQueueError } from "./queue.ts";
import { isTransientR2Error } from "./r2.ts";

/**
 * The slice of a Sentry event this module reads and writes. Sentry's
 * `ErrorEvent` satisfies it structurally, so this package needs no Sentry
 * dependency of its own.
 */
export interface SentryEventLike {
  exception?: { values?: { type?: string; value?: string }[] };
  message?: string;
  fingerprint?: string[];
  tags?: Record<string, unknown>;
}

export interface SentryHintLike {
  originalException?: unknown;
}

/**
 * The fingerprint every transient Cloudflare error is grouped under. D1 and
 * Durable Object failures share messages ("internal error; reference",
 * "Network connection lost") and an unprefixed one cannot be told apart, so
 * they share one issue. A plain fetch can throw "Network connection lost" too,
 * so that one lands here whoever threw it.
 */
export const TRANSIENT_FINGERPRINT = ["cloudflare-transient"];

/**
 * The first part of the fingerprint for a transient failure of an outside
 * service. The error's name and its status (or "TimeoutError", "AbortError",
 * "network") follow, so a GitHub 522 and a 503 are two issues, and neither
 * opens a new one for every URL or PR number in the message.
 */
export const ORIGIN_FINGERPRINT_PREFIX = "origin-transient";

/** D1, Queues, R2 and Durable Objects throw plain Errors with no status. */
function isCloudflareMessage(error: unknown): boolean {
  return (
    isTransientD1Error(error) ||
    isTransientQueueError(error) ||
    isTransientR2Error(error)
  );
}

function sameFingerprint(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((part, i) => part === b[i]);
}

/**
 * The fingerprint for a transient error, or undefined to leave the grouping to
 * GlitchTip. An error with an HTTP status came from a service we called, so its
 * message is never read as a Cloudflare one (an upstream's "Service
 * Unavailable" is not R2's). A `cause` decides before the wrapper does. An
 * AggregateError needs every member to be transient.
 */
function transientFingerprint(error: unknown): string[] | undefined {
  if (error instanceof AggregateError) {
    const members = error.errors.map(transientFingerprint);
    const [first] = members;
    if (!first || !members.every((member) => member !== undefined)) {
      return undefined;
    }
    return members.every((member) => sameFingerprint(member, first))
      ? first
      : [ORIGIN_FINGERPRINT_PREFIX, "mixed"];
  }
  if (typeof error !== "object" || error === null) return undefined;
  const { name, cause } = error as { name?: unknown; cause?: unknown };
  const hasStatus = statusOf(error) !== undefined;
  const failure = originFailureOf(error);
  if (!(hasStatus && failure !== undefined)) {
    if (cause instanceof Error) {
      const fromCause = transientFingerprint(cause);
      if (fromCause) return fromCause;
    } else if (!hasStatus && isCloudflareMessage(error)) {
      return [...TRANSIENT_FINGERPRINT];
    }
  }
  if (failure !== undefined) {
    return [
      ORIGIN_FINGERPRINT_PREFIX,
      typeof name === "string" ? name : "Error",
      failure,
    ];
  }
  return cause instanceof Error ? undefined : transientFingerprint(cause);
}

/** Cloudflare's per-occurrence support reference, e.g. `; reference = e_Gz3hrU_03c2...`. */
const REFERENCE = /;\s*reference\s*=\s*(\S+)/i;

/**
 * `beforeSend` step for Workers that use D1 or Durable Objects.
 *
 * Cloudflare appends a unique `reference = ...` to internal errors, and
 * GlitchTip groups by the message, so every occurrence of one blip opened its
 * own issue (and the GitHub bridge its own GitHub issue). This strips the
 * reference from the message and keeps it as the `cf_reference` tag, which is
 * what Cloudflare support asks for. A transient error that survived the retries
 * also gets a fixed fingerprint, so an outage is one issue with an event count,
 * not one issue per failed request: `cloudflare-transient` for D1, Queues, R2
 * and Durable Objects, and `origin-transient` plus name and status for an
 * outside service.
 *
 * Returns the same event, changed in place, so it chains:
 *   beforeSend: groupCloudflareErrors
 */
export function groupCloudflareErrors<E extends SentryEventLike>(
  event: E,
  hint: SentryHintLike,
): E {
  let reference: string | undefined;
  for (const value of event.exception?.values ?? []) {
    const match = value.value?.match(REFERENCE);
    if (!match) continue;
    reference ??= match[1];
    value.value = value.value!.replace(REFERENCE, "");
  }
  if (reference) event.tags = { ...event.tags, cf_reference: reference };
  const fingerprint = transientFingerprint(hint.originalException);
  if (fingerprint) event.fingerprint = fingerprint;
  return event;
}
