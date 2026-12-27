import { Buffer } from "node:buffer";

import type { Bindings } from "@/types/app";

type ServiceIdentityBindings = Pick<
  Bindings,
  "SERVICE_ID_HMAC_SECRET" | "BETTER_AUTH_SECRET" | "ENDFIELD_CREDENTIAL_SECRET"
>;

const encoder = new TextEncoder();
// Import once per active service secret. No in-flight operation or signed
// identifier (which may depend on an IP, user or flow) crosses requests.
let lastKey: { subtle: SubtleCrypto; secret: string; key: CryptoKey } | undefined;
let generation = 0;

function resolveServiceHmacSecret(env: ServiceIdentityBindings): string {
  const secret = (
    env.SERVICE_ID_HMAC_SECRET ??
    env.BETTER_AUTH_SECRET ??
    env.ENDFIELD_CREDENTIAL_SECRET ??
    ""
  ).trim();

  return secret.length >= 16 ? secret : "oem-backend-local-service-id-secret";
}

export async function hmacServiceIdentifier(
  env: ServiceIdentityBindings,
  namespace: string,
  value: string,
): Promise<string> {
  const subtle = crypto.subtle;
  const secret = resolveServiceHmacSecret(env);
  const current = ++generation;
  let key = lastKey?.subtle === subtle && lastKey.secret === secret ? lastKey.key : undefined;
  if (!key) {
    key = await subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    if (generation === current) {
      lastKey = { subtle, secret, key };
    }
  }
  const signature = await subtle.sign("HMAC", key, encoder.encode(`${namespace}:${value}`));
  return Buffer.from(signature).toString("base64url");
}
