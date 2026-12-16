jest.mock("crypto", () => ({
  ...jest.requireActual("crypto"),
  randomUUID: () => "mock-uuid-1234",
}));

const mockQuery = jest.fn();
const mockExec = jest.fn();

jest.mock("../DbUtils", () => ({
  DbUtilsQuerySQL: (...args: unknown[]) => mockQuery(...args),
  DbUtilsExecSQL: (...args: unknown[]) => mockExec(...args),
}));

import {
  StandardLogger,
  StandardTracer,
} from "@devopsplaybook.io/otel-utils";
import { UserApiToken } from "./UserApiToken";
import {
  UsersApiTokensDataAdd,
  UsersApiTokensDataCountByUser,
  UsersApiTokensDataDelete,
  UsersApiTokensDataDeleteByUser,
  UsersApiTokensDataGet,
  UsersApiTokensDataGetByTokenHash,
  UsersApiTokensDataListByUser,
  UsersApiTokensDataSetLastUsed,
  UsersApiTokensDataSetOTel,
} from "./UsersApiTokensData";

const mockedQuery = mockQuery as jest.Mock;
const mockedExec = mockExec as jest.Mock;

const mockTracer = {
  startSpan: () => ({ end: () => undefined }),
} as unknown as StandardTracer;

const mockModuleLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const mockStandardLogger = {
  createModuleLogger: jest.fn(() => mockModuleLogger),
} as unknown as StandardLogger;

function makeToken(overrides: Partial<UserApiToken> = {}): UserApiToken {
  const apiToken = new UserApiToken();
  apiToken.name = "CI token";
  apiToken.userId = "user-1";
  apiToken.tokenHash = "abc123hash";
  apiToken.dateCreated = "2026-09-14T00:00:00.000Z";
  return Object.assign(apiToken, overrides);
}

beforeAll(() => {
  UsersApiTokensDataSetOTel(mockTracer, mockStandardLogger);
});

beforeEach(() => {
  mockedQuery.mockReset();
  mockedExec.mockReset();
  mockModuleLogger.error.mockClear();
  mockedQuery.mockResolvedValue([]);
  mockedExec.mockResolvedValue(undefined);
});

describe("UsersApiTokensData", () => {
  it("should add a token storing only its hash", async () => {
    const apiToken = makeToken();

    await UsersApiTokensDataAdd(undefined, apiToken);

    expect(mockedExec).toHaveBeenCalledTimes(1);
    const [, sql, params] = mockedExec.mock.calls[0];
    expect(sql).toContain("INSERT INTO users_api_tokens");
    expect(sql).not.toContain("expiresAt");
    expect(params).toEqual([
      "mock-uuid-1234",
      "CI token",
      "user-1",
      "abc123hash",
      "2026-09-14T00:00:00.000Z",
    ]);
    expect(sql).toContain("tokenHash");
  });

  it("should persist expiresAt when the optional columns exist", async () => {
    const apiToken = makeToken({ expiresAt: "2999-01-01T00:00:00.000Z" });

    await UsersApiTokensDataAdd(undefined, apiToken);

    const [, sql, params] = mockedExec.mock.calls[0];
    expect(sql).toContain("INSERT INTO users_api_tokens");
    expect(sql).toContain("expiresAt");
    expect(params).toEqual([
      "mock-uuid-1234",
      "CI token",
      "user-1",
      "abc123hash",
      "2026-09-14T00:00:00.000Z",
      "2999-01-01T00:00:00.000Z",
    ]);
  });

  it("should throw when expiresAt is set but the column is missing", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer);
      mockedQuery.mockRejectedValueOnce(
        new Error('no such column: "expiresAt"'),
      );

      const apiToken = makeToken({ expiresAt: "2999-01-01T00:00:00.000Z" });
      await expect(
        freshModule.UsersApiTokensDataAdd(undefined, apiToken),
      ).rejects.toThrow("run the documented migration");
      expect(mockedExec).not.toHaveBeenCalled();
    });
  });

  it("should get a token by hash", async () => {
    mockedQuery.mockResolvedValue([
      {
        id: "token-1",
        name: "CI token",
        userId: "user-1",
        tokenHash: "abc123hash",
        dateCreated: "2026-09-14T00:00:00.000Z",
      },
    ]);

    const apiToken = await UsersApiTokensDataGetByTokenHash(
      undefined,
      "abc123hash",
    );

    expect(mockedQuery).toHaveBeenCalledTimes(1);
    const [, sql, params] = mockedQuery.mock.calls[0];
    expect(sql).toBe('SELECT * FROM users_api_tokens WHERE "tokenHash" = ?');
    expect(params).toEqual(["abc123hash"]);
    expect(apiToken?.id).toBe("token-1");
    expect(apiToken?.userId).toBe("user-1");
    expect(apiToken?.expiresAt).toBeNull();
    expect(apiToken?.lastUsedAt).toBeNull();
  });

  it("should return null when no token matches the hash", async () => {
    mockedQuery.mockResolvedValue([]);

    const apiToken = await UsersApiTokensDataGetByTokenHash(
      undefined,
      "unknown-hash",
    );

    expect(apiToken).toBeNull();
  });

  it("should get a token by id", async () => {
    mockedQuery.mockResolvedValue([
      {
        id: "token-1",
        name: "CI token",
        userId: "user-1",
        tokenHash: "abc123hash",
        dateCreated: "2026-09-14T00:00:00.000Z",
      },
    ]);

    const apiToken = await UsersApiTokensDataGet(undefined, "token-1");

    const [, sql, params] = mockedQuery.mock.calls[0];
    expect(sql).toBe('SELECT * FROM users_api_tokens WHERE "id" = ?');
    expect(params).toEqual(["token-1"]);
    expect(apiToken?.name).toBe("CI token");
  });

  it("should list tokens of a user without exposing the hash in transport json", async () => {
    mockedQuery.mockResolvedValue([
      {
        id: "token-1",
        name: "CI token",
        userId: "user-1",
        tokenHash: "abc123hash",
        dateCreated: "2026-09-14T00:00:00.000Z",
      },
    ]);

    const apiTokens = await UsersApiTokensDataListByUser(undefined, "user-1");

    const [, sql, params] = mockedQuery.mock.calls[0];
    expect(sql).toBe(
      'SELECT * FROM users_api_tokens WHERE "userId" = ? ORDER BY "dateCreated" DESC, "id" ASC',
    );
    expect(params).toEqual(["user-1"]);
    expect(apiTokens.length).toBe(1);
    const transport = apiTokens[0].toTransportJson();
    expect(transport).toEqual({
      id: "token-1",
      name: "CI token",
      userId: "user-1",
      dateCreated: "2026-09-14T00:00:00.000Z",
      expiresAt: null,
      lastUsedAt: null,
    });
    expect(transport.tokenHash).toBeUndefined();
  });

  it("should count the tokens of a user", async () => {
    mockedQuery.mockResolvedValue([{ count: 3 }]);

    const count = await UsersApiTokensDataCountByUser(undefined, "user-1");

    expect(count).toBe(3);
    const [, sql, params] = mockedQuery.mock.calls[0];
    expect(sql).toBe(
      'SELECT COUNT(*) as count FROM users_api_tokens WHERE "userId" = ?',
    );
    expect(params).toEqual(["user-1"]);
  });

  it("should record lastUsedAt on an explicit call", async () => {
    await UsersApiTokensDataSetLastUsed(
      undefined,
      "token-1",
      "2026-09-14T12:00:00.000Z",
    );

    const [, sql, params] = mockedExec.mock.calls[0];
    expect(sql).toBe(
      'UPDATE users_api_tokens SET "lastUsedAt" = ? WHERE "id" = ?',
    );
    expect(params).toEqual(["2026-09-14T12:00:00.000Z", "token-1"]);
  });

  it("should run the optional-columns probe once for concurrent first calls", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer);

      let releaseProbe!: (rows: unknown[]) => void;
      mockedQuery.mockImplementationOnce(
        () => new Promise((resolve) => (releaseProbe = resolve)),
      );

      const first =
        freshModule.UsersApiTokensDataSupportsOptionalColumns(undefined);
      const second =
        freshModule.UsersApiTokensDataSupportsOptionalColumns(undefined);

      // Both concurrent callers share a single in-flight probe.
      expect(mockedQuery).toHaveBeenCalledTimes(1);

      releaseProbe([]);
      await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
      expect(mockedQuery).toHaveBeenCalledTimes(1);
    });
  });

  it("should cache a failed probe as false for concurrent callers", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer);

      let rejectProbe!: (error: Error) => void;
      mockedQuery.mockImplementationOnce(
        () => new Promise((_resolve, reject) => (rejectProbe = reject)),
      );

      const first =
        freshModule.UsersApiTokensDataSupportsOptionalColumns(undefined);
      const second =
        freshModule.UsersApiTokensDataSupportsOptionalColumns(undefined);
      expect(mockedQuery).toHaveBeenCalledTimes(1);

      rejectProbe(new Error('no such column: "expiresAt"'));
      await expect(Promise.all([first, second])).resolves.toEqual([
        false,
        false,
      ]);

      // A recognised missing-column failure stays cached: no re-probe.
      await expect(
        freshModule.UsersApiTokensDataSupportsOptionalColumns(undefined),
      ).resolves.toBe(false);
      expect(mockedQuery).toHaveBeenCalledTimes(1);
    });
  });

  it("should not cache an unexpected probe failure and should retry", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer, mockStandardLogger);
      mockedQuery.mockRejectedValueOnce(new Error("connection lost"));

      await expect(
        freshModule.UsersApiTokensDataSupportsOptionalColumns(undefined),
      ).rejects.toThrow("connection lost");
      expect(mockModuleLogger.error).toHaveBeenCalledTimes(1);

      await expect(
        freshModule.UsersApiTokensDataSupportsOptionalColumns(undefined),
      ).resolves.toBe(true);
      expect(mockedQuery).toHaveBeenCalledTimes(2);
    });
  });

  it("should propagate a transient probe failure from Add without inserting", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer, mockStandardLogger);
      mockedQuery.mockRejectedValueOnce(new Error("connection lost"));

      const apiToken = makeToken({ expiresAt: "2999-01-01T00:00:00.000Z" });
      await expect(
        freshModule.UsersApiTokensDataAdd(undefined, apiToken),
      ).rejects.toThrow("connection lost");
      expect(mockedExec).not.toHaveBeenCalled();
    });
  });

  it("should reject SetLastUsed on a transient probe failure", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer, mockStandardLogger);
      mockedQuery.mockRejectedValueOnce(new Error("connection lost"));

      await expect(
        freshModule.UsersApiTokensDataSetLastUsed(
          undefined,
          "token-1",
          "2026-09-14T12:00:00.000Z",
        ),
      ).rejects.toThrow("connection lost");
      expect(mockedExec).not.toHaveBeenCalled();
    });
  });

  it("should skip lastUsedAt writes when the column is missing", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer);
      mockedQuery.mockRejectedValueOnce(
        new Error('no such column: "expiresAt"'),
      );

      await freshModule.UsersApiTokensDataSetLastUsed(
        undefined,
        "token-1",
        "2026-09-14T12:00:00.000Z",
      );

      expect(mockedExec).not.toHaveBeenCalled();
    });
  });

  it("should prune expired tokens before the cap check when optional columns exist", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer);

      mockedQuery
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: "expired-past", expiresAt: "2020-01-01T00:00:00.000Z" },
          { id: "expired-malformed", expiresAt: "not-a-date" },
          { id: "future", expiresAt: "2999-01-01T00:00:00.000Z" },
          { id: "no-expiry", expiresAt: null },
          { id: "empty-expiry", expiresAt: "" },
        ]);
      mockedExec
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(1);

      const inserted = await freshModule.UsersApiTokensDataAddIfBelowCap(
        undefined,
        makeToken(),
        5,
      );

      expect(inserted).toBe(true);
      expect(mockedQuery).toHaveBeenCalledTimes(2);
      expect(mockedQuery.mock.calls[1][1]).toBe(
        'SELECT "id", "expiresAt" FROM users_api_tokens WHERE "userId" = ?',
      );
      // Only the past and malformed rows are deleted; future/null/empty stay.
      expect(mockedExec).toHaveBeenCalledTimes(3);
      expect(mockedExec.mock.calls[0][1]).toBe(
        'DELETE FROM users_api_tokens WHERE "id" = ?',
      );
      expect(mockedExec.mock.calls[0][2]).toEqual(["expired-past"]);
      expect(mockedExec.mock.calls[1][2]).toEqual(["expired-malformed"]);
      expect(mockedExec.mock.calls[2][1]).toContain("INSERT INTO users_api_tokens");
    });
  });

  it("should skip pruning when optional columns are missing and no expiry is requested", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer);
      mockedQuery.mockRejectedValueOnce(
        new Error('no such column: "expiresAt"'),
      );
      mockedExec.mockResolvedValueOnce(1);

      const inserted = await freshModule.UsersApiTokensDataAddIfBelowCap(
        undefined,
        makeToken(),
        5,
      );

      expect(inserted).toBe(true);
      expect(mockedQuery).toHaveBeenCalledTimes(1);
      expect(mockedExec).toHaveBeenCalledTimes(1);
      expect(mockedExec.mock.calls[0][1]).toBe(
        'INSERT INTO users_api_tokens ("id", "name", "userId", "tokenHash", "dateCreated") SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM users_api_tokens WHERE "userId" = ?) < ?',
      );
    });
  });

  it("should throw when a new token has expiresAt but the columns are missing", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer);
      mockedQuery.mockRejectedValueOnce(
        new Error('no such column: "expiresAt"'),
      );

      const apiToken = makeToken({ expiresAt: "2999-01-01T00:00:00.000Z" });
      await expect(
        freshModule.UsersApiTokensDataAddIfBelowCap(undefined, apiToken, 5),
      ).rejects.toThrow("run the documented migration");
      expect(mockedExec).not.toHaveBeenCalled();
    });
  });

  it("should propagate an unexpected probe failure without inserting", async () => {
    await jest.isolateModulesAsync(async () => {
      const freshModule =
        require("./UsersApiTokensData") as typeof import("./UsersApiTokensData");
      freshModule.UsersApiTokensDataSetOTel(mockTracer, mockStandardLogger);
      mockedQuery.mockRejectedValueOnce(new Error("connection lost"));

      await expect(
        freshModule.UsersApiTokensDataAddIfBelowCap(undefined, makeToken(), 5),
      ).rejects.toThrow("connection lost");
      expect(mockedExec).not.toHaveBeenCalled();
    });
  });

  it("should delete a token by id", async () => {
    await UsersApiTokensDataDelete(undefined, "token-1");

    const [, sql, params] = mockedExec.mock.calls[0];
    expect(sql).toBe('DELETE FROM users_api_tokens WHERE "id" = ?');
    expect(params).toEqual(["token-1"]);
  });

  it("should delete all tokens of a user", async () => {
    await UsersApiTokensDataDeleteByUser(undefined, "user-1");

    const [, sql, params] = mockedExec.mock.calls[0];
    expect(sql).toBe('DELETE FROM users_api_tokens WHERE "userId" = ?');
    expect(params).toEqual(["user-1"]);
  });
});
