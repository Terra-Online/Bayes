import { expect, it } from "vitest";

import { createTestDatabase } from "@/test/database/createTestDatabase";

import { observeServiceResponse } from "./serviceUsage";

it("keeps request outcomes separate from transactional sync counts and ignores preflights", async () => {
  const database = createTestDatabase();
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (task: Promise<unknown>) => pending.push(task),
  } as unknown as ExecutionContext;
  try {
    const path = "/progress/v1/sync";
    observeServiceResponse(database.db, ctx, "POST", path, new Response());
    observeServiceResponse(
      database.db,
      ctx,
      "POST",
      path,
      new Response(null, { headers: { "x-progress-idempotent": "true" } }),
    );
    observeServiceResponse(database.db, ctx, "POST", path, new Response(null, { status: 409 }));
    observeServiceResponse(database.db, ctx, "GET", "/sync/v1/official", new Response());
    observeServiceResponse(database.db, ctx, "OPTIONS", "/sync/v1/official", new Response());
    await Promise.all(pending);
    expect(
      database.sqlite
        .prepare(
          "SELECT service,origin,outcome,count FROM service_usage_daily ORDER BY service,outcome",
        )
        .all(),
    ).toEqual([
      { service: "map_sync", origin: "request", outcome: "conflict", count: 1 },
      { service: "map_sync", origin: "request", outcome: "replayed", count: 1 },
      { service: "official_read", origin: "request", outcome: "ok", count: 1 },
    ]);
  } finally {
    database.close();
  }
});
