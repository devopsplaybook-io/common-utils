export const TEST_ENV_PREFIXES = [
  "OPENTELEMETRY_",
  "OTEL_",
  "PLANNER_",
  "NOTIFICATIONS_",
  "KUBERNETES_WEB_TOKEN_",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GIT_",
] as const;

export const TEST_ENV_NAMES = ["DATA_DIR", "CONFIG_FILE"] as const;

function isConfigEnvName(key: string): boolean {
  return (
    (TEST_ENV_NAMES as readonly string[]).includes(key) ||
    TEST_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

/**
 * Deletes ambient integration/config environment variables from `env`
 * (`process.env` by default) so tests start from a clean environment.
 * Returns the removed keys. Database test settings (for example
 * `TEST_POSTGRES`, `DATABASE_POSTGRES_*`, `POSTGRES_*`), `NODE_ENV`, `TZ`,
 * `PATH` and cloud provider credentials are preserved.
 */
export function clearConfigEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const removed: string[] = [];
  for (const key of Object.keys(env)) {
    if (isConfigEnvName(key)) {
      delete env[key];
      removed.push(key);
    }
  }
  return removed;
}

/**
 * Clears config environment variables immediately and registers the same
 * cleanup as a `beforeEach` hook so each test starts clean.
 */
export function registerTestEnvironmentCleanup(hooks: {
  beforeEach: (fn: () => void) => void;
}): void {
  clearConfigEnvironment();
  hooks.beforeEach(() => {
    clearConfigEnvironment();
  });
}
