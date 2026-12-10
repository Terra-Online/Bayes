import { z } from "zod";

import { sha256Hex } from "@/lib/crypto";
import { nativeStartSchema } from "@/routes/schema/auth";

const start = nativeStartSchema.extend({ appOrigin: z.url() });
const values = {
  start,
  pending: start.extend({ providerStateHash: z.hash("sha256") }),
  state: start.pick({ provider: true }),
  code: start.pick({ appOrigin: true, challenge: true }).extend({
    callbackCredential: z.string().min(1),
  }),
  apple: z.strictObject({ appOrigin: z.url(), nonceHex: z.hash("sha256"), issuedAt: z.number() }),
};
const lifetimeSeconds = { start: 120, pending: 600, state: 600, code: 120, apple: 300 };
type Kind = keyof typeof values;
type Value<K extends Kind> = z.output<(typeof values)[K]>;
type Row = { id: string; identifier: string; value: string };

function identifier(kind: Kind, tokenHash: string) {
  return `native:${kind}:${tokenHash}`;
}

async function prune(db: D1Database) {
  await db
    .prepare(`DELETE FROM auth_verifications WHERE id IN (
    SELECT id FROM auth_verifications
    WHERE identifier GLOB 'native:*' AND expiresAt <= ?1 LIMIT 32
  )`)
    .bind(new Date().toISOString())
    .run();
}

export async function storeVerification<K extends Kind>(
  db: D1Database,
  kind: K,
  token: string,
  data: Value<K>,
): Promise<string> {
  const tokenHash = await sha256Hex(token);
  await prune(db);
  const { statement, expiresAt } = prepareVerificationInsert(db, kind, tokenHash, data, Date.now());
  await statement.run();
  return expiresAt;
}

export async function storePendingOAuth(
  db: D1Database,
  pending: string,
  providerState: string,
  data: Value<"start">,
): Promise<void> {
  const [pendingHash, providerStateHash] = await Promise.all([
    sha256Hex(pending),
    sha256Hex(providerState),
  ]);
  await prune(db);
  const now = Date.now();
  // The state marker remains after the pending row is claimed or rotated.
  await db.batch([
    prepareVerificationInsert(db, "pending", pendingHash, { ...data, providerStateHash }, now)
      .statement,
    prepareVerificationInsert(db, "state", providerStateHash, { provider: data.provider }, now)
      .statement,
  ]);
}

function prepareVerificationInsert<K extends Kind>(
  db: D1Database,
  kind: K,
  tokenHash: string,
  data: Value<K>,
  now: number,
) {
  const expiresAt = new Date(now + lifetimeSeconds[kind] * 1000).toISOString();
  const statement = db
    .prepare(`INSERT INTO auth_verifications (id, identifier, value, expiresAt, createdAt, updatedAt)
    VALUES (?1, ?2, ?3, ?4, ?5, ?5)`)
    .bind(
      crypto.randomUUID(),
      identifier(kind, tokenHash),
      JSON.stringify(data),
      expiresAt,
      new Date(now).toISOString(),
    );
  return { statement, expiresAt };
}

export async function readVerification<K extends Kind>(
  db: D1Database,
  kind: K,
  token: string,
): Promise<{ row: Row; data: Value<K> } | null> {
  const key = identifier(kind, await sha256Hex(token));
  const row = await db
    .prepare(`SELECT id, identifier, value FROM auth_verifications
    WHERE identifier = ?1 AND expiresAt > ?2`)
    .bind(key, new Date().toISOString())
    .first<Row>();
  if (!row) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(row.value);
  } catch {
    return null;
  }
  const parsed = values[kind].safeParse(value);
  return parsed.success ? { row, data: parsed.data as Value<K> } : null;
}

export async function claimVerification(db: D1Database, row: Row): Promise<boolean> {
  await prune(db);
  return Boolean(
    await db
      .prepare(`DELETE FROM auth_verifications
    WHERE id = ?1 AND identifier = ?2 AND value = ?3 AND expiresAt > ?4 RETURNING id`)
      .bind(row.id, row.identifier, row.value, new Date().toISOString())
      .first(),
  );
}

export async function rotatePendingToCode(
  db: D1Database,
  row: Row,
  code: string,
  data: Value<"code">,
): Promise<boolean> {
  const key = identifier("code", await sha256Hex(code));
  await prune(db);
  const now = Date.now();
  return Boolean(
    await db
      .prepare(`UPDATE auth_verifications
    SET identifier = ?5, value = ?6, expiresAt = ?7, updatedAt = ?4
    WHERE id = ?1 AND identifier = ?2 AND value = ?3 AND expiresAt > ?4 RETURNING id`)
      .bind(
        row.id,
        row.identifier,
        row.value,
        new Date(now).toISOString(),
        key,
        JSON.stringify(data),
        new Date(now + lifetimeSeconds.code * 1000).toISOString(),
      )
      .first(),
  );
}
