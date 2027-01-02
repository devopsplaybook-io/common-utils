# Changelog

All notable changes to `@devopsplaybook.io/common-utils` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.30.0] - 2027-01-02

### Added

- **`HanziUtils`**: `simplify` (traditional to simplified), `traditionalize`
  (simplified to traditional) via `opencc-js` and `pinyinify` (pinyin with tone
  marks) via `pinyin-pro`, promoted from the ChineseTextReader apps and covered
  by unit tests. Both packages are new regular dependencies.
- **Shared list models**: `List`, `ListType`, `ListVisibilityType` and
  `ListWord` under `src/lists/` (ids via `crypto.randomUUID()`, `List` defaults
  `words` to `[]` and `version` to `0`), with co-located unit tests.
- **`PostgresSchemaDbUtils.initSchemaPool(context, config)`**: creates (or
  replaces) only the schema-specific pool with `search_path=<SCHEMA>`, without
  creating the schema, taking an advisory lock or running migrations, for
  processes whose schema DDL is managed by another service. Applies the
  resolved DB telemetry policy on success, clears the pool if construction
  fails and uses the `PostgresSchemaDbUtilsInitSchemaPool` span.
- No new OpenTelemetry metrics were added.

## [2.29.0] - 2027-01-01

### Security

- **Least-privilege permissions in the PR workflows**: `pr-check.yml` sets
  permissions per job (`workflow-lint`: `contents: read`; `npm-pr`:
  `contents: read`, `pull-requests: write`, `issues: write`).
  `reusable-npm-pr.yml` defaults to `contents: read`; `version-check` and
  `test-and-build` (which run PR-controlled `npm ci`, lint and tests) stay
  read-only, and only `publish-beta` receives `pull-requests: write` and
  `issues: write`. Existing callers already grant those permissions.
- **Strict beta version validation**: the computed beta version
  (`<version>-beta.<pr>.<sha>`) is checked against
  `^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$` before it is written to the
  step output, and a crafted `package.json` version fails the job.
- **No expression injection from PR-controlled or workflow inputs**:
  `reusable-npm-pr.yml` passes the PR number, validated beta version and
  package name through `env:` (`"$BETA_VERSION"` quoted in `run:`, read from
  `process.env` in the `github-script` comment step) instead of interpolating
  `${{ }}` into shell or JavaScript.
- No new OpenTelemetry metrics were added.

### Changed

- **README dependency table aligned with `package.json`**: `@opentelemetry/sdk-trace-base`
  was replaced by `@opentelemetry/sdk-trace` (`Span` type) and the missing
  `@fastify/rate-limit` dependency was documented, so all 12 regular
  dependencies are listed.
- **Non-breaking dev lockfile bumps**: `npm audit fix --package-lock-only`
  updates `js-yaml` `3.15.2` -> `3.15.3` (clears the high advisory) and two
  nested `semver` copies `6.3.1` -> `6.3.2` (clears the moderate advisory).
  The full audit drops from 20 advisories (19 moderate, 1 high) to 18
  moderate; the remaining dev-only `glob`/`minimatch` advisories come through
  Jest 30 with no semver-compatible fix and are tracked by the regular
  shared-libraries update. `npm audit --omit=dev` remains at 0.

## [2.28.0] - 2027-01-01

### Fixed

- **Rate-limit own-password changes (`PUT /api/users/password`)**: the route
  now reuses `AUTH_RATE_LIMIT_REFRESH_MAX` (default 60 per window, per IP,
  separate per-route bucket; `<= 0` disables it) so a stolen session token
  cannot drive unlimited bcrypt old-password guesses. Exceeding the limit
  answers 429 with the standard rate-limit body and `Retry-After` header.
- **API-token `lastUsedAt` throttle after a successful write**: the hourly
  throttle entry is recorded only after `UsersApiTokensDataSetLastUsed`
  resolves, with an in-flight guard so concurrent requests share one write. A
  failed write no longer suppresses updates for the next hour; the next request
  retries it.
- **Login-code store negative table probe no longer cached**:
  `createLoginCodesStoreCommonUtils().available()` caches only a successful
  probe and re-probes while the table is missing, so applying the migration to
  a running process (or booting before it) recovers without a restart.
- **Whitespace parsing of `limit` / `offset`**: `parseNonNegativeInt` trims
  string input and treats empty/whitespace-only values as absent, and the list
  route no longer rejects `?limit=%20` or `?offset=%20`; `?limit=%202%20`
  parses as `2` and `?limit=%20abc` stays a 400 `Invalid: limit`.
- **`ConfigBase` rejects wrongly typed JSON values at boot**: non-string values
  from `config.json` are validated against the captured default's type
  (finite number, boolean, string, or array/object matching the default's
  shape) with an explicit `Invalid <type> value for <field>` error instead of
  being assigned as-is. Optional fields whose default is `undefined`/`null`
  still accept any JSON value.

### Changed

- **Documented login-with-code poll ordering**: `/poll` atomically consumes the
  approved request before calling `issueSession` (so concurrent polls can never
  both mint a session); if session minting then fails the request stays
  consumed and a retry answers `409 ALREADY_USED`. Documentation and code
  comment only; no behaviour change. Updated `available()` negative-probe
  documentation and README notes (rate limiting, `lastUsedAt` retry, login-code
  availability, JSON config typing).

No new OpenTelemetry metrics were added.

## [2.27.0] - 2027-01-01

### Fixed

- **Fail-safe SQLite init (`SqlDbUtilsInit`)**: a failed init (invalid
  `DATABASE_SQLITE_JOURNAL_MODE` / `DATABASE_SQLITE_BUSY_TIMEOUT_MS`,
  missing/broken migration, untouchable `DATA_DIR`) now closes the new handle,
  clears the handle and compiled-statement cache, keeps the previous telemetry
  policy and rethrows the original error instead of keeping a failed or
  half-migrated handle. `SqlDbUtilsGetDatabase()` and the SQL helpers throw
  `SQLite database not initialized; call SqlDbUtilsInit first` until a valid
  init succeeds.
- **Per-instance DB telemetry policy for `PostgresSchemaDbUtils`**: each
  instance stores the policy resolved by its own `initSchema`, so two schema
  instances configured with different `DB_TELEMETRY_MODE` /
  `DB_TELEMETRY_SLOW_THRESHOLD_MS` no longer overwrite each other. The
  functional `PostgresDbUtils*` API keeps its module-level policy; both are
  assigned only after a successful init.
- **Fail-safe telemetry helpers**: a throwing tracer, span or `isInteresting` /
  `attributes` callback no longer changes the result or error of
  `runWithDbTelemetrySpan`, `runWithDbTelemetrySpanAsync`,
  `runWithDeferredSpan`, `runWithDeferredSpanAsync` or `startParentedSpan`
  (telemetry is best-effort and errors are swallowed).
- **Uniform SQL error logging across backends**: SQLite, Postgres (functional
  and `PostgresSchemaDbUtils`) and `DbUtilsNoTelemetry` now log every failed
  statement once through `logSqlError` with the same
  `SQL ERROR: <statement truncated to 4096 chars>` prefix, including migration
  statements and transaction steps, even with `DB_TELEMETRY_MODE=off`. Span
  statuses are unchanged.
- **`DbUtilsNoTelemetryBatchInsert` input validation**: rejects non-positive or
  non-integer `numCols` and ragged rows (wrong length or non-array, naming the
  row index and expected/received lengths) before issuing any SQL. Valid
  batches are unchanged.

### Changed

- SQL error log wording is unified to the `SQL ERROR: <statement truncated to
  4096 chars>` prefix, replacing `SQL WRITE ERROR`, `SQL BATCH INSERT ERROR`,
  `[schema] SQL EXEC/QUERY ERROR` and `Transaction rolled back` (a transaction
  callback failure logs `SQL ERROR: TRANSACTION`, `BEGIN`/`COMMIT` failures log
  their statement). Log-based alerts and tests relying on the old wording
  should be updated.

No new OpenTelemetry metrics were added.

## [2.26.0] - 2027-01-01

### Fixed

- **Login-with-code password step-up (`LoginCodesRoutes`)**: the default
  `verifyPassword` now loads the full user row (including
  `passwordEncrypted`) through `getUserById` (`UsersDataGet`) when the
  approver object comes from the lean live-user projection, and fails
  closed with `400 INVALID_CODE` when the row or its stored hash is missing,
  empty or invalid instead of throwing from `bcrypt` (previously a `500`
  with `LOGIN_CODE_APPROVE_REQUIRE_PASSWORD=true` through the default
  `UsersRoutes` wiring, while still burning one attempt). Custom
  `verifyPassword` hooks keep receiving the same approver object; hook
  signatures and exported types are unchanged.

## [2.25.0] - 2026-12-25

### Added

- **DB telemetry policy (`DB_TELEMETRY_MODE`, `DB_TELEMETRY_SLOW_THRESHOLD_MS`)**:
  new `DbTelemetry` module (`resolveDbTelemetryPolicy`,
  `runWithDbTelemetrySpan`, `runWithDbTelemetrySpanAsync`, `startParentedSpan`,
  `DB_TELEMETRY_DEFAULT_POLICY`) and two `ConfigBase` fields (defaults
  `"parented"` and `50`). `parented` (the new default) creates an eager child
  span only when a parent span/context is supplied or a span is active, and
  otherwise runs untraced while emitting a **backdated** root span (with the
  buffered `db.*` attributes/events and ERROR status) when a call is slow or
  throws. `all` restores the historical span-per-call behaviour; `off` emits no
  DB spans. Invalid modes and negative/non-numeric thresholds reject init with
  an explicit error.
- **Deferred spans for background work (`DeferredSpan`)**:
  `runWithDeferredSpan` / `runWithDeferredSpanAsync` run an operation with
  `undefined` as span and emit a backdated root span only when
  `isInteresting(result)` is true, the call exceeds `slowThresholdMs`
  (default `100` ms, invalid values fall back) or it throws (ERROR status +
  `recordException`).
- **SQLite and PostgreSQL operations follow the policy**: `SqlDbUtilsExecSQL`,
  `SqlDbUtilsQuerySQL`, `SqlDbUtilsExecSQLFile`, the functional
  `PostgresDbUtils*` helpers (including the deprecated transaction helpers) and
  `PostgresSchemaDbUtils.execSQL` / `execSQLFile` / `querySQL` / `transaction`
  (now accepting `Span | undefined`) emit spans per the configured policy.
  Init and migration spans stay eager. Error logging and debug SQL logging are
  unchanged.
- **Request-parented auth spans**: `AuthGetLiveUser` (`AuthGetLiveUser`) and
  API token resolution (`AuthResolveApiToken`) create a child span only when
  `OTelRequestSpan(req)` exists, and pass it to `UsersDataGetLive`,
  `UsersApiTokensDataGetByTokenHash` and `UsersApiTokensDataSetLastUsed`.
  `UsersDataGetLive`, `UsersApiTokensDataGetByTokenHash` and
  `UsersApiTokensDataSetLastUsed` no longer create standalone root spans
  without a parent or active context.

### Changed

- **Reduced trivial DB trace volume by default**: services upgrade from
  `2.24.x` get `DB_TELEMETRY_MODE=parented`, so fast parentless queries,
  health-check reads and background polling no longer emit one root trace per
  call. Set `DB_TELEMETRY_MODE=all` to restore the previous behaviour per
  service, or `off` to disable DB spans entirely.

## [2.23.0] - 2026-12-16

### Fixed

- **Failed Postgres pool init left pools open and half-bound**: when
  `PostgresDbUtilsInit` fails (connection or migration error), the new pool is
  now ended and cleared before rethrowing the original error (cleanup failures
  are swallowed). `PostgresSchemaDbUtils.initSchema` applies the same cleanup
  to its schema pool, so a failed init cannot leak connections or leave a
  stale pool bound.
- **Invalid Postgres timeout config values are ignored**: negative,
  fractional, non-finite or non-number
  `DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS` and
  `DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS` values now fall back to
  disabled instead of being forwarded to Postgres; `0` still disables and
  positive integers apply.
- **DB facade type stayed switched after a failed init**: `DbUtilsInit` now
  assigns `databaseType` only after the selected backend initialises
  successfully, so a failed Postgres init leaves the facade on its previous
  type.
- **Write error log wording**: `DbUtilsNoTelemetryExecSQL` logs
  `SQL WRITE ERROR` instead of `SQL INSERT ERROR` for all write failures
  (INSERT, UPDATE, DELETE).

No new OpenTelemetry metrics were added.

## [2.22.0] - 2026-12-16

### Fixed

- **LLM error cause could leak the API key**: errors thrown by
  `LLMClient.request()` now carry a sanitized `cause`
  (`{ name, message, status?, code? }`, the same object passed to the logger)
  instead of the raw `AxiosError` whose `config.headers.Authorization` holds
  the bearer API key. The thrown message still prefers the provider error
  message.
- **Per-request `timeoutMs` validation**: non-finite, negative or non-number
  per-request `timeoutMs` values are ignored and the validated client-level
  timeout applies (matching constructor validation); `timeoutMs: 0` still
  disables the timeout.
- **Production dependency advisory**: `semver` updated to `7.8.6` in
  `package-lock.json` to clear GHSA-rfgr-cjwv-66j6; `npm audit --omit=dev`
  reports 0 vulnerabilities.

## [2.21.0] - 2026-12-16

### Fixed

- **Admin `PUT /users/:id` lost-update race**: the target user is re-read
  inside the `users_admin_guard` lock (as `DELETE /:id` already did) and
  role/scopes/demotion decisions are computed from that fresh row, so a
  concurrent admin mutation can no longer be reverted from a stale snapshot.
  If the target disappears before the lock is acquired the route answers 404
  without updating or auditing; password hashing still happens before the
  lock.
- **API token revoke enumeration**: `DELETE /tokens/:id` now returns the same
  403 `Access Denied` (`FORBIDDEN`) for unknown ids and other users' ids when
  the caller is neither owner nor admin; admins still get 404 for unknown ids
  and successful owner/admin revocations remain audited.
- **API token name whitespace/length**: token names are trimmed at the
  boundary, whitespace-only names answer 400 `Missing: Name`, the 1-255
  character limit is measured after trimming and the trimmed name is stored.
- **Expired API tokens no longer count toward the cap**: creating a token
  prunes the caller's expired rows (using the same fail-closed `Date.parse`
  rule as authentication) before the cap-checked insert when the optional
  `expiresAt` column exists; schemas without the optional columns skip pruning
  and keep working.
- **Live-user authentication read loads only the needed columns**:
  `UsersDataGetLive` selects `id`, `name`, `role`, `scopes`, `tokenVersion`
  (cached fallback without `tokenVersion` for older schemas) and is used for
  JWT and API-token authentication, so `passwordEncrypted` is not fetched per
  request. Self-service `PUT /password` loads the full row separately for the
  old-password check and hash update.

### Changed

- **Deterministic API token listing**: `GET /tokens` is ordered by
  `dateCreated` descending then `id` ascending.
- Documentation in `README.md` and `AGENTS.md` updated for the token name,
  listing, revoke, pruning and live-user projection semantics. No
  OpenTelemetry metrics were added and no SQL schema migration is required.

## [2.20.0] - 2026-12-16

### Fixed

- **Login-with-code pending cap counts only live rows**: the conditional insert
  now counts `status = 'pending' AND "expiresAt" > now`, so an expired pending
  row cannot block new requests for the 24 h retention window. `create` accepts
  an optional `now` field (falling back to `createdAt`).
- **Login-with-code cancel honours request expiry**: `POST /cancel` checks the
  request TTL before status branching, marks expired pending/approved rows as
  `expired`, audits `login_code_failed` with reason `expired` and returns
  `200 { status: "expired", expiresAt, serverTime }`. Consumed requests still
  answer `409 ALREADY_USED` and cancelled requests stay idempotent while
  unexpired.
- **Login-with-code HMAC key resolution retries**: a non-empty resolved key is
  cached for the process lifetime; empty or failed resolutions clear the
  in-flight promise so later requests retry instead of returning 503 forever.
  Concurrent requests still share one resolution attempt.
- **Login-with-code availability probe caches positive results**: the reference
  store and route plugin cache a successful availability check per instance
  while keeping the missing-table negative cache and leaving transient probe
  errors uncached.
- **Grace period no longer exceeds the rotation interval**: default
  `LOGIN_CODE_GRACE_SECONDS` is now `30` (was `60`), and the effective grace is
  clamped to `min(grace, rotationSeconds)` in config resolution, route options
  and the rotation helper, matching the single previous-code slot.

### Changed

- **Login-with-code cleanup index and throttle**: added the
  `users_login_codes_created_at` index on `"createdAt"` to the DDL/migration
  snippets for the bounded lazy cleanup delete, and throttled lazy cleanup to
  once per 60 s per route instance.
- **Login-with-code store conformance kit**: added a conformance check that an
  expired pending row does not count toward the pending cap and included `now`
  in the default create input.

### Documentation

- Updated `docs/login-with-code.md` and `README.md` for the live pending cap,
  cancel expiry semantics, key/availability caching, grace clamp, new index and
  existing-deployment migration snippets.

## [2.19.0] - 2026-12-15

### Changed

- **PR verification tags `beta` again**: `reusable-pr-verify.yml` now publishes
  both the immutable `beta-pr-<PR number>` image and the moving `beta` tag on
  every pull request, by design, so deployments tracking `beta` can preview a
  pull request build before merge.
- **Merge tag set documented**: `reusable-merge-build.yml` promotes the tested
  PR image to `beta`, `<major>`, `<major>.<minor>`,
  `<major>.<minor>.<patch>` and `latest`.

### Documentation

- README and AGENTS.md document that tagging `beta` on pull requests and the
  merge tag set are intentional; future agents must not change this behavior
  unless explicitly prompted.

### Notes

- Workflow and documentation only; no library code, export or runtime
  behaviour changed.

## [2.18.0] - 2026-12-05

### Added

- **`HttpRetry` honours `Retry-After`**: on HTTP 429 a valid `Retry-After`
  header (delta-seconds or an HTTP-date) sets the retry delay, bounded by
  `maxDelayMs`; missing or unparsable values keep the jittered exponential
  backoff. 5xx responses are unchanged.

### Fixed

- **`LLMClient` timeout validation**: a non-finite or negative client-level
  `timeoutMs` now falls back to the 120-second default instead of reaching
  axios as `timeout: NaN` (`timeoutMs: 0` still disables the timeout).
- **Clean Jest exit**: the `SystemCommand` explicit-timeout test no longer
  leaves a long-lived child pipe open, so `npm test` exits without the
  "Jest did not exit one second after the test run has completed" warning.

### Changed

- **Debug SQL logging**: `PostgresDbUtils` and `DbUtilsNoTelemetry` route the
  optional `debug` SQL output through the module logger instead of
  `console.log`, so it is OpenTelemetry-correlated and redactable.

### Dependencies

- `npm audit fix` clears the critical `cross-spawn` dev advisory (7.0.6 →
  7.1.2). 23 moderate dev-only `minimatch`-chain advisories remain (upstream,
  would require a breaking `testcontainers` downgrade to force-fix);
  `npm audit --omit=dev --audit-level=high` reports 0.

## [2.17.0] - 2026-12-04

### Added

- **Login-code `previousCodeHash` index**: a partial index
  `users_login_codes_previous_code_hash` on `("previousCodeHash")
  WHERE "previousCodeHash" IS NOT NULL` covers the rotation-grace lookup in
  `SELECT_BY_CODE_HASH` (`codeHash = ? OR previousCodeHash = ?`) and the
  `APPROVE` statement, so neither branch of the `OR` falls back to a table
  scan. Additive (`CREATE INDEX IF NOT EXISTS`), so re-running schema init is
  safe; existing deployments apply the index statement alone, no data
  backfill.

### Documentation

- README and `docs/login-with-code.md` include the new index and a migration
  snippet for existing deployments.

## [2.16.0] - 2026-12-04

### Fixed

- **Auth request resolution race**: `jwtDecodeCached` caches the in-flight
  resolution promise (`req._jwtPromise`) and the live-user read caches
  `req._authLiveUserPromise`, so concurrent auth helpers share one
  resolution/lookup and can no longer observe a half-resolved credential
  (spurious 401). Rejections remain cached for the rest of the request.
- **Username case consistency**: the login lookup and the create pre-check
  compare `LOWER("name")`, matching the documented `LOWER("name")` unique
  index and the lowercased rate-limit key. `Admin` can log in as `admin`, and
  a case-only duplicate registration is rejected with 400
  `Username Already Exists`; the registered case is preserved in responses
  and JWTs.

### Documentation

- README/AGENTS.md document the single username case rule and the
  promise-based per-request auth resolution.

## [2.15.0] - 2026-12-04

### Changed

- **PR verification no longer pushes the shared `beta` Docker tag**:
  `reusable-pr-verify.yml` now publishes only the immutable
  `beta-pr-<PR number>` image (plus the shared `buildcache` ref). `beta` is
  written exclusively by `reusable-merge-build.yml` when it promotes the
  validated PR image on merge, so a pull request whose tests later fail can no
  longer re-point the tag, and concurrent pull requests cannot overwrite each
  other in completion order.

### Documentation

- README and AGENTS.md now state that per-PR images are `beta-pr-<n>` only and
  that `beta` is produced solely by the merge build.

### Notes

- Workflow and documentation only; no library code, export or runtime
  behaviour changed.

## [2.14.0] - 2026-12-04

### Fixed

- **Postgres pool error listeners**: `PostgresSchemaDbUtils.initSchema` and
  `initRuntimePool` now attach an `'error'` listener to their `pg.Pool`
  instances (mirroring `PostgresDbUtilsInit`). A pooled client that fails
  while idle (server restart, network blip, statement timeout, failover) is
  logged through the module logger instead of raising an unhandled
  EventEmitter `'error'` that terminated the host process.

## [2.13.0] - 2026-11-26

### Added

- **Docker registry layer cache** in the shared PR build workflows. The
  multi-platform image build in `reusable-pr-verify.yml` now exports and
  imports a shared buildx registry cache at
  `<dockerhub-user>/<image>:buildcache` (`type=registry`, `mode=max`,
  `image-manifest=false`, `ignore-error=true`), so distro packages,
  compiled dependencies and `npm ci` layers are reused across pull requests
  and branches instead of being rebuilt under QEMU on every run. The rare
  merge fallback build in `reusable-merge-build.yml` imports the same ref
  read-only. The registry backend is used instead of the branch-scoped GitHub
  Actions cache because `main` never builds under the immutable-promotion
  design.

### Documentation

- Documented the cache in `AGENTS.md` (ref name, `mode=max`, registry-vs-gha
  rationale, per-platform fallback, purge, size monitoring) and in the
  README (`Docker Layer Cache` section). No library code, export or runtime
  behaviour changed.

## [2.12.0] - 2026-11-25

### Added

- **Login with code** (opt-in, disabled by default): a reusable, security-reviewed
  cross-device login standard at `@devopsplaybook.io/common-utils/users/login-codes`.
  - `LoginCodesRoutes` Fastify plugin with six protocol routes:
    `GET /capabilities`, `POST /`, `POST /poll`, `POST /preview`,
    `POST /approve` and `POST /cancel` (prefix configurable, default
    `/api/users/login-codes` when mounted by `UsersRoutes`).
  - `LoginCodesStore` storage seam with atomic conditional writes
    (pending cap, rotation and approval compare-and-set, single-use
    redemption, attempt cap, bounded cleanup) and
    `createLoginCodesStoreCommonUtils()`, a reference implementation over the
    `DbUtils` facade for SQLite and PostgreSQL, plus exported DDL constants.
  - `LoginCodesStore` conformance suite published at
    `@devopsplaybook.io/common-utils/users/login-codes/testing`, so custom
    implementations can prove the security invariants in their own CI.
  - Dependency-free core (`LoginCodes.ts`): RFC 8628 base20 code generation,
    HMAC-SHA256 code hashing, SHA-256 request-token hashing, user-agent device
    labels, time helpers and configuration accessors.
  - Lazy rotation with a grace window, 5 minute request TTL, atomic single-use
    redemption, live approver re-read (fail closed), API-token rejection,
    per-IP/per-token rate limiting and `Cache-Control: no-store` on every
    response.
- `AuthGetJwtKey()` and `AuthGetConfig()` accessors.
- Audit actions `login_code_approved`, `login_code_consumed`,
  `login_code_failed` and `login_code_cancelled`, with optional `requestId` and
  `deviceLabel` fields on `AuthAuditEvent`. Codes, request tokens and hashes are
  never emitted.
- `UsersRoutesOptions.loginCodes` passthrough: `UsersRoutes` auto-registers the
  login-code plugin when `LOGIN_CODE_ENABLED=true` or when a `loginCodes`
  option is supplied.

### Configuration

- New `ConfigBase` fields with safe defaults: `LOGIN_CODE_ENABLED` (`false`),
  `LOGIN_CODE_TTL_SECONDS` (`300`), `LOGIN_CODE_ROTATION_SECONDS` (`30`,
  minimum 5), `LOGIN_CODE_GRACE_SECONDS` (`60`), `LOGIN_CODE_POLL_INTERVAL_MS`
  (`2000`), `LOGIN_CODE_MAX_ATTEMPTS` (`5`), `LOGIN_CODE_MAX_PENDING` (`100`),
  `LOGIN_CODE_RATE_LIMIT_CREATE_MAX` (`10`),
  `LOGIN_CODE_RATE_LIMIT_POLL_MAX` (`120`),
  `LOGIN_CODE_RATE_LIMIT_APPROVE_MAX` (`10`) and
  `LOGIN_CODE_APPROVE_REQUIRE_PASSWORD` (`false`). The rate-limit window reuses
  `AUTH_RATE_LIMIT_WINDOW_SECONDS`.
- New `users_login_codes` table (DDL in the README and
  [`docs/login-with-code.md`](./docs/login-with-code.md)); no data migration
  and no change to existing tables.

### Documentation

- New [`docs/login-with-code.md`](./docs/login-with-code.md): protocol,
  lifecycle, configuration, DDL, client guidance, threat model, multi-replica
  notes and a custom-auth integration guide.
- README: login-code module section, configuration table, subpath exports,
  migration snippet and `users_login_codes` schema row.
- AGENTS.md: module list and lean-import/DDL conventions.

### Tests

- Unit tests for the core helpers and configuration, orchestration tests with a
  fake store, Fastify `inject` route tests against SQLite, a dedicated
  low-limit rate-limit suite, the conformance suite against the SQLite store
  and the PostgreSQL store (Docker-gated), and an import-graph test proving
  `./users/login-codes` does not load `better-sqlite3` or `pg`.

### Notes

- **No breaking changes**: all additions are additive and the feature is off by
  default. Existing exports, routes and behaviour are unchanged.
- Multi-replica deployments should inject a shared `@fastify/rate-limit` store
  and rely on the database-level compare-and-set statements for correctness.
