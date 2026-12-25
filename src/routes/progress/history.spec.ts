import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createProgressHttpFixture, type ProgressHttpFixture } from "@/test/fixtures/progressHttp";
import type { AppEnv } from "@/types/app";
vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: ExecutionContext,
      readonly env: AppEnv["Bindings"],
    ) {}
  },
  exports: { PublicReadCache: { fetch: (request: Request) => f.publicCache.fetch(request) } },
}));

let f: ProgressHttpFixture;
beforeEach(() => {
  f = createProgressHttpFixture();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  await f.drainStatsDeliveries();
  f.database.close();
  vi.restoreAllMocks();
});
const history = async () =>
  (await f.request("/history")).json() as Promise<{ items: { version: number }[] }>;

it("makes snapshots containing only retired markers read-only", async () => {
  const old = await f.registerManifest();
  const first = await f.expectAcceptedSync(
    await f.syncProgress(old, "before", { setPointIds: ["p1"] }),
  );
  await f.drainStatsDeliveries();
  const hash = await f.registerManifest("map", ["p2"]);
  const next = await f.expectAcceptedSync(
    await f.syncProgress(hash, "after", {
      baseRevision: first.progress.revision,
      setPointIds: ["p2"],
    }),
  );
  await f.drainStatsDeliveries();
  expect(await (await f.request("/history?version=1")).json()).toEqual({
    version: 1,
    pointIds: ["p1"],
    visible: 0,
  });
  const request = {
    baseVersion: 2,
    baseRevision: next.progress.revision,
    targetVersion: 1,
    markerIndexHash: hash,
    clientMutationId: "reset",
    updatedAt: Date.now(),
  };
  expect(await (await f.request("/restore", request)).json()).toMatchObject({
    code: "SNAPSHOT_EMPTY",
  });
  const confirmed = { ...request, confirmClearAll: true, clientMutationId: "confirmed" };
  expect((await f.request("/restore", confirmed)).status).toBe(409);
  expect(await f.readProgress(hash)).toMatchObject({ pointIds: ["p2"] });
});
it("isolates snapshot reads and restores the chosen version through the normal stats and receipt transaction", async () => {
  const hash = await f.registerManifest();
  const one = await f.expectAcceptedSync(
    await f.syncProgress(hash, "one", { setPointIds: ["p1", "past"], source: "import" }),
  );
  await f.drainStatsDeliveries();
  const two = await f.expectAcceptedSync(
    await f.syncProgress(hash, "two", {
      baseRevision: one.progress.revision,
      clearPointIds: ["p1"],
      setPointIds: ["p2", "new"],
      source: "exit",
    }),
  );
  await f.drainStatsDeliveries();
  expect((await f.request("/history", undefined, null)).status).toBe(401);
  expect((await f.request("/history?version=1&uid=explorer", undefined, "other")).status).toBe(404);
  expect(await history()).toMatchObject({
    items: [
      { version: 2, added: 2, removed: 1, total: 3, source: "exit" },
      { version: 1, source: "import", total: 2 },
    ],
  });
  const req = {
    baseRevision: two.progress.revision,
    baseVersion: 2,
    targetVersion: 1,
    clientMutationId: "undo",
    markerIndexHash: hash,
    updatedAt: Date.now(),
  };
  expect((await f.request("/restore", req, "other")).status).toBe(409);
  f.database.sqlite.exec(
    "CREATE TRIGGER reject_snapshot BEFORE INSERT ON progress_snapshots WHEN NEW.version=3 BEGIN SELECT RAISE(ABORT,'test'); END",
  );
  expect((await f.request("/restore", req)).status).toBe(500);
  expect(await f.readProgress(hash)).toMatchObject({ pointIds: ["p2"] });
  f.database.sqlite.exec("DROP TRIGGER reject_snapshot");
  const result = await f.expectAcceptedSync(await f.request("/restore", req));
  await f.drainStatsDeliveries();
  expect(await f.readProgress(hash)).toMatchObject({
    pointIds: ["p1"],
    retainedPointIds: ["past"],
  });
  expect((await f.readPublicStats(hash)).counts).toEqual([1, 0]);
  expect(await f.expectAcceptedSync(await f.request("/restore", req))).toEqual(result);
  expect((await f.request("/restore", { ...req, clientMutationId: "stale" })).status).toBe(409);
  expect((await history()).items[0]).toMatchObject({
    version: 3,
    source: "restore",
    restoredFrom: 1,
    added: 1,
    removed: 2,
  });
});
it("stores every change but limits history, preview and restore to the latest 50 versions", async () => {
  const hash = await f.registerManifest(
    "map",
    Array.from({ length: 51 }, (_, i) => String(i)),
  );
  let revision = "";
  for (let i = 0; i < 51; i++) {
    const saved = await f.expectAcceptedSync(
      await f.syncProgress(hash, "m" + i, { baseRevision: revision, setPointIds: [String(i)] }),
    );
    revision = saved.progress.revision;
    await f.drainStatsDeliveries();
  }
  await f.expectAcceptedSync(await f.syncProgress(hash, "noop", { baseRevision: revision }));
  expect((await history()).items.map((i) => i.version)).toEqual(
    Array.from({ length: 50 }, (_, i) => 51 - i),
  );
  expect((await f.request("/history?version=1")).status).toBe(404);
  expect(
    (
      await f.request("/restore", {
        baseRevision: revision,
        baseVersion: 51,
        targetVersion: 1,
        clientMutationId: "expired",
        markerIndexHash: hash,
        updatedAt: Date.now(),
      })
    ).status,
  ).toBe(404);
  const stored = f.database.sqlite.prepare(
    "SELECT count(*) n, min(version) oldest, max(version) latest FROM progress_snapshots",
  );
  expect(stored.get()).toEqual({ n: 51, oldest: 1, latest: 51 });
  expect(await (await f.request("/history?version=2")).json()).toMatchObject({
    pointIds: ["0", "1"],
  });
  await f.expectAcceptedSync(
    await f.request("/restore", {
      baseRevision: revision,
      baseVersion: 51,
      targetVersion: 2,
      clientMutationId: "oldest-visible",
      markerIndexHash: hash,
      updatedAt: Date.now(),
    }),
  );
  await f.drainStatsDeliveries();
  expect(stored.get()).toEqual({ n: 52, oldest: 1, latest: 52 });
  expect((await history()).items.at(-1)?.version).toBe(3);
  expect((await f.request("/history?version=2")).status).toBe(404);
  f.database.sqlite.exec("DELETE FROM users WHERE id='explorer'");
  expect(stored.get()).toMatchObject({ n: 0 });
});
it("preserves an existing pre-deployment bitmap and maps old point IDs onto a different index", async () => {
  const old = await f.registerManifest();
  const first = await f.expectAcceptedSync(
    await f.syncProgress(old, "before", { setPointIds: ["p1", "p2"] }),
  );
  await f.drainStatsDeliveries();
  f.database.sqlite.exec("DELETE FROM progress_snapshots");
  expect((await history()).items[0]).toMatchObject({ version: 1, total: 2, source: "legacy" });
  const hash = await f.registerManifest("map", ["p3", "p2"]);
  const next = await f.expectAcceptedSync(
    await f.syncProgress(hash, "after", {
      baseRevision: first.progress.revision,
      setPointIds: ["p3"],
      clearPointIds: ["p2"],
    }),
  );
  await f.drainStatsDeliveries();
  expect(await (await f.request("/history?version=1")).json()).toEqual({
    version: 1,
    pointIds: ["p1", "p2"],
    visible: 1,
  });
  await f.expectAcceptedSync(
    await f.request("/restore", {
      baseVersion: 2,
      baseRevision: next.progress.revision,
      targetVersion: 1,
      markerIndexHash: hash,
      clientMutationId: "back",
      updatedAt: Date.now(),
    }),
  );
  expect(await f.readProgress(hash)).toMatchObject({ pointIds: ["p2"], retainedPointIds: ["p1"] });
});
