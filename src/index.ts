import { handleNotificationLiveUpgrade } from "@/routes/notify/liveUpgrade";
import { maintainTickets } from "@/services/feedback/delivery";
import { recordHeatmapFailure } from "@/services/heatmap/metrics";
import { runHeatmapMaintenance } from "@/services/heatmap/publisher";

import { createApp } from "./app";
import { getRuntimeConfig } from "./lib/config";
import { createRedisClient } from "./lib/redis";
import { withRequestTelemetry } from "./lib/requestTelemetry";
import { ensureAutoModerationBackfill } from "./queues/client/autoModeration";
import { handleQueue } from "./queues/runtime/entrypoint";
import { runWithAuthRequest } from "./services/auth/betterAuth";
import { evaluateKarmaIfDue } from "./services/karma/evaluation";
import { publishCollection } from "./services/progress/collection/publish";
import { drainProgressStatsOutbox } from "./services/progress/outbox";
import {
  cleanupProgressConsistencyRecords,
  getProgressStatsOutboxHealth,
} from "./services/progress/repository";
import { observeServiceResponse } from "./services/serviceUsage";
import type { Bindings } from "./types/app";
export { PublicReadCache } from "./publicRead/origin/entrypoint";
export { oem_imgTrans } from "./services/ugc/submission/imageTranscoderContainer";
export { OEMNotificationDO } from "./services/notify/live";
export { OEMStatsDO } from "./services/progress/statsDo";
export { OEMUserDO } from "./services/progress/userDo";

const app = createApp();

function isFeatureLocked(flag: string | undefined, defaultLocked = true): boolean {
  if (!flag) {
    return defaultLocked;
  }

  const normalized = flag.trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(normalized);
}

function runScheduledJobs(env: Bindings, ctx: ExecutionContext, scheduledTime: number): void {
  if (isFeatureLocked(env.LOCK_SCHEDULED_JOBS, false)) {
    console.warn("cron jobs skipped", {
      reason: "LOCK_SCHEDULED_JOBS enabled",
      at: new Date().toISOString(),
    });
    return;
  }

  const config = getRuntimeConfig(env);
  if (Number.isFinite(scheduledTime) && !isFeatureLocked(env.LOCK_PROGRESS_ENDPOINTS)) {
    ctx.waitUntil(
      publishCollection(env.DB, Date.now()).catch((error: unknown) => {
        console.error(
          "[progress][collection] refresh failed",
          error instanceof Error ? error.message : "unknown",
        );
        throw error;
      }),
    );
  }
  if (env.OEM_FEEDBACK) {
    ctx.waitUntil(maintainTickets(env));
  }
  if (env.HEATMAP_DB) {
    ctx.waitUntil(
      runHeatmapMaintenance(env, scheduledTime).catch(() => recordHeatmapFailure("publish")),
    );
  }

  // A slow or failed Karma evaluation must not delay moderation backfill.
  ctx.waitUntil(runScheduledKarmaEvaluation(env));
  if (config.scheduledModerationEnabled) {
    ctx.waitUntil(runScheduledModerationBackfill(env));
  }
}

async function runScheduledKarmaEvaluation(env: Bindings): Promise<void> {
  try {
    const redis = createRedisClient(env);
    const karmaEvaluation = await evaluateKarmaIfDue(env.DB, redis);
    console.warn("cron karma evaluation completed", {
      karmaEvaluation,
      at: new Date().toISOString(),
    });
  } catch (error) {
    console.error("cron karma evaluation failed", {
      error: error instanceof Error ? error.message : String(error),
      at: new Date().toISOString(),
    });
    throw error;
  }
}

async function runScheduledModerationBackfill(env: Bindings): Promise<void> {
  try {
    const enqueued = await ensureAutoModerationBackfill(env, 20);
    console.warn("cron moderation backfill completed", {
      enqueued,
      at: new Date().toISOString(),
    });
  } catch (error) {
    console.error("cron moderation backfill failed", {
      error: error instanceof Error ? error.message : String(error),
      at: new Date().toISOString(),
    });
    throw error;
  }
}

async function runProgressRecovery(env: Bindings): Promise<void> {
  const now = Date.now();
  try {
    await drainProgressStatsOutbox(env);
    if (new Date(now).getUTCMinutes() === 0) {
      await cleanupProgressConsistencyRecords(env.DB, now);
    }
    if (new Date(now).getUTCMinutes() % 5 === 0) {
      const health = await getProgressStatsOutboxHealth(env.DB, now);
      const unhealthy = health.blocked > 0 || health.oldestAgeMs > 5 * 60 * 1_000;
      const log = unhealthy ? console.error : console.warn;
      log("[progress][outbox] health", health);
    }
  } catch (error) {
    console.error("[progress][outbox] recovery failed", {
      error: error instanceof Error ? error.message : String(error),
      at: new Date().toISOString(),
    });
    throw error;
  }
}

export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext) {
    const url = new URL(request.url);
    const path = url.pathname;
    const handle = () =>
      runWithAuthRequest(async () => {
        if (request.headers.get("upgrade")) {
          const liveResponse = await handleNotificationLiveUpgrade(request, env, url);
          if (liveResponse) {
            return liveResponse;
          }
        }
        const response = await app.fetch(request, env, ctx);
        observeServiceResponse(env.DB, ctx, request.method, path, response);
        return response;
      });
    if (
      path === "/locator/heatmap" ||
      path === "/locator/heatmap-preference" ||
      path.startsWith("/locator/heatmap/")
    ) {
      return handle();
    }
    return withRequestTelemetry(request, "default", handle, url);
  },
  async scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) {
    ctx.waitUntil(runProgressRecovery(env));
    runScheduledJobs(env, ctx, event.scheduledTime);
  },
  queue: handleQueue,
};
