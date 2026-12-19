import { gunzipSync, gzipSync } from "node:zlib";

import { describe, expect, it, vi } from "vitest";

import { compactDailyLogs, compactHourlyLogs, HOURLY_CRON, LOG_PREFIX } from "./compactLogs";
import logger from "./index";

type StoredEntry = {
  body: Uint8Array;
  uploaded: Date;
  httpMetadata?: R2HTTPMetadata;
};

class MemoryR2Bucket {
  readonly objects = new Map<string, StoredEntry>();
  failNextHead = false;

  seed(key: string, body: Uint8Array, uploaded: Date): void {
    this.objects.set(key, { body: new Uint8Array(body), uploaded });
  }

  list(options: R2ListOptions = {}): Promise<R2Objects> {
    const prefix = options.prefix ?? "";
    const delimiter = options.delimiter;
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const objects: R2Object[] = [];
    const delimited = new Set<string>();

    for (const key of keys) {
      const rest = key.slice(prefix.length);
      if (delimiter && rest.includes(delimiter)) {
        delimited.add(`${prefix}${rest.slice(0, rest.indexOf(delimiter) + 1)}`);
        continue;
      }
      const entry = this.objects.get(key)!;
      objects.push({
        key,
        size: entry.body.byteLength,
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata ?? {},
      } as unknown as R2Object);
    }

    return Promise.resolve({
      objects,
      truncated: false,
      delimitedPrefixes: [...delimited].sort(),
    } as unknown as R2Objects);
  }

  get(key: string): Promise<R2ObjectBody | null> {
    const entry = this.objects.get(key);
    if (!entry) {
      return Promise.resolve(null);
    }
    const bytes = new Uint8Array(entry.body);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    return Promise.resolve({
      key,
      size: bytes.byteLength,
      uploaded: entry.uploaded,
      body,
    } as unknown as R2ObjectBody);
  }

  async put(
    key: string,
    value: Uint8Array | ArrayBuffer | string,
    options?: R2PutOptions,
  ): Promise<R2Object> {
    let body: Uint8Array;
    if (value instanceof Uint8Array) {
      body = new Uint8Array(value);
    } else if (typeof value === "string") {
      body = new TextEncoder().encode(value);
    } else {
      body = new Uint8Array(value);
    }
    const entry: StoredEntry = {
      body,
      uploaded: new Date(),
      httpMetadata: options?.httpMetadata as R2HTTPMetadata | undefined,
    };
    this.objects.set(key, entry);
    return { key, size: body.byteLength, uploaded: entry.uploaded } as unknown as R2Object;
  }

  head(key: string): Promise<R2Object | null> {
    if (this.failNextHead) {
      this.failNextHead = false;
      return Promise.resolve(null);
    }
    const entry = this.objects.get(key);
    if (!entry) {
      return Promise.resolve(null);
    }
    return Promise.resolve({
      key,
      size: entry.body.byteLength,
      uploaded: entry.uploaded,
    } as unknown as R2Object);
  }

  delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      this.objects.delete(key);
    }
    return Promise.resolve();
  }
}

function gz(text: string): Uint8Array {
  return new Uint8Array(gzipSync(Buffer.from(text, "utf8")));
}

function readGunzip(bucket: MemoryR2Bucket, key: string): string {
  const entry = bucket.objects.get(key);
  if (!entry) {
    throw new Error(`Missing key: ${key}`);
  }
  return gunzipSync(Buffer.from(entry.body)).toString("utf8");
}

describe("log compaction", () => {
  it("compacts raw logs older than 10 minutes into an hourly chunk and preserves fresh files", async () => {
    const bucket = new MemoryR2Bucket();
    const nowMs = Date.UTC(2026, 11, 19, 10, 10, 0);
    const oldTime = new Date(nowMs - 20 * 60_000);
    const freshTime = new Date(nowMs - 2 * 60_000);

    // Deliberately omit trailing newline on first file to verify line boundary safety.
    bucket.seed(`${LOG_PREFIX}/20261219/a.log.gz`, gz('{"id":1}'), oldTime);
    bucket.seed(`${LOG_PREFIX}/20261219/b.log.gz`, gz('{"id":2}\n'), oldTime);
    bucket.seed(`${LOG_PREFIX}/20261219/c.log.gz`, gz('{"id":3}\n'), freshTime);

    const summary = await compactHourlyLogs(bucket as unknown as R2Bucket, nowMs);

    expect(summary.stage).toBe("hourly");
    expect(summary.compactedFiles).toBe(2);
    expect(summary.writtenObjects).toBe(1);
    expect(bucket.objects.has(`${LOG_PREFIX}/20261219/a.log.gz`)).toBe(false);
    expect(bucket.objects.has(`${LOG_PREFIX}/20261219/b.log.gz`)).toBe(false);
    expect(bucket.objects.has(`${LOG_PREFIX}/20261219/c.log.gz`)).toBe(true);

    const hourlyKeys = [...bucket.objects.keys()].filter((k) => k.includes("/hourly/"));
    expect(hourlyKeys).toHaveLength(1);
    expect(readGunzip(bucket, hourlyKeys[0])).toBe('{"id":1}\n{"id":2}\n');
  });

  it("compacts closed days into daily.ndjson.gz, merges late files, skips today/test dir, and expires >180d", async () => {
    const bucket = new MemoryR2Bucket();
    const nowMs = Date.UTC(2026, 11, 19, 3, 17, 0);
    const ts = new Date(nowMs);

    // Closed yesterday with hourly chunks + one stray raw file.
    bucket.seed(`${LOG_PREFIX}/20261218/hourly/00-1.ndjson.gz`, gz('{"d":18,"n":1}\n'), ts);
    bucket.seed(`${LOG_PREFIX}/20261218/late.log.gz`, gz('{"d":18,"n":2}\n'), ts);
    // Older closed day that already had daily.ndjson.gz plus a late raw file.
    bucket.seed(`${LOG_PREFIX}/20261217/daily.ndjson.gz`, gz('{"d":17,"n":1}\n'), ts);
    bucket.seed(`${LOG_PREFIX}/20261217/straggler.log.gz`, gz('{"d":17,"n":2}\n'), ts);
    // Today (open) and Logpush test directory must stay untouched.
    bucket.seed(`${LOG_PREFIX}/20261219/live.log.gz`, gz('{"d":19}\n'), ts);
    bucket.seed(`${LOG_PREFIX}/00010101/test.txt.gz`, gz("test\n"), ts);
    // Expired day (>180 days before 2026-12-19: 2026-06-21 is 181 days prior).
    bucket.seed(`${LOG_PREFIX}/20260621/daily.ndjson.gz`, gz('{"old":true}\n'), ts);

    const summary = await compactDailyLogs(bucket as unknown as R2Bucket, nowMs);

    expect(summary.stage).toBe("daily");
    expect(summary.expiredObjects).toBe(1);
    expect(summary.writtenObjects).toBe(2);
    expect(summary.compactedFiles).toBe(3);

    expect(readGunzip(bucket, `${LOG_PREFIX}/20261218/daily.ndjson.gz`)).toBe(
      '{"d":18,"n":1}\n{"d":18,"n":2}\n',
    );
    expect(readGunzip(bucket, `${LOG_PREFIX}/20261217/daily.ndjson.gz`)).toBe(
      '{"d":17,"n":1}\n{"d":17,"n":2}\n',
    );
    expect(bucket.objects.has(`${LOG_PREFIX}/20261218/hourly/00-1.ndjson.gz`)).toBe(false);
    expect(bucket.objects.has(`${LOG_PREFIX}/20261218/late.log.gz`)).toBe(false);
    expect(bucket.objects.has(`${LOG_PREFIX}/20261217/straggler.log.gz`)).toBe(false);
    expect(bucket.objects.has(`${LOG_PREFIX}/20261219/live.log.gz`)).toBe(true);
    expect(bucket.objects.has(`${LOG_PREFIX}/00010101/test.txt.gz`)).toBe(true);
    expect(bucket.objects.has(`${LOG_PREFIX}/20260621/daily.ndjson.gz`)).toBe(false);
  });

  it("does not delete source logs if archive verification fails", async () => {
    const bucket = new MemoryR2Bucket();
    const nowMs = Date.UTC(2026, 11, 19, 10, 10, 0);
    const oldTime = new Date(nowMs - 20 * 60_000);
    bucket.seed(`${LOG_PREFIX}/20261219/a.log.gz`, gz('{"id":1}\n'), oldTime);
    bucket.seed(`${LOG_PREFIX}/20261219/b.log.gz`, gz('{"id":2}\n'), oldTime);
    bucket.failNextHead = true;

    await expect(compactHourlyLogs(bucket as unknown as R2Bucket, nowMs)).rejects.toThrow(
      "Archive verification failed",
    );
    expect(bucket.objects.has(`${LOG_PREFIX}/20261219/a.log.gz`)).toBe(true);
    expect(bucket.objects.has(`${LOG_PREFIX}/20261219/b.log.gz`)).toBe(true);
  });

  it("routes hourly cron to R2 compaction without touching D1 and daily cron to both", async () => {
    const bucket = new MemoryR2Bucket();
    const run = vi.fn().mockResolvedValue({ success: true });
    const prepare = vi.fn(() => ({ run }));
    const pendingHourly: Promise<unknown>[] = [];

    logger.scheduled(
      {
        cron: HOURLY_CRON,
        scheduledTime: Date.UTC(2026, 11, 19, 10, 10, 0),
      } as ScheduledController,
      {
        OEM_ERR: { prepare } as unknown as D1Database,
        LOG_BUCKET: bucket as unknown as R2Bucket,
      },
      { waitUntil: (p: Promise<unknown>) => pendingHourly.push(p) } as unknown as ExecutionContext,
    );
    await Promise.all(pendingHourly);
    expect(prepare).not.toHaveBeenCalled();

    const pendingDaily: Promise<unknown>[] = [];
    logger.scheduled(
      {
        cron: "17 3 * * *",
        scheduledTime: Date.UTC(2026, 11, 19, 3, 17, 0),
      } as ScheduledController,
      {
        OEM_ERR: { prepare } as unknown as D1Database,
        LOG_BUCKET: bucket as unknown as R2Bucket,
      },
      { waitUntil: (p: Promise<unknown>) => pendingDaily.push(p) } as unknown as ExecutionContext,
    );
    await Promise.all(pendingDaily);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
