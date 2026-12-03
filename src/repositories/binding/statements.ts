export function selectBinding(db: D1Database, uid: string): D1PreparedStatement {
  return db.prepare("SELECT * FROM endfield_bindings WHERE uid = ?1").bind(uid);
}

export function selectBindingVersion(db: D1Database, uid: string): D1PreparedStatement {
  return db.prepare("SELECT version FROM endfield_binding_versions WHERE uid = ?1").bind(uid);
}

export function selectBindingRoles(db: D1Database, uid: string): D1PreparedStatement {
  return db
    .prepare(
      `SELECT r.*, a.needs_reauth
       FROM endfield_binding_roles AS r
       JOIN endfield_binding_accounts AS a ON a.account_id = r.account_id
       LEFT JOIN endfield_bindings AS b ON b.uid = r.uid
       WHERE r.uid = ?1
       ORDER BY COALESCE(
         b.account_id = r.account_id AND b.provider = r.provider
         AND b.server_id = r.server_id AND b.role_id = r.role_id, 0
       ) DESC, r.provider, r.account_id, r.is_default DESC, r.server_id, r.role_id`,
    )
    .bind(uid);
}

export function upsertRolesSql(guard: string): string {
  return `INSERT INTO endfield_binding_roles
    (uid, provider, account_id, server_id, role_id, role_nickname, level, server_type,
     server_name, is_default, updated_at)
  SELECT ?1, ?2, ?3, role.value ->> '$.serverId', role.value ->> '$.roleId',
    role.value ->> '$.nickname', role.value ->> '$.level', role.value ->> '$.serverType',
    role.value ->> '$.serverName', role.value ->> '$.isDefault', CURRENT_TIMESTAMP
  FROM json_each(?4) AS role WHERE ${guard}
  ON CONFLICT(uid, provider, server_id, role_id) DO UPDATE SET
    role_nickname = excluded.role_nickname, level = excluded.level,
    server_type = excluded.server_type, server_name = excluded.server_name,
    is_default = excluded.is_default, updated_at = excluded.updated_at
  WHERE endfield_binding_roles.account_id = excluded.account_id`;
}

export function pruneRolesSql(guard: string): string {
  return `DELETE FROM endfield_binding_roles AS r
  WHERE r.uid = ?1 AND r.provider = ?2 AND r.account_id = ?3
    AND (${guard})
    AND NOT EXISTS (
      SELECT 1 FROM json_each(?4) AS role
      WHERE r.server_id = role.value ->> '$.serverId' AND r.role_id = role.value ->> '$.roleId'
    )`;
}

// Use the winning selection's own projection as the source for the legacy profile write.
export const mirrorRoleDeviceProfileSql = `INSERT INTO endfield_role_device_profiles
  (role_id, device_profile, updated_at)
SELECT role_id, device_profile, CURRENT_TIMESTAMP FROM endfield_bindings
WHERE uid = ?1 AND device_profile IS NOT NULL AND changes() > 0
ON CONFLICT(role_id) DO UPDATE SET
  device_profile = excluded.device_profile, updated_at = excluded.updated_at`;
