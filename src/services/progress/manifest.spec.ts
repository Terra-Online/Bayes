import { expect, it, vi } from "vitest";

import { sha256Hex } from "@/lib/crypto";
import { createMockBindings } from "@/test/bindings";
import { createTestDatabase } from "@/test/database/createTestDatabase";

import {
  archiveIdsFromBitmap,
  buildCanonicalArchiveManifest,
  normalizeArchiveManifestPayload,
  saveArchiveProgressManifest,
} from "./archiveManifest";
import {
  buildCanonicalMarkerManifest,
  normalizeManifestPayload,
  pointIdsFromBitmap,
  saveProgressManifest,
} from "./manifest";

it.each(["map", "archive"])(
  "registers a %s manifest durably and only rewrites missing or different cached content",
  async (kind) => {
    const db = createTestDatabase();
    try {
      const env = createMockBindings({ DB: db.db }).bindings;
      let cached: string | null = null;
      const get = vi.fn(async () => cached);
      const put = vi.fn(async (_key: string, text: string) => {
        cached = text;
      });
      env.OEM_KV = { get, put } as unknown as KVNamespace;
      const ids = ["one", "two"];
      const map = await normalizeManifestPayload({
        markerIndexHash: await sha256Hex(buildCanonicalMarkerManifest(ids)),
        pointIds: ids,
      });
      const archive = await normalizeArchiveManifestPayload({
        archiveIndexHash: await sha256Hex(buildCanonicalArchiveManifest(ids)),
        archiveIds: ids,
      });
      const save = () =>
        kind === "map" ? saveProgressManifest(env, map) : saveArchiveProgressManifest(env, archive);
      await save();
      expect(get).not.toHaveBeenCalled();
      expect(put).toHaveBeenCalledOnce();
      const registered = cached;
      expect(registered).toContain(JSON.stringify(ids));
      await save();
      expect(put).toHaveBeenCalledOnce();
      expect(get).toHaveBeenCalledWith(put.mock.calls[0]![0]);
      expect(db.queries.at(-1)?.changes).toBe(0);
      for (cached of [null, "{}", "not json"]) {
        await save();
        expect(cached).toBe(registered);
      }
      get.mockRejectedValueOnce(new Error("read unavailable"));
      put.mockRejectedValueOnce(new Error("write unavailable"));
      await expect(save()).resolves.toBeUndefined();
      expect(put).toHaveBeenCalledTimes(5);
      db.hooks.beforeQuery = () => {
        throw new Error("D1 unavailable");
      };
      await expect(save()).rejects.toThrow("D1 unavailable");
      expect(put).toHaveBeenCalledTimes(5);
    } finally {
      db.close();
    }
  },
);

it("binds a map fingerprint to point order so bitmap positions cannot be reinterpreted", async () => {
  const pointIds = ["p1", "p2"];
  const markerIndexHash = await sha256Hex(buildCanonicalMarkerManifest(pointIds));
  const manifest = await normalizeManifestPayload({ markerIndexHash, pointIds });
  expect([...manifest.indexById]).toEqual([
    ["p1", 0],
    ["p2", 1],
  ]);
  await expect(
    normalizeManifestPayload({ markerIndexHash, pointIds: ["p2", "p1"] }),
  ).rejects.toMatchObject({ status: 422, code: "PROGRESS_MANIFEST_HASH_MISMATCH" });
});

it("decodes both manifest kinds in order across empty bytes and ignores padding and missing bytes", async () => {
  const pointIds = Array.from({ length: 19 }, (_, i) => "id" + i);
  const markerIndexHash = await sha256Hex(buildCanonicalMarkerManifest(pointIds));
  const manifest = await normalizeManifestPayload({ markerIndexHash, pointIds });
  const archive = {
    archiveIndexHash: markerIndexHash,
    formatVersion: 1,
    bitsPerArchive: 1,
    archiveCount: pointIds.length,
    archiveIds: pointIds,
    indexById: manifest.indexById,
  };
  const bytes = Uint8Array.of(0x85, 0, 0xfd, 0xff);
  const expected = ["id0", "id2", "id7", "id16", "id18"];
  expect(pointIdsFromBitmap(bytes, manifest)).toEqual(expected);
  expect(archiveIdsFromBitmap(bytes, archive)).toEqual(expected);
  expect(pointIdsFromBitmap(bytes.subarray(0, 1), manifest)).toEqual(["id0", "id2", "id7"]);
  expect(archiveIdsFromBitmap(Uint8Array.of(255, 255, 255), archive)).toEqual(pointIds);
});
