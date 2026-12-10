import { createHash } from "node:crypto";

import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "@/app";
import * as betterAuth from "@/services/auth/betterAuth";
import { completeNativeOAuth } from "@/services/auth/native/web";
import { insertAuthUser } from "@/test/fixtures/auth";
import {
  createSessionAuthFixture,
  loginWithGithub,
  type SessionAuthFixture,
} from "@/test/fixtures/sessionAuth";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, exports: {} }));
vi.mock("@cloudflare/containers", () => ({ getRandom: vi.fn() }));

const redis = vi.hoisted(() => ({
  zremrangebyscore: vi.fn(async () => 0),
  zcard: vi.fn(async () => 0),
  zadd: vi.fn(async () => 1),
  expire: vi.fn(async () => 1),
  set: vi.fn(async () => "OK"),
}));
vi.mock("@upstash/redis", () => ({
  Redis: class {
    constructor() {
      return redis;
    }
  },
}));

const api = "https://api.opendfieldmap.org";
const issuer = "https://appleid.apple.com";
const bundle = "com.terraonline.oemios";
const verifier = "A".repeat(43);
const state = "s".repeat(43);
const authorizationCode = "apple-authorization-code";
const digest = (value: string) => createHash("sha256").update(value).digest();
const challenge = digest(verifier).toString("base64url");
const uuid = "62af735a-91ca-4985-964d-7bebca5d3e4c";
const path = "/auth/v1/native";

let primary: Awaited<ReturnType<typeof generateKeyPair>>;
let rotated: Awaited<ReturnType<typeof generateKeyPair>>;
let primaryJwk: JWK;
let rotatedJwk: JWK;

beforeAll(async () => {
  [primary, rotated] = await Promise.all([
    generateKeyPair("RS256", { extractable: true }),
    generateKeyPair("RS256", { extractable: true }),
  ]);
  primaryJwk = { ...(await exportJWK(primary.publicKey)), kid: "primary", alg: "RS256" };
  rotatedJwk = { ...(await exportJWK(rotated.publicKey)), kid: "rotated", alg: "RS256" };
});

describe("native iOS authentication", () => {
  let fixture: SessionAuthFixture;
  let app: ReturnType<typeof createApp>;
  let testNumber = 0;
  let keys: JWK[];
  let failKeys: "unavailable" | "timeout" | undefined;
  let keyRequests: number;
  let googleToken: string;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-01T00:00:00Z") + ++testNumber * 900_000);
    fixture = createSessionAuthFixture(api);
    app = createApp();
    keys = [primaryJwk];
    failKeys = undefined;
    keyRequests = 0;
    const github = fixture.oauthFetch.getMockImplementation()!;
    fixture.oauthFetch.mockImplementation(async (input, init) => {
      const url = new Request(input, init).url;
      switch (url) {
        case `${issuer}/auth/keys`:
          keyRequests++;
          if (failKeys === "timeout") {
            throw new DOMException("Timed out", "TimeoutError");
          }
          if (failKeys === "unavailable") {
            return new Response(null, { status: 502 });
          }
          return Response.json({ keys });
        case "https://oauth2.googleapis.com/token":
          return Response.json({
            id_token: googleToken,
            access_token: "google-test",
            token_type: "bearer",
          });
        case "https://www.googleapis.com/oauth2/v3/certs":
          return Response.json({ keys: [primaryJwk] });
        case "https://discord.com/api/oauth2/token":
          return Response.json({ access_token: "discord-test", token_type: "bearer" });
        case "https://discord.com/api/users/%40me":
          return Response.json({
            id: "123456789012345678",
            username: "DiscordUser",
            email: "discord@example.com",
            verified: true,
            avatar: null,
            discriminator: "0",
          });
        default:
          return github(input, init);
      }
    });
  });

  afterEach(() => {
    fixture.database.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function request(
    url: string,
    body?: object,
    headers?: HeadersInit,
    method?: string,
    executionCtx?: Pick<ExecutionContext, "waitUntil">,
  ) {
    const merged = new Headers(headers);
    merged.set("cf-connecting-ip", `198.51.100.${testNumber}`);
    if (body) {
      merged.set("content-type", "application/json");
    }
    return betterAuth.runWithAuthRequest(() =>
      app.request(
        url.startsWith("/") ? api + url : url,
        {
          method: method ?? (body ? "POST" : "GET"),
          headers: merged,
          body: body && JSON.stringify(body),
        },
        fixture.env,
        executionCtx as ExecutionContext | undefined,
      ),
    );
  }

  async function error(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(response.headers.has("set-auth-token")).toBe(false);
    expect(await response.json()).toMatchObject({ code });
  }

  async function redirect(response: Response) {
    expect(response.status).toBe(302);
    const headers: [string, string][] = [];
    response.headers.forEach((value, name) => {
      if (name !== "location") {
        headers.push([name, value]);
      }
    });
    expect(headers).toEqual([
      ["cache-control", "private, no-store"],
      ["referrer-policy", "no-referrer"],
    ]);
    expect(await response.text()).toBe("");
    return new URL(response.headers.get("location")!);
  }

  async function start(provider = "github", origin = api) {
    const response = await request(origin + path + "/start", { provider, state, challenge });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    return ((await response.json()) as { url: string }).url;
  }

  async function beginApple(origin = api) {
    const response = await request(origin + path + "/apple/challenge", {});
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const data = (await response.json()) as { attemptId: string; nonce: string; expiresAt: string };
    expect(data.attemptId).toMatch(/^[a-f\d-]{36}$/);
    expect(data.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(data.expiresAt) - Date.now()).toBe(300_000);
    return data;
  }

  async function appleToken(nonce: string, claims: JWTPayload = {}, kid = "primary") {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      aud: fixture.env.APPLE_BUNDLE_ID ?? bundle,
      sub: "apple-subject",
      iat: now,
      exp: now + 120,
      nonce: digest(nonce).toString("hex"),
      email: "First.Last@Example.com",
      email_verified: "true",
      c_hash: digest(authorizationCode).subarray(0, 16).toString("base64url"),
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid })
      .sign(kid === "rotated" ? rotated.privateKey : primary.privateKey);
  }

  function appleExchange(attemptId: string, identityToken: string, origin = api, fields = {}) {
    return request(origin + path + "/apple/exchange", {
      attemptId,
      identityToken,
      authorizationCode,
      ...fields,
    });
  }

  async function session(response: Response, email: string, origin = api) {
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.getSetCookie()).toHaveLength(1);
    const cookie = response.headers.getSetCookie()[0]!;
    const exchanged = (await response.json()) as { user: { uid: string; email: string } };
    expect(exchanged.user).toMatchObject({ email, uid: expect.stringMatching(/^\d+[A-Z0-9]{2}$/) });
    const current = await request(origin + "/auth/v1/session", undefined, {
      cookie: cookie.split(";")[0]!,
    });
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual({ user: exchanged.user });
    return { cookie, uid: exchanged.user.uid };
  }

  it.each([
    ["/start", { state, challenge, provider: "apple" }],
    ["/start", { state, challenge, provider: "google", unexpected: "field" }],
    ["/exchange", { code: uuid, verifier, token: "unexpected" }],
    ["/apple/challenge", { nonce: "client-owned" }],
    [
      "/apple/exchange",
      { attemptId: uuid, identityToken: "jwt", authorizationCode, nonce: "unexpected" },
    ],
    ["/forget-password", { email: "missing@example.com", redirectTo: "https://foreign.example" }],
  ])("rejects extra or invalid inputs to %s", async (endpoint, body) => {
    await error(await request(path + endpoint, body), 422, "VALIDATION_ERROR");
  });

  it.each(["github", "discord", "google"])(
    "completes a %s OAuth round-trip using only the issued cookie",
    async (provider) => {
      fixture.env.TRUSTED_ORIGINS = "https://frontend.example.com";
      const authorize = await start(provider);
      const providerUrl = await redirect(
        await request(authorize, undefined, {
          cookie: "untrusted=1",
          authorization: "Bearer untrusted",
          referer: "https://foreign.example/path",
        }),
      );
      const providerState = providerUrl.searchParams.get("state")!;
      const callback = providerUrl.searchParams.get("redirect_uri")!;
      expect(callback).toBe(`${api}/auth/v1/callback/${provider}`);
      if (provider === "google") {
        googleToken = await new SignJWT({
          sub: "google-subject",
          email: "google@example.com",
          email_verified: true,
          name: "Google User",
          nonce: providerUrl.searchParams.get("nonce") ?? undefined,
        })
          .setProtectedHeader({ alg: "RS256", kid: "primary" })
          .setIssuer("https://accounts.google.com")
          .setAudience(fixture.env.GOOGLE_CLIENT_ID!)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(primary.privateKey);
      }
      const callbackUrl = `${callback}?code=test-code&state=${encodeURIComponent(providerState)}`;
      const handoff = await redirect(await request(callbackUrl));
      expect(handoff.origin).toBe("null");
      expect(`${handoff.protocol}//${handoff.host}${handoff.pathname}`).toBe(
        `${bundle}://auth/callback`,
      );
      expect(handoff.searchParams.get("state")).toBe(state);
      const code = handoff.searchParams.get("code")!;
      fixture.env.NATIVE_API_ORIGINS = "https://other-api.example.com";
      await error(
        await request("https://other-api.example.com" + path + "/exchange", { code, verifier }),
        400,
        "INVALID_TOKEN",
      );
      await error(
        await request(path + "/exchange", { code, verifier: "B".repeat(43) }),
        400,
        "INVALID_TOKEN",
      );
      const exchanged = await Promise.all([
        request(path + "/exchange", { code, verifier }),
        request(path + "/exchange", { code, verifier }),
      ]);
      expect(exchanged.map((item) => item.status).sort()).toEqual([200, 400]);
      const email = provider === "github" ? "session@example.com" : `${provider}@example.com`;
      const winner = await session(
        exchanged.find((item) => item.ok)!,
        email,
      );
      expect(winner.cookie).toContain("Partitioned");
      await error(
        exchanged.find((item) => !item.ok)!,
        400,
        "INVALID_TOKEN",
      );
      await error(await request(callbackUrl), 400, "INVALID_TOKEN");
    },
  );

  it("keeps browser CHIPS sign-in and its distinct handoff working", async () => {
    const { initiated, callback, cookie } = await loginWithGithub(
      fixture,
      "https://opendfieldmap.org",
      api,
    );
    expect(
      initiated.headers.getSetCookie().find((value) => value.includes("oauth_exchange_proof")),
    ).toContain("Partitioned");
    expect(cookie).toContain("Partitioned");
    expect(new URL(callback.headers.get("location")!).searchParams.get("auth_code")).toBeTruthy();
  });

  it.each([
    [api, "https://api.opendfieldmap.cn"],
    ["http://192.168.1.10:8787", "http://192.168.1.11:8787"],
  ])(
    "completes social OAuth via canonical origin %s and app alias %s",
    async (canonical, alias) => {
      fixture.env.BETTER_AUTH_URL = canonical;
      fixture.env.NATIVE_API_ORIGINS = alias;

      const authorize = await start("github", alias);
      expect(new URL(authorize).origin).toBe(alias);
      const provider = await redirect(await request(authorize));
      const callback = new URL(provider.searchParams.get("redirect_uri")!);
      expect(callback.href).toBe(canonical + "/auth/v1/callback/github");
      callback.searchParams.set("code", "test-code");
      callback.searchParams.set("state", provider.searchParams.get("state")!);
      const handoff = await redirect(await request(callback.href));
      expect(handoff.searchParams.get("state")).toBe(state);
      const { cookie } = await session(
        await request(alias + path + "/exchange", {
          code: handoff.searchParams.get("code"),
          verifier,
        }),
        "session@example.com",
        alias,
      );
      expect(/;\s*Secure\b/i.test(cookie)).toBe(canonical.startsWith("https:"));
    },
  );

  it.each([
    [api, "http://api-alias.example:8787"],
    ["http://127.0.0.1:8787", "https://api-alias.example"],
  ])(
    "rejects native requests when canonical origin %s and alias %s differ in scheme",
    async (canonical, alias) => {
      fixture.env.BETTER_AUTH_URL = canonical;
      fixture.env.NATIVE_API_ORIGINS = alias;
      for (const [endpoint, body] of [
        ["/start", { provider: "github", state, challenge }],
        ["/apple/challenge", {}],
        ["/forget-password", { email: "missing@example.com" }],
      ] as const) {
        await error(await request(alias + path + endpoint, body), 403, "ORIGIN_NOT_ALLOWED");
      }
      expect(fixture.database.sqlite.prepare("SELECT id FROM auth_verifications").all()).toEqual(
        [],
      );
    },
  );

  it("rejects social start and authorize on a LAN alias with a loopback callback", async () => {
    const lan = "http://192.168.1.10:8787";
    fixture.env.BETTER_AUTH_URL = lan;
    fixture.env.NATIVE_API_ORIGINS = lan;
    const authorize = await start("github", lan);

    fixture.env.BETTER_AUTH_URL = "http://127.0.0.1:8787";
    for (const response of [
      await request(lan + path + "/start", { provider: "github", state, challenge }),
      await request(authorize),
    ]) {
      expect(await response.clone().json()).toMatchObject({
        message: "Social sign-in requires a device-reachable BETTER_AUTH_URL callback origin.",
      });
      await error(response, 403, "ORIGIN_NOT_ALLOWED");
    }
    fixture.env.BETTER_AUTH_URL = lan;
    await redirect(await request(authorize));
  });

  it("checks HEAD, duplicates, app authority and one-time authorization before a provider redirect", async () => {
    fixture.env.BETTER_AUTH_URL = "http://127.0.0.1:8787";
    const localhost = "http://localhost:8787";
    const loopback = fixture.env.BETTER_AUTH_URL;
    const url = await start("github", localhost);
    expect(url).toMatch(/^http:\/\/localhost:8787\/auth\/v1\/native\/authorize\?attempt=/);
    const queries = fixture.database.queries.length;
    const head = await request(url, undefined, undefined, "HEAD");
    expect(head.status).toBe(405);
    expect(head.headers.get("cache-control")).toBe("private, no-store");
    expect(fixture.database.queries).toHaveLength(queries);
    await error(await request(url + "&attempt=" + uuid), 422, "VALIDATION_ERROR");
    await error(
      await request(loopback + new URL(url).pathname + new URL(url).search),
      400,
      "INVALID_TOKEN",
    );
    const race = await Promise.all([request(url), request(url)]);
    expect(race.map((response) => response.status).sort()).toEqual([302, 400]);
    expect(
      new URL(
        race.find((response) => response.status === 302)!.headers.get("location")!,
      ).searchParams.get("redirect_uri"),
    ).toBe(loopback + "/auth/v1/callback/github");
    await error(
      await request(
        "http://other.example:8787" + path + "/start",
        { provider: "github", state, challenge },
        {
          "x-forwarded-host": "localhost:8787",
          "x-forwarded-proto": "http",
        },
      ),
      403,
      "ORIGIN_NOT_ALLOWED",
    );
  });

  it("keeps configured LAN authority spelling and issues HTTP cookies usable by Swift", async () => {
    const lan = "http://Canvas-MacBook-Pro.local:8787";
    fixture.env.BETTER_AUTH_URL = lan;
    fixture.env.NATIVE_API_ORIGINS = `${lan}, http://other.local:8787`;
    expect((await start("github", lan)).startsWith(`${lan}${path}/authorize?`)).toBe(true);
    const attempt = await beginApple(lan);
    const token = await appleToken(attempt.nonce);
    await error(
      await appleExchange(attempt.attemptId, token, "http://other.local:8787"),
      400,
      "INVALID_TOKEN",
    );
    const { cookie } = await session(
      await appleExchange(attempt.attemptId, token, lan),
      "first.last@example.com",
      lan,
    );
    expect(cookie).not.toMatch(/;\s*(Secure|Partitioned)\b/i);
  });

  it("correlates native provider denial and rejects visits to the reserved URLs", async () => {
    const providerUrl = await redirect(await request(await start()));
    const providerState = providerUrl.searchParams.get("state")!;
    for (const endpoint of ["complete", "error"]) {
      await error(await request(`${path}/${endpoint}?pending=${uuid}`), 400, "INVALID_TOKEN");
    }
    const callback =
      "/auth/v1/callback/github?" +
      new URLSearchParams({
        state: providerState,
        error: "access_denied",
        error_description: "private provider detail",
      });
    const handoff = await redirect(await request(callback));
    expect([...handoff.searchParams]).toEqual([
      ["error", "AUTH_FLOW_FAILED"],
      ["state", state],
    ]);
    expect(
      fixture.database.sqlite
        .prepare(
          "SELECT identifier, value, expiresAt FROM auth_verifications WHERE identifier GLOB 'native:*'",
        )
        .all(),
    ).toEqual([
      {
        identifier: `native:state:${digest(providerState).toString("hex")}`,
        value: JSON.stringify({ provider: "github" }),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    ]);
    await error(await request(callback), 400, "INVALID_TOKEN");
    vi.setSystemTime(Date.now() + 600_000);
    await beginApple();
    expect(
      fixture.database.sqlite
        .prepare("SELECT id FROM auth_verifications WHERE identifier GLOB 'native:state:*'")
        .all(),
    ).toEqual([]);
  });

  it.each([
    `${api}${path}/complete/?pending=${uuid}`,
    `${api}${path}/other`,
    path,
    `https://api.opendfieldmap.cn/auth/v1/%6eative%2fother%ZZ`,
  ])("strips auth headers from malformed reserved callback redirect %s", async (location) => {
    fixture.env.NATIVE_API_ORIGINS = "https://api.opendfieldmap.cn";
    vi.spyOn(betterAuth, "invokeBetterAuthHandler").mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: {
          location,
          "set-cookie": "session_token=credential; Secure; HttpOnly",
          "set-auth-token": "credential",
        },
      }),
    );
    await error(await request("/auth/v1/callback/github?state=unmatched"), 400, "INVALID_TOKEN");
  });

  it("fails closed on malformed, uncorrelated and stale reserved redirects, even with credentials", async () => {
    const providerUrl = await redirect(await request(await start()));
    const providerState = providerUrl.searchParams.get("state")!;
    const row = fixture.database.sqlite
      .prepare("SELECT value FROM auth_verifications WHERE identifier NOT GLOB 'native:*'")
      .get()!;
    const location = (JSON.parse(String(row.value)) as { callbackURL: string }).callbackURL;
    const callback = new URL(`${api}/auth/v1/callback/github?state=${providerState}`);
    const consume = (
      destination: string,
      incoming = callback,
      provider = "github",
      token: string | null = "credential",
    ) =>
      completeNativeOAuth(
        fixture.env,
        incoming,
        provider,
        new Response(null, {
          status: 302,
          headers: { location: destination, "set-auth-token": "credential" },
        }),
        () => token,
      );
    for (const invalid of [
      location + "&pending=" + uuid,
      location + "#",
      location.replace("://", "://user@"),
      location.replace("://", ":///@"),
      location.replace(api, "https://foreign.example"),
    ]) {
      await expect(consume(invalid)).rejects.toMatchObject({ status: 400, code: "INVALID_TOKEN" });
    }
    await expect(
      consume(location, new URL(callback.href + "&state=duplicate")),
    ).rejects.toMatchObject({ status: 400 });
    await expect(consume(location, callback, "google")).rejects.toMatchObject({ status: 400 });
    const correlated = await consume(location, callback, "github", null);
    expect((await redirect(correlated!)).searchParams.get("error")).toBe("AUTH_FLOW_FAILED");
    await expect(consume(location)).rejects.toMatchObject({ status: 400 });
  });

  it("rotates a pending OAuth row only once when callback handoffs race", async () => {
    const provider = await redirect(await request(await start()));
    const callback = new URL(provider.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", provider.searchParams.get("state")!);
    const { sqlite } = fixture.database;
    const stateRow = sqlite
      .prepare("SELECT value FROM auth_verifications WHERE identifier NOT GLOB 'native:*'")
      .get()!;
    const pending = sqlite
      .prepare("SELECT id FROM auth_verifications WHERE identifier GLOB 'native:pending:*'")
      .get()!;
    const location = (JSON.parse(String(stateRow.value)) as { callbackURL: string }).callbackURL;
    const produce = () =>
      completeNativeOAuth(
        fixture.env,
        callback,
        "github",
        new Response(null, { status: 302, headers: { location } }),
        () => "synthetic-session",
      );
    const results = await Promise.allSettled([produce(), produce()]);
    const winner = results.find((result) => result.status === "fulfilled");
    const loser = results.find((result) => result.status === "rejected");
    expect(loser?.reason).toMatchObject({ status: 400, code: "INVALID_TOKEN" });
    expect((await redirect(winner!.value!)).searchParams.has("code")).toBe(true);
    expect(
      sqlite
        .prepare("SELECT id FROM auth_verifications WHERE identifier GLOB 'native:code:*'")
        .all(),
    ).toEqual([pending]);
  });

  it("creates a new Apple profile atomically and signs in a returning subject without email", async () => {
    fixture.env.APPLE_BUNDLE_ID = "com.example.test-oem";
    const attempt = await beginApple();
    const identityToken = await appleToken(attempt.nonce);
    const requests = await Promise.all([
      appleExchange(attempt.attemptId, identityToken, api, {
        fullName: { givenName: "First", familyName: "Last", nickname: "Chosen" },
      }),
      appleExchange(attempt.attemptId, identityToken, api, { fullName: { nickname: "Chosen" } }),
    ]);
    expect(requests.map((response) => response.status).sort()).toEqual([200, 400]);
    const initial = await session(
      requests.find((response) => response.ok)!,
      "first.last@example.com",
    );
    expect(
      fixture.database.sqlite.prepare("SELECT name, nickname_confirmed FROM users").get(),
    ).toEqual({
      name: "Chosen",
      nickname_confirmed: 0,
    });
    const returning = await beginApple();
    const credential = await appleToken(returning.nonce, {
      email: undefined,
      email_verified: undefined,
      c_hash: undefined,
    });
    const next = await session(
      await appleExchange(returning.attemptId, credential),
      "first.last@example.com",
    );
    expect(next.uid).toBe(initial.uid);
    expect(fixture.database.sqlite.prepare("SELECT id FROM users").all()).toHaveLength(1);
  });

  it("links a verified email and lists and unlinks Apple using the native session", async () => {
    const { sqlite } = fixture.database;
    insertAuthUser(sqlite, { id: "existing", email: "first.last@example.com" });
    sqlite.exec(
      "INSERT INTO auth_accounts (id, accountId, providerId, userId) VALUES ('gh', 'user-gh', 'github', 'existing')",
    );
    const attempt = await beginApple();
    const identity = await appleToken(attempt.nonce, { email_verified: true });
    const { cookie } = await session(
      await appleExchange(attempt.attemptId, identity),
      "first.last@example.com",
    );
    expect(
      sqlite.prepare("SELECT userId FROM auth_accounts WHERE providerId = 'apple'").get(),
    ).toEqual({ userId: "existing" });
    const headers = { cookie: cookie.split(";")[0]! };
    const list = await request("/auth/v1/list-accounts", undefined, headers);
    expect(await list.json()).toMatchObject({
      accounts: expect.arrayContaining([
        { provider: "apple", linkedAt: expect.any(String), unlinkable: true },
      ]),
    });
    const unlink = await request("/auth/v1/unlink-account", { provider: "apple" }, headers);
    expect(unlink.status).toBe(200);
    expect(sqlite.prepare("SELECT providerId FROM auth_accounts").all()).toEqual([
      { providerId: "github" },
    ]);
  });

  it("rejects missing or unverified Apple email and an unverified local match", async () => {
    insertAuthUser(fixture.database.sqlite, { id: "existing", email: "first.last@example.com" });
    fixture.database.sqlite.exec("UPDATE users SET email_verified = 0");
    for (const claims of [{ email: undefined }, { email_verified: "false" }]) {
      const attempt = await beginApple();
      await error(
        await appleExchange(attempt.attemptId, await appleToken(attempt.nonce, claims)),
        403,
        "ACCESS_DENIED",
      );
    }
    const attempt = await beginApple();
    await error(
      await appleExchange(attempt.attemptId, await appleToken(attempt.nonce)),
      409,
      "ACCOUNT_NOT_LINKED",
    );
    expect(fixture.database.sqlite.prepare("SELECT id FROM auth_accounts").all()).toEqual([]);
  });

  it("guards concurrent links of different Apple subjects to a verified owner", async () => {
    insertAuthUser(fixture.database.sqlite, { id: "existing", email: "first.last@example.com" });
    const first = await beginApple();
    const second = await beginApple();
    const [firstToken, secondToken] = await Promise.all([
      appleToken(first.nonce),
      appleToken(second.nonce, { sub: "different-subject" }),
    ]);
    const responses = await Promise.all([
      appleExchange(first.attemptId, firstToken),
      appleExchange(second.attemptId, secondToken),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    await error(
      responses.find((response) => !response.ok)!,
      409,
      "PROVIDER_CONFLICT",
    );
    expect(fixture.database.sqlite.prepare("SELECT id FROM auth_accounts").all()).toHaveLength(1);
  });

  it("rejects bad Apple JWT claims without consuming the challenge", async () => {
    const attempt = await beginApple();
    const now = Math.floor(Date.now() / 1000);
    const invalid = [
      { iss: "https://foreign.example" },
      { aud: "other-bundle" },
      { aud: [bundle] },
      { exp: now - 1 },
      { iat: now - 61 },
      { iat: now + 61 },
      { iat: now + 10, exp: now + 9 },
      { sub: "" },
      { nonce: digest(digest(attempt.nonce).toString("hex")).toString("hex") },
      { c_hash: "bad" },
    ];
    for (const claims of invalid) {
      await error(
        await appleExchange(attempt.attemptId, await appleToken(attempt.nonce, claims)),
        401,
        "INVALID_TOKEN",
      );
    }
    await error(
      await appleExchange(attempt.attemptId, await appleToken(attempt.nonce, {}, "")),
      401,
      "INVALID_TOKEN",
    );
    await session(
      await appleExchange(attempt.attemptId, await appleToken(attempt.nonce)),
      "first.last@example.com",
    );
  });

  it("recovers from Apple JWKS outages and rotation while keeping the attempt retryable", async () => {
    const first = await beginApple();
    const token = await appleToken(first.nonce);
    failKeys = "unavailable";
    await error(await appleExchange(first.attemptId, token), 503, "DEPENDENCY_UNAVAILABLE");
    failKeys = "timeout";
    await error(await appleExchange(first.attemptId, token), 504, "TIMEOUT");
    failKeys = undefined;
    await session(await appleExchange(first.attemptId, token), "first.last@example.com");

    const next = await beginApple();
    const nextToken = await appleToken(next.nonce, {}, "rotated");
    keys = [rotatedJwk];
    await error(await appleExchange(next.attemptId, nextToken), 401, "INVALID_TOKEN");
    expect(keyRequests).toBe(3);
    vi.setSystemTime(Date.now() + 30_001);
    await session(await appleExchange(next.attemptId, nextToken), "first.last@example.com");
    expect(keyRequests).toBe(4);
  });

  it("rolls back the UID and user when the Apple account insert fails", async () => {
    const { sqlite } = fixture.database;
    const sequence = sqlite.prepare("SELECT COUNT(*) AS count FROM user_uid_sequence").get();
    sqlite.exec(`CREATE TRIGGER fail_apple BEFORE INSERT ON auth_accounts
      WHEN NEW.providerId = 'apple' BEGIN SELECT RAISE(ABORT, 'forced insert failure'); END`);
    const attempt = await beginApple();
    await error(
      await appleExchange(attempt.attemptId, await appleToken(attempt.nonce)),
      500,
      "INTERNAL_ERROR",
    );
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM user_uid_sequence").get()).toEqual(
      sequence,
    );
    expect(sqlite.prepare("SELECT id FROM users").all()).toEqual([]);
    expect(sqlite.prepare("SELECT id FROM auth_sessions").all()).toEqual([]);
  });

  it("revokes a newly issued Apple session if the unified profile read fails", async () => {
    const { sqlite } = fixture.database;
    insertAuthUser(sqlite, { id: "existing", email: "first.last@example.com" });
    sqlite.exec("UPDATE users SET last_active = '2000-01-01 00:00:00'");
    sqlite.exec(`CREATE TRIGGER reject_activity BEFORE UPDATE OF last_active ON users
      BEGIN SELECT RAISE(ABORT, 'forced profile read failure'); END`);
    const attempt = await beginApple();
    await error(
      await appleExchange(attempt.attemptId, await appleToken(attempt.nonce)),
      500,
      "INTERNAL_ERROR",
    );
    expect(sqlite.prepare("SELECT id FROM auth_sessions").all()).toEqual([]);
  });

  it("accepts the native password-reset body and preserves the enumeration-resistant response", async () => {
    fixture.env.TRUSTED_ORIGINS = "https://frontend.example.com";
    const response = await request(path + "/forget-password", {
      email: "missing@example.com",
      locale: "en",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({ status: true, message: expect.any(String) });
    expect(redis.set).toHaveBeenCalledWith(
      expect.stringContaining("rate:reset-send:email-cooldown:"),
      expect.any(String),
      { nx: true, ex: 100 },
    );
  });

  it.each(["delivered", "rejected"] as const)(
    "acknowledges known and unknown reset emails before background delivery is %s",
    async (outcome) => {
      const { email } = insertAuthUser(fixture.database.sqlite, { id: "reset-owner" });
      const resetUrl = "https://reset.example.com/native-password";
      fixture.env.NATIVE_RESET_PASSWORD_URL = resetUrl;
      fixture.env.EMAIL_PROVIDER_MODE = "cloudflare_only";
      let releaseDelivery!: () => void;
      const deliveryGate = new Promise<void>((resolve) => {
        releaseDelivery = resolve;
      });
      const mailError = new Error("Mail service unavailable");
      const send = vi.spyOn(fixture.env.OEM_ID_MAILS, "send").mockImplementation(async () => {
        await deliveryGate;
        if (outcome === "rejected") {
          throw mailError;
        }
        return { messageId: "delivered" };
      });
      const tasks: Promise<unknown>[] = [];
      const executionCtx = { waitUntil: (task: Promise<unknown>) => void tasks.push(task) };
      const reset = async (email: string) =>
        request(
          path + "/forget-password",
          { email, locale: "en" },
          undefined,
          "POST",
          executionCtx,
        );

      const unknown = await reset("unknown@example.com");
      expect(unknown.status).toBe(200);
      expect(unknown.headers.get("cache-control")).toBe("private, no-store");
      const generic = await unknown.json();
      expect(generic).toMatchObject({ status: true, message: expect.any(String) });
      expect(send).not.toHaveBeenCalled();
      expect(tasks).toHaveLength(0);

      let acknowledged = false;
      const registered = reset(email).then((response) => {
        acknowledged = true;
        return response;
      });
      try {
        await vi.waitFor(() => expect(acknowledged).toBe(true), { timeout: 2000 });
        const response = await registered;
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(await response.json()).toEqual(generic);
        expect(tasks).toHaveLength(1);
      } finally {
        releaseDelivery();
        await registered;
        await Promise.all(tasks);
      }

      expect(send).toHaveBeenCalledTimes(1);
      const message = send.mock.calls[0]![0];
      expect(message).toMatchObject({ to: email, text: expect.any(String) });
      const link = "text" in message && message.text?.match(/https:\/\/\S+/)?.[0];
      expect(link && new URL(link).searchParams.get("callbackURL")).toBe(resetUrl);
      if (outcome === "rejected") {
        expect(console.error).toHaveBeenCalledWith(
          "[auth][reset-password] background delivery failed",
          expect.objectContaining({ message: expect.stringContaining(mailError.message) }),
        );
      }
    },
  );
});
