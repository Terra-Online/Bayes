import { z } from "zod";

export const MAX_ATTACHMENTS = 10;
// Leave room for the boundary, filenames and starter message in Discord's 25 MiB request.
export const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;

export const ticketSchema = z.string().regex(/^OEMFB-A[0-9]{3,}$/);
const issueTicket = z.string().regex(/^OEMIS-B[0-9]{3,}$/);

export function feedbackTicket(ticketId: number): string {
  return `OEMFB-A${String(ticketId).padStart(3, "0")}`;
}

export const inputSchema = z.strictObject({
  submissionId: z.uuidv4(),
  body: z.string().trim().min(1).max(500),
});

// The public client cannot select a destination, ticket number, or author.
const detail = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\r\n]+$/);
const issueInput = z.strictObject({
  submissionId: z.uuidv4(),
  body: z.string().trim().min(1).max(1200),
  issue: z.strictObject({
    build: detail(96),
    browser: detail(384),
    locale: detail(32),
    device: detail(128),
    display: detail(128),
    stage: detail(64),
    adapter: detail(256),
    limits: detail(320),
    features: detail(384),
  }),
});

export const feedbackInput = z.union([inputSchema, issueInput]);
const delivery = {
  confirmedThreadId: z
    .string()
    .regex(/^\d{17,20}$/)
    .optional(),
};

export const submissionSchema = z.union([
  inputSchema.extend({
    ...delivery,
    // Older Bayes deployments can still call the Worker during rollout.
    ticket: ticketSchema.optional(),
    author: z
      .object({ uid: z.string().min(1).max(40), nickname: z.string().min(1).max(128) })
      .nullable(),
  }),
  issueInput.extend({ ...delivery, ticket: issueTicket, author: z.null() }),
]);

export type SubmissionInput = z.output<typeof submissionSchema>;

export const sentSchema = z.object({ threadId: z.string().regex(/^\d+$/) });
export const acceptedFeedbackSchema = sentSchema.extend({
  ticket: z.union([ticketSchema, issueTicket]),
});
