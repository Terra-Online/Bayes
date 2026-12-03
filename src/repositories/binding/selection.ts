import type { EndfieldRoleOption } from "@/services/official/client/types";
import {
  serializeEndfieldDeviceProfile,
  type EndfieldDeviceProfile,
} from "@/services/official/contract/deviceProfile";
import type { EndfieldProvider } from "@/services/official/contract/provider";

import {
  mirrorRoleDeviceProfileSql,
  pruneRolesSql,
  selectBinding,
  selectBindingRoles,
  selectBindingVersion,
  upsertRolesSql,
} from "./statements";
import type {
  BindingRoleKey,
  EndfieldBindingAccountRow,
  EndfieldBindingRoleRow,
  EndfieldBindingRow,
} from "./types";

type MatchingAccount = Pick<EndfieldBindingAccountRow, "account_id" | "official_uid">;
type AccountIdentity = {
  uid: string;
  provider: EndfieldProvider;
  officialUid?: string;
  roles: readonly Pick<EndfieldRoleOption, "serverId" | "roleId">[];
};

const matchingAccountsSql = `SELECT a.account_id, a.official_uid
FROM endfield_binding_accounts AS a
WHERE a.uid = ?1 AND a.provider = ?2 AND (
  a.official_uid = ?3 OR a.account_id IN (
    SELECT r.account_id
    FROM json_each(?4) AS role
    JOIN endfield_binding_roles AS r
      ON r.uid = ?1 AND r.provider = ?2
      AND r.server_id = role.value ->> '$.serverId' AND r.role_id = role.value ->> '$.roleId'
  )
)`;

export async function findMatchingAccounts(db: D1Database, identity: AccountIdentity) {
  const { results } = await db
    .prepare(matchingAccountsSql)
    .bind(
      identity.uid,
      identity.provider,
      identity.officialUid ?? null,
      JSON.stringify(identity.roles),
    )
    .all<MatchingAccount>();
  return results;
}

const matchingAccountGuard = `(SELECT COUNT(*) = ?6 AND COALESCE(MIN(
  account_id = ?5 AND (?3 IS NULL OR official_uid IS NULL OR official_uid = ?3)
), 1) FROM candidates)`;

export async function hasBindingFlowReceipt(
  db: D1Database,
  uid: string,
  flowKey: string,
): Promise<boolean> {
  return Boolean(
    await db
      .prepare("SELECT 1 FROM endfield_binding_flow_receipts WHERE flow_key = ?1 AND uid = ?2")
      .bind(flowKey, uid)
      .first(),
  );
}

export async function pruneExpiredBindingFlowReceipts(db: D1Database, now: number) {
  await db
    .prepare("DELETE FROM endfield_binding_flow_receipts WHERE expires_at <= ?1")
    .bind(now)
    .run();
}

type ActivationInput = Omit<AccountIdentity, "roles"> & {
  existingAccountId?: string;
  role: Pick<EndfieldRoleOption, "serverId" | "roleId">;
  roles: readonly EndfieldRoleOption[];
  catalogComplete: boolean;
  encrypted: { cred: string; token: string; accountToken?: string };
  deviceProfile?: EndfieldDeviceProfile;
  receipt?: { flowKey: string; expiresAt: number };
};

const resolveVersion = `COALESCE(
  (SELECT version FROM endfield_binding_versions WHERE uid = ?1),
  (SELECT binding_version FROM endfield_bindings WHERE uid = ?1),
  0
)`;
const incrementVersion = `ON CONFLICT(uid) DO UPDATE SET version = version + 1`;

function projectRoleSql(status: string, selection: string): string {
  return `INSERT INTO endfield_bindings
    (uid, provider, server_id, role_id, role_nickname, server_name, cred_enc, token_enc,
     account_token_enc, device_profile, account_id, binding_version, status, updated_at)
  SELECT r.uid, r.provider, r.server_id, r.role_id, r.role_nickname, r.server_name,
    a.cred_enc, a.token_enc, a.account_token_enc, a.device_profile, a.account_id, v.version,
    ${status}, CURRENT_TIMESTAMP
  FROM endfield_binding_roles AS r
  JOIN endfield_binding_accounts AS a ON a.account_id = r.account_id
  JOIN endfield_binding_versions AS v ON v.uid = r.uid
  ${selection}
  ON CONFLICT(uid) DO UPDATE SET
    provider = excluded.provider, server_id = excluded.server_id, role_id = excluded.role_id,
    role_nickname = excluded.role_nickname, server_name = excluded.server_name,
    cred_enc = excluded.cred_enc, token_enc = excluded.token_enc,
    account_token_enc = excluded.account_token_enc, device_profile = excluded.device_profile,
    account_id = excluded.account_id, binding_version = excluded.binding_version,
    status = excluded.status, updated_at = excluded.updated_at
  RETURNING *`;
}

const projectEnabledRole = projectRoleSql(
  "'enabled'",
  `WHERE r.uid = ?1 AND r.provider = ?2 AND r.server_id = ?3 AND r.role_id = ?4
     AND changes() > 0`,
);

export async function activateBinding(
  db: D1Database,
  input: ActivationInput,
): Promise<EndfieldBindingRow | null> {
  const accountId = input.existingAccountId ?? crypto.randomUUID();
  const profile = input.deviceProfile ? serializeEndfieldDeviceProfile(input.deviceProfile) : null;
  const roles = JSON.stringify(input.roles);
  const matchParams = [
    input.uid,
    input.provider,
    input.officialUid ?? null,
    roles,
    accountId,
    input.existingAccountId ? 1 : 0,
  ] as const;

  const receipt = input.receipt
    ? [
        db
          .prepare(
            `WITH candidates AS (${matchingAccountsSql})
             INSERT INTO endfield_binding_flow_receipts (flow_key, uid, expires_at)
             SELECT ?7, ?1, ?8 WHERE ${matchingAccountGuard}
             ON CONFLICT(flow_key) DO NOTHING`,
          )
          .bind(...matchParams, input.receipt.flowKey, input.receipt.expiresAt),
      ]
    : [];

  const statements = [
    ...receipt,
    db
      .prepare(
        `WITH candidates AS (${matchingAccountsSql})
         INSERT INTO endfield_binding_accounts
           (account_id, uid, provider, official_uid, cred_enc, token_enc, account_token_enc,
            device_profile, catalog_synced_at)
         SELECT ?5, ?1, ?2, ?3, ?7, ?8, ?9, ?10, CASE WHEN ?11 THEN CURRENT_TIMESTAMP END
         WHERE ${matchingAccountGuard} ${input.receipt ? "AND changes() > 0" : ""}
         ON CONFLICT(account_id) DO UPDATE SET
           official_uid = COALESCE(excluded.official_uid, endfield_binding_accounts.official_uid),
           cred_enc = excluded.cred_enc, token_enc = excluded.token_enc,
           account_token_enc = COALESCE(excluded.account_token_enc, endfield_binding_accounts.account_token_enc),
           device_profile = COALESCE(excluded.device_profile, endfield_binding_accounts.device_profile),
           catalog_synced_at = COALESCE(excluded.catalog_synced_at, endfield_binding_accounts.catalog_synced_at),
           needs_reauth = 0, revision = revision + 1, updated_at = CURRENT_TIMESTAMP`,
      )
      .bind(
        ...matchParams,
        input.encrypted.cred,
        input.encrypted.token,
        input.encrypted.accountToken ?? null,
        profile,
        input.catalogComplete ? 1 : 0,
      ),
    db
      .prepare(
        `INSERT INTO endfield_binding_versions (uid, version)
         SELECT ?1, ${resolveVersion} + 1 WHERE changes() > 0
         ${incrementVersion}`,
      )
      .bind(input.uid),
    db.prepare(upsertRolesSql("changes() > 0")).bind(input.uid, input.provider, accountId, roles),
  ];
  const projectionIndex = statements.length;
  statements.push(
    db
      .prepare(projectEnabledRole)
      .bind(input.uid, input.provider, input.role.serverId, input.role.roleId),
  );
  // Each successful write up to the projection touches at least one row.
  if (profile) {
    statements.push(db.prepare(mirrorRoleDeviceProfileSql).bind(input.uid));
  }
  if (input.catalogComplete) {
    statements.push(
      db.prepare(pruneRolesSql("changes() > 0")).bind(input.uid, input.provider, accountId, roles),
    );
  }

  const results = await db.batch<EndfieldBindingRow>(statements);
  return results[projectionIndex].results[0] ?? null;
}

export async function saveBinding(
  db: D1Database,
  uid: string,
  provider: EndfieldProvider,
  role: Pick<EndfieldRoleOption, "serverId" | "roleId" | "nickname" | "serverName">,
  encrypted: ActivationInput["encrypted"],
  deviceProfile?: EndfieldDeviceProfile,
): Promise<void> {
  const roles = [{ ...role, level: 0, serverType: "", isDefault: false }];
  const [account] = await findMatchingAccounts(db, { uid, provider, roles });
  const saved = await activateBinding(db, {
    uid,
    provider,
    existingAccountId: account?.account_id,
    role,
    roles,
    catalogComplete: false,
    encrypted,
    deviceProfile,
  });
  if (!saved) {
    throw new Error("The Endfield binding changed while being saved.");
  }
}

export async function disableBinding(
  db: D1Database,
  uid: string,
): Promise<EndfieldBindingRow | null> {
  const [, , binding] = await db.batch<EndfieldBindingRow>([
    db
      .prepare(
        `INSERT INTO endfield_binding_versions (uid, version)
         SELECT ?1, ${resolveVersion} + 1 FROM endfield_bindings
         WHERE uid = ?1 AND status = 'enabled'
         ${incrementVersion}`,
      )
      .bind(uid),
    db
      .prepare(
        `UPDATE endfield_bindings
         SET status = 'disabled', updated_at = CURRENT_TIMESTAMP,
             binding_version = (SELECT version FROM endfield_binding_versions WHERE uid = ?1)
         WHERE uid = ?1 AND changes() > 0`,
      )
      .bind(uid),
    selectBinding(db, uid),
  ]);
  return binding.results[0] ?? null;
}

export async function deleteBinding(db: D1Database, uid: string): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO endfield_binding_versions (uid, version)
         SELECT ?1, ${resolveVersion} + 1
         WHERE EXISTS (SELECT 1 FROM endfield_bindings WHERE uid = ?1)
            OR EXISTS (SELECT 1 FROM endfield_binding_accounts WHERE uid = ?1)
         ${incrementVersion}`,
      )
      .bind(uid),
    db.prepare("DELETE FROM endfield_bindings WHERE uid = ?1").bind(uid),
    db.prepare("DELETE FROM endfield_binding_accounts WHERE uid = ?1").bind(uid),
  ]);
}

export async function getSwitchState(db: D1Database, uid: string, role: BindingRoleKey) {
  const [version, binding, account, roles] = await db.batch([
    selectBindingVersion(db, uid),
    selectBinding(db, uid),
    db
      .prepare(
        `SELECT a.* FROM endfield_binding_roles AS r
         JOIN endfield_binding_accounts AS a ON a.account_id = r.account_id
         WHERE r.uid = ?1 AND r.provider = ?2 AND r.server_id = ?3 AND r.role_id = ?4`,
      )
      .bind(uid, role.provider, role.serverId, role.roleId),
    selectBindingRoles(db, uid),
  ]);

  return {
    binding: (binding.results[0] as EndfieldBindingRow | undefined) ?? null,
    version: (version.results[0] as { version: number } | undefined)?.version ?? null,
    account: (account.results[0] as EndfieldBindingAccountRow | undefined) ?? null,
    roles: roles.results as EndfieldBindingRoleRow[],
  };
}

export async function switchBinding(
  db: D1Database,
  input: BindingRoleKey & { uid: string; expectedVersion?: number },
  account: Pick<EndfieldBindingAccountRow, "account_id" | "revision">,
) {
  const key = [input.uid, input.provider, input.serverId, input.roleId] as const;
  const [, projection, roles] = await db.batch([
    db
      .prepare(
        `INSERT INTO endfield_binding_versions (uid, version)
         SELECT ?1, ${resolveVersion} + 1
         WHERE (?5 IS NULL OR ${resolveVersion} = ?5)
           AND EXISTS (
             SELECT 1 FROM endfield_binding_roles AS r
             JOIN endfield_binding_accounts AS a ON a.account_id = r.account_id
             WHERE r.uid = ?1 AND r.provider = ?2 AND r.server_id = ?3 AND r.role_id = ?4
               AND a.account_id = ?6 AND a.revision = ?7 AND a.needs_reauth = 0
           )
           AND NOT EXISTS (
             SELECT 1 FROM endfield_bindings
             WHERE uid = ?1 AND provider = ?2 AND server_id = ?3 AND role_id = ?4
               AND account_id = ?6 AND status = 'enabled'
           )
         ${incrementVersion}`,
      )
      .bind(...key, input.expectedVersion ?? null, account.account_id, account.revision),
    db.prepare(projectEnabledRole).bind(...key),
    selectBindingRoles(db, input.uid),
  ]);

  return {
    binding: (projection.results[0] as EndfieldBindingRow | undefined) ?? null,
    roles: roles.results as EndfieldBindingRoleRow[],
  };
}

export function prepareBindingReconciliation(db: D1Database, uid: string): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT INTO endfield_binding_versions (uid, version)
         SELECT b.uid, b.binding_version + 1 FROM endfield_bindings AS b
         WHERE b.uid = ?1 AND b.account_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM endfield_binding_roles AS r
           WHERE r.uid = b.uid AND r.provider = b.provider AND r.server_id = b.server_id
             AND r.role_id = b.role_id AND r.account_id = b.account_id
         )
         ${incrementVersion}`,
      )
      .bind(uid),
    db
      .prepare(
        projectRoleSql(
          "CASE WHEN a.needs_reauth = 1 THEN 'disabled' ELSE b.status END",
          `JOIN endfield_bindings AS b ON b.uid = r.uid
           WHERE r.uid = ?1 AND v.version > b.binding_version
           ORDER BY a.needs_reauth,
             CASE WHEN a.needs_reauth = 0 AND r.account_id = b.account_id THEN 0 ELSE 1 END,
             r.provider, r.account_id, r.is_default DESC, r.server_id, r.role_id
           LIMIT 1`,
        ),
      )
      .bind(uid),
    db
      .prepare(
        `DELETE FROM endfield_bindings WHERE uid = ?1
           AND binding_version < (SELECT version FROM endfield_binding_versions WHERE uid = ?1)`,
      )
      .bind(uid),
    db
      .prepare(
        `UPDATE endfield_bindings AS b
         SET role_nickname = r.role_nickname, server_name = r.server_name, updated_at = CURRENT_TIMESTAMP
         FROM endfield_binding_roles AS r
         WHERE b.uid = ?1 AND r.uid = b.uid AND r.provider = b.provider AND r.server_id = b.server_id
           AND r.role_id = b.role_id AND r.account_id = b.account_id
           AND (b.role_nickname IS NOT r.role_nickname OR b.server_name IS NOT r.server_name)`,
      )
      .bind(uid),
  ];
}
