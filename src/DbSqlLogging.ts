import type { Span } from "@opentelemetry/sdk-trace";
import type { ModuleLogger } from "@devopsplaybook.io/otel-utils";

/** Cap applied to SQL statements in spans and error logs. */
export const DB_SQL_MAX_LENGTH = 4096;

export function truncateDbSql(sql: string): string {
  return sql.length <= DB_SQL_MAX_LENGTH
    ? sql
    : sql.slice(0, DB_SQL_MAX_LENGTH);
}

/**
 * Log a SQL failure once with the uniform `SQL ERROR: <statement>` prefix
 * (statement truncated to {@link DB_SQL_MAX_LENGTH}). Logging is best-effort:
 * a throwing logger never changes the operation's outcome.
 */
export function logSqlError(
  logger: ModuleLogger | undefined,
  sql: string,
  error: unknown,
  span?: Span,
): void {
  try {
    const err = error instanceof Error ? error : new Error(String(error));
    if (span) {
      logger?.error(`SQL ERROR: ${truncateDbSql(sql)}`, err, span);
    } else {
      logger?.error(`SQL ERROR: ${truncateDbSql(sql)}`, err);
    }
  } catch {
    // Logging must never change the operation's outcome.
  }
}
