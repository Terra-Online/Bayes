import { z } from "zod";

export const MAX_ATTACHMENTS = 10;
// Leave room for the boundary, filenames and starter message in Discord's 25 MiB request.
export const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;

export const ticketSchema = z.string().regex(/^OEMFB-A[0-9]{3,}$/);

export function feedbackTicket(ticketId: number): string {
  return `OEMFB-A${String(ticketId).padStart(3, "0")}`;
}

export const inputSchema = z.strictObject({
  submissionId: z.uuidv4(),
  body: z.string().trim().min(1).max(500),
});

export const submissionSchema = inputSchema.extend({
  // Older Bayes deployments can still call the delivery Worker during rollout.
  ticket: ticketSchema.optional(),
  confirmedThreadId: z
    .string()
    .regex(/^\d{17,20}$/)
    .optional(),
  author: z
    .object({
      uid: z.string().min(1).max(40),
      nickname: z.string().min(1).max(128),
    })
    .nullable(),
});

export type SubmissionInput = z.output<typeof submissionSchema>;

export const sentSchema = z.object({ threadId: z.string().regex(/^\d+$/) });
export const acceptedFeedbackSchema = sentSchema.extend({ ticket: ticketSchema });
