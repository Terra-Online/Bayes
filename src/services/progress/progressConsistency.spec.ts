import { afterEach, describe, expect, it, vi } from "vitest";

import { createMockBindings } from "@/test/bindings";
import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import {
  createProgressFixture,
  insertProgressManifest,
  type ProgressFixture,
} from "@/test/fixtures/progress";
import { createProgressTestState, ProgressTestStorage } from "@/test/fixtures/progressRuntime";
import { insertUser } from "@/test/fixtures/users";

import { buildStatsCountsBase64, parseStatsCountsBase64 } from "./bitmap";
import { OEMStatsDO } from "./statsDo";
import { OEMUserDO } from "./userDo";

// The public stats route imports Workers service bindings; these cases never call it.
vi.mock("cloudflare:workers", () => ({ exports: {} }));

const databases: TestDatabase[] = [];
const fixtures: ProgressFixture[] = [];
function fixtureForTest(
  database: TestDatabase,
  uid = "A",
  statsFetch?: Fetcher["fetch"],
): ProgressFixture {
  const fixture = createProgressFixture(database, uid, statsFetch);
  fixtures.push(fixture);
  return fixture;
}
function databaseForTest(): TestDatabase {
  const database = createTestDatabase();
  databases.push(database);
  return database;
}
afterEach(async () => {
  await Promise.all(fixtures.splice(0).flatMap((fixture) => fixture.state.waits));
  for (const database of databases.splice(0)) {
    database.close();
  }
  vi.restoreAllMocks();
});

function syncRequest(
  markerIndexHash: string,
  options: {
    mutationId: string;
    baseRevision?: string;
    setPointIds?: string[];
  },
): Request {
  return new Request("https://progress-user/sync?uid=B", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      baseRevision: options.baseRevision ?? "",
      markerIndexHash,
      clientMutationId: options.mutationId,
      setPointIds: options.setPointIds ?? [],
      clearPointIds: [],
      updatedAt: 1_700_000_000_000,
    }),
  });
}

function archiveSyncRequest(
  archiveIndexHash: string,
  options: {
    mutationId: string;
    baseRevision?: string;
    setArchiveIds?: string[];
    clearArchiveIds?: string[];
  },
): Request {
  return new Request("https://progress-user/archive/sync", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      baseRevision: options.baseRevision ?? "",
      archiveIndexHash,
      clientMutationId: options.mutationId,
      setArchiveIds: options.setArchiveIds ?? [],
      clearArchiveIds: options.clearArchiveIds ?? [],
      updatedAt: 1_700_000_000_000,
    }),
  });
}

describe("OEMUserDO progress consistency", () => {
  it("keeps a low-cardinality completion event for successful requests", async () => {
    const warningLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const database = databaseForTest();
    insertUser(database.sqlite, { uid: "A", uid_number: 100001 });
    const { request, markerIndexHash } = fixtureForTest(database);

    const response = await request(
      new Request(`https://progress-user/state?markerIndexHash=${markerIndexHash}`),
    );

    expect(response.status).toBe(200);
    expect(warningLog).toHaveBeenCalledWith(
      "[progress][sync] request completed",
      expect.objectContaining({
        operation: "state",
        status: 200,
      }),
    );
    const completion = warningLog.mock.calls.find(
      ([label]) => label === "[progress][sync] request completed",
    )?.[1];
    // Per-user and per-mutation fields would make the completion metric's
    // dimensions grow with traffic instead of describing operation totals.
    expect(completion).not.toHaveProperty("uid");
    expect(completion).not.toHaveProperty("clientMutationId");
  });

  it("acknowledges retained points in sync, state, unchanged responses, and idempotent replays", async () => {
    const database = databaseForTest();
    insertUser(database.sqlite, { uid: "A", uid_number: 100001 });
    const { request, markerIndexHash, state } = fixtureForTest(database);
    const firstRequest = {
      mutationId: "legacy-1",
      setPointIds: ["p1", " legacy-old ", "legacy-old"],
    };
    const firstResponse = await request(syncRequest(markerIndexHash, firstRequest));
    const first = (await firstResponse.json()) as {
      progress: { revision: string; retainedPointIds: string[] };
    };
    expect(firstResponse.status).toBe(200);
    expect(first.progress.retainedPointIds).toEqual(["legacy-old"]);
    expect(
      JSON.parse(
        String(
          database.sqlite.prepare("SELECT * FROM users WHERE id='A'").get()
            ?.progress_retained_point_ids,
        ),
      ),
    ).toEqual(["legacy-old"]);

    const readResponse = await request(
      new Request(`https://progress-user/state?markerIndexHash=${markerIndexHash}`),
    );
    expect(await readResponse.json()).toMatchObject({
      progress: { pointIds: ["p1"], retainedPointIds: ["legacy-old"] },
    });
    const repeated = await request(
      syncRequest(markerIndexHash, {
        ...firstRequest,
        mutationId: "legacy-2",
        baseRevision: first.progress.revision,
      }),
    );
    expect(await repeated.json()).toMatchObject({
      unchanged: true,
      progress: { pointIds: ["p1"], retainedPointIds: ["legacy-old"] },
    });
    expect(
      database.sqlite.prepare("SELECT * FROM users WHERE id='A'").get()?.progress_version,
    ).toBe(1);
    const replay = await request(syncRequest(markerIndexHash, firstRequest));
    expect(await replay.json()).toEqual(first);
    expect(replay.headers.get("x-progress-idempotent")).toBe("true");
    await Promise.all(state.waits);
  });

  it("returns authoritative retained acknowledgements in revision conflicts", async () => {
    const database = databaseForTest();
    insertUser(database.sqlite, { uid: "A", uid_number: 100001 });
    const { request, markerIndexHash, state } = fixtureForTest(database);
    await request(
      syncRequest(markerIndexHash, { mutationId: "first", setPointIds: ["p1", "legacy"] }),
    );
    const conflict = await request(
      syncRequest(markerIndexHash, { mutationId: "stale", setPointIds: ["p2"] }),
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      code: "PROGRESS_REVISION_CONFLICT",
      details: { current: { pointIds: ["p1"], retainedPointIds: ["legacy"] } },
    });
    expect(
      database.sqlite.prepare("SELECT * FROM users WHERE id='A'").get()?.progress_version,
    ).toBe(1);
    await Promise.all(state.waits);
  });

  it("reports removed source-manifest points separately without counting retained known IDs as active", async () => {
    const database = databaseForTest();
    const sourceManifestHash = "b".repeat(64);
    const sourceRevision = "d".repeat(64);
    insertUser(database.sqlite, { uid: "A", uid_number: 100001 });
    database.sqlite
      .prepare(`UPDATE users SET progress_version=1, progress_marker='Aw==',
      progress_marker_index_hash=?, progress_checksum=?, progress_point_count=2,
      progress_retained_point_ids=? WHERE id='A'`)
      .run(sourceManifestHash, sourceRevision, JSON.stringify(["legacy-old", "p2"]));
    const { request, markerIndexHash, state } = fixtureForTest(database);
    insertProgressManifest(database, sourceManifestHash, ["p1", "removed"]);
    const response = await request(
      new Request(`https://progress-user/state?markerIndexHash=${markerIndexHash}`),
    );
    expect(await response.json()).toMatchObject({
      progress: {
        markerIndexHash: sourceManifestHash,
        pointIds: ["p1"],
        retainedPointIds: ["legacy-old", "removed"],
      },
    });
    expect(
      database.sqlite.prepare("SELECT count(*) AS count FROM progress_sync_mutations").get()?.count,
    ).toBe(0);
    const migrated = await request(
      syncRequest(markerIndexHash, {
        mutationId: "migration",
        baseRevision: sourceRevision,
      }),
    );
    expect(migrated.status).toBe(200);
    expect(await migrated.json()).toMatchObject({
      progress: { markerIndexHash, retainedPointIds: ["legacy-old", "removed"] },
    });
    // A retained ID that appears in the current index is still acknowledged in
    // storage, but must not become an active collection merely by reappearing.
    expect(
      JSON.parse(
        String(
          database.sqlite.prepare("SELECT * FROM users WHERE id='A'").get()
            ?.progress_retained_point_ids,
        ),
      ),
    ).toEqual(["legacy-old", "p2", "removed"]);
    await Promise.all(state.waits);
  });

  it("keeps retained acknowledgements even for an empty bitmap state", async () => {
    const database = databaseForTest();
    insertUser(database.sqlite, { uid: "A", uid_number: 100001 });
    database.sqlite.exec(`UPDATE users SET progress_retained_point_ids='["legacy"]' WHERE id='A'`);
    const { request, markerIndexHash } = fixtureForTest(database);
    const response = await request(
      new Request(`https://progress-user/state?markerIndexHash=${markerIndexHash}`),
    );
    expect(await response.json()).toMatchObject({
      progress: { markerIndexHash, pointIds: [], retainedPointIds: ["legacy"] },
    });
  });

  it("uses the named DO identity and ignores a forged URL uid", async () => {
    const database = databaseForTest();
    insertUser(database.sqlite, { uid: "A", uid_number: 100001 });
    insertUser(database.sqlite, { uid: "B", uid_number: 100002 });
    const { object, markerIndexHash, state } = fixtureForTest(database);

    const response = await object.fetch(
      syncRequest(markerIndexHash, {
        mutationId: "m1",
        setPointIds: ["p1"],
      }),
    );
    await Promise.all(state.waits);

    expect(response.status).toBe(200);
    expect(
      database.sqlite.prepare("SELECT * FROM users WHERE id='A'").get()?.progress_version,
    ).toBe(1);
    expect(
      database.sqlite.prepare("SELECT * FROM users WHERE id='B'").get()?.progress_version,
    ).toBe(0);
  });

  it("fails closed when the DO has no named identity", async () => {
    const database = databaseForTest();
    const { state } = createProgressTestState();
    const object = new OEMUserDO(state, createMockBindings({ DB: database.db }).bindings);
    const response = await object.fetch(
      new Request(`https://progress-user/state?markerIndexHash=${"a".repeat(64)}`),
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "PROGRESS_DO_IDENTITY_MISSING" });
  });

  it("dispatches a committed head without rereading it and keeps failed predecessors in front", async () => {
    const database = databaseForTest();
    insertUser(database.sqlite, { uid: "A", uid_number: 100001 });
    const deliveries: string[] = [];
    const { request, markerIndexHash, state } = fixtureForTest(database, "A", async (_, init) => {
      deliveries.push(String(init!.body));
      return new Response("unavailable", { status: 503 });
    });
    const first = await request(
      syncRequest(markerIndexHash, { mutationId: "first", setPointIds: ["p1"] }),
    );
    const { progress } = (await first.json()) as { progress: { revision: string } };
    await Promise.all(state.waits);
    expect(deliveries).toHaveLength(1);
    expect(database.queries.filter(({ sql }) => /^\s*SELECT .*event\.id/.test(sql))).toHaveLength(
      0,
    );
    const second = await request(
      syncRequest(markerIndexHash, {
        mutationId: "second",
        baseRevision: progress.revision,
        setPointIds: ["p2"],
      }),
    );
    expect(second.status).toBe(200);
    await Promise.all(state.waits);
    expect(deliveries).toHaveLength(1);
    expect(
      database.sqlite.prepare("SELECT status FROM progress_stats_outbox ORDER BY id").all(),
    ).toEqual([{ status: "retry" }, { status: "pending" }]);
  });

  it("does not wait for a slow Stats DO after the D1 batch commits", async () => {
    const database = databaseForTest();
    insertUser(database.sqlite, { uid: "A", uid_number: 100001 });
    let acknowledge!: (response: Response) => void;
    const statsAcknowledgement = new Promise<Response>((resolve) => {
      acknowledge = resolve;
    });
    const { request, markerIndexHash, state } = fixtureForTest(
      database,
      "A",
      () => statsAcknowledgement,
    );
    let syncResponse: Response | undefined;
    const sync = request(
      syncRequest(markerIndexHash, {
        mutationId: "m1",
        setPointIds: ["p1"],
      }),
    ).then((response) => {
      syncResponse = response;
    });

    try {
      // The response must arrive while the stats acknowledgement is still held.
      // This checks ordering without imposing a machine-dependent latency budget.
      await vi.waitFor(() => expect(syncResponse?.status).toBe(200));
      expect(
        database.sqlite.prepare("SELECT * FROM users WHERE id='A'").get()?.progress_version,
      ).toBe(1);
    } finally {
      acknowledge(Response.json({ applied: true }));
      await sync;
      await Promise.all(state.waits);
    }
  });
});

describe("OEMUserDO archive progress consistency", () => {
  it("syncs archive ids without creating map progress or stats events", async () => {
    const database = databaseForTest();
    insertUser(database.sqlite, { uid: "A", uid_number: 100001 });
    const { request, archiveIndexHash } = fixtureForTest(database);

    const syncResponse = await request(
      archiveSyncRequest(archiveIndexHash, {
        mutationId: "archive-m1",
        setArchiveIds: ["archive-a"],
      }),
    );
    expect(syncResponse.status).toBe(200);

    const stateResponse = await request(
      new Request(`https://progress-user/archive/state?archiveIndexHash=${archiveIndexHash}`),
    );
    expect(stateResponse.status).toBe(200);
    expect(await stateResponse.json()).toMatchObject({
      progress: {
        archiveIndexHash,
        archiveIds: ["archive-a"],
      },
    });
    expect(
      database.sqlite.prepare("SELECT * FROM user_archive_progress WHERE uid='A'").get()?.version,
    ).toBe(1);
    expect(
      database.sqlite.prepare("SELECT * FROM users WHERE id='A'").get()?.progress_version,
    ).toBe(0);
    expect(database.sqlite.prepare("SELECT * FROM progress_stats_outbox").all()).toHaveLength(0);
  });

  it("replays an archive mutation idempotently and rejects a stale revision", async () => {
    const database = databaseForTest();
    insertUser(database.sqlite, { uid: "A", uid_number: 100001 });
    const { request, archiveIndexHash } = fixtureForTest(database);
    const firstRequest = archiveSyncRequest(archiveIndexHash, {
      mutationId: "archive-m1",
      setArchiveIds: ["archive-a"],
    });
    const first = await request(firstRequest);
    const firstBody = await first.text();
    const firstRevision = (JSON.parse(firstBody) as { progress: { revision: string } }).progress
      .revision;

    const replay = await request(
      archiveSyncRequest(archiveIndexHash, {
        mutationId: "archive-m1",
        setArchiveIds: ["archive-a"],
      }),
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-progress-idempotent")).toBe("true");
    expect(await replay.text()).toBe(firstBody);

    const second = await request(
      archiveSyncRequest(archiveIndexHash, {
        mutationId: "archive-m2",
        baseRevision: firstRevision,
        setArchiveIds: ["archive-b"],
      }),
    );
    expect(second.status).toBe(200);

    const conflict = await request(
      archiveSyncRequest(archiveIndexHash, {
        mutationId: "archive-m3",
        baseRevision: firstRevision,
        clearArchiveIds: ["archive-a"],
      }),
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      code: "ARCHIVE_PROGRESS_REVISION_CONFLICT",
      details: { current: { archiveIds: ["archive-a", "archive-b"] } },
    });
  });
});

describe("OEMStatsDO event receipts", () => {
  const markerIndexHash = "a".repeat(64);
  const eventId = "b".repeat(64);
  const payload = {
    eventId,
    markerIndexHash,
    pointCount: 2,
    increments: [0],
    decrements: [],
    firstSync: true,
  };

  function statsEventRequest(id = eventId): Request {
    return new Request("https://progress-stats/apply", {
      method: "POST",
      body: JSON.stringify({ ...payload, eventId: id }),
    });
  }

  interface StatsFixture {
    object: OEMStatsDO;
    storage: ProgressTestStorage;
  }

  function createStatsDo(
    storage = new ProgressTestStorage(),
    database = databaseForTest(),
  ): StatsFixture {
    const state = createProgressTestState(markerIndexHash, storage);
    return {
      object: new OEMStatsDO(state.state, createMockBindings({ DB: database.db }).bindings),
      storage,
    };
  }

  it("deduplicates a retry after the first acknowledgement is lost", async () => {
    const { object, storage } = createStatsDo();
    expect((await object.fetch(statsEventRequest())).status).toBe(200);
    const replay = await object.fetch(statsEventRequest());
    expect(await replay.json()).toMatchObject({ ok: true, idempotent: true });

    const snapshot = await storage.get<{ counts: string; totalSyncedUsers: number }>(
      "stats:snapshot:v2",
    );
    expect(snapshot?.totalSyncedUsers).toBe(1);
    expect([...parseStatsCountsBase64(snapshot?.counts ?? "", 2)]).toEqual([1, 0]);
  });

  it("checks an upcoming alarm once per burst, then rechecks after eviction and a flush", async () => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const db = databaseForTest();
    const { object, storage } = createStatsDo(undefined, db);
    const get = vi.spyOn(storage, "getAlarm");
    const set = vi.spyOn(storage, "setAlarm");
    for (const id of ["1", "2", "2", "3"]) {
      expect((await object.fetch(statsEventRequest(id.repeat(64)))).ok).toBe(true);
    }
    expect(get).toHaveBeenCalledOnce();
    expect(set).toHaveBeenCalledExactlyOnceWith(now + 60_000);
    const restarted = createStatsDo(storage, db).object;
    await restarted.fetch(statsEventRequest("4".repeat(64)));
    expect(get).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledOnce();
    clock.mockReturnValue(now + 30_000);
    await restarted.alarm();
    await restarted.fetch(statsEventRequest("5".repeat(64)));
    expect(get).toHaveBeenCalledTimes(3);
    expect(set).toHaveBeenLastCalledWith(now + 90_000);
    clock.mockReturnValue(now + 90_000);
    storage.alarm = null;
    await restarted.fetch(statsEventRequest("6".repeat(64)));
    expect(get).toHaveBeenCalledTimes(4);
    expect(set).toHaveBeenLastCalledWith(now + 150_000);
  });

  it("marks a committed full snapshot dirty once per flush and restores the flag after deletion", async () => {
    const { object, storage } = createStatsDo();
    const dirty = "stats:d1:dirty:v2";
    const put = vi.spyOn(ProgressTestStorage.prototype, "put");
    const dirtyWrites = () =>
      put.mock.calls.filter(
        ([record]) => typeof record === "object" && Object.hasOwn(record, dirty),
      );
    storage.failNextTransaction = true;
    expect((await object.fetch(statsEventRequest())).ok).toBe(false);
    expect(await storage.get(dirty)).toBeUndefined();
    for (const prefix of ["1", "2", "3"]) {
      expect((await object.fetch(statsEventRequest(prefix.repeat(64)))).ok).toBe(true);
    }
    expect(dirtyWrites()).toHaveLength(1);
    expect(await storage.get(dirty)).toBe(true);
    await object.alarm();
    expect(await storage.get(dirty)).toBeUndefined();
    expect((await object.fetch(statsEventRequest("4".repeat(64)))).ok).toBe(true);
    expect(dirtyWrites()).toHaveLength(2);
    expect(await storage.get(dirty)).toBe(true);
    await object.alarm();
    expect(await storage.get(dirty)).toBeUndefined();
  });

  it("finds the first future receipt without reading the entire prefix on each flush", async () => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { object, storage } = createStatsDo();
    const list = vi.spyOn(storage, "list");
    const expiresAt = now + 45 * 24 * 60 * 60 * 1000;
    for (let i = 0; i < 12; i++) {
      await object.fetch(statsEventRequest(String(i).padStart(64, "0")));
    }
    await object.alarm();
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0]![0]?.limit).toBe(1);
    expect(await storage.getAlarm()).toBe(expiresAt);
    clock.mockReturnValue(now + 75_000);
    await object.fetch(statsEventRequest());
    await object.alarm();
    expect(list).toHaveBeenCalledTimes(1);
    expect(await storage.getAlarm()).toBe(expiresAt);
    clock.mockReturnValue(expiresAt);
    await object.alarm();
    expect(await storage.getAlarm()).toBe(expiresAt + 75_000);
    expect(await storage.get("stats:event:v2:" + "0".repeat(64))).toBeUndefined();
    expect(await storage.get("stats:event:v2:" + eventId)).toBe(now + 75_000);
  });

  it("recovers sparse changes across eviction, replay, a failed write and switching back to full snapshots", async () => {
    const database = databaseForTest();
    const state = createProgressTestState(markerIndexHash);
    const env = createMockBindings({ DB: database.db }).bindings;
    const start = (enabled: boolean) =>
      new OEMStatsDO(state.state, {
        ...env,
        PROGRESS_STATS_DELTA_WRITES: enabled ? "1" : "0",
      });
    const update = (n: number, increments: number[], decrements: number[] = []) =>
      new Request("https://progress-stats/apply", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          eventId: String(n).padStart(64, "0"),
          pointCount: 5625,
          increments,
          decrements,
          firstSync: n === 1,
        }),
      });
    const read = async (obj: OEMStatsDO) => {
      const response = await obj.fetch(
        new Request("https://progress-stats/state?markerIndexHash=" + markerIndexHash),
      );
      const result = (await response.json()) as { counts: string; totalSyncedUsers: number };
      expect(result.totalSyncedUsers).toBe(1);
      return parseStatsCountsBase64(result.counts, 5625).slice(0, 4);
    };

    const initial = start(true);
    expect((await initial.fetch(update(1, [0, 2]))).status).toBe(200);
    await initial.alarm();
    const base = await state.storage.get("stats:snapshot:v2");
    expect((await initial.fetch(update(2, [1, 1], [0]))).status).toBe(200);
    expect(await state.storage.get("stats:snapshot:v2")).toEqual(base);
    const restored = start(true);
    expect(await (await restored.fetch(update(2, [1, 1], [0]))).json()).toMatchObject({
      idempotent: true,
    });
    state.storage.failNextTransaction = true;
    expect((await restored.fetch(update(3, [2], [1]))).status).toBe(500);
    expect([...(await read(restored))]).toEqual([0, 2, 1, 0]);
    expect((await restored.fetch(update(3, [2], [1]))).status).toBe(200);
    const rollback = start(false);
    expect([...(await read(rollback))]).toEqual([0, 1, 2, 0]);
    await rollback.alarm();
    expect(await state.storage.get("stats:d1:dirty:v2")).toBeUndefined();
    const compacted = await state.storage.get<{ counts: string }>("stats:snapshot:v2");
    expect([...parseStatsCountsBase64(compacted!.counts, 5625).slice(0, 4)]).toEqual([0, 1, 2, 0]);
    expect([...(await read(start(false)))]).toEqual([0, 1, 2, 0]);
  });

  it("does not lose an accepted change if alarm scheduling fails after commit", async () => {
    const { object, storage } = createStatsDo();
    vi.spyOn(storage, "setAlarm").mockRejectedValueOnce(new Error("alarm unavailable"));
    expect((await object.fetch(statsEventRequest())).status).toBe(500);
    expect(await (await object.fetch(statsEventRequest())).json()).toMatchObject({
      idempotent: true,
      totalSyncedUsers: 1,
    });
    expect((await object.fetch(statsEventRequest("c".repeat(64)))).status).toBe(200);
    const state = await object.fetch(
      new Request("https://progress-stats/state?markerIndexHash=" + markerIndexHash),
    );
    const result = (await state.json()) as { counts: string; totalSyncedUsers: number };
    expect(result.totalSyncedUsers).toBe(2);
    expect([...parseStatsCountsBase64(result.counts, 2)]).toEqual([2, 0]);
  });

  it("expires a backlog in order and preserves the next receipt and its alarm", async () => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { object, storage } = createStatsDo();
    const events = Array.from({ length: 10 }, (_, i) => String(i).padStart(64, "0"));
    for (const id of events) {
      expect((await object.fetch(statsEventRequest(id))).status).toBe(200);
    }
    clock.mockReturnValue(now + 5_000);
    expect((await object.fetch(statsEventRequest())).status).toBe(200);
    expect(await storage.getAlarm()).toBe(now + 60_000);
    const expiry = now + 45 * 86_400_000;
    clock.mockReturnValue(now + 60_000);
    await object.alarm();
    expect(await storage.getAlarm()).toBe(expiry);
    clock.mockReturnValue(expiry);
    await object.alarm();
    expect(await storage.getAlarm()).toBe(expiry + 5_000);
    const replay = await object.fetch(statsEventRequest());
    expect(await replay.json()).toMatchObject({ idempotent: true, totalSyncedUsers: 11 });
    const expired = await object.fetch(statsEventRequest(events.at(-1)));
    expect(await expired.json()).toMatchObject({ totalSyncedUsers: 12 });
  });

  it("rolls back partial receipt cleanup and retries at most 256 receipts per alarm", async () => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { object, storage } = createStatsDo();
    const ids = Array.from({ length: 257 }, (_, i) => String(i).padStart(64, "0"));
    for (const id of ids) {
      await storage.put(`stats:event:v2:${id}`, 1);
      await storage.put(`stats:event-expiry:v2:${now}:${id}`, 1);
    }
    const originalDelete = ProgressTestStorage.prototype.delete;
    const deletion = vi.spyOn(ProgressTestStorage.prototype, "delete").mockImplementation(function (
      this: ProgressTestStorage,
      keys,
    ) {
      if (Array.isArray(keys) && keys.includes(`stats:event:v2:${ids[64]}`)) {
        throw new Error("second delete unavailable");
      }
      return originalDelete.call(this, keys);
    });
    await object.alarm();
    expect(await storage.getAlarm()).toBe(now + 60_000);
    expect(storage.values.size).toBe(514);
    deletion.mockRestore();

    clock.mockReturnValue(now + 60_000);
    await object.alarm();
    expect(await storage.getAlarm()).toBe(now + 61_000);
    expect([...storage.values.keys()]).toEqual([
      `stats:event:v2:${ids[256]}`,
      `stats:event-expiry:v2:${now}:${ids[256]}`,
    ]);
    clock.mockReturnValue(now + 61_000);
    await object.alarm();
    expect(storage.values.size).toBe(0);
  });

  it("retries a failed stats backup and restores the accepted collection from D1 in a fresh object", async () => {
    const database = databaseForTest();
    const { object } = createStatsDo(undefined, database);
    const response = await object.fetch(statsEventRequest());
    expect(response.status).toBe(200);
    database.sqlite
      .exec(`CREATE TRIGGER reject_stats_backup BEFORE INSERT ON progress_stats_snapshots
      BEGIN SELECT RAISE(ABORT, 'backup unavailable'); END`);
    // Execute application alarm logic against the runtime storage boundary.
    // This does not establish native alarm scheduling or platform durability.
    await object.alarm();
    expect(database.sqlite.prepare("SELECT * FROM progress_stats_snapshots").all()).toEqual([]);
    database.sqlite.exec("DROP TRIGGER reject_stats_backup");
    await object.alarm();
    const recovered = createStatsDo(undefined, database);
    const state = await recovered.object.fetch(
      new Request(`https://progress-stats/state?markerIndexHash=${markerIndexHash}`),
    );
    expect(state.status).toBe(200);
    const restored = (await state.json()) as {
      counts: string;
      totalSyncedUsers: number;
      sampleSize: number;
    };
    expect(restored).toMatchObject({ totalSyncedUsers: 1, sampleSize: 1 });
    expect([...parseStatsCountsBase64(restored.counts, 2)]).toEqual([1, 0]);
    expect(
      database.sqlite
        .prepare(
          "SELECT marker_index_hash, point_count, total_synced_users FROM progress_stats_snapshots",
        )
        .all(),
    ).toEqual([{ marker_index_hash: markerIndexHash, point_count: 2, total_synced_users: 1 }]);
  });

  it("leaves a failed stats event retryable when its storage transaction is rejected", async () => {
    const storage = new ProgressTestStorage();
    storage.failNextTransaction = true;
    const { object } = createStatsDo(storage);
    expect((await object.fetch(statsEventRequest())).status).toBe(500);
    expect(await storage.get("stats:snapshot:v2")).toBeUndefined();
    expect((await object.fetch(statsEventRequest())).status).toBe(200);
    const snapshot = await storage.get<{ counts: string }>("stats:snapshot:v2");
    expect([...parseStatsCountsBase64(snapshot?.counts ?? "", 2)]).toEqual([1, 0]);
  });

  it("replaces a stale DO snapshot with a newer authoritative D1 rebuild", async () => {
    const storage = new ProgressTestStorage();
    await storage.put("stats:snapshot:v2", {
      markerIndexHash,
      pointCount: 2,
      totalSyncedUsers: 7,
      counts: buildStatsCountsBase64(new Uint32Array([1, 0])),
      updatedAt: 100,
    });
    await storage.put("stats:d1:dirty:v2", true);
    const database = databaseForTest();
    database.sqlite
      .prepare(`INSERT INTO progress_stats_snapshots
      (marker_index_hash, point_count, total_synced_users, counts, updated_at, snapshot_version)
      VALUES (?, 2, 687, ?, 200, 2)`)
      .run(markerIndexHash, buildStatsCountsBase64(new Uint32Array([300, 20])));
    const { object } = createStatsDo(storage, database);

    const response = await object.fetch(
      new Request(`https://progress-stats/state?markerIndexHash=${markerIndexHash}`),
    );
    expect(await response.json()).toMatchObject({ totalSyncedUsers: 687, sampleSize: 687 });
    const stored = await storage.get<{ counts: string; totalSyncedUsers: number }>(
      "stats:snapshot:v2",
    );
    expect(stored?.totalSyncedUsers).toBe(687);
    expect([...parseStatsCountsBase64(stored?.counts ?? "", 2)]).toEqual([300, 20]);
    expect(await storage.get("stats:d1:dirty:v2")).toBeUndefined();
  });
});
