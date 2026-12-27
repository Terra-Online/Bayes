import { readFile, readdir } from "node:fs/promises";

import { unstable_splitSqlQuery } from "wrangler";

const directory = new URL("../../migrations/", import.meta.url);
const heatmapDirectory = new URL("../../migrations-heatmap/", import.meta.url);
const listMigrations = async (path) =>
  (await readdir(path)).filter((file) => file.endsWith(".sql")).sort();

/** Execute native D1 SQL using Wrangler's splitter, including complete trigger bodies. */
export async function executeNativeSql(database, source) {
  const results = [];
  for (const statement of unstable_splitSqlQuery(source)) {
    results.push(await database.prepare(statement).run());
  }
  return results;
}

/** Fresh native business fixtures use the real migration chain before scenario seeds. */
export async function migrateNativeDatabase(database, files) {
  files ??= await listMigrations(directory);
  for (const file of files) {
    const source = await readFile(new URL(file, directory), "utf8");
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
      await database.batch(unstable_splitSqlQuery(source).map((sql) => database.prepare(sql)));
    } else {
      await executeNativeSql(database, source);
    }
  }
}

export async function migrateNativeHeatmapDatabase(heatmapDb) {
  for (const file of await listMigrations(heatmapDirectory)) {
    const source = await readFile(new URL(file, heatmapDirectory), "utf8");
    await heatmapDb.batch(unstable_splitSqlQuery(source).map((sql) => heatmapDb.prepare(sql)));
  }
}
