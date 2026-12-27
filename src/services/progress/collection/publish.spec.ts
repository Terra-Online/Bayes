import { expect, it } from "vitest";

import { sha256Hex } from "@/lib/crypto";
import { checksumProgressBitmap, encodeBase64, setBitmapBit } from "@/services/progress/bitmap";
import { buildCanonicalMarkerManifest } from "@/services/progress/manifest";
import { createTestDatabase } from "@/test/database/createTestDatabase";
import { insertUser } from "@/test/fixtures/users";

import { DAY_MS } from "./aggregate";
import { publishCollection } from "./publish";

it("keeps version-specific observations across manifest batches and rejects damaged sources on refresh", async () => {
  const database = createTestDatabase();
  const { db, sqlite } = database;
  const source = {
    sourceCommit: "test",
    collectionGroups: [
      {
        region: "n",
        subregion: "a",
        category: "collection",
        kind: "crate_i",
        pointIds: ["a", "b"],
      },
    ],
  };
  const start = Date.UTC(2026, 11, 10);
  try {
    for (let i = 0; i < 9; i++) {
      const uid = "account-" + i;
      insertUser(sqlite, { uid });
      const ids = i % 2 ? ["b", uid] : ["a", "b", uid];
      // An older manifest can dwarf the catalog in both bytes and positions.
      // Its one applicable mark must survive the single-row and forward-index paths.
      if (i === 0) {
        ids.unshift("x".repeat(270_000), ...Array.from({ length: 20 }, (_, j) => "old" + j));
      }
      const hash = await sha256Hex(buildCanonicalMarkerManifest(ids));
      const bytes = new Uint8Array(Math.ceil(ids.length / 8));
      setBitmapBit(bytes, ids.indexOf(i % 2 ? "b" : "a"), true);
      const checksum = await checksumProgressBitmap(bytes, {
        markerIndexHash: hash,
        bitsPerPoint: 1,
        formatVersion: 1,
        pointCount: ids.length,
      });
      sqlite
        .prepare(
          "INSERT INTO progress_marker_manifests(marker_index_hash,point_count,point_ids) VALUES(?,?,?)",
        )
        .run(hash, ids.length, JSON.stringify(ids));
      sqlite
        .prepare(`UPDATE users SET progress_marker=?,progress_marker_index_hash=?,
          progress_checksum=?,progress_point_count=?,progress_cloud_synced=1 WHERE id=?`)
        .run(encodeBase64(bytes), hash, checksum, ids.length, uid);
      sqlite
        .prepare(
          "INSERT INTO progress_collection_activity(uid,day,first_at,last_at,sync_count) VALUES(?,'2026-12-10',?,?,1)",
        )
        .run(uid, start, start);
    }
    expect(await publishCollection(db, start, source)).toBe("published");
    expect(database.queries.some(({ sql }) => sql.includes("FROM progress_snapshots s"))).toBe(
      false,
    );
    expect(await publishCollection(db, start + 7 * DAY_MS, source)).toBe("published");
    const latest = sqlite
      .prepare(
        "SELECT cohorts_json,diagnostics_json FROM progress_collection_snapshots ORDER BY as_of DESC LIMIT 1",
      )
      .get()!;
    expect(JSON.parse(String(latest.cohorts_json))).toMatchObject({
      all: { marked: [5, 4], eligible: [5, 9] },
      regional: { marked: [0, 0], eligible: [0, 5] },
    });
    expect(JSON.parse(String(latest.diagnostics_json))).toMatchObject({
      manifests: 9,
      forecasts: { 7: { from: start, score: { points: 2 } } },
    });
    sqlite.exec("UPDATE users SET progress_point_count='invalid' WHERE id='account-8'");
    await expect(publishCollection(db, start + 8 * DAY_MS, source)).rejects.toThrow("bitmap");
    expect(sqlite.prepare("SELECT count(*) AS n FROM progress_collection_snapshots").get()?.n).toBe(
      2,
    );
    sqlite.exec("UPDATE users SET progress_point_count=3 WHERE id='account-8'");
    let removed = false;
    database.hooks.beforeQuery = (sql) => {
      if (!removed && sql.includes("FROM progress_marker_manifests")) {
        removed = true;
        sqlite.exec("DELETE FROM users WHERE id='account-8'");
      }
    };
    expect(await publishCollection(db, start + 9 * DAY_MS, source)).toBe("superseded");
    expect(removed).toBe(true);
    expect(sqlite.prepare("SELECT count(*) AS n FROM progress_collection_snapshots").get()?.n).toBe(
      2,
    );
  } finally {
    database.close();
  }
});
