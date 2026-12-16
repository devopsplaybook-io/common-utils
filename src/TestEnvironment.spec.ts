import {
  clearConfigEnvironment,
  registerTestEnvironmentCleanup,
  TEST_ENV_NAMES,
  TEST_ENV_PREFIXES,
} from "./TestEnvironment";

describe("clearConfigEnvironment", () => {
  it("removes every configured prefix and name", () => {
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        TEST_ENV_PREFIXES.map((prefix) => [`${prefix}SAMPLE`, "value"]),
      ),
      ...Object.fromEntries(TEST_ENV_NAMES.map((name) => [name, "value"])),
    };
    const keys = Object.keys(env);

    const removed = clearConfigEnvironment(env);

    expect(removed.sort()).toEqual(keys.sort());
    expect(Object.keys(env)).toHaveLength(0);
  });

  it("preserves unrelated environment variables", () => {
    const env: NodeJS.ProcessEnv = {
      OPENTELEMETRY_COLLECTOR_HTTP_METRICS: "http://example.invalid",
      PLANNER_URL: "http://example.invalid",
      GH_TOKEN: "token",
      DATA_DIR: "/tmp/data",
      TEST_POSTGRES: "1",
      DATABASE_POSTGRES_HOST: "localhost",
      POSTGRES_USER: "postgres",
      PATH: "/usr/bin",
      AWS_REGION: "eu-west-1",
      NODE_ENV: "test",
      TZ: "Europe/Paris",
      MY_SETTING: "keep",
    };

    const removed = clearConfigEnvironment(env);

    expect(removed.sort()).toEqual(
      [
        "DATA_DIR",
        "GH_TOKEN",
        "OPENTELEMETRY_COLLECTOR_HTTP_METRICS",
        "PLANNER_URL",
      ].sort(),
    );
    expect(env).toEqual({
      TEST_POSTGRES: "1",
      DATABASE_POSTGRES_HOST: "localhost",
      POSTGRES_USER: "postgres",
      PATH: "/usr/bin",
      AWS_REGION: "eu-west-1",
      NODE_ENV: "test",
      TZ: "Europe/Paris",
      MY_SETTING: "keep",
    });
  });

  it("is idempotent", () => {
    const env: NodeJS.ProcessEnv = { CONFIG_FILE: "/tmp/config.json" };
    expect(clearConfigEnvironment(env)).toEqual(["CONFIG_FILE"]);
    expect(clearConfigEnvironment(env)).toEqual([]);
  });

  it("defaults to process.env", () => {
    const original = process.env.OPENTELEMETRY_TEST_VALUE;
    process.env.OPENTELEMETRY_TEST_VALUE = "ambient";
    try {
      expect(clearConfigEnvironment()).toContain("OPENTELEMETRY_TEST_VALUE");
      expect(process.env.OPENTELEMETRY_TEST_VALUE).toBeUndefined();
    } finally {
      if (original === undefined) {
        delete process.env.OPENTELEMETRY_TEST_VALUE;
      } else {
        process.env.OPENTELEMETRY_TEST_VALUE = original;
      }
    }
  });
});

describe("registerTestEnvironmentCleanup", () => {
  it("clears immediately and on every registered beforeEach callback", () => {
    const callbacks: (() => void)[] = [];
    const original = process.env.PLANNER_SAMPLE;
    process.env.PLANNER_SAMPLE = "ambient";
    try {
      registerTestEnvironmentCleanup({
        beforeEach: (fn) => {
          callbacks.push(fn);
        },
      });
      expect(process.env.PLANNER_SAMPLE).toBeUndefined();
      expect(callbacks).toHaveLength(1);

      process.env.PLANNER_SAMPLE = "from-previous-test";
      callbacks[0]();
      expect(process.env.PLANNER_SAMPLE).toBeUndefined();
    } finally {
      if (original === undefined) {
        delete process.env.PLANNER_SAMPLE;
      } else {
        process.env.PLANNER_SAMPLE = original;
      }
    }
  });
});
