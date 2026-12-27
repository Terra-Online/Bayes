import { afterEach, expect, it, vi } from "vitest";

import {
  createToken,
  decryptSecret,
  decryptSecretWithKey,
  encryptSecret,
  encryptSecretWithKey,
  getSecretAesKey,
  sha256Hex,
} from "./crypto";

afterEach(() => vi.restoreAllMocks());

it("preserves unpadded URL-safe tokens for each input length", () => {
  const random = vi.spyOn(crypto, "getRandomValues");
  for (const size of [1, 2, 3, 12, 32]) {
    const token = createToken(size);
    const bytes = random.mock.results.at(-1)!.value as Uint8Array;
    expect(bytes.length).toBe(size);
    const encoded = btoa(String.fromCharCode(...bytes));
    expect(token).toBe(encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""));
  }
});

it("keeps fixed-width lowercase SHA-256 hex across UTF-8 and binary inputs", async () => {
  await expect(sha256Hex("地图 🗺️ / Endfield")).resolves.toBe(
    "af0cf67d99f5a1fa113af640f9b103e660daeb430c389b86d1ee9c5010aafc27",
  );
  await expect(sha256Hex(Uint8Array.of(0, 3, 55, 255, 0, 1).buffer)).resolves.toBe(
    "cb051f6a13bced060af11e6a2ac5337b6e6e903ba57574d932518d9142b9e4ed",
  );
});

it("reuses a completed AES key for the exact secret and replaces it on whitespace rotation", async () => {
  const importKey = vi.spyOn(crypto.subtle, "importKey");
  const original = await getSecretAesKey("rotation secret");
  expect(await getSecretAesKey("rotation secret")).toBe(original);
  expect(importKey).toHaveBeenCalledTimes(1);

  const rotated = await getSecretAesKey("rotation secret ");
  expect(rotated).not.toBe(original);
  expect(await getSecretAesKey("rotation secret ")).toBe(rotated);
  expect(importKey).toHaveBeenCalledTimes(2);

  expect(await getSecretAesKey("rotation secret")).not.toBe(original);
  expect(importKey).toHaveBeenCalledTimes(3);
  expect(rotated.extractable).toBe(false);
  expect(rotated.usages).toEqual(["encrypt", "decrypt"]);
});

it("keeps the rotated AES key when an older import finishes late", async () => {
  const importAesKey = crypto.subtle.importKey.bind(crypto.subtle);
  let startImport!: () => void;
  let finishImport!: () => void;
  const importStarted = new Promise<void>((resolve) => {
    startImport = resolve;
  });
  const releaseImport = new Promise<void>((resolve) => {
    finishImport = resolve;
  });
  const importKey = vi.spyOn(crypto.subtle, "importKey").mockImplementationOnce(async (...args) => {
    startImport();
    await releaseImport;
    return importAesKey(...args);
  });

  const older = getSecretAesKey("older secret");
  await importStarted;
  const newer = await getSecretAesKey("newer secret");
  finishImport();
  expect(await older).not.toBe(newer);
  expect(await getSecretAesKey("newer secret")).toBe(newer);
  expect(importKey).toHaveBeenCalledTimes(2);
});

it("retries a failed AES key import and caches the successful retry", async () => {
  const error = new Error("import unavailable");
  const importKey = vi.spyOn(crypto.subtle, "importKey").mockRejectedValueOnce(error);
  await expect(getSecretAesKey("retried secret")).rejects.toBe(error);
  const key = await getSecretAesKey("retried secret");
  expect(await getSecretAesKey("retried secret")).toBe(key);
  expect(importKey).toHaveBeenCalledTimes(2);
});

it("reads existing v1 ciphertext and roundtrips through both encryption APIs with fresh IVs", async () => {
  const secret = "compatibility secret";
  const plaintext = "Endfield credentials · 凭据";
  const existing =
    "v1.AAECAwQFBgcICQoL.juQqm-FHj5eFYjDO_g1mynlRZDffYEE-JU1uMXAZbPK2-QDMfe22H9H9ZZBXuQ";
  const key = await getSecretAesKey(secret);
  await expect(decryptSecret(existing, secret)).resolves.toBe(plaintext);
  await expect(decryptSecretWithKey(existing, key)).resolves.toBe(plaintext);

  const fromSecret = await encryptSecret(plaintext, secret);
  const fromKey = await encryptSecretWithKey(plaintext, key);
  expect(fromSecret).toMatch(/^v1\.[\w-]{16}\.[\w-]+$/);
  expect(fromKey).toMatch(/^v1\.[\w-]{16}\.[\w-]+$/);
  expect(fromKey.split(".")[1]).not.toBe(fromSecret.split(".")[1]);
  await expect(decryptSecretWithKey(fromSecret, key)).resolves.toBe(plaintext);
  await expect(decryptSecret(fromKey, secret)).resolves.toBe(plaintext);
});

it("rejects decryption with a different secret", async () => {
  const ciphertext = await encryptSecret("private value", "correct secret");
  await expect(decryptSecret(ciphertext, "correct secret ")).rejects.toThrow();
  await expect(decryptSecret(ciphertext, "correct secret")).resolves.toBe("private value");
});
