import type { z } from "zod";

import { createToken, sha256Hex } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import type { nativeAppleExchangeSchema } from "@/routes/schema/auth";
import { createAuth } from "@/services/auth/betterAuth";
import { serializeBrowserSessionCookie } from "@/services/auth/browserSession";
import { readSessionAuthUser } from "@/services/auth/session";
import type { Bindings } from "@/types/app";

import { resolveAppleAccount } from "./appleAccounts";
import { verifyAppleIdentity } from "./appleIdentity";
import { nativeAppOrigin } from "./origin";
import { invalidNativeToken, nativeSessionResponse } from "./responses";
import { claimVerification, readVerification, storeVerification } from "./verificationRepository";

export async function createAppleChallenge(env: Bindings, request: Request) {
  const appOrigin = nativeAppOrigin(env, request);
  const attemptId = crypto.randomUUID();
  const nonce = createToken();
  const expiresAt = await storeVerification(env.DB, "apple", attemptId, {
    appOrigin,
    nonceHex: await sha256Hex(nonce),
    issuedAt: Date.now(),
  });
  return { attemptId, nonce, expiresAt };
}

export async function exchangeAppleIdentity(
  env: Bindings,
  request: Request,
  input: z.output<typeof nativeAppleExchangeSchema>,
): Promise<Response> {
  const appOrigin = nativeAppOrigin(env, request);
  const attempt = await readVerification(env.DB, "apple", input.attemptId);
  if (!attempt || attempt.data.appOrigin !== appOrigin) {
    throw invalidNativeToken();
  }
  const identity = await verifyAppleIdentity(env.APPLE_BUNDLE_ID, input, attempt.data);
  if (!(await claimVerification(env.DB, attempt.row))) {
    throw invalidNativeToken();
  }

  const auth = createAuth(env, { redactLogs: true });
  const { internalAdapter } = await auth.getReadyContext();
  const internalUserId = await resolveAppleAccount(env.DB, identity, input.fullName);
  const session = await internalAdapter.createSession(internalUserId, false);
  if (!session) {
    throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", "Could not create a session.");
  }
  try {
    const user = await readSessionAuthUser(env.DB, internalUserId);
    const cookie = await serializeBrowserSessionCookie(auth, session);
    return nativeSessionResponse(user, cookie);
  } catch (error) {
    await internalAdapter.deleteSession(session.token);
    throw error;
  }
}
