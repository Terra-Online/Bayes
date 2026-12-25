import { incrementUsage } from "@/repositories/report/service-usage";

// No caller-supplied paths, queries, user IDs, exception text or coordinates.
const services = new Map([
  ["POST /progress/v1/sync", "map_sync"],
  ["POST /progress/v1/archive/sync", "archive_sync"],
  ["GET /progress/v1/state", "map_read"],
  ["GET /progress/v1/archive/state", "archive_read"],
  ["GET /progress/v1/history", "map_history"],
  ["POST /progress/v1/restore", "map_restore"],
  ["GET /sync/v1/official", "official_read"],
  ["GET /locator/position", "position_read"],
  ["POST /binding/v1/endfield/bind-role", "role_bind"],
  ["POST /binding/v1/endfield/switch-role", "role_switch"],
  ["POST /binding/v1/endfield/roles/refresh", "role_refresh"],
  ["POST /binding/v1/endfield/disable", "role_disable"],
  ["POST /binding/v1/endfield/unlink", "role_unlink"],
]);

async function observe(
  db: D1Database,
  service: string,
  origin: "request" | "stream",
  outcome: string,
) {
  try {
    await incrementUsage(db, service, origin, outcome, Date.now());
  } catch {
    console.error("[service-usage] observation failed", { service, origin, outcome });
  }
}

export function observeServiceResponse(
  db: D1Database,
  ctx: ExecutionContext,
  method: string,
  path: string,
  response: Response,
) {
  const service = services.get(method + " " + path);
  // Ignore preflight and unadmitted traffic. Successful map/archive syncs
  // are already counted atomically by the database receipt triggers.
  if (!service || response.status === 401 || response.status === 429) {
    return;
  }
  const replay = response.headers.get("x-progress-idempotent") === "true";
  if ((service === "map_sync" || service === "archive_sync") && response.ok && !replay) {
    return;
  }
  let outcome = "rejected";
  if (response.ok) {
    outcome = replay ? "replayed" : "ok";
  } else if (response.status === 409) {
    outcome = "conflict";
  } else if (response.status >= 500) {
    outcome = "failed";
  }
  ctx.waitUntil(observe(db, service, "request", outcome));
}

export function observePositionStream(
  db: D1Database,
  outcome: "first_position" | "closed_without_position",
) {
  return observe(db, "position_stream", "stream", outcome);
}
