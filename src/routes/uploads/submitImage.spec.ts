import { getRandom } from "@cloudflare/containers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "@/app";
import { requestIdMiddleware } from "@/middleware/request-id";
import { createMockBindings, createMockR2Object, type MockBindings } from "@/test/bindings";
import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { insertAuthenticatedUser, type SessionHeaders } from "@/test/fixtures/auth";
import { insertImageSnapshot, lossyWebp } from "@/test/fixtures/imageSnapshots";
import type { Bindings } from "@/types/app";

vi.mock("@cloudflare/containers", () => ({ getRandom: vi.fn() }));
vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, exports: {} }));
// The middleware executes normally against a fresh external Redis client per case.
const { redisClient } = vi.hoisted(() => ({
  redisClient: { current: {} as UploadRedis },
}));
interface UploadRedis {
  zremrangebyscore: (key: string, min: number, max: number) => Promise<number>;
  zcard: (key: string) => Promise<number>;
  zadd: (key: string, entry: { score: number; member: string }) => Promise<number>;
  expire: (key: string, seconds: number) => Promise<number>;
}
vi.mock("@upstash/redis", () => ({
  Redis: class {
    constructor() {
      return redisClient.current;
    }
  },
}));

describe("image submission through HTTP", () => {
  let mocks: MockBindings;
  let app: ReturnType<typeof createApp>;
  let database: TestDatabase;
  let env: Bindings;
  let sessionHeaders: SessionHeaders;

  beforeEach(() => {
    vi.mocked(getRandom).mockReset();
    redisClient.current = {
      zremrangebyscore: vi.fn<UploadRedis["zremrangebyscore"]>().mockResolvedValue(0),
      zcard: vi.fn<UploadRedis["zcard"]>().mockResolvedValue(0),
      zadd: vi.fn<UploadRedis["zadd"]>().mockResolvedValue(1),
      expire: vi.fn<UploadRedis["expire"]>().mockResolvedValue(1),
    };
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    database = createTestDatabase();

    mocks = createMockBindings({ DB: database.db });
    vi.mocked(getRandom).mockResolvedValue(mocks.imageTranscoder);
    const uploader = insertAuthenticatedUser(database.sqlite, { uid: "u", role: "n" });
    sessionHeaders = uploader.headers;
    env = {
      ...mocks.bindings,
      LOCK_UPLOAD_ENDPOINTS: "false",
    };
    app = createApp();
    app.use(requestIdMiddleware);
  });

  afterEach(() => {
    database.close();
    vi.restoreAllMocks();
  });

  function request(
    signal?: AbortSignal,
    mimeType = "image/png",
    options: {
      fileName?: string;
      headers?: Record<string, string>;
      fields?: Record<string, string>;
    } = {},
  ) {
    const form = new FormData();
    form.set(
      "file",
      new File(
        [mimeType === "image/webp" ? lossyWebp : new Uint8Array([1, 2, 3])],
        options.fileName ?? "test.png",
        { type: mimeType },
      ),
    );
    form.set("markerId", "42");
    form.set("poiHash", "hash");
    form.set("poiType", "poi");
    for (const [key, value] of Object.entries(options.fields ?? {})) {
      form.set(key, value);
    }
    return app.request(
      new Request("http://localhost/uploads/v1/images", {
        method: "POST",
        body: form,
        headers: { ...sessionHeaders, "x-request-id": "upload-request", ...options.headers },
        signal,
      }),
      undefined,
      env,
    );
  }

  function configureUploadPersistence(sizeBytes: number): void {
    mocks.ugcBucket.put.mockImplementation(async (key) =>
      createMockR2Object({ key, size: sizeBytes }),
    );
    mocks.autoModerationQueue.send.mockResolvedValue({
      metadata: { metrics: { backlogCount: 1, backlogBytes: 64 } },
    });
  }

  function expectNoWrites() {
    expect(database.sqlite.prepare("SELECT id FROM ugc_submissions").all()).toEqual([]);
    expect(mocks.ugcBucket.put).not.toHaveBeenCalled();
    expect(mocks.autoModerationQueue.send).not.toHaveBeenCalled();
  }

  it("reuses the same stored bytes for the same author, marker and namespace only", async () => {
    configureUploadPersistence(lossyWebp.length);
    const send = (fields?: Record<string, string>) => request(undefined, "image/webp", { fields });
    const first = (await (await send()).json()) as { submission: { id: string } };
    const retry = await send({ poiHash: "renamed", content: "different caption" });
    expect(await retry.json()).toMatchObject({ reused: true, submission: first.submission });
    database.sqlite.exec("UPDATE ugc_snapshots SET review_status='approved'");
    expect(await (await send()).json()).toMatchObject({
      reused: true,
      submission: { id: first.submission.id, status: "active" },
    });
    expect(mocks.ugcBucket.put).toHaveBeenCalledOnce();
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledOnce();
    expect(mocks.ugcBucket.get).not.toHaveBeenCalled();

    expect((await send({ markerId: "43" })).status).toBe(200);
    const original = sessionHeaders;
    sessionHeaders = insertAuthenticatedUser(database.sqlite, { uid: "other" }).headers;
    expect((await send()).status).toBe(200);
    sessionHeaders = original;
    env.UGC_UPLOAD_TEST_PREFIX = "prod";
    expect((await send()).status).toBe(200);
    expect(mocks.ugcBucket.put).toHaveBeenCalledTimes(4);
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledTimes(4);
  });

  it("compares processed content, not file size or original format, including legacy files", async () => {
    configureUploadPersistence(2);
    insertImageSnapshot(database.sqlite, {
      userId: "u",
      id: "legacy",
      markerId: "42",
      filePath: "_test/legacy.webp",
    });
    const file = new Response(new Uint8Array([4, 5]));
    mocks.ugcBucket.get.mockResolvedValue(
      Object.assign(
        file,
        createMockR2Object({
          key: "_test/legacy.webp",
          size: 2,
        }),
      ) as unknown as R2ObjectBody,
    );
    for (const bytes of [
      [4, 5],
      [5, 4],
      [5, 4],
    ]) {
      mocks.imageTranscoder.fetch.mockResolvedValueOnce(
        new Response(new Uint8Array(bytes), { headers: { "content-type": "image/webp" } }),
      );
    }
    expect(await (await request()).json()).toMatchObject({
      reused: true,
      submission: { id: "legacy", status: "active" },
    });
    const fresh = (await (await request()).json()) as { submission: { id: string } };
    expect(fresh.submission.id).not.toBe("legacy");
    expect(await (await request(undefined, "image/jpeg")).json()).toMatchObject({
      reused: true,
      submission: fresh.submission,
    });
    expect(mocks.ugcBucket.get).toHaveBeenCalledOnce();
    expect(mocks.ugcBucket.put).toHaveBeenCalledOnce();
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledOnce();
  });

  it("serializes overlapping uploads and removes only the losing unreferenced object", async () => {
    configureUploadPersistence(lossyWebp.length);
    const puts: string[] = [];
    let ready!: () => void;
    const bothPutting = new Promise<void>((resolve) => {
      ready = resolve;
    });
    mocks.ugcBucket.put.mockImplementation(async (key) => {
      puts.push(key);
      if (puts.length === 2) {
        ready();
      }
      await bothPutting;
      return createMockR2Object({ key, size: lossyWebp.length });
    });
    mocks.ugcBucket.delete.mockResolvedValue(undefined);
    const receipts = await Promise.all(
      [1, 2].map(async () => {
        const response = await request(undefined, "image/webp");
        expect(response.status).toBe(200);
        return (await response.json()) as {
          submission: { id: string; filePath: string };
          reused?: boolean;
        };
      }),
    );
    expect(receipts[0]!.submission.id).toBe(receipts[1]!.submission.id);
    expect(receipts.filter((r) => r.reused)).toHaveLength(1);
    expect(database.sqlite.prepare("SELECT id FROM ugc_submissions").all()).toHaveLength(1);
    expect(database.sqlite.prepare("SELECT id FROM ugc_snapshots").all()).toHaveLength(1);
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledOnce();
    expect(mocks.ugcBucket.delete).toHaveBeenCalledExactlyOnceWith(
      puts.find((path) => path !== receipts[0]!.submission.filePath),
    );
  });

  it.each(["rejected", "unknown", "deleted"])("allows resubmission after %s", async (status) => {
    configureUploadPersistence(lossyWebp.length);
    expect((await request(undefined, "image/webp")).status).toBe(200);
    if (status === "deleted") {
      database.sqlite.exec("UPDATE ugc_submissions SET deleted_at=CURRENT_TIMESTAMP");
    } else {
      database.sqlite.prepare("UPDATE ugc_snapshots SET review_status=?").run(status);
    }
    expect((await request(undefined, "image/webp")).status).toBe(200);
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledTimes(2);
  });

  it("accepts a camera image with generic MIME using its filename and stores the processed format", async () => {
    configureUploadPersistence(2);
    mocks.imageTranscoder.fetch.mockResolvedValue(
      new Response(new Uint8Array([4, 5]), { headers: { "content-type": "image/webp" } }),
    );
    const response = await request(undefined, "application/octet-stream", {
      fileName: "Camera.HEIC",
    });
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { submission: { id: string; filePath: string } };
    const conversion = new Request(mocks.imageTranscoder.fetch.mock.calls[0]![0]);
    expect(conversion.headers.get("content-type")).toBe("image/heic");
    expect(conversion.headers.get("x-source-mime")).toBe("image/heic");
    expect(new Uint8Array(await conversion.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(mocks.ugcBucket.put).toHaveBeenCalledWith(
      payload.submission.filePath,
      new Uint8Array([4, 5]).buffer,
      expect.objectContaining({
        customMetadata: expect.objectContaining({ sourceMimeType: "image/heic" }),
      }),
    );
    expect(
      database.sqlite
        .prepare(
          "SELECT mime_type, review_status AS status FROM ugc_snapshots WHERE submission_id = ?",
        )
        .get(payload.submission.id),
    ).toEqual({ mime_type: "image/webp", status: "pending_openai" });
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledOnce();
  });

  it("keeps beta uploads and private lists in the test namespace while local demo reads select production", async () => {
    env.UGC_UPLOAD_TEST_PREFIX = "prod";
    insertImageSnapshot(database.sqlite, {
      id: "production",
      userId: "u",
      kind: "image",
      markerId: "42",
      filePath: "prod/original.webp",
    });
    configureUploadPersistence(lossyWebp.length);
    const betaHeaders = {
      origin: "invalid-origin",
      referer: "https://beta.opendfieldmap.org/marker/42",
    };
    const response = await request(undefined, "image/webp", { headers: betaHeaders });
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      submission: { id: string; filePath: string };
      duplicatePoi: unknown;
    };
    expect(payload.submission.filePath).toMatch(/^_test\/poi\/poi\/hash\//);
    expect(payload.duplicatePoi).toBeNull();
    expect(
      database.sqlite
        .prepare(
          "SELECT file_path, review_status AS status FROM ugc_snapshots WHERE submission_id = ?",
        )
        .get(payload.submission.id),
    ).toEqual({ file_path: payload.submission.filePath, status: "pending_openai" });
    const read = (query = "") =>
      app.request(
        `http://localhost/uploads/v1/images/mine?markerId=42${query}`,
        { headers: { ...sessionHeaders, ...betaHeaders } },
        env,
      );
    const testRead = await read();
    expect(testRead.status).toBe(200);
    expect(await testRead.json()).toMatchObject({ items: [{ id: payload.submission.id }] });
    const demoRead = await read("&demoLocal=1");
    expect(demoRead.status).toBe(200);
    expect(await demoRead.json()).toMatchObject({ items: [{ id: "production" }] });
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledOnce();
    expect(getRandom).not.toHaveBeenCalled();
  });

  it("keeps uploads disabled until the deployment explicitly enables them", async () => {
    env.LOCK_UPLOAD_ENDPOINTS = undefined;
    const response = await request(undefined, "image/webp");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "UPLOADS_TEMPORARILY_DISABLED" });
    expectNoWrites();
    expect(getRandom).not.toHaveBeenCalled();
  });

  it("keeps untrusted POI labels inside the generated object path", async () => {
    configureUploadPersistence(lossyWebp.length);
    const response = await request(undefined, "image/webp", {
      fields: { poiHash: "../", poiType: "矿石" },
    });
    expect(response.status).toBe(200);
    const { submission } = (await response.json()) as {
      submission: { id: string; snapshotId: string; filePath: string };
    };
    expect(submission.filePath).toBe(`_test/poi/unknown/unknown/${submission.snapshotId}.webp`);
    expect(
      database.sqlite
        .prepare(
          "SELECT s.poi_hash, s.poi_type, r.file_path, r.review_status AS status FROM ugc_submissions s JOIN ugc_snapshots r ON r.submission_id=s.id WHERE s.id = ?",
        )
        .get(submission.id),
    ).toEqual({
      poi_hash: "unknown",
      poi_type: "unknown",
      file_path: submission.filePath,
      status: "pending_openai",
    });
    expect(mocks.ugcBucket.put).toHaveBeenCalledOnce();
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledWith(
      expect.objectContaining({ submissionId: submission.id, snapshotId: submission.snapshotId }),
    );
  });

  it("retains the stored image and pending snapshot for backfill when moderation enqueue fails", async () => {
    configureUploadPersistence(lossyWebp.length);
    mocks.autoModerationQueue.send.mockRejectedValue(new Error("Queue send failed"));

    const response = await request(undefined, "image/webp");
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "INTERNAL_ERROR" });
    const rows = database.sqlite
      .prepare(
        "SELECT submission_id AS id, file_path, id AS snapshot_id, review_status AS status, moderation_queued_at FROM ugc_snapshots",
      )
      .all();
    expect(rows).toEqual([
      {
        id: expect.any(String),
        file_path: expect.stringMatching(/poi\/poi\/hash\/[^/]+\.webp$/),
        snapshot_id: expect.any(String),
        status: "pending_openai",
        moderation_queued_at: null,
      },
    ]);
    expect(mocks.ugcBucket.put).toHaveBeenCalledWith(
      rows[0]!.file_path,
      lossyWebp.buffer,
      expect.any(Object),
    );
    expect(mocks.ugcBucket.delete).not.toHaveBeenCalled();
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledWith(
      expect.objectContaining({ submissionId: rows[0]!.id, snapshotId: rows[0]!.snapshot_id }),
    );
  });

  it("persists one pending image and queues its moderation after a successful retry", async () => {
    configureUploadPersistence(2);
    const conversionRequests: Array<{
      url: string;
      method: string;
      headers: Headers;
      body: ArrayBuffer;
    }> = [];
    mocks.imageTranscoder.fetch.mockImplementation(async (input) => {
      const request = new Request(input);
      // Capture each body before the external service could consume it.
      conversionRequests.push({
        url: request.url,
        method: request.method,
        headers: new Headers(request.headers),
        body: await request.clone().arrayBuffer(),
      });
      if (conversionRequests.length === 1) {
        throw new Error("The container just disconnected");
      }
      return new Response(new Uint8Array([4, 5]), {
        headers: { "content-type": "image/webp" },
      });
    });

    const response = await request();
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      ok: boolean;
      submission: {
        id: string;
        markerId: string;
        status: string;
        filePath: string;
        snapshotId: string;
      };
      duplicatePoi: unknown;
    };
    expect(payload).toMatchObject({
      ok: true,
      submission: { markerId: "42", status: "pending_openai" },
      duplicatePoi: null,
    });
    expect(
      database.sqlite
        .prepare(`SELECT s.id, s.user_id, s.poi_id, s.kind, r.review_status AS status, r.file_path,
      r.id AS snapshot_id, r.mime_type, r.size_bytes, r.moderation_queued_at FROM ugc_submissions s JOIN ugc_snapshots r ON r.submission_id=s.id`)
        .all(),
    ).toEqual([
      {
        id: payload.submission.id,
        user_id: "u",
        poi_id: "42",
        kind: "image",
        status: "pending_openai",
        file_path: payload.submission.filePath,
        snapshot_id: payload.submission.snapshotId,
        mime_type: "image/webp",
        size_bytes: 2,
        moderation_queued_at: expect.any(String),
      },
    ]);
    // Recover from the first disconnect with a retry, then stop once conversion succeeds.
    expect(conversionRequests).toHaveLength(2);
    // Each attempt must send the full original image using the transcoder protocol.
    for (const conversionRequest of conversionRequests) {
      expect(new URL(conversionRequest.url).pathname).toBe("/prepare");
      expect(conversionRequest.method).toBe("POST");
      expect(conversionRequest.headers.get("content-type")).toBe("image/png");
      expect(conversionRequest.headers.get("x-source-mime")).toBe("image/png");
      expect(conversionRequest.headers.get("x-source-size-bytes")).toBe("3");
      expect(new Uint8Array(conversionRequest.body)).toEqual(new Uint8Array([1, 2, 3]));
    }
    // Retrying preparation must still store just one image for this submission.
    expect(mocks.ugcBucket.put).toHaveBeenCalledOnce();
    expect(mocks.ugcBucket.put).toHaveBeenCalledWith(
      payload.submission.filePath,
      new Uint8Array([4, 5]).buffer,
      expect.objectContaining({
        httpMetadata: expect.objectContaining({ contentType: "image/webp" }),
      }),
    );
    // The same submission must produce one moderation job, without duplicates from the retry.
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledOnce();
    expect(mocks.autoModerationQueue.send).toHaveBeenCalledWith({
      type: "moderation",
      submissionId: payload.submission.id,
      snapshotId: payload.submission.snapshotId,
      source: "upload",
      queuedAt: expect.any(String),
    });
  });

  it.each([
    [400, 422, "IMAGE_PROCESSING_FAILED"],
    [413, 422, "IMAGE_PROCESSING_FAILED"],
    [415, 422, "IMAGE_PROCESSING_FAILED"],
    [422, 422, "IMAGE_PROCESSING_FAILED"],
    [429, 503, "DEPENDENCY_OVERLOADED"],
    [500, 503, "DEPENDENCY_UNAVAILABLE"],
    [503, 503, "DEPENDENCY_UNAVAILABLE"],
  ])("leaves no business writes after upstream HTTP %s", async (upstreamStatus, status, code) => {
    mocks.imageTranscoder.fetch.mockResolvedValue(
      new Response("private container diagnostic", { status: upstreamStatus }),
    );
    const response = await request();
    expect(response.status).toBe(status);
    expect(response.headers.get("retry-after")).toBe(status === 503 ? "5" : null);
    expect(await response.json()).toMatchObject({ code });
    expect(mocks.imageTranscoder.fetch).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith(
      "image preparation failed",
      expect.objectContaining({
        attempt: 1,
        stage: "container_response",
        requestId: "upload-request",
      }),
    );
    expectNoWrites();
  });

  it.each(["image/webp", "image/avif"])(
    "passes through %s without a container",
    async (mimeType) => {
      const bytes = mimeType === "image/webp" ? lossyWebp : new Uint8Array([1, 2, 3]);
      configureUploadPersistence(bytes.length);
      const response = await request(undefined, mimeType);
      expect(response.status).toBe(200);
      const payload = (await response.json()) as { submission: { id: string; filePath: string } };
      expect(mocks.ugcBucket.put).toHaveBeenCalledWith(
        payload.submission.filePath,
        bytes.buffer,
        expect.objectContaining({
          httpMetadata: expect.objectContaining({ contentType: mimeType }),
          customMetadata: expect.objectContaining({ convertedToWebp: "false" }),
        }),
      );
      expect(
        database.sqlite
          .prepare("SELECT mime_type, size_bytes FROM ugc_snapshots WHERE submission_id = ?")
          .get(payload.submission.id),
      ).toEqual({ mime_type: mimeType, size_bytes: bytes.length });
      expect(getRandom).not.toHaveBeenCalled();
    },
  );

  it("limits disconnect retries to two attempts", async () => {
    mocks.imageTranscoder.fetch.mockRejectedValue(new Error("The container just disconnected"));
    const response = await request();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "DEPENDENCY_UNAVAILABLE" });
    expect(mocks.imageTranscoder.fetch).toHaveBeenCalledTimes(2);
    expectNoWrites();
  });

  it("never retries a flagged overload even if its message mentions disconnect", async () => {
    mocks.imageTranscoder.fetch.mockRejectedValue(
      Object.assign(new Error("The container just disconnected"), { overloaded: true }),
    );
    const response = await request();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "DEPENDENCY_OVERLOADED" });
    expect(mocks.imageTranscoder.fetch).toHaveBeenCalledOnce();
    expectNoWrites();
  });

  it("classifies an explicit container capacity limit as overload", async () => {
    mocks.imageTranscoder.fetch.mockResolvedValue(
      new Response("Container capacity exhausted", { status: 503 }),
    );
    const response = await request();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "DEPENDENCY_OVERLOADED" });
    expect(mocks.imageTranscoder.fetch).toHaveBeenCalledOnce();
    expectNoWrites();
  });

  it.each(["text/html", "", "image/not-real"])(
    "rejects malformed success MIME %j",
    async (mimeType) => {
      mocks.imageTranscoder.fetch.mockResolvedValue(
        new Response("body", { headers: { "content-type": mimeType } }),
      );
      const response = await request();
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ code: "IMAGE_PROCESSING_BAD_RESPONSE" });
      expect(mocks.imageTranscoder.fetch).toHaveBeenCalledOnce();
      expectNoWrites();
    },
  );

  it("rejects empty successful images", async () => {
    mocks.imageTranscoder.fetch.mockResolvedValue(
      new Response(null, { headers: { "content-type": "image/png" } }),
    );
    const response = await request();
    expect(response.status).toBe(502);
    expectNoWrites();
  });

  it("leaves no business writes after cancellation during preparation", async () => {
    const controller = new AbortController();
    mocks.imageTranscoder.fetch.mockImplementation(async () => {
      controller.abort();
      return new Response(new Uint8Array([4]), { headers: { "content-type": "image/png" } });
    });
    await request(controller.signal);
    // Cancellation during the first conversion must prevent further attempts.
    expect(mocks.imageTranscoder.fetch).toHaveBeenCalledOnce();
    expectNoWrites();
  });
});
