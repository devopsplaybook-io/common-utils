import * as fse from "fs-extra";
import * as path from "path";
import * as os from "os";

import { ConfigBase } from "./ConfigBase";
import { DbUtilsInit } from "./DbUtils";

/** Concrete subclass for testing. */
class TestConfig extends ConfigBase {
  public MY_SETTING = "default_value";
  public SECRET_KEY = "secret_default";

  constructor(configFile?: string) {
    super("test-service", configFile);
    this.addConfigField({ field: "MY_SETTING" });
    this.addConfigField({ field: "SECRET_KEY", sensitive: true });
  }
}

/** Subclass with collection defaults to prove reload deep-clones them. */
class CollectionConfig extends ConfigBase {
  public ARRAY_SETTING: string[] = ["a"];
  public OBJECT_SETTING = { nested: { value: 1 } };

  constructor(configFile?: string) {
    super("test-service", configFile);
    this.addConfigField({ field: "ARRAY_SETTING" });
    this.addConfigField({ field: "OBJECT_SETTING" });
  }
}

describe("ConfigBase", () => {
  let tmpDir: string;
  let configPath: string;

  beforeEach(() => {
    tmpDir = fse.mkdtempSync(path.join(os.tmpdir(), "config-test-"));
    configPath = path.join(tmpDir, "config.json");
  });

  afterEach(() => {
    fse.removeSync(tmpDir);
    // Clean up env vars that tests may have set
    delete process.env.MY_SETTING;
    delete process.env.SECRET_KEY;
    delete process.env.LOG_LEVEL;
    delete process.env.DATA_DIR;
    delete process.env.VERSION;
    delete process.env.SERVICE_ID;
    delete process.env.API_PORT;
    delete process.env.DATABASE_POSTGRES_PORT;
    delete process.env.DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS;
    delete process.env.OPENTELEMETRY_COLLECTOR_AWS;
    delete process.env.AUTH_RATE_LIMIT_LOGIN_MAX;
    delete process.env.AUTH_RATE_LIMIT_LOGIN_IP_MAX;
    delete process.env.AUTH_RATE_LIMIT_REFRESH_MAX;
    delete process.env.AUTH_RATE_LIMIT_STATUS_MAX;
    delete process.env.AUTH_RATE_LIMIT_WINDOW_SECONDS;
    delete process.env.JWT_VALIDITY_DURATION;
    delete process.env.JWT_SESSION_MAX_DURATION;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.PASSWORD_MIN_LENGTH;
    delete process.env.BCRYPT_ROUNDS;
    delete process.env.API_TOKENS_REVOKE_ON_PASSWORD_CHANGE;
    delete process.env.DATABASE_SQLITE_JOURNAL_MODE;
    delete process.env.DATABASE_SQLITE_BUSY_TIMEOUT_MS;
    delete process.env.DATABASE_SQLITE_FOREIGN_KEYS;
    delete process.env.DB_TELEMETRY_MODE;
    delete process.env.DB_TELEMETRY_SLOW_THRESHOLD_MS;
  });

  it("should initialise with default values", () => {
    const config = new TestConfig(configPath);
    expect(config.SERVICE_ID).toBe("test-service");
    expect(config.MY_SETTING).toBe("default_value");
    expect(config.SECRET_KEY).toBe("secret_default");
    expect(config.LOG_LEVEL).toBe("info");
    expect(config.DATABASE_TYPE).toBe("sqlite");
  });

  it("should default JWT_KEY to empty (DB-managed) and rate limits to 10/60/60", () => {
    const config = new TestConfig(configPath);
    expect(config.JWT_KEY).toBe("");
    expect(config.AUTH_RATE_LIMIT_LOGIN_MAX).toBe(10);
    expect(config.AUTH_RATE_LIMIT_REFRESH_MAX).toBe(60);
    expect(config.AUTH_RATE_LIMIT_WINDOW_SECONDS).toBe(60);
    expect(config.PASSWORD_MIN_LENGTH).toBe(0);
    expect(config.API_TOKENS_REVOKE_ON_PASSWORD_CHANGE).toBe(false);
  });

  it("should default the JWT lifetime, claims and extra limits", () => {
    const config = new TestConfig(configPath);
    expect(config.JWT_VALIDITY_DURATION).toBe(2592000);
    expect(config.JWT_SESSION_MAX_DURATION).toBe(2592000);
    expect(config.JWT_ISSUER).toBe("devopsplaybook.io");
    expect(config.JWT_AUDIENCE).toBe("devopsplaybook.io");
    expect(config.AUTH_RATE_LIMIT_STATUS_MAX).toBe(60);
    expect(config.AUTH_RATE_LIMIT_LOGIN_IP_MAX).toBe(0);
    expect(config.JWT_REVOCATION_ENABLED).toBe(false);
  });

  it("should load the JWT lifetime, claims and extra limits from the environment", async () => {
    process.env.JWT_VALIDITY_DURATION = "900";
    process.env.JWT_SESSION_MAX_DURATION = "0";
    process.env.JWT_ISSUER = "issuer.example";
    process.env.JWT_AUDIENCE = "";
    process.env.AUTH_RATE_LIMIT_STATUS_MAX = "5";
    process.env.AUTH_RATE_LIMIT_LOGIN_IP_MAX = "3";
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.JWT_VALIDITY_DURATION).toBe(900);
    expect(config.JWT_SESSION_MAX_DURATION).toBe(0);
    expect(config.JWT_ISSUER).toBe("issuer.example");
    expect(config.JWT_AUDIENCE).toBe("");
    expect(config.AUTH_RATE_LIMIT_STATUS_MAX).toBe(5);
    expect(config.AUTH_RATE_LIMIT_LOGIN_IP_MAX).toBe(3);
  });

  it("should load the password policy and SQLite pragma settings", async () => {
    process.env.PASSWORD_MIN_LENGTH = "12";
    process.env.API_TOKENS_REVOKE_ON_PASSWORD_CHANGE = "true";
    process.env.DATABASE_SQLITE_JOURNAL_MODE = "wal";
    process.env.DATABASE_SQLITE_BUSY_TIMEOUT_MS = "2500";
    process.env.DATABASE_SQLITE_FOREIGN_KEYS = "yes";
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.PASSWORD_MIN_LENGTH).toBe(12);
    expect(config.API_TOKENS_REVOKE_ON_PASSWORD_CHANGE).toBe(true);
    expect(config.DATABASE_SQLITE_JOURNAL_MODE).toBe("wal");
    expect(config.DATABASE_SQLITE_BUSY_TIMEOUT_MS).toBe(2500);
    expect(config.DATABASE_SQLITE_FOREIGN_KEYS).toBe(true);
  });

  it("should default DB telemetry to parented mode with a 50 ms slow threshold", () => {
    const config = new TestConfig(configPath);
    expect(config.DB_TELEMETRY_MODE).toBe("parented");
    expect(config.DB_TELEMETRY_SLOW_THRESHOLD_MS).toBe(50);
  });

  it("should load the DB telemetry settings from the environment", async () => {
    process.env.DB_TELEMETRY_MODE = "off";
    process.env.DB_TELEMETRY_SLOW_THRESHOLD_MS = "120";
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.DB_TELEMETRY_MODE).toBe("off");
    expect(config.DB_TELEMETRY_SLOW_THRESHOLD_MS).toBe(120);
  });

  it("should load the DB telemetry settings from config.json", async () => {
    fse.writeJsonSync(configPath, {
      DB_TELEMETRY_MODE: "all",
      DB_TELEMETRY_SLOW_THRESHOLD_MS: 0,
    });
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.DB_TELEMETRY_MODE).toBe("all");
    expect(config.DB_TELEMETRY_SLOW_THRESHOLD_MS).toBe(0);
  });

  it("should default BCRYPT_ROUNDS to 10 and load it from the environment", async () => {
    const config = new TestConfig(configPath);
    expect(config.BCRYPT_ROUNDS).toBe(10);

    process.env.BCRYPT_ROUNDS = "12";
    await config.reload();
    expect(config.BCRYPT_ROUNDS).toBe(12);

    delete process.env.BCRYPT_ROUNDS;
    await config.reload();
    expect(config.BCRYPT_ROUNDS).toBe(10);
  });

  it("should load the rate-limit settings from the environment", async () => {
    process.env.AUTH_RATE_LIMIT_LOGIN_MAX = "5";
    process.env.AUTH_RATE_LIMIT_REFRESH_MAX = "30";
    process.env.AUTH_RATE_LIMIT_WINDOW_SECONDS = "120";
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.AUTH_RATE_LIMIT_LOGIN_MAX).toBe(5);
    expect(config.AUTH_RATE_LIMIT_REFRESH_MAX).toBe(30);
    expect(config.AUTH_RATE_LIMIT_WINDOW_SECONDS).toBe(120);
  });

  it("should load values from config.json", async () => {
    fse.writeJsonSync(configPath, {
      MY_SETTING: "from_file",
      LOG_LEVEL: "debug",
    });
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.MY_SETTING).toBe("from_file");
    expect(config.LOG_LEVEL).toBe("debug");
  });

  it("should prefer environment variables over config.json", async () => {
    fse.writeJsonSync(configPath, {
      MY_SETTING: "from_file",
    });
    process.env.MY_SETTING = "from_env";
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.MY_SETTING).toBe("from_env");
  });

  it("should mask sensitive fields in log output", async () => {
    const logs: string[] = [];
    const config = new TestConfig(configPath);
    await config.reload((msg) => logs.push(msg));
    const secretLog = logs.find((l) => l.includes("SECRET_KEY"));
    expect(secretLog).toContain("********************");
    expect(secretLog).not.toContain("secret_default");
  });

  it("should not mask non-sensitive fields in log output", async () => {
    const logs: string[] = [];
    const config = new TestConfig(configPath);
    await config.reload((msg) => logs.push(msg));
    const settingLog = logs.find((l) => l.includes("MY_SETTING"));
    expect(settingLog).toContain("default_value");
  });

  it("should survive missing config.json gracefully", async () => {
    const config = new TestConfig("/nonexistent/path/config.json");
    await config.reload();
    // Should keep defaults
    expect(config.MY_SETTING).toBe("default_value");
  });

  it("should register additional fields via addConfigField", async () => {
    fse.writeJsonSync(configPath, { MY_SETTING: "updated" });
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.MY_SETTING).toBe("updated");
  });

  it("should handle DATABASE_TYPE field", async () => {
    fse.writeJsonSync(configPath, { DATABASE_TYPE: "postgres" });
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.DATABASE_TYPE).toBe("postgres");
  });

  it("should report the library version from its own package.json", () => {
    const config = new TestConfig(configPath);
    const pkg = fse.readJsonSync(path.resolve(__dirname, "../package.json"));
    expect(pkg.name).toBe("@devopsplaybook.io/common-utils");
    expect(config.VERSION).toBe(pkg.version);
  });

  it("should allow overriding VERSION and SERVICE_ID from the environment", async () => {
    process.env.VERSION = "9.9.9";
    process.env.SERVICE_ID = "other-service";
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.VERSION).toBe("9.9.9");
    expect(config.SERVICE_ID).toBe("other-service");
  });

  it("should allow overriding VERSION and SERVICE_ID from the config file", async () => {
    fse.writeJsonSync(configPath, {
      VERSION: "8.8.8",
      SERVICE_ID: "file-service",
    });
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.VERSION).toBe("8.8.8");
    expect(config.SERVICE_ID).toBe("file-service");
  });

  it("should coerce config-file string values to the default value type", async () => {
    fse.writeJsonSync(configPath, {
      API_PORT: "9090",
      DATABASE_POSTGRES_PORT: "5433",
      DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS: "30000",
      OPENTELEMETRY_COLLECTOR_AWS: "true",
    });
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.API_PORT).toBe(9090);
    expect(config.DATABASE_POSTGRES_PORT).toBe(5433);
    expect(config.DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS).toBe(30000);
    expect(config.OPENTELEMETRY_COLLECTOR_AWS).toBe(true);
  });

  it("should keep already-typed config-file values unchanged", async () => {
    fse.writeJsonSync(configPath, { API_PORT: 7070 });
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.API_PORT).toBe(7070);
    expect(Number.isInteger(config.API_PORT)).toBe(true);
  });

  it("should disable the Postgres pool timeouts by default", () => {
    const config = new TestConfig(configPath);
    expect(config.DATABASE_POSTGRES_STATEMENT_TIMEOUT_MS).toBe(0);
    expect(config.DATABASE_POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS).toBe(0);
  });

  it("should reject an unsupported DATABASE_TYPE at database init", async () => {
    const config = new TestConfig(configPath);
    (config as any).DATABASE_TYPE = "mysql";
    await expect(
      DbUtilsInit(undefined as never, config as never, "/sql"),
    ).rejects.toThrow('Invalid DATABASE_TYPE: mysql');
  });
});

describe("ConfigBase: strict coercion and field registration", () => {
  let tmpDir: string;
  let configPath: string;

  beforeEach(() => {
    tmpDir = fse.mkdtempSync(path.join(os.tmpdir(), "config-test-"));
    configPath = path.join(tmpDir, "config.json");
  });

  afterEach(() => {
    fse.removeSync(tmpDir);
    delete process.env.OPENTELEMETRY_COLLECTOR_AWS;
    delete process.env.API_PORT;
    delete process.env.JWT_KEY;
  });

  it("parses boolean environment values case-insensitively", async () => {
    for (const [raw, expected] of [
      ["TRUE", true],
      ["Yes", true],
      ["0", false],
      ["NO", false],
    ] as const) {
      process.env.OPENTELEMETRY_COLLECTOR_AWS = raw;
      const config = new TestConfig(configPath);
      await config.reload();
      expect(config.OPENTELEMETRY_COLLECTOR_AWS).toBe(expected);
    }
  });

  it("rejects an invalid boolean with a clear startup error", async () => {
    process.env.OPENTELEMETRY_COLLECTOR_AWS = "maybe";
    const config = new TestConfig(configPath);
    await expect(config.reload()).rejects.toThrow(
      "Invalid boolean value for OPENTELEMETRY_COLLECTOR_AWS",
    );
  });

  it("rejects an invalid number with a clear startup error", async () => {
    process.env.API_PORT = "eighty";
    const config = new TestConfig(configPath);
    await expect(config.reload()).rejects.toThrow(
      "Invalid numeric value for API_PORT",
    );
  });

  it("keeps a base field sensitive when it is re-registered", async () => {
    class ReRegisterConfig extends TestConfig {
      constructor() {
        super();
        this.addConfigField({ field: "JWT_KEY" });
      }
    }
    process.env.JWT_KEY = "super-secret-key";
    const logs: string[] = [];
    const config = new ReRegisterConfig();
    await config.reload((msg) => logs.push(msg));
    const keyLog = logs.find((line) => line.includes("JWT_KEY"));
    expect(keyLog).toContain("********************");
    expect(keyLog).not.toContain("super-secret-key");
  });

  it("logs a config file that exists but cannot be parsed", async () => {
    fse.writeFileSync(configPath, "{ not json");
    const logs: string[] = [];
    const config = new TestConfig(configPath);
    await config.reload((msg) => logs.push(msg));
    expect(
      logs.some((line) => line.includes("could not be read")),
    ).toBe(true);
  });

  it("does not log a missing config file", async () => {
    const logs: string[] = [];
    const config = new TestConfig(path.join(tmpDir, "absent.json"));
    await config.reload((msg) => logs.push(msg));
    expect(logs.some((line) => line.includes("could not be read"))).toBe(false);
  });
});

describe("ConfigBase: reload restores defaults", () => {
  let tmpDir: string;
  let configPath: string;

  beforeEach(() => {
    tmpDir = fse.mkdtempSync(path.join(os.tmpdir(), "config-test-"));
    configPath = path.join(tmpDir, "config.json");
  });

  afterEach(() => {
    fse.removeSync(tmpDir);
    delete process.env.MY_SETTING;
  });

  it("restores the default when the environment variable is unset", async () => {
    process.env.MY_SETTING = "from_env";
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.MY_SETTING).toBe("from_env");

    delete process.env.MY_SETTING;
    await config.reload();
    expect(config.MY_SETTING).toBe("default_value");
  });

  it("restores the default when the key is removed from the config file", async () => {
    fse.writeJsonSync(configPath, { MY_SETTING: "from_file" });
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.MY_SETTING).toBe("from_file");

    fse.writeJsonSync(configPath, {});
    await config.reload();
    expect(config.MY_SETTING).toBe("default_value");
  });

  it("restores a default after a temporary environment override disappears", async () => {
    const config = new TestConfig(configPath);
    await config.reload();

    process.env.MY_SETTING = "temporary";
    await config.reload();
    expect(config.MY_SETTING).toBe("temporary");

    delete process.env.MY_SETTING;
    await config.reload();
    expect(config.MY_SETTING).toBe("default_value");
  });

  it("deep-clones array and object defaults on every reload", async () => {
    const config = new CollectionConfig(configPath);
    await config.reload();
    expect(config.ARRAY_SETTING).toEqual(["a"]);
    expect(config.OBJECT_SETTING).toEqual({ nested: { value: 1 } });

    config.ARRAY_SETTING.push("leaked");
    config.OBJECT_SETTING.nested.value = 99;

    await config.reload();
    expect(config.ARRAY_SETTING).toEqual(["a"]);
    expect(config.OBJECT_SETTING).toEqual({ nested: { value: 1 } });
  });

  it("uses the new default of a re-registered field", async () => {
    class OverriddenConfig extends TestConfig {
      constructor() {
        super();
        this.MY_SETTING = "sub_value";
        this.addConfigField({ field: "MY_SETTING" });
      }
    }
    const config = new OverriddenConfig();
    await config.reload();
    expect(config.MY_SETTING).toBe("sub_value");
  });

  it("reports the defaults source and the default value truthfully", async () => {
    process.env.MY_SETTING = "from_env";
    const config = new TestConfig(configPath);
    await config.reload();

    delete process.env.MY_SETTING;
    const logs: string[] = [];
    await config.reload((msg) => logs.push(msg));
    const settingLog = logs.find((line) => line.includes("MY_SETTING"));
    expect(settingLog).toContain("default_value");
    expect(settingLog).toContain("(from defaults)");
  });
});

describe("ConfigBase: subclass defaults and runtime-managed fields", () => {
  let tmpDir: string;
  let configPath: string;

  beforeEach(() => {
    tmpDir = fse.mkdtempSync(path.join(os.tmpdir(), "config-test-"));
    configPath = path.join(tmpDir, "config.json");
  });

  afterEach(() => {
    fse.removeSync(tmpDir);
    delete process.env.JWT_KEY;
    delete process.env.JWT_VALIDITY_DURATION;
  });

  /** A subclass overriding a field that ConfigBase registers first. */
  class OverriddenSessionConfig extends ConfigBase {
    public JWT_VALIDITY_DURATION = 7 * 24 * 3600;

    constructor(configFile?: string) {
      super("test-service", configFile);
    }
  }

  it("captures a subclass override of a base field as the reloaded default", async () => {
    const config = new OverriddenSessionConfig(configPath);
    await config.reload();
    expect(config.JWT_VALIDITY_DURATION).toBe(7 * 24 * 3600);

    // A second reload must keep the same default (no value lingers from the
    // first load and the base constructor's 30-day value never wins).
    await config.reload();
    expect(config.JWT_VALIDITY_DURATION).toBe(7 * 24 * 3600);
  });

  it("still lets the environment override the subclass default", async () => {
    process.env.JWT_VALIDITY_DURATION = "900";
    const config = new OverriddenSessionConfig(configPath);
    await config.reload();
    expect(config.JWT_VALIDITY_DURATION).toBe(900);
  });

  it("keeps a runtime-resolved JWT_KEY when no layer provides one", async () => {
    const config = new TestConfig(configPath);
    await config.reload();
    expect(config.JWT_KEY).toBe("");

    // AuthInit stores the DB-managed key on the config object at runtime.
    config.JWT_KEY = "db-managed-key";
    await config.reload();
    expect(config.JWT_KEY).toBe("db-managed-key");

    // A configured key still takes precedence.
    process.env.JWT_KEY = "env-key";
    await config.reload();
    expect(config.JWT_KEY).toBe("env-key");
  });

  it("masks a runtime-managed value in the logs", async () => {
    const config = new TestConfig(configPath);
    config.JWT_KEY = "db-managed-key";
    const logs: string[] = [];
    await config.reload((msg) => logs.push(msg));
    const keyLog = logs.find((line) => line.includes("JWT_KEY"));
    expect(keyLog).toContain("********************");
    expect(keyLog).not.toContain("db-managed-key");
    expect(keyLog).toContain("(from runtime)");
  });
});

describe("ConfigBase: JSON config value typing", () => {
  let tmpDir: string;
  let configPath: string;

  class OptionalConfig extends ConfigBase {
    public OPTIONAL_SETTING?: number;

    constructor(configFile?: string) {
      super("test-service", configFile);
      this.addConfigField({ field: "OPTIONAL_SETTING" });
    }
  }

  beforeEach(() => {
    tmpDir = fse.mkdtempSync(path.join(os.tmpdir(), "config-typed-test-"));
    configPath = path.join(tmpDir, "config.json");
  });

  afterEach(() => {
    fse.removeSync(tmpDir);
    delete process.env.API_PORT;
    delete process.env.BCRYPT_ROUNDS;
    delete process.env.JWT_REVOCATION_ENABLED;
    delete process.env.LOG_LEVEL;
    delete process.env.OPENTELEMETRY_COLLECTOR_AWS;
  });

  it("accepts correctly typed JSON values", async () => {
    fse.writeJsonSync(configPath, {
      API_PORT: 7070,
      BCRYPT_ROUNDS: 12,
      JWT_REVOCATION_ENABLED: true,
      LOG_LEVEL: "debug",
    });
    const config = new CollectionConfig(configPath);
    await config.reload();
    expect(config.API_PORT).toBe(7070);
    expect(config.BCRYPT_ROUNDS).toBe(12);
    expect(config.JWT_REVOCATION_ENABLED).toBe(true);
    expect(config.LOG_LEVEL).toBe("debug");
  });

  it("accepts typed collection values matching the default shape", async () => {
    fse.writeJsonSync(configPath, {
      ARRAY_SETTING: ["b", "c"],
      OBJECT_SETTING: { nested: { value: 2 }, extra: true },
    });
    const config = new CollectionConfig(configPath);
    await config.reload();
    expect(config.ARRAY_SETTING).toEqual(["b", "c"]);
    expect(config.OBJECT_SETTING).toEqual({
      nested: { value: 2 },
      extra: true,
    });
  });

  it("passes through any JSON value for optional fields without a default", async () => {
    for (const value of [null, "anything", 42]) {
      fse.writeJsonSync(configPath, { OPTIONAL_SETTING: value });
      const config = new OptionalConfig(configPath);
      await config.reload();
      expect(config.OPTIONAL_SETTING).toBe(value);
    }
  });

  const invalidCases: [string, Record<string, unknown>, string][] = [
    ["API_PORT boolean", { API_PORT: true }, "Invalid numeric value for API_PORT"],
    ["API_PORT null", { API_PORT: null }, "Invalid numeric value for API_PORT"],
    [
      "boolean number",
      { OPENTELEMETRY_COLLECTOR_AWS: 1 },
      "Invalid boolean value for OPENTELEMETRY_COLLECTOR_AWS",
    ],
    ["string number", { LOG_LEVEL: 123 }, "Invalid string value for LOG_LEVEL"],
    [
      "array object",
      { ARRAY_SETTING: { a: 1 } },
      "Invalid object value for ARRAY_SETTING",
    ],
    [
      "object array",
      { OBJECT_SETTING: ["a"] },
      "Invalid object value for OBJECT_SETTING",
    ],
    [
      "object null",
      { OBJECT_SETTING: null },
      "Invalid object value for OBJECT_SETTING",
    ],
    [
      "object non-json string",
      { OBJECT_SETTING: "not-json" },
      "Invalid JSON value for OBJECT_SETTING",
    ],
    [
      "object JSON primitive",
      { OBJECT_SETTING: "123" },
      "Invalid object value for OBJECT_SETTING",
    ],
  ];

  it.each(invalidCases)(
    "rejects wrongly typed JSON for %s",
    async (_label, content, prefix) => {
      fse.writeJsonSync(configPath, content);
      const config = new CollectionConfig(configPath);
      await expect(config.reload()).rejects.toThrow(prefix);
    },
  );

  it("rejects a non-finite numeric JSON value", async () => {
    fse.writeFileSync(configPath, '{"API_PORT": 1e400}');
    const config = new CollectionConfig(configPath);
    await expect(config.reload()).rejects.toThrow(
      "Invalid numeric value for API_PORT",
    );
  });
});
