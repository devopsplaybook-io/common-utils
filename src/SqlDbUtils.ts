import Database from "better-sqlite3";
import * as fs from "fs-extra";
import type { Span } from "@opentelemetry/sdk-trace";
import { SpanStatusCode } from "@opentelemetry/api";
import {
  StandardTracer,
  StandardLogger,
  ModuleLogger,
} from "@devopsplaybook.io/otel-utils";
import {
  DB_TELEMETRY_DEFAULT_POLICY,
  DbTelemetryConfig,
  DbTelemetryPolicy,
  resolveDbTelemetryPolicy,
  runWithDbTelemetrySpan,
} from "./DbTelemetry";
import { logSqlError, truncateDbSql } from "./DbSqlLogging";

/**
 * Configuration subset required by the SQLite module.
 */
export interface SqlDbConfig extends DbTelemetryConfig {
  DATA_DIR: string;
  /**
   * Journal mode applied at open (`wal` recommended for concurrent readers).
   * Empty / absent keeps the SQLite default (`delete`).
   */
  DATABASE_SQLITE_JOURNAL_MODE?: string;
  /**
   * How long a write waits for a lock before failing
   * (`busy_timeout`, milliseconds). Absent / 0 keeps the driver default.
   */
  DATABASE_SQLITE_BUSY_TIMEOUT_MS?: number;
  /**
   * Enable `PRAGMA foreign_keys`. Absent keeps the driver default
   * (better-sqlite3 enables foreign keys when it opens a database).
   */
  DATABASE_SQLITE_FOREIGN_KEYS?: boolean;
}

const SQLITE_JOURNAL_MODES = [
  "delete",
  "truncate",
  "persist",
  "memory",
  "wal",
  "off",
];

let database: Database.Database | undefined;
let tracer: StandardTracer;
let logger: ModuleLogger;
let dbTelemetryPolicy: DbTelemetryPolicy = { ...DB_TELEMETRY_DEFAULT_POLICY };

/**
 * Compiled statements are cached: `better-sqlite3` has no internal cache and
 * `prepare()` is the dominant cost on hot paths.  The cache is bounded and
 * evicts the least-recently-used entry (a hit re-inserts the statement), so a
 * constantly used statement cannot be pushed out by one-shot statements.  It
 * is reset by {@link SqlDbUtilsInit} (statements belong to one `Database`
 * handle).
 */
const PREPARED_STATEMENT_CACHE_MAX = 100;
let preparedStatements = new Map<string, Database.Statement>();

function requireDatabase(): Database.Database {
  if (!database) {
    throw new Error(
      "SQLite database not initialized; call SqlDbUtilsInit first",
    );
  }
  return database;
}

function prepareCached(
  db: Database.Database,
  cache: Map<string, Database.Statement>,
  sql: string,
): Database.Statement {
  const cached = cache.get(sql);
  if (cached !== undefined) {
    // LRU: move the hit to the most-recently-used position.
    cache.delete(sql);
    cache.set(sql, cached);
    return cached;
  }
  if (cache.size >= PREPARED_STATEMENT_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  const statement = db.prepare(sql);
  cache.set(sql, statement);
  return statement;
}

/**
 * Injects the OTel tracer and logger instances used by all SQL operations.
 * Must be called once at startup, before {@link SqlDbUtilsInit}.
 */
export function SqlDbUtilsSetOTel(
  tracerIn: StandardTracer,
  loggerIn: StandardLogger,
): void {
  tracer = tracerIn;
  logger = loggerIn.createModuleLogger("SqlDbUtils");
}

/**
 * Apply optional connection pragmas. Values are validated before
 * interpolation (PRAGMA does not accept bound parameters in older SQLite
 * builds), so no configuration value reaches the statement unchecked.
 */
function applyPragmas(db: Database.Database, config: SqlDbConfig): void {
  if (config.DATABASE_SQLITE_JOURNAL_MODE) {
    const mode = String(config.DATABASE_SQLITE_JOURNAL_MODE).toLowerCase();
    if (!SQLITE_JOURNAL_MODES.includes(mode)) {
      throw new Error(
        `Invalid DATABASE_SQLITE_JOURNAL_MODE: ${config.DATABASE_SQLITE_JOURNAL_MODE} (expected one of ${SQLITE_JOURNAL_MODES.join(", ")})`,
      );
    }
    db.pragma(`journal_mode = ${mode}`);
  }
  const busyTimeoutMs = config.DATABASE_SQLITE_BUSY_TIMEOUT_MS;
  if (busyTimeoutMs !== undefined && busyTimeoutMs !== null) {
    if (!Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new Error(
        `Invalid DATABASE_SQLITE_BUSY_TIMEOUT_MS: ${busyTimeoutMs} (expected a non-negative number)`,
      );
    }
    if (busyTimeoutMs > 0) {
      db.pragma(`busy_timeout = ${Math.floor(busyTimeoutMs)}`);
    }
  }
  if (config.DATABASE_SQLITE_FOREIGN_KEYS !== undefined) {
    db.pragma(
      `foreign_keys = ${config.DATABASE_SQLITE_FOREIGN_KEYS ? "ON" : "OFF"}`,
    );
  }
}

/**
 * Opens the SQLite database and applies pending migration files from `sqlDir`.
 *
 * Migration files must follow the naming convention `init-NNNN.sql` and are
 * applied in lexicographic order.  A `metadata` table tracks which migrations
 * have already been applied so they are idempotent.  Each migration file and
 * its `db_version` row are applied inside a single transaction; a failing
 * migration is rolled back and never recorded.
 *
 * The handle, statement cache and telemetry policy are only published after a
 * successful init; on failure the new handle is closed and the module stays
 * uninitialised (like the Postgres init).
 *
 * SQLite only supports a single writer: run exactly one instance against a
 * given database file.
 *
 * @param context  Parent OTel span.
 * @param config   Configuration with `DATA_DIR`.
 * @param sqlDir   Absolute path to the directory containing SQL migration files.
 */
export async function SqlDbUtilsInit(
  context: Span,
  config: SqlDbConfig,
  sqlDir: string,
): Promise<void> {
  const nextPolicy = resolveDbTelemetryPolicy(config);
  const span = tracer.startSpan("SqlDbUtilsInit", context);
  try {
    await fs.ensureDir(config.DATA_DIR);
    // Re-initialising must not leak the previous handle (and its WAL
    // connection); closing it also invalidates its prepared statements.
    if (database) {
      try {
        database.close();
      } catch (error) {
        logger.warn(
          `Failed to close the previous SQLite handle: ${(error as Error).message}`,
        );
      }
    }
    database = undefined;
    preparedStatements = new Map();
    let newDatabase: Database.Database | undefined;
    const newStatements = new Map<string, Database.Statement>();
    try {
      newDatabase = new Database(`${config.DATA_DIR}/database.db`);
      applyPragmas(newDatabase, config);
      execSQLFileOn(
        newDatabase,
        newStatements,
        nextPolicy,
        span,
        `${sqlDir}/init-0000.sql`,
      );
      const initFiles = (await fs.readdir(sqlDir)).sort();
      let dbVersionApplied = 0;
      // `metadata.value` has text affinity: a plain MAX(value) is lexicographic and
      // ranks "9" above "10", which re-applies init-0010.sql on every boot.
      const rows = querySQLOn(
        newDatabase,
        newStatements,
        nextPolicy,
        span,
        "SELECT MAX(CAST(value AS INTEGER)) as maxVersion FROM metadata WHERE type='db_version'",
      );
      if (
        rows.length > 0 &&
        rows[0].maxVersion !== null &&
        rows[0].maxVersion !== undefined
      ) {
        dbVersionApplied = Number(rows[0].maxVersion);
      }
      logger.info(`Current DB Version: ${dbVersionApplied}`, span);
      for (const initFile of initFiles) {
        const regex = /^init-(\d+)\.sql$/;
        const match = regex.exec(initFile);
        if (match) {
          const dbVersionInitFile = Number(match[1]);
          if (dbVersionInitFile > dbVersionApplied) {
            logger.info(`Loading init file: ${initFile}`, span);
            applyMigration(
              newDatabase,
              newStatements,
              nextPolicy,
              span,
              `${sqlDir}/${initFile}`,
              dbVersionInitFile,
            );
          }
        }
      }
      database = newDatabase;
      preparedStatements = newStatements;
      dbTelemetryPolicy = nextPolicy;
    } catch (error) {
      if (newDatabase) {
        try {
          newDatabase.close();
        } catch {
          // Already closed or failed to close: nothing more to clean up.
        }
      }
      database = undefined;
      preparedStatements = new Map();
      throw error;
    }
  } finally {
    span.end();
  }
}

/** Apply one migration file and record its version atomically. */
function applyMigration(
  db: Database.Database,
  cache: Map<string, Database.Statement>,
  policy: DbTelemetryPolicy,
  context: Span,
  filename: string,
  version: number,
): void {
  const apply = db.transaction(() => {
    execSQLFileOn(db, cache, policy, context, filename);
    execSQLOn(
      db,
      cache,
      policy,
      context,
      "INSERT INTO metadata (type, value, dateCreated) VALUES ('db_version',?,?)",
      [version, new Date().toISOString()],
    );
  });
  apply();
}

/** Returns the underlying `better-sqlite3` Database instance. */
export function SqlDbUtilsGetDatabase(): Database.Database {
  return requireDatabase();
}

function execSQLOn(
  db: Database.Database,
  cache: Map<string, Database.Statement>,
  policy: DbTelemetryPolicy,
  context: Span | undefined,
  sql: string,
  params: unknown[],
): number {
  return runWithDbTelemetrySpan(tracer, policy, "SqlDbUtilsExecSQL", context, (span) => {
    try {
      span.setAttributes({
        "db.system": "sqlite",
        "db.statement": truncateDbSql(sql),
      });
      const stmt = prepareCached(db, cache, sql);
      const result = stmt.run(params);
      span.setAttributes({ "db.rows_affected": result.changes });
      span.addEvent(`Impacted Rows: ${result.changes}`);
      return result.changes;
    } catch (error) {
      const err = error as Error;
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      logSqlError(logger, sql, error);
      throw error;
    }
  });
}

/**
 * Execute a write SQL statement with OTel tracing.
 * @returns Number of rows changed.
 */
export function SqlDbUtilsExecSQL(
  context: Span | undefined,
  sql: string,
  params: unknown[] = [],
): number {
  return execSQLOn(
    requireDatabase(),
    preparedStatements,
    dbTelemetryPolicy,
    context,
    sql,
    params,
  );
}

function execSQLFileOn(
  db: Database.Database,
  cache: Map<string, Database.Statement>,
  policy: DbTelemetryPolicy,
  context: Span | undefined,
  filename: string,
): void {
  runWithDbTelemetrySpan(
    tracer,
    policy,
    "SqlDbUtilsExecSQLFile",
    context,
    (span) => {
      let sql: string | undefined;
      try {
        sql = fs.readFileSync(filename).toString();
        span.setAttributes({
          "db.system": "sqlite",
          "db.statement": truncateDbSql(sql),
          "db.sql.file": filename,
        });
        db.exec(sql);
      } catch (error) {
        const err = error as Error;
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        logSqlError(logger, sql ?? filename, error);
        throw error;
      }
    },
  );
}

/**
 * Execute an entire SQL file (used for migrations).
 * Migration files must not contain their own transaction control statements.
 */
export function SqlDbUtilsExecSQLFile(
  context: Span | undefined,
  filename: string,
): void {
  execSQLFileOn(
    requireDatabase(),
    preparedStatements,
    dbTelemetryPolicy,
    context,
    filename,
  );
}

function querySQLOn(
  db: Database.Database,
  cache: Map<string, Database.Statement>,
  policy: DbTelemetryPolicy,
  context: Span | undefined,
  sql: string,
  params: unknown[] = [],
  debug = false,
): any[] {
  return runWithDbTelemetrySpan(tracer, policy, "SqlDbUtilsQuerySQL", context, (span) => {
    span.setAttributes({
      "db.system": "sqlite",
      "db.statement": truncateDbSql(sql),
    });
    if (debug) {
      logger.info(sql);
    }
    try {
      const stmt = prepareCached(db, cache, sql);
      const rows = stmt.all(params);
      span.setAttributes({ "db.rows_returned": rows.length });
      return rows;
    } catch (error) {
      const err = error as Error;
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      logSqlError(logger, sql, error);
      throw error;
    }
  });
}

/**
 * Execute a read SQL query with OTel tracing.
 * @returns Array of row objects.
 */
export function SqlDbUtilsQuerySQL(
  context: Span | undefined,
  sql: string,
  params: unknown[] = [],
  debug = false,
): any[] {
  return querySQLOn(
    requireDatabase(),
    preparedStatements,
    dbTelemetryPolicy,
    context,
    sql,
    params,
    debug,
  );
}
