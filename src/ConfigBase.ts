import { ConfigOTelInterface } from "@devopsplaybook.io/otel-utils";
import * as fse from "fs-extra";
import path from "path";

/**
 * Configuration field descriptor used by {@link ConfigBase.addConfigField}.
 */
export interface ConfigFieldDef {
  /** Property name on the config instance. */
  field: string;
  /** When `true` the value is masked in log output. */
  sensitive?: boolean;
  /**
   * Alternative environment variable names to check when the primary field
   * name is not found in `process.env`.  Aliases are tried in order and the
   * first match wins.  Only checked in the environment layer, never in the
   * config-file layer.
   *
   * @example
   * ```ts
   * // Look for DATABASE_POSTGRES_HOST first, then fall back to POSTGRES_HOST
   * { field: "DATABASE_POSTGRES_HOST", envAliases: ["POSTGRES_HOST"] }
   * ```
   */
  envAliases?: string[];
  /**
   * When `true`, a non-empty value already on the instance (configured or
   * assigned at runtime, for example a JWT signing key resolved from the
   * database by `AuthInit`) is kept when `reload()` finds no environment or
   * config-file value for the field. Without it a reload would restore the
   * registered default and silently invalidate values the library manages
   * itself. Provide a new non-empty environment/config value (or restart) to
   * change such a field.
   */
  runtimeManaged?: boolean;
}

/**
 * Database-specific configuration fields shared by every project that
 * supports both SQLite and PostgreSQL backends.
 */
export interface ConfigDatabaseInterface {
  DATABASE_TYPE: "sqlite" | "postgres";
  DATABASE_POSTGRES_HOST: string;
  DATABASE_POSTGRES_PORT: number;
  DATABASE_POSTGRES_USER: string;
  DATABASE_POSTGRES_PASSWORD: string;
  DATABASE_POSTGRES_DATABASE: string;
  /** Per-session `statement_timeout` in ms (0 = disabled). */
  DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS: number;
  /** Per-session `idle_in_transaction_session_timeout` in ms (0 = disabled). */
  DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS: number;
  /** SQLite journal mode (`wal` recommended for concurrent readers). */
  DATABASE_SQLITE_JOURNAL_MODE?: string;
  /** SQLite `busy_timeout` in ms (0 = driver default). */
  DATABASE_SQLITE_BUSY_TIMEOUT_MS?: number;
  /** Enable SQLite `PRAGMA foreign_keys` (default on, like better-sqlite3). */
  DATABASE_SQLITE_FOREIGN_KEYS?: boolean;
  /**
   * DB span emission policy: `"all"`, `"parented"` (default: child spans only
   * under a parent span, plus backdated root spans for slow/error operations)
   * or `"off"`.
   */
  DB_TELEMETRY_MODE?: "all" | "parented" | "off";
  /**
   * In `"parented"` mode, parentless operations slower than this many ms emit
   * a backdated root span. Default 50 ms.
   */
  DB_TELEMETRY_SLOW_THRESHOLD_MS?: number;
}

/**
 * Common server configuration fields shared across projects.
 */
export interface ConfigCommonInterface
  extends ConfigOTelInterface, ConfigDatabaseInterface {
  CONFIG_FILE: string;
  API_PORT: number;
  JWT_VALIDITY_DURATION: number;
  JWT_REVOCATION_ENABLED: boolean;
  /** Absolute session lifetime in seconds (`<= 0` disables the cap). */
  JWT_SESSION_MAX_DURATION: number;
  /** JWT `iss` claim (`""` disables it). */
  JWT_ISSUER: string;
  /** JWT `aud` claim (`""` disables it). */
  JWT_AUDIENCE: string;
  API_TOKENS_MAX_PER_USER: number;
  /** Login attempts allowed per rate-limit window (`<= 0` disables). */
  AUTH_RATE_LIMIT_LOGIN_MAX: number;
  /** Per-IP login attempts allowed per rate-limit window (`<= 0` disables). */
  AUTH_RATE_LIMIT_LOGIN_IP_MAX: number;
  /** Session refreshes and own-password changes allowed per window (`<= 0` disables). */
  AUTH_RATE_LIMIT_REFRESH_MAX: number;
  /** Status-endpoint reads allowed per rate-limit window (`<= 0` disables). */
  AUTH_RATE_LIMIT_STATUS_MAX: number;
  /** Rate-limit window in seconds. */
  AUTH_RATE_LIMIT_WINDOW_SECONDS: number;
  /** Opt-in cross-device login with a code (disabled by default). */
  LOGIN_CODE_ENABLED?: boolean;
  LOGIN_CODE_TTL_SECONDS?: number;
  LOGIN_CODE_ROTATION_SECONDS?: number;
  LOGIN_CODE_GRACE_SECONDS?: number;
  LOGIN_CODE_POLL_INTERVAL_MS?: number;
  LOGIN_CODE_MAX_ATTEMPTS?: number;
  LOGIN_CODE_MAX_PENDING?: number;
  LOGIN_CODE_RATE_LIMIT_CREATE_MAX?: number;
  LOGIN_CODE_RATE_LIMIT_POLL_MAX?: number;
  LOGIN_CODE_RATE_LIMIT_APPROVE_MAX?: number;
  LOGIN_CODE_APPROVE_REQUIRE_PASSWORD?: boolean;
  /** Minimum password length (`0` = only non-empty passwords). */
  PASSWORD_MIN_LENGTH: number;
  /**
   * bcrypt cost factor applied to new password hashes. Default 10; the users
   * module clamps it to 10-15. Each increment doubles the CPU cost.
   */
  BCRYPT_ROUNDS: number;
  /** Revoke every API token when a user changes their password. */
  API_TOKENS_REVOKE_ON_PASSWORD_CHANGE: boolean;
  CORS_POLICY_ORIGIN: string;
  DATA_DIR: string;
  JWT_KEY: string;
  LOG_LEVEL: string;
}

/** Render a config value for error messages. */
function formatConfigValue(value: unknown): string {
  if (typeof value === "string") {
    return `"${value}"`;
  }
  const serialized = JSON.stringify(value);
  return serialized === undefined ? String(value) : serialized;
}

/**
 * Coerce a value read from an environment variable (always a string) or from
 * the config file to match the type of the default value (number →
 * parseFloat, boolean → "true"/"1", array → JSON.parse, etc.). Values that
 * are already typed correctly (config file JSON) pass through unchanged; a
 * wrongly typed JSON value is rejected with an explicit error at load time.
 * When there is no default value (undefined/null), the value is returned as-is.
 */
function coerceValue(value: unknown, defaultValue: any, field: string): any {
  if (defaultValue === undefined || defaultValue === null) {
    return value;
  }

  const rendered = formatConfigValue(value);
  const isString = typeof value === "string";

  switch (typeof defaultValue) {
    case "number": {
      if (!isString) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new Error(
            `Invalid numeric value for ${field}: ${rendered} (a finite number is required)`,
          );
        }
        return value;
      }
      const trimmed = (value as string).trim();
      const parsed = Number(trimmed);
      if (trimmed === "" || !Number.isFinite(parsed)) {
        throw new Error(
          `Invalid numeric value for ${field}: "${value}" (a finite number is required)`,
        );
      }
      return parsed;
    }
    case "boolean": {
      if (!isString) {
        if (typeof value !== "boolean") {
          throw new Error(
            `Invalid boolean value for ${field}: ${rendered} (expected true/false, 1/0 or yes/no)`,
          );
        }
        return value;
      }
      const normalized = (value as string).trim().toLowerCase();
      if (["true", "1", "yes"].includes(normalized)) {
        return true;
      }
      if (["false", "0", "no"].includes(normalized)) {
        return false;
      }
      throw new Error(
        `Invalid boolean value for ${field}: "${value}" (expected true/false, 1/0 or yes/no)`,
      );
    }
    case "string": {
      if (!isString) {
        throw new Error(
          `Invalid string value for ${field}: ${rendered} (a string is required)`,
        );
      }
      return value;
    }
    case "object": {
      let candidate: unknown = value;
      if (isString) {
        try {
          candidate = JSON.parse(value as string);
        } catch {
          throw new Error(`Invalid JSON value for ${field}: "${value}"`);
        }
      }
      if (Array.isArray(defaultValue)) {
        if (!Array.isArray(candidate)) {
          throw new Error(
            `Invalid object value for ${field}: ${rendered} (an array is required)`,
          );
        }
      } else if (
        candidate === null ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      ) {
        throw new Error(
          `Invalid object value for ${field}: ${rendered} (an object is required)`,
        );
      }
      return candidate;
    }
    default:
      return value;
  }
}

/**
 * Deep-clone a configuration default so reloaded values never share an array
 * or object with the registered default (mutating one live value must not
 * leak into a later reload). Primitives are returned as-is.
 */
function cloneConfigValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => cloneConfigValue(entry)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      copy[key] = cloneConfigValue(source[key]);
    }
    return copy as T;
  }
  return value;
}

/** Cached library version; the manifest is read at most once per process. */
let detectedVersion: string | undefined;

/**
 * Abstract base class for project configuration.
 *
 * Implements the three-layer override strategy used across all
 * devopsplaybook.io server projects:
 *   1. **Environment variable** (highest priority)
 *   2. **config.json** file value
 *   3. **Default** declared on the class property
 *
 * Subclasses add project-specific fields and call {@link addConfigField}
 * inside their constructor so that {@link reload} picks them up.
 *
 * @example
 * ```ts
 * class MyConfig extends ConfigBase {
 *   public MY_SETTING = "default";
 *   constructor() {
 *     super("my-service");
 *     this.addConfigField({ field: "MY_SETTING" });
 *   }
 * }
 * ```
 */
export abstract class ConfigBase implements ConfigCommonInterface {
  // -- OTel fields (ConfigOTelInterface) --
  public SERVICE_ID: string;
  public VERSION = "1";
  public OPENTELEMETRY_COLLECTOR_HTTP_TRACES = "";
  public OPENTELEMETRY_COLLECTOR_HTTP_METRICS = "";
  public OPENTELEMETRY_COLLECTOR_HTTP_LOGS = "";
  public OPENTELEMETRY_COLLECTOR_AWS = false;
  public OPENTELEMETRY_COLLECTOR_EXPORT_LOGS_INTERVAL_SECONDS = 60;
  public OPENTELEMETRY_COLLECTOR_EXPORT_METRICS_INTERVAL_SECONDS = 60;
  public OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER = "";

  // -- Common server fields --
  public CONFIG_FILE: string;
  public API_PORT = 8080;
  /**
   * Access-token lifetime in seconds. Defaults to 30 days so an idle browser
   * session survives a month of inactivity; `JWT_SESSION_MAX_DURATION` caps
   * the absolute session at the same 30 days from the first login. Renewing
   * with `POST /session/refresh` never extends that absolute cap.
   */
  public JWT_VALIDITY_DURATION = 30 * 24 * 3600;
  /**
   * Opt-in JWT revocation: when enabled, every JWT request re-reads the user
   * and rejects tokens whose `tokenVersion` claim is stale. Requires the
   * `users.tokenVersion` migration (see README).
   */
  public JWT_REVOCATION_ENABLED = false;
  /**
   * Absolute session lifetime in seconds from the first login. Bounds
   * renewals even when the access token is refreshed. `<= 0` disables it.
   */
  public JWT_SESSION_MAX_DURATION = 30 * 24 * 3600;
  /** JWT `iss` claim. `""` disables it. */
  public JWT_ISSUER = "devopsplaybook.io";
  /** JWT `aud` claim. `""` disables it. */
  public JWT_AUDIENCE = "devopsplaybook.io";
  /** Maximum number of API tokens a single user may create. */
  public API_TOKENS_MAX_PER_USER = 100;
  /** Login attempts allowed per rate-limit window (per IP + username). */
  public AUTH_RATE_LIMIT_LOGIN_MAX = 10;
  /** Per-IP login attempts allowed per rate-limit window (`<= 0` disables). */
  public AUTH_RATE_LIMIT_LOGIN_IP_MAX = 0;
  /** Session refreshes and own-password changes allowed per window (`<= 0` disables both, per IP). */
  public AUTH_RATE_LIMIT_REFRESH_MAX = 60;
  /** Status-endpoint reads allowed per rate-limit window (`<= 0` disables). */
  public AUTH_RATE_LIMIT_STATUS_MAX = 60;
  /** Rate-limit window in seconds. */
  public AUTH_RATE_LIMIT_WINDOW_SECONDS = 60;
  /** Opt-in cross-device login with a code (disabled by default). */
  public LOGIN_CODE_ENABLED = false;
  /** Login-code request lifetime in seconds. */
  public LOGIN_CODE_TTL_SECONDS = 300;
  /** Login-code rotation interval in seconds (minimum 5). */
  public LOGIN_CODE_ROTATION_SECONDS = 30;
  /** Grace period of a rotated-out login code in seconds (clamped to the rotation interval). */
  public LOGIN_CODE_GRACE_SECONDS = 30;
  /** Client poll interval hint for login codes, in milliseconds. */
  public LOGIN_CODE_POLL_INTERVAL_MS = 2000;
  /** Attempts allowed per login-code request. */
  public LOGIN_CODE_MAX_ATTEMPTS = 5;
  /** Global cap of pending login-code requests. */
  public LOGIN_CODE_MAX_PENDING = 100;
  /** Login-code create requests allowed per IP per window. */
  public LOGIN_CODE_RATE_LIMIT_CREATE_MAX = 10;
  /** Login-code polls allowed per request token per window. */
  public LOGIN_CODE_RATE_LIMIT_POLL_MAX = 120;
  /** Preview/approve/cancel requests allowed per IP per window. */
  public LOGIN_CODE_RATE_LIMIT_APPROVE_MAX = 10;
  /** Require the account password when approving a login code. */
  public LOGIN_CODE_APPROVE_REQUIRE_PASSWORD = false;
  /** Minimum password length enforced by the auth module. */
  public PASSWORD_MIN_LENGTH = 0;
  /**
   * bcrypt cost factor for new password hashes (default 10, clamped to
   * 10-15). Every increment doubles the CPU time of a hash so raising it
   * slows login and password changes; existing hashes keep their own cost.
   */
  public BCRYPT_ROUNDS = 10;
  /** Revoke every API token when a user changes their password. */
  public API_TOKENS_REVOKE_ON_PASSWORD_CHANGE = false;
  public CORS_POLICY_ORIGIN = "";
  public DATA_DIR = process.env.DATA_DIR || "/data";
  /**
   * JWT signing key. Empty (the default) means DB-managed: `AuthInit` loads
   * the key from `metadata.auth_token` or generates and persists one. A
   * non-empty value (environment/config) takes precedence and is never
   * written to the database; changing it invalidates issued sessions.
   */
  public JWT_KEY: string = "";
  public LOG_LEVEL = "info";

  // -- Database fields --
  public DATABASE_TYPE: "sqlite" | "postgres" = "sqlite";
  public DATABASE_POSTGRES_HOST = "";
  public DATABASE_POSTGRES_PORT = 5432;
  public DATABASE_POSTGRES_USER = "";
  public DATABASE_POSTGRES_PASSWORD = "";
  public DATABASE_POSTGRES_DATABASE = "";
  /**
   * Per-session `statement_timeout` applied to every Postgres pool.
   * `0` (default) disables the timeout, preserving the historical behaviour.
   */
  public DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS = 0;
  /**
   * Per-session `idle_in_transaction_session_timeout` applied to every
   * Postgres pool. `0` (default) disables the timeout.
   */
  public DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS = 0;
  /**
   * SQLite journal mode applied at open. Empty keeps the SQLite default
   * (`delete`); `wal` is recommended when a separate reader may access the
   * database while the service writes.
   */
  public DATABASE_SQLITE_JOURNAL_MODE = "";
  /**
   * SQLite `busy_timeout` in ms applied at open. `0` keeps the driver
   * default (better-sqlite3: 5000 ms).
   */
  public DATABASE_SQLITE_BUSY_TIMEOUT_MS = 0;
  /** Enable SQLite `PRAGMA foreign_keys` (default on, like better-sqlite3). */
  public DATABASE_SQLITE_FOREIGN_KEYS = true;
  /**
   * DB span emission policy. `"parented"` (default) emits child spans under a
   * parent/active span and backdated root spans only for slow or failing
   * parentless operations; `"all"` restores a span per query; `"off"` disables
   * DB spans.
   */
  public DB_TELEMETRY_MODE: "all" | "parented" | "off" = "parented";
  /** Parentless operations slower than this many ms emit a root span. */
  public DB_TELEMETRY_SLOW_THRESHOLD_MS = 50;

  /**
   * Fields registered by subclasses (or the base) that {@link reload}
   * should process.  Common / DB / OTel fields are pre-registered.
   */
  private _fields: {
    field: string;
    sensitive: boolean;
    envAliases: string[];
    runtimeManaged: boolean;
    defaultValue: any;
  }[] = [];

  /**
   * Defaults are captured from the instance on the first {@link reload} so a
   * subclass field initializer (or a subclass overriding a base field such as
   * `JWT_VALIDITY_DURATION`) is honoured: the base constructor registers its
   * fields before subclass initializers have run.
   */
  private _defaultsCaptured = false;

  /**
   * @param serviceId  Unique service identifier (e.g. `"cryptotrader-server"`).
   * @param configFile Optional path to the JSON config file. Defaults to `"config.json"`.
   */
  constructor(serviceId: string, configFile?: string) {
    this.SERVICE_ID = serviceId;
    this.CONFIG_FILE = configFile || process.env.CONFIG_FILE || "config.json";
    this.VERSION = ConfigBase.detectVersion();

    // Pre-register base + DB + OTel fields so reload() handles them
    const baseFields: ConfigFieldDef[] = [
      { field: "VERSION" },
      { field: "SERVICE_ID" },
      { field: "API_PORT" },
      { field: "JWT_VALIDITY_DURATION" },
      { field: "JWT_REVOCATION_ENABLED" },
      { field: "JWT_SESSION_MAX_DURATION" },
      { field: "JWT_ISSUER" },
      { field: "JWT_AUDIENCE" },
      { field: "API_TOKENS_MAX_PER_USER" },
      { field: "AUTH_RATE_LIMIT_LOGIN_MAX" },
      { field: "AUTH_RATE_LIMIT_LOGIN_IP_MAX" },
      { field: "AUTH_RATE_LIMIT_REFRESH_MAX" },
      { field: "AUTH_RATE_LIMIT_STATUS_MAX" },
      { field: "AUTH_RATE_LIMIT_WINDOW_SECONDS" },
      { field: "LOGIN_CODE_ENABLED" },
      { field: "LOGIN_CODE_TTL_SECONDS" },
      { field: "LOGIN_CODE_ROTATION_SECONDS" },
      { field: "LOGIN_CODE_GRACE_SECONDS" },
      { field: "LOGIN_CODE_POLL_INTERVAL_MS" },
      { field: "LOGIN_CODE_MAX_ATTEMPTS" },
      { field: "LOGIN_CODE_MAX_PENDING" },
      { field: "LOGIN_CODE_RATE_LIMIT_CREATE_MAX" },
      { field: "LOGIN_CODE_RATE_LIMIT_POLL_MAX" },
      { field: "LOGIN_CODE_RATE_LIMIT_APPROVE_MAX" },
      { field: "LOGIN_CODE_APPROVE_REQUIRE_PASSWORD" },
      { field: "PASSWORD_MIN_LENGTH" },
      { field: "BCRYPT_ROUNDS" },
      { field: "API_TOKENS_REVOKE_ON_PASSWORD_CHANGE" },
      { field: "CORS_POLICY_ORIGIN" },
      { field: "DATA_DIR" },
      { field: "JWT_KEY", sensitive: true, runtimeManaged: true },
      { field: "LOG_LEVEL" },
      { field: "DATABASE_TYPE" },
      { field: "DATABASE_POSTGRES_HOST", envAliases: ["POSTGRES_HOST"] },
      { field: "DATABASE_POSTGRES_PORT", envAliases: ["POSTGRES_PORT"] },
      { field: "DATABASE_POSTGRES_USER", envAliases: ["POSTGRES_USER"] },
      {
        field: "DATABASE_POSTGRES_PASSWORD",
        sensitive: true,
        envAliases: ["POSTGRES_PASSWORD"],
      },
      { field: "DATABASE_POSTGRES_DATABASE", envAliases: ["POSTGRES_DB"] },
      { field: "DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS" },
      { field: "DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS" },
      { field: "DATABASE_SQLITE_JOURNAL_MODE" },
      { field: "DATABASE_SQLITE_BUSY_TIMEOUT_MS" },
      { field: "DATABASE_SQLITE_FOREIGN_KEYS" },
      { field: "DB_TELEMETRY_MODE" },
      { field: "DB_TELEMETRY_SLOW_THRESHOLD_MS" },
      { field: "OPENTELEMETRY_COLLECTOR_HTTP_TRACES" },
      { field: "OPENTELEMETRY_COLLECTOR_HTTP_METRICS" },
      { field: "OPENTELEMETRY_COLLECTOR_HTTP_LOGS" },
      { field: "OPENTELEMETRY_COLLECTOR_AWS" },
      {
        field: "OPENTELEMETRY_COLLECTOR_EXPORT_LOGS_INTERVAL_SECONDS",
      },
      {
        field: "OPENTELEMETRY_COLLECTOR_EXPORT_METRICS_INTERVAL_SECONDS",
      },
      {
        field: "OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER",
        sensitive: true,
      },
    ];
    for (const f of baseFields) {
      this.addConfigField(f);
    }
  }

  /**
   * Resolve the library's own version from its published manifest.
   * `dist/src/ConfigBase.js` ships next to `../../package.json`; when running
   * from the TypeScript sources the manifest is at `../package.json`. Falls
   * back to `"1"` when neither resolves to this package.
   */
  private static detectVersion(): string {
    if (detectedVersion !== undefined) {
      return detectedVersion;
    }
    for (const candidate of [
      path.resolve(__dirname, "../../package.json"),
      path.resolve(__dirname, "../package.json"),
    ]) {
      try {
        const pkg = fse.readJsonSync(candidate);
        if (pkg && pkg.name === "@devopsplaybook.io/common-utils" && pkg.version) {
          const version = String(pkg.version);
          detectedVersion = version;
          return version;
        }
      } catch {
        // try the next candidate
      }
    }
    detectedVersion = "1";
    return detectedVersion;
  }

  /**
   * Register a configuration field so that {@link reload} processes it.
   * Call this in your subclass constructor for every project-specific field.
   *
   * Re-registering a field also updates its captured default. This is how a
   * subclass override survives a reload on common-utils `<= 2.9.2`: without a
   * re-registration, `reload()` restored the library default registered by the
   * base constructor before the subclass field initializer ran. From 2.10.1 the
   * defaults are captured on the first `reload()`, after subclass initializers,
   * so the override is honoured even without a re-registration — keeping the
   * call remains harmless and is the safest habit across versions.
   */
  public addConfigField(def: ConfigFieldDef): void {
    const existing = this._fields.find((entry) => entry.field === def.field);
    if (existing) {
      // Re-registering a field (e.g. to add an alias) must never drop the
      // `sensitive` flag of the base registration and unmask the value in logs.
      existing.sensitive = existing.sensitive || (def.sensitive ?? false);
      existing.envAliases = [
        ...new Set([...existing.envAliases, ...(def.envAliases ?? [])]),
      ];
      existing.runtimeManaged =
        existing.runtimeManaged || (def.runtimeManaged ?? false);
      existing.defaultValue = cloneConfigValue((this as any)[def.field]);
      return;
    }
    this._fields.push({
      field: def.field,
      sensitive: def.sensitive ?? false,
      envAliases: def.envAliases ?? [],
      runtimeManaged: def.runtimeManaged ?? false,
      defaultValue: cloneConfigValue((this as any)[def.field]),
    });
  }

  /**
   * Load (or reload) configuration from the JSON file and environment variables.
   * Environment variables always take precedence over file values. Fields that
   * are no longer present in either layer are restored to their registered
   * defaults (arrays and objects are deep-cloned, never shared), except
   * `runtimeManaged` fields whose current value is already non-empty.
   *
   * Defaults are captured from the instance on the first reload, after the
   * subclass field initializers have run, so a subclass overriding a base
   * field (for example `JWT_VALIDITY_DURATION`) keeps its declared default.
   *
   * @param logger  Optional log callback `(message: string) => void`.
   *                When omitted nothing is logged (useful in tests).
   */
  public async reload(logger?: (message: string) => void): Promise<void> {
    const log = logger ?? (() => {});

    if (!this._defaultsCaptured) {
      for (const entry of this._fields) {
        entry.defaultValue = cloneConfigValue((this as any)[entry.field]);
      }
      this._defaultsCaptured = true;
    }

    let content: Record<string, unknown> = {};
    try {
      content = await fse.readJson(this.CONFIG_FILE);
    } catch (error) {
      // A missing file is the normal "env + defaults" configuration. A file
      // that exists but cannot be read or parsed is almost always a mistake:
      // surface it instead of silently starting with defaults.
      const code = (error as { code?: string })?.code;
      if (code !== "ENOENT") {
        log(
          `Configuration file ${this.CONFIG_FILE} could not be read (${(error as Error).message}); using environment and defaults`,
        );
      }
    }

    log(`Configuration Value: CONFIG_FILE: ${this.CONFIG_FILE}`);
    log(`Configuration Value: SERVICE_ID: ${this.SERVICE_ID}`);
    log(`Configuration Value: VERSION: ${this.VERSION}`);

    for (const {
      field,
      sensitive,
      envAliases,
      runtimeManaged,
      defaultValue,
    } of this._fields) {
      let from = "defaults";
      let foundValue: string | undefined;
      let usedAlias = false;

      const currentValue = (this as any)[field];
      const keepRuntimeValue =
        runtimeManaged &&
        currentValue !== undefined &&
        currentValue !== null &&
        currentValue !== "";
      if (keepRuntimeValue) {
        from = "runtime";
      } else {
        // Start from the registered default so a value that disappeared from
        // the environment or the config file is cleared instead of lingering.
        (this as any)[field] = cloneConfigValue(defaultValue);
      }

      // 1. Primary environment variable name
      if (process.env[field] !== undefined) {
        foundValue = process.env[field];
        from = "environment";
      }

      // 2. Check aliases if primary env var was not set
      if (foundValue === undefined && envAliases.length > 0) {
        for (const alias of envAliases) {
          if (process.env[alias] !== undefined) {
            foundValue = process.env[alias];
            from = "environment";
            usedAlias = true;
            break;
          }
        }
      }

      // 3. Apply environment value (full name or alias) if found,
      //    coercing strings to match the default value type
      if (foundValue !== undefined) {
        (this as any)[field] = coerceValue(foundValue, defaultValue, field);
      }

      // 4. Config file override (environment always wins, but if neither
      //    environment nor alias matched, check config file)
      if (foundValue === undefined && content[field] !== undefined) {
        (this as any)[field] = coerceValue(content[field], defaultValue, field);
        from = "config";
      }

      if (sensitive) {
        log(
          `Configuration Value: ${field}: ******************** (from ${from})`,
        );
      } else {
        log(
          `Configuration Value: ${field}: ${(this as any)[field]} (from ${from}${usedAlias ? ` via alias` : ""})`,
        );
      }
    }
  }
}
