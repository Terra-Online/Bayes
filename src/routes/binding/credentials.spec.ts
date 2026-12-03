import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { raceAbort } from "@/lib/abort";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import { onAppError } from "@/middleware/error-handler";
import { saveBinding } from "@/repositories/binding/repository";
import { createRoutes as createLocatorRoutes } from "@/routes/locator/createRoutes";
import { createRoutes as createSyncRoutes } from "@/routes/sync/createRoutes";
import { runWithAuthRequest } from "@/services/auth/betterAuth";
import {
  getCredentialCache,
  readDecryptedBindingCache,
} from "@/services/official/auth/credentialCache";
import {
  createCredentialRecoveryScope,
  readAccountCredentials,
  readActiveBindingCredentials,
  readBindingCredentials,
  recoverBindingCredentials,
} from "@/services/official/auth/credentials";
import {
  createEndfieldDeviceProfile,
  SKLAND_DEVICE_PROFILE_USER_AGENT,
} from "@/services/official/client/deviceProfile";
import { getSignature } from "@/services/official/client/signature";
import { serializeEndfieldDeviceProfile } from "@/services/official/contract/deviceProfile";
import {
  getLocatorCache,
  getPositionCacheKey,
  writePositionCache,
} from "@/services/official/locator/cache";
import { createMockBindings } from "@/test/bindings";
import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { insertAuthenticatedUser, type AuthenticatedUserFixture } from "@/test/fixtures/auth";
import type { AppEnv, Bindings } from "@/types/app";

import { createRoutes as createBindingRoutes } from "./createRoutes";

const oldDevice = "a".repeat(32);
const newDevice = "c".repeat(32);
const oldProfile = serializeEndfieldDeviceProfile(
  createEndfieldDeviceProfile(oldDevice, SKLAND_DEVICE_PROFILE_USER_AGENT),
);
const refreshUrl = "https://zonai.skland.com/web/v1/auth/refresh";
const mapPath = "/web/v1/game/endfield/map/mark/list";

interface RefreshGate {
  entered: boolean;
  response: Promise<Response>;
  release: () => void;
}
interface StoredCredentials {
  cred_enc: string;
  token_enc: string;
}
interface SignedMapCredential {
  token: string;
  device: string;
}

let database: TestDatabase;
let env: Bindings;
let identity: AuthenticatedUserFixture;
let refresh: (device: string) => Response | Promise<Response>;
let refreshDevices: string[];
let mapCredentials: SignedMapCredential[];
let fingerprintEnabled: boolean;
let externalFailures: unknown[];
let gates: RefreshGate[];
let pending: Promise<unknown>[];
let writtenTokens: string[];

function holdRefresh(): RefreshGate {
  let release!: () => void;
  const response = new Promise<Response>((resolve) => {
    release = () => resolve(Response.json({ code: 0, data: { token: "late-token" } }));
  });
  const gate = { entered: false, response, release };
  gates.push(gate);
  return gate;
}

// A deadline makes a blocked second request fail while the first gate is still closed.
async function completesWhileHeld<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Request blocked behind pending refresh")), 1500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function storedCredentials(): StoredCredentials {
  return database.sqlite
    .prepare("SELECT cred_enc, token_enc FROM endfield_bindings WHERE uid = 'user'")
    .get() as unknown as StoredCredentials;
}
function storedProfile(): string {
  return String(
    database.sqlite
      .prepare("SELECT device_profile FROM endfield_role_device_profiles WHERE role_id = 'role'")
      .get()!.device_profile,
  );
}
async function expectStoredWinner(): Promise<void> {
  const stored = storedCredentials();
  expect(await decryptSecret(stored.cred_enc, env.BETTER_AUTH_SECRET!)).toBe("cred");
  expect(await decryptSecret(stored.token_enc, env.BETTER_AUTH_SECRET!)).toBe("new-token");
}
// Inspect every write, since a final-row check could miss a late overwrite
// that was subsequently repaired by another request.
async function expectOnlyWinningTokenWasWritten(): Promise<void> {
  const persistedTokens = await Promise.all(
    writtenTokens.map((value) => decryptSecret(value, env.BETTER_AUTH_SECRET!)),
  );
  expect(persistedTokens).toEqual(["new-token"]);
}

function configureDeviceReplacementRecovery(): void {
  fingerprintEnabled = true;
  refresh = (device) =>
    Response.json(
      device === oldDevice
        ? { code: 10001, message: "device rejected" }
        : { code: 0, data: { token: "new-token" } },
    );
}

function request(operation: "sync" | "unlink" = "sync"): Promise<Response> {
  const app = new Hono<AppEnv<{ requestId: string }>>()
    .onError(onAppError)
    .use(
      "*",
      createMiddleware<AppEnv<{ requestId: string }>>(async (c, next) => {
        c.set("requestId", "credentials-request");
        await next();
      }),
    )
    .route("/sync/v1", createSyncRoutes())
    .route("/binding/v1", createBindingRoutes());
  const unlink = operation === "unlink";
  const response = runWithAuthRequest(async () =>
    app.request(
      unlink ? "http://localhost/binding/v1/endfield/unlink" : "http://localhost/sync/v1/official",
      { method: unlink ? "POST" : "GET", headers: identity.headers },
      env,
    ),
  );
  pending.push(response);
  return response;
}
async function expectSync(response: Response): Promise<void> {
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    binding: { bound: true, enabled: true, roleId: "role" },
    markedIds: [],
    markers: [],
  });
}

beforeEach(async () => {
  gates = [];
  pending = [];
  refreshDevices = [];
  mapCredentials = [];
  externalFailures = [];
  fingerprintEnabled = false;
  writtenTokens = [];
  database = createTestDatabase();
  identity = insertAuthenticatedUser(database.sqlite, { uid: "user" });
  const mocks = createMockBindings({ DB: database.db });
  mocks.bindingRateLimit.limit.mockResolvedValue({ success: true });
  env = mocks.bindings;
  await saveBinding(
    env.DB,
    "user",
    "skland",
    { serverId: 1, roleId: "role", nickname: "", serverName: "" },
    {
      cred: await encryptSecret("cred", env.BETTER_AUTH_SECRET!),
      token: await encryptSecret("token", env.BETTER_AUTH_SECRET!),
    },
    createEndfieldDeviceProfile(oldDevice, SKLAND_DEVICE_PROFILE_USER_AGENT),
  );
  // Observe every credential update, so a transient late-token write cannot be
  // hidden by a later restoration of the winning value.
  database.sqlite.function("observe_token_write", (value) => {
    writtenTokens.push(String(value));
    return 0;
  });
  database.sqlite.exec(
    "CREATE TRIGGER observe_token_update AFTER UPDATE OF token_enc ON endfield_bindings BEGIN SELECT observe_token_write(NEW.token_enc); END",
  );
  refresh = () => Response.json({ code: 0, data: { token: "new-token" } });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      try {
        const upstream = new Request(input, init);
        const url = new URL(upstream.url);
        const device = upstream.headers.get("x-deviceid")!;
        if (upstream.url === refreshUrl && upstream.method === "GET") {
          expect(await upstream.text()).toBe("");
          expect(upstream.headers.get("cred")).toBe("cred");
          expect([oldDevice, newDevice]).toContain(device);
          refreshDevices.push(device);
          return await refresh(device);
        }
        if (
          url.origin === "https://zonai.skland.com" &&
          url.pathname === mapPath &&
          upstream.method === "GET"
        ) {
          expect(await upstream.text()).toBe("");
          expect(Object.fromEntries(url.searchParams)).toEqual({
            mapId: expect.stringMatching(/^map0[12]$/),
            roleId: "role",
            serverId: "1",
          });
          expect(upstream.headers.get("cred")).toBe("cred");
          expect([oldDevice, newDevice]).toContain(device);
          const signedPath = `${mapPath}mapId=${url.searchParams.get("mapId")}&roleId=role&serverId=1`;
          // Tokens travel as signatures, never as plaintext. Verify which credential
          // the real client used, rather than returning success for every retry.
          for (const token of ["token", "new-token", "late-token"]) {
            const signature = await getSignature(
              signedPath,
              upstream.headers.get("timestamp")!,
              token,
              "",
              device,
            );
            if (upstream.headers.get("sign") !== signature) {
              continue;
            }
            mapCredentials.push({ token, device });
            return Response.json(token === "token" ? { code: 401 } : { code: 0, data: [] });
          }
          throw new Error("Unrecognized map credential signature");
        }
        if (
          fingerprintEnabled &&
          upstream.url === "https://fp-it.portal101.cn/deviceprofile/v4" &&
          upstream.method === "POST"
        ) {
          expect(await upstream.json()).toEqual({
            appId: "default",
            compress: 2,
            data: expect.any(String),
            encode: 5,
            ep: expect.any(String),
            organization: "UWXspnCCJN4sfYlNfqps",
            os: "web",
          });
          return Response.json({ code: 1100, detail: { deviceId: newDevice } });
        }
        // skland-kit obtains its device before attempting this empty-code sign-in.
        if (
          fingerprintEnabled &&
          upstream.url === "https://zonai.skland.com/web/v1/user/auth/generate_cred_by_code" &&
          upstream.method === "POST"
        ) {
          expect(upstream.headers.get("did")).toBe(`B${newDevice}`);
          expect(await upstream.json()).toEqual({ code: "", kind: 1 });
          return Response.json({ code: 401, data: {} });
        }
        throw new Error(`Unconfigured external request: ${upstream.method} ${upstream.url}`);
      } catch (error) {
        externalFailures.push(error);
        throw error;
      }
    }),
  );
});
afterEach(async () => {
  try {
    for (const gate of gates) {
      gate.release();
    }
    await Promise.allSettled(pending);
    expect(externalFailures).toEqual([]);
  } finally {
    database.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

describe("request-owned credential refresh and conditional persistence", () => {
  it("does not repair a historical profile for a mismatched selection or disabled binding", async () => {
    database.sqlite.exec(`UPDATE endfield_binding_accounts SET device_profile = '{"version":1}';
      UPDATE endfield_bindings SET device_profile = NULL;
      DELETE FROM endfield_role_device_profiles;`);
    await expect(
      readActiveBindingCredentials({ uid: "user", expectedSelection: { bindingVersion: 2 } }, env),
    ).rejects.toMatchObject({ code: "ENDFIELD_BINDING_MISMATCH" });
    database.sqlite.prepare("UPDATE endfield_bindings SET status = 'disabled'").run();
    await expect(readActiveBindingCredentials({ uid: "user" }, env)).rejects.toMatchObject({
      code: "ENDFIELD_BINDING_DISABLED",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(
      database.sqlite
        .prepare("SELECT device_profile, revision FROM endfield_binding_accounts")
        .get(),
    ).toEqual({ device_profile: '{"version":1}', revision: 1 });
    expect(database.sqlite.prepare("SELECT * FROM endfield_role_device_profiles").all()).toEqual(
      [],
    );
  });

  it("preserves valid stored credentials after incomplete provider refresh and retries on a later sync", async () => {
    const before = storedCredentials();
    refresh = () => Response.json({ code: 0, data: {} });
    const failed = await request();
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ code: "ENDFIELD_REFRESH_TOKEN_MISSING" });
    expect(storedCredentials()).toEqual(before);
    expect(storedProfile()).toBe(oldProfile);
    refresh = () => Response.json({ code: 0, data: { token: "new-token" } });
    await expectSync(await request());
    await expectStoredWinner();
    expect(storedProfile()).toBe(oldProfile);
  });

  it("deduplicates refreshes inside the same request", async () => {
    const dependencies = { env, recoveryScope: createCredentialRecoveryScope() };
    const binding = await readBindingCredentials({ uid: "user" }, env);
    const input = {
      uid: "user",
      rejectedCredentials: binding,
      rejection: new ApiError(401, "ENDFIELD_CREDENTIAL_REJECTED", "rejected"),
    };
    const calls = [
      recoverBindingCredentials(input, dependencies),
      recoverBindingCredentials(input, dependencies),
    ];
    pending.push(...calls);
    const result = await Promise.all(calls);
    expect(refreshDevices).toEqual([oldDevice]);
    expect(result).toEqual([
      expect.objectContaining({ cred: "cred", token: "new-token" }),
      expect.objectContaining({ cred: "cred", token: "new-token" }),
    ]);
  });

  it("lets a canceled caller leave a shared refresh running for another caller", async () => {
    const gate = holdRefresh();
    refresh = () => {
      gate.entered = true;
      return gate.response;
    };
    const dependencies = { env, recoveryScope: createCredentialRecoveryScope() };
    const input = {
      uid: "user",
      rejectedCredentials: await readBindingCredentials({ uid: "user" }, env),
      rejection: new ApiError(401, "ENDFIELD_CREDENTIAL_REJECTED", "rejected"),
    };
    const shared = recoverBindingCredentials(input, dependencies);
    pending.push(shared);
    await vi.waitFor(() => expect(gate.entered).toBe(true));

    const controller = new AbortController();
    const canceling = recoverBindingCredentials(
      { ...input, signal: controller.signal },
      dependencies,
    );
    pending.push(canceling);
    const canceled = expect(completesWhileHeld(canceling)).rejects.toBeInstanceOf(DOMException);
    // Let the second caller reach the in-flight refresh before canceling it.
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await canceled;

    gate.release();
    await expect(shared).resolves.toMatchObject({ token: "late-token" });
    expect(refreshDevices).toEqual([oldDevice]);
  });

  it("does not block another request or let a late refresh overwrite its committed credentials", async () => {
    const gate = holdRefresh();
    refresh = () => {
      if (!gate.entered) {
        gate.entered = true;
        return gate.response;
      }
      return Response.json({ code: 0, data: { token: "new-token" } });
    };
    const first = request();
    await vi.waitFor(() => expect(gate.entered).toBe(true));
    await expectSync(await completesWhileHeld(request()));
    await expectStoredWinner();
    gate.release();
    await expectSync(await first);
    expect(mapCredentials.filter(({ token }) => token !== "token")).toEqual(
      Array.from({ length: 4 }, () => ({ token: "new-token", device: oldDevice })),
    );
    await expectStoredWinner();
    await expectOnlyWinningTokenWasWritten();
    expect(
      database.sqlite
        .prepare(
          `SELECT a.revision, a.token_enc = b.token_enc AS mirrored, b.binding_version
       FROM endfield_binding_accounts AS a JOIN endfield_bindings AS b USING (account_id)`,
        )
        .get(),
    ).toEqual({ revision: 2, mirrored: 1, binding_version: 1 });
  });

  it("cannot resurrect a binding unlinked during a refresh", async () => {
    const gate = holdRefresh();
    refresh = () => {
      gate.entered = true;
      return gate.response;
    };
    const first = request();
    await vi.waitFor(() => expect(gate.entered).toBe(true));
    const unlinked = await completesWhileHeld(request("unlink"));
    expect(unlinked.status).toBe(200);
    expect(await unlinked.json()).toEqual({ ok: true, binding: { bound: false, enabled: false } });
    gate.release();
    const response = await first;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "ENDFIELD_BINDING_VERSION_CONFLICT" });
    expect(database.sqlite.prepare("SELECT * FROM endfield_bindings").all()).toEqual([]);
    expect(readDecryptedBindingCache(env, "user")).toBeNull();
  });

  it("commits a recovered device profile atomically with its matching credentials", async () => {
    configureDeviceReplacementRecovery();
    await expectSync(await request());
    expect(refreshDevices).toEqual([oldDevice, newDevice]);
    expect(JSON.parse(storedProfile())).toMatchObject({ deviceId: newDevice });
    expect(mapCredentials.filter(({ token }) => token !== "token")).toEqual([
      { token: "new-token", device: newDevice },
      { token: "new-token", device: newDevice },
    ]);
    await expectStoredWinner();
    await expectOnlyWinningTokenWasWritten();
  });

  it("skips a late device-profile write when another request has already refreshed credentials", async () => {
    // Observe writes independently of the valid preseeded row, including no-op
    // upserts that an unchanged-value assertion alone would miss.
    let profileWrites = 0;
    database.sqlite.function("observe_profile_write", () => {
      profileWrites++;
      return 0;
    });
    database.sqlite
      .exec(`CREATE TRIGGER observe_profile_insert BEFORE INSERT ON endfield_role_device_profiles BEGIN SELECT observe_profile_write(); END;
      CREATE TRIGGER observe_profile_update BEFORE UPDATE ON endfield_role_device_profiles BEGIN SELECT observe_profile_write(); END;`);
    fingerprintEnabled = true;
    const gate = holdRefresh();
    refresh = (device) => {
      if (device === newDevice) {
        gate.entered = true;
        return gate.response;
      }
      return Response.json(
        gate.entered
          ? { code: 0, data: { token: "new-token" } }
          : { code: 10001, message: "device rejected" },
      );
    };
    const first = request();
    await vi.waitFor(() => expect(gate.entered).toBe(true));
    await expectSync(await completesWhileHeld(request()));
    await expectStoredWinner();
    expect(storedProfile()).toBe(oldProfile);
    gate.release();
    await expectSync(await first);
    expect(mapCredentials.filter(({ token }) => token !== "token")).toEqual(
      Array.from({ length: 4 }, () => ({ token: "new-token", device: oldDevice })),
    );
    expect(storedProfile()).toBe(oldProfile);
    expect(profileWrites).toBe(0);
    await expectStoredWinner();
    await expectOnlyWinningTokenWasWritten();
  });

  it("rolls back the credential update when device-profile persistence fails", async () => {
    const before = storedCredentials();
    let rejectedProfileWrites = 0;
    database.sqlite.function("observe_profile_rejection", () => {
      rejectedProfileWrites++;
      return 0;
    });
    database.sqlite.exec(
      "CREATE TRIGGER reject_profile BEFORE INSERT ON endfield_role_device_profiles BEGIN SELECT observe_profile_rejection(); SELECT RAISE(ABORT, 'profile write rejected'); END",
    );
    configureDeviceReplacementRecovery();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await request();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "INTERNAL_ERROR" });
    expect(errorLog).toHaveBeenCalledWith(
      "request failed",
      expect.objectContaining({
        rawError: expect.objectContaining({ message: "profile write rejected" }),
      }),
    );
    expect(rejectedProfileWrites).toBe(1);
    expect(storedCredentials()).toEqual(before);
    expect(storedProfile()).toBe(oldProfile);
  });

  it("observes late D1 rejections on canceled account credential reads without unhandled rejections", async () => {
    const accountId = String(
      (
        database.sqlite
          .prepare("SELECT account_id FROM endfield_binding_accounts WHERE uid = 'user'")
          .get() as { account_id: string }
      ).account_id,
    );
    database.sqlite.exec("UPDATE endfield_binding_accounts SET device_profile = '{\"version\":1}'");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const controller = new AbortController();

    let rejectSecondRead!: (error: Error) => void;
    let secondReadStarted!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      secondReadStarted = resolve;
    });
    const prepare = env.DB.prepare.bind(env.DB);
    let accountSelectCount = 0;
    vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      const stmt = prepare(sql);
      if (sql.includes("FROM endfield_binding_accounts WHERE account_id = ?1 AND uid = ?2")) {
        const originalBind = stmt.bind.bind(stmt);
        stmt.bind = (...values: unknown[]) => {
          const bound = originalBind(...values);
          const originalFirst = bound.first.bind(bound);
          bound.first = (async <T = unknown>() => {
            accountSelectCount += 1;
            if (accountSelectCount === 2) {
              secondReadStarted();
              return await new Promise<T | null>((_resolve, reject) => {
                rejectSecondRead = reject;
              });
            }
            return originalFirst<T>();
          }) as typeof bound.first;
          return bound;
        };
      }
      return stmt;
    });

    try {
      const read = readAccountCredentials({ uid: "user", accountId }, env, controller.signal);
      await secondStarted;
      controller.abort(new DOMException("canceled", "AbortError"));
      await expect(completesWhileHeld(read)).rejects.toBeInstanceOf(DOMException);
      rejectSecondRead(new Error("late D1 failure"));

      const alreadyAborted = new AbortController();
      alreadyAborted.abort(new DOMException("already aborted", "AbortError"));
      await expect(
        raceAbort(Promise.reject(new Error("already aborted target")), alreadyAborted.signal),
      ).rejects.toBeInstanceOf(DOMException);

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      rejectSecondRead?.(new Error("cleanup"));
    }
  });

  async function warmBindingAndPositionCaches() {
    const binding = await readBindingCredentials({ uid: "user" }, env);
    writePositionCache(env, getPositionCacheKey("user", binding.binding), {
      data: { pos: { x: 1, y: 0, z: 2 }, levelId: "outpost", isOnline: true, mapId: "map01" },
      refreshedAt: Date.now(),
    });
    const credentialRevisionBefore = getCredentialCache(env).revision;
    const locatorRevisionBefore = getLocatorCache(env).revision;
    expect(readDecryptedBindingCache(env, "user")).not.toBeNull();
    expect(getLocatorCache(env).positions.size).toBe(1);
    return { binding, credentialRevisionBefore, locatorRevisionBefore };
  }

  function holdAccountUpdateBatch() {
    let batchEntered!: () => void;
    const writeEntered = new Promise<void>((resolve) => {
      batchEntered = resolve;
    });
    let released = false;
    let releaseBatch!: () => void;
    const holdBatch = new Promise<void>((resolve) => {
      releaseBatch = () => {
        released = true;
        resolve();
      };
    });
    const repairStatements = new WeakSet<D1PreparedStatement>();
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      const stmt = prepare(sql);
      if (sql.includes("UPDATE endfield_binding_accounts")) {
        repairStatements.add(stmt);
        const originalBind = stmt.bind.bind(stmt);
        stmt.bind = (...values: unknown[]) => {
          const bound = originalBind(...values);
          repairStatements.add(bound);
          return bound;
        };
      }
      return stmt;
    });
    const batch = env.DB.batch.bind(env.DB);
    let held = false;
    vi.spyOn(env.DB, "batch").mockImplementation(async (statements) => {
      const results = await batch(statements);
      if (!held && statements.some((stmt) => repairStatements.has(stmt))) {
        held = true;
        batchEntered();
        await holdBatch;
      }
      return results;
    });
    return { writeEntered, releaseBatch, isReleased: () => released };
  }

  it("invalidates credential and position caches even when the caller aborts before a committed write returns", async () => {
    const { binding, credentialRevisionBefore, locatorRevisionBefore } =
      await warmBindingAndPositionCaches();
    const { writeEntered, releaseBatch } = holdAccountUpdateBatch();

    const controller = new AbortController();
    const dependencies = { env, recoveryScope: createCredentialRecoveryScope() };
    const recovery = recoverBindingCredentials(
      {
        uid: "user",
        rejectedCredentials: binding,
        rejection: new ApiError(401, "ENDFIELD_CREDENTIAL_REJECTED", "rejected"),
        signal: controller.signal,
      },
      dependencies,
    );
    try {
      await writeEntered;
      controller.abort(new DOMException("canceled during write", "AbortError"));
      await expect(completesWhileHeld(recovery)).rejects.toBeInstanceOf(DOMException);
      releaseBatch();
      await vi.waitFor(() => {
        expect(getCredentialCache(env).revision).toBeGreaterThan(credentialRevisionBefore);
        expect(getLocatorCache(env).revision).toBeGreaterThan(locatorRevisionBefore);
      });
      expect(readDecryptedBindingCache(env, "user")).toBeNull();
      expect(getLocatorCache(env).positions.size).toBe(0);
      expect(
        database.sqlite
          .prepare("SELECT revision FROM endfield_binding_accounts WHERE uid = 'user'")
          .get(),
      ).toEqual({ revision: 2 });
    } finally {
      releaseBatch();
      await Promise.allSettled([recovery]);
    }
  });

  it("rejects direct account credential reads immediately if aborted while WebCrypto decrypt is pending", async () => {
    const accountId = String(
      (
        database.sqlite
          .prepare("SELECT account_id FROM endfield_binding_accounts WHERE uid = 'user'")
          .get() as { account_id: string }
      ).account_id,
    );
    const controller = new AbortController();
    let decryptStarted!: () => void;
    const entered = new Promise<void>((resolve) => {
      decryptStarted = resolve;
    });
    let released = false;
    let releaseDecrypt!: () => void;
    const holdDecrypt = new Promise<void>((resolve) => {
      releaseDecrypt = () => {
        released = true;
        resolve();
      };
    });
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      decryptStarted();
      await holdDecrypt;
      return decrypt(...args);
    });

    const read = readAccountCredentials({ uid: "user", accountId }, env, controller.signal);
    try {
      await entered;
      controller.abort(new DOMException("canceled during decrypt", "AbortError"));
      const settled = await completesWhileHeld(
        read.then(
          () => ({ ok: true as const, released }),
          (error: unknown) => ({ ok: false as const, error, released }),
        ),
      );
      expect(settled.ok).toBe(false);
      expect(settled.released).toBe(false);
      expect((settled as { error: unknown }).error).toBeInstanceOf(DOMException);
    } finally {
      releaseDecrypt();
      await Promise.allSettled([read]);
    }
  });

  function createAgreePolicyApp() {
    return new Hono<AppEnv<{ requestId: string }>>()
      .onError(onAppError)
      .use(
        "*",
        createMiddleware<AppEnv<{ requestId: string }>>(async (c, next) => {
          c.set("requestId", "agree-policy-abort-request");
          await next();
        }),
      )
      .route("/locator", createLocatorRoutes());
  }

  it("invalidates credential and position caches on aborted POST /locator/agree-policy after profile repair commits", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { credentialRevisionBefore, locatorRevisionBefore } =
      await warmBindingAndPositionCaches();
    database.sqlite.exec("UPDATE endfield_binding_accounts SET device_profile = '{\"version\":1}'");
    const { writeEntered, releaseBatch, isReleased } = holdAccountUpdateBatch();
    const app = createAgreePolicyApp();

    const controller = new AbortController();
    const policyRequest = runWithAuthRequest(async () =>
      app.request(
        "http://localhost/locator/agree-policy",
        {
          method: "POST",
          headers: { ...identity.headers, "content-type": "application/json" },
          body: "{}",
          signal: controller.signal,
        },
        env,
      ),
    );
    pending.push(policyRequest);

    try {
      await writeEntered;
      controller.abort(new DOMException("canceled during agree-policy repair", "AbortError"));
      const settled = await completesWhileHeld(
        policyRequest.then((response) => ({ status: response.status, released: isReleased() })),
      );
      expect(settled).toEqual({ status: 500, released: false });
      expect(fetch).not.toHaveBeenCalled();

      releaseBatch();
      await vi.waitFor(() => {
        expect(getCredentialCache(env).revision).toBeGreaterThan(credentialRevisionBefore);
        expect(getLocatorCache(env).revision).toBeGreaterThan(locatorRevisionBefore);
      });
      expect(readDecryptedBindingCache(env, "user")).toBeNull();
      expect(getLocatorCache(env).positions.size).toBe(0);
      expect(
        database.sqlite
          .prepare("SELECT revision FROM endfield_binding_accounts WHERE uid = 'user'")
          .get(),
      ).toEqual({ revision: 2 });
    } finally {
      releaseBatch();
      await Promise.allSettled([policyRequest]);
    }
  });

  it("aborts POST /locator/agree-policy immediately when canceled while reading the request body", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const app = createAgreePolicyApp();
    const controller = new AbortController();

    let bodyReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      bodyReadStarted = resolve;
    });
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let released = false;
    let releaseBody!: () => void;
    const holdBody = new Promise<void>((resolve) => {
      releaseBody = () => {
        if (!released) {
          released = true;
          try {
            streamController?.enqueue(new TextEncoder().encode('{"bindingVersion":'));
            streamController?.close();
          } catch {
            // Ignore if stream is already closed/canceled.
          }
        }
        resolve();
      };
    });

    const bodyStream = new ReadableStream<Uint8Array>(
      {
        start(c) {
          streamController = c;
        },
        pull() {
          bodyReadStarted();
          return holdBody;
        },
      },
      { highWaterMark: 0 },
    );

    const requestInit = {
      method: "POST",
      headers: { ...identity.headers, "content-type": "application/json" },
      body: bodyStream,
      duplex: "half",
      signal: controller.signal,
    } as unknown as RequestInit;

    const policyRequest = runWithAuthRequest(async () =>
      app.request("http://localhost/locator/agree-policy", requestInit, env),
    );
    pending.push(policyRequest);

    try {
      await readStarted;
      controller.abort(new DOMException("canceled during upload", "AbortError"));
      const settled = await completesWhileHeld(
        policyRequest.then((response) => ({ status: response.status, released })),
      );
      expect(settled).toEqual({ status: 500, released: false });
      expect(fetch).not.toHaveBeenCalled();

      releaseBody();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      releaseBody();
      await Promise.allSettled([policyRequest]);
    }
  });
});
