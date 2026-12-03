const encoder = new TextEncoder();
const decoder = new TextDecoder();

type SecretAesKeySlot = {
  generation: number;
  completed?: { secret: string; key: CryptoKey };
};

const secretAesKeySlots = new WeakMap<SubtleCrypto, SecretAesKeySlot>();

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  return fromBase64(padded);
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function createToken(size = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  return toBase64Url(bytes);
}

export async function getSecretAesKey(secret: string): Promise<CryptoKey> {
  const subtle = crypto.subtle;
  let slot = secretAesKeySlots.get(subtle);
  if (!slot) {
    slot = { generation: 0 };
    secretAesKeySlots.set(subtle, slot);
  }

  // Even a cache hit supersedes an in-flight import for a different secret.
  const generation = ++slot.generation;
  if (slot.completed?.secret === secret) {
    return slot.completed.key;
  }

  const material = await subtle.digest("SHA-256", encoder.encode(secret));
  const key = await subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
  if (slot.generation === generation) {
    slot.completed = { secret, key };
  }
  return key;
}

export async function encryptSecret(value: string, secret: string): Promise<string> {
  return encryptSecretWithKey(value, await getSecretAesKey(secret));
}

export async function decryptSecret(value: string, secret: string): Promise<string> {
  return decryptSecretWithKey(value, await getSecretAesKey(secret));
}

export async function encryptSecretWithKey(value: string, key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as unknown as BufferSource },
    key,
    encoder.encode(value),
  );

  return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(encrypted))}`;
}

export async function decryptSecretWithKey(value: string, key: CryptoKey): Promise<string> {
  const [version, ivRaw, encryptedRaw] = value.split(".");
  if (version !== "v1" || !ivRaw || !encryptedRaw) {
    throw new Error("INVALID_ENCRYPTED_SECRET");
  }

  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(ivRaw) as unknown as BufferSource },
    key,
    fromBase64Url(encryptedRaw) as unknown as BufferSource,
  );

  return decoder.decode(decrypted);
}

export async function sha256Hex(value: string | ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    typeof value === "string" ? encoder.encode(value) : value,
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
