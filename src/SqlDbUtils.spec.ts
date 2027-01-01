import * as nodeFs from "fs";
import * as os from "os";
import * as path from "path";
import { StandardLogger, StandardTracer } from "@devopsplaybook.io/otel-utils";
import * as SqlDbUtilsModule from "./SqlDbUtils";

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

const mockModuleLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const mockStandardLogger = {
  createModuleLogger: jest.fn(() => mockModuleLogger),
} as unknown as StandardLogger;

let baseDir: string;
let dataDir: string;
let sqlDir: string;

const MIGRATION_0000 = [
  "CREATE TABLE IF NOT EXISTS metadata (type TEXT, value TEXT, dateCreated TEXT);",
  "CREATE TABLE IF NOT EXISTS applied_log (version INTEGER);",
].join("\n");

/** Every created span must have been ended exactly once. */
function allSpansEnded(): boolean {
  return (
    mockSpans.length > 0 &&
    mockSpans.every((span) => span.end.mock.calls.length === 1)
  );
}

function writeMigrations(files: Record<string, string>): void {
  for (const [name, sql] of Object.entries(files)) {
    nodeFs.writeFileSync(path.join(sqlDir, name), sql);
  }
}

/** `init-0000.sql` plus `count` migrations, each logging its own version. */
function migrationSet(count: number): Record<string, string> {
  const files: Record<string, string> = { "init-0000.sql": MIGRATION_0000 };
  for (let version = 1; version <= count; version++) {
    files[`init-${String(version).padStart(4, "0")}.sql`] =
      `INSERT INTO applied_log (version) VALUES (${version});`;
  }
  return files;
}

function initDb(
  overrides: Partial<SqlDbUtilsModule.SqlDbConfig> = {},
): Promise<void> {
  return SqlDbUtilsModule.SqlDbUtilsInit(
    undefined as never,
    { DATA_DIR: dataDir, DB_TELEMETRY_MODE: "all", ...overrides },
    sqlDir,
  );
}

function appliedVersions(): number[] {
  return SqlDbUtilsModule.SqlDbUtilsQuerySQL(
    undefined,
    "SELECT version FROM applied_log ORDER BY version",
  ).map((row) => row.version);
}

function closeCurrentDb(): void {
  try {
    const db = SqlDbUtilsModule.SqlDbUtilsGetDatabase() as unknown as
      | { close: () => void }
      | undefined;
    db?.close();
  } catch {
    // already closed or never initialized
  }
}

beforeEach(() => {
  mockSpans.length = 0;
  baseDir = nodeFs.mkdtempSync(path.join(os.tmpdir(), "sql-db-utils-"));
  dataDir = path.join(baseDir, "data");
  sqlDir = path.join(baseDir, "sql");
  nodeFs.mkdirSync(sqlDir, { recursive: true });
  SqlDbUtilsModule.SqlDbUtilsSetOTel(mockTracer, mockStandardLogger);
});

afterEach(() => {
  closeCurrentDb();
  nodeFs.rmSync(baseDir, { recursive: true, force: true });
});

describe("SqlDbUtilsInit migrations", () => {
  it("applies 10+ migrations exactly once across two boots (text-affinity metadata.value)", async () => {
    writeMigrations(migrationSet(10));

    await initDb();
    const expected = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(appliedVersions()).toEqual(expected);

    // Simulate a second boot on the same database file
    closeCurrentDb();
    await initDb();
    expect(appliedVersions()).toEqual(expected);
    expect(allSpansEnded()).toBe(true);
  });

  it("applies only migrations newer than the recorded version", async () => {
    writeMigrations(migrationSet(3));
    await initDb();
    expect(appliedVersions()).toEqual([1, 2, 3]);

    writeMigrations({ "init-0004.sql": "INSERT INTO applied_log (version) VALUES (4);" });
    closeCurrentDb();
    await initDb();
    expect(appliedVersions()).toEqual([1, 2, 3, 4]);
  });

  it("rolls back a failing migration, closes the failed handle and records nothing for it", async () => {
    writeMigrations({
      "init-0000.sql": MIGRATION_0000,
      "init-0001.sql": "INSERT INTO applied_log (version) VALUES (1);",
      "init-0002.sql":
        "CREATE TABLE rolled_back (id INTEGER);\nINSERT INTO missing_table VALUES (1);",
    });

    await expect(initDb()).rejects.toThrow("missing_table");

    // A failed init publishes no handle: the new handle is closed and cleared.
    expect(() => SqlDbUtilsModule.SqlDbUtilsGetDatabase()).toThrow(
      "SQLite database not initialized; call SqlDbUtilsInit first",
    );
    expect(() =>
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(undefined, "SELECT 1"),
    ).toThrow("SQLite database not initialized; call SqlDbUtilsInit first");

    // Once the broken migration is fixed, a later init succeeds and the
    // rolled-back migration left no trace.
    nodeFs.rmSync(path.join(sqlDir, "init-0002.sql"));
    await initDb();
    expect(appliedVersions()).toEqual([1]);
    const tables = SqlDbUtilsModule.SqlDbUtilsQuerySQL(
      undefined,
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    ).map((row) => row.name);
    expect(tables).not.toContain("rolled_back");
    const versionRows = SqlDbUtilsModule.SqlDbUtilsQuerySQL(
      undefined,
      "SELECT value FROM metadata WHERE type = 'db_version'",
    ).map((row) => Number(row.value));
    expect(versionRows).toEqual([1]);
    expect(allSpansEnded()).toBe(true);
  });

  it("throws when init-0000.sql is missing", async () => {
    writeMigrations({
      "init-0001.sql": "INSERT INTO applied_log (version) VALUES (1);",
    });

    await expect(initDb()).rejects.toThrow("init-0000.sql");
    expect(allSpansEnded()).toBe(true);
  });
});

describe("SqlDbUtilsInit fail-safe cleanup", () => {
  const NOT_INITIALIZED =
    "SQLite database not initialized; call SqlDbUtilsInit first";

  it.each([
    [
      { DATABASE_SQLITE_JOURNAL_MODE: "sideways" },
      "Invalid DATABASE_SQLITE_JOURNAL_MODE: sideways",
    ],
    [
      { DATABASE_SQLITE_BUSY_TIMEOUT_MS: -1 },
      "Invalid DATABASE_SQLITE_BUSY_TIMEOUT_MS: -1",
    ],
  ] as const)(
    "rejects with the original error, closes both handles and clears state on a bad pragma %p",
    async (overrides, message) => {
      writeMigrations(migrationSet(1));
      await initDb();
      const first = SqlDbUtilsModule.SqlDbUtilsGetDatabase();
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(
        undefined,
        "SELECT COUNT(*) as count FROM applied_log",
      );
      const closeSpy = jest.spyOn(Object.getPrototypeOf(first), "close");

      await expect(initDb(overrides)).rejects.toThrow(message);

      expect(first.open).toBe(false);
      expect(closeSpy).toHaveBeenCalledTimes(2);
      closeSpy.mockRestore();
      expect(() => SqlDbUtilsModule.SqlDbUtilsGetDatabase()).toThrow(
        NOT_INITIALIZED,
      );
      expect(() =>
        SqlDbUtilsModule.SqlDbUtilsQuerySQL(
          undefined,
          "SELECT COUNT(*) as count FROM applied_log",
        ),
      ).toThrow(NOT_INITIALIZED);

      // A later valid init succeeds on a fresh handle and statement cache.
      await initDb();
      const second = SqlDbUtilsModule.SqlDbUtilsGetDatabase();
      const prepareSpy = jest.spyOn(second, "prepare");
      const rows = SqlDbUtilsModule.SqlDbUtilsQuerySQL(
        undefined,
        "SELECT COUNT(*) as count FROM applied_log",
      );
      expect(rows[0].count).toBe(1);
      expect(prepareSpy).toHaveBeenCalledTimes(1);
      prepareSpy.mockRestore();
      expect(allSpansEnded()).toBe(true);
    },
  );

  it("closes the new handle and clears state on a failing migration, then succeeds after fixing the file", async () => {
    const brokenSqlDir = path.join(baseDir, "broken-sql");
    nodeFs.mkdirSync(brokenSqlDir, { recursive: true });
    nodeFs.writeFileSync(
      path.join(brokenSqlDir, "init-0000.sql"),
      MIGRATION_0000,
    );
    nodeFs.writeFileSync(
      path.join(brokenSqlDir, "init-0001.sql"),
      "INSERT INTO applied_log (version) VALUES (1);",
    );
    nodeFs.writeFileSync(
      path.join(brokenSqlDir, "init-0002.sql"),
      "CREATE TABLE rolled_back (id INTEGER);\nINSERT INTO missing_table VALUES (1);",
    );

    await expect(
      SqlDbUtilsModule.SqlDbUtilsInit(
        undefined as never,
        { DATA_DIR: dataDir, DB_TELEMETRY_MODE: "all" },
        brokenSqlDir,
      ),
    ).rejects.toThrow("missing_table");

    expect(() => SqlDbUtilsModule.SqlDbUtilsGetDatabase()).toThrow(
      NOT_INITIALIZED,
    );
    expect(() =>
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(undefined, "SELECT 1"),
    ).toThrow(NOT_INITIALIZED);

    nodeFs.rmSync(path.join(brokenSqlDir, "init-0002.sql"));
    await SqlDbUtilsModule.SqlDbUtilsInit(
      undefined as never,
      { DATA_DIR: dataDir, DB_TELEMETRY_MODE: "all" },
      brokenSqlDir,
    );
    expect(appliedVersions()).toEqual([1]);
    const tables = SqlDbUtilsModule.SqlDbUtilsQuerySQL(
      undefined,
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    ).map((row) => row.name);
    expect(tables).not.toContain("rolled_back");
    expect(allSpansEnded()).toBe(true);
  });

  it("runs failed-init migrations under the resolved policy without publishing it", async () => {
    const brokenSqlDir = path.join(baseDir, "broken-sql-policy");
    nodeFs.mkdirSync(brokenSqlDir, { recursive: true });
    nodeFs.writeFileSync(
      path.join(brokenSqlDir, "init-0000.sql"),
      MIGRATION_0000,
    );
    nodeFs.writeFileSync(
      path.join(brokenSqlDir, "init-0001.sql"),
      "INSERT INTO missing_table VALUES (1);",
    );

    await expect(
      SqlDbUtilsModule.SqlDbUtilsInit(
        undefined as never,
        { DATA_DIR: dataDir, DB_TELEMETRY_MODE: "off" },
        brokenSqlDir,
      ),
    ).rejects.toThrow("missing_table");

    // Only the eager init span exists; no migration span in off mode.
    expect(mockSpans.map((span) => span.name)).toEqual(["SqlDbUtilsInit"]);
    expect(allSpansEnded()).toBe(true);
  });

  it("emits no migration spans in off mode on a successful init", async () => {
    writeMigrations(migrationSet(2));
    await initDb({ DB_TELEMETRY_MODE: "off" });

    expect(mockSpans.map((span) => span.name)).toEqual(["SqlDbUtilsInit"]);
    expect(allSpansEnded()).toBe(true);
  });
});

describe("SqlDbUtils SQL error logging", () => {
  beforeEach(async () => {
    writeMigrations(migrationSet(1));
    await initDb();
    mockModuleLogger.error.mockClear();
  });

  it("logs failed ExecSQL once with the uniform prefix, statement and error", () => {
    expect(() =>
      SqlDbUtilsModule.SqlDbUtilsExecSQL(
        undefined,
        "INSERT INTO missing_table VALUES (1)",
      ),
    ).toThrow("missing_table");

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    const [message, error] = mockModuleLogger.error.mock.calls[0];
    expect(message).toBe("SQL ERROR: INSERT INTO missing_table VALUES (1)");
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("missing_table");
  });

  it("logs failed QuerySQL once with the uniform prefix, statement and error", () => {
    expect(() =>
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(
        undefined,
        "SELECT * FROM missing_table",
      ),
    ).toThrow("missing_table");

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    const [message, error] = mockModuleLogger.error.mock.calls[0];
    expect(message).toBe("SQL ERROR: SELECT * FROM missing_table");
    expect(error).toBeInstanceOf(Error);
  });

  it("logs failed ExecSQLFile once, using the filename when the file cannot be read", () => {
    expect(() =>
      SqlDbUtilsModule.SqlDbUtilsExecSQLFile(undefined, "/missing/file.sql"),
    ).toThrow();

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: /missing/file.sql",
    );
  });

  it("logs failed ExecSQLFile once with the SQL text when the statement fails", () => {
    const filename = path.join(sqlDir, "broken.sql");
    nodeFs.writeFileSync(filename, "INSERT INTO missing_table VALUES (1);");

    expect(() =>
      SqlDbUtilsModule.SqlDbUtilsExecSQLFile(undefined, filename),
    ).toThrow("missing_table");

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: INSERT INTO missing_table VALUES (1);",
    );
  });

  it("still logs SQL failures once in off mode", async () => {
    await initDb({ DB_TELEMETRY_MODE: "off" });
    mockModuleLogger.error.mockClear();

    expect(() =>
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(
        undefined,
        "SELECT * FROM missing_table",
      ),
    ).toThrow("missing_table");

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: SELECT * FROM missing_table",
    );
  });

  it("truncates oversized statements to 4096 chars in the log message", () => {
    const oversizedSql = `SELECT * FROM missing_table WHERE id IN (${"1,".repeat(3000)}1)`;

    expect(() =>
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(undefined, oversizedSql),
    ).toThrow("missing_table");

    const message = String(mockModuleLogger.error.mock.calls[0][0]);
    expect(message).toBe(`SQL ERROR: ${oversizedSql.slice(0, 4096)}`);
    expect(message.length).toBe("SQL ERROR: ".length + 4096);
  });

  it("logs a failing migration statement once", async () => {
    const brokenSqlDir = path.join(baseDir, "broken-sql-log");
    const logDataDir = path.join(baseDir, "broken-sql-log-data");
    nodeFs.mkdirSync(brokenSqlDir, { recursive: true });
    nodeFs.writeFileSync(
      path.join(brokenSqlDir, "init-0000.sql"),
      MIGRATION_0000,
    );
    nodeFs.writeFileSync(
      path.join(brokenSqlDir, "init-0001.sql"),
      "INSERT INTO missing_table VALUES (1);",
    );
    mockModuleLogger.error.mockClear();

    await expect(
      SqlDbUtilsModule.SqlDbUtilsInit(
        undefined as never,
        { DATA_DIR: logDataDir, DB_TELEMETRY_MODE: "all" },
        brokenSqlDir,
      ),
    ).rejects.toThrow("missing_table");

    expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);
    expect(mockModuleLogger.error.mock.calls[0][0]).toBe(
      "SQL ERROR: INSERT INTO missing_table VALUES (1);",
    );
  });
});

describe("SqlDbUtilsExecSQL / SqlDbUtilsQuerySQL", () => {
  beforeEach(async () => {
    writeMigrations(migrationSet(1));
    await initDb();
    mockSpans.length = 0;
  });

  it("executes writes and reads against the opened database", () => {
    const changes = SqlDbUtilsModule.SqlDbUtilsExecSQL(
      undefined,
      "INSERT INTO applied_log (version) VALUES (?)",
      [99],
    );

    expect(changes).toBe(1);
    expect(appliedVersions()).toEqual([1, 99]);
    expect(allSpansEnded()).toBe(true);
  });

  it("marks the span and rethrows on a failed statement", () => {
    expect(() =>
      SqlDbUtilsModule.SqlDbUtilsExecSQL(
        undefined,
        "INSERT INTO missing_table VALUES (1)",
      ),
    ).toThrow("missing_table");

    const execSpan = mockSpans.find(
      (span) => span.name === "SqlDbUtilsExecSQL",
    );
    expect(execSpan.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("missing_table") }),
    );
    expect(allSpansEnded()).toBe(true);
  });

  it("executes an entire SQL file", () => {
    const filename = path.join(sqlDir, "extra.sql");
    nodeFs.writeFileSync(
      filename,
      "INSERT INTO applied_log (version) VALUES (100);\nINSERT INTO applied_log (version) VALUES (101);",
    );

    SqlDbUtilsModule.SqlDbUtilsExecSQLFile(undefined as never, filename);

    expect(appliedVersions()).toEqual([1, 100, 101]);
    expect(allSpansEnded()).toBe(true);
  });

  it("returns the database handle only after init", () => {
    expect(SqlDbUtilsModule.SqlDbUtilsGetDatabase()).toBeDefined();
    expect(
      typeof (SqlDbUtilsModule.SqlDbUtilsGetDatabase() as any).prepare,
    ).toBe("function");
  });

  it("routes debug SQL through the module logger, not console.log", () => {
    mockModuleLogger.info.mockClear();
    const consoleSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(
        undefined,
        "SELECT 1 AS one",
        [],
        true,
      );
    } finally {
      consoleSpy.mockRestore();
    }

    expect(mockModuleLogger.info).toHaveBeenCalledWith("SELECT 1 AS one");
    expect(consoleSpy).not.toHaveBeenCalled();
  });
});

describe("SqlDbUtils span attributes", () => {
  beforeEach(async () => {
    writeMigrations(migrationSet(1));
    await initDb();
    mockSpans.length = 0;
  });

  /** Merged attributes recorded across all `setAttributes` calls of a span. */
  function spanAttributes(spanName: string): Record<string, unknown> {
    const span = mockSpans.find((candidate) => candidate.name === spanName);
    const attributes: Record<string, unknown> = {};
    for (const call of span.setAttributes.mock.calls) {
      Object.assign(attributes, call[0]);
    }
    return attributes;
  }

  it("records db.system, db.statement and db.rows_returned on query spans", () => {
    SqlDbUtilsModule.SqlDbUtilsQuerySQL(
      undefined,
      "SELECT version FROM applied_log WHERE version = ?",
      [1],
    );

    const attributes = spanAttributes("SqlDbUtilsQuerySQL");
    expect(attributes["db.system"]).toBe("sqlite");
    expect(attributes["db.statement"]).toBe(
      "SELECT version FROM applied_log WHERE version = ?",
    );
    expect(attributes["db.rows_returned"]).toBe(1);
    expect(allSpansEnded()).toBe(true);
  });

  it("records db.system, db.statement and db.rows_affected on exec spans", () => {
    SqlDbUtilsModule.SqlDbUtilsExecSQL(
      undefined,
      "INSERT INTO applied_log (version) VALUES (?)",
      [7],
    );

    const attributes = spanAttributes("SqlDbUtilsExecSQL");
    expect(attributes["db.system"]).toBe("sqlite");
    expect(attributes["db.statement"]).toBe(
      "INSERT INTO applied_log (version) VALUES (?)",
    );
    expect(attributes["db.rows_affected"]).toBe(1);
    const execSpan = mockSpans.find(
      (span) => span.name === "SqlDbUtilsExecSQL",
    );
    expect(execSpan.addEvent).toHaveBeenCalledWith("Impacted Rows: 1");
    expect(allSpansEnded()).toBe(true);
  });

  it("records db.system, db.statement and db.sql.file on file-exec spans", () => {
    const filename = path.join(sqlDir, "attributed.sql");
    nodeFs.writeFileSync(filename, "INSERT INTO applied_log (version) VALUES (42);");

    SqlDbUtilsModule.SqlDbUtilsExecSQLFile(undefined as never, filename);

    const attributes = spanAttributes("SqlDbUtilsExecSQLFile");
    expect(attributes["db.system"]).toBe("sqlite");
    expect(attributes["db.statement"]).toBe(
      "INSERT INTO applied_log (version) VALUES (42);",
    );
    expect(attributes["db.sql.file"]).toBe(filename);
    expect(allSpansEnded()).toBe(true);
  });

  it("truncates oversized statements on db.statement", () => {
    const oversizedSql = `SELECT '${"x".repeat(5000)}' AS padding`;

    SqlDbUtilsModule.SqlDbUtilsQuerySQL(undefined, oversizedSql);

    const attributes = spanAttributes("SqlDbUtilsQuerySQL");
    expect(String(attributes["db.statement"]).length).toBe(4096);
    expect(oversizedSql.startsWith(String(attributes["db.statement"]))).toBe(
      true,
    );
  });

  it("records the statement attributes before an error status", () => {
    expect(() =>
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(
        undefined,
        "SELECT * FROM missing_table",
      ),
    ).toThrow("missing_table");

    const querySpan = mockSpans.find(
      (span) => span.name === "SqlDbUtilsQuerySQL",
    );
    const attributes = spanAttributes("SqlDbUtilsQuerySQL");
    expect(attributes["db.system"]).toBe("sqlite");
    expect(attributes["db.statement"]).toBe("SELECT * FROM missing_table");
    expect(attributes["db.rows_returned"]).toBeUndefined();
    expect(querySpan.setAttributes.mock.invocationCallOrder[0]).toBeLessThan(
      querySpan.setStatus.mock.invocationCallOrder[0],
    );
    expect(allSpansEnded()).toBe(true);
  });
});

describe("SqlDbUtils prepared statement cache", () => {
  beforeEach(async () => {
    writeMigrations(migrationSet(1));
    await initDb();
    mockSpans.length = 0;
  });

  it("prepares each distinct statement once", () => {
    const db = SqlDbUtilsModule.SqlDbUtilsGetDatabase();
    const prepareSpy = jest.spyOn(db, "prepare");

    SqlDbUtilsModule.SqlDbUtilsQuerySQL(
      undefined,
      "SELECT version FROM applied_log WHERE version > ?",
      [0],
    );
    SqlDbUtilsModule.SqlDbUtilsQuerySQL(
      undefined,
      "SELECT version FROM applied_log WHERE version > ?",
      [1],
    );
    SqlDbUtilsModule.SqlDbUtilsExecSQL(
      undefined,
      "INSERT INTO applied_log (version) VALUES (?)",
      [5],
    );
    SqlDbUtilsModule.SqlDbUtilsExecSQL(
      undefined,
      "INSERT INTO applied_log (version) VALUES (?)",
      [6],
    );

    expect(prepareSpy).toHaveBeenCalledTimes(2);
    expect(appliedVersions()).toEqual([1, 5, 6]);
  });

  it("bounds the cache and re-prepares evicted statements", () => {
    const db = SqlDbUtilsModule.SqlDbUtilsGetDatabase();
    const prepareSpy = jest.spyOn(db, "prepare");

    for (let index = 0; index < 101; index++) {
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(undefined, `SELECT ${index} AS n`);
    }
    expect(prepareSpy).toHaveBeenCalledTimes(101);

    // The first statement fell out of the 100-entry cache
    SqlDbUtilsModule.SqlDbUtilsQuerySQL(undefined, "SELECT 0 AS n");
    expect(prepareSpy).toHaveBeenCalledTimes(102);
  });

  it("evicts least-recently-used entries, keeping a hot statement cached", () => {
    const db = SqlDbUtilsModule.SqlDbUtilsGetDatabase();
    const prepareSpy = jest.spyOn(db, "prepare");
    const hotSql = "SELECT 4242 AS hot";

    SqlDbUtilsModule.SqlDbUtilsQuerySQL(undefined, hotSql);
    expect(prepareSpy).toHaveBeenCalledTimes(1);

    // 120 distinct one-shot statements would evict the hot statement under
    // FIFO even though it is re-used on every iteration.
    for (let index = 0; index < 120; index++) {
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(undefined, `SELECT ${index} AS one_shot`);
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(undefined, hotSql);
    }

    const hotPreparations = prepareSpy.mock.calls.filter(
      (call) => call[0] === hotSql,
    ).length;
    expect(hotPreparations).toBe(1);
    expect(prepareSpy).toHaveBeenCalledTimes(121);
  });

  it("does not reuse statements from a closed database handle", async () => {
    SqlDbUtilsModule.SqlDbUtilsQuerySQL(
      undefined,
      "SELECT COUNT(*) as count FROM applied_log",
    );

    closeCurrentDb();
    await initDb();

    const rows = SqlDbUtilsModule.SqlDbUtilsQuerySQL(
      undefined,
      "SELECT COUNT(*) as count FROM applied_log",
    );
    expect(rows[0].count).toBe(1);
  });
});

describe("SqlDbUtilsInit re-initialisation", () => {
  it("closes the previous handle instead of leaking it", async () => {
    writeMigrations(migrationSet(1));
    await initDb();
    const first = SqlDbUtilsModule.SqlDbUtilsGetDatabase();

    // Re-init without closing the first handle manually.
    await initDb();
    const second = SqlDbUtilsModule.SqlDbUtilsGetDatabase();

    expect(second).not.toBe(first);
    expect(first.open).toBe(false);
    expect(second.open).toBe(true);
    expect(appliedVersions()).toEqual([1]);
  });

  it("closes the previous WAL handle on re-init", async () => {
    writeMigrations(migrationSet(1));
    await initDb({ DATABASE_SQLITE_JOURNAL_MODE: "wal" });
    const first = SqlDbUtilsModule.SqlDbUtilsGetDatabase();

    await initDb({ DATABASE_SQLITE_JOURNAL_MODE: "wal" });
    const second = SqlDbUtilsModule.SqlDbUtilsGetDatabase();

    expect(first.open).toBe(false);
    expect(second.open).toBe(true);
    expect(
      String(
        second.pragma("journal_mode", { simple: true }),
      ).toLowerCase(),
    ).toBe("wal");
    expect(appliedVersions()).toEqual([1]);
  });
});

describe("SqlDbUtilsInit pragmas", () => {
  function pragma<T>(name: string): T {
    return SqlDbUtilsModule.SqlDbUtilsGetDatabase().pragma(name, {
      simple: true,
    }) as T;
  }

  it("applies the configured journal mode, busy timeout and foreign keys", async () => {
    writeMigrations({ "init-0000.sql": MIGRATION_0000 });
    await initDb({
      DATABASE_SQLITE_JOURNAL_MODE: "wal",
      DATABASE_SQLITE_BUSY_TIMEOUT_MS: 1500,
      DATABASE_SQLITE_FOREIGN_KEYS: true,
    });

    expect(String(pragma("journal_mode")).toLowerCase()).toBe("wal");
    expect(pragma("busy_timeout")).toBe(1500);
    expect(pragma("foreign_keys")).toBe(1);
  });

  it("leaves SQLite defaults untouched when the pragmas are unset", async () => {
    writeMigrations({ "init-0000.sql": MIGRATION_0000 });
    await initDb();

    expect(String(pragma("journal_mode")).toLowerCase()).toBe("delete");
    // better-sqlite3 enables foreign keys by default.
    expect(pragma("foreign_keys")).toBe(1);
  });

  it("rejects an unsupported journal mode", async () => {
    writeMigrations({ "init-0000.sql": MIGRATION_0000 });
    await expect(
      initDb({ DATABASE_SQLITE_JOURNAL_MODE: "sideways" }),
    ).rejects.toThrow("Invalid DATABASE_SQLITE_JOURNAL_MODE: sideways");
    closeCurrentDb();
  });

  it("rejects a negative busy timeout", async () => {
    writeMigrations({ "init-0000.sql": MIGRATION_0000 });
    await expect(
      initDb({ DATABASE_SQLITE_BUSY_TIMEOUT_MS: -1 }),
    ).rejects.toThrow("Invalid DATABASE_SQLITE_BUSY_TIMEOUT_MS: -1");
    closeCurrentDb();
  });
});

describe("SqlDbUtils DB telemetry policy", () => {
  describe("parented (default)", () => {
    beforeEach(async () => {
      writeMigrations(migrationSet(1));
      await initDb({ DB_TELEMETRY_MODE: "parented" });
      mockSpans.length = 0;
    });

    it("emits no span for a fast query without a parent", () => {
      const rows = SqlDbUtilsModule.SqlDbUtilsQuerySQL(
        undefined,
        "SELECT 1 AS one",
      );
      expect(rows).toEqual([{ one: 1 }]);
      expect(mockSpans).toHaveLength(0);
    });

    it("emits no span for fast exec and file exec without a parent", () => {
      const filename = path.join(sqlDir, "fast.sql");
      nodeFs.writeFileSync(
        filename,
        "INSERT INTO applied_log (version) VALUES (50);",
      );
      const changes = SqlDbUtilsModule.SqlDbUtilsExecSQL(
        undefined,
        "INSERT INTO applied_log (version) VALUES (?)",
        [49],
      );
      SqlDbUtilsModule.SqlDbUtilsExecSQLFile(undefined, filename);
      expect(changes).toBe(1);
      expect(mockSpans).toHaveLength(0);
    });

    it("creates an eager child span when a parent context is supplied", () => {
      const parent = { name: "request" };
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(parent as never, "SELECT 1 AS one");
      expect(mockSpans).toHaveLength(1);
      expect(mockSpans[0].name).toBe("SqlDbUtilsQuerySQL");
      expect(mockSpans[0].parentContext).toBe(parent);
      expect(mockSpans[0].options).toBeUndefined();
      expect(allSpansEnded()).toBe(true);
    });

    it("emits a backdated root span when the operation is slow", async () => {
      await initDb({
        DB_TELEMETRY_MODE: "parented",
        DB_TELEMETRY_SLOW_THRESHOLD_MS: 0,
      });
      mockSpans.length = 0;

      const before = Date.now();
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(undefined, "SELECT 1 AS one");

      expect(mockSpans).toHaveLength(1);
      const span = mockSpans[0];
      expect(span.name).toBe("SqlDbUtilsQuerySQL");
      expect(span.parentContext).toBeUndefined();
      expect(span.options?.startTime).toBeInstanceOf(Date);
      expect(span.options.startTime.getTime()).toBeGreaterThanOrEqual(before - 5);
      expect(span.options.startTime.getTime()).toBeLessThanOrEqual(Date.now());
      const attributes: Record<string, unknown> = {};
      for (const call of span.setAttributes.mock.calls) {
        Object.assign(attributes, call[0]);
      }
      expect(attributes).toEqual(
        expect.objectContaining({
          "db.system": "sqlite",
          "db.statement": "SELECT 1 AS one",
          "db.rows_returned": 1,
        }),
      );
      expect(allSpansEnded()).toBe(true);
    });

    it("emits a backdated error span for a failing query (and rethrows)", () => {
      const before = Date.now();
      expect(() =>
        SqlDbUtilsModule.SqlDbUtilsQuerySQL(
          undefined,
          "SELECT * FROM missing_table",
        ),
      ).toThrow("missing_table");

      expect(mockSpans).toHaveLength(1);
      const span = mockSpans[0];
      expect(span.name).toBe("SqlDbUtilsQuerySQL");
      expect(span.parentContext).toBeUndefined();
      expect(span.options?.startTime).toBeInstanceOf(Date);
      expect(span.options.startTime.getTime()).toBeGreaterThanOrEqual(before - 5);
      expect(span.setAttributes).toHaveBeenCalledWith(
        expect.objectContaining({
          "db.system": "sqlite",
          "db.statement": "SELECT * FROM missing_table",
        }),
      );
      expect(span.setStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          code: expect.any(Number),
          message: expect.stringContaining("missing_table"),
        }),
      );
      expect(allSpansEnded()).toBe(true);
    });

    it("emits a backdated error span for a failing exec and file exec", () => {
      const filename = path.join(sqlDir, "broken.sql");
      nodeFs.writeFileSync(filename, "INSERT INTO missing_table VALUES (1);");

      expect(() =>
        SqlDbUtilsModule.SqlDbUtilsExecSQL(
          undefined,
          "INSERT INTO missing_table VALUES (1)",
        ),
      ).toThrow("missing_table");
      expect(() =>
        SqlDbUtilsModule.SqlDbUtilsExecSQLFile(undefined, filename),
      ).toThrow("missing_table");

      const names = mockSpans.map((span) => span.name);
      expect(names).toEqual([
        "SqlDbUtilsExecSQL",
        "SqlDbUtilsExecSQLFile",
      ]);
      for (const span of mockSpans) {
        expect(span.options?.startTime).toBeInstanceOf(Date);
        expect(span.setStatus).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining("missing_table"),
          }),
        );
      }
      expect(allSpansEnded()).toBe(true);
    });
  });

  describe("off", () => {
    beforeEach(async () => {
      writeMigrations(migrationSet(1));
      await initDb({ DB_TELEMETRY_MODE: "off" });
      mockSpans.length = 0;
    });

    it("never creates spans, even with a parent or on failure", () => {
      const parent = { name: "request" };
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(parent as never, "SELECT 1 AS one");
      expect(() =>
        SqlDbUtilsModule.SqlDbUtilsExecSQL(
          undefined,
          "INSERT INTO missing_table VALUES (1)",
        ),
      ).toThrow("missing_table");
      expect(mockSpans).toHaveLength(0);
    });

    it("still executes statements and logs debug SQL", () => {
      mockModuleLogger.info.mockClear();
      SqlDbUtilsModule.SqlDbUtilsExecSQL(
        undefined,
        "INSERT INTO applied_log (version) VALUES (?)",
        [77],
      );
      expect(appliedVersions()).toEqual([1, 77]);
      SqlDbUtilsModule.SqlDbUtilsQuerySQL(
        undefined,
        "SELECT 1 AS one",
        [],
        true,
      );
      expect(mockModuleLogger.info).toHaveBeenCalledWith("SELECT 1 AS one");
      expect(mockSpans).toHaveLength(0);
    });

  });

  it("rejects an invalid DB_TELEMETRY_MODE", async () => {
    writeMigrations({ "init-0000.sql": MIGRATION_0000 });
    await expect(
      initDb({ DB_TELEMETRY_MODE: "sometimes" as never }),
    ).rejects.toThrow("Invalid DB_TELEMETRY_MODE: sometimes");
    closeCurrentDb();
  });

  it("rejects a negative DB_TELEMETRY_SLOW_THRESHOLD_MS", async () => {
    writeMigrations({ "init-0000.sql": MIGRATION_0000 });
    await expect(
      initDb({ DB_TELEMETRY_SLOW_THRESHOLD_MS: -1 }),
    ).rejects.toThrow("Invalid DB_TELEMETRY_SLOW_THRESHOLD_MS: -1");
    closeCurrentDb();
  });
});
