import { Attributes, SpanStatusCode } from "@opentelemetry/api";
import type { Span } from "@opentelemetry/sdk-trace";
import { StandardTracer } from "@devopsplaybook.io/otel-utils";

/** Options for {@link runWithDeferredSpan} and {@link runWithDeferredSpanAsync}. */
export interface DeferredSpanOptions<T> {
  /** Emit the span when the operation result matches (e.g. work was done). */
  isInteresting?: (result: T) => boolean;
  /**
   * Emit the span when the operation took at least this many milliseconds.
   * Defaults to 100 ms; invalid values fall back to the default.
   */
  slowThresholdMs?: number;
  /**
   * Attributes for an emitted span: a static object, or a function deriving
   * them from the result (skipped when the operation throws).
   */
  attributes?: Attributes | ((result: T) => Attributes);
}

export const DEFAULT_DEFERRED_SPAN_SLOW_THRESHOLD_MS = 100;

function resolveSlowThreshold(slowThresholdMs: unknown): number {
  return typeof slowThresholdMs === "number" &&
    Number.isFinite(slowThresholdMs) &&
    slowThresholdMs >= 0
    ? slowThresholdMs
    : DEFAULT_DEFERRED_SPAN_SLOW_THRESHOLD_MS;
}

function emitDeferredSpan<T>(
  tracer: StandardTracer,
  name: string,
  startTime: Date,
  options: DeferredSpanOptions<T>,
  result: T | undefined,
  failure: { error: unknown } | undefined,
): void {
  try {
    const span = tracer.startSpan(name, undefined, { startTime });
    try {
      const attributes =
        typeof options.attributes === "function"
          ? failure
            ? undefined
            : options.attributes(result as T)
          : options.attributes;
      if (attributes) {
        span.setAttributes(attributes);
      }
      if (failure) {
        const error =
          failure.error instanceof Error
            ? failure.error
            : new Error(String(failure.error));
        span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        span.recordException(error);
      }
    } catch {
      // Telemetry is best-effort.
    } finally {
      try {
        span.end();
      } catch {
        // Telemetry is best-effort.
      }
    }
  } catch {
    // Telemetry is best-effort.
  }
}

/**
 * Run a background operation (scheduler tick, poll, sweep) without creating a
 * span, and emit a backdated root span only when the result is interesting, the
 * operation is slow, or it throws (with an ERROR status and the exception).
 * The callback receives `undefined` as span so helpers that accept an optional
 * span run untraced.
 */
export function runWithDeferredSpan<T>(
  tracer: StandardTracer,
  name: string,
  fn: (span: Span | undefined) => T,
  options: DeferredSpanOptions<T> = {},
): T {
  const startTime = new Date();
  const startHr = process.hrtime.bigint();
  let result: T;
  try {
    result = fn(undefined);
  } catch (error) {
    emitDeferredSpan(tracer, name, startTime, options, undefined, { error });
    throw error;
  }
  const elapsedMs = Number(process.hrtime.bigint() - startHr) / 1e6;
  let interesting = false;
  try {
    interesting = options.isInteresting?.(result) === true;
  } catch {
    // Telemetry is best-effort.
  }
  if (interesting || elapsedMs >= resolveSlowThreshold(options.slowThresholdMs)) {
    emitDeferredSpan(tracer, name, startTime, options, result, undefined);
  }
  return result;
}

/** Async variant of {@link runWithDeferredSpan}. */
export async function runWithDeferredSpanAsync<T>(
  tracer: StandardTracer,
  name: string,
  fn: (span: Span | undefined) => Promise<T>,
  options: DeferredSpanOptions<T> = {},
): Promise<T> {
  const startTime = new Date();
  const startHr = process.hrtime.bigint();
  let result: T;
  try {
    result = await fn(undefined);
  } catch (error) {
    emitDeferredSpan(tracer, name, startTime, options, undefined, { error });
    throw error;
  }
  const elapsedMs = Number(process.hrtime.bigint() - startHr) / 1e6;
  let interesting = false;
  try {
    interesting = options.isInteresting?.(result) === true;
  } catch {
    // Telemetry is best-effort.
  }
  if (interesting || elapsedMs >= resolveSlowThreshold(options.slowThresholdMs)) {
    emitDeferredSpan(tracer, name, startTime, options, result, undefined);
  }
  return result;
}
