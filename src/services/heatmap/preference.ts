import { getHeatmapConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { readPreference, writePreference } from "@/repositories/heatmap/preference";
import type { Bindings } from "@/types/app";

import { heatmapUnavailable } from "./errors";
import { clearHttpHeatmapSampler } from "./sampler";

export type HeatmapPreference = {
  enabled: boolean;
  revision: number;
  noticeVersion: string;
  changedAt?: string;
};

function toPreference(
  row: NonNullable<Awaited<ReturnType<typeof readPreference>>>,
): HeatmapPreference {
  return {
    enabled: row.enabled === 1,
    revision: row.revision,
    noticeVersion: row.notice_version,
    changedAt: row.changed_at,
  };
}

export async function readHeatmapPreference(
  env: Bindings,
  uid: string,
): Promise<HeatmapPreference> {
  const row = await readPreference(env.DB, uid).catch(heatmapUnavailable);
  const config = getHeatmapConfig(env);
  return row
    ? toPreference(row)
    : {
        enabled: config.defaultEnabled,
        revision: 0,
        noticeVersion: config.noticeVersion,
      };
}

export async function updateHeatmapPreference(
  env: Bindings,
  uid: string,
  value: { enabled: boolean; revision: number; noticeVersion?: string },
): Promise<HeatmapPreference> {
  const row = await writePreference(env.DB, uid, {
    ...value,
    changedAt: new Date().toISOString(),
    noticeVersion: value.noticeVersion ?? getHeatmapConfig(env).noticeVersion,
  }).catch(heatmapUnavailable);
  if (!row) {
    throw new ApiError(
      409,
      "HEATMAP_PREFERENCE_CONFLICT",
      "The heatmap preference changed. Read the latest preference and try again.",
      await readHeatmapPreference(env, uid),
    );
  }
  clearHttpHeatmapSampler(env.DB, uid);
  return toPreference(row);
}
