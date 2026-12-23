import type { StatementSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { insertUser } from "@/test/fixtures/users";

import {
  cleanupProgressConsistencyRecords,
  getProgressStatsOutboxHealth,
  listDispatchableProgressStatsEvents,
  readProgressSyncInput,
} from "./repository";

describe("outbox query efficiency", () => {
  let database: TestDatabase;
  let eventInsert: StatementSync;
  const now = Date.parse("2026-09-05T12:00:00Z");

  beforeEach(() => {
    database = createTestDatabase();
    insertUser(database.sqlite, { uid: "user-1", karma: 1 });
    insertUser(database.sqlite, { uid: "blocked-user", karma: 1 });
    eventInsert = database.sqlite.prepare(`
      INSERT INTO progress_stats_outbox
        (event_id, uid, mutation_id, marker_index_hash, payload, status, next_attempt_at, created_at, processed_at)
      VALUES (?, ?, ?, 'manifest', '{}', ?, ?, ?, ?)
    `);
    database.sqlite.exec("BEGIN");
    for (let index = 0; index < 20000; index += 1) {
      insertEvent(`processed-${index}`, "processed", now - 60_000);
    }
    database.sqlite.exec("COMMIT");
  });
  afterEach(() => database.close());

  function insertEvent(
    eventId: string,
    status: string,
    createdAt: number,
    uid = "user-1",
    processedAt = now,
  ) {
    eventInsert.run(
      eventId,
      uid,
      eventId,
      status,
      now - 1,
      createdAt,
      status === "processed" ? processedAt : null,
    );
  }

  it("reads only the active partial index, not retained processed history", async () => {
    insertEvent("pending", "pending", now - 10000);
    insertEvent("retry", "retry", now - 40000);
    insertEvent("blocked", "blocked", now - 90000, "blocked-user");
    expect(await getProgressStatsOutboxHealth(database.db, now)).toEqual({
      pending: 2,
      blocked: 1,
      oldestAgeMs: 40000,
    });
    const plan = database.explain(database.queries.at(-1)!);
    expect(plan).toContain("idx_progress_stats_outbox_active_health");
    expect(plan).not.toMatch(/SCAN progress_stats_outbox\s*$/m);
  });

  it("returns zero health counts when all retained events are processed", async () => {
    expect(await getProgressStatsOutboxHealth(database.db, now)).toEqual({
      pending: 0,
      blocked: 0,
      oldestAgeMs: 0,
    });
    expect(database.explain(database.queries.at(-1)!)).toContain(
      "idx_progress_stats_outbox_active_health",
    );
  });

  it("preserves per-user ordering without scanning processed events in the predecessor lookup", async () => {
    insertEvent("blocked", "blocked", now - 60000, "blocked-user");
    insertEvent("behind-blocked", "pending", now - 50000, "blocked-user");
    insertEvent("pending-first", "pending", now - 40000);
    insertEvent("pending-second", "pending", now - 30000);
    const events = await listDispatchableProgressStatsEvents(database.db, now, 20);
    expect(events.map((event) => event.eventId)).toEqual(["pending-first"]);
    expect(database.explain(database.queries.at(-1)!)).toContain(
      "idx_progress_stats_outbox_unprocessed_user",
    );
  });

  it("cleans only expired processed records through the cleanup index", async () => {
    const old = now - 60 * 24 * 60 * 60 * 1000;
    insertEvent("expired", "processed", old, "user-1", old);
    insertEvent("old-pending", "pending", old);
    insertEvent("old-blocked", "blocked", old, "blocked-user");
    await cleanupProgressConsistencyRecords(database.db, now);
    expect(
      database.sqlite
        .prepare("SELECT id FROM progress_stats_outbox WHERE event_id = 'expired'")
        .get(),
    ).toBeUndefined();
    expect(
      database.sqlite
        .prepare("SELECT id FROM progress_stats_outbox WHERE event_id = 'old-pending'")
        .get(),
    ).toBeDefined();
    expect(
      database.sqlite
        .prepare("SELECT id FROM progress_stats_outbox WHERE event_id = 'old-blocked'")
        .get(),
    ).toBeDefined();
    const cleanup = database.queries.find((query) =>
      query.sql.includes("DELETE FROM progress_stats_outbox"),
    )!;
    expect(database.explain(cleanup)).toContain("idx_progress_stats_outbox_processed_cleanup");
  });
});

it("loads progress or the user's own receipt in one indexed lookup without profile columns", async () => {
  const database = createTestDatabase();
  try {
    const { db, sqlite, queries } = database;
    insertUser(sqlite, { uid: "lookup-a" });
    insertUser(sqlite, { uid: "lookup-b" });
    sqlite.exec(`
      UPDATE users SET progress_version=6, progress_retained_point_ids='["retained"]'
      WHERE id='lookup-a';
      INSERT INTO progress_sync_mutations
        (uid,mutation_id,request_hash,response_json,result_version,created_at)
      VALUES ('lookup-b','shared-key','hash-b','{"ok":true}',4,42);
    `);
    const before = queries.length;
    expect(await readProgressSyncInput(db, "lookup-a", "shared-key")).toMatchObject({
      mutation: null,
      progress: { progressVersion: 6, progressRetainedPointIds: ["retained"] },
    });
    const [lookup] = queries.slice(before);
    expect(queries).toHaveLength(before + 1);
    expect(lookup!.sql).not.toMatch(/SELECT\s+\*|email|nickname/i);
    expect(database.explain(lookup!)).toMatch(/SEARCH receipt.*uid=\? AND mutation_id=\?/);
    expect(await readProgressSyncInput(db, "lookup-b", "shared-key")).toEqual({
      mutation: {
        requestHash: "hash-b",
        responseJson: '{"ok":true}',
        resultVersion: 4,
        createdAt: 42,
      },
      progress: null,
    });
    sqlite.exec("DELETE FROM users WHERE id='lookup-b'");
    expect(await readProgressSyncInput(db, "lookup-b", "shared-key")).toEqual({
      mutation: null,
      progress: null,
    });
  } finally {
    database.close();
  }
});
