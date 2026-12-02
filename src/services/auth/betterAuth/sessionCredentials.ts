import { createCookieGetter } from "better-auth/cookies";

import { resolveAuthorization, type AuthCredentials } from "@/services/auth/contract/credentials";
import type { Bindings } from "@/types/app";

import { authCookieOptions } from "./origins";

// This is only a presence check. Better Auth verifies each credential.
const sessionCookieNames = new Map<string, readonly string[]>();

function getSessionCookieNames(env: Bindings): readonly string[] {
  const baseUrl = env.BETTER_AUTH_URL?.trim() ?? "";
  const cached = sessionCookieNames.get(baseUrl);
  if (cached) {
    return cached;
  }

  const options = authCookieOptions(env);
  const currentName = createCookieGetter(options)("session_token").name;
  const legacyName = createCookieGetter({
    ...options,
    advanced: { ...options.advanced, cookiePrefix: "better-auth" },
  })("session_token").name;
  const names = currentName === legacyName ? [currentName] : [currentName, legacyName];
  sessionCookieNames.set(baseUrl, names);
  return names;
}

export function hasSessionCookie(env: Bindings, header: string): boolean {
  const names = getSessionCookieNames(env);
  let start = 0;
  let equals = header.indexOf("=");
  while (equals !== -1) {
    const separator = header.indexOf(";", start);
    const end = separator === -1 ? header.length : separator;
    if (equals < end) {
      // Better Auth trims cookie names on both sides of the separator.
      if (names.includes(header.slice(start, equals).trim())) {
        return true;
      }
      equals = header.indexOf("=", end + 1);
    }
    start = end + 1;
  }
  return false;
}

export function hasSessionCredentials(env: Bindings, credentials: AuthCredentials): boolean {
  if (resolveAuthorization(credentials)?.trim()) {
    return true;
  }
  return Boolean(credentials.cookie && hasSessionCookie(env, credentials.cookie));
}

// Only session-reading paths call this conversion. An explicitly supplied
// Authorization header, including an empty one, suppresses query-token fallback.
// The returned headers are owned by the caller; the received credentials stay unchanged.
export function buildSessionCredentialHeaders(credentials: AuthCredentials): Headers {
  const headers = new Headers();
  if (credentials.cookie !== undefined) {
    headers.set("cookie", credentials.cookie);
  }
  const authorization = resolveAuthorization(credentials);
  if (authorization !== undefined) {
    headers.set("authorization", authorization);
  }
  return headers;
}
