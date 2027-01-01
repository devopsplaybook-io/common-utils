import {
  DbUtilsNoTelemetryBatchInsert,
  DbUtilsNoTelemetryExecSQL,
  DbUtilsNoTelemetryQuerySQL,
} from "./DbUtilsNoTelemetry";


// Shared mock DB handle – defined BEFORE jest.mock factory so it's hoisted correctly.
// We use jest.fn() at module scope; the mock factory captures the same reference.
const mockPrepare = jest.fn((_sql: string) => ({
  run: jest.fn().mockReturnValue({ changes: 0 }),
  all: jest.fn().mockReturnValue([]),
}));
const mockQuery = jest.fn();
const mockDbHandle = { prepare: mockPrepare, query: mockQuery };

let currentDbType: "sqlite" | "postgres" = "sqlite";

jest.mock("./DbUtils", () => ({
  DbUtilsGetDatabase: jest.fn(() => mockDbHandle),
  DbUtilsGetType: jest.fn(() => currentDbType),
  convertToPostgresPlaceholdersCached: jest.fn((sql: string) => {
    let idx = 1;
    return sql.replace(/\?/g, () => `$${idx++}`);
  }),
}));

jest.mock("@devopsplaybook.io/otel-utils", () => ({
  ModuleLogger: jest.fn(),
  StandardLogger: jest.fn(),
}));

import * as DbUtilsNoTelemetryModule from "./DbUtilsNoTelemetry";

const mockModuleLogger = { error: jest.fn(), info: jest.fn(), warn: jest.fn() };

beforeAll(() => {
  DbUtilsNoTelemetryModule.DbUtilsNoTelemetrySetLogger({
    createModuleLogger: () => mockModuleLogger,
  } as any);
});

beforeEach(() => {
  jest.clearAllMocks();
  currentDbType = "sqlite";
});

describe("DbUtilsNoTelemetryBatchInsert", () => {
  it("returns 0 for empty rows", () => {
    const result = DbUtilsNoTelemetryBatchInsert("INTO t (c)", 1, []);
    expect(result).toBe(0);
  });

  it("generates correct multi-row VALUES SQL (sqlite)", () => {
    currentDbType = "sqlite";
    mockPrepare.mockReturnValue({
      run: jest.fn().mockReturnValue({ changes: 2 }),
      all: jest.fn(),
    } as any);

    const rows = [
      ["a1", "b1"],
      ["a2", "b2"],
    ];
    const result = DbUtilsNoTelemetryBatchInsert("INTO t (c1,c2)", 2, rows);
    expect(result).toBe(2);
  });

  it("chunks large inserts below the SQLite parameter limit", () => {
    currentDbType = "sqlite";
    const run = jest.fn((params: unknown[]) => ({
      changes: params.length / 9,
    }));
    mockPrepare.mockImplementation(
      () => ({ run, all: jest.fn() }) as any,
    );

    const rows = Array.from({ length: 7000 }, (_, rowIndex) =>
      Array.from({ length: 9 }, (_, colIndex) => `${rowIndex}-${colIndex}`),
    );
    const result = DbUtilsNoTelemetryBatchInsert(
      "INTO chunk_test (c1,c2,c3,c4,c5,c6,c7,c8,c9)",
      9,
      rows,
    );

    // floor(32766 / 9) = 3640 rows per chunk
    expect(result).toBe(7000);
    expect(run).toHaveBeenCalledTimes(2);
    const paramsPerCall = run.mock.calls.map((call) => call[0].length);
    expect(paramsPerCall).toEqual([3640 * 9, 3360 * 9]);
    const sqlPerCall = mockPrepare.mock.calls.map((call) => call[0]);
    expect(sqlPerCall[0].match(/\(\?/g)?.length).toBe(3640);
    expect(sqlPerCall[1].match(/\(\?/g)?.length).toBe(3360);
  });

  it("chunks large inserts below the Postgres parameter limit sequentially", async () => {
    currentDbType = "postgres";
    mockQuery.mockImplementation((_sql: string, params: unknown[]) =>
      Promise.resolve({ rowCount: params.length / 9 }),
    );

    const rows = Array.from({ length: 8000 }, (_, rowIndex) =>
      Array.from({ length: 9 }, (_, colIndex) => `${rowIndex}-${colIndex}`),
    );
    const result = await DbUtilsNoTelemetryBatchInsert(
      "INTO chunk_test_pg (c1,c2,c3,c4,c5,c6,c7,c8,c9)",
      9,
      rows,
    );

    // floor(65535 / 9) = 7281 rows per chunk
    expect(result).toBe(8000);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const paramsPerCall = mockQuery.mock.calls.map(
      (call) => (call[1] as unknown[]).length,
    );
    expect(paramsPerCall).toEqual([7281 * 9, 719 * 9]);

    const firstSql = mockQuery.mock.calls[0][0] as string;
    expect(firstSql).toContain("$1");
    expect(firstSql).toContain(`$${7281 * 9}`);
    expect(firstSql).not.toContain("?");
  });
});

describe("DbUtilsNoTelemetryBatchInsert atomicity", () => {
  afterEach(() => {
    delete (mockDbHandle as any).transaction;
    delete (mockDbHandle as any).connect;
  });

  const largeRows = (count = 7000) =>
    Array.from({ length: count }, (_, rowIndex) =>
      Array.from({ length: 9 }, (_, colIndex) => `${rowIndex}-${colIndex}`),
    );

  it("wraps SQLite chunked batches in one transaction", () => {
    currentDbType = "sqlite";
    const run = jest.fn(() => ({ changes: 1 }));
    mockPrepare.mockImplementation(() => ({ run, all: jest.fn() }) as any);
    const transaction = jest.fn((fn: () => number) => () => fn());
    (mockDbHandle as any).transaction = transaction;

    const result = DbUtilsNoTelemetryBatchInsert(
      "INTO sqlite_tx_test (c1,c2,c3,c4,c5,c6,c7,c8,c9)",
      9,
      largeRows(),
    );

    expect(result).toBe(2);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("propagates a failing SQLite chunk out of the transaction", () => {
    currentDbType = "sqlite";
    const run = jest
      .fn()
      .mockReturnValueOnce({ changes: 3640 })
      .mockImplementationOnce(() => {
        throw new Error("disk full");
      });
    mockPrepare.mockImplementation(() => ({ run, all: jest.fn() }) as any);
    const transaction = jest.fn((fn: () => number) => () => fn());
    (mockDbHandle as any).transaction = transaction;

    expect(() =>
      DbUtilsNoTelemetryBatchInsert(
        "INTO sqlite_tx_fail (c1,c2,c3,c4,c5,c6,c7,c8,c9)",
        9,
        largeRows(),
      ),
    ).toThrow("disk full");
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("runs Postgres chunked batches on one client inside BEGIN/COMMIT", async () => {
    currentDbType = "postgres";
    const clientQuery = jest.fn(
      async (sql: string, params?: unknown[]) =>
        sql === "BEGIN" || sql === "COMMIT"
          ? { rowCount: null, rows: [] }
          : { rowCount: (params as unknown[]).length / 9, rows: [] },
    );
    const release = jest.fn();
    const connect = jest
      .fn()
      .mockResolvedValue({ query: clientQuery, release });
    (mockDbHandle as any).connect = connect;

    const rows = Array.from({ length: 8000 }, (_, rowIndex) =>
      Array.from({ length: 9 }, (_, colIndex) => `${rowIndex}-${colIndex}`),
    );
    const result = await DbUtilsNoTelemetryBatchInsert(
      "INTO pg_tx_test (c1,c2,c3,c4,c5,c6,c7,c8,c9)",
      9,
      rows,
    );

    expect(result).toBe(8000);
    expect(connect).toHaveBeenCalledTimes(1);
    const statements = clientQuery.mock.calls.map((call) => String(call[0]));
    expect(statements[0]).toBe("BEGIN");
    expect(statements[statements.length - 1]).toBe("COMMIT");
    expect(statements.filter((sql) => sql === "COMMIT")).toHaveLength(1);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("rolls back and releases the Postgres client when a chunk fails", async () => {
    currentDbType = "postgres";
    const clientQuery = jest.fn(async (sql: string) => {
      if (sql === "BEGIN") return { rowCount: null, rows: [] };
      throw new Error("deadlock detected");
    });
    const release = jest.fn();
    const connect = jest
      .fn()
      .mockResolvedValue({ query: clientQuery, release });
    (mockDbHandle as any).connect = connect;

    await expect(
      DbUtilsNoTelemetryBatchInsert(
        "INTO pg_tx_fail (c1,c2,c3,c4,c5,c6,c7,c8,c9)",
        9,
        largeRows(8000),
      ),
    ).rejects.toThrow("deadlock detected");

    const statements = clientQuery.mock.calls.map((call) => String(call[0]));
    expect(statements).toContain("ROLLBACK");
    expect(statements).not.toContain("COMMIT");
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("DbUtilsNoTelemetryExecSQL (sqlite)", () => {
  beforeEach(() => {
    currentDbType = "sqlite";
  });

  it("resolves with changes count on success", () => {
    mockPrepare.mockReturnValue({
      run: jest.fn().mockReturnValue({ changes: 3 }),
      all: jest.fn(),
    } as any);

    const result = DbUtilsNoTelemetryExecSQL(
      "INSERT INTO no_telemetry_exec (c) VALUES (?)",
      ["x"],
    );
    expect(result).toBe(3);
  });

  it("prepares each distinct statement at most once", () => {
    const run = jest.fn().mockReturnValue({ changes: 1 });
    mockPrepare.mockReturnValue({ run, all: jest.fn() } as any);

    DbUtilsNoTelemetryExecSQL("UPDATE cache_target SET a = ?", [1]);
    DbUtilsNoTelemetryExecSQL("UPDATE cache_target SET a = ?", [2]);

    expect(mockPrepare).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("logs SQL ERROR for failed sqlite writes", () => {
    const run = jest.fn(() => {
      throw new Error("readonly database");
    });
    mockPrepare.mockReturnValue({ run, all: jest.fn() } as any);

    expect(() =>
      DbUtilsNoTelemetryExecSQL("UPDATE ro_table SET a = ?", [1]),
    ).toThrow("readonly database");
    expect(() =>
      DbUtilsNoTelemetryExecSQL("DELETE FROM ro_table WHERE id = ?", [1]),
    ).toThrow("readonly database");

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(2);
    expect(mockModuleLogger.error.mock.calls.map((call) => call[0])).toEqual([
      "SQL ERROR: UPDATE ro_table SET a = ?",
      "SQL ERROR: DELETE FROM ro_table WHERE id = ?",
    ]);
  });
});

describe("DbUtilsNoTelemetry prepared statement cache (sqlite)", () => {
  beforeEach(() => {
    currentDbType = "sqlite";
    mockPrepare.mockImplementation(
      () => ({ run: jest.fn(), all: jest.fn().mockReturnValue([]) }) as any,
    );
  });

  it("evicts least-recently-used entries, keeping a hot statement cached", () => {
    const hotSql = "SELECT 7373 AS hot_lru";

    DbUtilsNoTelemetryQuerySQL(hotSql);
    // 120 distinct one-shot statements would evict the hot statement under
    // FIFO even though it is re-used on every iteration.
    for (let index = 0; index < 120; index++) {
      DbUtilsNoTelemetryQuerySQL(`SELECT ${index} AS one_shot_lru`);
      DbUtilsNoTelemetryQuerySQL(hotSql);
    }

    const hotPreparations = mockPrepare.mock.calls.filter(
      (call) => call[0] === hotSql,
    ).length;
    expect(hotPreparations).toBe(1);
    expect(mockPrepare).toHaveBeenCalledTimes(121);
  });
});

describe("DbUtilsNoTelemetryExecSQL (postgres)", () => {
  beforeEach(() => {
    currentDbType = "postgres";
  });

  it("resolves with rowCount on success through the promise-based query", async () => {
    mockQuery.mockResolvedValue({ rowCount: 5 });

    const result = await DbUtilsNoTelemetryExecSQL(
      "INSERT INTO t (c) VALUES (?)",
      ["x"],
    );
    expect(result).toBe(5);
    // Promise form: (sql, params) only, no callback argument.
    expect(mockQuery).toHaveBeenCalledWith("INSERT INTO t (c) VALUES ($1)", ["x"]);
  });

  it("rejects on error", async () => {
    mockQuery.mockRejectedValue(new Error("deadlock detected"));

    await expect(
      DbUtilsNoTelemetryExecSQL("INSERT INTO pg_fail (c) VALUES (?)", ["x"]),
    ).rejects.toThrow("deadlock detected");
  });

  it("logs SQL ERROR for failed postgres writes", async () => {
    mockQuery.mockRejectedValue(new Error("connection lost"));

    await expect(
      DbUtilsNoTelemetryExecSQL("DELETE FROM pg_write_fail WHERE id = ?", [1]),
    ).rejects.toThrow("connection lost");

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    const message = String(mockModuleLogger.error.mock.calls[0][0]);
    expect(message).toBe("SQL ERROR: DELETE FROM pg_write_fail WHERE id = ?");
  });

  it("uses the shared converter for repeated and distinct statements", async () => {
    mockQuery.mockResolvedValue({ rowCount: 1 });

    await DbUtilsNoTelemetryExecSQL("INSERT INTO t (c) VALUES (?)", ["a"]);
    await DbUtilsNoTelemetryExecSQL("INSERT INTO t (c) VALUES (?)", ["b"]);
    await DbUtilsNoTelemetryExecSQL("DELETE FROM t WHERE id = ?", [1]);

    expect(mockQuery.mock.calls.map((call) => call[0])).toEqual([
      "INSERT INTO t (c) VALUES ($1)",
      "INSERT INTO t (c) VALUES ($1)",
      "DELETE FROM t WHERE id = $1",
    ]);
  });
});

describe("DbUtilsNoTelemetryBatchInsert tableCols validation", () => {
  beforeEach(() => {
    currentDbType = "sqlite";
    mockPrepare.mockReturnValue({
      run: jest.fn().mockReturnValue({ changes: 1 }),
      all: jest.fn().mockReturnValue([]),
    } as any);
  });

  it("accepts the documented identifier-list shapes", () => {
    expect(DbUtilsNoTelemetryBatchInsert("INTO t (c1,c2)", 2, [["a", "b"]])).toBe(1);
    expect(
      DbUtilsNoTelemetryBatchInsert('INTO logs ("serviceName", "ts")', 2, [
        ["svc", "2026-01-01"],
      ]),
    ).toBe(1);
    expect(
      DbUtilsNoTelemetryBatchInsert("INTO app.logs (id)", 1, [["a"]]),
    ).toBe(1);
    expect(
      DbUtilsNoTelemetryBatchInsert('INTO "app"."logs" ("id")', 1, [["a"]]),
    ).toBe(1);
  });

  it.each([
    "INTO t (c); DROP TABLE users",
    "INTO t (c) -- comment",
    "INTO t (c) /* comment */",
    "INTO t (c) VALUES (?)",
    "INTO t",
    "t (c)",
  ])("rejects the injection-shaped fragment %s", (fragment) => {
    expect(() =>
      DbUtilsNoTelemetryBatchInsert(fragment, 1, [["a"]]),
    ).toThrow("Invalid tableCols fragment");
    expect(mockPrepare).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });
});


describe("DbUtilsNoTelemetryBatchInsert input validation", () => {
  beforeEach(() => {
    currentDbType = "sqlite";
    mockPrepare.mockReturnValue({
      run: jest.fn().mockReturnValue({ changes: 1 }),
      all: jest.fn().mockReturnValue([]),
    } as any);
  });

  afterEach(() => {
    delete (mockDbHandle as any).transaction;
  });

  it.each([0, -1, 1.5, NaN, undefined as never])(
    "rejects invalid numCols (%p) before issuing SQL",
    (numCols) => {
      expect(() =>
        DbUtilsNoTelemetryBatchInsert("INTO t (c)", numCols, [["a"]]),
      ).toThrow("Invalid numCols");
      expect(mockPrepare).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
    },
  );

  it("rejects ragged rows naming expected/received lengths and row index", () => {
    expect(() =>
      DbUtilsNoTelemetryBatchInsert("INTO t (c1,c2)", 2, [
        ["a", "b"],
        ["c"],
      ]),
    ).toThrow("Invalid batch row at index 1: expected 2 values, received 1");
    expect(() =>
      DbUtilsNoTelemetryBatchInsert("INTO t (c1,c2)", 2, [["a", "b", "c"]]),
    ).toThrow("Invalid batch row at index 0: expected 2 values, received 3");
    expect(() =>
      DbUtilsNoTelemetryBatchInsert("INTO t (c1,c2)", 2, [
        "not-an-array" as never,
      ]),
    ).toThrow(
      "Invalid batch row at index 0: expected 2 values, received string",
    );
    expect(mockPrepare).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("validates every row before issuing chunked SQL", () => {
    const transaction = jest.fn((fn: () => number) => () => fn());
    (mockDbHandle as any).transaction = transaction;
    const rows = Array.from({ length: 7000 }, (_, rowIndex) =>
      rowIndex === 6999
        ? ["short"]
        : Array.from({ length: 9 }, (_, colIndex) => `${rowIndex}-${colIndex}`),
    );

    expect(() =>
      DbUtilsNoTelemetryBatchInsert(
        "INTO chunk_invalid (c1,c2,c3,c4,c5,c6,c7,c8,c9)",
        9,
        rows,
      ),
    ).toThrow(
      "Invalid batch row at index 6999: expected 9 values, received 1",
    );
    expect(transaction).not.toHaveBeenCalled();
    expect(mockPrepare).not.toHaveBeenCalled();
  });

  it("keeps valid batches working after a rejected input", () => {
    expect(() =>
      DbUtilsNoTelemetryBatchInsert("INTO t (c)", 0, [["a"]]),
    ).toThrow("Invalid numCols");
    expect(
      DbUtilsNoTelemetryBatchInsert("INTO t (c)", 1, [["a"]]),
    ).toBe(1);
  });
});

describe("DbUtilsNoTelemetry SQL error logging", () => {
  afterEach(() => {
    delete (mockDbHandle as any).connect;
  });

  it("logs failed sqlite queries once with SQL ERROR: <sql>", () => {
    currentDbType = "sqlite";
    mockPrepare.mockReturnValue({
      run: jest.fn(),
      all: jest.fn(() => {
        throw new Error("no such table");
      }),
    } as any);

    expect(() =>
      DbUtilsNoTelemetryQuerySQL("SELECT * FROM missing_table"),
    ).toThrow("no such table");

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    const [message, error] = mockModuleLogger.error.mock.calls[0];
    expect(message).toBe("SQL ERROR: SELECT * FROM missing_table");
    expect(error).toBeInstanceOf(Error);
  });

  it("logs failed postgres queries once with SQL ERROR: <sql>", async () => {
    currentDbType = "postgres";
    mockQuery.mockRejectedValue(new Error("connection lost"));

    await expect(
      DbUtilsNoTelemetryQuerySQL("SELECT * FROM t WHERE id = ?", [1]),
    ).rejects.toThrow("connection lost");

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: SELECT * FROM t WHERE id = ?",
    );
  });

  it("truncates oversized SQL statements to 4096 chars in the log", async () => {
    currentDbType = "postgres";
    mockQuery.mockRejectedValue(new Error("connection lost"));
    const sql = `SELECT '${"x".repeat(5000)}'`;

    await expect(DbUtilsNoTelemetryQuerySQL(sql)).rejects.toThrow(
      "connection lost",
    );

    const message = String(mockModuleLogger.error.mock.calls[0][0]);
    expect(message).toBe(`SQL ERROR: ${sql.slice(0, 4096)}`);
    expect(message.length).toBe("SQL ERROR: ".length + 4096);
  });

  it("logs a failing postgres chunked transaction once with the INSERT statement", async () => {
    currentDbType = "postgres";
    const clientQuery = jest.fn(async (sql: string) => {
      if (sql === "BEGIN") return { rowCount: null, rows: [] };
      throw new Error("deadlock detected");
    });
    const release = jest.fn();
    (mockDbHandle as any).connect = jest
      .fn()
      .mockResolvedValue({ query: clientQuery, release });
    const rows = Array.from({ length: 8000 }, (_, rowIndex) =>
      Array.from({ length: 9 }, (_, colIndex) => `${rowIndex}-${colIndex}`),
    );

    await expect(
      DbUtilsNoTelemetryBatchInsert(
        "INTO pg_log_test (c1,c2,c3,c4,c5,c6,c7,c8,c9)",
        9,
        rows,
      ),
    ).rejects.toThrow("deadlock detected");

    expect(release).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    const message = String(mockModuleLogger.error.mock.calls[0][0]);
    expect(message).toMatch(
      /^SQL ERROR: INSERT INTO pg_log_test \(c1,c2,c3,c4,c5,c6,c7,c8,c9\) VALUES \(\$1,/,
    );
  });

  it("logs a failing sqlite chunked batch once through the exec path", () => {
    currentDbType = "sqlite";
    const run = jest
      .fn()
      .mockReturnValueOnce({ changes: 3640 })
      .mockImplementationOnce(() => {
        throw new Error("disk full");
      });
    mockPrepare.mockImplementation(() => ({ run, all: jest.fn() }) as any);
    const transaction = jest.fn((fn: () => number) => () => fn());
    (mockDbHandle as any).transaction = transaction;
    try {
      const rows = Array.from({ length: 7000 }, (_, rowIndex) =>
        Array.from({ length: 9 }, (_, colIndex) => `${rowIndex}-${colIndex}`),
      );
      expect(() =>
        DbUtilsNoTelemetryBatchInsert(
          "INTO sqlite_log_test (c1,c2,c3,c4,c5,c6,c7,c8,c9)",
          9,
          rows,
        ),
      ).toThrow("disk full");

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
      expect(String(mockModuleLogger.error.mock.calls[0][0])).toMatch(
        /^SQL ERROR: INSERT INTO sqlite_log_test \(/,
      );
    } finally {
      delete (mockDbHandle as any).transaction;
    }
  });
});

describe("DbUtilsNoTelemetryQuerySQL (sqlite)", () => {
  beforeEach(() => {
    currentDbType = "sqlite";
  });

  it("returns rows on success", () => {
    const expectedRows = [{ id: 1 }, { id: 2 }];
    mockPrepare.mockReturnValue({
      run: jest.fn(),
      all: jest.fn().mockReturnValue(expectedRows),
    } as any);

    const result = DbUtilsNoTelemetryQuerySQL("SELECT * FROM t");
    expect(result).toEqual(expectedRows);
  });
});

describe("DbUtilsNoTelemetryQuerySQL (postgres)", () => {
  beforeEach(() => {
    currentDbType = "postgres";
  });

  it("returns rows on success through the promise-based query", async () => {
    const expectedRows = [{ id: 1 }, { id: 2 }];
    mockQuery.mockResolvedValue({ rows: expectedRows });

    const result = await DbUtilsNoTelemetryQuerySQL("SELECT * FROM t");
    expect(result).toEqual(expectedRows);
    expect(mockQuery).toHaveBeenCalledWith("SELECT * FROM t", []);
  });

  it("rejects on error", async () => {
    mockQuery.mockRejectedValue(new Error("connection lost"));

    await expect(DbUtilsNoTelemetryQuerySQL("SELECT * FROM t")).rejects.toThrow(
      "connection lost",
    );
  });
});

describe("DbUtilsNoTelemetryQuerySQL (debug logging)", () => {
  it("routes debug SQL through the module logger, not console.log", async () => {
    mockPrepare.mockReturnValue({ run: jest.fn(), all: jest.fn(() => []) });
    const consoleSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      DbUtilsNoTelemetryQuerySQL("SELECT 1 AS one", [], true);
    } finally {
      consoleSpy.mockRestore();
    }

    expect(mockModuleLogger.info).toHaveBeenCalledWith("SELECT 1 AS one");
    expect(consoleSpy).not.toHaveBeenCalled();
  });
});
