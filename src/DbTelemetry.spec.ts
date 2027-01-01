import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { Span } from "@opentelemetry/sdk-trace";
import { StandardTracer } from "@devopsplaybook.io/otel-utils";
import {
  DB_TELEMETRY_DEFAULT_POLICY,
  DbTelemetryPolicy,
  resolveDbTelemetryPolicy,
  runWithDbTelemetrySpan,
  runWithDbTelemetrySpanAsync,
  startParentedSpan,
} from "./DbTelemetry";

const mockSpans: any[] = [];
const mockTracer = {
  startSpan: jest.fn(
    (name: string, parentContext?: unknown, options?: unknown) => {
      const span = {
        name,
        parentContext,
        options,
        end: jest.fn(),
        addEvent: jest.fn(),
        setAttributes: jest.fn(),
        setStatus: jest.fn(),
      };
      mockSpans.push(span);
      return span;
    },
  ),
} as unknown as StandardTracer;

const POLICY_ALL: DbTelemetryPolicy = { mode: "all", slowThresholdMs: 50 };
const POLICY_PARENTED: DbTelemetryPolicy = {
  mode: "parented",
  slowThresholdMs: 50,
};
const POLICY_OFF: DbTelemetryPolicy = { mode: "off", slowThresholdMs: 50 };

let nowNs = BigInt(0);
let activeSpanSpy: jest.SpyInstance;

/** Advance the fake monotonic clock by `ms` milliseconds. */
function advanceMs(ms: number): void {
  nowNs += BigInt(Math.round(ms * 1_000_000));
}

function resetActiveSpan(): void {
  activeSpanSpy.mockReturnValue(undefined);
}

beforeEach(() => {
  mockSpans.length = 0;
  (mockTracer.startSpan as jest.Mock).mockClear();
  nowNs = BigInt(0);
  jest
    .spyOn(process.hrtime, "bigint")
    .mockImplementation(() => nowNs);
  activeSpanSpy = jest
    .spyOn(trace, "getActiveSpan")
    .mockReturnValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("resolveDbTelemetryPolicy", () => {
  it("defaults to parented mode with a 50 ms slow threshold", () => {
    expect(resolveDbTelemetryPolicy(undefined)).toEqual({
      mode: "parented",
      slowThresholdMs: 50,
    });
    expect(resolveDbTelemetryPolicy({})).toEqual({
      mode: "parented",
      slowThresholdMs: 50,
    });
    expect(DB_TELEMETRY_DEFAULT_POLICY).toEqual({
      mode: "parented",
      slowThresholdMs: 50,
    });
  });

  it("accepts every documented mode and a non-negative threshold", () => {
    expect(
      resolveDbTelemetryPolicy({
        DB_TELEMETRY_MODE: "all",
        DB_TELEMETRY_SLOW_THRESHOLD_MS: 0,
      }),
    ).toEqual({ mode: "all", slowThresholdMs: 0 });
    expect(
      resolveDbTelemetryPolicy({
        DB_TELEMETRY_MODE: "parented",
        DB_TELEMETRY_SLOW_THRESHOLD_MS: 250,
      }),
    ).toEqual({ mode: "parented", slowThresholdMs: 250 });
    expect(resolveDbTelemetryPolicy({ DB_TELEMETRY_MODE: "off" })).toEqual({
      mode: "off",
      slowThresholdMs: 50,
    });
  });

  it("rejects an unknown mode", () => {
    expect(() =>
      resolveDbTelemetryPolicy({ DB_TELEMETRY_MODE: "sometimes" as never }),
    ).toThrow(
      "Invalid DB_TELEMETRY_MODE: sometimes (expected one of all, parented, off)",
    );
  });

  it.each([-1, NaN, Infinity, -Infinity, "50"])(
    "rejects an invalid slow threshold (%p)",
    (invalid) => {
      expect(() =>
        resolveDbTelemetryPolicy({
          DB_TELEMETRY_SLOW_THRESHOLD_MS: invalid as never,
        }),
      ).toThrow("Invalid DB_TELEMETRY_SLOW_THRESHOLD_MS");
    },
  );
});

describe("runWithDbTelemetrySpan", () => {
  it("creates an eager span in all mode even without a parent", () => {
    const recorder = runWithDbTelemetrySpan(
      mockTracer,
      POLICY_ALL,
      "Op",
      undefined,
      (span) => {
        span.setAttributes({ a: 1 });
        return "result";
      },
    );

    expect(recorder).toBe("result");
    expect(mockSpans).toHaveLength(1);
    const span = mockSpans[0];
    expect(span.name).toBe("Op");
    expect(span.parentContext).toBeUndefined();
    expect(span.options).toBeUndefined();
    expect(span.setAttributes).toHaveBeenCalledWith({ a: 1 });
    expect(span.end).toHaveBeenCalledTimes(1);
  });

  it("parents the eager span to an explicit context in all mode", () => {
    const parent = { name: "request" } as unknown as Span;

    runWithDbTelemetrySpan(mockTracer, POLICY_ALL, "Op", parent, () => 1);

    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].parentContext).toBe(parent);
    expect(mockSpans[0].options).toBeUndefined();
    expect(mockSpans[0].end).toHaveBeenCalledTimes(1);
  });

  it("exposes the eager span on the recorder", () => {
    let eagerSpan: Span | undefined;
    runWithDbTelemetrySpan(mockTracer, POLICY_ALL, "Op", undefined, (rec) => {
      eagerSpan = rec.span;
    });
    expect(eagerSpan).toBe(mockSpans[0]);
  });

  it("creates an eager child span in parented mode when a parent is supplied", () => {
    const parent = { name: "request" } as unknown as Span;
    let eagerSpan: Span | undefined;

    runWithDbTelemetrySpan(mockTracer, POLICY_PARENTED, "Op", parent, (rec) => {
      eagerSpan = rec.span;
      rec.setStatus({ code: SpanStatusCode.OK });
    });

    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].parentContext).toBe(parent);
    expect(mockSpans[0].options).toBeUndefined();
    expect(eagerSpan).toBe(mockSpans[0]);
    expect(mockSpans[0].setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.OK,
    });
  });

  it("creates an eager child span in parented mode when a span is active", () => {
    const active = { name: "active" } as unknown as Span;
    resetActiveSpan();
    activeSpanSpy.mockReturnValue(active);

    runWithDbTelemetrySpan(mockTracer, POLICY_PARENTED, "Op", undefined, () => 1);

    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].parentContext).toBeUndefined();
    expect(mockSpans[0].options).toBeUndefined();
    expect(allSpansEnded()).toBe(true);
  });

  it("creates no span for a fast parentless operation in parented mode", () => {
    let eagerSpan: Span | undefined = { name: "sentinel" } as unknown as Span;

    const result = runWithDbTelemetrySpan(
      mockTracer,
      POLICY_PARENTED,
      "Op",
      undefined,
      (rec) => {
        eagerSpan = rec.span;
        rec.setAttributes({ a: 1 });
        rec.addEvent("event");
        advanceMs(49);
        return "done";
      },
    );

    expect(result).toBe("done");
    expect(eagerSpan).toBeUndefined();
    expect(mockSpans).toHaveLength(0);
  });

  it("emits a backdated root span for a slow parentless operation", () => {
    const before = Date.now();
    runWithDbTelemetrySpan(
      mockTracer,
      POLICY_PARENTED,
      "Op",
      undefined,
      (rec) => {
        rec.setAttributes({ a: 1 });
        rec.addEvent("event");
        rec.setStatus({ code: SpanStatusCode.OK });
        advanceMs(50);
      },
    );

    expect(mockSpans).toHaveLength(1);
    const span = mockSpans[0];
    expect(span.name).toBe("Op");
    expect(span.parentContext).toBeUndefined();
    expect(span.options?.startTime).toBeInstanceOf(Date);
    const startTime = span.options.startTime as Date;
    expect(startTime.getTime()).toBeGreaterThanOrEqual(before - 5);
    expect(startTime.getTime()).toBeLessThanOrEqual(Date.now());
    expect(span.setAttributes).toHaveBeenCalledWith({ a: 1 });
    expect(span.addEvent).toHaveBeenCalledWith("event");
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttributes.mock.invocationCallOrder[0]).toBeLessThan(
      span.addEvent.mock.invocationCallOrder[0],
    );
    expect(span.addEvent.mock.invocationCallOrder[0]).toBeLessThan(
      span.setStatus.mock.invocationCallOrder[0],
    );
    expect(span.end).toHaveBeenCalledTimes(1);
  });

  it("honours a zero slow threshold", () => {
    runWithDbTelemetrySpan(
      mockTracer,
      { mode: "parented", slowThresholdMs: 0 },
      "Op",
      undefined,
      () => 1,
    );
    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].options?.startTime).toBeInstanceOf(Date);
  });

  it("emits a backdated ERROR span when a parentless operation throws", () => {
    expect(() =>
      runWithDbTelemetrySpan(mockTracer, POLICY_PARENTED, "Op", undefined, (rec) => {
        rec.setAttributes({ a: 1 });
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(mockSpans).toHaveLength(1);
    const span = mockSpans[0];
    expect(span.options?.startTime).toBeInstanceOf(Date);
    expect(span.setAttributes).toHaveBeenCalledWith({ a: 1 });
    expect(span.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: "boom",
    });
    expect(span.end).toHaveBeenCalledTimes(1);
  });

  it("does not add a second ERROR status when the callback already set one", () => {
    expect(() =>
      runWithDbTelemetrySpan(mockTracer, POLICY_PARENTED, "Op", undefined, (rec) => {
        rec.setStatus({ code: SpanStatusCode.ERROR, message: "custom" });
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].setStatus).toHaveBeenCalledTimes(1);
    expect(mockSpans[0].setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: "custom",
    });
  });

  it("normalises a non-Error throw for the retroactive status message", () => {
    expect(() =>
      runWithDbTelemetrySpan(mockTracer, POLICY_PARENTED, "Op", undefined, () => {
        throw "plain string";
      }),
    ).toThrow();

    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: "plain string",
    });
  });

  it("never creates spans in off mode, even with a parent or active span", () => {
    const parent = { name: "request" } as unknown as Span;
    resetActiveSpan();
    activeSpanSpy.mockReturnValue({ name: "active" } as unknown as Span);

    const result = runWithDbTelemetrySpan(
      mockTracer,
      POLICY_OFF,
      "Op",
      parent,
      (rec) => {
        expect(rec.span).toBeUndefined();
        rec.setAttributes({ a: 1 });
        return 7;
      },
    );
    expect(() =>
      runWithDbTelemetrySpan(mockTracer, POLICY_OFF, "Op", parent, (rec) => {
        rec.setStatus({ code: SpanStatusCode.ERROR, message: "x" });
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(result).toBe(7);
    expect(mockSpans).toHaveLength(0);
  });
});

describe("runWithDbTelemetrySpanAsync", () => {
  it("creates an eager span in all mode", async () => {
    const parent = { name: "request" } as unknown as Span;
    const result = await runWithDbTelemetrySpanAsync(
      mockTracer,
      POLICY_ALL,
      "OpAsync",
      parent,
      async (rec) => {
        rec.setAttributes({ a: 1 });
        return "ok";
      },
    );

    expect(result).toBe("ok");
    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].name).toBe("OpAsync");
    expect(mockSpans[0].parentContext).toBe(parent);
    expect(mockSpans[0].options).toBeUndefined();
    expect(mockSpans[0].end).toHaveBeenCalledTimes(1);
  });

  it("creates no span for a fast parentless call in parented mode", async () => {
    const result = await runWithDbTelemetrySpanAsync(
      mockTracer,
      POLICY_PARENTED,
      "OpAsync",
      undefined,
      async (rec) => {
        expect(rec.span).toBeUndefined();
        await Promise.resolve();
        advanceMs(10);
        return "ok";
      },
    );
    expect(result).toBe("ok");
    expect(mockSpans).toHaveLength(0);
  });

  it("emits a backdated root span for a slow parentless call", async () => {
    await runWithDbTelemetrySpanAsync(
      mockTracer,
      POLICY_PARENTED,
      "OpAsync",
      undefined,
      async (rec) => {
        rec.setAttributes({ a: 2 });
        await Promise.resolve();
        advanceMs(60);
      },
    );

    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].name).toBe("OpAsync");
    expect(mockSpans[0].parentContext).toBeUndefined();
    expect(mockSpans[0].options?.startTime).toBeInstanceOf(Date);
    expect(mockSpans[0].setAttributes).toHaveBeenCalledWith({ a: 2 });
    expect(mockSpans[0].end).toHaveBeenCalledTimes(1);
  });

  it("emits a backdated ERROR span and rethrows on failure", async () => {
    await expect(
      runWithDbTelemetrySpanAsync(
        mockTracer,
        POLICY_PARENTED,
        "OpAsync",
        undefined,
        async (rec) => {
          rec.setAttributes({ a: 3 });
          await Promise.resolve();
          throw new Error("async boom");
        },
      ),
    ).rejects.toThrow("async boom");

    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].options?.startTime).toBeInstanceOf(Date);
    expect(mockSpans[0].setAttributes).toHaveBeenCalledWith({ a: 3 });
    expect(mockSpans[0].setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: "async boom",
    });
    expect(mockSpans[0].end).toHaveBeenCalledTimes(1);
  });

  it("creates no spans in off mode", async () => {
    await expect(
      runWithDbTelemetrySpanAsync(
        mockTracer,
        POLICY_OFF,
        "OpAsync",
        { name: "request" } as unknown as Span,
        async () => {
          throw new Error("boom");
        },
      ),
    ).rejects.toThrow("boom");
    expect(mockSpans).toHaveLength(0);
  });
});

describe("startParentedSpan", () => {
  it("returns undefined without an explicit parent or active span", () => {
    expect(startParentedSpan(mockTracer, "AuthGetLiveUser", undefined)).toBeUndefined();
    expect(mockSpans).toHaveLength(0);
  });

  it("starts a child span for an explicit parent", () => {
    const parent = { name: "request" } as unknown as Span;
    const span = startParentedSpan(mockTracer, "AuthGetLiveUser", parent);
    expect(span).toBe(mockSpans[0]);
    expect(mockSpans[0].parentContext).toBe(parent);
    expect(mockSpans[0].options).toBeUndefined();
  });

  it("starts a child span when a span is active in the context", () => {
    resetActiveSpan();
    activeSpanSpy.mockReturnValue({ name: "active" } as unknown as Span);
    const span = startParentedSpan(mockTracer, "AuthGetLiveUser", undefined);
    expect(span).toBe(mockSpans[0]);
    expect(mockSpans[0].parentContext).toBeUndefined();
    expect(mockSpans[0].options).toBeUndefined();
  });
});

function allSpansEnded(): boolean {
  return (
    mockSpans.length > 0 &&
    mockSpans.every((span) => span.end.mock.calls.length === 1)
  );
}

describe("fail-safe telemetry helpers", () => {
  const throwingStartSpanTracer = {
    startSpan: jest.fn(() => {
      throw new Error("tracer down");
    }),
  } as unknown as StandardTracer;

  function throwingSpanTracer(): { tracer: StandardTracer; spans: any[] } {
    const spans: any[] = [];
    const tracer = {
      startSpan: jest.fn(
        (name: string, parentContext?: unknown, options?: unknown) => {
          const span = {
            name,
            parentContext,
            options,
            end: jest.fn(() => {
              throw new Error("end failed");
            }),
            setAttributes: jest.fn(() => {
              throw new Error("attributes failed");
            }),
            addEvent: jest.fn(() => {
              throw new Error("addEvent failed");
            }),
            setStatus: jest.fn(() => {
              throw new Error("setStatus failed");
            }),
          };
          spans.push(span);
          return span;
        },
      ),
    } as unknown as StandardTracer;
    return { tracer, spans };
  }

  it("returns the result when tracer.startSpan throws in all mode", () => {
    const result = runWithDbTelemetrySpan(
      throwingStartSpanTracer,
      POLICY_ALL,
      "Op",
      undefined,
      (rec) => {
        rec.setAttributes({ a: 1 });
        rec.addEvent("event");
        rec.setStatus({ code: SpanStatusCode.OK });
        return "ok";
      },
    );
    expect(result).toBe("ok");
  });

  it("rethrows the original error when tracer.startSpan throws", () => {
    const error = new Error("business boom");
    let caught: unknown;
    try {
      runWithDbTelemetrySpan(
        throwingStartSpanTracer,
        POLICY_ALL,
        "Op",
        undefined,
        () => {
          throw error;
        },
      );
    } catch (caughtError) {
      caught = caughtError;
    }
    expect(caught).toBe(error);
  });

  it("preserves the result when span methods throw in all mode", () => {
    const { tracer, spans } = throwingSpanTracer();
    const result = runWithDbTelemetrySpan(
      tracer,
      POLICY_ALL,
      "Op",
      undefined,
      (rec) => {
        rec.setAttributes({ a: 1 });
        rec.addEvent("event");
        rec.setStatus({ code: SpanStatusCode.ERROR, message: "x" });
        return 42;
      },
    );
    expect(result).toBe(42);
    expect(spans).toHaveLength(1);
    expect(spans[0].end).toHaveBeenCalledTimes(1);
  });

  it("preserves the original error when span methods throw in all mode", () => {
    const { tracer } = throwingSpanTracer();
    const error = new Error("business boom");
    let caught: unknown;
    try {
      runWithDbTelemetrySpan(tracer, POLICY_ALL, "Op", undefined, (rec) => {
        rec.setAttributes({ a: 1 });
        throw error;
      });
    } catch (caughtError) {
      caught = caughtError;
    }
    expect(caught).toBe(error);
  });

  it("preserves slow results and original errors on the deferred parented path", () => {
    const { tracer, spans } = throwingSpanTracer();
    const ok = runWithDbTelemetrySpan(
      tracer,
      POLICY_PARENTED,
      "Op",
      undefined,
      (rec) => {
        rec.setAttributes({ a: 1 });
        advanceMs(60);
        return "done";
      },
    );
    expect(ok).toBe("done");
    expect(spans).toHaveLength(1);

    const error = new Error("boom");
    let caught: unknown;
    try {
      runWithDbTelemetrySpan(
        throwingStartSpanTracer,
        POLICY_PARENTED,
        "Op",
        undefined,
        () => {
          advanceMs(60);
          throw error;
        },
      );
    } catch (caughtError) {
      caught = caughtError;
    }
    expect(caught).toBe(error);
  });

  it("keeps async results and original errors with a throwing tracer", async () => {
    const { tracer } = throwingSpanTracer();
    await expect(
      runWithDbTelemetrySpanAsync(
        tracer,
        POLICY_ALL,
        "OpAsync",
        { name: "request" } as unknown as Span,
        async (rec) => {
          rec.setAttributes({ a: 1 });
          return "ok";
        },
      ),
    ).resolves.toBe("ok");

    const error = new Error("async boom");
    await expect(
      runWithDbTelemetrySpanAsync(
        throwingStartSpanTracer,
        POLICY_PARENTED,
        "OpAsync",
        undefined,
        async (rec) => {
          rec.setAttributes({ a: 1 });
          await Promise.resolve();
          throw error;
        },
      ),
    ).rejects.toBe(error);

    await expect(
      runWithDbTelemetrySpanAsync(
        throwingSpanTracer().tracer,
        POLICY_PARENTED,
        "OpAsync",
        undefined,
        async (rec) => {
          rec.setAttributes({ a: 1 });
          advanceMs(60);
          return "slow-ok";
        },
      ),
    ).resolves.toBe("slow-ok");
  });

  it("returns undefined from startParentedSpan when tracer.startSpan throws", () => {
    const parent = { name: "request" } as unknown as Span;
    expect(
      startParentedSpan(throwingStartSpanTracer, "AuthGetLiveUser", parent),
    ).toBeUndefined();
  });
});
