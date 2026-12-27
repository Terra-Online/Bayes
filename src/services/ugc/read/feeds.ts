import { getPublicCommentContextById } from "@/repositories/submission/getPublicComment";
import {
  listCommentViewerStateByMarker,
  type CommentViewerReaction,
} from "@/repositories/submission/listComments";
import {
  listImageViewerReactionsByMarker,
  type ImageViewerReaction,
} from "@/repositories/submission/listImages";
import type {
  PublicCommentNode,
  PublicSubmissionImage,
  UserSubmissionComment,
} from "@/repositories/submission/types";
import type { ImageReadScope } from "@/services/ugc/contract/imageScope";

export async function readCommentViewerFeed(
  db: D1Database,
  input: {
    markerIds: string[];
    viewerUserId: string;
    publicComments: PublicCommentNode[];
  },
): Promise<PublicCommentNode[]> {
  const submissionIds: string[] = [];
  const collectIds = (comments: PublicCommentNode[]): void => {
    for (const comment of comments) {
      submissionIds.push(comment.id);
      if (comment.replies.length) {
        collectIds(comment.replies);
      }
    }
  };
  collectIds(input.publicComments);
  const state = await listCommentViewerStateByMarker(db, {
    userId: input.viewerUserId,
    markerIds: input.markerIds,
    submissionIds,
    pendingLimit: 200,
  });
  const comments = applyCommentViewerReactions(input.publicComments, state.reactions);
  // Most reads have no pending revisions. Only index the tree when merging one.
  return state.pendingComments.length
    ? mergeViewerPendingComments(comments, state.pendingComments)
    : comments;
}
export async function readImageViewerFeed(
  db: D1Database,
  input: {
    markerIds: string[];
    viewerUserId: string;
    publicImages: PublicSubmissionImage[];
    scope: ImageReadScope;
  },
): Promise<PublicSubmissionImage[]> {
  const reactions = await listImageViewerReactionsByMarker(db, {
    userId: input.viewerUserId,
    markerIds: input.markerIds,
    submissionIds: input.publicImages.map((item) => item.id),
    ...input.scope,
  });
  return applyImageViewerReactions(input.publicImages, reactions);
}

function applyCommentViewerReactions(
  comments: PublicCommentNode[],
  reactions: Map<string, CommentViewerReaction>,
): PublicCommentNode[] {
  return comments.map((comment) => {
    const replies = comment.replies.length
      ? applyCommentViewerReactions(comment.replies, reactions)
      : [];
    if (comment.type === "placeholder") {
      return { ...comment, replies };
    }
    const reaction = reactions.get(comment.id);
    return {
      ...comment,
      viewerVote: reaction?.viewerVote ?? 0,
      flagged: reaction?.flagged ?? false,
      replies,
    };
  });
}

function mergeViewerPendingComments(
  publicComments: PublicCommentNode[],
  viewerComments: UserSubmissionComment[],
): PublicCommentNode[] {
  const commentById = new Map<string, PublicCommentNode>();
  const indexTree = (comments: PublicCommentNode[]): void => {
    comments.forEach((comment) => {
      commentById.set(comment.id, comment);
      if (comment.replies.length) {
        indexTree(comment.replies);
      }
    });
  };
  indexTree(publicComments);

  const pendingRoots: PublicCommentNode[] = [];
  const pending = viewerComments
    .filter((comment) => comment.status === "pending_openai" || comment.status === "pending_audit")
    .sort(
      (left, right) =>
        left.depth - right.depth ||
        right.createdAt.localeCompare(left.createdAt) ||
        right.id.localeCompare(left.id),
    );

  pending.forEach((comment) => {
    const existing = commentById.get(comment.id);
    if (existing) {
      if (existing.type === "placeholder") {
        Object.assign(existing, {
          ...comment,
          type: "comment",
          replies: existing.replies,
          replyCount: existing.replyCount,
        });
        return;
      }
      // Replace only the version, retaining the public tree and viewer reactions.
      Object.assign(existing, {
        content: comment.content,
        snapshotId: comment.snapshotId,
        status: comment.status,
        attachments: comment.attachments,
      });
      return;
    }

    const normalized: PublicCommentNode = {
      ...comment,
      replyCount: comment.replyCount ?? 0,
      replies: comment.replies ?? [],
    };
    const parent = normalized.parentId ? commentById.get(normalized.parentId) : undefined;
    if (parent) {
      parent.replies.push(normalized);
      parent.replyCount += 1;
    } else {
      pendingRoots.push(normalized);
    }
    commentById.set(normalized.id, normalized);
  });

  return pendingRoots.length > 0 ? [...pendingRoots, ...publicComments] : publicComments;
}
function applyImageViewerReactions(
  images: PublicSubmissionImage[],
  reactions: Map<string, ImageViewerReaction>,
): PublicSubmissionImage[] {
  return images.map((image) => {
    const reaction = reactions.get(image.id);
    return {
      ...image,
      upvoted: reaction?.upvoted ?? false,
      flagged: reaction?.flagged ?? false,
    };
  });
}

/** Public structure is selected before applying any private owner version. */
export async function readCommentContext(
  db: D1Database,
  input: { id: string; markerId: string; viewerUserId?: string },
) {
  const context = await getPublicCommentContextById(db, input);
  if (!context || !input.viewerUserId) {
    return context;
  }
  const { pendingComments } = await listCommentViewerStateByMarker(db, {
    markerIds: [input.markerId],
    userId: input.viewerUserId,
    submissionIds: [],
    pendingLimit: 200,
  });
  const pendingById = new Map(pendingComments.map((comment) => [comment.id, comment]));
  const overlay = (comment: PublicCommentNode): PublicCommentNode => {
    const pending = pendingById.get(comment.id);
    return pending
      ? {
          ...comment,
          ...pending,
          type: "comment" as const,
          replies: comment.replies,
          replyCount: comment.replyCount,
          content: pending.content,
          snapshotId: pending.snapshotId,
          status: pending.status,
          attachments: pending.attachments,
        }
      : comment;
  };
  return {
    ...context,
    path: context.path.map(overlay),
    replies: context.replies.map(overlay),
  };
}
