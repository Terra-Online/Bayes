import { afterEach, expect, it, vi } from "vitest";

import { encryptSecret } from "@/lib/crypto";
import type { Bindings } from "@/types/app";

import {
  issueLocatorSocketTicket,
  verifyLocatorSocketTicket,
  type LocatorSocketTicketClaims,
} from "./ticket";

const claims: LocatorSocketTicketClaims = {
  uid: "owner",
  provider: "skport",
  serverId: 12,
  roleId: "operator:12",
  bindingVersion: 49,
};
const serviceSecret = "first-locator-service-secret-at-least-32-characters";
const replacementSecret = "replacement-locator-service-secret-at-least-32-characters";
const env = () => ({ DB: {}, SERVICE_ID_HMAC_SECRET: serviceSecret }) as Bindings;

afterEach(() => vi.restoreAllMocks());

it("roundtrips the full binding selection in distinct v2 tickets", async () => {
  const bindings = env();
  const ticket = await issueLocatorSocketTicket(bindings, claims);
  const laterTicket = await issueLocatorSocketTicket(bindings, { ...claims, bindingVersion: 50 });
  expect(ticket).toMatch(/^v2\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
  expect(ticket.split(".")[1]).not.toBe(laterTicket.split(".")[1]);
  await expect(verifyLocatorSocketTicket(bindings, ticket)).resolves.toEqual(claims);
  await expect(verifyLocatorSocketTicket(bindings, laterTicket)).resolves.toEqual({
    ...claims,
    bindingVersion: 50,
  });
});

it("rejects legacy UID-only tickets, tampering, malformed segments, and expiration", async () => {
  const bindings = env();
  const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
  const legacyTicket = await encryptSecret(
    JSON.stringify({
      v: 1,
      typ: "locator-socket",
      uid: claims.uid,
      exp: 130_000,
      nonce: "legacy-nonce",
    }),
    serviceSecret,
  );
  const ticket = await issueLocatorSocketTicket(bindings, claims);
  const [version, iv, ciphertext] = ticket.split(".");
  const changedCiphertext = (ciphertext[0] === "A" ? "B" : "A") + ciphertext.slice(1);
  for (const invalid of [
    legacyTicket,
    `v2${legacyTicket.slice(2)}`,
    `${version}.${iv}.${changedCiphertext}`,
    `${ticket}.extra`,
    `${ticket}=`,
    `v2.${iv}.${"A".repeat(4096)}`,
  ]) {
    await expect(verifyLocatorSocketTicket(bindings, invalid)).resolves.toBeNull();
  }
  clock.mockReturnValue(129_999);
  await expect(verifyLocatorSocketTicket(bindings, ticket)).resolves.toEqual(claims);
  clock.mockReturnValue(130_000);
  await expect(verifyLocatorSocketTicket(bindings, ticket)).resolves.toBeNull();
});

it("validates role, version, and timestamp claims even for authenticated ciphertext", async () => {
  const bindings = env();
  const payload = {
    ...claims,
    v: 2,
    typ: "locator-socket",
    exp: Date.now() + 60_000,
    nonce: "nonce",
  };
  for (const invalid of [
    JSON.stringify({ ...payload, provider: "other" }),
    JSON.stringify({ ...payload, roleId: "  " }),
    JSON.stringify({ ...payload, uid: "u".repeat(129) }),
    JSON.stringify({ ...payload, serverId: 0 }),
    JSON.stringify({ ...payload, bindingVersion: Number.MAX_SAFE_INTEGER + 1 }),
    JSON.stringify({ ...payload, nonce: " " }),
    JSON.stringify(payload).replace(String(payload.exp), "1e999"),
  ]) {
    const sealed = await encryptSecret(invalid, serviceSecret);
    await expect(verifyLocatorSocketTicket(bindings, `v2${sealed.slice(2)}`)).resolves.toBeNull();
  }
});

it("binds locator tickets to the configured service secret across rotation", async () => {
  const bindings = env();
  const ticket = await issueLocatorSocketTicket(bindings, claims);
  bindings.SERVICE_ID_HMAC_SECRET = replacementSecret;
  await expect(verifyLocatorSocketTicket(bindings, ticket)).resolves.toBeNull();
  bindings.SERVICE_ID_HMAC_SECRET = "  ";
  bindings.BETTER_AUTH_SECRET = ` ${serviceSecret} `;
  await expect(verifyLocatorSocketTicket(bindings, ticket)).resolves.toEqual(claims);
  bindings.SERVICE_ID_HMAC_SECRET = "too-short";
  await expect(verifyLocatorSocketTicket(bindings, ticket)).resolves.toBeNull();
});

it("shares a cold import across issue and verify, scoped to the database and crypto implementation", async () => {
  const bindings = env();
  const subtle = crypto.subtle;
  const importKey = vi.spyOn(subtle, "importKey");
  const tickets = await Promise.all([
    issueLocatorSocketTicket(bindings, claims),
    issueLocatorSocketTicket({ ...bindings, SERVICE_ID_HMAC_SECRET: ` ${serviceSecret} ` }, claims),
  ]);
  for (const ticket of tickets) {
    await expect(verifyLocatorSocketTicket(bindings, ticket)).resolves.toEqual(claims);
  }
  expect(importKey).toHaveBeenCalledTimes(1);
  expect(importKey.mock.calls[0]?.at(-1)).toEqual(["encrypt", "decrypt"]);
  await expect(verifyLocatorSocketTicket(env(), tickets[0])).resolves.toEqual(claims);
  expect(importKey).toHaveBeenCalledTimes(2);

  const alternateSubtle = {
    digest: subtle.digest.bind(subtle),
    importKey: vi.fn(subtle.importKey.bind(subtle)),
    decrypt: subtle.decrypt.bind(subtle),
  };
  vi.spyOn(crypto, "subtle", "get").mockReturnValue(alternateSubtle as unknown as SubtleCrypto);
  await expect(verifyLocatorSocketTicket(bindings, tickets[0])).resolves.toEqual(claims);
  expect(alternateSubtle.importKey).toHaveBeenCalledExactlyOnceWith(
    "raw",
    expect.any(ArrayBuffer),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
});

it("keeps the rotated key when an older import finishes late", async () => {
  const bindings = env();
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

  const oldTicket = issueLocatorSocketTicket(bindings, claims);
  await importStarted;
  bindings.SERVICE_ID_HMAC_SECRET = replacementSecret;
  const newTicket = await issueLocatorSocketTicket(bindings, claims).finally(finishImport);
  await expect(verifyLocatorSocketTicket(bindings, await oldTicket)).resolves.toBeNull();
  await expect(verifyLocatorSocketTicket(bindings, newTicket)).resolves.toEqual(claims);
  expect(importKey).toHaveBeenCalledTimes(2);
});

it("retries a failed key import and retains the successful retry", async () => {
  const bindings = env();
  const importKey = vi
    .spyOn(crypto.subtle, "importKey")
    .mockRejectedValueOnce(new Error("unavailable"));
  await expect(issueLocatorSocketTicket(bindings, claims)).rejects.toThrow("unavailable");
  const ticket = await issueLocatorSocketTicket(bindings, claims);
  await expect(verifyLocatorSocketTicket(bindings, ticket)).resolves.toEqual(claims);
  expect(importKey).toHaveBeenCalledTimes(2);
});
