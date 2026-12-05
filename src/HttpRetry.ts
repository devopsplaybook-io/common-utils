import axios from "axios";
import { TimeoutWait, TIMEOUT_MAX_DURATION_MS } from "./Timeout";

/**
 * Bounded retry for outbound HTTP calls.
 *
 * Retries only transient failures: network/timeout errors (no response),
 * HTTP 429 and 5xx responses. Other 4xx failures are not retried. The
 * default is disabled (`maxAttempts: 1`), because retrying a non-idempotent
 * POST (for example an LLM completion) can duplicate work and billing.
 */
export interface HttpRetryOptions {
  /** Total attempts including the first. Default 1 (no retry), capped at 10. */
  maxAttempts?: number;
  /** Base delay in milliseconds. Default 250. */
  baseDelayMs?: number;
  /** Upper bound for a single delay in milliseconds. Default 10000. */
  maxDelayMs?: number;
}

/** Options after validation and defaulting. */
export interface NormalizedHttpRetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

const HTTP_RETRY_MAX_ATTEMPTS = 10;
const HTTP_RETRY_DEFAULT_BASE_DELAY_MS = 250;
const HTTP_RETRY_DEFAULT_MAX_DELAY_MS = 10000;

function nonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.floor(value);
}

/** Validate and clamp retry options; invalid values fall back to defaults. */
export function HttpRetryNormalizeOptions(
  options?: HttpRetryOptions,
): NormalizedHttpRetryOptions {
  const requestedAttempts = options?.maxAttempts;
  const maxAttempts =
    requestedAttempts !== undefined &&
    Number.isFinite(requestedAttempts) &&
    requestedAttempts >= 1
      ? Math.min(Math.floor(requestedAttempts), HTTP_RETRY_MAX_ATTEMPTS)
      : 1;
  const baseDelayMs = nonNegativeInt(
    options?.baseDelayMs,
    HTTP_RETRY_DEFAULT_BASE_DELAY_MS,
  );
  const maxDelayMs = Math.min(
    TIMEOUT_MAX_DURATION_MS,
    Math.max(
      baseDelayMs,
      nonNegativeInt(options?.maxDelayMs, HTTP_RETRY_DEFAULT_MAX_DELAY_MS),
    ),
  );
  return { maxAttempts, baseDelayMs, maxDelayMs };
}

/**
 * Whether an error is worth retrying: a network/timeout failure (Axios error
 * without a response), HTTP 429 or a 5xx response. A canceled request is
 * never retried: the caller (or a timeout signal) aborted it on purpose.
 */
export function HttpRetryIsRetryable(error: unknown): boolean {
  if (!axios.isAxiosError(error)) {
    return false;
  }
  if (error.code === "ERR_CANCELED") {
    return false;
  }
  if (!error.response) {
    return true;
  }
  const status = error.response.status;
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Parse the `Retry-After` delay of a retryable HTTP 429 response, in
 * milliseconds. Accepts delta-seconds or an HTTP-date; returns undefined when
 * the header is missing, unparsable, or the status is not 429.
 */
function HttpRetryParseRetryAfterMs(error: unknown): number | undefined {
  if (!axios.isAxiosError(error) || error.response?.status !== 429) {
    return undefined;
  }
  const headers = error.response.headers as Record<string, unknown> | undefined;
  const raw = headers?.["retry-after"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === null) {
    return undefined;
  }
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) {
    const dateMs = Date.parse(text);
    return Number.isNaN(dateMs) ? undefined : Math.max(0, dateMs - Date.now());
  }
  return Number(text) * 1000;
}

/**
 * Run `operation`, retrying retryable failures with exponential backoff and
 * full jitter (`random(0, min(maxDelayMs, baseDelayMs * 2^(attempt-1)))`).
 * On HTTP 429 a valid `Retry-After` header overrides the jittered delay,
 * bounded by `maxDelayMs`.
 *
 * @param onRetry  Invoked before each wait, for attempt logging.
 */
export async function HttpRetry<T>(
  operation: () => Promise<T>,
  options?: HttpRetryOptions,
  onRetry?: (attempt: number, delayMs: number, error: unknown) => void,
): Promise<T> {
  const { maxAttempts, baseDelayMs, maxDelayMs } =
    HttpRetryNormalizeOptions(options);
  let attempt = 1;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxAttempts || !HttpRetryIsRetryable(error)) {
        throw error;
      }
      const retryAfterMs = HttpRetryParseRetryAfterMs(error);
      const delayMs =
        retryAfterMs !== undefined
          ? Math.min(maxDelayMs, retryAfterMs)
          : Math.round(
              Math.random() *
                Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)),
            );
      onRetry?.(attempt, delayMs, error);
      await TimeoutWait(delayMs);
      attempt++;
    }
  }
}
