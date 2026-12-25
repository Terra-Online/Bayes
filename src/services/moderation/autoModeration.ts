import type { Redis } from "@upstash/redis";

import { getRuntimeConfig, type RuntimeConfig } from "@/lib/config";
import {
  AI_ACTIVE_MODERATION_NOTE_PREFIX,
  AI_PENDING_AUDIT_MODERATION_NOTE_PREFIX,
} from "@/lib/moderation";
import { prewarmPublicUgcAsset } from "@/lib/publicUgcAssets";
import { createRedisClient } from "@/lib/redis";
import { invalidateUploadCaches } from "@/publicRead/client/invalidate";
import { ensureAutoModerationBackfill } from "@/queues/client/autoModeration";
import { enqueueApprovedCommentTransPrewarm } from "@/queues/client/commentTranslation";
import {
  getAutomaticReviewTarget,
  reviewSnapshot,
  type ReviewTarget,
} from "@/repositories/submission/reviewSnapshot";
import { applyUserPointsDelta } from "@/repositories/users";
import { getModerationPointsDeltaWithDailyBackoff } from "@/services/karma/moderationPoints";
import { hintUgcEvent } from "@/services/notify/hints";
import type { Bindings } from "@/types/app";

import { notifySubmissionModerationResult } from "./notifications";
import { requestOpenAiModeration, type OpenAiModerationResult } from "./openAiModeration";

const SELECTED_MODERATION_MAX_RUNTIME_MS = 25_000;

export interface AutoModerationRunInput {
  submissionIds?: string[];
  limit?: number;
}

export interface AutoModerationStats {
  processed: number;
  active: number;
  pendingAudit: number;
  // Retained in existing responses; automatic moderation currently never archives submissions.
  stale: number;
}

export type AutoModerationRunResult =
  | (AutoModerationStats & { mode: "selected"; requested: number })
  | (AutoModerationStats & { mode: "queue"; requested: number; enqueued: number });

interface AutoModerationRuntime {
  bindings: Bindings;
  config: RuntimeConfig;
  redis: Redis;
}

interface AutoModerationDecision {
  nextStatus: "active" | "pending_audit";
  moderationNote: string;
}

function createAutoModerationRuntime(bindings: Bindings): AutoModerationRuntime {
  const config = getRuntimeConfig(bindings);
  const redis = createRedisClient(bindings);
  return { bindings, config, redis };
}

function createAutoModerationStats(): AutoModerationStats {
  return { processed: 0, active: 0, pendingAudit: 0, stale: 0 };
}

function recordAutoModerationStatus(
  stats: AutoModerationStats,
  status: "active" | "pending_audit",
): void {
  stats.processed += 1;
  if (status === "active") {
    stats.active += 1;
  } else {
    stats.pendingAudit += 1;
  }
}

export async function runAutoModerationRequest(
  bindings: Bindings,
  input: AutoModerationRunInput,
): Promise<AutoModerationRunResult> {
  const review = createAutoModerationReviewer(bindings);
  const stats = createAutoModerationStats();
  if (input.submissionIds && input.submissionIds.length > 0) {
    const startedAt = Date.now();
    const ids = [...new Set(input.submissionIds.map((id) => id.trim()).filter(Boolean))];
    for (const submissionId of ids) {
      // Match the existing budget: finish an in-flight review before checking the next one.
      if (Date.now() - startedAt >= SELECTED_MODERATION_MAX_RUNTIME_MS) {
        break;
      }
      const target = await getAutomaticReviewTarget(bindings.DB, submissionId);
      const status = target ? await review({ submissionId, snapshotId: target.snapshotId }) : null;
      if (status) {
        recordAutoModerationStatus(stats, status);
      }
    }
    return { mode: "selected", requested: input.submissionIds.length, ...stats };
  }

  const limit = input.limit ?? 5;
  const enqueued = await ensureAutoModerationBackfill(bindings, limit);
  return { mode: "queue", requested: limit, enqueued, ...stats };
}

// Reuse configuration and Redis for all reviews in one request or queue batch.
export function createAutoModerationReviewer(
  bindings: Bindings,
): (input: {
  submissionId: string;
  snapshotId: string;
}) => Promise<"active" | "pending_audit" | null> {
  const runtime = createAutoModerationRuntime(bindings);
  return (input: { submissionId: string; snapshotId: string }) =>
    moderateSubmission(runtime, input.submissionId, input.snapshotId);
}

async function moderateSubmission(
  runtime: AutoModerationRuntime,
  submissionId: string,
  expectedSnapshotId: string,
): Promise<"active" | "pending_audit" | null> {
  const { bindings, config } = runtime;
  const submission = await getAutomaticReviewTarget(bindings.DB, submissionId, expectedSnapshotId);
  if (!submission) {
    return null;
  }

  if (config.skipAiModeration) {
    return applyAutoModerationDecision(runtime, submission, {
      nextStatus: "pending_audit",
      moderationNote: "AI moderation skipped; waiting for manual audit.",
    });
  }

  if (!bindings.OPENAI_API_KEY) {
    return applyAutoModerationDecision(runtime, submission, {
      nextStatus: config.localUploadAutoApprove ? "active" : "pending_audit",
      moderationNote: config.localUploadAutoApprove
        ? "Local upload debug auto-approved (OPENAI_API_KEY missing)."
        : "OpenAI moderation skipped in local mode; waiting for manual audit.",
    });
  }

  let approved: boolean;
  let categorySummary: string;
  try {
    // Bound memory and require an explicit clean decision for every unblurred image.
    const parts = submission.attachments?.length ? submission.attachments : [undefined];
    approved = false;
    categorySummary = "Incomplete review";
    for (const part of parts) {
      let imageUrl: string | undefined;
      if (part) {
        imageUrl = await resolveModerationImageUrl(bindings.UGC_BUCKET, part);
      } else if (submission.filePath) {
        imageUrl = await resolveModerationImageUrl(bindings.UGC_BUCKET, {
          filePath: submission.filePath,
          mimeType: submission.mimeType,
          fallbackUrl: config.ugcAssetBaseUrl.replace(/\/$/, "") + "/" + submission.filePath,
        });
      }
      const result = await requestOpenAiModeration(bindings.OPENAI_API_KEY, {
        text: submission.content ?? "",
        imageUrl,
        clientRequestId:
          `moderation:${submissionId}:${submission.snapshotId}` + (part ? ":" + part.id : ""),
      });
      approved = result.outcome === "classified" && !result.flagged;
      categorySummary = describeModerationResult(result);
      if (!approved) {
        break;
      }
    }
  } catch (error) {
    approved = false;
    categorySummary = `OpenAI moderation failed (${formatModerationError(error)}), sent to manual audit.`;
  }

  return applyAutoModerationDecision(runtime, submission, {
    nextStatus: approved ? "active" : "pending_audit",
    moderationNote: approved
      ? `${AI_ACTIVE_MODERATION_NOTE_PREFIX} ${categorySummary}`
      : `${AI_PENDING_AUDIT_MODERATION_NOTE_PREFIX} ${categorySummary}`,
  });
}

function describeModerationResult(result: OpenAiModerationResult): string {
  switch (result.outcome) {
    case "classified":
      return result.categorySummary;
    case "empty_input":
      return "empty moderation input; sent to manual audit.";
    case "missing_decision":
      return "OpenAI moderation returned no explicit decision; sent to manual audit.";
    case "http_error":
      return `OpenAI moderation unavailable (${result.status}, request_id=${result.requestId}${result.detail ? `, ${result.detail}` : ""}), sent to manual audit.`;
  }
}

async function applyAutoModerationDecision(
  runtime: AutoModerationRuntime,
  submission: ReviewTarget,
  decision: AutoModerationDecision,
): Promise<"active" | "pending_audit" | null> {
  const { bindings, config, redis } = runtime;
  const { nextStatus } = decision;
  const transition = await reviewSnapshot(bindings.DB, {
    target: submission,
    expectedReviewStatus: "pending_openai",
    decision: nextStatus === "active" ? "approved" : "pending_audit",
    note: decision.moderationNote,
    source: "ai",
    auditId: crypto.randomUUID(),
  });
  if (transition.outcome === "ignored") {
    return null;
  }
  await hintUgcEvent(bindings, transition.event);

  await notifySubmissionModerationResult(bindings, {
    submission,
    previousStatus: "pending_openai",
    nextStatus,
    source: "auto_moderation",
  }).catch((error) => {
    console.warn("submission moderation notification enqueue failed", {
      submissionId: submission.id,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  if (nextStatus !== "active") {
    return nextStatus;
  }

  // Keep automatic moderation's awaited task order and separate points write.
  if (submission.kind === "image") {
    await prewarmPublicUgcAsset(config.ugcAssetBaseUrl, submission.filePath);
    await invalidateUploadCaches({
      kv: bindings.OEM_KV,
      kind: "image",
      markerId: submission.markerId,
    });
  } else {
    await invalidateUploadCaches({
      kv: bindings.OEM_KV,
      kind: "comment",
      markerId: submission.markerId,
    });
    await enqueueApprovedCommentTransPrewarm(bindings, submission.id, "auto_moderation");
  }

  const pointsDelta =
    !transition.firstApproval || submission.creationSource === "admin"
      ? 0
      : await getModerationPointsDeltaWithDailyBackoff(redis, {
          userId: submission.userId,
          kind: submission.kind,
          status: nextStatus,
          role: submission.submitter?.role,
          surgeModeEnabled: config.surgeModeEnabled,
          surgeBackoffMultiplier: config.surgeBackoffMultiplier,
        });
  await applyUserPointsDelta(bindings.DB, submission.userId, pointsDelta);
  return nextStatus;
}

async function resolveModerationImageUrl(
  bucket: R2Bucket,
  payload: { filePath: string; mimeType: string | null; fallbackUrl?: string },
): Promise<string> {
  const object = await bucket.get(payload.filePath);
  if (!object) {
    if (!payload.fallbackUrl) {
      throw new Error("Missing comment screenshot");
    }
    return payload.fallbackUrl;
  }

  const mimeType =
    object.httpMetadata?.contentType ?? payload.mimeType ?? "application/octet-stream";
  const body = await object.arrayBuffer();
  return `data:${mimeType};base64,${arrayBufferToBase64(body)}`;
}

function arrayBufferToBase64(body: ArrayBuffer): string {
  const bytes = new Uint8Array(body);
  let binary = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, index + chunkSize);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}

function formatModerationError(error: unknown): string {
  if (error instanceof Error) {
    return error.name === "AbortError" ? "timeout" : error.message;
  }
  return "unknown error";
}
