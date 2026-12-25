import { nanoid } from "nanoid";

import { ApiError } from "@/lib/errors";
import { invalidateUploadCaches } from "@/publicRead/client/invalidate";
import { enqueueAutoModeration } from "@/queues/client/autoModeration";
import {
  appendCommentVersion,
  acceptedEdit,
  getCommentEditState,
} from "@/repositories/submission/appendCommentVersion";
import type { UgcActionDependencies, UgcActionInput } from "@/services/ugc/contract/actions";
import { readAttachments, publicAttachments } from "@/services/ugc/contract/commentAttachment";
import { commentContentSchema } from "@/services/ugc/contract/commentContent";
import {
  discardUploads,
  prepareAttachments,
  type UploadInput,
} from "@/services/ugc/submission/commentAttachment";

interface EditCommentInput extends UgcActionInput, UploadInput {
  content: string;
  parentSnapshotId: string;
  clientRequestId?: string;
}

function rejectEdit(
  reason: "not_found" | "unauthorized" | "conflict",
  changingAttachment: boolean,
): never {
  if (reason === "not_found") {
    throw new ApiError(404, "SUBMISSION_NOT_FOUND", "Comment not found.");
  }
  if (reason === "unauthorized") {
    throw new ApiError(
      403,
      "COMMENT_EDIT_OWNER_ONLY",
      changingAttachment
        ? "Only the uploader can change a comment attachment."
        : "Only the author or an admin can edit a comment.",
    );
  }
  throw new ApiError(
    409,
    "COMMENT_EDIT_CONFLICT",
    "Comment changed or cannot be edited in its current status.",
  );
}

async function checkAttachmentReplacement(
  db: D1Database,
  submissionId: string,
  actorId: string,
  parentSnapshotId: string,
) {
  const comment = await getCommentEditState(db, submissionId);
  if (!comment) {
    rejectEdit("not_found", true);
  }
  if (comment.userId !== actorId) {
    rejectEdit("unauthorized", true);
  }
  if (!comment.editable || comment.snapshotId !== parentSnapshotId) {
    rejectEdit("conflict", true);
  }
  return readAttachments(comment.attachments);
}

export async function editComment(dependencies: UgcActionDependencies, input: EditCommentInput) {
  const { bindings } = dependencies;
  const normalized = commentContentSchema.safeParse(input.content);
  if (!normalized.success) {
    throw new ApiError(422, "VALIDATION_ERROR", "Invalid comment content.");
  }
  const { submissionId, clientRequestId, parentSnapshotId, actor } = input;
  const replay = async () => {
    if (!clientRequestId) {
      return null;
    }
    const receipt = await acceptedEdit(
      bindings.DB,
      submissionId,
      actor.uid,
      clientRequestId,
      parentSnapshotId,
    );
    if (!receipt) {
      return null;
    }
    const { attachments, ...version } = receipt;
    return {
      submission: {
        ...version,
        status: "pending_openai" as const,
        ...(attachments ? { attachments: publicAttachments(attachments) } : {}),
      },
    };
  };
  const accepted = await replay();
  if (accepted) {
    return accepted;
  }
  const changed = input.attachments !== undefined || input.files.length > 0;
  let previous: ReturnType<typeof readAttachments> = [];
  try {
    if (changed) {
      previous = await checkAttachmentReplacement(
        bindings.DB,
        submissionId,
        actor.uid,
        parentSnapshotId,
      );
    }
  } catch (error) {
    // A concurrent retry may have committed since the initial lookup.
    const saved = await replay();
    if (saved) {
      return saved;
    }
    throw error;
  }
  const { stored, paths } = await prepareAttachments(bindings, submissionId, input, previous);
  const result = await appendCommentVersion(bindings.DB, {
    submissionId: input.submissionId,
    parentSnapshotId: input.parentSnapshotId,
    actorId: input.actor.uid,
    snapshotId: nanoid(12),
    content: normalized.data,
    attachments: changed ? stored : undefined,
    clientRequestId,
  }).catch(async (error: unknown) => {
    await discardUploads(bindings, submissionId, paths, true);
    const saved = await replay();
    if (saved) {
      return { outcome: "replayed" as const, ...saved };
    }
    throw error;
  });
  if (result.outcome === "replayed") {
    return { submission: result.submission };
  }
  if (result.outcome !== "appended") {
    await discardUploads(bindings, submissionId, paths);
  }
  if (result.outcome !== "appended" && result.outcome !== "unchanged") {
    const saved = await replay();
    if (saved) {
      return saved;
    }
    rejectEdit(result.outcome, changed);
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
        if (!changed && !clientRequestId) {
          throw error;
        }
        console.warn("comment attachment moderation enqueue failed", submission.id, error);
      },
    );
  }
  return { submission };
}
