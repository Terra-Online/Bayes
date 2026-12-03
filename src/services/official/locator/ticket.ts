import type { EndfieldProvider } from "@/services/official/contract/provider";
import type { Bindings } from "@/types/app";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const LOCATOR_SOCKET_TICKET_TTL_MS = 2 * 60 * 1_000;
const LOCATOR_SOCKET_TICKET_VERSION = 2;
const base64UrlSegment = /^[A-Za-z0-9_-]+$/;

export type LocatorSocketTicketClaims = {
  uid: string;
  provider: EndfieldProvider;
  serverId: number;
  roleId: string;
  bindingVersion: number;
  heatmapVeto?: true;
};

type LocatorSocketTicketPayload = LocatorSocketTicketClaims & {
  v: 2;
  typ: "locator-socket";
  exp: number;
  nonce: string;
};

type TicketKeySlot = { secret: string; subtle: SubtleCrypto; key: Promise<CryptoKey> };
const ticketKeys = new WeakMap<D1Database, TicketKeySlot>();

function resolveTicketSecret(env: Bindings): string {
  const secret = env.SERVICE_ID_HMAC_SECRET?.trim() || env.BETTER_AUTH_SECRET?.trim() || "";
  if (secret.length < 16) {
    throw new Error("A locator ticket secret is not configured.");
  }
  return secret;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function getTicketKey(env: Bindings, subtle: SubtleCrypto): Promise<CryptoKey> {
  const secret = resolveTicketSecret(env);
  const db = env.DB;
  const cached = ticketKeys.get(db);
  if (cached?.secret === secret && cached.subtle === subtle) {
    return cached.key;
  }

  const key = subtle
    .digest("SHA-256", encoder.encode(secret))
    .then((digest) => subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]));
  const slot = { secret, subtle, key };
  // Reserve the slot before awaiting so concurrent requests share the import.
  // Completion of a superseded import never replaces a more recent slot.
  ticketKeys.set(db, slot);
  try {
    return await key;
  } catch (error) {
    if (ticketKeys.get(db) === slot) {
      ticketKeys.delete(db);
    }
    throw error;
  }
}

export async function issueLocatorSocketTicket(
  env: Bindings,
  target: LocatorSocketTicketClaims,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const { uid, provider, serverId, roleId, bindingVersion, heatmapVeto } = target;
  const payload: LocatorSocketTicketPayload = {
    v: LOCATOR_SOCKET_TICKET_VERSION,
    typ: "locator-socket",
    uid,
    provider,
    serverId,
    roleId,
    bindingVersion,
    heatmapVeto,
    exp: Date.now() + LOCATOR_SOCKET_TICKET_TTL_MS,
    nonce: crypto.randomUUID(),
  };
  const subtle = crypto.subtle;
  const key = await getTicketKey(env, subtle);
  const ciphertext = await subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(JSON.stringify(payload)),
  );
  return `v${LOCATOR_SOCKET_TICKET_VERSION}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`;
}

function isTrimmedIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 128 && value === value.trim()
  );
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export async function verifyLocatorSocketTicket(
  env: Bindings,
  ticket: string,
): Promise<LocatorSocketTicketClaims | null> {
  if (ticket.length > 4_096) {
    return null;
  }
  const segments = ticket.split(".");
  const [version, encodedIv, encodedCiphertext] = segments;
  if (
    segments.length !== 3 ||
    version !== `v${LOCATOR_SOCKET_TICKET_VERSION}` ||
    !encodedIv ||
    !encodedCiphertext ||
    !base64UrlSegment.test(encodedIv) ||
    !base64UrlSegment.test(encodedCiphertext)
  ) {
    return null;
  }
  try {
    const iv = fromBase64Url(encodedIv);
    const ciphertext = fromBase64Url(encodedCiphertext);
    if (iv.length !== 12 || toBase64Url(ciphertext) !== encodedCiphertext) {
      return null;
    }

    const subtle = crypto.subtle;
    const key = await getTicketKey(env, subtle);
    const plaintext = await subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    const payload = JSON.parse(
      decoder.decode(plaintext),
    ) as Partial<LocatorSocketTicketPayload> | null;
    if (
      !payload ||
      payload.v !== LOCATOR_SOCKET_TICKET_VERSION ||
      payload.typ !== "locator-socket" ||
      !isTrimmedIdentifier(payload.uid) ||
      (payload.provider !== "skland" && payload.provider !== "skport") ||
      !isPositiveSafeInteger(payload.serverId) ||
      !isTrimmedIdentifier(payload.roleId) ||
      !isPositiveSafeInteger(payload.bindingVersion) ||
      (payload.heatmapVeto !== undefined && payload.heatmapVeto !== true) ||
      typeof payload.exp !== "number" ||
      !Number.isFinite(payload.exp) ||
      payload.exp <= Date.now() ||
      !isTrimmedIdentifier(payload.nonce)
    ) {
      return null;
    }
    const { uid, provider, serverId, roleId, bindingVersion, heatmapVeto } = payload;
    return { uid, provider, serverId, roleId, bindingVersion, ...(heatmapVeto && { heatmapVeto }) };
  } catch {
    return null;
  }
}
