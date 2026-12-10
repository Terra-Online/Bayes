import { timingSafeEqual } from "node:crypto";

import {
  base64url,
  createRemoteJWKSet,
  decodeProtectedHeader,
  errors,
  jwksCache,
  jwtVerify,
  type ExportedJWKSCache,
} from "jose";
import { z } from "zod";

import { ApiError } from "@/lib/errors";

import { invalidNativeToken } from "./responses";

const issuer = "https://appleid.apple.com";
const defaultBundleId = "com.terraonline.oemios";
const appleKeys = new URL(`${issuer}/auth/keys`);
const encoder = new TextEncoder();
let completedKeys: ExportedJWKSCache | undefined;

async function verifyToken(token: string, audience: string) {
  // Each exchange owns its resolver and any ongoing fetch. Share only a
  // completed, public key set and its fetch timestamp across requests.
  const cache = completedKeys ? { ...completedKeys } : { uat: 0, jwks: { keys: [] } };
  const resolve = createRemoteJWKSet(appleKeys, {
    timeoutDuration: 5000,
    cacheMaxAge: 600_000,
    cooldownDuration: 30_000,
    [jwksCache]: cache,
  });
  try {
    const { alg, kid } = decodeProtectedHeader(token);
    if (alg !== "RS256" || !kid?.trim()) {
      throw invalidNativeToken(401);
    }
    return await jwtVerify(
      token,
      async (header, input) => {
        try {
          return await resolve(header, input);
        } catch (error) {
          if (error instanceof errors.JWKSNoMatchingKey) {
            throw invalidNativeToken(401);
          }
          if (error instanceof errors.JWKSTimeout) {
            throw new ApiError(504, "TIMEOUT", "Apple key lookup timed out.");
          }
          throw new ApiError(
            503,
            "DEPENDENCY_UNAVAILABLE",
            "Apple keys are temporarily unavailable.",
          );
        }
      },
      { issuer, audience, algorithms: ["RS256"], requiredClaims: ["sub", "iat", "exp", "nonce"] },
    );
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    throw invalidNativeToken(401);
  } finally {
    if (cache.uat !== undefined && cache.jwks && (completedKeys?.uat ?? 0) < cache.uat) {
      completedKeys = { uat: cache.uat, jwks: cache.jwks };
    }
  }
}

function matches(value: unknown, expected: string): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const left = encoder.encode(value);
  const right = encoder.encode(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function verifyAppleIdentity(
  bundleId: string | undefined,
  input: { identityToken: string; authorizationCode: string },
  attempt: { nonceHex: string; issuedAt: number },
): Promise<{ subject: string; email?: string }> {
  const audience = bundleId ?? defaultBundleId;
  const { payload } = await verifyToken(input.identityToken, audience);
  const now = Date.now() / 1000;
  const { aud, sub, iat, exp, nonce, c_hash } = payload;
  if (
    aud !== audience ||
    !sub?.trim() ||
    typeof iat !== "number" ||
    !Number.isFinite(iat) ||
    typeof exp !== "number" ||
    !Number.isFinite(exp) ||
    exp <= now ||
    exp <= iat ||
    iat < attempt.issuedAt / 1000 - 60 ||
    iat > now + 60 ||
    !matches(nonce, attempt.nonceHex)
  ) {
    throw invalidNativeToken(401);
  }
  // When Apple emits c_hash, it binds the native iOS token to authorizationCode.
  // Every token still requires Apple's RS256 JWKS signature, aud, iss, exp/iat, and a single-use nonce.
  if (c_hash !== undefined) {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input.authorizationCode));
    if (!matches(c_hash, base64url.encode(new Uint8Array(digest, 0, 16)))) {
      throw invalidNativeToken(401);
    }
  }
  const email = z.email().safeParse(payload.email);
  return {
    subject: sub,
    email:
      email.success && (payload.email_verified === true || payload.email_verified === "true")
        ? email.data.toLowerCase()
        : undefined,
  };
}
