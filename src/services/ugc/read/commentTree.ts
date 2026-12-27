import type { PublicCommentNode } from "@/repositories/submission/types";

/** Apply per-parent branch limits consistently to cached and uncached trees.
 * Empty hidden branches never take a slot, including when replyLimit is zero.
 * replyCount describes the pruned tree before request-specific limits.
 */
export function selectCommentBranches(
  comments: PublicCommentNode[],
  limit: number,
  replyLimit: number,
): PublicCommentNode[] {
  // Keep decoded branches intact for the common case where all children fit.
  // Copy only the path to a pruned branch. Viewer overlays own their own tree.
  let selected: PublicCommentNode[] | undefined = Array.isArray(comments) ? undefined : [];
  let kept = 0;
  for (const comment of comments) {
    if (kept >= limit) {
      break;
    }
    const replies =
      Array.isArray(comment.replies) && comment.replies.length === 0
        ? comment.replies
        : selectCommentBranches(comment.replies, replyLimit, replyLimit);
    if (comment.type === "placeholder" && replies.length === 0) {
      selected ??= comments.slice(0, kept);
      continue;
    }
    if (replies !== comment.replies) {
      selected ??= comments.slice(0, kept);
      selected.push({ ...comment, replies });
    } else {
      selected?.push(comment);
    }
    kept++;
  }
  return selected ?? (kept === comments.length ? comments : comments.slice(0, kept));
}
