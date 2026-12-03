import { describe, expect, it } from "vitest";

import type { Bindings } from "@/types/app";

import {
  deleteLocatorCaches,
  getLocatorCache,
  getPositionCacheKey,
  readPositionCache,
  writePositionCache,
} from "./cache";

const position = { pos: { x: 1, y: 2, z: 3 }, isOnline: true, mapId: "map", levelId: "level" };
const env = () => ({ DB: {}, ENDFIELD_CREDENTIAL_SECRET: "test-secret" }) as Bindings;
describe("completed locator caches", () => {
  it("keeps delimiter-bearing identities and multiple versions separate during invalidation", () => {
    const bindings = env();
    const uid = 'owner:"\\';
    const otherUid = `${uid}:skland:1:operator`;
    const selection = {
      provider: "skland",
      server_id: 1,
      role_id: "operator:skport:2:role",
      binding_version: 1,
    } as const;
    const original = getPositionCacheKey(uid, selection);
    const rebound = getPositionCacheKey(uid, { ...selection, binding_version: 3 });
    const otherOwner = getPositionCacheKey(otherUid, {
      provider: "skport",
      server_id: 2,
      role_id: "role",
      binding_version: 1,
    });
    writePositionCache(bindings, original, { data: position, refreshedAt: 10 });
    writePositionCache(bindings, rebound, { data: position, refreshedAt: 20 });
    writePositionCache(bindings, otherOwner, { data: position, refreshedAt: 30 });
    expect(readPositionCache(bindings, original)?.refreshedAt).toBe(10);
    expect(readPositionCache(bindings, rebound)?.refreshedAt).toBe(20);
    deleteLocatorCaches(bindings, uid);
    expect(readPositionCache(bindings, original)).toBeUndefined();
    expect(readPositionCache(bindings, rebound)).toBeUndefined();
    expect(readPositionCache(bindings, otherOwner)?.refreshedAt).toBe(30);
  });

  it("isolates completed values by database, secret and upstream configuration", () => {
    const first = env();
    const second = env();
    writePositionCache(first, "user:role", { data: position, refreshedAt: 0 });
    expect(readPositionCache(second, "user:role")).toBeUndefined();
    expect(readPositionCache(first, "user:role")).toBeDefined();
    first.ENDFIELD_WS_BASE_URL = "https://other.example";
    expect(readPositionCache(first, "user:role")).toBeUndefined();
    writePositionCache(first, "user:role", { data: position, refreshedAt: 0 });
    first.ENDFIELD_CREDENTIAL_SECRET = "rotated-secret";
    expect(readPositionCache(first, "user:role")).toBeUndefined();
  });

  it("bounds retained completed entries without extending their freshness window", () => {
    const bindings = env();
    for (let index = 0; index < 1001; index++) {
      writePositionCache(bindings, String(index), { data: position, refreshedAt: 0 });
    }
    expect(getLocatorCache(bindings).positions.size).toBe(1000);
    expect(readPositionCache(bindings, "0")).toBeUndefined();
    expect(readPositionCache(bindings, "1000")?.refreshedAt).toBe(0);
  });
});
