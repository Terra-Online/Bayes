import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { readCollectionReturns } from "@/repositories/progressCollection";
import { DAY_MS } from "@/services/progress/collection/aggregate";
import { publishCollection } from "@/services/progress/collection/publish";
import { createProgressHttpFixture, type ProgressHttpFixture } from "@/test/fixtures/progressHttp";
import { insertUser } from "@/test/fixtures/users";
import type { AppEnv } from "@/types/app";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: ExecutionContext,
      readonly env: AppEnv["Bindings"],
    ) {}
  },
  exports: { PublicReadCache: { fetch: (request: Request) => f.publicCache.fetch(request) } },
}));

let f: ProgressHttpFixture;
const source = {
  sourceCommit: "test",
  collectionGroups: [
    {
      region: "north",
      subregion: "A",
      category: "collection",
      kind: "chest",
      pointIds: ["p1", "p2", "p3", "p4", "p5"],
    },
  ],
};
beforeEach(() => {
  f = createProgressHttpFixture();
});
afterEach(async () => {
  await f.drainStatsDeliveries();
  f.database.close();
  vi.restoreAllMocks();
});
const read = () => f.request("/collection-rates", undefined, null);
it("combines reordered manifests by ID, never admits retained-only successes and suppresses small samples", async () => {
  const { db, sqlite } = f.database;
  const old = await f.registerManifest();
  const current = await f.registerManifest("map", ["p2", "p3", "p1", "p4", "p5"]);
  await f.expectAcceptedSync(await f.syncProgress(old, "old", { setPointIds: ["p1", "p3"] }));
  await f.expectAcceptedSync(
    await f.syncProgress(current, "new", { setPointIds: ["p2", "p3", "p4", "p5"] }, "map", "other"),
  );
  await f.drainStatsDeliveries();
  const now = Date.now();
  const unavailable = await read();
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("cache-control")).toContain("no-store");
  // The old accounts mark only p1. They count as misses for p2, but
  // neither p1 itself nor the retained-only p3 proves eligibility for p1.
  for (let i = 0; i < 2399; i++) {
    insertUser(sqlite, { uid: "seed" + i, uid_number: 200000 + i });
  }
  sqlite.exec(`UPDATE users SET (progress_marker_index_hash,progress_marker,progress_checksum,progress_point_count,progress_cloud_synced)=
   (SELECT progress_marker_index_hash,progress_marker,progress_checksum,progress_point_count,progress_cloud_synced FROM users WHERE id='explorer')
   WHERE id LIKE 'seed%'`);
  expect(await publishCollection(db, now, source)).toBe("published");
  const response = await read();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    asOf: now,
    catalogHash: expect.any(String),
    schemaVersion: 1,
    minimumEligible: 61,
    cohort: "region-family-v1",
    maxHalfWidth: 0.03,
    points: [["p2", 1, 2401]],
  });
  const saved = sqlite.prepare("SELECT cohorts_json FROM progress_collection_snapshots").get()!;
  expect(JSON.parse(String(saved.cohorts_json))).toEqual({
    all: { marked: [2400, 1, 1, 1, 1], eligible: [2401, 2401, 1, 1, 1] },
    recent: { marked: [1, 1, 1, 1, 1], eligible: [2, 2, 1, 1, 1] },
    peers: { marked: [0, 1, 1, 1, 1], eligible: [1, 1, 1, 1, 1] },
    regional: { marked: [0, 1, 1, 1, 1], eligible: [1, 2401, 1, 1, 1] },
  });
  sqlite.exec("UPDATE users SET progress_marker='AA==' WHERE id='explorer'");
  await expect(publishCollection(db, now + DAY_MS, source)).rejects.toThrow("bitmap");
  expect((await read()).status).toBe(200);
  vi.spyOn(Date, "now").mockReturnValue(now + DAY_MS);
  expect((await read()).status).toBe(503);
});
it("records each accepted sync once, tracks manifest changes and erases account facts on deletion", async () => {
  const { sqlite } = f.database;
  const old = await f.registerManifest();
  const first = await f.expectAcceptedSync(
    await f.syncProgress(old, "one", { setPointIds: ["p1"], source: "import" }),
  );
  const patch = { baseRevision: first.progress.revision };
  for (let i = 0; i < 2; i++) {
    await f.expectAcceptedSync(await f.syncProgress(old, "noop", patch));
  }
  const next = await f.registerManifest("map", ["p1", "p2", "p3"]);
  await f.expectAcceptedSync(
    await f.syncProgress(next, "two", { ...patch, setPointIds: ["p3"], clearPointIds: ["p1"] }),
  );
  await f.drainStatsDeliveries();
  expect(
    sqlite
      .prepare(
        "SELECT sum(sync_count) AS syncs,sum(write_count) AS writes,sum(import_count) AS imports,sum(added_count) AS added,sum(removed_count) AS removed,min(first_at) AS first FROM progress_collection_activity",
      )
      .get(),
  ).toEqual({
    syncs: 3,
    writes: 2,
    imports: 1,
    added: 2,
    removed: 1,
    first: expect.any(Number),
  });
  expect(
    sqlite.prepare("SELECT marker_index_hash FROM progress_collection_exposure").all(),
  ).toHaveLength(2);
  sqlite.exec("DELETE FROM users WHERE id='explorer'");
  expect(sqlite.prepare("SELECT * FROM progress_collection_activity").all()).toEqual([]);
  expect(sqlite.prepare("SELECT * FROM progress_collection_exposure").all()).toEqual([]);
});
it.each(["inline", "deferred"])(
  "keeps the pinned %s bitmap when another device saves during the scan",
  async (mode) => {
    const hash = await f.registerManifest();
    await f.expectAcceptedSync(await f.syncProgress(hash, "initial", { setPointIds: ["p1"] }));
    await f.drainStatsDeliveries();
    const { db, hooks, sqlite } = f.database;
    if (mode === "deferred") {
      sqlite.exec("UPDATE users SET rowid=(SELECT max(rowid)+4096 FROM users) WHERE id='other'");
    }
    const nextQuery =
      mode === "inline" ? "FROM progress_marker_manifests" : "FROM json_each(?) p CROSS JOIN users";
    hooks.beforeQuery = (sql) => {
      if (sql.includes(nextQuery)) {
        hooks.beforeQuery = undefined;
        sqlite.exec(`UPDATE users SET progress_version=2,progress_marker='Ag==',progress_last_mutation_id='late'
        WHERE id='explorer';
        INSERT INTO progress_sync_mutations VALUES('explorer','late','request','{}',2,1798100000000);`);
      }
    };
    expect(await publishCollection(db, Date.now(), source)).toBe("published");
    const result = sqlite
      .prepare("SELECT revision,cohorts_json FROM progress_collection_snapshots")
      .get()!;
    expect(result.revision).toBe(1);
    expect(sqlite.prepare("SELECT revision FROM progress_collection_clock").get()?.revision).toBe(
      2,
    );
    expect(JSON.parse(String(result.cohorts_json)).all.marked).toEqual([1, 0, 0, 0, 0]);
  },
);
it("rejects a scan invalidated by a concurrent deletion and retries on the following tick", async () => {
  const hash = await f.registerManifest();
  await f.expectAcceptedSync(await f.syncProgress(hash, "first", { setPointIds: ["p1"] }));
  await f.drainStatsDeliveries();
  const { db, hooks, sqlite } = f.database;
  hooks.beforeQuery = (sql) => {
    if (sql.includes("INSERT INTO progress_collection_catalogs")) {
      sqlite.exec("DELETE FROM users WHERE id='explorer'");
    }
  };
  const now = Date.now();
  expect(await publishCollection(db, now, source)).toBe("superseded");
  expect((await read()).status).toBe(503);
  hooks.beforeQuery = undefined;
  expect(await publishCollection(db, now + 60_000, source)).toBe("published");
  expect(await publishCollection(db, now + 120_000, source)).toBe("fresh");
});
it("counts returns only after 30 complete silent days and before the evaluation date", async () => {
  const { db, sqlite } = f.database;
  sqlite.exec(`INSERT INTO progress_collection_activity(uid,day,first_at,last_at,sync_count) VALUES
 ('other','2026-01-01',0,0,1),('other','2026-02-08',0,0,1),
 ('explorer','2026-01-01',0,0,1),('explorer','2026-02-01',0,0,1)`);
  expect(await readCollectionReturns(db, "2026-02-08", 7)).toEqual({ dormant: 2, returned: 1 });
});
