import { Attributes, SpanStatusCode, trace } from "@opentelemetry/api";
import type { Span } from "@opentelemetry/sdk-trace";
import { StandardTracer } from "@devopsplaybook.io/otel-utils";

/**
 * Tracing policy for database operations.
 *
 * - `all`: every operation gets a span (the historical behaviour).
 * - `parented` (default): an eager child span is created when the caller
 *   supplies a parent span or a span is active in the current context.
 *   Parentless operations run without a span; a backdated root span is
 *   emitted only when the operation is slow (at least
 *   `DB_TELEMETRY_SLOW_THRESHOLD_MS`) or throws.
 * - `off`: no DB span is ever created (errors are still logged).
 */
export type DbTelemetryMode = "all" | "parented" | "off";

/** Configuration subset consumed by {@link resolveDbTelemetryPolicy}. */
export interface DbTelemetryConfig {
  DB_TELEMETRY_MODE?: DbTelemetryMode;
  DB_TELEMETRY_SLOW_THRESHOLD_MS?: number;
}

/** Validated and defaulted DB telemetry policy. */
export interface DbTelemetryPolicy {
  mode: DbTelemetryMode;
  slowThresholdMs: number;
}

export const DB_TELEMETRY_DEFAULT_MODE: DbTelemetryMode = "parented";
export const DB_TELEMETRY_DEFAULT_SLOW_THRESHOLD_MS = 50;

const DB_TELEMETRY_MODES: DbTelemetryMode[] = ["all", "parented", "off"];

/** Policy used before any `*Init` call configured one. */
export const DB_TELEMETRY_DEFAULT_POLICY: Readonly<DbTelemetryPolicy> =
  Object.freeze({
    mode: DB_TELEMETRY_DEFAULT_MODE,
    slowThresholdMs: DB_TELEMETRY_DEFAULT_SLOW_THRESHOLD_MS,
  });

/**
 * Validate the DB telemetry configuration fields. Invalid values throw (like
 * the SQLite pragma validation) so a misconfiguration fails at startup instead
 * of silently disabling tracing.
 */
export function resolveDbTelemetryPolicy(
  config: DbTelemetryConfig | undefined,
): DbTelemetryPolicy {
  const mode = config?.DB_TELEMETRY_MODE ?? DB_TELEMETRY_DEFAULT_MODE;
  if (!DB_TELEMETRY_MODES.includes(mode)) {
    throw new Error(
      `Invalid DB_TELEMETRY_MODE: ${String(mode)} (expected one of ${DB_TELEMETRY_MODES.join(", ")})`,
    );
  }
  const slowThresholdMs =
    config?.DB_TELEMETRY_SLOW_THRESHOLD_MS ??
    DB_TELEMETRY_DEFAULT_SLOW_THRESHOLD_MS;
  if (
    typeof slowThresholdMs !== "number" ||
    !Number.isFinite(slowThresholdMs) ||
    slowThresholdMs < 0
  ) {
    throw new Error(
      `Invalid DB_TELEMETRY_SLOW_THRESHOLD_MS: ${String(slowThresholdMs)} (expected a non-negative number)`,
    );
  }
  return { mode, slowThresholdMs };
}

/**
 * Span surface handed to DB operation callbacks. When the span is deferred the
 * calls are buffered and replayed on the backdated span if it is emitted.
 */
export interface DbSpanRecorder {
  /** Eager span when one exists; `undefined` for deferred or disabled tracing. */
  readonly span: Span | undefined;
  setAttributes(attributes: Attributes): void;
  addEvent(name: string): void;
  setStatus(status: { code: SpanStatusCode; message?: string }): void;
}

type SpanOperation =
  | { type: "attributes"; value: Attributes }
  | { type: "event"; value: string }
  | { type: "status"; value: { code: SpanStatusCode; message?: string } };

function applyOperation(span: Span, operation: SpanOperation): void {
  switch (operation.type) {
    case "attributes":
      span.setAttributes(operation.value);
      break;
    case "event":
      span.addEvent(operation.value);
      break;
    case "status":
      span.setStatus(operation.value);
      break;
  }
}

function endSpanSafely(span: Span): void {
  try {
    span.end();
  } catch {
    // Telemetry is best-effort.
  }
}

function createRecorder(
  span: Span | undefined,
  buffer?: SpanOperation[],
): DbSpanRecorder {
  const record = (operation: SpanOperation): void => {
    try {
      if (span) {
        applyOperation(span, operation);
      } else if (buffer) {
        buffer.push(operation);
      }
    } catch {
      // A throwing span must never change the operation outcome.
    }
  };
  return {
    span,
    setAttributes: (attributes) => record({ type: "attributes", value: attributes }),
    addEvent: (name) => record({ type: "event", value: name }),
    setStatus: (status) => record({ type: "status", value: status }),
  };
}

function hasErrorStatus(operations: SpanOperation[]): boolean {
  return operations.some(
    (operation) =>
      operation.type === "status" && operation.value.code === SpanStatusCode.ERROR,
  );
}

interface DbSpanController {
  recorder: DbSpanRecorder;
  finish(failed: boolean, error?: unknown): void;
}

function beginDbSpan(
  tracer: StandardTracer,
  policy: DbTelemetryPolicy,
  name: string,
  context: Span | undefined,
): DbSpanController {
  if (policy.mode === "off") {
    return { recorder: createRecorder(undefined), finish: () => undefined };
  }
  try {
    const parented =
      context !== undefined || trace.getActiveSpan() !== undefined;
    if (policy.mode === "all" || parented) {
      const span = tracer.startSpan(name, context);
      return { recorder: createRecorder(span), finish: () => endSpanSafely(span) };
    }
  } catch {
    return { recorder: createRecorder(undefined), finish: () => undefined };
  }
  const startTime = new Date();
  const startHr = process.hrtime.bigint();
  const operations: SpanOperation[] = [];
  return {
    recorder: createRecorder(undefined, operations),
    finish: (failed, error) => {
      try {
        const elapsedMs = Number(process.hrtime.bigint() - startHr) / 1e6;
        if (!failed && elapsedMs < policy.slowThresholdMs) {
          return;
        }
        const span = tracer.startSpan(name, undefined, { startTime });
        try {
          for (const operation of operations) {
            applyOperation(span, operation);
          }
          if (failed && !hasErrorStatus(operations)) {
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        } catch {
          // Telemetry is best-effort.
        } finally {
          endSpanSafely(span);
        }
      } catch {
        // Telemetry is best-effort.
      }
    },
  };
}

/**
 * Run a synchronous DB operation under the configured telemetry policy. See
 * {@link DbTelemetryMode} for the emission rules.
 */
export function runWithDbTelemetrySpan<T>(
  tracer: StandardTracer,
  policy: DbTelemetryPolicy,
  name: string,
  context: Span | undefined,
  fn: (span: DbSpanRecorder) => T,
): T {
  const controller = beginDbSpan(tracer, policy, name, context);
  try {
    const result = fn(controller.recorder);
    try {
      controller.finish(false);
    } catch {
      // Telemetry is best-effort.
    }
    return result;
  } catch (error) {
    try {
      controller.finish(true, error);
    } catch {
      // Telemetry is best-effort.
    }
    throw error;
  }
}

/** Async variant of {@link runWithDbTelemetrySpan}. */
export async function runWithDbTelemetrySpanAsync<T>(
  tracer: StandardTracer,
  policy: DbTelemetryPolicy,
  name: string,
  context: Span | undefined,
  fn: (span: DbSpanRecorder) => Promise<T>,
): Promise<T> {
  const controller = beginDbSpan(tracer, policy, name, context);
  try {
    const result = await fn(controller.recorder);
    try {
      controller.finish(false);
    } catch {
      // Telemetry is best-effort.
    }
    return result;
  } catch (error) {
    try {
      controller.finish(true, error);
    } catch {
      // Telemetry is best-effort.
    }
    throw error;
  }
}

/**
 * Start a child span only when the caller supplied a parent span or a span is
 * active in the current context. Returns `undefined` otherwise so a parentless
 * helper never turns a fast operation into a standalone root trace.
 */
export function startParentedSpan(
  tracer: StandardTracer,
  name: string,
  context: Span | undefined,
): Span | undefined {
  try {
    if (context === undefined && trace.getActiveSpan() === undefined) {
      return undefined;
    }
    return tracer.startSpan(name, context);
  } catch {
    return undefined;
  }
}
