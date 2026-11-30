import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";

import { ApiError } from "@/lib/errors";
import { operation } from "@/routes/openapi/operation";
import {
  discordReplyResponseSchema,
  discordReplySchema,
  replySignatureHeader,
  replyTimestampHeader,
} from "@/services/feedback/contract/reply";
import { receiveDiscordReply, verifyDiscordReplySignature } from "@/services/feedback/replies";
import type { AppEnv } from "@/types/app";

export function createRoutes() {
  return new Hono<AppEnv<{ requestId: string }>>().post(
    "/discord-replies",
    operation(
      "receiveDiscordFeedbackReply",
      "Feedback",
      "Receive a moderator reply from Dovetail",
      {
        body: discordReplySchema,
        response: discordReplyResponseSchema,
        errors: [401, 413, 503],
        description:
          "Dovetail only. Sign the Unix timestamp, a dot, and the raw UTF-8 JSON body using HMAC-SHA256. Successful responses are recorded, duplicate, or untracked. Discord message IDs deduplicate deliveries. An untracked result means no OEM session owns the thread in Bayes yet.",
        parameters: [
          {
            in: "header",
            name: replyTimestampHeader,
            required: true,
            schema: { type: "string", pattern: "^\\d{10}$" },
          },
          {
            in: "header",
            name: replySignatureHeader,
            required: true,
            schema: { type: "string", pattern: "^[0-9a-f]{64}$" },
          },
        ],
      },
    ),
    bodyLimit({
      maxSize: 64 * 1024,
      onError: () => {
        throw new ApiError(413, "BODY_TOO_LARGE", "Feedback reply callback is too large.");
      },
    }),
    async (c) => {
      const body = await c.req.arrayBuffer();
      await verifyDiscordReplySignature(
        c.env.OEM_FEEDBACK_BRIDGE_SECRET,
        c.req.header(replyTimestampHeader),
        c.req.header(replySignatureHeader),
        body,
      );
      let input: unknown;
      try {
        input = JSON.parse(new TextDecoder().decode(body)) as unknown;
      } catch {
        throw new ApiError(422, "VALIDATION_ERROR", "Invalid Discord feedback reply.");
      }
      const parsed = discordReplySchema.safeParse(input);
      if (!parsed.success || parsed.data.messageId === parsed.data.threadId) {
        throw new ApiError(422, "VALIDATION_ERROR", "Invalid Discord feedback reply.");
      }
      const status = await receiveDiscordReply(c.env, parsed.data);
      c.header("Cache-Control", "private, no-store");
      return c.json({ status } satisfies z.output<typeof discordReplyResponseSchema>);
    },
  );
}
