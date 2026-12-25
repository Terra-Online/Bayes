import { z } from "zod";

export const attachmentSchema = z.object({
  id: z.string().min(1).max(64),
  spoiler: z.boolean(),
  sourceSizeBytes: z.number().int().positive(),
});

export type CommentAttachment = z.infer<typeof attachmentSchema>;
const storedAttachments = z.array(
  attachmentSchema.extend({
    filePath: z.string().min(1),
    mimeType: z.string().min(1),
    sizeBytes: z.number().int().positive(),
  }),
);
export type StoredAttachment = z.infer<typeof storedAttachments>[number];

export type AttachmentInput = { spoiler: boolean } & ({ id: string } | { fileIndex: number });

export function readAttachments(value: string | null): StoredAttachment[] {
  return value ? storedAttachments.parse(JSON.parse(value)) : [];
}

export function publicAttachments(value: string | null) {
  return readAttachments(value).map(({ id, spoiler, sourceSizeBytes }) => ({
    id,
    spoiler,
    sourceSizeBytes,
  }));
}

export function serializeAttachments(files: StoredAttachment[]) {
  // SQL compares the immutable JSON as text. Use schema order for both uploads and retained files.
  return files.length ? JSON.stringify(storedAttachments.parse(files)) : null;
}
