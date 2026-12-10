import { timingSafeEqual } from "node:crypto";

import { base64url } from "jose";
import { z } from "zod";

import { sha256Hex } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import { isLocalBackendUrl } from "@/lib/isLocalBackendUrl";
import type { nativeExchangeSchema, nativeStartSchema } from "@/routes/schema/auth";
import { createAuth, invokeBetterAuthHandler } from "@/services/auth/betterAuth";
import { serializeBrowserSessionCookie } from "@/services/auth/browserSession";
import { readSessionAuthUser } from "@/services/auth/session";
import type { Bindings } from "@/types/app";

import { canonicalNativeOrigin, nativeAppOrigin } from "./origin";
import {
  invalidNativeToken,
  NATIVE_APP_CALLBACK,
  NATIVE_AUTH_PATH,
  nativeRedirect,
  nativeSessionResponse,
} from "./responses";
import {
  claimVerification,
  readVerification,
  rotatePendingToCode,
  storePendingOAuth,
  storeVerification,
} from "./verificationRepository";

const providerOrigins = {
  discord: "https://discord.com",
  github: "https://github.com",
  google: "https://accounts.google.com",
};
const providerResponse = z.object({ url: z.url() });
const completePath = `${NATIVE_AUTH_PATH}/complete`;
const errorPath = `${NATIVE_AUTH_PATH}/error`;

function requireReachableSocialCallback(canonicalOrigin: string, appOrigin: string): void {
  if (isLocalBackendUrl(canonicalOrigin) && !isLocalBackendUrl(appOrigin)) {
    throw new ApiError(
      403,
      "ORIGIN_NOT_ALLOWED",
      "Social sign-in requires a device-reachable BETTER_AUTH_URL callback origin.",
    );
  }
}

export async function startNativeOAuth(
  env: Bindings,
  request: Request,
  input: z.output<typeof nativeStartSchema>,
) {
  const appOrigin = nativeAppOrigin(env, request);
  requireReachableSocialCallback(canonicalNativeOrigin(env).origin, appOrigin);
  const attempt = crypto.randomUUID();
  await storeVerification(env.DB, "start", attempt, { ...input, appOrigin });
  return { url: `${appOrigin}${NATIVE_AUTH_PATH}/authorize?attempt=${attempt}` };
}

export async function authorizeNativeOAuth(
  env: Bindings,
  request: Request,
  requestId: string,
  attempt: string,
): Promise<Response> {
  const appOrigin = nativeAppOrigin(env, request);
  const { origin } = canonicalNativeOrigin(env);
  requireReachableSocialCallback(origin, appOrigin);
  const start = await readVerification(env.DB, "start", attempt);
  if (
    !start ||
    start.data.appOrigin !== appOrigin ||
    !(await claimVerification(env.DB, start.row))
  ) {
    throw invalidNativeToken();
  }

  const pending = crypto.randomUUID();
  const callbackURL = `${origin}${completePath}?pending=${pending}`;
  const headers = new Headers();
  for (const name of ["cf-connecting-ip", "x-request-id", "user-agent"]) {
    const value = request.headers.get(name);
    if (value) {
      headers.set(name, value);
    }
  }
  const response = await invokeBetterAuthHandler(env, new Request(origin, { headers }), {
    requestId,
    authPath: "/sign-in/social",
    headerOverrides: { origin },
    redactLogs: true,
    jsonBody: {
      provider: start.data.provider,
      callbackURL,
      newUserCallbackURL: callbackURL,
      errorCallbackURL: `${origin}${errorPath}?pending=${pending}`,
      disableRedirect: true,
    },
  });
  const result = response.ok && providerResponse.safeParse(await response.json().catch(() => null));
  const url = result && result.success ? new URL(result.data.url) : null;
  const [state, duplicate] = url?.searchParams.getAll("state") ?? [];
  if (
    !url ||
    url.origin !== providerOrigins[start.data.provider] ||
    url.username ||
    url.password ||
    url.hash ||
    !state ||
    duplicate !== undefined
  ) {
    throw new ApiError(503, "DEPENDENCY_UNAVAILABLE", "Provider authorization is unavailable.");
  }
  await storePendingOAuth(env.DB, pending, state, start.data);
  return nativeRedirect(url.href);
}

export async function completeNativeOAuth(
  env: Bindings,
  callback: URL,
  provider: string,
  response: Response,
  readCredential: () => string | null,
): Promise<Response | undefined> {
  const location = response.headers.get("location");
  const canonical = canonicalNativeOrigin(env);
  const target =
    response.status >= 300 && response.status < 400 && location
      ? URL.parse(location, canonical.origin)
      : null;
  const path = target?.pathname.replace(/%[0-9a-f]{2}/gi, (value) =>
    String.fromCharCode(Number.parseInt(value.slice(1), 16)),
  );
  const [state, duplicateState] = callback.searchParams.getAll("state");
  if (!target || (path !== NATIVE_AUTH_PATH && !path?.startsWith(`${NATIVE_AUTH_PATH}/`))) {
    if (state && duplicateState === undefined) {
      const marker = await readVerification(env.DB, "state", state);
      if (marker?.data.provider === provider) {
        throw invalidNativeToken();
      }
    }
    return;
  }

  const [pending, duplicatePending] = target.searchParams.getAll("pending");
  if (
    !location ||
    !URL.canParse(location) ||
    target.origin !== canonical.origin ||
    (path !== completePath && path !== errorPath) ||
    target.pathname !== path ||
    /^[a-z][a-z\d+.-]*:[/\\]*[^/?#\\]*@/i.test(location.replace(/\t/g, "")) ||
    target.username ||
    target.password ||
    location.includes("#") ||
    !pending ||
    duplicatePending !== undefined ||
    !z.uuid().safeParse(pending).success ||
    !state ||
    duplicateState !== undefined
  ) {
    throw invalidNativeToken();
  }
  const attempt = await readVerification(env.DB, "pending", pending);
  if (
    !attempt ||
    attempt.data.provider !== provider ||
    attempt.data.providerStateHash !== (await sha256Hex(state))
  ) {
    throw invalidNativeToken();
  }

  const callbackCredential = path === completePath ? readCredential() : null;
  const appState = encodeURIComponent(attempt.data.state);
  if (!callbackCredential) {
    if (!(await claimVerification(env.DB, attempt.row))) {
      throw invalidNativeToken();
    }
    return nativeRedirect(`${NATIVE_APP_CALLBACK}?error=AUTH_FLOW_FAILED&state=${appState}`);
  }
  const code = crypto.randomUUID();
  if (
    !(await rotatePendingToCode(env.DB, attempt.row, code, {
      appOrigin: attempt.data.appOrigin,
      challenge: attempt.data.challenge,
      callbackCredential,
    }))
  ) {
    throw invalidNativeToken();
  }
  return nativeRedirect(`${NATIVE_APP_CALLBACK}?code=${code}&state=${appState}`);
}

export async function exchangeNativeOAuth(
  env: Bindings,
  request: Request,
  input: z.output<typeof nativeExchangeSchema>,
): Promise<Response> {
  const appOrigin = nativeAppOrigin(env, request);
  const attempt = await readVerification(env.DB, "code", input.code);
  if (!attempt || attempt.data.appOrigin !== appOrigin) {
    throw invalidNativeToken();
  }
  const verifierHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input.verifier)),
  );
  const challenge = base64url.decode(attempt.data.challenge);
  if (challenge.length !== verifierHash.length || !timingSafeEqual(challenge, verifierHash)) {
    throw invalidNativeToken();
  }

  const auth = createAuth(env, { redactLogs: true });
  const session = await auth.api.getSession({
    query: { disableRefresh: true },
    headers: new Headers({ authorization: `Bearer ${attempt.data.callbackCredential}` }),
  });
  if (!session) {
    throw new ApiError(401, "SESSION_REQUIRED", "Session is required.");
  }
  const user = await readSessionAuthUser(env.DB, session.user.id);
  const cookie = await serializeBrowserSessionCookie(auth, session.session);
  if (!(await claimVerification(env.DB, attempt.row))) {
    throw invalidNativeToken();
  }
  return nativeSessionResponse(user, cookie);
}
