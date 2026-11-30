import { readFileSync, readdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

const directory = new URL("../../../migrations/", import.meta.url);
export const migrations = readdirSync(directory)
  .filter((file) => file.endsWith(".sql"))
  .sort();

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
