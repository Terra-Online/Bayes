import { afterEach, expect, it, vi } from "vitest";

import { createSigningKeyScope, getSignature, hmacSha256Hex } from "./signature";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("produces identical signatures with and without an owner scope", async () => {
  const args = ["/position", "123", "same token", '{"roleId":"test"}', "device"] as const;
  const importKey = vi.spyOn(crypto.subtle, "importKey");
  const expected = await getSignature(...args);
  await expect(getSignature(...args, createSigningKeyScope())).resolves.toBe(expected);
  await expect(getSignature(...args)).resolves.toBe(expected);
  expect(importKey).toHaveBeenCalledTimes(3);
});

it("coalesces simultaneous imports and reuses the key across an owner's requests", async () => {
  const importKey = vi.spyOn(crypto.subtle, "importKey");
  const scope = createSigningKeyScope();
  const [position, token] = await Promise.all([
    getSignature("/position", "123", "owner token", "", "", scope),
    getSignature("/token", "123", "owner token", "", "", scope),
  ]);
  expect(position).not.toBe(token);
  await expect(getSignature("/position", "123", "owner token", "", "", scope)).resolves.toBe(
    position,
  );
  expect(importKey).toHaveBeenCalledTimes(1);
  expect(scope.pending).toBeUndefined();
});

it("replaces the signing key on token rotation even when the previous import finishes last", async () => {
  const importHmacKey = crypto.subtle.importKey.bind(crypto.subtle);
  let finishImport!: () => void;
  const releaseImport = new Promise<void>((resolve) => {
    finishImport = resolve;
  });
  const importKey = vi.spyOn(crypto.subtle, "importKey").mockImplementationOnce(async (...args) => {
    await releaseImport;
    return importHmacKey(...args);
  });
  const scope = createSigningKeyScope();

  const older = hmacSha256Hex("message", "rotating token", scope);
  const newer = await hmacSha256Hex("message", "rotating token ", scope);
  finishImport();
  expect(await older).not.toBe(newer);
  await expect(hmacSha256Hex("message", "rotating token ", scope)).resolves.toBe(newer);
  expect(importKey).toHaveBeenCalledTimes(2);
});

it("imports a new signing key when a scope is used with a different SubtleCrypto", async () => {
  const scope = createSigningKeyScope();
  const expected = await hmacSha256Hex("message", "context token", scope);
  const subtle = {
    importKey: vi.fn(crypto.subtle.importKey.bind(crypto.subtle)),
    sign: crypto.subtle.sign.bind(crypto.subtle),
  };
  vi.stubGlobal("crypto", { subtle });

  await expect(hmacSha256Hex("message", "context token", scope)).resolves.toBe(expected);
  expect(subtle.importKey).toHaveBeenCalledOnce();
});

it("clears a failed shared import and lets the same scope retry", async () => {
  const error = new Error("signing key import failed");
  const importKey = vi.spyOn(crypto.subtle, "importKey").mockRejectedValueOnce(error);
  const scope = createSigningKeyScope();
  const results = await Promise.allSettled([
    hmacSha256Hex("message", "retry token", scope),
    hmacSha256Hex("other message", "retry token", scope),
  ]);
  expect(results).toEqual([
    { status: "rejected", reason: error },
    { status: "rejected", reason: error },
  ]);
  expect(importKey).toHaveBeenCalledTimes(1);
  expect(scope.pending).toBeUndefined();

  const signature = await hmacSha256Hex("message", "retry token", scope);
  await expect(hmacSha256Hex("message", "retry token", scope)).resolves.toBe(signature);
  expect(importKey).toHaveBeenCalledTimes(2);
});
