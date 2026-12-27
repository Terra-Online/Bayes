import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as authFactory from "@/services/auth/betterAuth/createAuth";
import { serializeBrowserSessionCookie } from "@/services/auth/browserSession";
import { createMockBindings } from "@/test/bindings";
import { insertAuthenticatedUser, type AuthenticatedUserFixture } from "@/test/fixtures/auth";
import { createAuthCacheFixture, type AuthCacheFixture } from "@/test/fixtures/authCache";

import { invalidateSessionCache, resolveAuthIdentity } from "./session";

const overview = "/me/v1/overview";
const status = "/binding/v1/endfield/status";

describe("request-owned auth lookups", () => {
  let fixture: AuthCacheFixture;
  let owner: AuthenticatedUserFixture;
  beforeEach(() => {
    fixture = createAuthCacheFixture();
    owner = insertAuthenticatedUser(fixture.database.sqlite, {
      uid: crypto.randomUUID(),
      uid_number: 100001,
      email: "first@example.test",
      nickname: "First",
    });
  });
  afterEach(async () => {
    await fixture.close();
    vi.restoreAllMocks();
  });
  const sessionReads = () =>
    fixture.database.queries.filter((q) => /from "auth_sessions"/i.test(q.sql));
  const profileReads = () =>
    fixture.database.queries.filter((q) =>
      /^SELECT id, uid_number, .+ FROM users WHERE id =/i.test(q.sql),
    );

  it.each([undefined, "analytics=abc; cf_clearance=xyz"])(
    "avoids auth initialization without credentials (%s)",
    async (cookie) => {
      const requestHeaders = new Headers(cookie ? { cookie } : undefined);
      // Observational spy: construction is itself the precheck contract.
      const read = vi.spyOn(authFactory, "withSessionReader");
      await expect(
        resolveAuthIdentity(fixture.external.bindings, { cookie }),
      ).rejects.toMatchObject({ code: "SESSION_REQUIRED" });
      const response = await fixture.request(overview, requestHeaders);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: "SESSION_REQUIRED" });
      expect(read).not.toHaveBeenCalled();
      expect(fixture.database.queries).toHaveLength(0);
    },
  );

  it("shares and invalidates cached identity across equivalent query and Bearer credentials", async () => {
    const env = fixture.external.bindings;
    const query = { accessToken: `  ${owner.headers.authorization.slice(7)}  ` };
    await expect(resolveAuthIdentity(env, query)).resolves.toMatchObject({ uid: owner.user.uid });
    await expect(resolveAuthIdentity(env, owner.headers)).resolves.toMatchObject({
      uid: owner.user.uid,
    });
    expect(sessionReads()).toHaveLength(1);

    fixture.database.sqlite.exec("DELETE FROM auth_sessions");
    await expect(resolveAuthIdentity(env, query)).resolves.toMatchObject({ uid: owner.user.uid });
    invalidateSessionCache(env, owner.headers);
    await expect(resolveAuthIdentity(env, query)).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
  });

  it("reuses the Bearer cache across changes to non-session cookies", async () => {
    for (const headers of [
      { ...owner.headers, cookie: "analytics=first; cf_clearance=one" },
      owner.headers,
      { ...owner.headers, cookie: "cf_clearance=two; analytics=second" },
    ]) {
      expect((await fixture.request(overview, headers)).status).toBe(200);
    }
    expect({ sessions: sessionReads().length, profiles: profileReads().length }).toEqual({
      sessions: 1,
      profiles: 1,
    });
    const signedOut = await fixture.request(
      "/auth/v1/sign-out",
      { ...owner.headers, cookie: "analytics=last" },
      "POST",
    );
    expect(signedOut.status).toBe(200);
    expect((await fixture.request(overview, owner.headers)).status).toBe(401);
  });

  it("verifies mixed credentials on every read and clears both single-credential caches on sign-out", async () => {
    const env = fixture.external.bindings;
    const cookie = await serializeBrowserSessionCookie(authFactory.createAuth(env), {
      token: owner.headers.authorization.slice(7),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const browser = { cookie: cookie.split(";")[0] };
    const mixed = { ...browser, ...owner.headers };

    for (const headers of [mixed, owner.headers, browser, mixed]) {
      expect((await fixture.request(overview, headers)).status).toBe(200);
    }
    expect(sessionReads()).toHaveLength(4);
    expect(profileReads()).toHaveLength(4);

    expect((await fixture.request("/auth/v1/sign-out", mixed, "POST")).status).toBe(200);
    for (const headers of [owner.headers, browser]) {
      expect((await fixture.request(overview, headers)).status).toBe(401);
    }
  });

  it("does not join another request's pending identity lookup, and can retry failure", async () => {
    const gate = fixture.pauseRead("auth_sessions");
    const first = fixture.request(status, owner.headers);
    await gate.entered;
    // The identity-only helper is intentional: a completed HTTP profile would
    // mask a broken identity cache with the separate completed-user cache.
    let secondUid: string | undefined;
    const next = authFactory.runWithAuthRequest(async () => {
      const identity = await resolveAuthIdentity(fixture.external.bindings, owner.headers);
      expect(identity).toMatchObject({ uid: owner.user.uid, email: owner.user.email });
      secondUid = identity.uid;
    });
    await vi.waitFor(() => expect(secondUid).toBe(owner.user.uid));
    await next;
    expect(sessionReads()).toHaveLength(2);
    gate.fail(new Error("owner canceled"));
    expect((await first).status).toBe(500);
    await expect(
      resolveAuthIdentity(fixture.external.bindings, owner.headers),
    ).resolves.toMatchObject({ uid: owner.user.uid });
    expect(sessionReads()).toHaveLength(2);
    const completed = await fixture.request(status, owner.headers);
    expect(completed.status).toBe(200);
    expect(sessionReads()).toHaveLength(2);
  });

  it("does not join another request's pending profile lookup", async () => {
    const gate = fixture.pauseRead("users");
    const first = fixture.request(overview, owner.headers);
    await gate.entered;
    let second: Response | undefined;
    const next = fixture.request(overview, owner.headers).then((response) => {
      second = response;
    });
    await vi.waitFor(() => expect(second?.status).toBe(200));
    await next;
    expect(await second!.json()).toMatchObject({ user: { email: owner.user.email } });
    expect(profileReads()).toHaveLength(2);
    gate.fail(new Error("owner canceled"));
    expect((await first).status).toBe(500);
    const completed = await fixture.request(overview, owner.headers);
    expect(completed.status).toBe(200);
    expect(await completed.json()).toMatchObject({ user: { email: owner.user.email } });
    expect(profileReads()).toHaveLength(2);
  });

  it("isolates completed values by bindings/configuration and invalidates the right environment", async () => {
    const other = createAuthCacheFixture();
    try {
      const second = insertAuthenticatedUser(other.database.sqlite, {
        uid: "second",
        uid_number: 100002,
        email: "second@example.test",
      });
      // The exact credential is intentionally shared across distinct databases.
      other.database.sqlite
        .prepare("UPDATE auth_sessions SET token = ?")
        .run(owner.headers.authorization.slice(7));
      const env = fixture.external.bindings;
      const credentials = owner.headers;
      await expect(resolveAuthIdentity(env, credentials)).resolves.toMatchObject({
        uid: owner.user.uid,
      });
      await expect(
        resolveAuthIdentity(other.external.bindings, credentials),
      ).resolves.toMatchObject({
        uid: second.user.uid,
      });
      await expect(resolveAuthIdentity(env, credentials)).resolves.toMatchObject({
        uid: owner.user.uid,
      });
      invalidateSessionCache(env, credentials);
      fixture.database.sqlite.exec("DELETE FROM auth_sessions");
      other.database.sqlite.exec("DELETE FROM auth_sessions");
      await expect(resolveAuthIdentity(env, credentials)).rejects.toMatchObject({
        code: "TOKEN_EXPIRED",
      });
      await expect(
        resolveAuthIdentity(other.external.bindings, credentials),
      ).resolves.toMatchObject({
        uid: "second",
      });
      other.external.bindings.BETTER_AUTH_SECRET = "rotated-secret-at-least-32-characters-long";
      await expect(resolveAuthIdentity(other.external.bindings, credentials)).rejects.toMatchObject(
        {
          code: "TOKEN_EXPIRED",
        },
      );
    } finally {
      await other.close();
    }
  });

  it("keeps completed auth values when an unrelated binding wrapper changes", async () => {
    const env = fixture.external.bindings;
    const credentials = owner.headers;
    await resolveAuthIdentity(env, credentials);
    const next = {
      ...env,
      OEM_KV: {} as KVNamespace,
      OEM_ID_MAILS: createMockBindings({ DB: env.DB }).idMails,
      UPSTASH_REDIS_REST_URL: "https://unrelated.example",
      UPSTASH_REDIS_REST_TOKEN: "unrelated-token",
    };
    fixture.database.sqlite.exec("DELETE FROM auth_sessions");
    await expect(resolveAuthIdentity(next, credentials)).resolves.toMatchObject({
      uid: owner.user.uid,
      email: owner.user.email,
    });
    expect(sessionReads()).toHaveLength(1);
  });

  it("never substitutes a warm cached account for a freshly verified different user", async () => {
    expect((await fixture.request(overview, owner.headers)).status).toBe(200);
    const second = insertAuthenticatedUser(fixture.database.sqlite, {
      uid: "second",
      uid_number: 100002,
      email: "second@example.test",
    });
    fixture.database.sqlite
      .prepare("UPDATE auth_sessions SET userId = ? WHERE token = ?")
      .run(second.user.uid, owner.headers.authorization.slice(7));
    const response = await fixture.request("/auth/v1/session", owner.headers);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      user: { uid: "100002AA", email: second.user.email },
    });
  });

  it.each([status, "/auth/v1/session"])(
    "does not repopulate a revoked cache from a pending %s lookup",
    async (path) => {
      // A freshly issued session needs no renewal. Otherwise the deleted row
      // makes renewal fail before the profile cache write this race exercises.
      if (path === "/auth/v1/session") {
        fixture.database.sqlite.exec(
          "UPDATE auth_sessions SET expiresAt = datetime('now', '+180 days')",
        );
      }
      const gate = fixture.pauseRead("auth_sessions");
      const first = fixture.request(path, owner.headers);
      await gate.entered;
      const revoked = await fixture.request("/auth/v1/sign-out", owner.headers, "POST");
      expect(revoked.status).toBe(200);
      expect(fixture.database.sqlite.prepare("SELECT id FROM auth_sessions").all()).toEqual([]);
      const readsAfterSignOut = sessionReads().length;
      gate.release();
      expect((await first).status).toBe(200);
      const response = await fixture.request(status, owner.headers);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: "TOKEN_EXPIRED" });
      expect(sessionReads()).toHaveLength(readsAfterSignOut + 1);
    },
  );
});
