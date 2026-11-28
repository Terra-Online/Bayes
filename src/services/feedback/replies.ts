import { ApiError } from "@/lib/errors";
import { findFeedbackThread } from "@/repositories/feedback";
import { createFeedbackReplyNotification } from "@/repositories/notifications";
import { publishNotificationsCreated } from "@/services/notify/live";
import type { Bindings } from "@/types/app";

import { feedbackTicket } from "./contract/input";
import type { DiscordReply } from "./contract/reply";

const encoder = new TextEncoder();

export async function verifyDiscordReplySignature(
  secret: string | undefined,
  timestamp: string | undefined,
  signature: string | undefined,
  body: ArrayBuffer,
): Promise<void> {
  if (!secret || secret.length < 32) {
    throw new ApiError(
      503,
      "FEEDBACK_BRIDGE_UNAVAILABLE",
      "Feedback reply delivery is unavailable.",
    );
  }
  if (
    !timestamp ||
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    !signature ||
    !/^[\da-f]{64}$/.test(signature)
  ) {
    throw invalidSignature();
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const mac = Uint8Array.from(signature.match(/../g)!, (hex) => Number.parseInt(hex, 16));
  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.byteLength);
  signed.set(prefix);
  signed.set(new Uint8Array(body), prefix.length);
  if (!(await crypto.subtle.verify("HMAC", key, mac, signed))) {
    throw invalidSignature();
  }
}

function invalidSignature(): ApiError {
  return new ApiError(
    401,
    "FEEDBACK_BRIDGE_SIGNATURE_INVALID",
    "Invalid feedback bridge signature.",
  );
}

export async function receiveDiscordReply(env: Bindings, reply: DiscordReply) {
  const { guildId, threadId, messageId, authorName, body } = reply;
  const thread = await findFeedbackThread(env.DB, threadId);
  if (!thread?.recipientUserId) {
    return "untracked";
  }
  const notification = await createFeedbackReplyNotification(env.DB, thread.recipientUserId, {
    ticket: feedbackTicket(thread.id),
    guildId,
    threadId,
    messageId,
    authorName,
    body,
  });
  if (!notification) {
    return "duplicate";
  }
  await publishNotificationsCreated(env, [notification]);
  return "recorded";
}
