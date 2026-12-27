import type { StatementSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { applyMigrations, migrations } from "@/test/database/migrations";
import { insertUser } from "@/test/fixtures/users";

import { readArchiveProgressSyncInput } from "./archiveRepository";
import {
  cleanupProgressConsistencyRecords,
  getProgressStatsOutboxHealth,
  listDispatchableProgressStatsEvents,
  markProgressStatsEventProcessed,
  readProgressSyncInput,
  readUserProgress,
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
    expect(plan).toContain("COVERING INDEX idx_progress_stats_outbox_active_owner");
    expect(plan).not.toMatch(/SCAN progress_stats_outbox\s*$/m);
  });

  it("returns zero health counts when all retained events are processed", async () => {
    expect(await getProgressStatsOutboxHealth(database.db, now)).toEqual({
      pending: 0,
      blocked: 0,
      oldestAgeMs: 0,
    });
    expect(database.explain(database.queries.at(-1)!)).toContain(
      "COVERING INDEX idx_progress_stats_outbox_active_owner",
    );
  });

  it("preserves per-user ordering without scanning processed events in the predecessor lookup", async () => {
    insertEvent("blocked", "blocked", now - 60000, "blocked-user");
    insertEvent("behind-blocked", "pending", now - 50000, "blocked-user");
    insertEvent("pending-first", "pending", now - 40000);
    insertEvent("pending-second", "pending", now - 30000);
    const events = await listDispatchableProgressStatsEvents(database.db, now, 20);
    expect(events.map((event) => event.eventId)).toEqual(["pending-first"]);
    const plan = database.explain(database.queries.at(-1)!);
    expect(plan).toContain("idx_progress_stats_outbox_due");
    expect(plan).toContain("idx_progress_stats_outbox_active_owner");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("merges ready retries and new events by deadline and then id, excluding blocked owners", async () => {
    insertEvent("first", "pending", now - 50000);
    insertEvent("second", "retry", now - 40000, "blocked-user");
    const next = async () =>
      (await listDispatchableProgressStatsEvents(database.db, now, 1))[0]?.eventId;
    expect(await next()).toBe("first");
    database.sqlite.exec(
      "UPDATE progress_stats_outbox SET next_attempt_at=next_attempt_at-1 WHERE event_id='second'",
    );
    expect(await next()).toBe("second");
    database.sqlite.exec(
      "UPDATE progress_stats_outbox SET status='blocked' WHERE event_id='second'",
    );
    insertEvent("behind", "pending", now - 10000, "blocked-user");
    expect(await next()).toBe("first");
  });

  it("detects successors at acknowledgement without scanning processed history", async () => {
    insertEvent("first", "pending", now - 30000);
    insertEvent("second", "pending", now - 20000);
    insertEvent("other", "pending", now - 10000, "blocked-user");
    const [first] = await listDispatchableProgressStatsEvents(database.db, now, 1, "user-1");
    expect(await markProgressStatsEventProcessed(database.db, first!, now)).toBe(true);
    expect(database.explain(database.queries.at(-1)!)).toContain(
      "idx_progress_stats_outbox_active_owner",
    );
    const [second] = await listDispatchableProgressStatsEvents(database.db, now, 1, "user-1");
    expect(second?.eventId).toBe("second");
    expect(await markProgressStatsEventProcessed(database.db, second!, now)).toBe(false);
  });

  it("seeks just the owner's queue head and cannot skip a delayed retry", async () => {
    insertEvent("delay", "retry", now - 30_000);
    insertEvent("newer", "pending", now - 20_000);
    database.sqlite.exec(
      "UPDATE progress_stats_outbox SET next_attempt_at=next_attempt_at+1000 WHERE event_id='delay'",
    );
    expect(await listDispatchableProgressStatsEvents(database.db, now, 20, "user-1")).toEqual([]);
    const plan = database.explain(database.queries.at(-1)!);
    expect(plan).toContain("idx_progress_stats_outbox_active_owner");
    expect(plan).not.toContain("TEMP B-TREE");
    const ready = await listDispatchableProgressStatsEvents(database.db, now + 1_000, 20, "user-1");
    expect(ready.map((event) => event.eventId)).toEqual(["delay"]);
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

it("preserves progress, receipts and collection activity when retiring unused user indexes", async () => {
  const migration = "0053_progress_user_write_indexes.sql";
  const database = createTestDatabase(migrations.filter((file) => file < migration));
  const { db, sqlite } = database;
  try {
    insertUser(sqlite, { uid: "migrating" });
    sqlite.exec(`
      UPDATE users SET progress_version=2, progress_marker='AQ==', progress_marker_index_hash='old',
        progress_updated_at=100, progress_last_mutation_id='one',progress_cloud_synced=1
        WHERE id='migrating';
      INSERT INTO progress_sync_mutations
        (uid,mutation_id,request_hash,response_json,result_version,created_at)
        VALUES ('migrating','one','a','{}',2,100);
    `);
    const before = await readUserProgress(db, "migrating");
    const receipt = await readProgressSyncInput(db, "migrating", "one");
    const progressIndexes = () =>
      sqlite
        .prepare(`SELECT name FROM pragma_index_list('users')
        WHERE name IN ('idx_users_progress_marker_index_hash','idx_users_progress_updated_at')`)
        .all();
    expect(progressIndexes()).toHaveLength(2);
    applyMigrations(sqlite, [migration]);
    expect(progressIndexes()).toHaveLength(0);
    expect(await readUserProgress(db, "migrating")).toEqual(before);
    expect(database.explain(database.queries.at(-1)!)).toMatch(/SEARCH u .*\(id=\?\)/);
    expect(await readProgressSyncInput(db, "migrating", "one")).toEqual(receipt);
    sqlite.exec(`
      UPDATE users SET progress_version=3, progress_marker_index_hash='next', progress_updated_at=200,
        progress_last_mutation_id='two' WHERE id='migrating';
      INSERT INTO progress_sync_mutations
        (uid,mutation_id,request_hash,response_json,result_version,created_at)
        VALUES ('migrating','two','b','{}',3,200);
    `);
    expect(
      sqlite.prepare("SELECT sync_count, write_count FROM progress_collection_activity").get(),
    ).toEqual({ sync_count: 2, write_count: 2 });
    expect(
      sqlite
        .prepare("SELECT marker_index_hash FROM progress_collection_exposure ORDER BY last_at")
        .all(),
    ).toEqual([{ marker_index_hash: "old" }, { marker_index_hash: "next" }]);
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    database.close();
  }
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
    expect(await readUserProgress(db, "lookup-a")).toMatchObject({
      progressVersion: 6,
      progressRetainedPointIds: ["retained"],
    });
    expect(queries.at(-1)!.sql).not.toMatch(/SELECT\s+\*|email|nickname/i);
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

it("reads an archive replay, an empty archive or a missing user in one scoped lookup", async () => {
  const database = createTestDatabase();
  try {
    const { db, sqlite, queries } = database;
    insertUser(sqlite, { uid: "owner" });
    insertUser(sqlite, { uid: "another" });
    sqlite.exec(`
      INSERT INTO archive_progress_sync_mutations
        (uid,mutation_id,request_hash,response_json,result_version,created_at)
      VALUES ('owner','same','hash','{}',1,42);
      INSERT INTO user_archive_progress(uid,version,marker,checksum,archive_index_hash,archive_count)
      VALUES ('owner',2,'AQ==','new-checksum','new-index',2);
    `);
    const before = queries.length;
    expect(await readArchiveProgressSyncInput(db, "owner", "next")).toMatchObject({
      mutation: null,
      progress: { version: 2, revision: "new-checksum", marker: "AQ==" },
    });
    expect(queries).toHaveLength(before + 1);
    const lookup = queries.at(-1)!;
    expect(lookup.sql).not.toMatch(/SELECT\s+\*|email|nickname|progress_marker/i);
    expect(database.explain(lookup)).toMatch(/SEARCH r.*uid=\? AND mutation_id=\?/);
    expect(await readArchiveProgressSyncInput(db, "owner", "same")).toEqual({
      mutation: { requestHash: "hash", responseJson: "{}", resultVersion: 1 },
      progress: null,
    });
    expect(await readArchiveProgressSyncInput(db, "another", "same")).toMatchObject({
      mutation: null,
      progress: { version: 0, marker: "" },
    });
    expect(await readArchiveProgressSyncInput(db, "absent", "same")).toEqual({
      mutation: null,
      progress: null,
    });
  } finally {
    database.close();
  }
});
