import { z } from "zod";

export const MAX_ATTACHMENTS = 10;
// Leave room for the boundary, filenames and starter message in Discord's 25 MiB request.
export const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;

export function feedbackTicket(submissionId: string): string {
  return `#${submissionId.replaceAll("-", "").slice(0, 16).toUpperCase()}`;
}

export const inputSchema = z.strictObject({
  submissionId: z.uuidv4(),
  body: z.string().trim().min(1).max(500),
});

export const submissionSchema = inputSchema.extend({
  author: z
    .object({
      uid: z.string().min(1).max(40),
      nickname: z.string().min(1).max(128),
    })
    .nullable(),
});

export type SubmissionInput = z.output<typeof submissionSchema>;

export const sentSchema = z.object({ threadId: z.string().regex(/^\d+$/) });
