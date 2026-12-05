import { nanoid } from "nanoid";

import { ApiError } from "@/lib/errors";
import { invalidateUploadCaches } from "@/publicRead/client/invalidate";
import { enqueueAutoModeration } from "@/queues/client/autoModeration";
import { appendCommentVersion } from "@/repositories/submission/appendCommentVersion";
import type { UgcActionDependencies, UgcActionInput } from "@/services/ugc/contract/actions";
import type { AttachmentChange } from "@/services/ugc/contract/commentAttachment";
import { commentContentSchema } from "@/services/ugc/contract/commentContent";
import {
  discardCommentAttachment,
  discardUnreferencedCommentAttachment,
} from "@/services/ugc/submission/commentAttachment";

interface EditCommentInput extends UgcActionInput {
  content: string;
  parentSnapshotId: string;
  attachment?: AttachmentChange;
}

export async function editComment(dependencies: UgcActionDependencies, input: EditCommentInput) {
  const { bindings } = dependencies;
  const normalized = commentContentSchema.safeParse(input.content);
  if (!normalized.success) {
    throw new ApiError(422, "VALIDATION_ERROR", "Invalid comment content.");
  }
  const result = await appendCommentVersion(bindings.DB, {
    submissionId: input.submissionId,
    parentSnapshotId: input.parentSnapshotId,
    actorId: input.actor.uid,
    snapshotId: nanoid(12),
    content: normalized.data,
    attachment: input.attachment,
  }).catch(async (error: unknown) => {
    await discardUnreferencedCommentAttachment(bindings, input.attachment?.image?.filePath);
    throw error;
  });
  if (result.outcome !== "appended" && input.attachment?.image) {
    await discardCommentAttachment(bindings, input.attachment.image.filePath);
  }
  if (result.outcome === "not_found") {
    throw new ApiError(404, "SUBMISSION_NOT_FOUND", "Comment not found.");
  }
  if (result.outcome === "unauthorized") {
    throw new ApiError(
      403,
      "COMMENT_EDIT_OWNER_ONLY",
      input.attachment !== undefined
        ? "Only the uploader can change a comment attachment."
        : "Only the author or an admin can edit a comment.",
    );
  }
  if (result.outcome === "conflict") {
    throw new ApiError(
      409,
      "COMMENT_EDIT_CONFLICT",
      "Comment changed or cannot be edited in its current status.",
    );
  }
  const { submission } = result;
  if (result.outcome === "appended") {
    // Preserve invalidation on queue failure; the committed version remains pending for backfill.
    dependencies.defer(
      invalidateUploadCaches({
        kv: bindings.OEM_KV,
        kind: "comment",
        markerId: submission.markerId,
      }),
    );
    await enqueueAutoModeration(bindings, submission.id, submission.snapshotId).catch(
      (error: unknown) => {
        if (input.attachment === undefined) {
          throw error;
        }
        console.warn("comment attachment moderation enqueue failed", submission.id, error);
      },
    );
  }
  return { submission };
}
