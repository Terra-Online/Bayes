import type {
  AccountCredentialStamp,
  BindingSelection,
  BindingSummaryRow,
  EndfieldBindingAccountRow,
  EndfieldBindingRow,
  EndfieldBindingWithDeviceProfileRow,
  EndfieldRoleDeviceProfileRow,
} from "@/repositories/binding/types";
import {
  parseEndfieldDeviceProfile,
  serializeEndfieldDeviceProfile,
} from "@/services/official/contract/deviceProfile";
import type { EndfieldDeviceProfile } from "@/services/official/contract/deviceProfile";

import { mirrorRoleDeviceProfileSql, selectBinding } from "./statements";

export { deleteBinding, disableBinding, saveBinding } from "./selection";

export function getBinding(db: D1Database, uid: string): Promise<EndfieldBindingRow | null> {
  return selectBinding(db, uid).first<EndfieldBindingRow>();
}

// Revalidate the selection after upstream I/O without fetching encrypted
// credentials and device profiles for a second or third time.
export function getBindingSummary(db: D1Database, uid: string) {
  return db
    .prepare(`SELECT provider, server_id, role_id, binding_version, status,
        role_nickname, server_name, updated_at FROM endfield_bindings WHERE uid = ?1`)
    .bind(uid)
    .first<BindingSummaryRow>();
}

// Return stored evidence only. Historical profile repair belongs to official/auth.
export function getBindingWithStoredDeviceProfile(
  db: D1Database,
  uid: string,
): Promise<EndfieldBindingWithDeviceProfileRow | null> {
  return db
    .prepare(
      `SELECT b.*, a.device_profile AS account_device_profile, a.revision AS account_revision,
         p.device_profile AS role_device_profile
       FROM endfield_bindings AS b
       LEFT JOIN endfield_binding_accounts AS a
         ON a.account_id = b.account_id AND a.uid = b.uid AND a.provider = b.provider
       LEFT JOIN endfield_role_device_profiles AS p ON p.role_id = b.role_id
       WHERE b.uid = ?1`,
    )
    .bind(uid)
    .first<EndfieldBindingWithDeviceProfileRow>();
}

export function getBindingAccount(
  db: D1Database,
  uid: string,
  accountId: string,
): Promise<EndfieldBindingAccountRow | null> {
  return db
    .prepare("SELECT * FROM endfield_binding_accounts WHERE account_id = ?1 AND uid = ?2")
    .bind(accountId, uid)
    .first<EndfieldBindingAccountRow>();
}

export async function getRoleDeviceProfile(
  db: D1Database,
  roleId: string,
): Promise<EndfieldDeviceProfile | null> {
  const row = await db
    .prepare(
      "SELECT role_id, device_profile FROM endfield_role_device_profiles WHERE role_id = ?1 LIMIT 1",
    )
    .bind(roleId)
    .first<EndfieldRoleDeviceProfileRow>();
  return parseEndfieldDeviceProfile(row?.device_profile);
}

export async function getAccountRoleDeviceProfile(
  db: D1Database,
  account: Pick<EndfieldBindingAccountRow, "uid" | "provider" | "account_id">,
): Promise<EndfieldDeviceProfile | null> {
  const { results } = await db
    .prepare(
      `SELECT p.device_profile
     FROM endfield_binding_roles AS r
     JOIN endfield_role_device_profiles AS p ON p.role_id = r.role_id
     WHERE r.uid = ?1 AND r.provider = ?2 AND r.account_id = ?3
     ORDER BY r.is_default DESC, r.server_id, r.role_id`,
    )
    .bind(account.uid, account.provider, account.account_id)
    .all<Pick<EndfieldRoleDeviceProfileRow, "device_profile">>();
  for (const row of results) {
    const profile = parseEndfieldDeviceProfile(row.device_profile);
    if (profile) {
      return profile;
    }
  }
  return null;
}

export async function saveRoleDeviceProfile(
  db: D1Database,
  roleId: string,
  profile: EndfieldDeviceProfile,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO endfield_role_device_profiles (role_id, device_profile, updated_at)
      VALUES (?1, ?2, CURRENT_TIMESTAMP)
      ON CONFLICT(role_id) DO UPDATE SET
        device_profile = excluded.device_profile,
        updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(roleId, serializeEndfieldDeviceProfile(profile))
    .run();
}

export async function updateBindingCredentials(
  db: D1Database,
  input: {
    account: AccountCredentialStamp;
    credEnc: string;
    tokenEnc: string;
    deviceProfile?: EndfieldDeviceProfile;
    preserveRoleDeviceProfile?: boolean;
    // Historical repair was initiated by an active read. Keep it scoped to that selection.
    repairSelection?: BindingSelection & Pick<EndfieldBindingRow, "status">;
  },
): Promise<boolean> {
  const { account, repairSelection, deviceProfile } = input;
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE endfield_binding_accounts
         SET cred_enc = ?7, token_enc = ?8, device_profile = COALESCE(?9, device_profile),
             revision = revision + 1, updated_at = CURRENT_TIMESTAMP
         WHERE account_id = ?1 AND uid = ?2 AND provider = ?3 AND revision = ?4
           AND cred_enc = ?5 AND token_enc = ?6
           ${
             repairSelection
               ? `AND EXISTS (
             SELECT 1 FROM endfield_bindings
             WHERE uid = ?2 AND provider = ?3 AND account_id = ?1
               AND server_id = ?10 AND role_id = ?11 AND binding_version = ?12 AND status = ?13
           )`
               : ""
           }`,
      )
      .bind(
        account.account_id,
        account.uid,
        account.provider,
        account.revision,
        account.cred_enc,
        account.token_enc,
        input.credEnc,
        input.tokenEnc,
        deviceProfile ? serializeEndfieldDeviceProfile(deviceProfile) : null,
        ...(repairSelection
          ? [
              repairSelection.serverId,
              repairSelection.roleId,
              repairSelection.bindingVersion,
              repairSelection.status,
            ]
          : []),
      ),
    db
      .prepare(
        `UPDATE endfield_bindings
         SET cred_enc = a.cred_enc, token_enc = a.token_enc, device_profile = a.device_profile,
             updated_at = CASE WHEN endfield_bindings.cred_enc IS NOT a.cred_enc
               OR endfield_bindings.token_enc IS NOT a.token_enc THEN CURRENT_TIMESTAMP
               ELSE endfield_bindings.updated_at END
         FROM endfield_binding_accounts AS a
         WHERE endfield_bindings.uid = ?1 AND endfield_bindings.account_id = ?2
           AND endfield_bindings.provider = ?3 AND endfield_bindings.status = 'enabled'
           AND a.account_id = ?2 AND a.uid = ?1 AND a.provider = ?3 AND changes() > 0`,
      )
      .bind(account.uid, account.account_id, account.provider),
    ...(deviceProfile && !input.preserveRoleDeviceProfile
      ? [db.prepare(mirrorRoleDeviceProfileSql).bind(account.uid)]
      : []),
  ]);
  return updated.meta.changes > 0;
}
