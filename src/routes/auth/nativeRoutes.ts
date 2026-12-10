import { Hono } from "hono";

import { ApiError } from "@/lib/errors";
import { rateLimit } from "@/middleware/rate-limit";
import { parseInput, readJsonBody } from "@/routes/input";
import { operation } from "@/routes/openapi/operation";
import * as docs from "@/routes/schema/auth";
import { DEFAULT_NATIVE_RESET_PASSWORD_URL } from "@/services/auth/betterAuth/origins";
import { createAppleChallenge, exchangeAppleIdentity } from "@/services/auth/native/apple";
import { nativeAppOrigin } from "@/services/auth/native/origin";
import { invalidNativeToken, NATIVE_CACHE_CONTROL } from "@/services/auth/native/responses";
import {
  authorizeNativeOAuth,
  exchangeNativeOAuth,
  startNativeOAuth,
} from "@/services/auth/native/web";
import { requestPasswordReset } from "@/services/auth/resetPassword";
import type { AppEnv } from "@/types/app";

const redirect = {
  description: "Provider authorization redirect",
  headers: { Location: { schema: { type: "string" as const } } },
};

export function createRoutes() {
  return new Hono<AppEnv<{ requestId: string }>>()
    .use("/native/*", async (c, next) => {
      c.header("cache-control", NATIVE_CACHE_CONTROL);
      await next();
      c.res.headers.set("cache-control", NATIVE_CACHE_CONTROL);
    })
    .post(
      "/native/start",
      operation("startNativeOAuth", "Accounts", "Start native social sign-in", {
        security: [],
        errors: [403, 429, 503],
        body: docs.nativeStartSchema,
        response: docs.nativeStartResponseSchema,
      }),
      rateLimit("public"),
      async (c) => {
        const input = parseInput(docs.nativeStartSchema, await readJsonBody(c.req));
        return c.json(await startNativeOAuth(c.env, c.req.raw, input));
      },
    )
    .get(
      "/native/authorize",
      operation("authorizeNativeOAuth", "Accounts", "Open the provider authorization page", {
        security: [],
        errors: [400, 403, 405, 429, 503],
        query: docs.nativeAuthorizeSchema,
        responses: { 302: redirect },
      }),
      async (c, next) => {
        if (c.req.raw.method === "HEAD") {
          c.header("allow", "GET");
          throw new ApiError(405, "METHOD_NOT_ALLOWED", "Only GET can start authorization.");
        }
        await next();
      },
      rateLimit("public"),
      async (c) => {
        const attempts = new URL(c.req.raw.url).searchParams.getAll("attempt");
        const { attempt } = parseInput(docs.nativeAuthorizeSchema, {
          attempt: attempts.length === 1 ? attempts[0] : undefined,
        });
        return authorizeNativeOAuth(c.env, c.req.raw, c.get("requestId"), attempt);
      },
    )
    .get(
      "/native/complete",
      operation("completeNativeOAuth", "Accounts", "Reserved native OAuth completion address", {
        security: [],
        errors: [400, 429, 503],
      }),
      rateLimit("public"),
      () => {
        throw invalidNativeToken();
      },
    )
    .get(
      "/native/error",
      operation("errorNativeOAuth", "Accounts", "Reserved native OAuth error address", {
        security: [],
        errors: [400, 429, 503],
      }),
      rateLimit("public"),
      () => {
        throw invalidNativeToken();
      },
    )
    .post(
      "/native/exchange",
      operation("exchangeNativeOAuth", "Accounts", "Exchange an OAuth code for a native session", {
        security: [],
        errors: [400, 401, 403, 429, 503],
        body: docs.nativeExchangeSchema,
        response: docs.nativeSessionResponseSchema,
      }),
      rateLimit("public"),
      async (c) => {
        const input = parseInput(docs.nativeExchangeSchema, await readJsonBody(c.req));
        return exchangeNativeOAuth(c.env, c.req.raw, input);
      },
    )
    .post(
      "/native/apple/challenge",
      operation("createNativeAppleChallenge", "Accounts", "Create a Sign in with Apple challenge", {
        security: [],
        errors: [403, 429, 503],
        body: docs.nativeAppleChallengeSchema,
        response: docs.nativeAppleChallengeResponseSchema,
      }),
      rateLimit("public"),
      async (c) => {
        parseInput(docs.nativeAppleChallengeSchema, await readJsonBody(c.req));
        return c.json(await createAppleChallenge(c.env, c.req.raw));
      },
    )
    .post(
      "/native/apple/exchange",
      operation(
        "exchangeNativeAppleIdentity",
        "Accounts",
        "Verify an Apple identity and create a native session",
        {
          security: [],
          errors: [400, 401, 403, 409, 429, 503, 504],
          body: docs.nativeAppleExchangeSchema,
          response: docs.nativeSessionResponseSchema,
        },
      ),
      rateLimit("public"),
      async (c) => {
        const input = parseInput(docs.nativeAppleExchangeSchema, await readJsonBody(c.req));
        return exchangeAppleIdentity(c.env, c.req.raw, input);
      },
    )
    .post(
      "/native/forget-password",
      operation("requestNativePasswordReset", "Accounts", "Request a native password-reset link", {
        security: [],
        errors: [400, 403, 429, 503],
        body: docs.nativePasswordResetSchema,
        response: docs.nativePasswordResetResponseSchema,
      }),
      rateLimit("reset-send"),
      async (c) => {
        const input = parseInput(docs.nativePasswordResetSchema, await readJsonBody(c.req));
        nativeAppOrigin(c.env, c.req.raw);
        let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
        try {
          const ctx = c.executionCtx;
          waitUntil = (promise) => ctx.waitUntil(promise);
        } catch {
          // Hono may run without a Workers execution context.
        }
        return requestPasswordReset(c.env, {
          ...input,
          redirectTo: c.env.NATIVE_RESET_PASSWORD_URL ?? DEFAULT_NATIVE_RESET_PASSWORD_URL,
          raw_request: c.req.raw,
          requestId: c.get("requestId"),
          waitUntil,
        });
      },
    );
}
