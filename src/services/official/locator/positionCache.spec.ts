import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DecryptedBinding } from "@/services/official/auth/types";
import { createSigningKeyScope } from "@/services/official/client/signature";
import {
  deleteLocatorCaches,
  getPositionCacheKey,
  readPositionCache,
} from "@/services/official/locator/cache";
import type { Bindings } from "@/types/app";

import { createPositionRefreshScope, refreshPositionCache } from "./positionCache";

const upstream = vi.hoisted(() => vi.fn());
vi.mock("@/services/official/client/positionSocket", () => ({ getEndfieldPosition: upstream }));
const binding = {
  binding: { provider: "skland", role_id: "role", server_id: 1, binding_version: 1 },
  cred: "cred",
  token: "token",
} as DecryptedBinding;
const position = { pos: { x: 1, y: 2, z: 3 }, isOnline: true, mapId: "map", levelId: "level" };
const env = () => ({ DB: {}, ENDFIELD_CREDENTIAL_SECRET: "test-secret" }) as Bindings;
const key = getPositionCacheKey("user", binding.binding);

describe("request-owned position refreshes", () => {
  beforeEach(() => upstream.mockReset().mockResolvedValue(position));

  it("deduplicates inside a request while independent requests can finish separately", async () => {
    const bindings = env();
    let release!: (data: typeof position) => void;
    upstream.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const firstScope = createPositionRefreshScope(bindings);
    const first = refreshPositionCache(firstScope, key, binding);
    const duplicate = refreshPositionCache(firstScope, key, binding);
    await expect(
      refreshPositionCache(createPositionRefreshScope(bindings), key, binding),
    ).resolves.toMatchObject({ data: position });
    expect(upstream).toHaveBeenCalledTimes(2);
    release(position);
    const entries = await Promise.all([first, duplicate]);
    expect(entries[0]).toBe(entries[1]);
  });

  it("does not refill an invalidated cache from an older request", async () => {
    const bindings = env();
    let release!: (data: typeof position) => void;
    upstream.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const first = refreshPositionCache(createPositionRefreshScope(bindings), key, binding);
    deleteLocatorCaches(bindings, "user");
    release(position);
    await first;
    expect(readPositionCache(bindings, key)).toBeUndefined();
  });

  it("passes foreground controls to the upstream and releases a failed attempt for retry", async () => {
    const scope = createPositionRefreshScope(env());
    const signal = new AbortController().signal;
    const signingKeys = createSigningKeyScope();
    const timing = { onHttpAttempt: vi.fn(), onSocketAttempt: vi.fn() };
    upstream.mockRejectedValueOnce(new Error("upstream unavailable"));
    await expect(
      refreshPositionCache(scope, key, binding, { signal, signingKeys, timing }),
    ).rejects.toThrow("upstream unavailable");
    await expect(
      refreshPositionCache(scope, key, binding, { signal, signingKeys, timing }),
    ).resolves.toMatchObject({ data: position });
    expect(upstream).toHaveBeenCalledTimes(2);
    for (const [request] of upstream.mock.calls) {
      expect(request.signal).toBe(signal);
      expect(request.signingKeys).toBe(signingKeys);
      expect(request.timing).toBe(timing);
    }
  });
});
