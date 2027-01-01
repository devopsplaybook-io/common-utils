import { SpanStatusCode } from "@opentelemetry/api";
import type { Span } from "@opentelemetry/sdk-trace";
import { StandardTracer } from "@devopsplaybook.io/otel-utils";
import {
  DEFAULT_DEFERRED_SPAN_SLOW_THRESHOLD_MS,
  runWithDeferredSpan,
  runWithDeferredSpanAsync,
} from "./DeferredSpan";

const mockSpans: any[] = [];
const mockTracer = {
  startSpan: jest.fn(
    (name: string, parentContext?: unknown, options?: unknown) => {
      const span = {
        name,
        parentContext,
        options,
        end: jest.fn(),
        setAttributes: jest.fn(),
        setStatus: jest.fn(),
        recordException: jest.fn(),
      };
      mockSpans.push(span);
      return span;
    },
  ),
} as unknown as StandardTracer;

let nowNs = BigInt(0);

function advanceMs(ms: number): void {
  nowNs += BigInt(Math.round(ms * 1_000_000));
}

beforeEach(() => {
  mockSpans.length = 0;
  (mockTracer.startSpan as jest.Mock).mockClear();
  nowNs = BigInt(0);
  jest.spyOn(process.hrtime, "bigint").mockImplementation(() => nowNs);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("runWithDeferredSpan", () => {
  it("defaults the slow threshold to 100 ms", () => {
    expect(DEFAULT_DEFERRED_SPAN_SLOW_THRESHOLD_MS).toBe(100);
  });

  it("emits nothing for a fast, uninteresting result", () => {
    let receivedSpan: Span | undefined = { name: "sentinel" } as unknown as Span;
    const result = runWithDeferredSpan(
      mockTracer,
      "Sweep",
      (span) => {
        receivedSpan = span;
        advanceMs(99);
        return { processed: 0 };
      },
      { isInteresting: (result) => result.processed > 0 },
    );

    expect(result).toEqual({ processed: 0 });
    expect(receivedSpan).toBeUndefined();
    expect(mockSpans).toHaveLength(0);
  });

  it("emits a backdated root span when the result is interesting", () => {
    const before = Date.now();
    const result = runWithDeferredSpan(
      mockTracer,
      "Sweep",
      () => ({ processed: 3 }),
      {
        isInteresting: (result) => result.processed > 0,
        attributes: (result) => ({ "sweep.processed": result.processed }),
      },
    );

    expect(result).toEqual({ processed: 3 });
    expect(mockSpans).toHaveLength(1);
    const span = mockSpans[0];
    expect(span.name).toBe("Sweep");
    expect(span.parentContext).toBeUndefined();
    expect(span.options?.startTime).toBeInstanceOf(Date);
    expect(span.options.startTime.getTime()).toBeGreaterThanOrEqual(before - 5);
    expect(span.setAttributes).toHaveBeenCalledWith({ "sweep.processed": 3 });
    expect(span.end).toHaveBeenCalledTimes(1);
  });

  it("emits a span with static attributes when interesting", () => {
    runWithDeferredSpan(mockTracer, "Sweep", () => "done", {
      isInteresting: () => true,
      attributes: { "sweep.kind": "nightly" },
    });

    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].setAttributes).toHaveBeenCalledWith({
      "sweep.kind": "nightly",
    });
  });

  it("emits a backdated root span when the operation is slow", () => {
    const result = runWithDeferredSpan(mockTracer, "Sweep", () => {
      advanceMs(100);
      return 0;
    });

    expect(result).toBe(0);
    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].options?.startTime).toBeInstanceOf(Date);
    expect(mockSpans[0].setAttributes).not.toHaveBeenCalled();
    expect(mockSpans[0].end).toHaveBeenCalledTimes(1);
  });

  it("respects a custom slow threshold", () => {
    runWithDeferredSpan(
      mockTracer,
      "Sweep",
      () => {
        advanceMs(40);
      },
      { slowThresholdMs: 50 },
    );
    expect(mockSpans).toHaveLength(0);

    runWithDeferredSpan(
      mockTracer,
      "Sweep",
      () => {
        advanceMs(50);
      },
      { slowThresholdMs: 50 },
    );
    expect(mockSpans).toHaveLength(1);
  });

  it("falls back to the default threshold for invalid values", () => {
    for (const invalid of [-1, NaN, Infinity, "50"]) {
      runWithDeferredSpan(
        mockTracer,
        "Sweep",
        () => {
          advanceMs(50);
        },
        { slowThresholdMs: invalid as never },
      );
    }
    expect(mockSpans).toHaveLength(0);

    runWithDeferredSpan(
      mockTracer,
      "Sweep",
      () => {
        advanceMs(100);
      },
      { slowThresholdMs: -1 },
    );
    expect(mockSpans).toHaveLength(1);
  });

  it("emits an ERROR span with the exception and rethrows on failure", () => {
    const error = new Error("scheduler boom");
    expect(() =>
      runWithDeferredSpan(
        mockTracer,
        "Sweep",
        () => {
          throw error;
        },
        { attributes: () => ({ "sweep.result": "unreachable" }) },
      ),
    ).toThrow("scheduler boom");

    expect(mockSpans).toHaveLength(1);
    const span = mockSpans[0];
    expect(span.name).toBe("Sweep");
    expect(span.parentContext).toBeUndefined();
    expect(span.options?.startTime).toBeInstanceOf(Date);
    expect(span.setAttributes).not.toHaveBeenCalled();
    expect(span.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: "scheduler boom",
    });
    expect(span.recordException).toHaveBeenCalledWith(error);
    expect(span.setStatus.mock.invocationCallOrder[0]).toBeLessThan(
      span.recordException.mock.invocationCallOrder[0],
    );
    expect(span.end).toHaveBeenCalledTimes(1);
  });

  it("normalises a non-Error throw before recording the exception", () => {
    expect(() =>
      runWithDeferredSpan(mockTracer, "Sweep", () => {
        throw "plain string";
      }),
    ).toThrow();

    expect(mockSpans).toHaveLength(1);
    const recorded = mockSpans[0].recordException.mock.calls[0][0];
    expect(recorded).toBeInstanceOf(Error);
    expect(recorded.message).toBe("plain string");
    expect(mockSpans[0].setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: "plain string",
    });
  });

  it("returns the callback result when a span is emitted", () => {
    const result = runWithDeferredSpan(
      mockTracer,
      "Sweep",
      () => ({ processed: 1 }),
      { isInteresting: () => true },
    );
    expect(result).toEqual({ processed: 1 });
    expect(mockSpans).toHaveLength(1);
  });
});

describe("runWithDeferredSpanAsync", () => {
  it("emits nothing for a fast, uninteresting result", async () => {
    let receivedSpan: Span | undefined = { name: "sentinel" } as unknown as Span;
    const result = await runWithDeferredSpanAsync(
      mockTracer,
      "Poll",
      async (span) => {
        receivedSpan = span;
        await Promise.resolve();
        advanceMs(10);
        return 0;
      },
      { isInteresting: (result) => result > 0 },
    );

    expect(result).toBe(0);
    expect(receivedSpan).toBeUndefined();
    expect(mockSpans).toHaveLength(0);
  });

  it("emits a backdated root span when the result is interesting", async () => {
    const result = await runWithDeferredSpanAsync(
      mockTracer,
      "Poll",
      async () => ({ enqueued: 2 }),
      {
        isInteresting: (result) => result.enqueued > 0,
        attributes: (result) => ({ "poll.enqueued": result.enqueued }),
      },
    );

    expect(result).toEqual({ enqueued: 2 });
    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].name).toBe("Poll");
    expect(mockSpans[0].parentContext).toBeUndefined();
    expect(mockSpans[0].options?.startTime).toBeInstanceOf(Date);
    expect(mockSpans[0].setAttributes).toHaveBeenCalledWith({
      "poll.enqueued": 2,
    });
    expect(mockSpans[0].end).toHaveBeenCalledTimes(1);
  });

  it("emits a backdated root span when the operation is slow", async () => {
    await runWithDeferredSpanAsync(
      mockTracer,
      "Poll",
      async () => {
        await Promise.resolve();
        advanceMs(100);
      },
      { slowThresholdMs: 100 },
    );

    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].options?.startTime).toBeInstanceOf(Date);
  });

  it("emits an ERROR span with the exception and rejects on failure", async () => {
    const error = new Error("poll boom");
    await expect(
      runWithDeferredSpanAsync(
        mockTracer,
        "Poll",
        async () => {
          await Promise.resolve();
          throw error;
        },
        { attributes: { "poll.kind": "queue" } },
      ),
    ).rejects.toThrow("poll boom");

    expect(mockSpans).toHaveLength(1);
    const span = mockSpans[0];
    expect(span.name).toBe("Poll");
    expect(span.options?.startTime).toBeInstanceOf(Date);
    expect(span.setAttributes).toHaveBeenCalledWith({ "poll.kind": "queue" });
    expect(span.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: "poll boom",
    });
    expect(span.recordException).toHaveBeenCalledWith(error);
    expect(span.end).toHaveBeenCalledTimes(1);
  });

  it("normalises a non-Error rejection before recording the exception", async () => {
    await expect(
      runWithDeferredSpanAsync(mockTracer, "Poll", async () => {
        throw "plain string";
      }),
    ).rejects.toBe("plain string");

    expect(mockSpans).toHaveLength(1);
    const recorded = mockSpans[0].recordException.mock.calls[0][0];
    expect(recorded).toBeInstanceOf(Error);
    expect(recorded.message).toBe("plain string");
  });
});

describe("runWithDeferredSpan fail-safe telemetry", () => {
  const throwingTracer = {
    startSpan: jest.fn(() => {
      throw new Error("tracer down");
    }),
  } as unknown as StandardTracer;

  function throwingSpanTracer(): StandardTracer {
    return {
      startSpan: jest.fn(
        (name: string, parentContext?: unknown, options?: unknown) => ({
          name,
          parentContext,
          options,
          end: jest.fn(() => {
            throw new Error("end failed");
          }),
          setAttributes: jest.fn(() => {
            throw new Error("attributes failed");
          }),
          setStatus: jest.fn(() => {
            throw new Error("setStatus failed");
          }),
          recordException: jest.fn(() => {
            throw new Error("record failed");
          }),
        }),
      ),
    } as unknown as StandardTracer;
  }

  it("returns the result when isInteresting throws", () => {
    const result = runWithDeferredSpan(
      mockTracer,
      "Sweep",
      () => ({ processed: 0 }),
      {
        isInteresting: () => {
          throw new Error("isInteresting failed");
        },
      },
    );
    expect(result).toEqual({ processed: 0 });
    expect(mockSpans).toHaveLength(0);
  });

  it("still emits a slow span when isInteresting throws", () => {
    const result = runWithDeferredSpan(
      mockTracer,
      "Sweep",
      () => {
        advanceMs(150);
        return 0;
      },
      {
        isInteresting: () => {
          throw new Error("isInteresting failed");
        },
      },
    );
    expect(result).toBe(0);
    expect(mockSpans).toHaveLength(1);
  });

  it("returns the result when the attributes callback throws", () => {
    const result = runWithDeferredSpan(mockTracer, "Sweep", () => "done", {
      isInteresting: () => true,
      attributes: () => {
        throw new Error("attributes failed");
      },
    });
    expect(result).toBe("done");
    expect(mockSpans).toHaveLength(1);
    expect(mockSpans[0].end).toHaveBeenCalledTimes(1);
  });

  it("returns the result when tracer.startSpan throws on interesting/slow paths", () => {
    const interesting = runWithDeferredSpan(
      throwingTracer,
      "Sweep",
      () => "done",
      { isInteresting: () => true },
    );
    expect(interesting).toBe("done");

    const slow = runWithDeferredSpan(throwingTracer, "Sweep", () => {
      advanceMs(150);
      return 1;
    });
    expect(slow).toBe(1);
  });

  it("preserves the original error when tracer.startSpan throws on the failure path", () => {
    const error = new Error("business boom");
    let caught: unknown;
    try {
      runWithDeferredSpan(throwingTracer, "Sweep", () => {
        throw error;
      });
    } catch (caughtError) {
      caught = caughtError;
    }
    expect(caught).toBe(error);
  });

  it("returns the result when span methods throw on the interesting path", () => {
    const result = runWithDeferredSpan(throwingSpanTracer(), "Sweep", () => "done", {
      isInteresting: () => true,
      attributes: () => ({ a: 1 }),
    });
    expect(result).toBe("done");
  });

  it("does not mask the original error when the span throws on the failure path", () => {
    const error = new Error("business boom");
    let caught: unknown;
    try {
      runWithDeferredSpan(
        throwingSpanTracer(),
        "Sweep",
        () => {
          throw error;
        },
        { attributes: { a: 1 } },
      );
    } catch (caughtError) {
      caught = caughtError;
    }
    expect(caught).toBe(error);
  });

  it("preserves async results and original errors with throwing callbacks and tracers", async () => {
    const ok = await runWithDeferredSpanAsync(
      throwingSpanTracer(),
      "Poll",
      async () => "ok",
      {
        isInteresting: () => {
          throw new Error("isInteresting failed");
        },
      },
    );
    expect(ok).toBe("ok");

    await expect(
      runWithDeferredSpanAsync(
        throwingTracer,
        "Poll",
        async () => ({ n: 1 }),
        { isInteresting: () => true },
      ),
    ).resolves.toEqual({ n: 1 });

    const error = new Error("poll boom");
    await expect(
      runWithDeferredSpanAsync(
        throwingSpanTracer(),
        "Poll",
        async () => {
          throw error;
        },
        { attributes: () => ({ a: 1 }) },
      ),
    ).rejects.toBe(error);
  });
});
