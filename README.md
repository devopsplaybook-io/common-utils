# @devopsplaybook.io/common-utils

Shared utility modules for [devopsplaybook.io](https://github.com/devopsplaybook-io) projects. Provides OpenTelemetry-aware database access (SQLite and PostgreSQL), configuration loading, telemetry context management, and reusable GitHub Actions CI/CD workflows.

## Contents

- [Node.js Library](#nodejs-library)
  - [Installation](#installation)
  - [Modules](#modules)
  - [Quick Start](#quick-start)
- [Shared GitHub Actions Workflows](#shared-github-actions-workflows)
  - [Reusable Workflows](#reusable-workflows)
  - [Adopting in Your Project](#adopting-in-your-project)

---

## Node.js Library

### Installation

```bash
npm install @devopsplaybook.io/common-utils
```

**Dependencies** (regular dependencies, installed automatically with the package):

| Package                                 | Purpose                                                                                                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@devopsplaybook.io/otel-utils`         | `StandardTracer`, `StandardLogger`, `StandardMeter`                                                                                                                            |
| `@devopsplaybook.io/otel-utils-fastify` | `OTelRequestSpan` lookup for the users routes                                                                                                                                  |
| `@fastify/rate-limit`                   | Per-route login/refresh/status throttling for the users and login-code routes (in-memory store by default; optional shared store via `rateLimitStore`)                         |
| `@opentelemetry/api`                    | OTel API (`SpanStatusCode`)                                                                                                                                                    |
| `@opentelemetry/sdk-trace`              | `Span` type                                                                                                                                                                    |
| `axios`                                 | HTTP client for the notifications and LLM integrations                                                                                                                         |
| `bcrypt`                                | Password hashing for the users module                                                                                                                                          |
| `better-sqlite3`                        | Synchronous SQLite driver                                                                                                                                                      |
| `fastify`                               | HTTP framework types for the users routes                                                                                                                                      |
| `fs-extra`                              | File system helpers                                                                                                                                                             |
| `jsonwebtoken`                          | JWT signing/verification for the auth module                                                                                                                                   |
| `pg`                                    | PostgreSQL client (`Pool`)                                                                                                                                                     |

**Node.js >= 22.12 is required** (`engines.node`). User and API-token ids are generated with the built-in `crypto.randomUUID()` (UUID v4).

`fastify` is kept as a regular dependency (not a peer dependency) because `UsersRoutes` is typed against its `FastifyInstance` / `RequestGenericInterface` types: apps that register the routes already have fastify, and apps that don't use the routes must not be forced to add it.

`@devopsplaybook.io/otel-utils-fastify` is a regular dependency for the same reason: `UsersRoutes` resolves the request span with its `OTelRequestSpan(req)`, which reads the span map populated by the library's Fastify hooks. The lookup needs the application and `common-utils` to share a single physical copy of that package; compatible `^1.x` ranges in both are deduped by npm, so a pinned older copy must be avoided.

**Subpath imports** -- every module is also exposed as a subpath export, so importing one module never pulls in the whole barrel (and with it the native database drivers):

| Subpath                                                     | Module                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------- |
| `@devopsplaybook.io/common-utils/otel`                      | `createOTelContext`                                     |
| `@devopsplaybook.io/common-utils/config`                    | `ConfigBase`                                            |
| `@devopsplaybook.io/common-utils/db`                        | `DbUtils` facade                                        |
| `@devopsplaybook.io/common-utils/db/sqlite`                 | `SqlDbUtils`                                            |
| `@devopsplaybook.io/common-utils/db/postgres`               | `PostgresDbUtils` + `PostgresSchemaDbUtils`             |
| `@devopsplaybook.io/common-utils/db/no-telemetry`           | `DbUtilsNoTelemetry`                                    |
| `@devopsplaybook.io/common-utils/users`                     | auth/users/routes module                                |
| `@devopsplaybook.io/common-utils/users/login-codes`         | login-with-code backend (core, routes, reference store) |
| `@devopsplaybook.io/common-utils/users/login-codes/testing` | `LoginCodesStore` conformance suite                     |
| `@devopsplaybook.io/common-utils/notifications`             | `NotificationsClient`                                   |
| `@devopsplaybook.io/common-utils/llm`                       | `LLMClient`                                             |
| `@devopsplaybook.io/common-utils/http-retry`                | `HttpRetry`                                             |
| `@devopsplaybook.io/common-utils/fastify-error-handler`     | `FastifyErrorHandlerRegister`                           |
| `@devopsplaybook.io/common-utils/system`                    | `SystemCommandExecute`                                  |
| `@devopsplaybook.io/common-utils/timeout`                   | `TimeoutWait`                                           |
| `@devopsplaybook.io/common-utils/test-environment`          | hermetic test env cleanup helper                        |

The root import (`@devopsplaybook.io/common-utils`) works unchanged. The published tarball contains only `dist/` (no sources, specs or workflows); requiring `package.json` through `@devopsplaybook.io/common-utils/package.json` is also allowed.

### Modules

#### `OTelContext` -- Telemetry Singleton Factory

Creates an isolated set of OTel singletons (tracer, meter, logger) for a server process.

```ts
import { createOTelContext } from "@devopsplaybook.io/common-utils";
import { StandardTracer, StandardMeter } from "@devopsplaybook.io/otel-utils";

const otel = createOTelContext();
otel.OTelSetTracer(new StandardTracer(config));
otel.OTelSetMeter(new StandardMeter(config));
otel.OTelLogger().initOTel(config);

// Later:
const tracer = otel.OTelTracer();
const span = tracer.startSpan("my-operation");
```

| Export                | Description                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------- |
| `createOTelContext()` | Returns `{ OTelTracer, OTelSetTracer, OTelMeter, OTelSetMeter, OTelLogger, OTelRequestSpan }` |

---

#### `ConfigBase` -- Configuration Base Class

Abstract class implementing the three-layer override strategy:

1. **Environment variable** (highest priority)
2. **config.json** file value
3. **Default** declared on the class property

```ts
import { ConfigBase } from "@devopsplaybook.io/common-utils";

class MyConfig extends ConfigBase {
  public MY_SETTING = "default";

  constructor() {
    super("my-service");
    this.addConfigField({ field: "MY_SETTING" });
  }

  async reload(): Promise<void> {
    await super.reload((msg) => console.log(msg));
  }
}

const config = new MyConfig();
await config.reload();
```

**Built-in fields** (pre-registered, no `addConfigField` needed):

| Field                                              | Default                                                          | Sensitive                           |
| -------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------- |
| `VERSION`                                          | library version (`package.json`)                                 | No                                  |
| `SERVICE_ID`                                       | constructor argument                                             | No                                  |
| `API_PORT`                                         | `8080`                                                           | No                                  |
| `JWT_VALIDITY_DURATION`                            | `2592000` (30 days)                                              | No                                  |
| `JWT_REVOCATION_ENABLED`                           | `false`                                                          | No                                  |
| `JWT_SESSION_MAX_DURATION`                         | `2592000` (30 days, `<= 0` disables)                             | No                                  |
| `JWT_ISSUER`                                       | `"devopsplaybook.io"` (`""` disables)                            | No                                  |
| `JWT_AUDIENCE`                                     | `"devopsplaybook.io"` (`""` disables)                            | No                                  |
| `API_TOKENS_MAX_PER_USER`                          | `100`                                                            | No                                  |
| `AUTH_RATE_LIMIT_LOGIN_MAX`                        | `10` (`<= 0` disables)                                           | No                                  |
| `AUTH_RATE_LIMIT_LOGIN_IP_MAX`                     | `0` (disabled)                                                   | No                                  |
| `AUTH_RATE_LIMIT_REFRESH_MAX`                      | `60` (`<= 0` disables; session refresh and own-password change)   | No                                  |
| `AUTH_RATE_LIMIT_STATUS_MAX`                       | `60` (`<= 0` disables)                                           | No                                  |
| `AUTH_RATE_LIMIT_WINDOW_SECONDS`                   | `60`                                                             | No                                  |
| `LOGIN_CODE_ENABLED`                               | `false` (opt-in)                                                 | No                                  |
| `LOGIN_CODE_TTL_SECONDS`                           | `300` (clamped to 30-3600)                                       | No                                  |
| `LOGIN_CODE_ROTATION_SECONDS`                      | `30` (clamped to 5-300)                                          | No                                  |
| `LOGIN_CODE_GRACE_SECONDS`                         | `30` (clamped to 0-600, capped at `LOGIN_CODE_ROTATION_SECONDS`) | No                                  |
| `LOGIN_CODE_POLL_INTERVAL_MS`                      | `2000` (clamped to 250-60000)                                    | No                                  |
| `LOGIN_CODE_MAX_ATTEMPTS`                          | `5` (clamped to 1-100)                                           | No                                  |
| `LOGIN_CODE_MAX_PENDING`                           | `100` (clamped to 1-1000000)                                     | No                                  |
| `LOGIN_CODE_RATE_LIMIT_CREATE_MAX`                 | `10` (`<= 0` disables)                                           | No                                  |
| `LOGIN_CODE_RATE_LIMIT_POLL_MAX`                   | `120` (`<= 0` disables)                                          | No                                  |
| `LOGIN_CODE_RATE_LIMIT_APPROVE_MAX`                | `10` (`<= 0` disables)                                           | No                                  |
| `LOGIN_CODE_APPROVE_REQUIRE_PASSWORD`              | `false`                                                          | No                                  |
| `PASSWORD_MIN_LENGTH`                              | `0` (non-empty only)                                             | No                                  |
| `BCRYPT_ROUNDS`                                    | `10` (clamped to 10-15)                                          | No                                  |
| `API_TOKENS_REVOKE_ON_PASSWORD_CHANGE`             | `false`                                                          | No                                  |
| `CORS_POLICY_ORIGIN`                               | `""`                                                             | No                                  |
| `DATA_DIR`                                         | `/data`                                                          | No                                  |
| `JWT_KEY`                                          | `""` (DB-managed, see `AuthInit`)                                | Yes                                 |
| `LOG_LEVEL`                                        | `"info"`                                                         | No                                  |
| `DATABASE_TYPE`                                    | `"sqlite"`                                                       | No                                  |
| `DATABASE_POSTGRES_HOST`                           | `""`                                                             | No                                  |
| `DATABASE_POSTGRES_PORT`                           | `5432`                                                           | No                                  |
| `DATABASE_POSTGRES_USER`                           | `""`                                                             | No                                  |
| `DATABASE_POSTGRES_PASSWORD`                       | `""`                                                             | Yes                                 |
| `DATABASE_POSTGRES_DATABASE`                       | `""`                                                             | No                                  |
| `DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS`           | `0` (disabled)                                                   | No                                  |
| `DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `0` (disabled)                                                   | No                                  |
| `DATABASE_SQLITE_JOURNAL_MODE`                     | `""` (SQLite default)                                            | No                                  |
| `DATABASE_SQLITE_BUSY_TIMEOUT_MS`                  | `0` (driver default)                                             | No                                  |
| `DATABASE_SQLITE_FOREIGN_KEYS`                     | `true`                                                           | No                                  |
| `DB_TELEMETRY_MODE`                                | `"parented"` (`all`, `parented`, `off`)                          | No                                  |
| `DB_TELEMETRY_SLOW_THRESHOLD_MS`                   | `50`                                                             | No                                  |
| All `OPENTELEMETRY_COLLECTOR_*` fields             | Various                                                          | No (except `_AUTHORIZATION_HEADER`) |

`VERSION` is detected from the library's own `package.json` (correct also for the published layout, read once per process) and can be overridden like any other field via the `VERSION` environment variable or the config file. `SERVICE_ID` can be overridden the same way. Values loaded from the environment or the config file are coerced to the type of the default value (numbers, booleans, arrays), so `"DATABASE_POSTGRES_PORT": "5433"` in `config.json` is applied as the number `5433`. Boolean strings are case-insensitive (`true/false`, `1/0`, `yes/no`); an invalid number, boolean or JSON value rejects `reload()` with an explicit error instead of silently keeping a string or disabling a feature. Non-string values in `config.json` are validated against the default's type at load time too (a finite number, boolean, string, or array/object matching the default's shape), so wrongly typed values such as `"API_PORT": true` or `"LOG_LEVEL": 123` fail fast at boot; optional fields whose default is `undefined`/`null` accept any JSON value. Re-registering an existing field through `addConfigField` merges aliases, never drops its `sensitive` flag, and makes its current value the new default. Defaults are captured from the instance on the first `reload()`, after the subclass field initializers have run, so a subclass overriding a base field (for example a longer `JWT_VALIDITY_DURATION`) keeps its declared default. **Pitfall**: with common-utils `<= 2.9.2` that capture did not exist — the base constructor registered `JWT_VALIDITY_DURATION` (and every other field) with its library default before the subclass field initializer ran, and `reload()` restored it, so a subclass override was silently discarded unless the subclass re-registered the field with `addConfigField` after assignment. From 2.10.1 the override is honoured; re-registering remains harmless and is the safest habit. Renewal thresholds must always stay below the token lifetime. A config file that exists but cannot be read or parsed is logged (a missing file is normal and stays silent). An unsupported `DATABASE_TYPE` makes `DbUtilsInit` reject with an explicit error.

`reload()` starts every field from its registered default and then overlays the environment and the config file, so a value that disappears (environment variable unset, key removed from `config.json`, or a temporary override reverted) is restored to the default instead of lingering in memory — and the `(from defaults)` log line then reports the actual value and source. Array and object defaults are deep-cloned on every reload, so mutating a live config value never leaks into a later reload. A `runtimeManaged` field (declared with `addConfigField({ field, runtimeManaged: true })`) is the exception: when neither layer provides a value, a non-empty value already set at runtime is kept and logged as `(from runtime)`; this is how the DB-managed `JWT_KEY` survives a config reload instead of being reset (a new non-empty environment/config value still wins, and a restart re-runs `AuthInit`).

`reload()` coerces values by the type of the default, so `DB_TELEMETRY_SLOW_THRESHOLD_MS` is parsed as a number and `DB_TELEMETRY_MODE` stays lowercase text; the two DB telemetry fields are validated in `SqlDbUtilsInit` / `PostgresDbUtilsInit` and an invalid mode or negative/non-numeric threshold rejects startup with an explicit error (see [DB Telemetry Policy](#db-telemetry-policy)).

`JWT_KEY` defaults to an empty string, which means **DB-managed**: `AuthInit` loads the key from `metadata.auth_token` and generates/persists one when absent. A non-empty value from the environment or the config file always takes precedence and is never written to the database (see the auth section for precedence and rotation). `JWT_KEY` is runtime-managed: a config reload never clears the key resolved at startup unless the environment or config file provides a new non-empty value, so replaying a config file cannot log every user out.

---

#### DB Telemetry Policy

Database calls follow the `DB_TELEMETRY_MODE` setting resolved by `SqlDbUtilsInit`, `PostgresDbUtilsInit` and `PostgresSchemaDbUtils.initSchema` (validated by `resolveDbTelemetryPolicy` in `DbTelemetry`):

| Mode                 | Behaviour                                                                                                                                                                                                                                                                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parented` (default) | An eager child span is created when the caller passes a parent span or a span is active in the current OTel context. Parentless calls (background jobs, startup helpers) run without a span; a **backdated** root span is emitted only when the call takes at least `DB_TELEMETRY_SLOW_THRESHOLD_MS` (default `50` ms) or throws (ERROR status). |
| `all`                | Every call gets a span, parented to the supplied span/context when there is one (the historical behaviour).                                                                                                                                                                                  |
| `off`                | No DB span is ever created (errors are still logged by the modules that log them).                                                                                                                                                                                                          |

The rule applies to `SqlDbUtilsExecSQL` / `SqlDbUtilsQuerySQL` / `SqlDbUtilsExecSQLFile`, the functional `PostgresDbUtils*` helpers (including the deprecated transaction helpers) and `PostgresSchemaDbUtils.execSQL` / `execSQLFile` / `querySQL` / `transaction`. Init and migration spans (`SqlDbUtilsInit`, `PostgresDbUtilsInit`, `initSchema`) stay eager. New server processes therefore create no DB root traces for fast polling, health checks or background sweeps while slow or failing queries remain visible with their original start time and the buffered `db.*` attributes/events.

`runWithDeferredSpan(tracer, name, fn, { isInteresting?, slowThresholdMs?, attributes? })` (and its async variant `runWithDeferredSpanAsync`) exposes the same pattern for non-DB background work: `fn` receives `undefined` as span, and a backdated root span is emitted only when `isInteresting(result)` is true, the call takes at least `slowThresholdMs` (default `100` ms) or it throws (ERROR status plus `recordException`).

Authentication helpers parent their span to the request span (`OTelRequestSpan(req)`): `AuthGetLiveUser` and `AuthResolveApiToken` only create a child span when the request carries one, so token/JWT resolution never produces a standalone root trace.

#### `SqlDbUtils` -- SQLite Database Access

Synchronous database operations using `better-sqlite3`. Reads and writes follow the [DB telemetry policy](#db-telemetry-policy) (by default an eager span only with a parent, otherwise a backdated span for slow or failing calls); `SqlDbUtilsInit` and its migration spans are always traced.

```ts
import {
  SqlDbUtilsSetOTel,
  SqlDbUtilsInit,
  SqlDbUtilsExecSQL,
  SqlDbUtilsQuerySQL,
} from "@devopsplaybook.io/common-utils";

// At startup
SqlDbUtilsSetOTel(tracer, logger);
await SqlDbUtilsInit(span, config, path.resolve(__dirname, "../sql"));

// Read
const rows = SqlDbUtilsQuerySQL(span, "SELECT * FROM users WHERE id = ?", [
  userId,
]);

// Write
const changes = SqlDbUtilsExecSQL(
  span,
  "UPDATE users SET name = ? WHERE id = ?",
  [name, userId],
);
```

| Export                  | Signature                      | Description                                      |
| ----------------------- | ------------------------------ | ------------------------------------------------ |
| `SqlDbUtilsSetOTel`     | `(tracer, logger)`             | Inject OTel instances                            |
| `SqlDbUtilsInit`        | `(span, config, sqlDir)`       | Open DB and run migrations                       |
| `SqlDbUtilsExecSQL`     | `(span, sql, params?)`         | Execute write, returns `number` (changes)        |
| `SqlDbUtilsQuerySQL`    | `(span, sql, params?, debug?)` | Execute read, returns `any[]`                    |
| `SqlDbUtilsExecSQLFile` | `(span, filename)`             | Execute an entire SQL file                       |
| `SqlDbUtilsGetDatabase` | `()`                           | Returns the `better-sqlite3` `Database` instance |

**Migration convention**: Files named `init-NNNN.sql` in `sqlDir`, applied in order. The name must match exactly (`^init-NNNN.sql$`): a file such as `backup-init-0005.sql` or `init-0005.sql.bak` is ignored. `init-0000.sql` must exist (it creates the `metadata` table) — a missing file rejects the init. Each migration file and its `db_version` row are applied inside a single transaction: a failing migration is rolled back, its version is **not** recorded, and it is retried on the next boot. Applied versions are compared numerically — `metadata.value` is a text-affinity column, so a plain `MAX(value)` would order `"9"` after `"10"` and re-apply the tenth and later migrations forever. SQLite has a single writer: never point two processes at the same database file while init/migrations run (Postgres is protected by an advisory lock instead).

Optional SQLite pragmas are applied when the database is opened:

| Config field                      | Effect                                                                  |
| --------------------------------- | ----------------------------------------------------------------------- |
| `DATABASE_SQLITE_JOURNAL_MODE`    | `delete` (default), `truncate`, `persist`, `memory`, `wal` or `off`     |
| `DATABASE_SQLITE_BUSY_TIMEOUT_MS` | How long a write waits for a lock before failing (`0` = driver default) |
| `DATABASE_SQLITE_FOREIGN_KEYS`    | Enable `PRAGMA foreign_keys` (default on, matching better-sqlite3)      |

---

#### `PostgresDbUtils` -- PostgreSQL Database Access

Async (Promise-based) database operations using `pg.Pool`. Operations follow the [DB telemetry policy](#db-telemetry-policy); `PostgresDbUtilsInit` and migration spans are always eager.

| Export                             | Signature                      | Description                                                                           |
| ---------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------- |
| `PostgresDbUtilsSetOTel`           | `(tracer, logger)`             | Inject OTel instances                                                                 |
| `PostgresDbUtilsInit`              | `(span, config, sqlDir)`       | Create pool and run migrations                                                        |
| `PostgresDbUtilsExecSQL`           | `(span, sql, params?)`         | Execute write, returns `Promise<number>`                                              |
| `PostgresDbUtilsQuerySQL`          | `(span, sql, params?, debug?)` | Execute read, returns `Promise<any[]>`                                                |
| `PostgresDbUtilsExecSQLFile`       | `(span, filename)`             | Execute an entire SQL file                                                            |
| `PostgresDbUtilsGetPool`           | `()`                           | Returns the `pg.Pool` instance; throws before `PostgresDbUtilsInit`                   |
| `PostgresDbUtilsTransaction`       | `(span, callback)`             | Run a callback on one client inside `BEGIN`/`COMMIT`, rolling back on error           |
| `PostgresDbUtilsTransactionStart`  | `(span)`                       | **Deprecated** — `BEGIN` on a pooled connection; warns at call time, removed in 3.0.0 |
| `PostgresDbUtilsTransactionCommit` | `(span)`                       | **Deprecated** — may commit a different session; warns at call time, removed in 3.0.0 |

Pool defaults: `max: 20`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 10000`. `DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS` and `DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS` set the matching per-session settings on every pool (`0`, the default, keeps them disabled — the historical behaviour). Migrations run inside a transaction and are serialised across replicas with a Postgres advisory lock, so two pods booting at the same time cannot apply the same `init-NNNN.sql` twice. The same migration conventions as SQLite apply (`init-0000.sql` must exist, versions are compared numerically). `PostgresDbUtilsGetPool()` throws `Postgres pool not initialized; call PostgresDbUtilsInit first` instead of returning `undefined`. The deprecated `PostgresDbUtilsTransactionStart` / `PostgresDbUtilsTransactionCommit` run `BEGIN`/`COMMIT` through the pool and can land on different sessions: they log a warning at call time, are documented as hazardous and will be removed in the next major (3.0.0) — use `PostgresDbUtilsTransaction` instead.

---

#### `PostgresSchemaDbUtils` -- Multi-Schema PostgreSQL Access

`initSchema` resolves the DB telemetry policy from its config; `execSQL`, `execSQLFile`, `querySQL` and `transaction` accept an optional span (`Span | undefined`) and follow the [DB telemetry policy](#db-telemetry-policy).

Class-based PostgreSQL utility that manages per-schema connection pools (used during migrations) and an optional shared runtime pool (used for application queries). Ideal for multi-schema setups where each module owns its own schema.

```ts
import { PostgresSchemaDbUtils } from "@devopsplaybook.io/common-utils";

// Create one instance per schema
const AuthDb = new PostgresSchemaDbUtils("AUTH");
const DictionaryDb = new PostgresSchemaDbUtils("DICTIONARY");

// Initialize OTel (once, shared across all instances)
AuthDb.initOTel(tracer, logger);

// Init schema pool (creates schema + runs migrations)
await AuthDb.initSchema(span, config, path.resolve(__dirname, "../sql/auth"));
await DictionaryDb.initSchema(span, config, path.resolve(__dirname, "../sql/dictionary"));

// Init shared runtime pool (call on any instance)
AuthDb.initRuntimePool(config);

// Query using the shared runtime pool (the default)
const users = await AuthDb.querySQL(span, "SELECT * FROM users WHERE id = $1", [userId]);

// Pass useSchemaPool = true to target the schema-specific pool (migrations, admin tasks)
const rows = await AuthDb.querySQL(span, "SELECT ...", [], true);

// Transactions
await AuthDb.transaction(span, async (client) => {
  await client.query("INSERT INTO ...", [...]);
  await client.query("UPDATE ...", [...]);
});

// Cleanup
await AuthDb.closeAll();
```

| Method                                            | Description                                                                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `new PostgresSchemaDbUtils(schemaName)`           | Create instance for a specific schema                                                                                                 |
| `initOTel(tracer, logger)`                        | Inject OTel instances (shared across all instances)                                                                                   |
| `initSchema(context, config, sqlDir)`             | Create schema pool and run migrations                                                                                                 |
| `initSchemaPool(context, config)`                 | Create (or replace) only the schema pool, without creating the schema or running migrations                                         |
| `initRuntimePool(config)`                         | Create (or replace) the shared runtime pool; returns `Promise<void>` that resolves once the previous pool is closed (`config` change) |
| `execSQL(context, sql, params?, useSchemaPool?)`  | Execute write, returns `Promise<number>`                                                                                              |
| `execSQLFile(context, filename, useSchemaPool?)`  | Execute an entire SQL file                                                                                                            |
| `querySQL(context, sql, params?, useSchemaPool?)` | Execute read, returns `Promise<any[]>`                                                                                                |
| `transaction(context, callback, useSchemaPool?)`  | Run callback inside a transaction                                                                                                     |
| `closeAll()`                                      | Close all pools managed by this instance                                                                                              |

`useSchemaPool` (default `false`) selects between the shared runtime pool (application queries — call `initRuntimePool(config)` first) and the schema-specific pool created by `initSchema` (migrations, schema administration). The default is `false`; pass `true` explicitly for schema-pool access.

---

#### `DbUtils` -- Unified Database Facade

Dispatches to SQLite or Postgres based on `config.DATABASE_TYPE`. Write SQL using SQLite-style `?` placeholders; they are automatically converted to `$1, $2, ...` for Postgres.

```ts
import {
  DbUtilsSetOTel,
  DbUtilsInit,
  DbUtilsExecSQL,
  DbUtilsQuerySQL,
} from "@devopsplaybook.io/common-utils";

DbUtilsSetOTel(tracer, logger);
await DbUtilsInit(span, config, sqlDir);

// Works with both SQLite and Postgres -- placeholders auto-converted
const rows = DbUtilsQuerySQL(span, "SELECT * FROM users WHERE id = ?", [
  userId,
]);
```

| Export                                        | Description                                  |
| --------------------------------------------- | -------------------------------------------- |
| `DbUtilsSetOTel(tracer, logger)`              | Set OTel on both backends                    |
| `DbUtilsInit(span, config, sqlDir)`           | Init the active backend                      |
| `DbUtilsExecSQL(span, sql, params?)`          | Write with auto-conversion                   |
| `DbUtilsQuerySQL(span, sql, params?, debug?)` | Read with auto-conversion                    |
| `DbUtilsGetDatabase()`                        | Returns native handle (`Database` or `Pool`) |
| `DbUtilsGetType()`                            | Returns `"sqlite"` or `"postgres"`           |
| `convertToPostgresPlaceholders(sql)`          | Converts `?` to `$1, $2, ...`                |
| `convertToPostgresPlaceholdersCached(sql)`    | Same conversion with a bounded LRU cache     |

`convertToPostgresPlaceholders` rewrites only real placeholder `?` characters: single- and double-quoted literals (with `''` escapes), dollar-quoted strings (`$$…$$`, `$tag$…$tag$`) and `--` / `/* */` comments are skipped. E-string literals (`E'…'`, `e'…'`) additionally honour backslash escapes, so `E'it\'s ?'` keeps its `?`; ordinary strings follow `standard_conforming_strings` (a backslash does not escape the closing quote). The Postgres jsonb `?` operator is **not** supported — use the function form (`jsonb_exists(column, 'key')`). `DbUtilsExecSQL`/`DbUtilsQuerySQL` use `convertToPostgresPlaceholdersCached`: conversion runs once per distinct SQL text and the bounded LRU is shared with `DbUtilsNoTelemetry`. `DbUtilsInit` rejects an unsupported `DATABASE_TYPE` with an explicit error.

---

#### `DbUtilsNoTelemetry` -- High-Throughput Path

Same SQL operations but **without** creating OTel spans. Use on hot paths where span overhead matters.

```ts
import {
  DbUtilsNoTelemetrySetLogger,
  DbUtilsNoTelemetryExecSQL,
  DbUtilsNoTelemetryBatchInsert,
} from "@devopsplaybook.io/common-utils";

DbUtilsNoTelemetrySetLogger(logger);

DbUtilsNoTelemetryExecSQL("INSERT INTO log (msg) VALUES (?)", [message]);

// Batch insert: builds multi-row INSERT
DbUtilsNoTelemetryBatchInsert(
  "INTO prices (token, price, ts)", // static fragment, never from request data
  3, // number of columns
  [
    ["BTC", 65000, "2024-01-01"],
    ["ETH", 3200, "2024-01-01"],
  ], // rows
);
```

| Export                                                    | Description                       |
| --------------------------------------------------------- | --------------------------------- |
| `DbUtilsNoTelemetrySetLogger(logger)`                     | Inject logger for error reporting |
| `DbUtilsNoTelemetryExecSQL(sql, params?)`                 | Write without spans               |
| `DbUtilsNoTelemetryQuerySQL(sql, params?, debug?)`        | Read without spans                |
| `DbUtilsNoTelemetryBatchInsert(tableCols, numCols, rows)` | Optimized multi-row INSERT        |

Repeated statements are compiled once per connection: prepared statements are cached per SQL string (bounded cache, cleared on re-init), which removes the per-call `prepare` cost on ingestion hot paths. `DbUtilsNoTelemetryBatchInsert` chunks large row sets automatically so the generated statement stays below the driver parameter limit (65535 parameters for Postgres, 32766 for SQLite) instead of failing with an opaque driver error. A chunked batch is atomic: SQLite runs all chunks in one `better-sqlite3` transaction and Postgres runs them on one pooled client inside `BEGIN`/`COMMIT`, so a failure mid-batch inserts **none** of the rows. `?`-to-`$N` conversion results are cached in the bounded LRU shared with the `DbUtils` facade.

`DbUtilsNoTelemetryBatchInsert`'s `tableCols` argument is interpolated into the generated SQL, so it is a **trusted, static, developer-controlled fragment** (`"INTO table (col1, col2)"`, optionally schema-qualified and with unquoted or double-quoted identifiers): **never** derive it from request data. The function validates that shape (`INTO <table> (<column>, ...)`) and throws on anything else, such as extra statements, comments, a `VALUES` clause or a missing column list. Column values remain parameterised.

---

#### `HanziUtils` and list models -- Chinese text helpers

`simplify(text)` converts traditional Chinese to simplified (`opencc-js`), `traditionalize(text)` converts simplified to traditional, and `pinyinify(text)` returns pinyin with tone marks (`pinyin-pro`).

The shared list models export `List`, `ListType`, `ListVisibilityType` and `ListWord`; ids are generated with `crypto.randomUUID()` (`List` defaults `words` to `[]` and `version` to `0`). All symbols are exported from the root barrel.

```ts
import { pinyinify, simplify, List, ListType } from "@devopsplaybook.io/common-utils";
```

---

#### `TestEnvironment` -- Hermetic Test Setup

`clearConfigEnvironment(env = process.env)` deletes ambient integration/config environment variables and returns the removed keys. The generic matching list is:

- prefixes: `OPENTELEMETRY_`, `OTEL_`, `PLANNER_`, `NOTIFICATIONS_`, `KUBERNETES_WEB_TOKEN_`, `GH_TOKEN`, `GITHUB_TOKEN`, `GIT_`
- exact names: `DATA_DIR`, `CONFIG_FILE`

Unrelated settings such as `TEST_POSTGRES`, `DATABASE_POSTGRES_*`, `POSTGRES_*`, `NODE_ENV`, `TZ`, `PATH` and cloud provider credentials (`AWS_*`, etc.) are preserved. `registerTestEnvironmentCleanup({ beforeEach })` clears immediately and registers the same cleanup for every `beforeEach`.

The module is exported both from the root barrel and from the Node-builtin-free `@devopsplaybook.io/common-utils/test-environment` subpath, so web test setups can import it too. Ready-to-use snippets are shipped under `docs/test-environment/`:

Jest (`jest.setup.cjs`, referenced from `setupFilesAfterEnv`):

```js
const {
  registerTestEnvironmentCleanup,
} = require("@devopsplaybook.io/common-utils/test-environment");
registerTestEnvironmentCleanup({ beforeEach });
```

Vitest (`vitest.setup.ts`, referenced from `setupFiles`):

```ts
import { beforeEach } from "vitest";
import { clearConfigEnvironment } from "@devopsplaybook.io/common-utils/test-environment";
clearConfigEnvironment();
beforeEach(() => {
  clearConfigEnvironment();
});
```

Place this setup last in `setupFilesAfterEnv`/`setupFiles` so it clears anything set by earlier setup files. Tests that need intentional environment variables must set them inside the test or a `beforeEach` defined after setup (setup hooks run first). OTel exporters are suppressed automatically when `NODE_ENV=test`; a test suite that asserts exporter wiring may opt in locally with `OPENTELEMETRY_TEST_EXPORT=true` in that test only — never set it globally for suites that could reach a live collector.

---

#### `Notifications` -- Central Notifications Client

Fail-safe client for sending notifications to the central notifications service (the `notifications` project). The client never throws when misconfigured: it is simply disabled, the integration status is logged exactly once at construction time, and follow-up `send` calls on a disabled client are silent and resolve to `null`.

```ts
import { NotificationsClient } from "@devopsplaybook.io/common-utils";

const client = new NotificationsClient({
  apiEndpoint: config.NOTIFICATIONS_API,
  apiToken: config.NOTIFICATIONS_TOKEN,
  logger: OTelLogger().createModuleLogger("notifications"),
});

// Optional helpers per severity
await client.info("Job started", "Nightly sync running", "my-app");
await client.success("Job finished", "Nightly sync done", "my-app");
await client.warning("Disk usage high", "85% on /data", "my-app");
await client.error("Job failed", "Nightly sync crashed", "my-app");

// Or a full payload
await client.send({
  title: "Deployment finished",
  body: "Version 1.2.3 deployed to production",
  source: "my-app",
  severity: "success",
  data: JSON.stringify({ version: "1.2.3" }),
});
```

| Export                 | Description                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `NotificationsClient`  | HTTP client with `send` plus `info`/`success`/`warning`/`error` helpers            |
| `NotificationsConfig`  | `{ apiEndpoint, apiToken, timeoutMs?, retry?, logger? }` constructor configuration |
| `NotificationPayload`  | `{ title, body?, source?, severity?, data? }` request payload                      |
| `NotificationResponse` | Shape returned by the notifications API                                            |
| `NotificationSeverity` | `"info" \| "warning" \| "error" \| "success"`                                      |
| `NotificationsLogger`  | Minimal logger interface (`info`/`warn`/`error`), console by default               |

**Behaviour when not configured**: when `apiEndpoint` or `apiToken` is empty the client logs `"Notifications integration disabled (...)"` once at construction and every `send`/helper call resolves to `null` without logging, so the parent application never fails.

**Timeouts and retries**: requests time out after 10 seconds by default; `timeoutMs` overrides the value and `timeoutMs: 0` disables the timeout (non-finite or negative values fall back to the default). `retry` optionally retries network errors, HTTP 429 and 5xx responses with exponential backoff and full jitter (`{ maxAttempts?, baseDelayMs?, maxDelayMs? }`, see `HttpRetry`); retries are disabled by default and each retry is logged through `logger.warn` without request headers or the API token.

---

#### `LLM` -- OpenAI-Compatible Chat Completions Client

Client for any OpenAI-compatible chat completions API (DeepSeek, Moonshot, Ollama, etc.), centralizing the `LLM_API_KEY` / `LLM_API_URL` / `LLM_MODEL` integration used across server projects. The client follows the same fail-safe pattern as the notifications client: it is disabled (and logs once at construction) when `apiKey`, `apiUrl` or `model` is missing. Unlike notifications, `request` on a disabled client throws, since a silently empty LLM result is rarely what the caller wants — check `isEnabled()` first.

```ts
import { LLMClient } from "@devopsplaybook.io/common-utils";

const llm = new LLMClient({
  apiKey: config.LLM_API_KEY,
  apiUrl: config.LLM_API_URL,
  model: config.LLM_MODEL,
  logger: OTelLogger().createModuleLogger("llm"),
});

if (llm.isEnabled()) {
  const response = await llm.request([
    { role: "system", content: "You summarize text." },
    { role: "user", content: someText },
  ]);
  console.log(response.content, response.totalTokens);

  // JSON output mode (response_format: json_object) and per-call model override
  const json = await llm.request(
    [{ role: "user", content: "Reply with a JSON object" }],
    { jsonMode: true, model: "other-model" },
  );
}
```

| Export              | Description                                                                        |
| ------------------- | ---------------------------------------------------------------------------------- |
| `LLMClient`         | HTTP client with `isEnabled()` and `request(messages, options?)`                   |
| `LLMClientConfig`   | `{ apiKey, apiUrl, model, timeoutMs?, retry?, logger? }` constructor configuration |
| `LLMMessage`        | `{ role, content }` chat message                                                   |
| `LLMRequestOptions` | `{ jsonMode?, model?, timeoutMs? }` per-request overrides                          |
| `LLMResponse`       | `{ content, totalTokens }` normalized response                                     |
| `LLMLogger`         | Minimal logger interface (`info`/`error`, optional `warn`), console by default     |

**Behaviour details**: requests are sent with `stream: false` and Bearer authentication; the default timeout is 120 seconds. `timeoutMs` overrides it both on the client (`LLMClientConfig`) and per request (`LLMRequestOptions`), and `timeoutMs: 0` disables the timeout in both places. A non-finite or negative `timeoutMs` is ignored in both places: client-level falls back to the 120-second default, and a per-request override falls back to the client-level timeout (`timeoutMs: 0` still disables it). Provider errors are rethrown as `Error` carrying the provider message when available (e.g., `error.message` from the HTTP response); the error's `cause` is the sanitized `{ name, message, status?, code? }` object, never the raw Axios error (whose config carries the Authorization header). An empty content is returned as-is — applications that need an empty-content policy (e.g., retry on reasoning models) keep it in their own code. `retry` optionally retries network errors, HTTP 429 and 5xx responses with exponential backoff; it is disabled by default because retrying a completion can duplicate work and billing (see `HttpRetry`).

---

#### `Auth`, `User`, `UserSession`, `UserPassword`, `UsersData`, `UsersRoutes` -- Authentication and User Management

Standard JWT-based authentication and user management shared across all server projects: JWT key persistence in the `metadata` table, request authentication helpers, bcrypt password hashing, users CRUD, and ready-to-register fastify routes (login, user CRUD, password change).

```ts
import {
  AuthSetOTel,
  AuthInit,
  UsersDataSetOTel,
  UsersRoutes,
} from "@devopsplaybook.io/common-utils";

// At startup, after DbUtilsInit:
AuthSetOTel(otel.OTelTracer());
UsersDataSetOTel(otel.OTelTracer());
UsersApiTokensDataSetOTel(otel.OTelTracer(), otel.OTelLogger()); // logger optional
await AuthInit(span, config, ["traces", "metrics", "logs"]); // app scopes

// Register the standard user routes:
fastify.register(new UsersRoutes().getRoutes, { prefix: "/api/users" });

// Optional: share rate-limit counters across replicas (e.g. a Redis store):
fastify.register(new UsersRoutes().getRoutes, {
  prefix: "/api/users",
  rateLimitStore: MyRedisStore, // a @fastify/rate-limit store constructor
});
```

| Export                                                                                                  | Description                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AuthSetOTel`                                                                                           | Injects the OTel tracer used by the auth module (before `AuthInit`)                                                                                                                                                                                                                                                                              |
| `AuthInit`                                                                                              | Registers app scopes, then resolves the JWT key: a non-empty configured `JWT_KEY` wins (never persisted); otherwise the key is loaded from `metadata` or generated and persisted (under an advisory lock)                                                                                                                                        |
| `AuthGenerateJWT`                                                                                       | Signs a JWT for a user (admins get all scopes). Optional `{ sessionStartedAt }` preserves the absolute session clock across renewals; the token carries `iat`, `exp`, `sessionStartedAt`, `iss`, `aud` and a random `jti`                                                                                                                        |
| `AuthSessionExpired`                                                                                    | `true` when a `UserSession` exceeded `JWT_SESSION_MAX_DURATION` (measured from `sessionStartedAt`, falling back to `issuedAt`; `<= 0` disables)                                                                                                                                                                                                  |
| `AuthGetLiveUser`                                                                                       | Resolves the user behind the request credentials from the database (resolved once per request, including negative results); `null` when unauthenticated, deleted or revoked. **Use this for authorization.**                                                                                                                                     |
| `AuthMustBeAuthenticated`                                                                               | Guard: 401 `UNAUTHENTICATED` when not authenticated / user deleted, otherwise any valid JWT or user API token                                                                                                                                                                                                                                    |
| `AuthMustBeAdmin`                                                                                       | Guard: 401 `UNAUTHENTICATED` when unauthenticated, 403 `FORBIDDEN` when the **live** role is not `admin`                                                                                                                                                                                                                                         |
| `AuthHasScope`                                                                                          | Guard: 401 `UNAUTHENTICATED` when unauthenticated, 403 `FORBIDDEN` unless the **live** user is admin or has the scope                                                                                                                                                                                                                            |
| `AuthGetUserSession`                                                                                    | Returns the `UserSession` decoded from the request credentials (claims; display only, never authorization)                                                                                                                                                                                                                                       |
| `AUTH_ERROR_CODE_UNAUTHENTICATED` / `AUTH_ERROR_CODE_FORBIDDEN` / `AUTH_ERROR_CODE_INVALID_CREDENTIALS` | Stable machine-readable codes (`"UNAUTHENTICATED"`, `"FORBIDDEN"`, `"INVALID_CREDENTIALS"`)                                                                                                                                                                                                                                                      |
| `AuthJwtRevocationEnabled` / `AuthGetApiTokensMaxPerUser`                                               | Current `JWT_REVOCATION_ENABLED` / `API_TOKENS_MAX_PER_USER` values                                                                                                                                                                                                                                                                              |
| `AuthGetRateLimitLoginMax` / `AuthGetRateLimitRefreshMax` / `AuthGetRateLimitWindowSeconds`             | Current `AUTH_RATE_LIMIT_*` values (defaults 10 / 60 / 60)                                                                                                                                                                                                                                                                                       |
| `AuthGetRateLimitLoginIpMax` / `AuthGetRateLimitStatusMax`                                              | Optional per-IP login limit (default `0` = off) and status-endpoint limit (default `60`)                                                                                                                                                                                                                                                         |
| `AuthGetJwtSessionMaxDuration` / `AuthGetJwtIssuer` / `AuthGetJwtAudience`                              | Current `JWT_SESSION_MAX_DURATION` / `JWT_ISSUER` / `JWT_AUDIENCE` values                                                                                                                                                                                                                                                                        |
| `AuthSetAuditHandler` / `AuthAuditEmit` / `AuthAuditEvent`                                              | Structured audit events (see **Audit events** below)                                                                                                                                                                                                                                                                                             |
| `User`, `UserRole`, `UserScope`                                                                         | User model; scopes are application-defined strings. `User.fromJson(payload)` returns `null` when the payload is missing **or has no `id`** — it never fabricates a fresh identity for an unidentified payload                                                                                                                                    |
| `UserSession`                                                                                           | Decoded session: `isAuthenticated`, `userId`, `userName`, `role`, `scopes` plus display metadata `credentialType` (`"jwt"` / `"api_token"`), `issuedAt`, `expiresAt`, `sessionStartedAt`                                                                                                                                                         |
| `UserApiToken`                                                                                          | API token model (only the SHA-256 hash is persisted)                                                                                                                                                                                                                                                                                             |
| `UserPasswordSetPolicy` / `UserPasswordGetMinLength` / `UserPasswordGetBcryptRounds`                    | Install a password policy (minimum length, optional custom validator and bcrypt cost) and read the effective values                                                                                                                                                                                                                              |
| `UserPasswordValidate`                                                                                  | Returns an error message when a password violates the policy/72-byte bcrypt limit, otherwise `null`                                                                                                                                                                                                                                              |
| `UserPasswordSetPassword` / `UserPasswordCheckPassword` / `UserPasswordCheckPasswordDummy`              | bcrypt hashing, verification and the timing-equalizing dummy compare                                                                                                                                                                                                                                                                             |
| `UsersDataSetOTel`                                                                                      | Injects the OTel tracer used by the users data module                                                                                                                                                                                                                                                                                            |
| `UsersData*`                                                                                            | Users table CRUD (`Get`, `GetByName`, `List`, `Count`, `CountAdmins`, `Add`, `UpdateUser`, `UpdatePassword`, `Delete`, `BumpTokenVersion`)                                                                                                                                                                                                       |
| `UsersDataAddIfEmpty`                                                                                   | First-admin bootstrap insert (`(span, user, { lock? })`): serialised by the `users_bootstrap` advisory lock by default, `{ lock: false }` only when the caller already holds it                                                                                                                                                                  |
| `isUniqueViolationError`                                                                                | Detects unique-constraint violations (SQLite/Postgres)                                                                                                                                                                                                                                                                                           |
| `UsersApiTokensDataSetOTel`                                                                             | Injects the OTel tracer (and optional `StandardLogger`) used by the API tokens data module                                                                                                                                                                                                                                                       |
| `UsersApiTokensData*`                                                                                   | API tokens table CRUD (`Get`, `GetByTokenHash`, `ListByUser`, `CountByUser`, `Add`, `Delete`, `DeleteByUser`, `SetLastUsed`)                                                                                                                                                                                                                     |
| `UsersRoutes`                                                                                           | Fastify routes: `GET /status/initialization`, `POST /session` (login), `POST /session/refresh` (renew an authenticated session), user CRUD, `PUT /password`, API tokens (`POST/GET /tokens`, `DELETE /tokens/:id`); login, session refresh, status and own-password change are rate limited. `getRoutes(fastify, { rateLimitStore? })` accepts an optional shared rate-limit store |
| `UsersRoutesOptions`                                                                                    | `{ rateLimitStore?: FastifyRateLimitStoreCtor, loginCodes?: LoginCodesRoutesOptions }` — inject a shared rate-limit store and/or enable the login-with-code routes                                                                                                                                                                               |
| `LoginCodesRoutes`                                                                                      | Fastify plugin for the opt-in login-with-code protocol (see the next section); `createLoginCodesStoreCommonUtils()` returns the reference `LoginCodesStore` over the `DbUtils` facade                                                                                                                                                            |

**Live authorization**: the guards (`AuthMustBeAuthenticated`, `AuthMustBeAdmin`, `AuthHasScope`) and `AuthGetLiveUser` resolve the user from the database on every request. The credential resolution runs once per request and caches **negative results too**: the in-flight resolution is stored as a single promise on the request (`req._jwtPromise`) before any await, so concurrent helpers share it instead of observing a half-resolved credential, and a revoked or invalid credential rejected by the first helper call cannot authorize a later guard or route handler in the same request. An unauthenticated request performs no repeated lookups. A guard and the route handler still share at most one live-user read (cached as `req._authLiveUserPromise`, so concurrent helpers await the same read). The JWT `role`/`scopes` claims are therefore **not** authoritative: a demoted admin loses admin rights on the next request, a revoked scope is denied immediately and a deleted user is rejected. `AuthGetUserSession` still returns the claims and must only be used for display/non-authorization purposes. With `JWT_REVOCATION_ENABLED` the tokenVersion check reuses the same live-user read.

**Username case rule**: user names are matched **case-insensitively** for login (`POST /session`) and for uniqueness (`POST /`): the lookup and the create pre-check compare `LOWER("name")`, matching the case-insensitive unique index. The registered casing is preserved — it is returned in responses and carried in JWTs — so a user registered as `Admin` can log in as `admin`, and registering a name differing only by case (`alice` when `Alice` exists) is rejected with **400** `{ error: "Username Already Exists" }`. The `LOWER("name")` unique index remains the authority against concurrent registrations. The login rate-limit bucket is keyed by the lowercased name, so a user has one bucket regardless of the casing typed.

**Status codes**: unauthenticated (missing/expired/revoked credentials or deleted user) → **401** with `{ error: "Authentication Required", code: "UNAUTHENTICATED" }`; authenticated but not allowed → **403** with `{ error: "Access Denied", code: "FORBIDDEN" }`. Failed logins (unknown user or wrong password) answer **401** with `{ error: "Authentication Failed", code: "INVALID_CREDENTIALS" }` so clients can keep an existing session; a wrong old password on `PUT /password` stays 403. Exchanging an API token for a JWT (`POST /session` or `POST /session/refresh` with an API-token `Authorization` header) answers **403** with `{ error: "Session Token Required", code: "FORBIDDEN" }`. The guards send the response and then throw — callers must wrap them in `try/catch` and `return` from the catch block (see the `UsersRoutes` implementations).

**Session lifetime**: access tokens are valid for `JWT_VALIDITY_DURATION` (default **30 days**, so an idle browser session lasts a month) and can be renewed with `POST /session/refresh` or an authenticated `POST /session`. Renewal never resets the **absolute session lifetime** `JWT_SESSION_MAX_DURATION` (default **30 days**, `<= 0` disables): the first mint records `sessionStartedAt`, each renewal carries it forward, and `AuthGenerateJWT` caps `exp` at `sessionStartedAt + JWT_SESSION_MAX_DURATION`. `AuthSessionExpired` and both renewal endpoints reject a session past that limit with 401 `UNAUTHENTICATED`. There is **no refresh-token rotation**: the API only has a session JWT that can be renewed, so a stolen token can be renewed until the absolute lifetime ends — the absolute cap and the opt-in revocation flag are the mitigation (a rotation scheme would require new endpoints and state, and is intentionally out of scope). Clients that want shorter access tokens for other reasons can set `JWT_VALIDITY_DURATION` explicitly and renew within the 30-day absolute cap.

**Session policy**: the single source of truth for the validity, absolute cap and renewal mechanism of every deployed application is [`docs/auth-session-policy.md`](./docs/auth-session-policy.md). The standard rule is a **30-day sliding validity** with a **90-day absolute cap**, renewed on application start, `visibilitychange`, `focus` and when 20 % or less of the lifetime remains; the document lists the documented exceptions (Restic Secrets Manager, Study Guide, Cloud Photo Manager) and the apps that keep their own model. The same document explains signing-key rotation: changing the configured `JWT_KEY` (or the DB `metadata.auth_token` value) invalidates every existing session.

**Session policy guardrail**: `AuthSessionPolicyCheck`, `AuthSessionPolicyLog` and `AuthSessionPolicyAssert` validate the effective values after `config.reload()` and fail loudly when a validity is unreasonably short, when the absolute cap is smaller than the validity while sliding renewal is expected, or when the values drift from the documented policy. `AuthSessionPolicyLog` emits the stable startup line `Auth session policy: app=<id> validity=<s>s cap=<s>s renewal=<sliding|fixed> status=ok` (or `status=error` followed by `Auth session policy error: ...` lines); `AuthSessionPolicyAssert` throws instead of logging when an app should refuse to boot:

```ts
import {
  AuthSessionPolicyAssert,
  AuthSessionPolicyLog,
} from "@devopsplaybook.io/common-utils";

await config.reload((message) => logger.info(message));
AuthSessionPolicyLog(config, {
  app: "my-app",
  logger: (message) => logger.info(message),
  throwOnError: true, // or use AuthSessionPolicyAssert(config, { app: "my-app" })
});
```

**JWT key precedence and rotation**: precedence is non-empty environment/config `JWT_KEY` > `metadata.auth_token` > generated and persisted value. `AuthInit` never reads or writes the database when a non-empty key is configured, and never logs the key. Changing the configured key (or the stored metadata value) invalidates every previously issued session; to keep a DB-managed key after removing a configured value, update `metadata` (`UPDATE metadata SET value='<new>' WHERE "type"='auth_token'`). With `JWT_REVOCATION_ENABLED=true` (default `false`), every JWT request re-reads the user and rejects tokens whose `tokenVersion` claim is stale; password changes, role/scope changes and deletion therefore invalidate previously issued JWTs. This requires the `users.tokenVersion` column.

**Rate limiting**: `POST /session` is limited per IP + lowercased username (default 10 per 60 s; the lowercased key matches the case-insensitive login lookup, so one bucket per user), `POST /session/refresh` per IP (default 60 per 60 s), `PUT /password` per IP (default 60 per 60 s, reusing the refresh limit with its own per-route bucket) and `GET /status/initialization` per IP (default 60 per 60 s); configure with `AUTH_RATE_LIMIT_LOGIN_MAX`, `AUTH_RATE_LIMIT_REFRESH_MAX`, `AUTH_RATE_LIMIT_STATUS_MAX` and `AUTH_RATE_LIMIT_WINDOW_SECONDS`. A value `<= 0` disables the limiter for that route. Because the per-username login key lets an attacker rotate usernames from one address, an optional second per-IP login limiter is available through `AUTH_RATE_LIMIT_LOGIN_IP_MAX` (default `0` = disabled). Exceeding a limit answers **429** with `{ error: "Too Many Requests", code: "RATE_LIMITED", ... }` and a `Retry-After` header.

The limiter is registered lazily by `UsersRoutes` (`@fastify/rate-limit`, `hook: "preHandler"` so the login body is parsed before keying). By default it uses the in-memory store, so **limits are per process**: with N replicas an attacker gets N times the limit. Multi-replica deployments should inject a shared store constructor through `UsersRoutesOptions.rateLimitStore` (for example a Redis-backed `@fastify/rate-limit` store); the library adds no Redis dependency. When the host application has already registered `@fastify/rate-limit`, pass no store to `UsersRoutes` (supplying one throws at startup) and configure the store on the host registration instead. Behind a trusted reverse proxy, enable Fastify's `trustProxy` (for the trusted proxies only) so the client IP is used instead of the proxy's; otherwise `req.ip` is the proxy and all users share one bucket.

**Password policy**: passwords must be non-empty and at most 72 bytes — bcrypt silently truncates longer input, which would make two long passwords sharing the first 72 bytes interchangeable. `AuthInit` installs `PASSWORD_MIN_LENGTH` (default `0`) through `UserPasswordSetPolicy`; applications may call it again with a custom `validator` for complexity rules. `UserPasswordValidate` returns the same message the routes send in a 400, and `UserPasswordSetPassword` refuses to hash an invalid password.

**bcrypt cost**: `BCRYPT_ROUNDS` (default `10`, the historical value) sets the work factor of new password hashes and is clamped to `10-15`; every increment doubles the CPU time of a hash, so raising it slows login and password changes. Existing hashes keep the cost embedded when they were created — only new or changed passwords use the setting, and no rehash-on-login migration is performed. `UserPasswordGetBcryptRounds()` returns the effective value, and the unknown-user dummy comparison runs at the same cost.

**Audit events**: `AuthSetAuditHandler(handler)` installs a callback that receives structured events for `login_success`, `login_failure`, `user_create`, `user_update`, `user_delete`, `password_change`, `api_token_create` and `api_token_revoke`; each event carries `outcome`, an ISO `timestamp`, actor/target ids and names, changed field names, token id and request IP where applicable. Events never contain passwords, password hashes, JWTs or API-token values/hashes. A throwing handler is swallowed so auditing can never fail a request, and without a handler events are dropped.

**Token invalidation on password change**: with `API_TOKENS_REVOKE_ON_PASSWORD_CHANGE=true` (default `false`) `PUT /password` and an admin password reset delete every API token owned by the user. With `JWT_REVOCATION_ENABLED=true` the same routes also bump `tokenVersion`, invalidating issued JWTs. Enabling JWT revocation by default is planned for a future major release: it requires the `users.tokenVersion` column and one extra user read per request, so it stays opt-in here.

**Response caching**: every credential response (`POST /session`, `POST /session/refresh`, `POST /tokens`, `GET /tokens`) sends `Cache-Control: no-store`, `Pragma: no-cache` and `Vary: Authorization`.

**Status endpoint**: `GET /status/initialization` returns only the boolean `{ initialized }` (never a user count). It exists because the bootstrap UI must know whether the first-admin creation flow is required; it is rate limited per IP (`AUTH_RATE_LIMIT_STATUS_MAX`, default 60 per window) to limit probing.

**2.10.0 behaviour changes / migration**: access tokens (`JWT_VALIDITY_DURATION`) default to **30 days** again instead of 1 hour, so a session survives a month of inactivity without relying on a client-side renewal loop; the absolute 30-day `JWT_SESSION_MAX_DURATION` cap is unchanged and still requires a fresh login once it is reached. A config reload no longer resets defaults captured before a subclass field initializer ran (a subclass `JWT_VALIDITY_DURATION` override now survives `reload()`), and `JWT_KEY` is runtime-managed so a reload keeps the key resolved at startup instead of clearing it and invalidating every session. Applications that deliberately want short access tokens keep setting `JWT_VALIDITY_DURATION` explicitly.

**2.6.0 behaviour changes / migration**: access tokens now default to **1 hour** instead of 93 days — clients renew with `POST /session/refresh` (or an authenticated `POST /session`), or operators set `JWT_VALIDITY_DURATION` explicitly; renewal is bounded by the new 30-day absolute session lifetime (`JWT_SESSION_MAX_DURATION`, set `0` to disable); JWTs now carry `iss`/`aud` (default `devopsplaybook.io`, `""` disables the claim) and a random `jti`, and `iss`/`aud` are validated when present — tokens issued before 2.6.0 without those claims keep verifying until they expire, with their renewal clock starting at `iat`; **API tokens can no longer be exchanged for a JWT** (`POST /session` and `POST /session/refresh` answer 403 `FORBIDDEN`), they keep authenticating every other endpoint directly; the status endpoint is now rate limited; a shared rate-limit store can be injected for multi-replica deployments. `JWT_REVOCATION_ENABLED` stays `false` by default but is now safe to enable (the revoked-token bypass is fixed), and is recommended before a future major flips the default.

**2.0.0 breaking changes**: unauthenticated requests now answer **401** with a code instead of 403 (login failures answer 401 `INVALID_CREDENTIALS` instead of 403); the guards and `ProjectAccess`-style helpers must use `AuthGetLiveUser` because the JWT role/scopes claims are no longer authoritative; `ConfigBase.JWT_KEY` now defaults to `""` and a configured value is honored instead of being overwritten from the database; login/refresh are throttled by default; `@fastify/rate-limit` is a new runtime dependency.

**Schema requirements**

| Table               | Columns                                                                                                                                                                                                                             | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`             | `id`, `name`, `passwordEncrypted`, `role`, `scopes`                                                                                                                                                                                 | Add a **case-insensitive unique index** on the name (`CREATE UNIQUE INDEX ... ON users (LOWER("name"))`): login and the create pre-check compare `LOWER("name")` as well, so that index is authoritative and duplicate names differing only by case (e.g. `"Admin"` / `"admin"`) are rejected with 400. With `JWT_REVOCATION_ENABLED` also add `"tokenVersion" INTEGER DEFAULT 0`.                                                                              |
| `users_api_tokens`  | `id`, `name`, `userId`, `tokenHash`, `dateCreated`                                                                                                                                                                                  | Unique index on `tokenHash` and an index on `userId`. Optional additive migration for token expiry / last use: `"expiresAt" TEXT`, `"lastUsedAt" TEXT`.                                                                                                                                                                                                                                                                                                         |
| `users_login_codes` | `id`, `requestTokenHash`, `codeHash`, `previousCodeHash`, `codeExpiresAt`, `previousCodeExpiresAt`, `status`, `createdAt`, `updatedAt`, `expiresAt`, `approvedAt`, `approvedByUserId`, `consumedAt`, `attempts`, `requestUserAgent` | Only when the login-with-code feature is used. `requestTokenHash` is `UNIQUE`; a unique index on `codeHash`, an index on `(status, expiresAt)`, a partial index on `previousCodeHash` (`WHERE "previousCodeHash" IS NOT NULL`, for the rotation-grace lookup) and an index on `createdAt` (for lazy cleanup) are created by the same migration. No foreign key on `approvedByUserId` (deleting a user must neither cascade nor block; redemption fails closed). |
| `metadata`          | created by `init-0000.sql`                                                                                                                                                                                                          | Stores the JWT key and the applied migration versions.                                                                                                                                                                                                                                                                                                                                                                                                          |

SQL is written SQLite-first; the `DbUtils` facade converts placeholders for Postgres.

**API tokens**: users create their own API tokens via `POST /api/users/tokens` (body `{ name, expiresAt? }`); the plaintext token is returned exactly once and only its SHA-256 hash is stored. Token names are trimmed at the boundary: a whitespace-only name answers 400 `Missing: Name`, the length is 1-255 characters measured after trimming (longer answers 400 `Name Too Long (max 255 characters)`), and the trimmed name is stored and listed. An `expiresAt` value that does not parse is rejected at authentication time (fail closed), so a corrupted row can never extend a token indefinitely. Each user may hold at most `API_TOKENS_MAX_PER_USER` (default `100`) active tokens; expired tokens (including rows whose expiry does not parse) are pruned for the caller whenever a new token is created while the optional `expiresAt` column exists, so they no longer count toward the cap and need no explicit revocation for cap purposes. `GET /api/users/tokens` lists the caller's tokens ordered deterministically by `dateCreated` descending then `id` ascending, and `DELETE /api/users/tokens/:id` revokes one (owner or admin): for non-admins an unknown id and another user's token id both answer the same 403 `Access Denied` (`FORBIDDEN`), so valid token ids cannot be enumerated, while admins get 404 `API Token Not Found` for unknown ids; successful owner/admin revocations are audited. `expiresAt` must be a future ISO 8601 date and requires the optional `expiresAt` column — creating a token with an expiry before that migration answers 400. `lastUsedAt` is refreshed at most once per hour per token and requires its optional column (silently skipped otherwise); the throttle is recorded only after a successful write, so a failed write is retried on the next request. Requests authenticated with `Authorization: Bearer <api-token>` resolve the owning user's live role and scopes on every request, so role/scope changes apply immediately and revocation is instant; unknown credentials are negatively cached for a short time so a bad-token flood does not hit the database on every request. The per-request live-user auth read selects only `id`, `name`, `role`, `scopes` and `tokenVersion` (falling back to the first four when the optional `tokenVersion` column is absent), so `passwordEncrypted` is not fetched on every request.

**Optional API-token columns**: the `expiresAt` / `lastUsedAt` capability probe runs once per process. A definitive missing-column error (SQLite `no such column`, PostgreSQL SQLSTATE `42703`) caches `false`, so the optional features stay off without breaking authentication. When the optional columns exist, creating a token first deletes the caller's expired rows (same fail-closed `Date.parse` rule as authentication) under the per-user lock before running the cap-checked insert; when they are missing, pruning is skipped and creating a token without expiry keeps working. Any other probe failure is logged (when a `StandardLogger` was passed to `UsersApiTokensDataSetOTel(tracer, logger)`) and **not** cached: the next call retries, and the failing caller sees the error. In particular, creating a token with `expiresAt` during a transient probe failure fails loudly instead of silently storing a token without expiry.

**Bootstrap serialisation**: `UsersDataAddIfEmpty(span, user, { lock? })` takes the `users_bootstrap` advisory lock itself by default (a no-op on SQLite, where the single writer serialises). The `POST /` bootstrap route already wraps the whole "no user yet → first admin" sequence in that lock and therefore calls it with `{ lock: false }`; do not call it without that option while already holding the same lock on Postgres, or the second pooled session deadlocks.

**JWT revocation (opt-in)**: `role` and `scopes` are baked into a JWT at signing time, so a token stays valid (default 30 days, at most the absolute session lifetime) after the user is deleted or their role changes. With `JWT_REVOCATION_ENABLED=true` (default `false`; safe to enable since 2.6.0, planned as the default in a future major) every JWT request re-reads the live user using the `id`/`name`/`role`/`scopes`/`tokenVersion` projection and rejects tokens whose `tokenVersion` claim is stale; password changes, role/scope changes and deletion therefore invalidate previously issued JWTs. A rejected token is cached as unauthenticated for the rest of the request, so it cannot authorize any later guard. This requires the `users.tokenVersion` column. JWTs are always verified as HS256 (`algorithms: ["HS256"]` is pinned); the `iss`/`aud` claims are set to `JWT_ISSUER`/`JWT_AUDIENCE` (default `devopsplaybook.io`) and validated when present, and every token gets a random `jti` (reserved for a future denylist). Tokens issued before 2.6.0 without `iss`/`aud` remain accepted until they expire.

**Response conventions**: creation answers 201, reads and deletes answer 200. Malformed or bodyless writes answer 400 (`Missing: …` / `Invalid: …`) instead of HTTP 500: every body field is checked for presence **and type** at the route boundary. User names (`POST /` and `POST /session`) are trimmed at the boundary and must then be 1-64 characters of ASCII letters/digits with inner `.`, `_` or `-` (the first and last characters must be alphanumeric): an empty or whitespace-only name answers 400 `Missing: Name`, a longer one 400 `Name Too Long`, and characters outside that set 400 `Invalid: Name`. The trimmed name is used for lookup, uniqueness, audit events and rate-limit keys. Lookup and uniqueness are **case-insensitive** (`LOWER("name")`); the registered case is preserved. Existing rows that are padded, longer than 64 characters or use other characters must be renamed before deploying, since login now rejects them and there is no rename route. `GET /` is ordered by name and paginated with `?limit=&offset=`: the default page size is 100, the maximum is 1000, `offset` requires `limit`, and invalid values answer 400. The bootstrap insert, the last-admin guard and the API-token cap are enforced atomically in SQL (the first-admin insert only runs while the table is empty, the demotion/delete only while another admin remains, and the token insert only below the cap), serialised across Postgres replicas with advisory locks; admin `PUT /:id` re-reads the target user inside the `users_admin_guard` lock and computes the role/scopes changes from that fresh row, so a concurrent admin mutation cannot be reverted from a stale snapshot; deleting a user removes its API tokens in the same transaction. Credentials must use the `Bearer` scheme (case-insensitive): another scheme carrying a valid JWT is rejected. Unknown usernames run a dummy bcrypt compare so login timing does not reveal whether an account exists. Unauthenticated requests answer 401 `UNAUTHENTICATED`, forbidden ones 403 `FORBIDDEN`; the guards **send the response and then throw** — callers must wrap the guard in `try/catch` and `return` from the catch block (see the `UsersRoutes` implementations) so the route does not continue after the response.

#### `LoginCodesRoutes` -- Login with a Code

Opt-in cross-device "login with a code" standard (RFC 8628-style): a device without credentials creates a short-lived request, an already authenticated device previews the request and approves it, and the first device redeems it for a session. **Disabled by default; enabling it is additive and no existing export or route changes.** Codes and request tokens are never stored or audited in plaintext: codes are HMAC-SHA256 hashed with the deployment key and request tokens are SHA-256 hashed.

Mount it through `UsersRoutes` (the default store is created for you when `LOGIN_CODE_ENABLED=true`):

```ts
await fastify.register(new UsersRoutes().getRoutes, {
  prefix: "/api/users",
  loginCodes: { store: createLoginCodesStoreCommonUtils() }, // optional
});
```

or register the plugin directly on a custom auth stack:

```ts
import {
  LoginCodesRoutes,
  createLoginCodesStoreCommonUtils,
} from "@devopsplaybook.io/common-utils/users/login-codes";

await fastify.register(LoginCodesRoutes, {
  prefix: "/api/login-codes",
  store: createLoginCodesStoreCommonUtils(),
  hashKey: () => mySigningKey, // default: AuthGetJwtKey()
  getApprovingUser: mySessionResolver, // default: live JWT user, API tokens rejected
  getUserById: myUserLookup, // live approver re-read at redemption (fail closed)
  issueSession: mySessionIssuer, // default: AuthGenerateJWT
  verifyPassword: myPasswordCheck, // only used with approveRequiresPassword
  onEvent: myAuditSink, // default: AuthAuditEmit
  rateLimitStore: mySharedStore, // optional, multi-replica limits
});
```

| Method | Path (under the prefix) | Auth                                   | Purpose                                                                                                                                                                                       |
| ------ | ----------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/capabilities`         | none                                   | `{ enabled, available, codeLength, rotationSeconds, graceSeconds, ttlSeconds, pollIntervalMs, approveRequiresPassword, serverTime }`; never 5xx (a probe/key error answers `available:false`) |
| `POST` | `/` (trailing slash)    | none, per-IP limit                     | `201 { requestToken, code, codeExpiresAt, expiresAt, serverTime }`; `503` when disabled/table missing/key empty, `429` at the pending cap                                                     |
| `POST` | `/poll`                 | request token in body, per-token limit | `pending` (with a new `code` only after a rotation), `approved` (`token` + `user`), or `expired`/`cancelled`/`failed`                                                                         |
| `POST` | `/preview`              | interactive session                    | Device label, raw user agent, request timestamps; consumes one attempt                                                                                                                        |
| `POST` | `/approve`              | interactive session                    | `{ approved: true }`; API tokens are rejected with 403 `Session Token Required`                                                                                                               |
| `POST` | `/cancel`               | request token in body                  | Idempotent cancellation while pending; expired requests answer `200 { status: "expired" }`; approved/consumed requests answer 409 `ALREADY_USED`                                              |

Requests live `LOGIN_CODE_TTL_SECONDS` (default 300 s). While pending, `/poll` lazily rotates the code every `LOGIN_CODE_ROTATION_SECONDS` (default 30, minimum 5) and returns the new plaintext code in that response; the previous hash stays valid for `LOGIN_CODE_GRACE_SECONDS` (default 30) so in-flight typing is not punished, clamped to `min(grace, rotation)` so a timed rotation never discards a still-valid previous code. `refreshCode: true` forces a rotation (after the 5 s minimum) to recover a lost code. The global pending cap counts only live pending rows (`status = 'pending'` and `expiresAt > now`), so expired rows never block new requests; lazy cleanup deletes old rows in bounded batches, throttled to once per 60 s per route instance. Redemption is a single atomic `approved → consumed` update, the approver is re-read live, and every mutation is a compare-and-set SQL statement, so the state machine is safe across replicas. Expiry and failure transitions happen lazily on `/poll` and `/cancel`; there is no scheduler and no in-memory state. A resolved non-empty HMAC key is cached for the process lifetime, while an empty or failed resolution is retried on later requests; a successful availability probe is cached per route instance and negative probes are retried; the login-code store likewise caches only a positive probe, so a missing table is re-probed and applying the migration to a running process recovers without a restart. Every response sends `Cache-Control: no-store`, `Pragma: no-cache` and `Vary: Authorization`.

Exceeding an attempt/creation limit answers `429 { error: "Too Many Requests", code: "RATE_LIMITED" }` with a `Retry-After` header; the rate limiters are per IP for create/preview/approve/cancel and per request-token hash for poll (`0` disables one). As with `UsersRoutes`, limits are per process unless a shared `@fastify/rate-limit` store is injected; when the host already registered `@fastify/rate-limit`, pass the store to the host registration instead (supplying one to the plugin throws at startup).

The module ships four extra audit actions -- `login_code_approved`, `login_code_consumed`, `login_code_failed` and `login_code_cancelled` -- carrying the request id, actor, parsed device label and reason; codes, tokens and hashes are never included.

**Migration** -- add the DDL below as the next `init-NNNN.sql` (identical for SQLite and Postgres; the `DbUtils` facade converts placeholders) before enabling the feature:

```sql
CREATE TABLE IF NOT EXISTS "users_login_codes" (
  "id" TEXT PRIMARY KEY,
  "requestTokenHash" TEXT NOT NULL UNIQUE,
  "codeHash" TEXT NOT NULL,
  "previousCodeHash" TEXT,
  "codeExpiresAt" TEXT NOT NULL,
  "previousCodeExpiresAt" TEXT,
  "status" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "expiresAt" TEXT NOT NULL,
  "approvedAt" TEXT,
  "approvedByUserId" TEXT,
  "consumedAt" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "requestUserAgent" TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS "users_login_codes_code_hash" ON "users_login_codes" ("codeHash");
CREATE INDEX IF NOT EXISTS "users_login_codes_status_expires" ON "users_login_codes" ("status", "expiresAt");
CREATE INDEX IF NOT EXISTS "users_login_codes_previous_code_hash" ON "users_login_codes" ("previousCodeHash") WHERE "previousCodeHash" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "users_login_codes_created_at" ON "users_login_codes" ("createdAt");
```

**Existing deployments** created the table before the `previousCodeHash` and `createdAt` indexes existed; apply the index statements as the next `init-NNNN.sql` migration. They are additive and idempotent (`CREATE INDEX IF NOT EXISTS`), so re-running schema init is safe, and they need no data backfill:

```sql
CREATE INDEX IF NOT EXISTS "users_login_codes_previous_code_hash" ON "users_login_codes" ("previousCodeHash") WHERE "previousCodeHash" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "users_login_codes_created_at" ON "users_login_codes" ("createdAt");
```

Custom-auth applications that implement the `LoginCodesStore` seam should run the conformance suite in their CI (each test builds its own store, so the backing table must be empty):

```ts
import { registerLoginCodesStoreConformance } from "@devopsplaybook.io/common-utils/users/login-codes/testing";

registerLoginCodesStoreConformance(
  { describe, it },
  { createStore: () => myLoginCodesStore },
);
```

Importing `@devopsplaybook.io/common-utils/users/login-codes` does not load `better-sqlite3`, `pg`, `ConfigBase` or the shared users routes. Protocol details, the threat model and the full integration guide are in [`docs/login-with-code.md`](./docs/login-with-code.md).

---

#### `SystemCommand` -- Shell Command Execution

```ts
import {
  SystemCommandExecute,
  SystemCommandExecuteWithOutput,
  SystemCommandExecFile,
  SystemCommandExecFileWithOutput,
} from "@devopsplaybook.io/common-utils";

const output = await SystemCommandExecute("ls -la /tmp", { cwd: "/home" });

// Both output streams (stdout + stderr):
const { stdout, stderr } = await SystemCommandExecuteWithOutput("make build");

// No shell: arguments are passed verbatim (safe for user-controlled values):
const listing = await SystemCommandExecFile("ls", ["-la", userPath]);

// Same, with both output streams:
const result = await SystemCommandExecFileWithOutput("ls", ["-la", userPath]);
```

| Export                            | Description                                                                                                     |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `SystemCommandExecute`            | Run a shell command, resolves stdout; on failure the rejection error carries the captured `stdout`/`stderr`     |
| `SystemCommandExecuteWithOutput`  | Same, but resolves `{ stdout, stderr }`                                                                         |
| `SystemCommandExecFile`           | Run an executable **without a shell** with literal arguments (no metacharacter interpretation), resolves stdout |
| `SystemCommandExecFileWithOutput` | Same, but resolves `{ stdout, stderr }`                                                                         |

> **Security**: `SystemCommandExecute` and `SystemCommandExecuteWithOutput` run the command string through a shell — **never interpolate untrusted input** (user input, request payloads, stored values) into it. Use `SystemCommandExecFile` / `SystemCommandExecFileWithOutput` for user-controlled values.

> **Process limits**: the `ExecFile` variants inherit the Node.js defaults: captured output is capped at 1 MiB (`maxBuffer`) and there is **no timeout**, so a hung executable runs forever. Pass explicit `options.timeout` and a larger `options.maxBuffer` when the program may hang or produce large output.

#### `Timeout` -- Promise-based Delay

```ts
import { TimeoutWait } from "@devopsplaybook.io/common-utils";

await TimeoutWait(5000); // wait 5 seconds
```

`TimeoutWait` rejects with a `RangeError` for non-numeric, non-finite, negative or oversized durations (larger than `TIMEOUT_MAX_DURATION_MS`, the largest delay `setTimeout` accepts); valid durations resolve after the delay, and `0` resolves on the next tick.

#### `HttpRetry` -- Bounded HTTP Retry

Shared retry helper used by the notifications and LLM clients. It retries only transient failures — network/timeout errors (Axios errors without a response), HTTP 429 and 5xx — using exponential backoff with full jitter. Other errors (including 4xx) are rethrown immediately, and a request canceled by the caller (`ERR_CANCELED`, e.g. through an `AbortSignal`) is never retried. On HTTP 429 a valid `Retry-After` header (delta-seconds or an HTTP-date) sets the delay instead, bounded by `maxDelayMs`; missing or unparsable values fall back to the jittered backoff. Retrying is **disabled by default** (`maxAttempts: 1`) because retrying non-idempotent requests (for example an LLM completion) can duplicate work and billing.

```ts
import { HttpRetry } from "@devopsplaybook.io/common-utils";

const response = await HttpRetry(
  () => axios.get(url),
  { maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 10000 },
  (attempt, delayMs) =>
    logger.warn(`attempt ${attempt} failed; retrying in ${delayMs} ms`),
);
```

| Export                      | Description                                                            |
| --------------------------- | ---------------------------------------------------------------------- |
| `HttpRetry`                 | Run an operation with bounded, jittered backoff                        |
| `HttpRetryOptions`          | `{ maxAttempts?, baseDelayMs?, maxDelayMs? }` (attempts capped at 10)  |
| `HttpRetryNormalizeOptions` | Validate and clamp options to their defaults                           |
| `HttpRetryIsRetryable`      | `true` for network errors, HTTP 429 and 5xx (never for `ERR_CANCELED`) |

#### `FastifyErrorHandler` -- Safe Error Responses

Fastify's default error handler serializes the thrown error, including its `code` and message. When an unexpected server failure carries driver details (for example better-sqlite3's `SQLITE_READONLY` / "attempt to write a readonly database"), every client receives the server's internal reason. Register the shared handler right after creating the Fastify instance and before registering routes:

```ts
import Fastify from "fastify";
import { FastifyErrorHandlerRegister } from "@devopsplaybook.io/common-utils/fastify-error-handler";

const fastify = Fastify({ logger: { level: "error" } });
FastifyErrorHandlerRegister(fastify);

// ... register plugins and routes
```

| Response | Body                                                                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5xx      | `{ statusCode, error: <status label>, message: <status label> }` — the thrown message and `code` are logged server-side at error level and never sent to the client |
| 4xx      | `{ statusCode, error, message, code? }` — message and code are kept so validation and plugin errors (rate limiting, payload limits, invalid bodies) stay actionable |

A status already set on the reply is kept, matching Fastify's default handler; the original error is always logged for 5xx responses, so server-side observability keeps the details the client no longer sees.

| Export                        | Description                                           |
| ----------------------------- | ----------------------------------------------------- |
| `FastifyErrorHandlerRegister` | Install the safe error handler on a `FastifyInstance` |
| `FastifyErrorHandlerBody`     | Shape of the JSON body produced by the handler        |

### Quick Start

```ts
import {
  createOTelContext,
  ConfigBase,
  DbUtilsSetOTel,
  DbUtilsInit,
} from "@devopsplaybook.io/common-utils";
import { StandardTracer, StandardMeter } from "@devopsplaybook.io/otel-utils";

// 1. Config
class AppConfig extends ConfigBase {
  constructor() {
    super("my-app");
  }
  async reload() {
    await super.reload((m) => console.log(m));
  }
}
const config = new AppConfig();
await config.reload();

// 2. OTel
const otel = createOTelContext();
otel.OTelSetTracer(new StandardTracer(config));
otel.OTelSetMeter(new StandardMeter(config));
otel.OTelLogger().initOTel(config);

// 3. Database
DbUtilsSetOTel(otel.OTelTracer(), otel.OTelLogger());
const span = otel.OTelTracer().startSpan("init");
await DbUtilsInit(span, config, path.resolve(__dirname, "../sql"));
span.end();
```

---

## Shared GitHub Actions Workflows

The `.github/workflows/` directory contains **reusable workflows** that other repositories can call to standardize their CI/CD pipelines.

This repository's own `pr-check.yml` runs a `workflow-lint` job (`actionlint` v1.7.12) on every pull request, so a broken reusable workflow fails on its PR before it reaches `main` and breaks consumers. The reusable calls stay pinned at `@main` on purpose: pointing them at `./.github/workflows/...` would let a pull request execute a modified copy of the workflow that gates it. Lint locally with `go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12`.

### Reusable Workflows

| Workflow             | File                       | Trigger         | Purpose                                                                                                                                                                                                                                        |
| -------------------- | -------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **NPM Merge**        | `reusable-npm-merge.yml`   | `workflow_call` | Lint, test, build, and publish a release to npm on merge to main. Uploads coverage to Quality Dashboard. Only publishes if the version doesn't already exist.                                                                                  |
| **NPM PR**           | `reusable-npm-pr.yml`      | `workflow_call` | Lint, test, and build on PR. Publishes a **beta** version tagged `beta` and comments the PR with install instructions.                                                                                                                         |
| **NPM Upgrade**      | `reusable-npm-upgrade.yml` | `workflow_call` | Runs `npm-check-updates -u`, bumps the patch version of every package whose manifests changed (root and each changed `npm_services` sub-folder), and opens a PR. Skips only when another dependency-update PR is already open.                 |
| **PR Verify**        | `reusable-pr-verify.yml`   | `workflow_call` | Matrix build/lint/test for multiple Node.js apps, plus a multi-platform Docker build pushed as `beta-pr-<PR number>` and `beta`, labelled with the PR head commit, with a shared registry layer cache. For monorepos with Docker images.       |
| **Merge Build**      | `reusable-merge-build.yml` | `workflow_call` | Promotes the image validated by the merged PR to the `beta`, `<major>`, `<major>.<minor>`, `<major>.<minor>.<patch>` and `latest` tags after verifying its revision label, and falls back to a build on mismatch. Runs no build, lint or test. |
| **Dependency Audit** | `reusable-npm-audit.yml`   | `workflow_call` | Production dependency audit gate: fails on unallowlisted high/critical runtime advisories and reports dev-only advisories in the job summary. Called by PR Verify and Merge Build when `audit_enabled` is true.                                |

### Inputs and Secrets

#### NPM Workflows (`reusable-npm-merge`, `reusable-npm-pr`)

| Input                | Required | Default | Description                                                                           |
| -------------------- | -------- | ------- | ------------------------------------------------------------------------------------- |
| `node_version`       | No       | `"22"`  | Node.js version                                                                       |
| `npm_package_name`   | Yes      | --      | npm package name (e.g. `@devopsplaybook.io/common-utils`)                             |
| `publish_provenance` | No       | `false` | Publish with npm provenance (NPM Merge only; the caller must grant `id-token: write`) |

| Secret                    | Required | Description                               |
| ------------------------- | -------- | ----------------------------------------- |
| `NPM_TOKEN`               | Yes      | npm publish token                         |
| `QUALITY_DASHBOARD_URL`   | No       | Quality Dashboard URL for coverage upload |
| `QUALITY_DASHBOARD_TOKEN` | No       | Quality Dashboard upload token            |

#### NPM Upgrade (`reusable-npm-upgrade`)

| Input          | Required | Default                                 | Description                                                   |
| -------------- | -------- | --------------------------------------- | ------------------------------------------------------------- |
| `npm_services` | Yes      | --                                      | JSON array of sub-folder paths (e.g. `'["server","client"]'`) |
| `pr_branch`    | No       | `feature/YYYY.MM.DD-dependency-updates` | Branch name for the PR                                        |

The workflow skips only when this branch or another pull request titled `chore: update NPM dependencies` is already open — an unrelated open PR no longer blocks the update. It bumps the **patch** version of every package whose `package.json`/`package-lock.json` actually changed: the root and each affected `npm_services` sub-folder (the new version is mirrored into `.version` and `.packages[""].version` of the lockfile).

#### Docker/Node Workflows (`reusable-pr-verify`, `reusable-merge-build`)

| Input                  | Required | Default                        | Description                                                                                    |
| ---------------------- | -------- | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `docker_platforms`     | No       | `linux/arm64/v8,linux/amd64`   | Docker build platforms                                                                         |
| `node_app_directories` | No       | `""`                           | JSON array of Node.js app directories (build/lint/test, and the dependency audit when enabled) |
| `node_version`         | No       | `"22"`                         | Node.js version                                                                                |
| `audit_enabled`        | No       | `false`                        | Run the dependency audit gate (see below)                                                      |
| `audit_allowlist_path` | No       | `.github/audit-allowlist.json` | Path to the audit allowlist JSON, relative to the repository root                              |

`reusable-merge-build` declares the same inputs so existing callers keep working. It only reads `docker_platforms` (build fallback path) and the audit inputs (`audit_enabled`, `audit_allowlist_path`, plus `node_app_directories`/`node_version`); it runs no build, lint or test.

| Secret                    | Required | Description                    |
| ------------------------- | -------- | ------------------------------ |
| `DOCKER_HUB_USERNAME`     | Yes      | Docker Hub username            |
| `DOCKER_HUB_ACCESS_TOKEN` | Yes      | Docker Hub access token        |
| `QUALITY_DASHBOARD_URL`   | No       | Quality Dashboard URL          |
| `QUALITY_DASHBOARD_TOKEN` | No       | Quality Dashboard upload token |

`reusable-merge-build` also still declares the Quality Dashboard secrets for backward compatibility, but no longer uploads coverage: each report is produced once, on the pull request.

### Dependency Audit Gate

`reusable-npm-audit.yml` audits every directory in `node_app_directories` with npm's built-in audit (it reads `package-lock.json`, no dependency install is needed). Enable it in either caller workflow:

```yaml
with:
  node_app_directories: '["server","web"]'
  audit_enabled: true
  # audit_allowlist_path: ".github/audit-allowlist.json"   # default
```

- **Blocking:** `npm audit --omit=dev` — every `high` or `critical` advisory affecting production dependencies fails the job, unless an active `runtime` allowlist entry covers it. Aggregate entries (whose `via` lists dependency names only) are not gated directly; the leaf advisory is evaluated on its own entry.
- **Informational:** the full `npm audit`, including dev/build-only findings, is rendered as a Markdown table in the job summary. It never fails the build.
- **Opt-in:** `audit_enabled` defaults to `false` so existing consumers with pre-existing advisories are not broken; enable it once their production tree is clean or allowlisted.

`reusable-npm-pr.yml` and `reusable-npm-merge.yml` use the same policy for their own package: a blocking `npm audit --omit=dev --audit-level=high`, followed by a non-blocking full-tree `npm audit` report. Dev-only advisories are reported but never block a release.

#### Audit allowlist

Accepted exceptions live in a JSON file in the consuming repository (default `.github/audit-allowlist.json`):

```json
{
  "advisories": [
    {
      "id": "GHSA-vfj7-8cjw-p6xm",
      "package": "braces",
      "scope": "dev",
      "reason": "Build-time only (Nuxt/Nitropack); no fixed release",
      "owner": "DidierHoarau",
      "expires": "2026-11-21"
    }
  ]
}
```

| Field             | Rules                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| `id`              | GHSA id (`GHSA-xxxx-xxxx-xxxx`); matched together with `package`                                       |
| `package`         | Package name as reported by npm audit                                                                  |
| `scope`           | `runtime` entries can suppress the blocking gate; `dev` entries only annotate the informational report |
| `reason`, `owner` | Required free text: why the exception was accepted and who owns it                                     |
| `expires`         | `YYYY-MM-DD` (UTC). Expired entries never suppress the gate                                            |

An invalid allowlist file or entry fails the job as a configuration error and never suppresses an advisory. Keep entries time-boxed and review them before the expiry date.

### Immutable Docker Build Strategy

Docker images are built **once**, on the pull request, and **promoted** on merge. The artifact you test is bit-for-bit the artifact you release.

Pull requests publish their immutable `beta-pr-<PR number>` image **and also move the shared `beta` tag** to the same digest, so deployments that track `beta` can pick up a pull request build for review before it is merged. On merge, the merge build promotes the exact image validated on the pull request to the release tags `beta`, `<major>`, `<major>.<minor>`, `<major>.<minor>.<patch>` (the package version) and `latest`.

> **By design — do not change without being prompted.** Tagging `beta` on pull requests in addition to the immutable `beta-pr-<PR number>` tag, and publishing `beta`, `<major>`, `<major>.<minor>`, `<major>.<minor>.<patch>` and `latest` on merge, is intentional. Do not remove or alter this behavior (for example by restricting `beta` to merge builds) unless explicitly prompted.

| Stage            | Workflow               | Registry tags written                                                                                                                |
| ---------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Pull request     | `reusable-pr-verify`   | `beta-pr-<PR number>` and `beta`, both pointing at this PR's artifact, labelled `org.opencontainers.image.revision=<PR head commit>` |
| Merge to default | `reusable-merge-build` | `beta`, `<major>`, `<major>.<minor>`, `<major>.<minor>.<patch>` and `latest`, copied from `beta-pr-<PR number>`                      |

On merge the workflow:

1. Resolves the pull request behind the commit pushed to the default branch through `GET /repos/{owner}/{repo}/commits/{sha}/pulls`, falling back to the PR number in the commit **title** (`<title> (#123)` for squash and rebase, `Merge pull request #123` for merge commits). Only the title is parsed, so a `fixes #99` reference in the commit body cannot select the wrong pull request.
2. **Verifies the provenance of the candidate image** before promoting it: it fetches `refs/pull/<N>/head`, reads the image's `org.opencontainers.image.revision` label and accepts `beta-pr-<N>` only when the label equals that head commit **and** the head's tree equals the merged commit (`git diff --quiet`). A missing label, a moved PR head, an outdated branch or an unresolvable PR number falls back to a build from `GITHUB_SHA`; an unverified image is never promoted.
3. Carbon-copies the manifest with `docker buildx imagetools create --prefer-index=false`, which preserves the exact digest and the full multi-platform image index.
4. Reads back the digest of every tag it published and fails if one differs from the source.

The resolve step logs how it reached its answer, which is the first thing to check when a merge falls back to a build:

```text
Service:  planner-llm-agent 0.2.0
PR:       2 (resolved via api)
Revision: 4d4ea0d… (expected 4d4ea0d…)
Source:   <namespace>/planner-llm-agent:beta-pr-2
Strategy: retag
```

`Strategy` is `retag` when a verified PR image was found and `build` when it was not.

Images built before the revision label was introduced carry no label, so each repository's first merge after adopting this version falls back to one full build; later PRs are labelled and promoted again.

No `npm ci`, build, lint or test runs on merge, and no Docker build happens unless promotion is impossible. The build fallback keeps releases working when a commit reaches the default branch with no matching `beta-pr-<PR number>` image, such as a direct push, a rebase merge (which leaves no PR number in the commit title), or a PR whose image was deleted from the registry.

> **Callers need no `permissions:` block.** `reusable-merge-build` requests only `contents: read`. A reusable workflow cannot ask for more than its caller is allowed, and the default read-only token ceiling is `contents: read, pull-requests: none` — requesting `pull-requests: read` makes the caller fail to start with `Invalid workflow file … The workflow is requesting 'pull-requests: read', but is only allowed 'pull-requests: none'`. The API lookup above works with `contents: read` alone.

The image name and version come from the root `package.json`, so bump the minor version in the pull request that carries the change.

> **Keep PR branches up to date with the default branch before merging.** The promoted image is the one built from the PR head, so if the default branch moved in the meantime the released artifact will not contain those commits.

Validated end to end on `planner-llm-agent` 0.2.0: the pull request pushed `beta-pr-2`, the merge promoted that image in **40 seconds** with no build, and `beta-pr-2`, `beta`, `0.2.0`, `0.2`, `0` and `latest` all resolve to the single digest `sha256:710fed19…` with identical per-architecture digests.

### Docker Layer Cache

The PR build exports a **shared buildx registry cache** to `<dockerhub-user>/<image>:buildcache` and imports it on every run, so stable layers — distro packages, compiled dependencies and `npm ci` — are reused across pull requests and branches instead of being rebuilt from scratch (most of the cost is the QEMU-emulated `linux/arm64` build).

```text
--cache-from "type=registry,ref=<image>:buildcache"
--cache-to   "type=registry,ref=<image>:buildcache,mode=max,image-manifest=false,ignore-error=true"
```

- **Registry backend, not `type=gha`**: the GitHub Actions cache is branch-scoped (current branch, base branch, default branch) and `main` never builds under the immutable-promotion design, so a gha cache would never warm. The registry cache is shared by every PR and branch.
- **`mode=max`** exports intermediate builder stages (the expensive ones), not only the final image.
- **`image-manifest=false`** stores the cache as an OCI index so both platforms' cache records share one tag.
- **`ignore-error=true`** keeps the build green when the cache export fails (registry hiccup, quota); `--cache-from` on a not-yet-existing ref logs a failed import and continues, so the first run after adoption is a normal cold build that writes the cache.
- A single multi-platform build can persist only one platform's cache (docker/buildx#1382). If a warm run reports `CACHED` for only one platform, switch to per-platform tags (`buildcache-amd64`, `buildcache-arm64`) with cache-export-only steps after the build — never split the image build into two sequential platform builds.
- The merge fallback build imports the same ref read-only, so a rare fallback is not a cold build.
- **Purge** by deleting the `buildcache` tag (Docker Hub UI or API); the next build simply runs cold. **Monitor** its size: a `mode=max` cache can reach several GB and the tag inherits the image repository's visibility (public repositories only today).

### Adopting in Your Project

Create a caller workflow in `.github/workflows/main-build.yml`:

```yaml
name: Main Build
on:
  push:
    branches: ["main"]
# Serialise merge runs without cancelling them: two quick merges must publish
# and promote one after the other.
concurrency:
  group: main-build
  cancel-in-progress: false
jobs:
  npm-merge:
    permissions:
      contents: read
      id-token: write
    uses: devopsplaybook-io/common-utils/.github/workflows/reusable-npm-merge.yml@main
    with:
      npm_package_name: "@your-scope/your-package"
      publish_provenance: true
    secrets:
      NPM_TOKEN: ${{ secrets.NPM_TOKEN }}
```

And `.github/workflows/pr-check.yml`:

```yaml
name: PR Check
on:
  pull_request:
    branches: ["main"]
permissions:
  contents: read
  pull-requests: write
  issues: write
jobs:
  npm-pr:
    uses: devopsplaybook-io/common-utils/.github/workflows/reusable-npm-pr.yml@main
    with:
      npm_package_name: "@your-scope/your-package"
    secrets:
      NPM_TOKEN: ${{ secrets.NPM_TOKEN }}
```

And `.github/workflows/npm-upgrade.yml` for manual dependency upgrades (the weekly update of the shared devopsplaybook.io libraries is agent-driven — see the AGENTS.md of this repository — so no schedule trigger is used):

```yaml
name: NPM Upgrade
on:
  workflow_dispatch:
jobs:
  npm-upgrade:
    uses: devopsplaybook-io/common-utils/.github/workflows/reusable-npm-upgrade.yml@main
    permissions:
      contents: write
      pull-requests: write
    with:
      npm_services: "[]"
```

---

## Development

```bash
npm install
npm run build    # TypeScript compilation -> dist/
npm run lint     # oxlint (recommended preset)
npm run test     # Jest with coverage
```

## License

ISC — see [LICENSE](./LICENSE).
