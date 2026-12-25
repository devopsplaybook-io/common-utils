import {
  StandardTracer,
  StandardLogger,
  ModuleLogger,
} from "@devopsplaybook.io/otel-utils";
import type { Span } from "@opentelemetry/sdk-trace";
import { DbUtilsExecSQL, DbUtilsQuerySQL } from "../DbUtils";
import { startParentedSpan } from "../DbTelemetry";
import { UserApiToken } from "./UserApiToken";

let tracer: StandardTracer;
let logger: ModuleLogger | undefined;

/**
 * Whether the optional `expiresAt` / `lastUsedAt` columns exist. Probed once
 * per process so a database that did not run the documented migration never
 * breaks the auth path: one shared in-flight promise is awaited by every
 * caller, so concurrent first calls cannot run the probe twice or observe
 * contradicting results. Only a recognised missing-column error caches
 * `false`; any other probe failure is logged, not cached, and rethrown so the
 * next call retries.
 */
let optionalColumnsProbe: Promise<boolean> | null = null;

/**
 * Injects the OTel tracer (and optional logger) used by the API tokens data
 * module. Must be called once at startup, before any `UsersApiTokensData*`
 * function.
 */
export function UsersApiTokensDataSetOTel(
  tracerIn: StandardTracer,
  loggerIn?: StandardLogger,
): void {
  tracer = tracerIn;
  logger = loggerIn?.createModuleLogger("UsersApiTokensData");
}

/**
 * One-time capability probe for the optional `users_api_tokens` columns
 * (`expiresAt`, `lastUsedAt`) added by the documented migration.
 */
export async function UsersApiTokensDataSupportsOptionalColumns(
  context: Span | undefined,
): Promise<boolean> {
  if (!optionalColumnsProbe) {
    const probe = probeOptionalColumns(context);
    optionalColumnsProbe = probe;
    // A transient failure must not stick as "columns missing": clear the
    // cached promise so the next call re-probes. Callers still see the error.
    probe.catch(() => {
      if (optionalColumnsProbe === probe) {
        optionalColumnsProbe = null;
      }
    });
  }
  return optionalColumnsProbe;
}

/** Whether the error definitively means the probed column does not exist. */
function isMissingColumnError(error: unknown): boolean {
  const err = error as { code?: string; message?: string } | undefined;
  if (err?.code === "42703") {
    return true;
  }
  const message = typeof err?.message === "string" ? err.message : "";
  return (
    /no such column/i.test(message) ||
    /column .+ does not exist/i.test(message)
  );
}

async function probeOptionalColumns(
  context: Span | undefined,
): Promise<boolean> {
  try {
    await DbUtilsQuerySQL(
      context,
      'SELECT "expiresAt" FROM users_api_tokens LIMIT 1',
    );
    return true;
  } catch (error) {
    if (isMissingColumnError(error)) {
      return false;
    }
    logger?.error(
      "Optional-column probe failed; the next call will retry",
      error as Error,
    );
    throw error;
  }
}

export async function UsersApiTokensDataGet(
  context: Span | undefined,
  id: string,
): Promise<UserApiToken | null> {
  const span = tracer.startSpan("UsersApiTokensDataGet", context);
  try {
    const tokensRaw = await DbUtilsQuerySQL(span, SQL_QUERIES.GET_TOKEN_BY_ID, [
      id,
    ]);
    if (tokensRaw.length > 0) {
      return fromRaw(tokensRaw[0]);
    }
    return null;
  } finally {
    span.end();
  }
}

export async function UsersApiTokensDataGetByTokenHash(
  context: Span | undefined,
  tokenHash: string,
): Promise<UserApiToken | null> {
  const span = startParentedSpan(
    tracer,
    "UsersApiTokensDataGetByTokenHash",
    context,
  );
  try {
    const tokensRaw = await DbUtilsQuerySQL(
      span,
      SQL_QUERIES.GET_TOKEN_BY_HASH,
      [tokenHash],
    );
    if (tokensRaw.length > 0) {
      return fromRaw(tokensRaw[0]);
    }
    return null;
  } finally {
    span?.end();
  }
}

export async function UsersApiTokensDataListByUser(
  context: Span | undefined,
  userId: string,
): Promise<UserApiToken[]> {
  const span = tracer.startSpan("UsersApiTokensDataListByUser", context);
  try {
    const tokensRaw = await DbUtilsQuerySQL(
      span,
      SQL_QUERIES.LIST_TOKENS_BY_USER,
      [userId],
    );
    return tokensRaw.map(fromRaw);
  } finally {
    span.end();
  }
}

/** Number of tokens owned by a user (per-user cap check). */
export async function UsersApiTokensDataCountByUser(
  context: Span | undefined,
  userId: string,
): Promise<number> {
  const span = tracer.startSpan("UsersApiTokensDataCountByUser", context);
  try {
    const rows = await DbUtilsQuerySQL(span, SQL_QUERIES.COUNT_TOKENS_BY_USER, [
      userId,
    ]);
    return Number(rows[0]?.count ?? 0);
  } finally {
    span.end();
  }
}

export async function UsersApiTokensDataAdd(
  context: Span | undefined,
  apiToken: UserApiToken,
): Promise<void> {
  const span = tracer.startSpan("UsersApiTokensDataAdd", context);
  try {
    if (apiToken.expiresAt) {
      if (!(await UsersApiTokensDataSupportsOptionalColumns(context))) {
        throw new Error(
          "users_api_tokens.expiresAt does not exist: run the documented migration to enable API token expiry",
        );
      }
      await DbUtilsExecSQL(span, SQL_QUERIES.INSERT_TOKEN_WITH_EXPIRY, [
        apiToken.id,
        apiToken.name,
        apiToken.userId,
        apiToken.tokenHash,
        apiToken.dateCreated,
        apiToken.expiresAt,
      ]);
      return;
    }
    await DbUtilsExecSQL(span, SQL_QUERIES.INSERT_TOKEN, [
      apiToken.id,
      apiToken.name,
      apiToken.userId,
      apiToken.tokenHash,
      apiToken.dateCreated,
    ]);
  } finally {
    span.end();
  }
}

/**
 * Insert a token only while the owner stays below `maxTokens`. The cap check
 * is part of the INSERT, so concurrent token creations cannot both pass a
 * count-then-insert guard (run it under {@link DbUtilsWithLock} with a
 * per-user lock to serialise Postgres replicas).
 *
 * @returns `true` when the token was inserted, `false` when the cap is
 *          already reached.
 */
export async function UsersApiTokensDataAddIfBelowCap(
  context: Span | undefined,
  apiToken: UserApiToken,
  maxTokens: number,
): Promise<boolean> {
  const span = tracer.startSpan("UsersApiTokensDataAddIfBelowCap", context);
  try {
    const supportsOptionalColumns =
      await UsersApiTokensDataSupportsOptionalColumns(context);
    if (apiToken.expiresAt && !supportsOptionalColumns) {
      throw new Error(
        "users_api_tokens.expiresAt does not exist: run the documented migration to enable API token expiry",
      );
    }
    if (supportsOptionalColumns) {
      await pruneExpiredTokensForUser(span, apiToken.userId);
    }
    let changes: number;
    if (apiToken.expiresAt) {
      changes = await DbUtilsExecSQL(
        span,
        SQL_QUERIES.INSERT_TOKEN_WITH_EXPIRY_IF_BELOW_CAP,
        [
          apiToken.id,
          apiToken.name,
          apiToken.userId,
          apiToken.tokenHash,
          apiToken.dateCreated,
          apiToken.expiresAt,
          apiToken.userId,
          maxTokens,
        ],
      );
    } else {
      changes = await DbUtilsExecSQL(
        span,
        SQL_QUERIES.INSERT_TOKEN_IF_BELOW_CAP,
        [
          apiToken.id,
          apiToken.name,
          apiToken.userId,
          apiToken.tokenHash,
          apiToken.dateCreated,
          apiToken.userId,
          maxTokens,
        ],
      );
    }
    return changes > 0;
  } finally {
    span.end();
  }
}

/**
 * Delete the user's expired tokens using the same fail-closed rule as
 * authentication: a non-empty expiry that does not parse or is at/past `now`
 * no longer counts toward the per-user cap.
 */
async function pruneExpiredTokensForUser(
  span: Span,
  userId: string,
): Promise<void> {
  const rowsRaw = await DbUtilsQuerySQL(
    span,
    SQL_QUERIES.LIST_TOKEN_EXPIRIES_BY_USER,
    [userId],
  );
  const now = Date.now();
  for (const rowRaw of rowsRaw) {
    const row = rowRaw as { id: string; expiresAt?: unknown };
    const expiresAt = row.expiresAt;
    if (expiresAt === null || expiresAt === undefined || expiresAt === "") {
      continue;
    }
    const expiresAtMs =
      typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      await DbUtilsExecSQL(span, SQL_QUERIES.DELETE_TOKEN, [row.id]);
    }
  }
}

export async function UsersApiTokensDataDelete(
  context: Span | undefined,
  id: string,
): Promise<void> {
  const span = tracer.startSpan("UsersApiTokensDataDelete", context);
  try {
    await DbUtilsExecSQL(span, SQL_QUERIES.DELETE_TOKEN, [id]);
  } finally {
    span.end();
  }
}

export async function UsersApiTokensDataDeleteByUser(
  context: Span | undefined,
  userId: string,
): Promise<void> {
  const span = tracer.startSpan("UsersApiTokensDataDeleteByUser", context);
  try {
    await DbUtilsExecSQL(span, SQL_QUERIES.DELETE_TOKENS_BY_USER, [userId]);
  } finally {
    span.end();
  }
}

/**
 * Record a token's last successful use. Best effort: skipped when the
 * optional columns are recognized as missing. A transient probe or write
 * failure propagates to the caller (Auth swallows last-used errors).
 */
export async function UsersApiTokensDataSetLastUsed(
  context: Span | undefined,
  id: string,
  lastUsedAt: string,
): Promise<void> {
  if (!(await UsersApiTokensDataSupportsOptionalColumns(context))) {
    return;
  }
  const span = startParentedSpan(
    tracer,
    "UsersApiTokensDataSetLastUsed",
    context,
  );
  try {
    await DbUtilsExecSQL(span, SQL_QUERIES.UPDATE_TOKEN_LAST_USED, [
      lastUsedAt,
      id,
    ]);
  } finally {
    span?.end();
  }
}

// Private Functions

function fromRaw(tokenRaw: any): UserApiToken {
  const apiToken = new UserApiToken();
  apiToken.id = tokenRaw.id;
  apiToken.name = tokenRaw.name;
  apiToken.userId = tokenRaw.userId;
  apiToken.tokenHash = tokenRaw.tokenHash;
  apiToken.dateCreated = tokenRaw.dateCreated;
  apiToken.expiresAt = tokenRaw.expiresAt ?? null;
  apiToken.lastUsedAt = tokenRaw.lastUsedAt ?? null;
  return apiToken;
}

// SQL
// Written SQLite-first with quoted identifiers (valid for both backends);
// the DbUtils facade converts `?` placeholders for Postgres.

const SQL_QUERIES = {
  GET_TOKEN_BY_ID: 'SELECT * FROM users_api_tokens WHERE "id" = ?',
  GET_TOKEN_BY_HASH: 'SELECT * FROM users_api_tokens WHERE "tokenHash" = ?',
  LIST_TOKENS_BY_USER:
    'SELECT * FROM users_api_tokens WHERE "userId" = ? ORDER BY "dateCreated" DESC, "id" ASC',
  LIST_TOKEN_EXPIRIES_BY_USER:
    'SELECT "id", "expiresAt" FROM users_api_tokens WHERE "userId" = ?',
  COUNT_TOKENS_BY_USER:
    'SELECT COUNT(*) as count FROM users_api_tokens WHERE "userId" = ?',
  INSERT_TOKEN:
    'INSERT INTO users_api_tokens ("id", "name", "userId", "tokenHash", "dateCreated") VALUES (?, ?, ?, ?, ?)',
  INSERT_TOKEN_WITH_EXPIRY:
    'INSERT INTO users_api_tokens ("id", "name", "userId", "tokenHash", "dateCreated", "expiresAt") VALUES (?, ?, ?, ?, ?, ?)',
  INSERT_TOKEN_IF_BELOW_CAP:
    'INSERT INTO users_api_tokens ("id", "name", "userId", "tokenHash", "dateCreated") SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM users_api_tokens WHERE "userId" = ?) < ?',
  INSERT_TOKEN_WITH_EXPIRY_IF_BELOW_CAP:
    'INSERT INTO users_api_tokens ("id", "name", "userId", "tokenHash", "dateCreated", "expiresAt") SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM users_api_tokens WHERE "userId" = ?) < ?',
  UPDATE_TOKEN_LAST_USED:
    'UPDATE users_api_tokens SET "lastUsedAt" = ? WHERE "id" = ?',
  DELETE_TOKEN: 'DELETE FROM users_api_tokens WHERE "id" = ?',
  DELETE_TOKENS_BY_USER: 'DELETE FROM users_api_tokens WHERE "userId" = ?',
};
