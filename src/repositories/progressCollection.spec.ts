import { expect, it } from "vitest";

import { createTestDatabase } from "@/test/database/createTestDatabase";
import { applyMigrations, migrations } from "@/test/database/migrations";
import { insertUser } from "@/test/fixtures/users";

it("keeps old receipts, event-only exposures and untimed current memberships distinct on rollout", () => {
  const migration = "0048_progress_collection.sql";
  const database = createTestDatabase(migrations.filter((name) => name < migration));
  const { sqlite } = database;
  try {
    insertUser(sqlite, { uid: "existing" });
    sqlite.exec(`
   UPDATE users SET progress_cloud_synced=1,progress_marker_index_hash='current';
   INSERT INTO progress_sync_mutations VALUES
    ('existing','a','a','{"progress":{"markerIndexHash":"old"}}',1,4000),
    ('existing','b','b','{"progress":{"markerIndexHash":"old"}}',1,5000);
   INSERT INTO progress_stats_outbox(event_id,uid,mutation_id,marker_index_hash,payload,status,next_attempt_at,created_at)
   VALUES ('m','existing','m','old','{}','processed',0,1000);
   `);
    applyMigrations(sqlite, [migration]);
    expect(
      sqlite
        .prepare(
          "SELECT marker_index_hash, first_at, last_at FROM progress_collection_exposure ORDER BY 1",
        )
        .all(),
    ).toEqual([
      { marker_index_hash: "current", first_at: null, last_at: null },
      { marker_index_hash: "old", first_at: 1000, last_at: 5000 },
    ]);
    expect(
      sqlite
        .prepare(
          "SELECT sync_count, detailed_count, first_at, last_at FROM progress_collection_activity",
        )
        .get(),
    ).toEqual({ sync_count: 2, detailed_count: 0, first_at: 4000, last_at: 5000 });
  } finally {
    database.close();
  }
});
