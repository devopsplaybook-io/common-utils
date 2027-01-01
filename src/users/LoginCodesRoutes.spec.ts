import * as nodeFs from "fs";
import * as os from "os";
import * as path from "path";
import * as bcrypt from "bcrypt";
import Fastify, { FastifyInstance } from "fastify";
import { StandardLogger, StandardTracer } from "@devopsplaybook.io/otel-utils";
import {
  DbUtilsExecSQL,
  DbUtilsGetDatabase,
  DbUtilsInit,
  DbUtilsSetOTel,
} from "../DbUtils";
import {
  LOGIN_CODE_ALPHABET,
  LoginCodeHashRequestToken,
  LoginCodesEvent,
} from "./LoginCodes";
import { LoginCodesRoutes, LoginCodesRoutesOptions } from "./LoginCodesRoutes";
import {
  LOGIN_CODES_DDL_SQLITE,
  createLoginCodesStoreCommonUtils,
} from "./LoginCodesStoreCommonUtils";
import { UsersDataSetOTel } from "./UsersData";

const mockTracer = {
  startSpan: jest.fn(() => ({
    end: jest.fn(),
    addEvent: jest.fn(),
    setAttributes: jest.fn(),
    setStatus: jest.fn(),
  })),
} as unknown as StandardTracer;

const mockModuleLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const mockStandardLogger = {
  createModuleLogger: jest.fn(() => mockModuleLogger),
} as unknown as StandardLogger;

const BASE_MS = 1_700_000_000_000;
const PREFIX = "/login-codes";

const APPROVER = { id: "user-1", name: "Ada Lovelace" };
const LONG_USER_AGENT = `Mozilla/5.0 (Macintosh) Chrome/120.0 ${"x".repeat(600)}`;

let baseDir: string;
let app: FastifyInstance | undefined;
let currentNow: number;
let approverExists: boolean;
let events: LoginCodesEvent[];

async function initDb(includeLoginCodesTable = true): Promise<void> {
  baseDir = nodeFs.mkdtempSync(path.join(os.tmpdir(), "login-codes-routes-"));
  const dataDir = path.join(baseDir, "data");
  const sqlDir = path.join(baseDir, "sql");
  nodeFs.mkdirSync(sqlDir, { recursive: true });
  nodeFs.writeFileSync(
    path.join(sqlDir, "init-0000.sql"),
    [
      "CREATE TABLE IF NOT EXISTS metadata (type TEXT, value TEXT, dateCreated TEXT);",
      "CREATE TABLE IF NOT EXISTS users (",
      '  "id" TEXT PRIMARY KEY,',
      '  "name" TEXT NOT NULL,',
      '  "passwordEncrypted" TEXT,',
      '  "role" TEXT,',
      '  "scopes" TEXT,',
      '  "tokenVersion" INTEGER DEFAULT 0',
      ");",
      'CREATE UNIQUE INDEX IF NOT EXISTS users_name_lower ON users (LOWER("name"));',
      includeLoginCodesTable ? LOGIN_CODES_DDL_SQLITE : "",
    ].join("\n"),
  );
  DbUtilsSetOTel(mockTracer, mockStandardLogger);
  UsersDataSetOTel(mockTracer);
  await DbUtilsInit(
    undefined as never,
    { DATABASE_TYPE: "sqlite", DATA_DIR: dataDir } as never,
    sqlDir,
  );
}

function closeCurrentDb(): void {
  const db = DbUtilsGetDatabase() as unknown as
    | { close: () => void }
    | undefined;
  try {
    db?.close();
  } catch {
    // already closed
  }
  if (baseDir) {
    nodeFs.rmSync(baseDir, { recursive: true, force: true });
  }
}

async function createApp(
  overrides: Partial<LoginCodesRoutesOptions> = {},
  opts: {
    logger?: unknown;
    onSend?: (req: unknown, res: unknown) => Promise<void>;
  } = {},
): Promise<FastifyInstance> {
  const instance = Fastify(opts.logger ? { logger: opts.logger as never } : {});
  if (opts.onSend) {
    instance.addHook("onSend", opts.onSend as never);
  }
  instance.register(LoginCodesRoutes, {
    prefix: PREFIX,
    store: createLoginCodesStoreCommonUtils(),
    enabled: true,
    ttlSeconds: 300,
    rotationSeconds: 30,
    graceSeconds: 30,
    pollIntervalMs: 2000,
    maxAttempts: 5,
    maxPending: 100,
    rateLimitCreateMax: 1000,
    rateLimitPollMax: 1000,
    rateLimitApproveMax: 1000,
    rateLimitWindowSeconds: 60,
    hashKey: "test-key",
    now: () => currentNow,
    getApprovingUser: async () =>
      approverExists ? { ...APPROVER } : null,
    getUserById: async (id) =>
      approverExists && id === APPROVER.id ? { ...APPROVER } : null,
    issueSession: async (user) => ({
      token: `session-for-${user.id}`,
      user: { id: user.id, name: user.name },
    }),
    verifyPassword: async (_user, password) => password === "good",
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  await instance.ready();
  return instance;
}

type Json = Record<string, any>;

async function createRequest(
  instance: FastifyInstance,
  userAgent?: string,
): Promise<Json> {
  const response = await instance.inject({
    method: "POST",
    url: `${PREFIX}/`,
    headers: userAgent ? { "user-agent": userAgent } : {},
  });
  expect(response.statusCode).toBe(201);
  return response.json() as Json;
}

async function poll(
  instance: FastifyInstance,
  requestToken: string,
  refreshCode?: boolean,
): Promise<Json> {
  const response = await instance.inject({
    method: "POST",
    url: `${PREFIX}/poll`,
    payload: { requestToken, refreshCode },
  });
  return { ...(response.json() as Json), _statusCode: response.statusCode };
}

async function preview(
  instance: FastifyInstance,
  code: string | undefined,
): Promise<Json> {
  const response = await instance.inject({
    method: "POST",
    url: `${PREFIX}/preview`,
    payload: { code },
  });
  return { ...(response.json() as Json), _statusCode: response.statusCode };
}

async function approve(
  instance: FastifyInstance,
  code: string | undefined,
  password?: string,
): Promise<Json> {
  const response = await instance.inject({
    method: "POST",
    url: `${PREFIX}/approve`,
    payload: { code, password },
  });
  return { ...(response.json() as Json), _statusCode: response.statusCode };
}

async function cancel(
  instance: FastifyInstance,
  requestToken: string | undefined,
): Promise<Json> {
  const response = await instance.inject({
    method: "POST",
    url: `${PREFIX}/cancel`,
    payload: { requestToken },
  });
  return { ...(response.json() as Json), _statusCode: response.statusCode };
}

function expectNoStore(headers: Record<string, unknown>): void {
  expect(headers["cache-control"]).toBe("no-store");
  expect(headers.pragma).toBe("no-cache");
  expect(headers.vary).toBe("Authorization");
}

describe("LoginCodesRoutes", () => {
  beforeEach(async () => {
    currentNow = BASE_MS;
    approverExists = true;
    events = [];
    await initDb();
    app = await createApp();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    closeCurrentDb();
  });

  describe("capabilities", () => {
    it("reports the enabled, available protocol and its settings", async () => {
      const response = await app!.inject({
        method: "GET",
        url: `${PREFIX}/capabilities`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        enabled: true,
        available: true,
        codeLength: 8,
        rotationSeconds: 30,
        graceSeconds: 30,
        ttlSeconds: 300,
        pollIntervalMs: 2000,
        approveRequiresPassword: false,
        serverTime: new Date(BASE_MS).toISOString(),
      });
      expectNoStore(response.headers);
    });

    it("reports a disabled feature without failing", async () => {
      await app!.close();
      app = await createApp({ enabled: false });
      const capabilities = await app.inject({
        method: "GET",
        url: `${PREFIX}/capabilities`,
      });
      expect(capabilities.statusCode).toBe(200);
      expect(capabilities.json().enabled).toBe(false);
      expect(capabilities.json().available).toBe(false);

      const created = await app.inject({
        method: "POST",
        url: `${PREFIX}/`,
      });
      expect(created.statusCode).toBe(503);
      expect(created.json().code).toBe("LOGIN_CODE_UNAVAILABLE");
      expect(created.json().error).toBe("Login Code Unavailable");
    });

    it("reports unavailable when the hash key is empty or unreadable", async () => {
      await app!.close();
      app = await createApp({ hashKey: "" });
      let capabilities = await app.inject({
        method: "GET",
        url: `${PREFIX}/capabilities`,
      });
      expect(capabilities.json().available).toBe(false);

      await app.close();
      app = await createApp({
        hashKey: () => {
          throw new Error("key store unavailable");
        },
      });
      capabilities = await app.inject({
        method: "GET",
        url: `${PREFIX}/capabilities`,
      });
      expect(capabilities.statusCode).toBe(200);
      expect(capabilities.json().available).toBe(false);

      const created = await app.inject({ method: "POST", url: `${PREFIX}/` });
      expect(created.statusCode).toBe(503);
    });
  });

  describe("hash key resolution", () => {
    it("retries after an empty or failed key resolution and caches the resolved key", async () => {
      await app!.close();
      let attempt = 0;
      const hashKey = jest.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          return "";
        }
        if (attempt === 2) {
          throw new Error("key store unavailable");
        }
        return "key-ok";
      });
      app = await createApp({ hashKey });
      let capabilities = await app.inject({
        method: "GET",
        url: `${PREFIX}/capabilities`,
      });
      expect(capabilities.json().available).toBe(false);
      capabilities = await app.inject({
        method: "GET",
        url: `${PREFIX}/capabilities`,
      });
      expect(capabilities.json().available).toBe(false);
      capabilities = await app.inject({
        method: "GET",
        url: `${PREFIX}/capabilities`,
      });
      expect(capabilities.json().available).toBe(true);

      const created = await app.inject({ method: "POST", url: `${PREFIX}/` });
      expect(created.statusCode).toBe(201);
      expect(hashKey).toHaveBeenCalledTimes(3);
    });

    it("shares one in-flight resolution attempt between concurrent requests", async () => {
      await app!.close();
      let release: ((key: string) => void) | undefined;
      const hashKey = jest.fn(
        () =>
          new Promise<string>((resolve) => {
            release = resolve;
          }),
      );
      app = await createApp({ hashKey });
      const first = app.inject({
        method: "GET",
        url: `${PREFIX}/capabilities`,
      });
      const second = app.inject({
        method: "GET",
        url: `${PREFIX}/capabilities`,
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(hashKey).toHaveBeenCalledTimes(1);
      release!("shared-key");
      const [firstResponse, secondResponse] = await Promise.all([first, second]);
      expect(firstResponse.json().available).toBe(true);
      expect(secondResponse.json().available).toBe(true);
      expect(hashKey).toHaveBeenCalledTimes(1);
    });
  });

  describe("store availability", () => {
    it("probes store availability once after a successful check", async () => {
      await app!.close();
      const inner = createLoginCodesStoreCommonUtils();
      const available = jest.fn(() => inner.available());
      const store = { ...inner, available } as typeof inner;
      app = await createApp({ store });
      for (let index = 0; index < 2; index += 1) {
        const capabilities = await app.inject({
          method: "GET",
          url: `${PREFIX}/capabilities`,
        });
        expect(capabilities.json().available).toBe(true);
      }
      for (let index = 0; index < 2; index += 1) {
        const created = await app.inject({
          method: "POST",
          url: `${PREFIX}/`,
        });
        expect(created.statusCode).toBe(201);
      }
      await app.inject({
        method: "POST",
        url: `${PREFIX}/poll`,
        payload: { requestToken: "unknown" },
      });
      expect(available).toHaveBeenCalledTimes(1);
    });
  });

  describe("create", () => {
    it("returns a request token and a base20 code, storing only hashes", async () => {
      const response = await app!.inject({
        method: "POST",
        url: `${PREFIX}/`,
        headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/120.0" },
      });
      expect(response.statusCode).toBe(201);
      const body = response.json() as Json;
      expect(body.requestToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(body.code).toHaveLength(8);
      for (const char of body.code as string) {
        expect(LOGIN_CODE_ALPHABET).toContain(char);
      }
      expect(body.codeExpiresAt).toBe(
        new Date(BASE_MS + 30_000).toISOString(),
      );
      expect(body.expiresAt).toBe(new Date(BASE_MS + 300_000).toISOString());
      expect(body.serverTime).toBe(new Date(BASE_MS).toISOString());
      expectNoStore(response.headers);

      const store = createLoginCodesStoreCommonUtils();
      const record = await store.getByRequestTokenHash(
        LoginCodeHashRequestToken(body.requestToken as string),
      );
      expect(record).not.toBeNull();
      expect(record!.codeHash).not.toBe(body.code);
      expect(record!.codeHash).toMatch(/^[0-9a-f]{64}$/);
      expect(record!.requestUserAgent).toBe(
        "Mozilla/5.0 (Macintosh) Chrome/120.0",
      );
      expect(record!.status).toBe("pending");
      expect(record!.attempts).toBe(0);
    });

    it("truncates a huge user agent instead of rejecting the request", async () => {
      const body = await createRequest(app!, LONG_USER_AGENT);
      const store = createLoginCodesStoreCommonUtils();
      const record = await store.getByRequestTokenHash(
        LoginCodeHashRequestToken(body.requestToken as string),
      );
      expect(record!.requestUserAgent).toHaveLength(512);
    });

    it("enforces the global pending cap", async () => {
      await app!.close();
      app = await createApp({ maxPending: 1 });
      await createRequest(app);
      const throttled = await app.inject({ method: "POST", url: `${PREFIX}/` });
      expect(throttled.statusCode).toBe(429);
      expect(throttled.json().code).toBe("RATE_LIMITED");
      expect(throttled.json().error).toBe("Too Many Requests");
    });

    it("does not count expired pending rows toward the pending cap", async () => {
      await app!.close();
      app = await createApp({ maxPending: 1 });
      await createRequest(app);
      currentNow += 300_000;
      const second = await app.inject({ method: "POST", url: `${PREFIX}/` });
      expect(second.statusCode).toBe(201);
    });

    it("throttles lazy cleanup to once per interval", async () => {
      await app!.close();
      const inner = createLoginCodesStoreCommonUtils();
      const cleanup = jest.fn(
        (input: { olderThan: string; limit: number }) => inner.cleanup(input),
      );
      const store = { ...inner, cleanup } as typeof inner;
      app = await createApp({ store });
      await createRequest(app);
      expect(cleanup).toHaveBeenCalledTimes(1);
      currentNow += 30_000;
      await createRequest(app);
      expect(cleanup).toHaveBeenCalledTimes(1);
      currentNow += 30_001;
      await createRequest(app);
      expect(cleanup).toHaveBeenCalledTimes(2);
    });
  });

  describe("poll", () => {
    it("returns pending without a code before the rotation window", async () => {
      const created = await createRequest(app!);
      const body = await poll(app!, created.requestToken as string);
      expect(body._statusCode).toBe(200);
      expect(body.status).toBe("pending");
      expect(body.code).toBeUndefined();
      expect(body.codeExpiresAt).toBe(created.codeExpiresAt);
      expect(body.expiresAt).toBe(created.expiresAt);
      expect(body.serverTime).toBe(new Date(BASE_MS).toISOString());
    });

    it("rotates after the window and accepts the previous code during grace", async () => {
      const created = await createRequest(app!);
      currentNow += 30_000;
      const rotated = await poll(app!, created.requestToken as string);
      expect(rotated.status).toBe("pending");
      expect(rotated.code).toHaveLength(8);
      expect(rotated.code).not.toBe(created.code);

      currentNow += 1_000;
      const gracePreview = await preview(
        app!,
        ` ${(created.code as string).slice(0, 4).toLowerCase()}-${(created.code as string)
          .slice(4)
          .toLowerCase()} `,
      );
      expect(gracePreview._statusCode).toBe(200);
      expect(gracePreview.deviceLabel).toBe("Unknown device");

      const currentPreview = await preview(app!, rotated.code as string);
      expect(currentPreview._statusCode).toBe(200);

      currentNow += 61_000;
      const expiredPrevious = await preview(app!, created.code as string);
      expect(expiredPrevious._statusCode).toBe(400);
      expect(expiredPrevious.code).toBe("INVALID_CODE");

      const stillCurrent = await preview(app!, rotated.code as string);
      expect(stillCurrent._statusCode).toBe(200);
    });

    it("clamps configured grace to the rotation interval", async () => {
      await app!.close();
      app = await createApp({ rotationSeconds: 10, graceSeconds: 60 });
      const capabilities = await app.inject({
        method: "GET",
        url: `${PREFIX}/capabilities`,
      });
      expect(capabilities.json().rotationSeconds).toBe(10);
      expect(capabilities.json().graceSeconds).toBe(10);

      const created = await createRequest(app);
      expect(created.codeExpiresAt).toBe(
        new Date(BASE_MS + 10_000).toISOString(),
      );
      currentNow += 10_000;
      const rotated = await poll(app, created.requestToken as string);
      expect(rotated.code).toHaveLength(8);
      currentNow = BASE_MS + 19_999;
      expect((await preview(app, created.code as string))._statusCode).toBe(
        200,
      );
      currentNow = BASE_MS + 20_000;
      expect((await preview(app, created.code as string))._statusCode).toBe(
        400,
      );
    });

    it("honours refreshCode only after the minimum rotation interval", async () => {
      const created = await createRequest(app!);
      currentNow += 3_000;
      const early = await poll(app!, created.requestToken as string, true);
      expect(early.code).toBeUndefined();

      currentNow += 3_000;
      const refreshed = await poll(app!, created.requestToken as string, true);
      expect(refreshed.code).toHaveLength(8);
      expect(refreshed.code).not.toBe(created.code);
    });

    it("expires a request past its TTL", async () => {
      const created = await createRequest(app!);
      currentNow += 300_000;
      const body = await poll(app!, created.requestToken as string);
      expect(body.status).toBe("expired");
      expect(body.expiresAt).toBe(created.expiresAt);
      expect(events.map((event) => event.type)).toContain("login_code_failed");
      expect(events.find((event) => event.type === "login_code_failed")?.reason).toBe(
        "expired",
      );

      const late = await approve(app!, created.code as string);
      expect(late._statusCode).toBe(400);
      expect(late.code).toBe("INVALID_CODE");
    });

    it("rejects unknown request tokens and malformed bodies", async () => {
      const unknown = await poll(app!, "not-a-token");
      expect(unknown._statusCode).toBe(400);
      expect(unknown.code).toBe("INVALID_CODE");

      const missing = await app!.inject({
        method: "POST",
        url: `${PREFIX}/poll`,
        payload: {},
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().code).toBe("INVALID_CODE");
    });
  });

  describe("preview and approve", () => {
    it("previews the requesting device without revealing the code", async () => {
      const created = await createRequest(
        app!,
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36",
      );
      const body = await preview(app!, created.code as string);
      expect(body._statusCode).toBe(200);
      expect(body.deviceLabel).toBe("Chrome on Windows");
      expect(body.userAgent).toBe(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36",
      );
      expect(body.userName).toBe("Ada Lovelace");
      expect(body.createdAt).toBe(new Date(BASE_MS).toISOString());
      expect(body.expiresAt).toBe(created.expiresAt);
      expect(body.code).toBeUndefined();
    });

    it("approves and redeems the session exactly once", async () => {
      const created = await createRequest(app!);
      const approved = await approve(app!, created.code as string);
      expect(approved._statusCode).toBe(200);
      expect(approved.approved).toBe(true);
      expect(approved.serverTime).toBe(new Date(BASE_MS).toISOString());

      const redeemed = await poll(app!, created.requestToken as string);
      expect(redeemed._statusCode).toBe(200);
      expect(redeemed.status).toBe("approved");
      expect(redeemed.token).toBe("session-for-user-1");
      expect(redeemed.user).toEqual({ id: "user-1", name: "Ada Lovelace" });

      const second = await poll(app!, created.requestToken as string);
      expect(second._statusCode).toBe(409);
      expect(second.code).toBe("ALREADY_USED");
      expect(second.error).toBe("Already Used");

      expect(events.map((event) => event.type)).toEqual([
        "login_code_approved",
        "login_code_consumed",
      ]);
      for (const event of events) {
        expect(event.requestId).toBeTruthy();
        expect(JSON.stringify(event)).not.toContain(created.code as string);
        expect(JSON.stringify(event)).not.toContain(
          created.requestToken as string,
        );
      }
    });

    it("rejects API tokens and unauthenticated approvals", async () => {
      await app!.close();
      app = await createApp({
        getApprovingUser: async () => ({
          ...APPROVER,
          isApiToken: true,
        }),
      });
      let response = await preview(app, "BCDFGHJK");
      expect(response._statusCode).toBe(403);
      expect(response.code).toBe("FORBIDDEN");
      expect(response.error).toBe("Session Token Required");

      await app.close();
      app = await createApp({ getApprovingUser: async () => null });
      response = await approve(app, "BCDFGHJK");
      expect(response._statusCode).toBe(401);
      expect(response.code).toBe("UNAUTHENTICATED");
      expect(response.error).toBe("Authentication Required");
    });

    it("rejects wrong and malformed codes", async () => {
      const created = await createRequest(app!);
      for (const code of ["BCDFGHJL", "nope", undefined]) {
        const response = await preview(app!, code);
        expect(response._statusCode).toBe(400);
        expect(response.code).toBe("INVALID_CODE");
        expect(response.error).toBe("Invalid Code");
      }
      const wrongCode = created.code === "BCDFGHJL" ? "BCDFGHJK" : "BCDFGHJL";
      const wrongApprove = await approve(app!, wrongCode);
      expect(wrongApprove._statusCode).toBe(400);
    });

    it("requires the configured password and counts wrong passwords as attempts", async () => {
      await app!.close();
      app = await createApp({
        approveRequiresPassword: true,
        maxAttempts: 2,
      });
      const created = await createRequest(app);

      const missing = await approve(app, created.code as string);
      expect(missing._statusCode).toBe(400);
      expect(missing.code).toBe("PASSWORD_REQUIRED");
      expect(missing.error).toBe("Password Required");
      // A missing password must not consume an attempt.
      expect((await poll(app, created.requestToken as string)).status).toBe(
        "pending",
      );

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const wrong = await approve(app, created.code as string, "wrong");
        expect(wrong._statusCode).toBe(400);
        expect(wrong.code).toBe("INVALID_CODE");
      }
      // The second failure exhausts the cap; the next attempt locks it.
      expect((await poll(app, created.requestToken as string)).status).toBe(
        "pending",
      );
      const exhausted = await approve(app, created.code as string, "wrong");
      expect(exhausted._statusCode).toBe(400);
      expect((await poll(app, created.requestToken as string)).status).toBe(
        "failed",
      );
      expect(
        events.find((event) => event.reason === "attempts_exceeded"),
      ).toBeDefined();

      const locked = await approve(app, created.code as string, "good");
      expect(locked._statusCode).toBe(400);
    });

    it("approves with the correct password", async () => {
      await app!.close();
      app = await createApp({ approveRequiresPassword: true });
      const created = await createRequest(app);
      const approved = await approve(app, created.code as string, "good");
      expect(approved._statusCode).toBe(200);
      const redeemed = await poll(app, created.requestToken as string);
      expect(redeemed.token).toBe("session-for-user-1");
    });

    it("fails closed when the approver was deleted before redemption", async () => {
      const created = await createRequest(app!);
      expect((await approve(app!, created.code as string))._statusCode).toBe(
        200,
      );
      approverExists = false;
      const body = await poll(app!, created.requestToken as string);
      expect(body._statusCode).toBe(200);
      expect(body.status).toBe("failed");
      expect(body.token).toBeUndefined();
      expect(
        events.find((event) => event.reason === "approver_missing"),
      ).toBeDefined();
    });

    it("never caches success or error responses", async () => {
      const created = await createRequest(app!);
      const responses = [
        await app!.inject({ method: "GET", url: `${PREFIX}/capabilities` }),
        await app!.inject({ method: "POST", url: `${PREFIX}/` }),
        await app!.inject({
          method: "POST",
          url: `${PREFIX}/poll`,
          payload: { requestToken: created.requestToken },
        }),
        await app!.inject({
          method: "POST",
          url: `${PREFIX}/preview`,
          payload: { code: created.code },
        }),
        await app!.inject({
          method: "POST",
          url: `${PREFIX}/approve`,
          payload: { code: created.code },
        }),
        await app!.inject({
          method: "POST",
          url: `${PREFIX}/approve`,
          payload: { code: "BCDFGHJL" },
        }),
      ];
      for (const response of responses) {
        expectNoStore(response.headers);
        expect((response.json() as Json).serverTime).toBe(
          new Date(BASE_MS).toISOString(),
        );
      }
    });
  });

  describe("cancel", () => {
    it("cancels idempotently and blocks later approval", async () => {
      const created = await createRequest(app!);
      const first = await cancel(app!, created.requestToken as string);
      expect(first._statusCode).toBe(200);
      expect(first.status).toBe("cancelled");
      const second = await cancel(app!, created.requestToken as string);
      expect(second._statusCode).toBe(200);
      expect(second.status).toBe("cancelled");

      expect((await poll(app!, created.requestToken as string)).status).toBe(
        "cancelled",
      );
      const late = await approve(app!, created.code as string);
      expect(late._statusCode).toBe(400);
      expect(late.code).toBe("INVALID_CODE");
    });

    it("refuses to cancel an approved or consumed request", async () => {
      const created = await createRequest(app!);
      await approve(app!, created.code as string);
      const approvedCancel = await cancel(app!, created.requestToken as string);
      expect(approvedCancel._statusCode).toBe(409);
      expect(approvedCancel.code).toBe("ALREADY_USED");

      await poll(app!, created.requestToken as string);
      const consumedCancel = await cancel(app!, created.requestToken as string);
      expect(consumedCancel._statusCode).toBe(409);
    });

    it("expires a pending request past its TTL instead of cancelling it", async () => {
      const created = await createRequest(app!);
      currentNow += 300_000;
      const response = await cancel(app!, created.requestToken as string);
      expect(response._statusCode).toBe(200);
      expect(response.status).toBe("expired");
      expect(response.expiresAt).toBe(created.expiresAt);
      expect(response.serverTime).toBe(new Date(currentNow).toISOString());
      expect(
        events.filter((event) => event.type === "login_code_cancelled"),
      ).toHaveLength(0);
      expect(
        events.find(
          (event) =>
            event.type === "login_code_failed" && event.reason === "expired",
        ),
      ).toBeDefined();

      const store = createLoginCodesStoreCommonUtils();
      const row = await store.getByRequestTokenHash(
        LoginCodeHashRequestToken(created.requestToken as string),
      );
      expect(row!.status).toBe("expired");
    });

    it("expires an approved request past its TTL instead of cancelling it", async () => {
      const created = await createRequest(app!);
      expect((await approve(app!, created.code as string))._statusCode).toBe(
        200,
      );
      events = [];
      currentNow += 300_000;
      const response = await cancel(app!, created.requestToken as string);
      expect(response._statusCode).toBe(200);
      expect(response.status).toBe("expired");
      expect(response.expiresAt).toBe(created.expiresAt);
      expect(
        events.find(
          (event) =>
            event.type === "login_code_failed" && event.reason === "expired",
        ),
      ).toBeDefined();
      expect(
        events.filter((event) => event.type === "login_code_cancelled"),
      ).toHaveLength(0);

      const store = createLoginCodesStoreCommonUtils();
      const row = await store.getByRequestTokenHash(
        LoginCodeHashRequestToken(created.requestToken as string),
      );
      expect(row!.status).toBe("expired");
    });

    it("still answers 409 for a consumed request after its TTL", async () => {
      const created = await createRequest(app!);
      await approve(app!, created.code as string);
      await poll(app!, created.requestToken as string);
      currentNow += 300_000;
      const response = await cancel(app!, created.requestToken as string);
      expect(response._statusCode).toBe(409);
      expect(response.code).toBe("ALREADY_USED");
    });

    it("rejects unknown tokens and malformed bodies", async () => {
      const unknown = await cancel(app!, "not-a-token");
      expect(unknown._statusCode).toBe(400);
      expect(unknown.code).toBe("INVALID_CODE");
      const missing = await cancel(app!, undefined);
      expect(missing._statusCode).toBe(400);
    });
  });

  describe("attempt cap", () => {
    it("locks preview after the configured number of wrong codes", async () => {
      await app!.close();
      app = await createApp({
        maxAttempts: 2,
        approveRequiresPassword: true,
      });
      const created = await createRequest(app);
      // The password gate does not consume attempts, so preview drives them.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await preview(app, created.code as string);
        if (attempt < 2) {
          expect(response._statusCode).toBe(200);
        } else {
          expect(response._statusCode).toBe(400);
        }
      }
      expect((await poll(app, created.requestToken as string)).status).toBe(
        "failed",
      );
    });
  });

  describe("default password step-up", () => {
    let goodHash: string;

    beforeAll(async () => {
      goodHash = await bcrypt.hash("good", 4);
    });

    async function insertStoredHash(hash: string | null): Promise<void> {
      await DbUtilsExecSQL(
        undefined,
        'INSERT INTO users ("id", "name", "passwordEncrypted", "role", "scopes", "tokenVersion") VALUES (?, ?, ?, ?, ?, ?)',
        [APPROVER.id, APPROVER.name, hash, "user", "[]", 0],
      );
    }

    async function updateStoredHash(hash: string | null): Promise<void> {
      await DbUtilsExecSQL(
        undefined,
        'UPDATE users SET "passwordEncrypted" = ? WHERE "id" = ?',
        [hash, APPROVER.id],
      );
    }

    function defaultStepUpApp(
      overrides: Partial<LoginCodesRoutesOptions> = {},
    ): Promise<FastifyInstance> {
      return createApp({
        verifyPassword: undefined,
        getUserById: undefined,
        approveRequiresPassword: true,
        ...overrides,
      });
    }

    it("approves with the correct password using the default hooks", async () => {
      await insertStoredHash(goodHash);
      await app!.close();
      app = await defaultStepUpApp();
      const created = await createRequest(app);

      const approved = await approve(app, created.code as string, "good");
      expect(approved._statusCode).toBe(200);
      expect(approved.approved).toBe(true);

      const redeemed = await poll(app, created.requestToken as string);
      expect(redeemed.status).toBe("approved");
      expect(redeemed.token).toBe("session-for-user-1");
    });

    it("answers INVALID_CODE for a wrong password and consumes one attempt per call", async () => {
      await insertStoredHash(goodHash);
      await app!.close();
      app = await defaultStepUpApp({ maxAttempts: 2 });
      const created = await createRequest(app);
      const store = createLoginCodesStoreCommonUtils();
      const row = () =>
        store.getByRequestTokenHash(
          LoginCodeHashRequestToken(created.requestToken as string),
        );

      const first = await approve(app, created.code as string, "wrong");
      expect(first._statusCode).toBe(400);
      expect(first.code).toBe("INVALID_CODE");
      expect(first.error).toBe("Invalid Code");
      expect((await row())!.attempts).toBe(1);
      expect((await poll(app, created.requestToken as string)).status).toBe(
        "pending",
      );

      const second = await approve(app, created.code as string, "wrong");
      expect(second._statusCode).toBe(400);
      expect(second.code).toBe("INVALID_CODE");
      expect((await row())!.attempts).toBe(2);

      const exhausted = await approve(app, created.code as string, "good");
      expect(exhausted._statusCode).toBe(400);
      expect(exhausted.code).toBe("INVALID_CODE");
      expect((await poll(app, created.requestToken as string)).status).toBe(
        "failed",
      );
      expect(
        events.find((event) => event.reason === "attempts_exceeded"),
      ).toBeDefined();
    });

    it("still approves a correct password after a wrong attempt below the cap", async () => {
      await insertStoredHash(goodHash);
      await app!.close();
      app = await defaultStepUpApp({ maxAttempts: 3 });
      const created = await createRequest(app);

      const wrong = await approve(app, created.code as string, "wrong");
      expect(wrong._statusCode).toBe(400);
      expect(wrong.code).toBe("INVALID_CODE");

      const approved = await approve(app, created.code as string, "good");
      expect(approved._statusCode).toBe(200);
      expect(approved.approved).toBe(true);
      const store = createLoginCodesStoreCommonUtils();
      const row = await store.getByRequestTokenHash(
        LoginCodeHashRequestToken(created.requestToken as string),
      );
      expect(row!.attempts).toBe(2);
      expect(row!.status).toBe("approved");
    });

    it("answers INVALID_CODE when the stored hash is missing", async () => {
      await insertStoredHash(null);
      await app!.close();
      app = await defaultStepUpApp();
      let created = await createRequest(app);
      let response = await approve(app, created.code as string, "good");
      expect(response._statusCode).toBe(400);
      expect(response.code).toBe("INVALID_CODE");
      expect((await poll(app, created.requestToken as string)).status).toBe(
        "pending",
      );

      await updateStoredHash("");
      created = await createRequest(app);
      response = await approve(app, created.code as string, "good");
      expect(response._statusCode).toBe(400);
      expect(response.code).toBe("INVALID_CODE");
    });

    it("answers INVALID_CODE when the stored hash is invalid", async () => {
      await insertStoredHash("not-a-bcrypt-hash");
      await app!.close();
      app = await defaultStepUpApp();
      const created = await createRequest(app);

      const response = await approve(app, created.code as string, "good");
      expect(response._statusCode).toBe(400);
      expect(response.code).toBe("INVALID_CODE");
      expect((await poll(app, created.requestToken as string)).status).toBe(
        "pending",
      );
    });

    it("fails closed when the user row or its hash cannot be found", async () => {
      await app!.close();
      app = await defaultStepUpApp({ getUserById: async () => null });
      let created = await createRequest(app);
      let response = await approve(app, created.code as string, "good");
      expect(response._statusCode).toBe(400);
      expect(response.code).toBe("INVALID_CODE");

      await app.close();
      app = await defaultStepUpApp({
        getUserById: async () => ({ id: APPROVER.id, name: APPROVER.name }),
      });
      created = await createRequest(app);
      response = await approve(app, created.code as string, "good");
      expect(response._statusCode).toBe(400);
      expect(response.code).toBe("INVALID_CODE");

      await app.close();
      app = await defaultStepUpApp({
        getUserById: async () => {
          throw new Error("lookup failed");
        },
      });
      created = await createRequest(app);
      response = await approve(app, created.code as string, "good");
      expect(response._statusCode).toBe(400);
      expect(response.code).toBe("INVALID_CODE");
    });

    it("uses a hash already carried by the approver without calling getUserById", async () => {
      await app!.close();
      const getUserById = jest.fn(async () => null);
      app = await defaultStepUpApp({
        getApprovingUser: async () => ({
          ...APPROVER,
          passwordEncrypted: goodHash,
        }),
        getUserById,
      });
      const created = await createRequest(app);
      const response = await approve(app, created.code as string, "good");
      expect(response._statusCode).toBe(200);
      expect(response.approved).toBe(true);
      expect(getUserById).not.toHaveBeenCalled();
    });

    it("keeps passing the approver object unchanged to a custom verifyPassword", async () => {
      await app!.close();
      const verifyPassword = jest.fn(
        async (_user: unknown, password: string) => password === "good",
      );
      app = await defaultStepUpApp({ verifyPassword });
      const created = await createRequest(app);
      const response = await approve(app, created.code as string, "good");
      expect(response._statusCode).toBe(200);
      expect(verifyPassword).toHaveBeenCalledWith(
        { id: APPROVER.id, name: APPROVER.name },
        "good",
      );
      expect(verifyPassword.mock.calls[0][0]).not.toHaveProperty(
        "passwordEncrypted",
      );
    });
  });
});

describe("LoginCodesRoutes over a real socket", () => {
  let logLines: string[];
  let baseUrl: string;

  // An async onSend reproduces the app's AuthRenewSession hook: the reply is
  // not ended when the handler resolves, which is the condition that used to
  // trigger a second send (ERR_HTTP_HEADERS_SENT).
  const asyncOnSend = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve));
  };

  function startApp(
    overrides: Partial<LoginCodesRoutesOptions> = {},
  ): Promise<FastifyInstance> {
    const stream = {
      write: (line: string): boolean => {
        logLines.push(line);
        return true;
      },
    };
    return createApp(overrides, {
      logger: { level: "warn", stream },
      onSend: asyncOnSend,
    });
  }

  async function listen(instance: FastifyInstance): Promise<void> {
    baseUrl = await instance.listen({ port: 0, host: "127.0.0.1" });
  }

  async function post(pathname: string, payload: unknown): Promise<Response> {
    return fetch(`${baseUrl}${PREFIX}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  function expectNoDoubleSend(): void {
    expect(logLines.join("\n")).not.toMatch(
      /already sent|ERR_HTTP_HEADERS_SENT/,
    );
  }

  beforeEach(async () => {
    currentNow = BASE_MS;
    approverExists = true;
    events = [];
    logLines = [];
    await initDb();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    closeCurrentDb();
  });

  it("sends the 401 exactly once for preview and approve", async () => {
    approverExists = false;
    app = await startApp();
    await listen(app);

    const previewResponse = await post("/preview", { code: "BCDFGHJK" });
    expect(previewResponse.status).toBe(401);
    expect(await previewResponse.json()).toMatchObject({
      code: "UNAUTHENTICATED",
      error: "Authentication Required",
    });

    const approveResponse = await post("/approve", { code: "BCDFGHJK" });
    expect(approveResponse.status).toBe(401);
    expect(await approveResponse.json()).toMatchObject({
      code: "UNAUTHENTICATED",
    });

    expectNoDoubleSend();
  });

  it("sends the 403 exactly once for preview and approve", async () => {
    app = await startApp({
      getApprovingUser: async () => ({
        ...APPROVER,
        isApiToken: true,
      }),
    });
    await listen(app);

    const previewResponse = await post("/preview", { code: "BCDFGHJK" });
    expect(previewResponse.status).toBe(403);
    expect(await previewResponse.json()).toMatchObject({ code: "FORBIDDEN" });

    const approveResponse = await post("/approve", { code: "BCDFGHJK" });
    expect(approveResponse.status).toBe(403);
    expect(await approveResponse.json()).toMatchObject({ code: "FORBIDDEN" });

    expectNoDoubleSend();
  });

  it("sends the 503 exactly once for create, poll and cancel", async () => {
    app = await startApp({ enabled: false });
    await listen(app);

    for (const pathname of ["/", "/poll", "/cancel"]) {
      const response = await post(pathname, { requestToken: "token" });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        code: "LOGIN_CODE_UNAVAILABLE",
      });
    }

    expectNoDoubleSend();
  });

  it("still returns the successful flows once", async () => {
    app = await startApp();
    await listen(app);

    const created = await post("/", {});
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as Json;

    const previewResponse = await post("/preview", { code: createdBody.code });
    expect(previewResponse.status).toBe(200);
    expect(((await previewResponse.json()) as Json).userName).toBe(
      APPROVER.name,
    );

    const approveResponse = await post("/approve", { code: createdBody.code });
    expect(approveResponse.status).toBe(200);

    const pollResponse = await post("/poll", {
      requestToken: createdBody.requestToken,
    });
    expect(pollResponse.status).toBe(200);
    expect(((await pollResponse.json()) as Json).status).toBe("approved");

    expectNoDoubleSend();
  });
});

describe("LoginCodesRoutes without the migration", () => {
  beforeEach(async () => {
    await initDb(false);
    app = await createApp();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    closeCurrentDb();
  });

  it("answers 503 instead of crashing when the table is missing", async () => {
    const capabilities = await app!.inject({
      method: "GET",
      url: `${PREFIX}/capabilities`,
    });
    expect(capabilities.statusCode).toBe(200);
    expect(capabilities.json().enabled).toBe(true);
    expect(capabilities.json().available).toBe(false);

    const created = await app!.inject({ method: "POST", url: `${PREFIX}/` });
    expect(created.statusCode).toBe(503);
    expect(created.json().code).toBe("LOGIN_CODE_UNAVAILABLE");
  });
});
