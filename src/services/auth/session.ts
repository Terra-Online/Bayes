// To avoid confusion between Hono's request and Better Auth's inputs and outputs,
// we use explicit data for this module's interface. HTTP objects stay inside this module.

import { ApiError } from "@/lib/errors";
import { readSessionUser, formatPublicUid } from "@/repositories/users";
import {
  buildSessionCredentialHeaders,
  hasSessionCookie,
  hasSessionCredentials,
  sameAuthCacheEnvironment,
  withSessionReader,
} from "@/services/auth/betterAuth";
import {
  getLegacyCookieExpirations,
  resolveBrowserSessionHeaders,
  serializeBrowserSessionCookie,
} from "@/services/auth/browserSession";
import { resolveAuthorization, type AuthCredentials } from "@/services/auth/contract/credentials";
import type { AuthUser, Bindings } from "@/types/app";

export type AuthIdentity = {
  uid: string;
  email: string;
  displayName?: string;
};

const AUTH_USER_CACHE_TTL_MS = 10_000;
const AUTH_USER_CACHE_MAX_ENTRIES = 1000;

type Cached<T> = {
  value: T;
  expiresAt: number;
};

type AuthCache = {
  env: Bindings;
  revision: number;
  users: Map<string, Cached<AuthUser>>;
  identities: Map<string, Cached<AuthIdentity>>;
};
type AuthLookup = {
  // Auth bindings remain unchanged while this lookup is in progress.
  env: Bindings;
  cache: AuthCache;
  key: string | null;
  revision: number;
  now: number;
};

const authCaches = new WeakMap<D1Database, AuthCache>();

// Ordinary authentication may use cached values and never renews the session.
export async function resolveAuthIdentity(
  env: Bindings,
  credentials: AuthCredentials,
): Promise<AuthIdentity> {
  const lookup = beginAuthLookup(env, credentials);
  const user = readCached(lookup, lookup.cache.users);
  if (user) {
    return identityFromAuthUser(user);
  }
  return resolveIdentity(credentials, lookup);
}

// Resolve credentials and return the authenticated business user.
export async function resolveAuthUser(
  env: Bindings,
  credentials: AuthCredentials,
  { freshSession = false }: { freshSession?: boolean } = {},
): Promise<AuthUser> {
  const lookup = beginAuthLookup(env, credentials);
  const user = freshSession ? undefined : readCached(lookup, lookup.cache.users);
  if (user) {
    return user;
  }
  const identity = await resolveIdentity(credentials, lookup, freshSession);
  return loadAuthUser(identity, lookup);
}

// Clear both cached projections for these credentials.
export function invalidateSessionCache(env: Bindings, credentials: AuthCredentials): void {
  const { cookie, ...token } = credentials;
  const keys = [getAuthCacheKey(env, { cookie }), getAuthCacheKey(env, token)].filter(
    (key) => key !== null,
  );
  if (keys.length === 0) {
    return;
  }
  const cache = getAuthCache(env);
  cache.revision += 1;
  for (const key of keys) {
    cache.users.delete(key);
    cache.identities.delete(key);
  }
}

export type ReadSessionResult = { cookies: string[] } & (
  | { ok: true; user: AuthUser; requiresCookieConfirmation: boolean }
  // A failed read can carry cookies produced before the failure.
  // The caller emits them and rethrows the original error for normal error handling.
  | { ok: false; error: unknown }
);

// Verify the session directly before reusing user data. Better Auth may renew it.
export async function readSession(
  env: Bindings,
  credentials: AuthCredentials,
): Promise<ReadSessionResult> {
  const cookies: string[] = [];
  try {
    if (!hasSessionCredentials(env, credentials)) {
      throw new ApiError(401, "SESSION_REQUIRED", "Session is required.");
    }
    // A sign-out can commit while getSession is in flight. Keep its original
    // cache generation, but start the profile's TTL only after verification.
    const lookup = beginAuthLookup(env, credentials);
    return await withSessionReader<ReadSessionResult>(env, async (auth, getSession) => {
      const authHeaders = buildSessionCredentialHeaders(credentials);
      const browserSession = resolveBrowserSessionHeaders(auth, authHeaders);
      // This direct API call allows renewal. Ordinary authentication uses disableRefresh.
      const { response: session, headers } = await getSession({
        headers: browserSession.headers,
        returnHeaders: true,
      });
      cookies.push(...headers.getSetCookie());
      if (!session) {
        invalidateSessionCache(env, credentials);
        if (resolveAuthorization(credentials)?.trim().toLowerCase().startsWith("bearer ")) {
          throw new ApiError(401, "TOKEN_EXPIRED", "Token is expired, missing, or invalid.");
        }
        throw new ApiError(401, "SESSION_REQUIRED", "Session is required.");
      }

      // Use the freshly verified identity so a warm cache cannot authenticate a revoked session.
      lookup.now = Date.now();
      const cachedUser = readCached(lookup, lookup.cache.users);
      const user =
        cachedUser && cachedUser.uid === session.user.id
          ? cachedUser
          : await loadAuthUser(
              {
                uid: session.user.id,
                email: session.user.email,
                displayName: session.user.name,
              },
              lookup,
            );
      if (browserSession.migrating) {
        cookies.push(await serializeBrowserSessionCookie(auth, session.session));
      } else if (authHeaders.get("cookie")?.includes("better-auth.")) {
        // Expire legacy cookies when this request does not need legacy-cookie aliasing.
        cookies.push(...getLegacyCookieExpirations(auth));
      }
      return {
        ok: true,
        user,
        cookies,
        requiresCookieConfirmation: browserSession.migrating,
      };
    });
  } catch (error) {
    return { ok: false, error, cookies };
  }
}

function beginAuthLookup(env: Bindings, credentials: AuthCredentials): AuthLookup {
  const now = Date.now();
  const key = getAuthCacheKey(env, credentials);
  const cache = getAuthCache(env);
  return { env, cache, key, revision: cache.revision, now };
}

function readCached<T>(lookup: AuthLookup, values: Map<string, Cached<T>>): T | undefined {
  const cached = lookup.key ? values.get(lookup.key) : undefined;
  return cached && cached.expiresAt > lookup.now ? cached.value : undefined;
}

function storeCompleted<T>(lookup: AuthLookup, values: Map<string, Cached<T>>, value: T): void {
  const { env, cache, key, revision, now } = lookup;
  // Invalidated or replaced caches must not receive results from older lookups.
  if (key && authCaches.get(env.DB) === cache && cache.revision === revision) {
    // Never share pending D1 work between Workers requests; cache only completed values.
    pruneAuthCache(values, now);
    values.set(key, { value, expiresAt: now + AUTH_USER_CACHE_TTL_MS });
  }
}

function getAuthCache(env: Bindings): AuthCache {
  let cache = authCaches.get(env.DB);
  if (!cache || !sameAuthCacheEnvironment(cache.env, env)) {
    cache = { env: { ...env }, revision: 0, users: new Map(), identities: new Map() };
    authCaches.set(env.DB, cache);
  }
  return cache;
}

function getAuthCacheKey(env: Bindings, credentials: AuthCredentials): string | null {
  const cookie = credentials.cookie?.trim();
  const authorization = resolveAuthorization(credentials)?.trim();
  if (authorization === undefined) {
    return cookie ? `cookie:${cookie}` : null;
  }
  // Only Better Auth session cookies can affect which user a Bearer request resolves.
  if (!authorization || (cookie && hasSessionCookie(env, cookie))) {
    return null;
  }
  return `authorization:${authorization}`;
}

function pruneAuthCache(cache: Map<string, { expiresAt: number }>, now: number): void {
  if (cache.size <= AUTH_USER_CACHE_MAX_ENTRIES) {
    return;
  }
  for (const [key, value] of cache) {
    if (value.expiresAt <= now || cache.size > AUTH_USER_CACHE_MAX_ENTRIES) {
      cache.delete(key);
    }
    if (cache.size <= AUTH_USER_CACHE_MAX_ENTRIES) {
      return;
    }
  }
}

function identityFromAuthUser(user: AuthUser): AuthIdentity {
  return {
    uid: user.uid,
    email: user.email,
    displayName: user.nickname,
  };
}

async function resolveIdentity(
  credentials: AuthCredentials,
  lookup: AuthLookup,
  freshSession = false,
): Promise<AuthIdentity> {
  const { env } = lookup;
  const cached = freshSession ? undefined : readCached(lookup, lookup.cache.identities);
  if (cached) {
    return cached;
  }
  if (!hasSessionCredentials(env, credentials)) {
    throw new ApiError(401, "SESSION_REQUIRED", "Session is required.");
  }
  const session = await withSessionReader(env, (auth, getSession) => {
    const headers = buildSessionCredentialHeaders(credentials);
    const browserSession = resolveBrowserSessionHeaders(auth, headers);
    // Ordinary authentication reads identity without extending the session lifetime.
    return getSession({
      headers: browserSession.headers,
      query: { disableRefresh: true },
    });
  });
  if (!session) {
    const authorization = resolveAuthorization(credentials)?.trim() ?? "";
    const hasBearerToken = authorization.toLowerCase().startsWith("bearer ");
    if (hasBearerToken) {
      throw new ApiError(401, "TOKEN_EXPIRED", "Token is expired, missing, or invalid.");
    }
    throw new ApiError(401, "SESSION_REQUIRED", "Session is required.");
  }

  const identity: AuthIdentity = {
    uid: session.user.id,
    email: session.user.email,
    displayName: session.user.name,
  };
  storeCompleted(lookup, lookup.cache.identities, identity);
  return identity;
}

async function loadAuthUser(identity: AuthIdentity, lookup: AuthLookup): Promise<AuthUser> {
  const authUser = await readSessionAuthUser(lookup.env.DB, identity.uid);
  storeCompleted(lookup, lookup.cache.users, authUser);
  return authUser;
}

export async function readSessionAuthUser(
  db: D1Database,
  internalUserId: string,
): Promise<AuthUser> {
  const profile = await readSessionUser(db, internalUserId);
  return {
    uid: profile.uid,
    publicUid: formatPublicUid(profile.uidNumber, profile.uidSuffix),
    role: profile.role,
    karma: profile.karma,
    avatar: profile.avt,
    email: profile.email,
    nickname: profile.nickname,
    registeredAt: profile.createdAt,
    needsProfileSetup: !profile.nicknameConfirmed,
  };
}
