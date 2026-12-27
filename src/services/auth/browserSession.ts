import { createCookieGetter, getCookies, parseCookies } from "better-auth/cookies";
import { makeSignature } from "better-auth/crypto";
import { generateCookie } from "hono/cookie";

import { ApiError } from "@/lib/errors";

import type { createAuth } from "./betterAuth";

type Auth = Pick<ReturnType<typeof createAuth>, "options" | "$context">;
export const AUTH_EXCHANGE_CHALLENGE_PARAM = "auth_exchange_challenge";
export type OAuthExchangeProofResult = "valid" | "missing" | "too_long" | "mismatch";

function getExchangeProofCookie(auth: Auth) {
  return createCookieGetter(auth.options)("oauth_exchange_proof", { maxAge: 600 });
}

async function hashProof(proof: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(proof));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function createOAuthExchangeProof(
  auth: Auth,
): Promise<{ challenge: string; cookie: string }> {
  const proof = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const cookie = getExchangeProofCookie(auth);
  return {
    challenge: await hashProof(proof),
    cookie: generateCookie(cookie.name, proof, cookie.attributes),
  };
}

export async function inspectOAuthExchangeProof(
  auth: Auth,
  headers: Headers,
  challenge: string,
): Promise<OAuthExchangeProofResult> {
  const cookie = getExchangeProofCookie(auth);
  const cookies = parseCookies(
    (headers.get("cookie") ?? "")
      .split(";")
      .map((value) => value.trim())
      .join("; "),
  );
  const proof = cookies.get(cookie.name);
  if (!proof) {
    return "missing";
  }
  if (proof.length > 128) {
    return "too_long";
  }
  return (await hashProof(proof)) === challenge ? "valid" : "mismatch";
}

export function expireOAuthExchangeProof(auth: Auth): string {
  const cookie = getExchangeProofCookie(auth);
  return generateCookie(cookie.name, "", { ...cookie.attributes, maxAge: 0 });
}

function getLegacyCookies(auth: Auth) {
  return getCookies({
    ...auth.options,
    advanced: { ...auth.options.advanced, cookiePrefix: "better-auth" },
  });
}

export function resolveBrowserSessionHeaders(
  auth: Auth,
  headers: Headers,
): { headers: Headers; migrating: boolean } {
  const cookie = headers.get("cookie");
  // Only legacy cookies need aliasing. Better Auth decodes cookie values,
  // while names are matched literally with the configured prefix.
  if (headers.has("authorization") || !cookie?.includes("better-auth.")) {
    return { headers, migrating: false };
  }
  const currentName = getCookies(auth.options).sessionToken.name;
  const legacyName = getLegacyCookies(auth).sessionToken.name;
  const cookies = parseCookies(
    cookie
      .split(";")
      .map((cookie) => cookie.trim())
      .join("; "),
  );
  if (currentName === legacyName || cookies.has(currentName)) {
    return { headers, migrating: false };
  }
  const legacyToken = cookies.get(legacyName);
  if (!legacyToken?.includes(".")) {
    return { headers, migrating: false };
  }

  const migratedHeaders = new Headers(headers);
  migratedHeaders.set("cookie", `${cookie}; ${currentName}=${legacyToken}`);
  return { headers: migratedHeaders, migrating: true };
}

export async function serializeBrowserSessionCookie(
  auth: Auth,
  session: { token: string; expiresAt: Date },
): Promise<string> {
  const cookie = getCookies(auth.options).sessionToken;
  const maxAge = Math.floor((session.expiresAt.getTime() - Date.now()) / 1000);
  if (maxAge <= 0) {
    throw new ApiError(401, "SESSION_REQUIRED", "Session is required.");
  }
  const signature = await makeSignature(session.token, (await auth.$context).secret);
  return generateCookie(cookie.name, `${session.token}.${signature}`, {
    ...cookie.attributes,
    maxAge,
  });
}

export function getLegacyCookieExpirations(auth: Auth): string[] {
  const legacyCookies = getLegacyCookies(auth);
  if (legacyCookies.sessionToken.name === getCookies(auth.options).sessionToken.name) {
    return [];
  }
  return Object.values(legacyCookies).map((cookie) =>
    generateCookie(cookie.name, "", {
      ...cookie.attributes,
      partitioned: false,
      maxAge: 0,
    }),
  );
}
