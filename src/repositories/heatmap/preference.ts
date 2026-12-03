import type { BindingSelection } from "@/repositories/binding/types";

type PreferenceRow = {
  enabled: number;
  revision: number;
  changed_at: string;
  notice_version: string;
};

export function readPreference(db: D1Database, uid: string): Promise<PreferenceRow | null> {
  return db
    .prepare(
      "SELECT enabled, revision, changed_at, notice_version FROM heatmap_preference WHERE uid = ?",
    )
    .bind(uid)
    .first<PreferenceRow>();
}

export function writePreference(
  db: D1Database,
  uid: string,
  value: { enabled: boolean; revision: number; changedAt: string; noticeVersion: string },
): Promise<PreferenceRow | null> {
  return db
    .prepare(
      `INSERT INTO heatmap_preference (uid, enabled, changed_at, notice_version)
     SELECT ?1, ?2, ?3, ?4
     WHERE ?5 = 0 OR EXISTS (SELECT 1 FROM heatmap_preference WHERE uid = ?1)
     ON CONFLICT (uid) DO UPDATE SET enabled = excluded.enabled, revision = revision + 1,
       changed_at = MAX(changed_at, excluded.changed_at), notice_version = excluded.notice_version
     WHERE revision = ?5
     RETURNING enabled, revision, changed_at, notice_version`,
    )
    .bind(uid, Number(value.enabled), value.changedAt, value.noticeVersion, value.revision)
    .first<PreferenceRow>();
}

export function readActivePreference(db: D1Database, uid: string, selection: BindingSelection) {
  return db
    .prepare(
      `SELECT p.enabled, p.changed_at
     FROM endfield_bindings AS b
     LEFT JOIN heatmap_preference AS p ON p.uid = b.uid
     WHERE b.uid = ? AND b.provider = ? AND b.server_id = ? AND b.role_id = ?
       AND b.binding_version = ? AND b.status = 'enabled'`,
    )
    .bind(uid, selection.provider, selection.serverId, selection.roleId, selection.bindingVersion)
    .first<{ enabled: number | null; changed_at: string | null }>();
}
