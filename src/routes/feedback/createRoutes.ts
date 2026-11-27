import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { ApiError } from "@/lib/errors";
import { jsonBody, operation, optionalSessionSecurity } from "@/routes/openapi/operation";
import { hasSessionCredentials } from "@/services/auth/betterAuth";
import { getRequestAuthCredentials } from "@/services/auth/requestCredentials";
import { parseTrustedFrontendOrigins } from "@/services/auth/rules/frontendOrigins";
import { resolveAuthUser } from "@/services/auth/session";
import { inputSchema, sentSchema } from "@/services/feedback/contract/input";
import type { AppEnv } from "@/types/app";

export function createRoutes() {
  return new Hono<AppEnv<{ requestId: string }>>().post(
    "/",
    operation("submitFeedback", "Feedback", "Post a suggestion to Discord", {
      security: optionalSessionSecurity,
      requestBody: jsonBody(inputSchema),
      response: sentSchema,
      errors: [401, 403, 409, 413, 415, 422, 429, 502, 503],
      description:
        "Use a new UUID per suggestion and reuse it for retries of the same body. With an OEM session, the public UID and nickname appear on the Discord post. A 409 indicates delivery is unconfirmed and the same submission will not start another Discord post during the receipt window.",
    }),
    bodyLimit({
      maxSize: 8192,
      onError: () => {
        throw new ApiError(413, "BODY_TOO_LARGE", "Feedback request is too large.");
      },
    }),
    async (c) => {
      const origin = c.req.header("origin");
      if (origin && !parseTrustedFrontendOrigins(c.env).includes(origin)) {
        throw new ApiError(403, "UNTRUSTED_ORIGIN", "This origin cannot submit feedback.");
      }
      const contentType = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "application/json") {
        throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Send feedback as JSON.");
      }

      const { OEM_FEEDBACK, OEM_FEEDBACK_RATE_LIMIT } = c.env;
      if (!OEM_FEEDBACK || !OEM_FEEDBACK_RATE_LIMIT) {
        throw new ApiError(503, "FEEDBACK_UNAVAILABLE", "Feedback is temporarily unavailable.");
      }
      const ip = c.req.header("cf-connecting-ip") ?? "anonymous";
      if (!(await OEM_FEEDBACK_RATE_LIMIT.limit({ key: ip })).success) {
        c.header("Retry-After", "60");
        throw new ApiError(429, "RATE_LIMITED", "Please wait before submitting more feedback.");
      }

      const parsed = inputSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        throw new ApiError(422, "VALIDATION_ERROR", "Invalid suggestion body or submission ID.");
      }
      const credentials = getRequestAuthCredentials(c.req.raw);
      const user = hasSessionCredentials(c.env, credentials)
        ? await resolveAuthUser(c.env, credentials)
        : null;
      const author = user ? { uid: user.publicUid, nickname: user.nickname } : null;

      const response = await OEM_FEEDBACK.fetch("https://feedback.internal/submit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...parsed.data, author }),
      }).catch(() => null);
      if (!response || response.status === 503) {
        throw new ApiError(503, "FEEDBACK_UNAVAILABLE", "Feedback is temporarily unavailable.");
      }
      if (response.status === 409) {
        throw new ApiError(
          409,
          "FEEDBACK_UNCONFIRMED",
          "Discord has not confirmed the suggestion.",
        );
      }
      if (response.status === 422) {
        throw new ApiError(
          422,
          "VALIDATION_ERROR",
          "Use a new submission ID for changed feedback.",
        );
      }
      if (!response.ok) {
        throw new ApiError(502, "FEEDBACK_REJECTED", "Discord did not accept the suggestion.");
      }
      const sent = sentSchema.safeParse(await response.json().catch(() => null));
      if (!sent.success) {
        throw new ApiError(
          409,
          "FEEDBACK_UNCONFIRMED",
          "Discord has not confirmed the suggestion.",
        );
      }
      c.header("Cache-Control", "private, no-store");
      return c.json(sent.data);
    },
  );
}
