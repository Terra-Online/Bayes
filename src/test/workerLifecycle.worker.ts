// Local workerd fixture for public reads, upstream sockets, and outbox delivery.
import { Hono } from "hono";

import { createApp } from "@/app";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import { onAppError } from "@/middleware/error-handler";
import { requestIdMiddleware } from "@/middleware/request-id";
import { listCachedPublicCommentsByMarker } from "@/publicRead/origin/markerComments";
import { listCachedPublicImagesByMarker } from "@/publicRead/origin/markerImages";
import {
  getBinding,
  getBindingAccount,
  saveBinding,
  updateBindingCredentials,
} from "@/repositories/binding/repository";
import type { EndfieldBindingRow } from "@/repositories/binding/types";
import { D1HeatmapObjectStore, R2HeatmapObjectStore } from "@/repositories/heatmap/objectStore";
import { getNotificationById } from "@/repositories/notifications";
import { createRoutes as positionRoutes } from "@/routes/locator/positionRoutes";
import { createRoutes as notificationRoutes } from "@/routes/notify/createRoutes";
import { handleNotificationLiveUpgrade } from "@/routes/notify/liveUpgrade";
import { runWithAuthRequest } from "@/services/auth/betterAuth";
import { runHeatmapMaintenance } from "@/services/heatmap/publisher";
import { publishNotificationsCreated } from "@/services/notify/live";
import { invalidateBindingCaches } from "@/services/official/auth/credentialCache";
import { createEndfieldDeviceProfile } from "@/services/official/client/deviceProfile";
import {
  connectEndfieldPositionSocket,
  getEndfieldPosition,
  getEndfieldPositionFromSocket,
} from "@/services/official/client/positionSocket";
import type { EndfieldDeviceProfile } from "@/services/official/contract/deviceProfile";
import { drainUserProgressStatsOutbox } from "@/services/progress/outbox";
import type { AppEnv, Bindings } from "@/types/app";

// Exercise the production entrypoint through a native service binding, rather
// than constructing a Node stand-in for WorkerEntrypoint.
export { PublicReadCache } from "@/publicRead/origin/entrypoint";
export { OEMNotificationDO } from "@/services/notify/live";

interface FixtureEnv extends Bindings {
  PUBLIC_ORIGIN: Fetcher;
  TEST_GATE: Fetcher;
  STATS: Fetcher;
  KV: KVNamespace;
  DB: D1Database;
  TEST_HEATMAP_R2?: R2Bucket;
}

// Production HTTP/auth and real notification DOs; only the remote game is replaced.
const connectionApp = new Hono<AppEnv>()
  .use("*", requestIdMiddleware)
  .onError(onAppError)
  .route("/locator", positionRoutes())
  .route("/notify/v1", notificationRoutes());
const heatmapApp = createApp();

// Only external Stats routing is substituted. Unconfigured binding access fails loudly.
function outboxBindings(env: FixtureEnv): Bindings {
  const stats = new Proxy({} as Bindings["OEM_STATS_DO"], {
    get(_target, key) {
      if (key === "getByName") {
        return () => env.STATS;
      }
      throw new Error(`Unexpected Stats namespace operation: ${String(key)}`);
    },
  });
  return new Proxy({} as Bindings, {
    get(_target, key) {
      if (key === "DB") {
        return env.DB;
      }
      if (key === "OEM_STATS_DO") {
        return stats;
      }
      throw new Error(`Unexpected outbox binding: ${String(key)}`);
    },
  });
}

interface PublicReadObservation {
  db: D1Database;
  statements: number;
}

function observePublicReads(env: FixtureEnv, request: Request): PublicReadObservation {
  const observation: PublicReadObservation = { db: env.DB, statements: 0 };
  function observeStatement(statement: D1PreparedStatement): D1PreparedStatement {
    return new Proxy(statement, {
      get(target, key) {
        if (key === "bind") {
          return (...values: unknown[]) => observeStatement(target.bind(...values));
        }
        const value = Reflect.get(target, key);
        if (typeof value !== "function") {
          return value;
        }
        return async (...args: unknown[]) => {
          // Count executions, not prepare/bind, to preserve the cold/warm read budget.
          observation.statements++;
          if (request.headers.has("x-test-block")) {
            await env.TEST_GATE.fetch("https://gate/");
          }
          return Reflect.apply(value, target, args);
        };
      },
    });
  }
  observation.db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => observeStatement(target.prepare(sql));
      }
      throw new Error(`Unexpected public-read database operation: ${String(key)}`);
    },
  });
  return observation;
}
// Count native timers so a completed request cannot leave polling or deadlines alive.
const timers = new Set<unknown>();
const nativeTimeout = globalThis.setTimeout;
const nativeInterval = globalThis.setInterval;
const nativeClearTimeout = globalThis.clearTimeout;
const nativeClearInterval = globalThis.clearInterval;
globalThis.setTimeout = ((callback: () => void, ms?: number) => {
  const id = nativeTimeout(() => {
    timers.delete(id);
    callback();
  }, ms);
  timers.add(id);
  return id;
}) as typeof setTimeout;
globalThis.setInterval = ((callback: () => void, ms?: number) => {
  const id = nativeInterval(callback, ms);
  timers.add(id);
  return id;
}) as typeof setInterval;
globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
  timers.delete(id);
  nativeClearTimeout(id);
}) as typeof clearTimeout;
globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
  timers.delete(id);
  nativeClearInterval(id);
}) as typeof clearInterval;
const gameIdentity = {
  provider: "skland" as const,
  roleId: "role",
  serverId: 1,
  cred: "cred",
  token: "token",
};

export default {
  async fetch(request: Request, env: FixtureEnv, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (path === "/test-heatmap-publish") {
      await runHeatmapMaintenance(env, Number(await request.text()));
      return Response.json({ ok: true });
    }
    if (path === "/test-heatmap-copy" && env.HEATMAP_DB && env.TEST_HEATMAP_R2) {
      const key = await request.text();
      const source = new D1HeatmapObjectStore(env.HEATMAP_DB);
      const target = new R2HeatmapObjectStore(env.TEST_HEATMAP_R2);
      const object = (await source.getMany([key])).get(key);
      if (!object) {
        return new Response(null, { status: 404 });
      }
      await target.putMany([object]);
      const copy = (await target.getMany(await target.list(key))).get(key)!;
      return new Response(copy.body, {
        headers: { ETag: copy.etag, "x-test-encoding": copy.encoding },
      });
    }
    if (env.HEATMAP_DB && path.startsWith("/locator/")) {
      return runWithAuthRequest(() => heatmapApp.fetch(request, env, ctx));
    }
    if (path.startsWith("/locator/") || path.startsWith("/notify/")) {
      return runWithAuthRequest(async () => {
        const upgrade = await handleNotificationLiveUpgrade(request, env);
        return upgrade ?? connectionApp.fetch(request, env, ctx);
      });
    }
    if (path === "/seed-binding") {
      // Scenario setup uses production encryption, not a second crypto implementation.
      const profile = createEndfieldDeviceProfile("native-browser-device-1234567890");
      await saveBinding(
        env.DB,
        "user",
        "skland",
        { serverId: 1, roleId: "role", nickname: "", serverName: "" },
        {
          cred: await encryptSecret("cred", env.BETTER_AUTH_SECRET!),
          token: await encryptSecret("token", env.BETTER_AUTH_SECRET!),
        },
        profile,
      );
      invalidateBindingCaches(env, "user");
      return Response.json({ ok: true });
    }
    if (path.startsWith("/publish/")) {
      const notification = await getNotificationById(env.DB, path.slice("/publish/".length));
      if (!notification) {
        throw new Error("Missing notification fixture");
      }
      await publishNotificationsCreated(env, [notification]);
      return Response.json({ ok: true });
    }
    if (path === "/binding-credentials") {
      const row = await env.DB.prepare(
        "SELECT * FROM endfield_bindings WHERE uid = 'user'",
      ).first<EndfieldBindingRow>();
      if (!row) {
        throw new Error("Missing binding fixture");
      }
      return Response.json({
        cred: await decryptSecret(row.cred_enc, env.BETTER_AUTH_SECRET!),
        token: await decryptSecret(row.token_enc, env.BETTER_AUTH_SECRET!),
      });
    }
    if (path === "/timers") {
      return Response.json({ timers: timers.size });
    }
    if (path === "/position-fallback") {
      return Response.json({
        position: await getEndfieldPosition(gameIdentity),
        timers: timers.size,
      });
    }
    if (path === "/position-attempt" || path === "/position-fallback-attempt") {
      try {
        const position =
          path === "/position-fallback-attempt"
            ? await getEndfieldPosition(gameIdentity)
            : await getEndfieldPositionFromSocket(gameIdentity, 100);
        return Response.json({ position, timers: timers.size });
      } catch (error) {
        if (!(error instanceof ApiError)) {
          throw error;
        }
        return Response.json({
          error: { code: error.code, status: error.status, details: error.details },
          timers: timers.size,
        });
      }
    }
    if (path.startsWith("/origin/")) {
      const url = new URL(request.url);
      url.pathname = path.slice("/origin".length);
      return env.PUBLIC_ORIGIN.fetch(new Request(url, request));
    }
    if (path.startsWith("/credential/")) {
      let binding = await getBinding(env.DB, "user");
      if (!binding) {
        throw new Error("Missing local binding fixture");
      }
      if (!binding.account_id) {
        // The persistence scenario seeds an active row before entering workerd.
        await saveBinding(
          env.DB,
          binding.uid,
          binding.provider,
          { serverId: binding.server_id, roleId: binding.role_id, nickname: "", serverName: "" },
          { cred: binding.cred_enc, token: binding.token_enc },
        );
        binding = await getBinding(env.DB, "user");
      }
      const account = binding?.account_id
        ? await getBindingAccount(env.DB, "user", binding.account_id)
        : null;
      if (!account) {
        throw new Error("Missing local binding account fixture");
      }
      const profile = { deviceId: "new-device" } as EndfieldDeviceProfile;
      if (path.endsWith("stale")) {
        await updateBindingCredentials(env.DB, {
          account,
          credEnc: account.cred_enc,
          tokenEnc: "winner",
        });
      }
      try {
        const updated = await updateBindingCredentials(env.DB, {
          account,
          credEnc: "new-cred",
          tokenEnc: "new-token",
          deviceProfile: profile,
        });
        return Response.json({ updated: Boolean(updated) });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (path === "/outbox") {
      await drainUserProgressStatsOutbox(outboxBindings(env), "user");
      // A failed delivery also writes (retry/blocked). Only persisted processing is success.
      const row = await env.DB.prepare(
        "SELECT status, processed_at FROM progress_stats_outbox WHERE event_id = 'event'",
      ).first<{ status: string; processed_at: number | null }>();
      const delivered = row?.status === "processed" && row.processed_at !== null;
      return Response.json({ delivered, timers: timers.size });
    }
    if (path === "/socket" || path === "/position") {
      if (path === "/position") {
        const position = await getEndfieldPositionFromSocket(gameIdentity);
        return Response.json({ position, timers: timers.size });
      }
      const controller = new AbortController();
      let subscribed!: () => void;
      const ready = new Promise<void>((resolve) => {
        subscribed = resolve;
      });
      const connection = await connectEndfieldPositionSocket(
        { ...gameIdentity, signal: controller.signal },
        { onSubscribed: subscribed },
      );
      await ready;
      const active = timers.size;
      controller.abort();
      connection.close();
      return Response.json({ active, timers: timers.size });
    }
    const observation = observePublicReads(env, request);
    const payload = {
      db: observation.db,
      kv: env.KV,
      markerIds: [path.slice(1)],
      limit: 6,
      replyLimit: 3,
      assetBaseUrl: "https://assets.test",
      cacheNamespace: "prod" as const,
      waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
    };
    const items =
      request.headers.get("x-test-kind") === "comments"
        ? await listCachedPublicCommentsByMarker(payload)
        : await listCachedPublicImagesByMarker(payload);
    return Response.json({ items, statements: observation.statements });
  },
};
