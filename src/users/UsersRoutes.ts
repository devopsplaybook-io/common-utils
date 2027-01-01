import { createHash, randomBytes } from "crypto";
import { OTelRequestSpan } from "@devopsplaybook.io/otel-utils-fastify";
import rateLimit, {
  FastifyRateLimitStoreCtor,
} from "@fastify/rate-limit";
import { FastifyInstance, FastifyRequest, RequestGenericInterface } from "fastify";
import {
  AUTH_ERROR_CODE_FORBIDDEN,
  AUTH_ERROR_CODE_INVALID_CREDENTIALS,
  AUTH_ERROR_CODE_UNAUTHENTICATED,
  AuthGenerateJWT,
  AuthGetApiTokensMaxPerUser,
  AuthGetApiTokensRevokeOnPasswordChange,
  AuthGetConfig,
  AuthGetLiveUser,
  AuthGetRateLimitLoginIpMax,
  AuthGetRateLimitLoginMax,
  AuthGetRateLimitRefreshMax,
  AuthGetRateLimitStatusMax,
  AuthGetRateLimitWindowSeconds,
  AuthGetUserSession,
  AuthJwtRevocationEnabled,
  AuthMustBeAdmin,
  AuthSessionExpired,
} from "./Auth";
import { DbUtilsWithLock } from "../DbUtils";
import { AuthAuditEmit } from "./AuthAudit";
import { User } from "./User";
import { UserApiToken } from "./UserApiToken";
import {
  UserPasswordCheckPassword,
  UserPasswordCheckPasswordDummy,
  UserPasswordSetPassword,
  UserPasswordValidate,
} from "./UserPassword";
import {
  UsersApiTokensDataAddIfBelowCap,
  UsersApiTokensDataDelete,
  UsersApiTokensDataDeleteByUser,
  UsersApiTokensDataGet,
  UsersApiTokensDataListByUser,
  UsersApiTokensDataSupportsOptionalColumns,
} from "./UsersApiTokensData";
import {
  UsersDataAdd,
  UsersDataAddIfEmpty,
  UsersDataBumpTokenVersion,
  UsersDataCount,
  UsersDataDeleteWithTokens,
  UsersDataDemoteAdminIfNotLast,
  UsersDataGet,
  UsersDataGetByName,
  UsersDataList,
  UsersDataUpdatePassword,
  UsersDataUpdateUser,
  isUniqueViolationError,
} from "./UsersData";
import { LoginCodesOptionsFromConfig } from "./LoginCodes";
import {
  LoginCodesRoutes,
  LoginCodesRoutesOptions,
} from "./LoginCodesRoutes";
import { createLoginCodesStoreCommonUtils } from "./LoginCodesStoreCommonUtils";

/** Maximum accepted API token name length. */
const API_TOKEN_NAME_MAX_LENGTH = 255;
/** Maximum accepted user name length. */
const USER_NAME_MAX_LENGTH = 64;
/**
 * ASCII alphanumerics with inner `.`/`_`/`-`; the first and last characters
 * must be alphanumeric. Keeps names safe to log, embed in audit events and
 * use as a database key without escaping.
 */
const USER_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
/** Default page size of `GET /` and the largest accepted `limit`. */
const USERS_LIST_DEFAULT_LIMIT = 100;
const USERS_LIST_MAX_LIMIT = 1000;

function isMissing(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** Validate a `{ name, password }` body; returns an error message or `null`. */
function validateCredentialsBody(body: Record<string, unknown>): string | null {
  if (isMissing(body.name)) {
    return "Missing: Name";
  }
  if (typeof body.name !== "string") {
    return "Invalid: Name";
  }
  // Normalize at the request boundary so login, creation, uniqueness checks,
  // audit events and rate-limit lookups all see the same name.
  const name = body.name.trim();
  if (name === "") {
    return "Missing: Name";
  }
  if (name.length > USER_NAME_MAX_LENGTH) {
    return `Name Too Long (maximum ${USER_NAME_MAX_LENGTH} characters)`;
  }
  if (!USER_NAME_PATTERN.test(name)) {
    return "Invalid: Name";
  }
  body.name = name;
  if (isMissing(body.password)) {
    return "Missing: Password";
  }
  if (typeof body.password !== "string") {
    return "Invalid: Password";
  }
  return null;
}

/** Validate an API token creation body, trimming `name` in place. */
function validateApiTokenName(body: Record<string, unknown>): string | null {
  if (isMissing(body.name)) {
    return "Missing: Name";
  }
  if (typeof body.name !== "string") {
    return "Invalid: Name";
  }
  const name = body.name.trim();
  if (name === "") {
    return "Missing: Name";
  }
  if (name.length > API_TOKEN_NAME_MAX_LENGTH) {
    return `Name Too Long (max ${API_TOKEN_NAME_MAX_LENGTH} characters)`;
  }
  body.name = name;
  return null;
}

/** Validate the user-creation body; returns an error message or `null`. */
function validateCreateBody(body: Record<string, unknown>): string | null {
  const credentialsError = validateCredentialsBody(body);
  if (credentialsError) {
    return credentialsError;
  }
  if (
    body.role !== undefined &&
    body.role !== "admin" &&
    body.role !== "user"
  ) {
    return "Invalid: role";
  }
  if (body.scopes !== undefined) {
    if (
      !Array.isArray(body.scopes) ||
      body.scopes.some((scope) => typeof scope !== "string")
    ) {
      return "Invalid: scopes";
    }
  }
  return null;
}

/** Build a user from an already validated body. */
function buildNewUser(body: Record<string, unknown>, isFirstUser: boolean): User {
  const newUser = new User();
  newUser.name = body.name as string;
  if (isFirstUser) {
    // First user is always admin
    newUser.role = "admin";
    newUser.scopes = [...User.ALL_SCOPES];
  } else {
    newUser.role = body.role === "admin" ? "admin" : "user";
    if (Array.isArray(body.scopes)) {
      newUser.scopes = (body.scopes as string[]).filter((scope) =>
        User.ALL_SCOPES.includes(scope),
      );
    }
  }
  return newUser;
}

/** Parse an optional non-negative integer query parameter. */
function parseNonNegativeInt(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const candidate = typeof value === "string" ? value.trim() : value;
  if (candidate === "") {
    return undefined;
  }
  const parsed = Number(candidate);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return undefined;
  }
  return parsed;
}

/** Whether a query parameter carries a value (absent for missing/blank input). */
function hasQueryParam(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  return typeof value !== "string" || value.trim() !== "";
}

/** Credential-bearing responses must never be cached by browsers or proxies. */
function setNoStoreHeaders(res: any): void {
  res
    .header("cache-control", "no-store")
    .header("pragma", "no-cache")
    .header("vary", "Authorization");
}

/** 401 with the stable unauthenticated code (session expired or logged out). */
function sendUnauthenticated(res: any): any {
  return res.status(401).send({
    error: "Authentication Required",
    code: AUTH_ERROR_CODE_UNAUTHENTICATED,
  });
}

/** Single 429 body shared by every rate limiter. */
function rateLimitErrorResponse(
  _req: FastifyRequest,
  context: { after: string; statusCode: number },
) {
  return {
    statusCode: context.statusCode,
    error: "Too Many Requests",
    code: "RATE_LIMITED",
    message: `Rate limit exceeded, retry in ${context.after}`,
  };
}

/**
 * Options accepted by {@link UsersRoutes.getRoutes}.
 *
 * `rateLimitStore` injects a shared `@fastify/rate-limit` store constructor
 * (for example a Redis-backed store) so the per-route limits apply across
 * replicas instead of per process. The default is the in-memory store.
 */
export interface UsersRoutesOptions {
  rateLimitStore?: FastifyRateLimitStoreCtor;
  /**
   * Cross-device "login with a code". When supplied - or when
   * `LOGIN_CODE_ENABLED` resolves to `true` - the login-code routes are
   * mounted under `loginCodes.prefix` (default `/login-codes`). Without it and
   * with the feature disabled they are not mounted at all.
   */
  loginCodes?: LoginCodesRoutesOptions;
}

/**
 * Standard user management routes shared across applications:
 * initialization status, login (session), user CRUD and password changes.
 *
 * Register on a fastify instance:
 * ```ts
 * fastify.register(new UsersRoutes().getRoutes, { prefix: "/api/users" });
 * // With a shared rate-limit store:
 * fastify.register(new UsersRoutes().getRoutes, {
 *   prefix: "/api/users",
 *   rateLimitStore: MyRedisStore,
 * });
 * ```
 */
export class UsersRoutes {
  //

  public async getRoutes(
    fastify: FastifyInstance,
    options: UsersRoutesOptions = {},
  ): Promise<void> {
    //
    // Per-route limits protect the credential endpoints below. The preHandler
    // hook makes the parsed login body available to the key generator.
    if (!fastify.hasDecorator("rateLimit")) {
      await fastify.register(rateLimit, {
        global: false,
        hook: "preHandler",
        store: options.rateLimitStore,
        errorResponseBuilder: rateLimitErrorResponse,
      });
    } else if (options.rateLimitStore) {
      // The host own the plugin registration (and therefore the store); an
      // injected store here would be silently ignored.
      throw new Error(
        "UsersRoutes: rateLimitStore cannot be set when @fastify/rate-limit is already registered; configure the store on the host registration instead",
      );
    }
    const loginMax = AuthGetRateLimitLoginMax();
    const loginIpMax = AuthGetRateLimitLoginIpMax();
    const refreshMax = AuthGetRateLimitRefreshMax();
    const statusMax = AuthGetRateLimitStatusMax();
    const rateLimitWindowMs = AuthGetRateLimitWindowSeconds() * 1000;

    fastify.get(
      "/status/initialization",
      statusMax > 0
        ? {
            config: {
              rateLimit: {
                max: statusMax,
                timeWindow: rateLimitWindowMs,
                keyGenerator: (req: FastifyRequest) => req.ip,
              },
            },
          }
        : {},
      async (req, res) => {
        // Boolean only (no user count): the bootstrap UI needs to know
        // whether initialization is required, nothing more.
        const count = await UsersDataCount(OTelRequestSpan(req));
        return res.status(200).send({ initialized: count > 0 });
      },
    );

    // ==================== SESSION (Login) ====================

    interface PostSession extends RequestGenericInterface {
      Body: {
        name: string;
        password: string;
      };
    }
    fastify.post<PostSession>(
      "/session",
      {
        ...(loginMax > 0
          ? {
              config: {
                rateLimit: {
                  max: loginMax,
                  timeWindow: rateLimitWindowMs,
                  keyGenerator: (req: FastifyRequest) => {
                    const body = (req.body ?? {}) as { name?: unknown };
                    return `${req.ip}:${String(body.name ?? "")
                      .trim()
                      .toLowerCase()
                      .slice(0, 255)}`;
                  },
                },
              },
            }
          : {}),
        ...(loginIpMax > 0
          ? {
              // Optional second, global per-IP limit: the per-username key
              // above lets an attacker rotate usernames from one address.
              preHandler: fastify.rateLimit({
                max: loginIpMax,
                timeWindow: rateLimitWindowMs,
                keyGenerator: (req: FastifyRequest) => req.ip,
                errorResponseBuilder: rateLimitErrorResponse,
              }),
            }
          : {}),
      },
      async (req, res) => {
        const body = (req.body ?? {}) as Record<string, unknown>;
        let user: User | null;
        // From token
        const userSession = await AuthGetUserSession(req);
        if (userSession.isAuthenticated) {
          // An API token is re-validated on every request: exchanging it for a
          // standalone JWT would bypass per-request revocation. Clients must
          // keep using the API token directly.
          if (userSession.credentialType === "api_token") {
            return res.status(403).send({
              error: "Session Token Required",
              code: AUTH_ERROR_CODE_FORBIDDEN,
            });
          }
          user = await AuthGetLiveUser(req);
          if (!user) {
            return sendUnauthenticated(res);
          }
          if (AuthSessionExpired(userSession)) {
            return sendUnauthenticated(res);
          }
          setNoStoreHeaders(res);
          AuthAuditEmit({
            action: "login_success",
            outcome: "success",
            reason: "existing_session",
            actorId: user.id,
            actorName: user.name,
            ip: req.ip,
          });
          return res.status(201).send({
            success: true,
            token: await AuthGenerateJWT(user, {
              sessionStartedAt:
                userSession.sessionStartedAt ?? userSession.issuedAt,
            }),
            user: user.toTransportJson(),
          });
        }

        // From User/Pass
        const validationError = validateCredentialsBody(body);
        if (validationError) {
          return res.status(400).send({ error: validationError });
        }
        user = await UsersDataGetByName(
          OTelRequestSpan(req),
          body.name as string,
        );
        if (!user) {
          // Compare against a dummy hash so an unknown user costs the same as
          // a wrong password (no account enumeration through response time).
          await UserPasswordCheckPasswordDummy(body.password);
          AuthAuditEmit({
            action: "login_failure",
            outcome: "failure",
            reason: "invalid_credentials",
            targetUserName: body.name as string,
            ip: req.ip,
          });
          return res.status(401).send({
            error: "Authentication Failed",
            code: AUTH_ERROR_CODE_INVALID_CREDENTIALS,
          });
        } else if (
          await UserPasswordCheckPassword(
            OTelRequestSpan(req),
            user,
            body.password as string,
          )
        ) {
          setNoStoreHeaders(res);
          AuthAuditEmit({
            action: "login_success",
            outcome: "success",
            actorId: user.id,
            actorName: user.name,
            ip: req.ip,
          });
          return res.status(201).send({
            success: true,
            token: await AuthGenerateJWT(user),
            user: user.toTransportJson(),
          });
        } else {
          AuthAuditEmit({
            action: "login_failure",
            outcome: "failure",
            reason: "invalid_credentials",
            targetUserId: user.id,
            targetUserName: user.name,
            ip: req.ip,
          });
          return res.status(401).send({
            error: "Authentication Failed",
            code: AUTH_ERROR_CODE_INVALID_CREDENTIALS,
          });
        }
      },
    );

    fastify.post(
      "/session/refresh",
      refreshMax > 0
        ? {
            config: {
              rateLimit: {
                max: refreshMax,
                timeWindow: rateLimitWindowMs,
                keyGenerator: (req: FastifyRequest) => req.ip,
              },
            },
          }
        : {},
      async (req, res) => {
        const user = await AuthGetLiveUser(req);
        if (!user) {
          return sendUnauthenticated(res);
        }
        const userSession = await AuthGetUserSession(req);
        if (userSession.credentialType === "api_token") {
          return res.status(403).send({
            error: "Session Token Required",
            code: AUTH_ERROR_CODE_FORBIDDEN,
          });
        }
        if (AuthSessionExpired(userSession)) {
          return sendUnauthenticated(res);
        }
        setNoStoreHeaders(res);
        return res.status(201).send({
          success: true,
          token: await AuthGenerateJWT(user, {
            sessionStartedAt:
              userSession.sessionStartedAt ?? userSession.issuedAt,
          }),
          user: user.toTransportJson(),
        });
      },
    );

    // ==================== LIST USERS (Admin only) ====================

    fastify.get("/", async (req, res) => {
      try {
        await AuthMustBeAdmin(req, res);
      } catch {
        return;
      }
      const query = (req.query ?? {}) as { limit?: string; offset?: string };
      const hasLimit = hasQueryParam(query.limit);
      const hasOffset = hasQueryParam(query.offset);
      const limit = parseNonNegativeInt(query.limit);
      const offset = parseNonNegativeInt(query.offset);
      if (hasLimit && limit === undefined) {
        return res.status(400).send({ error: "Invalid: limit" });
      }
      if (hasOffset && offset === undefined) {
        return res.status(400).send({ error: "Invalid: offset" });
      }
      if (offset !== undefined && limit === undefined) {
        return res.status(400).send({ error: "Invalid: offset (limit required)" });
      }
      if (limit !== undefined && limit > USERS_LIST_MAX_LIMIT) {
        return res
          .status(400)
          .send({ error: `Invalid: limit (maximum ${USERS_LIST_MAX_LIMIT})` });
      }
      const users = await UsersDataList(
        OTelRequestSpan(req),
        limit ?? USERS_LIST_DEFAULT_LIMIT,
        offset,
      );
      return res.status(200).send(users.map((u) => u.toTransportJson()));
    });

    // ==================== CREATE USER ====================

    interface PostUser extends RequestGenericInterface {
      Body: {
        name: string;
        password: string;
        role?: string;
        scopes?: string[];
      };
    }
    fastify.post<PostUser>("/", async (req, res) => {
      const context = OTelRequestSpan(req);
      const body = (req.body ?? {}) as Record<string, unknown>;

      const createUser = async (isFirstUser: boolean) => {
        const validationError = validateCreateBody(body);
        if (validationError) {
          return res.status(400).send({ error: validationError });
        }
        const passwordError = UserPasswordValidate(body.password);
        if (passwordError) {
          return res.status(400).send({ error: passwordError });
        }
        if (await UsersDataGetByName(context, body.name as string)) {
          return res.status(400).send({ error: "Username Already Exists" });
        }

        const newUser = buildNewUser(body, isFirstUser);
        await UserPasswordSetPassword(context, newUser, body.password as string);
        try {
          if (isFirstUser) {
            // The route already holds the `users_bootstrap` advisory lock, so
            // the insert must not take it again. When another request
            // bootstrapped first, this inserts nothing and the caller falls
            // back to the admin-authenticated path.
            if (
              !(await UsersDataAddIfEmpty(context, newUser, { lock: false }))
            ) {
              return null;
            }
          } else {
            await UsersDataAdd(context, newUser);
          }
        } catch (error) {
          // Uniqueness also holds when the pre-check races another request
          // (unique index on LOWER("name") – see README migration).
          if (isUniqueViolationError(error)) {
            return res.status(400).send({ error: "Username Already Exists" });
          }
          throw error;
        }
        const actor = isFirstUser ? null : await AuthGetLiveUser(req);
        AuthAuditEmit({
          action: "user_create",
          outcome: "success",
          reason: isFirstUser ? "bootstrap" : undefined,
          actorId: actor?.id,
          actorName: actor?.name,
          targetUserId: newUser.id,
          targetUserName: newUser.name,
          ip: req.ip,
        });
        return res.status(201).send({ user: newUser.toTransportJson() });
      };

      if ((await UsersDataCount(context)) > 0) {
        // If initialized, only admin can create users
        try {
          await AuthMustBeAdmin(req, res);
        } catch {
          return;
        }
        return createUser(false);
      }

      // Bootstrap: serialise the "no user yet → first admin" sequence across
      // replicas (advisory lock on Postgres; single writer on SQLite).
      return DbUtilsWithLock(
        "users_bootstrap",
        async () => {
          if ((await UsersDataCount(context)) === 0) {
            const firstUserResult = await createUser(true);
            if (firstUserResult !== null) {
              return firstUserResult;
            }
          }
          // Another replica bootstrapped first: require admin credentials.
          try {
            await AuthMustBeAdmin(req, res);
          } catch {
            return;
          }
          return createUser(false);
        },
        context,
      );
    });

    // ==================== CHANGE OWN PASSWORD ====================

    interface PutOwnPassword extends RequestGenericInterface {
      Body: {
        password: string;
        passwordOld: string;
      };
    }
    fastify.put<PutOwnPassword>(
      "/password",
      // Reuses the session-refresh limit (per IP, same window) so the bcrypt
      // old-password check cannot be driven without bound.
      refreshMax > 0
        ? {
            config: {
              rateLimit: {
                max: refreshMax,
                timeWindow: rateLimitWindowMs,
                keyGenerator: (req: FastifyRequest) => req.ip,
              },
            },
          }
        : {},
      async (req, res) => {
      const context = OTelRequestSpan(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const liveUser = await AuthGetLiveUser(req);
      if (!liveUser) {
        return sendUnauthenticated(res);
      }
      // The live auth projection omits passwordEncrypted; this route needs it
      // for the old-password check and the new hash.
      const user = await UsersDataGet(context, liveUser.id);
      if (!user) {
        return res.status(404).send({ error: "User Not Found" });
      }
      if (isMissing(body.password)) {
        return res.status(400).send({ error: "Missing: Password" });
      }
      if (typeof body.password !== "string") {
        return res.status(400).send({ error: "Invalid: Password" });
      }
      if (isMissing(body.passwordOld)) {
        return res.status(400).send({ error: "Missing: PasswordOld" });
      }
      if (typeof body.passwordOld !== "string") {
        return res.status(400).send({ error: "Invalid: PasswordOld" });
      }
      const passwordError = UserPasswordValidate(body.password);
      if (passwordError) {
        return res.status(400).send({ error: passwordError });
      }
      if (
        !(await UserPasswordCheckPassword(context, user, body.passwordOld))
      ) {
        return res
          .status(403)
          .send({ error: "Old Password Wrong", code: AUTH_ERROR_CODE_FORBIDDEN });
      }
      await UserPasswordSetPassword(context, user, body.password);
      const changed = await UsersDataUpdatePassword(context, user);
      if (changed === 0) {
        return res.status(404).send({ error: "User Not Found" });
      }
      if (AuthJwtRevocationEnabled()) {
        await UsersDataBumpTokenVersion(context, user.id);
      }
      if (AuthGetApiTokensRevokeOnPasswordChange()) {
        await UsersApiTokensDataDeleteByUser(context, user.id);
      }
      AuthAuditEmit({
        action: "password_change",
        outcome: "success",
        reason: "self",
        actorId: user.id,
        actorName: user.name,
        targetUserId: user.id,
        targetUserName: user.name,
        ip: req.ip,
      });
      return res.status(201).send({});
    });

    // ==================== ADMIN: UPDATE USER (role, scopes, password) ====================

    interface PutUser extends RequestGenericInterface {
      Params: {
        id: string;
      };
      Body: {
        role?: string;
        scopes?: string[];
        password?: string;
      };
    }
    fastify.put<PutUser>("/:id", async (req, res) => {
      const context = OTelRequestSpan(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      try {
        await AuthMustBeAdmin(req, res);
      } catch {
        return;
      }
      const actor = await AuthGetLiveUser(req);

      // A body expecting nothing to change is malformed: answer 400, not 404/201
      if (
        body.role === undefined &&
        body.scopes === undefined &&
        body.password === undefined
      ) {
        return res.status(400).send({ error: "Missing: Body" });
      }
      if (
        body.role !== undefined &&
        body.role !== "admin" &&
        body.role !== "user"
      ) {
        return res.status(400).send({ error: "Invalid: role" });
      }
      if (
        body.scopes !== undefined &&
        (!Array.isArray(body.scopes) ||
          body.scopes.some((scope) => typeof scope !== "string"))
      ) {
        return res.status(400).send({ error: "Invalid: scopes" });
      }
      if (body.password !== undefined && typeof body.password !== "string") {
        return res.status(400).send({ error: "Invalid: Password" });
      }
      if (typeof body.password === "string") {
        const passwordError = UserPasswordValidate(body.password);
        if (passwordError) {
          return res.status(400).send({ error: passwordError });
        }
      }

      // Fast 404 before hashing the password; the authoritative read happens
      // inside `users_admin_guard` below.
      const user = await UsersDataGet(context, req.params.id);
      if (!user) {
        return res.status(404).send({ error: "User Not Found" });
      }

      let hashedPassword: string | undefined;
      if (typeof body.password === "string") {
        // Hash before taking the advisory lock so bcrypt never runs under it.
        const passwordCarrier = new User();
        await UserPasswordSetPassword(context, passwordCarrier, body.password);
        hashedPassword = passwordCarrier.passwordEncrypted;
      }

      let targetUser: User | null = null;
      let changed = false;
      let lastAdminRefused = false;
      let notFound = false;

      await DbUtilsWithLock(
        "users_admin_guard",
        async () => {
          // Re-read inside the lock so a concurrent admin mutation is never
          // reverted from a stale snapshot.
          const freshUser = await UsersDataGet(context, req.params.id);
          if (!freshUser) {
            notFound = true;
            return;
          }
          targetUser = freshUser;
          const newRole =
            body.role !== undefined
              ? body.role === "admin"
                ? "admin"
                : "user"
              : freshUser.role;
          const newScopes = Array.isArray(body.scopes)
            ? (body.scopes as string[]).filter((scope) =>
                User.ALL_SCOPES.includes(scope),
              )
            : freshUser.scopes;
          const roleChanged = newRole !== freshUser.role;
          const scopesChanged =
            JSON.stringify(newScopes) !== JSON.stringify(freshUser.scopes);

          if (
            roleChanged &&
            freshUser.role === "admin" &&
            newRole === "user"
          ) {
            // Demotion guarded by a conditional UPDATE: concurrent demotions
            // can never remove the last administrator.
            const updates = await UsersDataDemoteAdminIfNotLast(
              context,
              freshUser.id,
              scopesChanged ? newScopes : freshUser.scopes,
            );
            if (updates === 0) {
              lastAdminRefused = true;
              return;
            }
            freshUser.role = "user";
            freshUser.scopes = newScopes;
            changed = true;
          } else if (roleChanged || scopesChanged) {
            freshUser.role = newRole;
            freshUser.scopes = newScopes;
            const updates = await UsersDataUpdateUser(context, freshUser);
            if (updates === 0) {
              notFound = true;
              return;
            }
            changed = true;
          }

          // If password change requested
          if (typeof body.password === "string") {
            freshUser.passwordEncrypted = hashedPassword as string;
            const updates = await UsersDataUpdatePassword(context, freshUser);
            if (updates === 0) {
              notFound = true;
              return;
            }
            changed = true;
          }
        },
        context,
      );

      if (lastAdminRefused) {
        return res
          .status(400)
          .send({ error: "At least 1 admin must be defined" });
      }
      if (notFound || !targetUser) {
        return res.status(404).send({ error: "User Not Found" });
      }
      const updatedUser = targetUser as User;

      if (changed && AuthJwtRevocationEnabled()) {
        await UsersDataBumpTokenVersion(context, updatedUser.id);
      }
      if (
        typeof body.password === "string" &&
        AuthGetApiTokensRevokeOnPasswordChange()
      ) {
        await UsersApiTokensDataDeleteByUser(context, updatedUser.id);
      }

      if (changed) {
        const fields = ["role", "scopes", "password"].filter(
          (field) => body[field] !== undefined,
        );
        AuthAuditEmit({
          action: "user_update",
          outcome: "success",
          actorId: actor?.id,
          actorName: actor?.name,
          targetUserId: updatedUser.id,
          targetUserName: updatedUser.name,
          fields,
          ip: req.ip,
        });
        if (typeof body.password === "string") {
          AuthAuditEmit({
            action: "password_change",
            outcome: "success",
            reason: "admin_reset",
            actorId: actor?.id,
            actorName: actor?.name,
            targetUserId: updatedUser.id,
            targetUserName: updatedUser.name,
            ip: req.ip,
          });
        }
      }

      return res
        .status(201)
        .send({ user: updatedUser.toTransportJson() });
    });

    // ==================== ADMIN: DELETE USER ====================

    interface DeleteUser extends RequestGenericInterface {
      Params: {
        id: string;
      };
    }
    fastify.delete<DeleteUser>("/:id", async (req, res) => {
      const context = OTelRequestSpan(req);
      try {
        await AuthMustBeAdmin(req, res);
      } catch {
        return;
      }

      const currentUser = await AuthGetLiveUser(req);

      // Cannot delete yourself
      if (currentUser?.id === req.params.id) {
        return res.status(400).send({ error: "Cannot Delete Yourself" });
      }

      const user = await UsersDataGet(context, req.params.id);
      if (!user) {
        return res.status(404).send({ error: "User Not Found" });
      }

      // The last-admin guard and the token cleanup run in one transaction:
      // a refusal leaves both tables untouched and a success leaves no
      // orphaned credentials.
      const deleted = await DbUtilsWithLock(
        "users_admin_guard",
        () => UsersDataDeleteWithTokens(context, req.params.id),
        context,
      );
      if (!deleted) {
        if (await UsersDataGet(context, req.params.id)) {
          return res
            .status(400)
            .send({ error: "At least 1 admin must be defined" });
        }
        return res.status(404).send({ error: "User Not Found" });
      }
      AuthAuditEmit({
        action: "user_delete",
        outcome: "success",
        actorId: currentUser?.id,
        actorName: currentUser?.name,
        targetUserId: user.id,
        targetUserName: user.name,
        ip: req.ip,
      });
      return res.status(200).send({});
    });

    // ==================== API TOKENS (self-service) ====================

    interface PostApiToken extends RequestGenericInterface {
      Body: {
        name: string;
        expiresAt?: string;
      };
    }
    fastify.post<PostApiToken>("/tokens", async (req, res) => {
      const context = OTelRequestSpan(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const user = await AuthGetLiveUser(req);
      if (!user) {
        return sendUnauthenticated(res);
      }
      const nameError = validateApiTokenName(body);
      if (nameError) {
        return res.status(400).send({ error: nameError });
      }
      let expiresAt: string | null = null;
      if (body.expiresAt !== undefined && body.expiresAt !== null) {
        if (typeof body.expiresAt !== "string") {
          return res
            .status(400)
            .send({ error: "Invalid: expiresAt (ISO 8601 date expected)" });
        }
        const parsed = Date.parse(body.expiresAt);
        if (!Number.isFinite(parsed)) {
          return res
            .status(400)
            .send({ error: "Invalid: expiresAt (ISO 8601 date expected)" });
        }
        if (parsed <= Date.now()) {
          return res
            .status(400)
            .send({ error: "Invalid: expiresAt must be in the future" });
        }
        if (!(await UsersApiTokensDataSupportsOptionalColumns(context))) {
          return res.status(400).send({
            error:
              "API token expiry requires the documented users_api_tokens migration",
          });
        }
        expiresAt = new Date(parsed).toISOString();
      }
      const maxTokens = AuthGetApiTokensMaxPerUser();
      const apiToken = new UserApiToken();
      apiToken.name = body.name as string;
      apiToken.userId = user.id;
      apiToken.dateCreated = new Date().toISOString();
      apiToken.expiresAt = expiresAt;
      const token = randomBytes(32).toString("base64url");
      apiToken.tokenHash = createHash("sha256").update(token).digest("hex");
      const inserted = await DbUtilsWithLock(
        `users_api_token_cap:${user.id}`,
        () => UsersApiTokensDataAddIfBelowCap(context, apiToken, maxTokens),
        context,
      );
      if (!inserted) {
        return res
          .status(400)
          .send({ error: `Too many API tokens (max ${maxTokens})` });
      }
      AuthAuditEmit({
        action: "api_token_create",
        outcome: "success",
        actorId: user.id,
        actorName: user.name,
        targetUserId: user.id,
        targetUserName: user.name,
        tokenId: apiToken.id,
        ip: req.ip,
      });
      setNoStoreHeaders(res);
      // The plaintext token is returned once; only its hash is stored.
      return res.status(201).send({
        token,
        ...apiToken.toTransportJson(),
      });
    });

    fastify.get("/tokens", async (req, res) => {
      const context = OTelRequestSpan(req);
      const user = await AuthGetLiveUser(req);
      if (!user) {
        return sendUnauthenticated(res);
      }
      const apiTokens = await UsersApiTokensDataListByUser(context, user.id);
      setNoStoreHeaders(res);
      return res
        .status(200)
        .send(apiTokens.map((t) => t.toTransportJson()));
    });

    interface DeleteApiToken extends RequestGenericInterface {
      Params: {
        id: string;
      };
    }
    fastify.delete<DeleteApiToken>("/tokens/:id", async (req, res) => {
      const context = OTelRequestSpan(req);
      const user = await AuthGetLiveUser(req);
      if (!user) {
        return sendUnauthenticated(res);
      }
      const apiToken = await UsersApiTokensDataGet(context, req.params.id);
      if (user.role === "admin") {
        if (!apiToken) {
          return res.status(404).send({ error: "API Token Not Found" });
        }
      } else if (!apiToken || apiToken.userId !== user.id) {
        // Unknown ids and other users' ids are indistinguishable to non-admins.
        return res
          .status(403)
          .send({ error: "Access Denied", code: AUTH_ERROR_CODE_FORBIDDEN });
      }
      await UsersApiTokensDataDelete(context, apiToken.id);
      AuthAuditEmit({
        action: "api_token_revoke",
        outcome: "success",
        actorId: user.id,
        actorName: user.name,
        targetUserId: apiToken.userId,
        tokenId: apiToken.id,
        ip: req.ip,
      });
      return res.status(200).send({});
    });

    // ==================== LOGIN WITH A CODE ====================

    // Opt-in: mounted when enabled through the config or when the caller
    // supplies login-code options. The default store is the common-utils one;
    // an explicitly configured `enabled:false` still mounts the route set but
    // answers 503 on every mutating endpoint (capabilities reports `false`).
    const loginCodeSettings = LoginCodesOptionsFromConfig(AuthGetConfig());
    if (options.loginCodes || loginCodeSettings.enabled) {
      const loginCodesOptions: LoginCodesRoutesOptions = {
        ...loginCodeSettings,
        ...options.loginCodes,
        store:
          options.loginCodes?.store ?? createLoginCodesStoreCommonUtils(),
        // When this plugin registered @fastify/rate-limit itself the store is
        // already applied to the shared decorator; passing it again would be
        // rejected. Only an explicit login-code store is forwarded.
        rateLimitStore: options.loginCodes?.rateLimitStore,
      };
      await fastify.register(LoginCodesRoutes, {
        ...loginCodesOptions,
        prefix: options.loginCodes?.prefix ?? "/login-codes",
      });
    }
  }
}
