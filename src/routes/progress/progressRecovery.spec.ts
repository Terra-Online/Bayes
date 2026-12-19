import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createProgressHttpFixture, type ProgressHttpFixture } from "@/test/fixtures/progressHttp";
import type { AppEnv } from "@/types/app";

let fixture: ProgressHttpFixture;

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: ExecutionContext,
      readonly env: AppEnv["Bindings"],
    ) {}
  },
  exports: { PublicReadCache: { fetch: (request: Request) => fixture.publicCache.fetch(request) } },
}));

beforeEach(() => {
  fixture = createProgressHttpFixture();
});

afterEach(async () => {
  try {
    await fixture.drainStatsDeliveries();
  } finally {
    fixture.database.close();
  }
});

describe("progress recovery across interruptions", () => {
  it("preserves a saved map through a lock and applies concurrent retries only once after unlock", async () => {
    const hash = await fixture.registerManifest();
    const first = await fixture.expectAcceptedSync(
      await fixture.syncProgress(hash, "initial", { setPointIds: ["p1"] }),
    );
    await fixture.drainStatsDeliveries();
    const retry = () =>
      fixture.syncProgress(hash, "offline", {
        baseRevision: first.progress.revision,
        clearPointIds: ["p1"],
        setPointIds: ["p2"],
      });

    fixture.env.LOCK_PROGRESS_ENDPOINTS = "true";
    const locked = await retry();
    expect(locked.status).toBe(503);
    expect(locked.headers.get("retry-after")).toBe("5");
    expect(await locked.json()).toMatchObject({ code: "PROGRESS_TEMPORARILY_DISABLED" });
    const { sqlite } = fixture.database;
    const receipts = sqlite.prepare(
      "SELECT mutation_id, result_version FROM progress_sync_mutations ORDER BY result_version",
    );
    expect(receipts.all()).toEqual([{ mutation_id: "initial", result_version: 1 }]);

    fixture.env.LOCK_PROGRESS_ENDPOINTS = "false";
    fixture.users.clear();
    expect(await fixture.readProgress(hash)).toMatchObject({
      revision: first.progress.revision,
      pointIds: ["p1"],
    });
    const responses = await Promise.all([retry(), retry()]);
    expect(responses.filter((r) => r.headers.get("x-progress-idempotent") === "true")).toHaveLength(
      1,
    );
    const saved = await fixture.expectAcceptedSync(responses[0]);
    expect(await fixture.expectAcceptedSync(responses[1])).toEqual(saved);
    await fixture.drainStatsDeliveries();
    expect(await fixture.readProgress(hash)).toMatchObject({
      revision: saved.progress.revision,
      pointIds: ["p2"],
    });
    expect(receipts.all()).toEqual([
      { mutation_id: "initial", result_version: 1 },
      { mutation_id: "offline", result_version: 2 },
    ]);
    expect(
      sqlite.prepare("SELECT mutation_id FROM progress_stats_outbox ORDER BY id").all(),
    ).toEqual([{ mutation_id: "initial" }, { mutation_id: "offline" }]);
    const stats = await fixture.readPublicStats(hash);
    expect(stats.body.sampleSize).toBe(1);
    expect(stats.counts).toEqual([0, 1]);
  });

  it("refuses to reinterpret an archive bitmap without its source index and resumes after restoration", async () => {
    const source = await fixture.registerManifest("archive", ["a", "b"]);
    const first = await fixture.expectAcceptedSync(
      await fixture.syncProgress(source, "saved", { setArchiveIds: ["b"] }, "archive"),
    );
    const target = await fixture.registerManifest("archive", ["b", "c", "d"]);
    const migrate = () =>
      fixture.syncProgress(
        target,
        "migrate",
        { baseRevision: first.progress.revision, setArchiveIds: ["d"] },
        "archive",
      );
    const { sqlite } = fixture.database;
    sqlite
      .prepare("DELETE FROM archive_progress_manifests WHERE archive_index_hash = ?")
      .run(source);
    fixture.kv.clear();
    fixture.users.clear();
    const read = await fixture.request(`/archive/state?archiveIndexHash=${target}`);
    for (const response of [read, await migrate()]) {
      expect(response.status).toBe(409);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toMatchObject({
        code: "ARCHIVE_PROGRESS_MANIFEST_NOT_REGISTERED",
      });
    }
    expect(
      sqlite
        .prepare("SELECT version, archive_index_hash, checksum FROM user_archive_progress")
        .get(),
    ).toEqual({ version: 1, archive_index_hash: source, checksum: first.progress.revision });
    expect(sqlite.prepare("SELECT mutation_id FROM archive_progress_sync_mutations").all()).toEqual(
      [{ mutation_id: "saved" }],
    );

    await fixture.registerManifest("archive", ["a", "b"]);
    const restored = await migrate();
    expect(restored.headers.has("x-progress-idempotent")).toBe(false);
    const saved = await fixture.expectAcceptedSync(restored);
    fixture.kv.clear();
    fixture.users.clear();
    expect(await fixture.readProgress(target, "archive")).toMatchObject({
      revision: saved.progress.revision,
      archiveIndexHash: target,
      archiveIds: ["b", "d"],
    });
    expect(
      sqlite.prepare("SELECT version, archive_index_hash FROM user_archive_progress").get(),
    ).toEqual({ version: 2, archive_index_hash: target });
    expect(sqlite.prepare("SELECT * FROM progress_stats_outbox").all()).toEqual([]);
  });
});
