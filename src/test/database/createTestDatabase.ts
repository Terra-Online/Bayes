import { applyHeatmapMigrations, applyMigrations, migrations } from "./migrations";
import { SqliteD1 } from "./sqliteD1";

export type { SqliteD1 as TestDatabase } from "./sqliteD1";

export function createTestDatabase(files: string[] = migrations): SqliteD1 {
  return createMigratedDatabase((sqlite) => applyMigrations(sqlite, files));
}

export function createTestHeatmapDatabase(): SqliteD1 {
  return createMigratedDatabase(applyHeatmapMigrations);
}

function createMigratedDatabase(migrate: (sqlite: SqliteD1["sqlite"]) => void): SqliteD1 {
  const database = new SqliteD1();
  try {
    migrate(database.sqlite);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
