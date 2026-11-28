import { z } from "zod";

import { ticketSchema } from "./input";

export const discordFeedbackGuild = "1338365284448206899";
export const discordFeedbackForum = "1462378579403735251";
export const replyTimestampHeader = "x-oem-feedback-timestamp";
export const replySignatureHeader = "x-oem-feedback-signature";

const discordId = z.string().regex(/^\d{17,20}$/);
const replyText = {
  authorName: z.string().trim().min(1).max(160),
  body: z.string().trim().max(8000),
};

export const discordReplySchema = z.strictObject({
  guildId: z.literal(discordFeedbackGuild),
  forumId: z.literal(discordFeedbackForum),
  threadId: discordId,
  messageId: discordId,
  ...replyText,
});

export const discordReplyResponseSchema = z.object({
  status: z.enum(["recorded", "duplicate", "untracked"]),
});

export const replyNotificationSchema = z.object({
  ticket: z.union([ticketSchema, z.string().regex(/^#[\dA-F]{16}$/)]),
  guildId: z.literal(discordFeedbackGuild),
  threadId: discordId,
  messageId: discordId,
  ...replyText,
});

export type DiscordReply = z.output<typeof discordReplySchema>;
export type ReplyNotification = z.output<typeof replyNotificationSchema>;
