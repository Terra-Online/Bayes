import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { z } from "zod";

import { isWorldFeedbackOrigin } from "@/lib/browserOrigins";
import { getImageUploadConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import {
  jsonBody,
  jsonResponse,
  operation,
  optionalSessionSecurity,
} from "@/routes/openapi/operation";
import { hasSessionCredentials } from "@/services/auth/betterAuth";
import { getRequestAuthCredentials } from "@/services/auth/requestCredentials";
import { isTrustedFrontendOrigin } from "@/services/auth/rules/frontendOrigins";
import { resolveAuthUser } from "@/services/auth/session";
import {
  acceptedFeedbackSchema,
  feedbackInput,
  inputSchema,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
} from "@/services/feedback/contract/input";
import { submitTicket } from "@/services/feedback/delivery";
import { validateUploadImage } from "@/services/ugc/submission/mime";
import type { AppEnv } from "@/types/app";

const FIELD_BYTES = 8192;
// Discord's default single-file limit also bounds any future UGC limit override.
const DISCORD_FILE_BYTES = 20 * 1024 * 1024;

const limitBody = createMiddleware<AppEnv>(async (c, next) => {
  const mediaType = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json" && mediaType !== "multipart/form-data") {
    throw new ApiError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Send feedback as JSON or multipart form data.",
    );
  }
  const multipart = mediaType === "multipart/form-data";
  return bodyLimit({
    maxSize: multipart ? MAX_ATTACHMENT_BYTES + FIELD_BYTES : FIELD_BYTES,
    onError: () => {
      throw multipart
        ? new ApiError(413, "FEEDBACK_ATTACHMENT_TOTAL", "Feedback attachments are too large.", {
            maxBytes: MAX_ATTACHMENT_BYTES,
          })
        : new ApiError(413, "BODY_TOO_LARGE", "Feedback request is too large.");
    },
  })(c, next);
});

export function createRoutes() {
  return new Hono<AppEnv<{ requestId: string }>>().post(
    "/",
    operation("submitFeedback", "Feedback", "Post a suggestion or a World issue to Discord", {
      security: optionalSessionSecurity,
      requestBody: {
        required: true,
        content: {
          ...jsonBody(feedbackInput).content,
          "multipart/form-data": {
            schema: {
              type: "object",
              properties: {
                ...z.toJSONSchema(inputSchema).properties,
                file: {
                  type: "array",
                  maxItems: MAX_ATTACHMENTS,
                  items: { type: "string", format: "binary" },
                },
              },
              required: ["submissionId", "body"],
            },
          },
        },
      },
      response: acceptedFeedbackSchema,
      responses: {
        202: jsonResponse(
          z.object({ ticket: z.string(), queued: z.literal(true) }),
          "Saved for automatic delivery. Do not resubmit.",
        ),
      },
      errors: [403, 409, 413, 415, 422, 429, 502, 503],
      description:
        "World origins may instead submit an anonymous JSON issue with renderer diagnostics and no images. For suggestions, use multipart form data with one file field per image. Bayes assigns a sequential ticket number and returns it with the Discord thread ID. Reuse the same UUID only for retries of the same suggestion and ordered images. A valid OEM session adds the public UID and nickname. Missing, expired or invalid sessions submit as a guest. A 409 means delivery is unconfirmed.",
    }),
    limitBody,
    async (c) => {
      const origin = c.req.header("origin");
      if (origin && !isWorldFeedbackOrigin(origin) && !isTrustedFrontendOrigin(c.env, origin)) {
        throw new ApiError(403, "UNTRUSTED_ORIGIN", "This origin cannot submit feedback.");
      }
      const { OEM_FEEDBACK_RATE_LIMIT } = c.env;
      if (!OEM_FEEDBACK_RATE_LIMIT) {
        throw new ApiError(503, "FEEDBACK_UNAVAILABLE", "Feedback is temporarily unavailable.");
      }
      const ip = c.req.header("cf-connecting-ip") ?? "anonymous";
      if (!(await OEM_FEEDBACK_RATE_LIMIT.limit({ key: ip })).success) {
        c.header("Retry-After", "60");
        throw new ApiError(429, "RATE_LIMITED", "Please wait before submitting more feedback.");
      }

      const multipart = c.req
        .header("content-type")
        ?.trim()
        .toLowerCase()
        .startsWith("multipart/form-data");
      let input: unknown;
      let images: File[] = [];
      if (multipart) {
        const form = await c.req.formData().catch((error: unknown) => {
          if (error instanceof TypeError) {
            throw new ApiError(422, "VALIDATION_ERROR", "Invalid feedback form.");
          }
          throw error;
        });
        if (form.has("issue")) {
          throw new ApiError(422, "VALIDATION_ERROR", "Issues require JSON.");
        }
        const files = form.getAll("file");
        if (files.length > MAX_ATTACHMENTS) {
          throw new ApiError(422, "FEEDBACK_ATTACHMENT_COUNT", "Too many feedback attachments.", {
            maxFiles: MAX_ATTACHMENTS,
          });
        }
        const uploadConfig = getImageUploadConfig(c.env);
        let totalBytes = 0;
        images = files.map((file) => {
          if (!(file instanceof File)) {
            throw new ApiError(422, "VALIDATION_ERROR", "Invalid feedback attachment.");
          }
          const type = validateUploadImage(file, {
            ...uploadConfig,
            maxUploadBytes: Math.min(uploadConfig.maxUploadBytes, DISCORD_FILE_BYTES),
          });
          totalBytes += file.size;
          return type === file.type ? file : new File([file], file.name, { type });
        });
        if (totalBytes > MAX_ATTACHMENT_BYTES) {
          throw new ApiError(
            422,
            "FEEDBACK_ATTACHMENT_TOTAL",
            "Feedback attachments are too large.",
            {
              maxBytes: MAX_ATTACHMENT_BYTES,
            },
          );
        }
        input = { submissionId: form.get("submissionId"), body: form.get("body") };
      } else {
        input = await c.req.json().catch(() => null);
      }
      const parsed = feedbackInput.safeParse(input);
      if (!parsed.success) {
        throw new ApiError(422, "VALIDATION_ERROR", "Invalid suggestion body or submission ID.");
      }
      const issue = "issue" in parsed.data;
      if (issue && (!origin || !isWorldFeedbackOrigin(origin))) {
        throw new ApiError(403, "UNTRUSTED_ORIGIN", "Only World can submit diagnostics.");
      }
      const credentials = getRequestAuthCredentials(c.req.raw);
      const user =
        !issue && hasSessionCredentials(c.env, credentials)
          ? await resolveAuthUser(c.env, credentials, { freshSession: true }).catch(
              (error: unknown) => {
                if (
                  error instanceof ApiError &&
                  error.status === 401 &&
                  (error.code === "SESSION_REQUIRED" || error.code === "TOKEN_EXPIRED")
                ) {
                  return null;
                }
                throw error;
              },
            )
          : null;
      const author = user ? { uid: user.publicUid, nickname: user.nickname } : null;
      const recipient = user?.uid ?? null;
      // Finish saving the receipt even if the browser disconnects during delivery.
      const submission = submitTicket(c.env, { ...parsed.data, author }, recipient, images);
      c.executionCtx.waitUntil(submission.catch(() => undefined));
      const result = await submission;
      c.header("Cache-Control", "private, no-store");
      return "queued" in result ? c.json(result, 202) : c.json(result);
    },
  );
}
