import type { HeatmapCell } from "@/services/heatmap/contract";

export type HeatmapEpoch = {
  epoch: string;
  starts_at: number;
  min_contributors: number;
};

export function startHeatmapEpoch(
  db: D1Database,
  epoch: string,
  firstHour: number,
  currentHour: number,
  minContributors: number,
  receiptKey: ArrayBuffer | null = null,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO hm_epoch (epoch, starts_at, min_contributors, receipt_key)
     SELECT ?1, COALESCE(MAX(MAX(starts_at + 1, ?3 + 1)), ?2), ?4, ?5 FROM hm_epoch WHERE 1
     ON CONFLICT (epoch) DO UPDATE SET receipt_key = excluded.receipt_key
     WHERE hm_epoch.receipt_key IS NULL AND excluded.receipt_key IS NOT NULL`,
    )
    .bind(epoch, firstHour, currentHour, minContributors, receiptKey);
}

export function admitCell(
  db: D1Database,
  sample: HeatmapCell & {
    epoch: string;
    hour: number;
    tag: ArrayBuffer;
    receiptKey: ArrayBuffer;
    nowHour: number;
    minContributors: number;
  },
): Promise<D1Result[]> {
  return db.batch([
    startHeatmapEpoch(
      db,
      sample.epoch,
      sample.hour,
      sample.nowHour,
      sample.minContributors,
      sample.receiptKey,
    ),
    db
      .prepare(
        `INSERT INTO hm_admit (hour, tag, scene, cx, cz)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE EXISTS (
         SELECT 1 FROM (
           SELECT epoch, receipt_key FROM hm_epoch WHERE starts_at <= ?1 ORDER BY starts_at DESC LIMIT 1
         ) WHERE epoch = ?6 AND receipt_key = ?7
       )`,
      )
      .bind(
        sample.hour,
        sample.tag,
        sample.scene,
        sample.cx,
        sample.cz,
        sample.epoch,
        sample.receiptKey,
      ),
  ]);
}
