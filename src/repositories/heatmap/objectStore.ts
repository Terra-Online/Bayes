import type { TileBody } from "@/services/heatmap/tile";
import type { Bindings } from "@/types/app";

export type HeatmapObject = TileBody & { key: string; expiresAt: number };

export interface HeatmapObjectStore {
  getMany(keys: readonly string[]): Promise<Map<string, HeatmapObject>>;
  list(prefix: string): Promise<string[]>;
  putMany(objects: readonly HeatmapObject[]): Promise<void>;
}

export class D1HeatmapObjectStore implements HeatmapObjectStore {
  constructor(private readonly db: D1Database) {}

  async getMany(keys: readonly string[]): Promise<Map<string, HeatmapObject>> {
    if (keys.length === 0) {
      return new Map();
    }
    const { results } = await this.db
      .prepare(
        "SELECT key, etag, encoding, body, expires_at FROM hm_object WHERE key IN (SELECT value FROM json_each(?))",
      )
      .bind(JSON.stringify(keys))
      .all<{
        key: string;
        etag: string;
        encoding: TileBody["encoding"];
        body: number[] | Uint8Array;
        expires_at: number;
      }>();
    return new Map(
      results.map(({ key, encoding, body, etag, expires_at }) => [
        key,
        { key, etag, encoding, body: Uint8Array.from(body).buffer, expiresAt: expires_at },
      ]),
    );
  }

  async list(prefix: string): Promise<string[]> {
    const { results } = await this.db
      .prepare("SELECT key FROM hm_object WHERE key >= ? AND key < ? ORDER BY key")
      .bind(prefix, prefix + "\x7f")
      .all<{ key: string }>();
    return results.map(({ key }) => key);
  }

  async putMany(objects: readonly HeatmapObject[]): Promise<void> {
    const statements = [];
    const rowsPerStatement = 20; // Five parameters per object.
    for (let offset = 0; offset < objects.length; offset += rowsPerStatement) {
      const chunk = objects.slice(offset, offset + rowsPerStatement);
      const values = chunk.map(() => "(?, ?, ?, ?, ?)").join(", ");
      statements.push(
        this.db
          .prepare(
            `INSERT INTO hm_object (key, etag, encoding, body, expires_at) VALUES ${values}
         ON CONFLICT (key) DO NOTHING`,
          )
          .bind(
            ...chunk.flatMap(({ key, etag, encoding, body, expiresAt }) => [
              key,
              etag,
              encoding,
              body,
              expiresAt,
            ]),
          ),
      );
    }
    if (statements.length > 0) {
      await this.db.batch(statements);
    }
  }
}

export class R2HeatmapObjectStore implements HeatmapObjectStore {
  constructor(private readonly bucket: R2Bucket) {}

  async getMany(keys: readonly string[]): Promise<Map<string, HeatmapObject>> {
    const entries = new Map<string, HeatmapObject>();
    for (let offset = 0; offset < keys.length; offset += 6) {
      await Promise.all(
        keys.slice(offset, offset + 6).map(async (key) => {
          const object = await this.bucket.get(key);
          if (!object) {
            return;
          }
          const { etag, encoding, expiresAt } = object.customMetadata ?? {};
          if (
            !etag ||
            (encoding !== "gzip" && encoding !== "identity") ||
            !Number.isSafeInteger(Number(expiresAt))
          ) {
            throw new Error("Invalid heatmap object metadata.");
          }
          entries.set(key, {
            key,
            etag,
            encoding,
            expiresAt: Number(expiresAt),
            body: await object.arrayBuffer(),
          });
        }),
      );
    }
    return entries;
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, cursor });
      keys.push(...page.objects.map(({ key }) => key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return keys.sort();
  }

  async putMany(objects: readonly HeatmapObject[]): Promise<void> {
    for (let offset = 0; offset < objects.length; offset += 6) {
      await Promise.all(
        objects.slice(offset, offset + 6).map(({ key, etag, encoding, body, expiresAt }) =>
          this.bucket.put(key, body, {
            onlyIf: { etagDoesNotMatch: "*" },
            customMetadata: { etag, encoding, expiresAt: String(expiresAt) },
          }),
        ),
      );
    }
  }
}

export function heatmapObjectStore(
  db: D1Database,
  env: Pick<Bindings, "R2_HEATMAP">,
): HeatmapObjectStore {
  return env.R2_HEATMAP ? new R2HeatmapObjectStore(env.R2_HEATMAP) : new D1HeatmapObjectStore(db);
}
