export const LOG_PREFIX = "workers/oem-backend";
export const HOURLY_CRON = "10 * * * *";
export const DAILY_CRON = "17 3 * * *";

const RETENTION_DAYS = 180;
const DAY_MS = 86_400_000;
const MIN_OBJECT_AGE_MS = 10 * 60_000;
const MAX_SUBREQUEST_FILES = 400;
const MAX_DAILY_DAYS_PER_RUN = 5;
const DELETE_BATCH_SIZE = 1000;
const DAY_DIR_RE = /^2\d{3}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;
const NEWLINE = new Uint8Array([0x0a]);

export type CompactionSummary = {
  stage: "hourly" | "daily";
  compactedFiles: number;
  writtenObjects: number;
  expiredObjects: number;
  inputBytes: number;
  outputBytes: number;
};

export function formatUtcDay(timestampMs: number): string {
  const date = new Date(timestampMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

export function parseUtcDayMs(day: string): number {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(4, 6)) - 1;
  const date = Number(day.slice(6, 8));
  return Date.UTC(year, month, date);
}

function isRawLogKey(dayPrefix: string, key: string): boolean {
  if (!key.startsWith(dayPrefix) || !key.endsWith(".log.gz")) {
    return false;
  }
  const rest = key.slice(dayPrefix.length);
  return !rest.includes("/");
}

function isHourlyChunkKey(dayPrefix: string, key: string): boolean {
  if (!key.startsWith(`${dayPrefix}hourly/`) || !key.endsWith(".ndjson.gz")) {
    return false;
  }
  const rest = key.slice(`${dayPrefix}hourly/`.length);
  return !rest.includes("/");
}

async function listAllObjects(bucket: R2Bucket, prefix: string): Promise<R2Object[]> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

async function listDayDirectories(bucket: R2Bucket): Promise<string[]> {
  const prefix = `${LOG_PREFIX}/`;
  const days: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, delimiter: "/", cursor, limit: 1000 });
    for (const entry of page.delimitedPrefixes) {
      if (!entry.startsWith(prefix) || !entry.endsWith("/")) {
        continue;
      }
      const day = entry.slice(prefix.length, -1);
      if (DAY_DIR_RE.test(day)) {
        days.push(day);
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return days;
}

async function deleteInBatches(bucket: R2Bucket, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
    await bucket.delete(keys.slice(i, i + DELETE_BATCH_SIZE));
  }
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function readStreamChunks(stream: ReadableStream<Uint8Array>): Promise<Uint8Array[]> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value && value.byteLength > 0) {
      chunks.push(value);
    }
  }
  return chunks;
}

function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function pipeObjectPayload(
  body: ReadableStream<Uint8Array>,
  writer: WritableStreamDefaultWriter<BufferSource>,
): Promise<number> {
  const reader = body.getReader();
  const first = await reader.read();
  if (first.done || !first.value || first.value.byteLength === 0) {
    return 0;
  }

  let firstChunk = first.value;
  if (firstChunk.byteLength === 1) {
    const second = await reader.read();
    if (!second.done && second.value && second.value.byteLength > 0) {
      firstChunk = concatChunks([firstChunk, second.value]);
    }
  }

  const reconstituted = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(firstChunk as Uint8Array<ArrayBuffer>);
    },
    async pull(controller) {
      const next = await reader.read();
      if (next.done) {
        controller.close();
        return;
      }
      if (next.value && next.value.byteLength > 0) {
        controller.enqueue(next.value as Uint8Array<ArrayBuffer>);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  const payloadStream: ReadableStream<Uint8Array> = isGzipBytes(firstChunk)
    ? reconstituted.pipeThrough(new DecompressionStream("gzip"))
    : (reconstituted as ReadableStream<Uint8Array>);

  const payloadReader = payloadStream.getReader();
  let bytesWritten = 0;
  let lastByte = -1;
  for (;;) {
    const { done, value } = await payloadReader.read();
    if (done) {
      break;
    }
    if (value && value.byteLength > 0) {
      await writer.write(value as Uint8Array<ArrayBuffer>);
      bytesWritten += value.byteLength;
      lastByte = value[value.byteLength - 1];
    }
  }
  if (bytesWritten > 0 && lastByte !== 0x0a) {
    await writer.write(NEWLINE);
    bytesWritten += 1;
  }
  return bytesWritten;
}

async function mergeGzipObjects(
  bucket: R2Bucket,
  keys: string[],
): Promise<{
  compressed: Uint8Array;
  mergedKeys: string[];
  rawInputBytes: number;
  uncompressedBytes: number;
} | null> {
  const compressor = new CompressionStream("gzip");
  const outputPromise = readStreamChunks(compressor.readable);
  const writer = compressor.writable.getWriter();

  const mergedKeys: string[] = [];
  let rawInputBytes = 0;
  let uncompressedBytes = 0;

  try {
    for (const key of keys) {
      const object = await bucket.get(key);
      if (!object) {
        continue;
      }
      rawInputBytes += object.size;
      uncompressedBytes += await pipeObjectPayload(object.body, writer);
      mergedKeys.push(key);
    }
    await writer.close();
  } catch (error) {
    await writer.abort(error).catch(() => undefined);
    await outputPromise.catch(() => undefined);
    throw error;
  }

  const compressed = concatChunks(await outputPromise);
  if (mergedKeys.length === 0 || uncompressedBytes === 0) {
    return null;
  }
  if (compressed.byteLength < 18 || !isGzipBytes(compressed)) {
    throw new Error("Merged log archive failed gzip header validation");
  }
  return { compressed, mergedKeys, rawInputBytes, uncompressedBytes };
}

async function writeVerifiedArchive(
  bucket: R2Bucket,
  targetKey: string,
  compressed: Uint8Array,
): Promise<void> {
  await bucket.put(targetKey, compressed, {
    httpMetadata: {
      contentType: "application/gzip",
    },
  });
  const written = await bucket.head(targetKey);
  if (!written || written.size !== compressed.byteLength) {
    throw new Error(`Archive verification failed for ${targetKey}`);
  }
}

function makeHourlyChunkKey(day: string, nowMs: number): string {
  const hour = String(new Date(nowMs).getUTCHours()).padStart(2, "0");
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  return `${LOG_PREFIX}/${day}/hourly/${hour}-${nowMs}-${suffix}.ndjson.gz`;
}

export async function compactHourlyLogs(
  bucket: R2Bucket,
  nowMs = Date.now(),
): Promise<CompactionSummary> {
  const summary: CompactionSummary = {
    stage: "hourly",
    compactedFiles: 0,
    writtenObjects: 0,
    expiredObjects: 0,
    inputBytes: 0,
    outputBytes: 0,
  };
  const cutoffMs = nowMs - MIN_OBJECT_AGE_MS;
  const candidateDays = [formatUtcDay(nowMs - DAY_MS), formatUtcDay(nowMs)];
  let remainingBudget = MAX_SUBREQUEST_FILES;

  for (const day of candidateDays) {
    if (remainingBudget < 2) {
      break;
    }
    const dayPrefix = `${LOG_PREFIX}/${day}/`;
    const objects = await listAllObjects(bucket, dayPrefix);
    const eligible = objects
      .filter((obj) => isRawLogKey(dayPrefix, obj.key) && obj.uploaded.getTime() <= cutoffMs)
      .sort((a, b) => a.key.localeCompare(b.key))
      .slice(0, remainingBudget);

    if (eligible.length < 2) {
      continue;
    }

    const merged = await mergeGzipObjects(
      bucket,
      eligible.map((obj) => obj.key),
    );
    if (!merged) {
      continue;
    }

    const targetKey = makeHourlyChunkKey(day, nowMs);
    await writeVerifiedArchive(bucket, targetKey, merged.compressed);
    await deleteInBatches(bucket, merged.mergedKeys);

    summary.compactedFiles += merged.mergedKeys.length;
    summary.writtenObjects += 1;
    summary.inputBytes += merged.rawInputBytes;
    summary.outputBytes += merged.compressed.byteLength;
    remainingBudget -= merged.mergedKeys.length;
  }

  return summary;
}

export async function compactDailyLogs(
  bucket: R2Bucket,
  nowMs = Date.now(),
): Promise<CompactionSummary> {
  const summary: CompactionSummary = {
    stage: "daily",
    compactedFiles: 0,
    writtenObjects: 0,
    expiredObjects: 0,
    inputBytes: 0,
    outputBytes: 0,
  };
  const today = formatUtcDay(nowMs);
  const startOfTodayMs = parseUtcDayMs(today);
  const expiryCutoffMs = startOfTodayMs - RETENTION_DAYS * DAY_MS;

  const days = (await listDayDirectories(bucket)).filter((day) => day < today).sort();

  // First remove closed days whose directory date is older than 180 days.
  const activeClosedDays: string[] = [];
  for (const day of days) {
    if (parseUtcDayMs(day) < expiryCutoffMs) {
      const expired = await listAllObjects(bucket, `${LOG_PREFIX}/${day}/`);
      if (expired.length > 0) {
        await deleteInBatches(
          bucket,
          expired.map((obj) => obj.key),
        );
        summary.expiredObjects += expired.length;
      }
    } else {
      activeClosedDays.push(day);
    }
  }

  // Compact newest closed days first so yesterday always completes promptly.
  let remainingBudget = MAX_SUBREQUEST_FILES;
  let daysProcessed = 0;
  for (const day of activeClosedDays.reverse()) {
    if (daysProcessed >= MAX_DAILY_DAYS_PER_RUN || remainingBudget < 2) {
      break;
    }
    const dayPrefix = `${LOG_PREFIX}/${day}/`;
    const dailyKey = `${dayPrefix}daily.ndjson.gz`;
    const objects = await listAllObjects(bucket, dayPrefix);
    const hasDaily = objects.some((obj) => obj.key === dailyKey);
    const pendingKeys = objects
      .filter((obj) => isHourlyChunkKey(dayPrefix, obj.key) || isRawLogKey(dayPrefix, obj.key))
      .map((obj) => obj.key)
      .sort();

    if (pendingKeys.length === 0) {
      continue;
    }

    const neededInputs = pendingKeys.length + (hasDaily ? 1 : 0);
    if (neededInputs > remainingBudget) {
      // Spill over into an hourly chunk first so large backlogs converge safely.
      const batchKeys = pendingKeys.slice(0, remainingBudget);
      const merged = await mergeGzipObjects(bucket, batchKeys);
      if (merged) {
        const chunkKey = makeHourlyChunkKey(day, nowMs);
        await writeVerifiedArchive(bucket, chunkKey, merged.compressed);
        await deleteInBatches(bucket, merged.mergedKeys);
        summary.compactedFiles += merged.mergedKeys.length;
        summary.writtenObjects += 1;
        summary.inputBytes += merged.rawInputBytes;
        summary.outputBytes += merged.compressed.byteLength;
        remainingBudget -= merged.mergedKeys.length;
      }
      daysProcessed += 1;
      continue;
    }

    const inputKeys = hasDaily ? [dailyKey, ...pendingKeys] : pendingKeys;
    const merged = await mergeGzipObjects(bucket, inputKeys);
    if (!merged) {
      continue;
    }

    await writeVerifiedArchive(bucket, dailyKey, merged.compressed);
    const keysToDelete = merged.mergedKeys.filter((key) => key !== dailyKey);
    if (keysToDelete.length > 0) {
      await deleteInBatches(bucket, keysToDelete);
    }

    summary.compactedFiles += keysToDelete.length;
    summary.writtenObjects += 1;
    summary.inputBytes += merged.rawInputBytes;
    summary.outputBytes += merged.compressed.byteLength;
    remainingBudget -= merged.mergedKeys.length;
    daysProcessed += 1;
  }

  return summary;
}
