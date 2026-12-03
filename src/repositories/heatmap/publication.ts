import type { HeatmapEpoch } from "./admission";

export type HeatmapHead = HeatmapEpoch & {
  scene: string;
  published_through: number;
  generation: number;
};

export type ReleaseProgress = {
  state: "writing" | "ready" | "published";
  cursor: string | null;
  digest: string | null;
};

type ReleaseKey = { epoch: string; scene: string; hour: number };

export function initializeHeads(
  db: D1Database,
  sceneIds: readonly string[],
  now: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO hm_head (epoch, scene, published_through, generation, updated_at)
     SELECT e.epoch, s.value, e.starts_at, 0, ? FROM hm_epoch AS e CROSS JOIN json_each(?) AS s
     WHERE NOT EXISTS (SELECT 1 FROM hm_head WHERE epoch = e.epoch)
     ON CONFLICT (epoch, scene) DO NOTHING`,
    )
    .bind(now, JSON.stringify(sceneIds));
}

export function sealIngestedHours(
  db: D1Database,
  through: number,
  now: string,
): D1PreparedStatement {
  return db
    .prepare("UPDATE hm_hour_state SET sealed = 1, sealed_at = ? WHERE sealed = 0 AND hour < ?")
    .bind(now, through);
}

export async function pendingHeads(
  db: D1Database,
  through: number,
  limit: number,
): Promise<HeatmapHead[]> {
  const { results } = await db
    .prepare(
      `SELECT h.epoch, h.scene, h.published_through, h.generation, e.starts_at, e.min_contributors
     FROM hm_head AS h JOIN hm_epoch AS e ON e.epoch = h.epoch
     WHERE h.published_through < MIN(?1, COALESCE(
       (SELECT MIN(starts_at) FROM hm_epoch WHERE starts_at > e.starts_at), ?1
     ))
     ORDER BY h.published_through, h.scene LIMIT ?2`,
    )
    .bind(through, limit)
    .all<HeatmapHead>();
  return results;
}

export function readHead(
  db: D1Database,
  epoch: string,
  scene: string,
): Promise<HeatmapHead | null> {
  return db
    .prepare(
      `SELECT h.epoch, h.scene, h.published_through, h.generation, e.starts_at, e.min_contributors
     FROM hm_head AS h JOIN hm_epoch AS e ON e.epoch = h.epoch
     WHERE h.epoch = ? AND h.scene = ? AND h.generation > 0`,
    )
    .bind(epoch, scene)
    .first<HeatmapHead>();
}

export async function prepareRelease(
  db: D1Database,
  key: ReleaseKey,
  now: string,
): Promise<ReleaseProgress> {
  const { epoch, scene, hour } = key;
  const [, , progress] = await db.batch<ReleaseProgress>([
    db
      .prepare(
        `INSERT INTO hm_hour_state (hour, sealed, sealed_at) VALUES (?, 1, ?)
       ON CONFLICT (hour) DO UPDATE SET sealed = 1, sealed_at = excluded.sealed_at WHERE sealed = 0`,
      )
      .bind(hour, now),
    db
      .prepare(
        `INSERT INTO hm_release (epoch, scene, hour, state, updated_at) VALUES (?, ?, ?, 'writing', ?)
       ON CONFLICT (epoch, scene, hour) DO NOTHING`,
      )
      .bind(epoch, scene, hour, now),
    db
      .prepare(
        "SELECT state, cursor, digest FROM hm_release WHERE epoch = ? AND scene = ? AND hour = ?",
      )
      .bind(epoch, scene, hour),
  ]);
  return progress.results[0];
}

export async function leafCells(db: D1Database, key: ReleaseKey, minimum: number) {
  const { results } = await db
    .prepare(
      "SELECT cx, cz, CAST(n AS TEXT) AS count FROM hm_cell WHERE hour = ? AND scene = ? AND n >= ?",
    )
    .bind(key.hour, key.scene, minimum)
    .all<{ cx: number; cz: number; count: string }>();
  return results;
}

export async function checkpointRelease(
  db: D1Database,
  key: ReleaseKey,
  previous: ReleaseProgress,
  next: ReleaseProgress,
  now: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE hm_release SET state = ?, cursor = ?, digest = ?, updated_at = ?
     WHERE epoch = ? AND scene = ? AND hour = ? AND state = 'writing' AND cursor IS ? AND digest IS ?`,
    )
    .bind(
      next.state,
      next.cursor,
      next.digest,
      now,
      key.epoch,
      key.scene,
      key.hour,
      previous.cursor,
      previous.digest,
    )
    .run();
  return result.meta.changes === 1;
}

export async function completeRelease(
  db: D1Database,
  key: ReleaseKey,
  day: number,
  released: bigint,
  digest: string,
  now: string,
): Promise<void> {
  const { epoch, scene, hour } = key;
  const pendingHead = `EXISTS (
    SELECT 1 FROM hm_head AS h JOIN hm_release AS r USING (epoch, scene)
    WHERE h.epoch = ?1 AND h.scene = ?2 AND h.published_through = ?3
      AND r.hour = ?3 AND r.state = 'ready' AND r.digest = ?4
  )`;
  await db.batch([
    db
      .prepare(
        `INSERT INTO hm_day (epoch, scene, day, released_count, published_hours)
       SELECT ?1, ?2, ?5, CAST(?6 AS INTEGER), 1 WHERE ${pendingHead}
       ON CONFLICT (epoch, scene, day) DO UPDATE
       SET released_count = released_count + excluded.released_count, published_hours = published_hours + 1`,
      )
      .bind(epoch, scene, hour, digest, day, released.toString()),
    db
      .prepare(
        `UPDATE hm_head SET published_through = ?3 + 1, generation = generation + 1, updated_at = ?5
       WHERE epoch = ?1 AND scene = ?2 AND ${pendingHead}`,
      )
      .bind(epoch, scene, hour, digest, now),
    db
      .prepare(
        `UPDATE hm_release SET state = 'published', updated_at = ?5, released_count = CAST(?6 AS INTEGER)
       WHERE epoch = ?1 AND scene = ?2 AND hour = ?3 AND digest = ?4 AND state = 'ready'
         AND EXISTS (SELECT 1 FROM hm_head WHERE epoch = ?1 AND scene = ?2 AND published_through = ?3 + 1)`,
      )
      .bind(epoch, scene, hour, digest, now, released.toString()),
  ]);
}

export async function readDays(
  db: D1Database,
  epoch: string,
  scene: string,
  fromDay: number,
  toDay: number,
  cutoff: { day: number; firstHour: number; endHour: number },
) {
  const { results } = await db
    .prepare(
      `SELECT day, released_count, published_hours FROM hm_day
        WHERE epoch = ?1 AND scene = ?2 AND day >= ?3 AND day < ?4 AND day > ?5
       UNION ALL
       SELECT ?5, SUM(released_count), COUNT(*) FROM hm_release
        WHERE epoch = ?1 AND scene = ?2 AND hour >= ?6 AND hour < ?7
          AND state = 'published' AND ?5 >= ?3 AND ?5 < ?4
        HAVING COUNT(*) > 0`,
    )
    .bind(epoch, scene, fromDay, toDay, cutoff.day, cutoff.firstHour, cutoff.endHour)
    .all<{ day: number; released_count: number; published_hours: number }>();
  return results;
}

export async function oldestUnfinishedHour(db: D1Database, through: number): Promise<number> {
  const [head] = await pendingHeads(db, through, 1);
  return head?.published_through ?? through;
}

export function cleanHeatmap(
  db: D1Database,
  cutoffs: { receipts: number; counters: number; objects: number; releasedHours: number },
): Promise<D1Result[]> {
  return db.batch([
    db
      .prepare(
        `DELETE FROM hm_seen WHERE (hour, tag) IN (
         SELECT hour, tag FROM hm_seen WHERE hour < ? ORDER BY hour, tag LIMIT 8192
       )`,
      )
      .bind(cutoffs.receipts),
    db
      .prepare(
        `DELETE FROM hm_cell WHERE (hour, scene, cx, cz) IN (
         SELECT c.hour, c.scene, c.cx, c.cz FROM hm_cell AS c
         WHERE c.hour < ? AND EXISTS (
           SELECT 1 FROM hm_head AS h
           WHERE h.epoch = (SELECT epoch FROM hm_epoch WHERE starts_at <= c.hour ORDER BY starts_at DESC LIMIT 1)
             AND h.scene = c.scene AND h.published_through > c.hour
         )
         ORDER BY c.hour, c.scene, c.cx, c.cz LIMIT 8192
       )`,
      )
      .bind(cutoffs.counters),
    db
      .prepare(
        `DELETE FROM hm_release WHERE (epoch, scene, hour) IN (
         SELECT epoch, scene, hour FROM hm_release
         WHERE state = 'published' AND hour < ? ORDER BY hour LIMIT 8192
       )`,
      )
      .bind(cutoffs.releasedHours),
    db
      .prepare(
        `DELETE FROM hm_object WHERE key IN (
         SELECT key FROM hm_object WHERE expires_at <= ? ORDER BY expires_at LIMIT 8192
       )`,
      )
      .bind(cutoffs.objects),
  ]);
}
