import { createHash } from "node:crypto";

const textEncoder = new TextEncoder();

export type SigningKeyScope = {
  secret?: string;
  subtle?: SubtleCrypto;
  key?: CryptoKey;
  pending?: { secret: string; subtle: SubtleCrypto; promise: Promise<CryptoKey> };
};

export function createSigningKeyScope(): SigningKeyScope {
  return {};
}

export function getEndfieldTimestamp(): string {
  return String(Math.floor((Date.now() - 2_000) / 1000));
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function importSigningKey(subtle: SubtleCrypto, secret: string): Promise<CryptoKey> {
  return subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"],
  );
}

async function getSigningKey(
  subtle: SubtleCrypto,
  secret: string,
  keys?: SigningKeyScope,
): Promise<CryptoKey> {
  if (!keys) {
    return importSigningKey(subtle, secret);
  }
  if (keys.secret === secret && keys.subtle === subtle && keys.key) {
    return keys.key;
  }
  if (keys.pending?.secret === secret && keys.pending.subtle === subtle) {
    return keys.pending.promise;
  }

  keys.secret = secret;
  keys.subtle = subtle;
  keys.key = undefined;
  const pending = { secret, subtle, promise: importSigningKey(subtle, secret) };
  keys.pending = pending;
  try {
    const key = await pending.promise;
    if (keys.pending === pending) {
      keys.key = key;
    }
    return key;
  } finally {
    if (keys.pending === pending) {
      keys.pending = undefined;
    }
  }
}

export async function hmacSha256Hex(
  message: string,
  secret: string,
  keys?: SigningKeyScope,
): Promise<string> {
  const subtle = crypto.subtle;
  const key = await getSigningKey(subtle, secret, keys);
  const signature = await subtle.sign("HMAC", key, textEncoder.encode(message));
  return toHex(new Uint8Array(signature));
}

export async function getSignature(
  path: string,
  timestamp: string,
  token: string,
  body = "",
  deviceId = "",
  keys?: SigningKeyScope,
): Promise<string> {
  const dId = deviceId ? `B${deviceId}` : "";
  const headerJson = JSON.stringify({
    platform: "3",
    timestamp,
    dId,
    vName: "1.0.0",
  });

  const hmacHex = await hmacSha256Hex(path + body + timestamp + headerJson, token, keys);
  return createHash("md5").update(hmacHex).digest("hex");
}

export function createDeviceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function createMessageId(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes)
    .map((byte) => alphabet[byte % alphabet.length])
    .join("");
}
