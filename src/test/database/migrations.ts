import { readFileSync, readdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

const directory = new URL("../../../migrations/", import.meta.url);
const heatmapDirectory = new URL("../../../migrations-heatmap/", import.meta.url);
const listMigrations = (path: URL) =>
  readdirSync(path)
    .filter((file) => file.endsWith(".sql"))
    .sort();
export const migrations = listMigrations(directory);

/** Explicit file lists let historical tests stop and resume at a migration boundary. */
export function applyMigrations(sqlite: DatabaseSync, files: string[] = migrations): void {
  for (const file of files) {
    const sql = readFileSync(new URL(file, directory), "utf8");
    // Earlier migrations toggle foreign_keys outside transactions. The later
    // cutovers need one atomic commit, including deferred references.
    if (
      [
        "0038_ugc_snapshots.sql",
        "0039_ugc_administration.sql",
        "0040_unified_users.sql",
        "0041_ugc_event_facts.sql",
        "0042_notification_inbox.sql",
        "0043_endfield_multi_binding.sql",
        "0048_progress_collection.sql",
        "0049_service_usage.sql",
        "0052_progress_stats_active_indexes.sql",
        "0053_progress_user_write_indexes.sql",
      ].includes(file)
    ) {
      sqlite.exec("BEGIN");
      try {
        sqlite.exec(sql);
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    } else {
      sqlite.exec(sql);
    }
  }
}

export function applyHeatmapMigrations(
  sqlite: DatabaseSync,
  files = listMigrations(heatmapDirectory),
): void {
  for (const file of files) {
    sqlite.exec(readFileSync(new URL(file, heatmapDirectory), "utf8"));
  }
}
