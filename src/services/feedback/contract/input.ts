import { z } from "zod";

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
