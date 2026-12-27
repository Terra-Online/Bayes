import { expect, it } from "vitest";

import { createTestDatabase } from "@/test/database/createTestDatabase";
import { applyMigrations, migrations } from "@/test/database/migrations";
import { insertUser } from "@/test/fixtures/users";

import { captureCollection, readCollectionBitmaps } from "./progressCollection";

it("caps inline bitmap bytes by rowid interval and falls back to the pinned revision for the rest", async () => {
  const database = createTestDatabase();
  const { db, sqlite } = database;
  try {
    const rows = [
      [1, "earlier"],
      [2, "boundary"],
      [3, "a".repeat(1024)],
      [5, "b".repeat(1025)],
      [6, "字".repeat(342)],
      [4098, "latest"],
    ] as const;
    const seed = sqlite.prepare(`UPDATE users SET rowid=?,progress_cloud_synced=1,
      progress_version=1,progress_marker=? WHERE id=?`);
    for (const [id, marker] of rows) {
      insertUser(sqlite, { uid: "account-" + id, uid_number: 120000 + id });
      seed.run(id, marker, "account-" + id);
    }
    const { accounts } = await captureCollection(db);
    expect(accounts.map((account) => account.owner)).toEqual(rows.map(([id]) => id));
    expect(accounts.map((account) => account.inline_marker)).toEqual([
      null,
      null,
      "a".repeat(1024),
      null,
      null,
      "latest",
    ]);
    sqlite.exec(`
      INSERT INTO progress_snapshots(uid,version,marker_index_hash,marker,retained,source,total)
      SELECT id,1,'hash',progress_marker,'[]','sync',1 FROM users;
      UPDATE users SET progress_version=2,progress_marker='next';
    `);
    const fallback = await readCollectionBitmaps(
      db,
      accounts.filter((r) => r.inline_marker == null),
    );
    expect(accounts.map((r) => r.inline_marker ?? fallback.get(r.owner))).toEqual(
      rows.map(([, marker]) => marker),
    );
  } finally {
    database.close();
  }
});

it("keeps sparse account positions and pinned revisions through an incomplete final block", async () => {
  const database = createTestDatabase();
  const { db, sqlite } = database;
  try {
    const seed = sqlite.prepare(`UPDATE users SET progress_cloud_synced=1,progress_version=1,
      progress_marker=? WHERE id=?`);
    for (let i = 0; i < 33; i++) {
      insertUser(sqlite, { uid: "inactive-" + i, uid_number: 110000 + i });
      insertUser(sqlite, { uid: "account-" + i, uid_number: 120000 + i });
      seed.run("marker-" + i, "account-" + i);
    }
    const { accounts } = await captureCollection(db);
    sqlite.exec(`
      INSERT INTO progress_snapshots(uid,version,marker_index_hash,marker,retained,source,total)
      SELECT id,1,'hash',progress_marker,'[]','sync',1 FROM users
        WHERE id IN ('account-0','account-15','account-16','account-32');
      UPDATE users SET progress_version=2,progress_marker='next'
        WHERE id IN ('account-0','account-15','account-16','account-25','account-32');
      DELETE FROM users WHERE id='account-19';
    `);
    const markers = await readCollectionBitmaps(db, accounts);
    expect(accounts).toHaveLength(33);
    expect(accounts.map((row) => markers.get(row.owner) ?? null)).toEqual(
      Array.from({ length: 33 }, (_, i) => (i === 19 || i === 25 ? null : "marker-" + i)),
    );
  } finally {
    database.close();
  }
});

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
