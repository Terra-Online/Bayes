import type { EndfieldRoleOption } from "@/services/official/client/types";

import { prepareBindingReconciliation } from "./selection";
import { pruneRolesSql, selectBinding, selectBindingRoles, upsertRolesSql } from "./statements";
import type {
  EndfieldBindingAccountRow,
  EndfieldBindingRoleRow,
  EndfieldBindingRow,
} from "./types";

type BindingAccountRevision = Pick<
  EndfieldBindingAccountRow,
  "provider" | "account_id" | "revision"
>;

export type BindingCatalogUpdate = { account: BindingAccountRevision } & (
  | { kind: "replace"; roles: readonly EndfieldRoleOption[] }
  | { kind: "needsReauth" }
);

function selectAccounts(db: D1Database, uid: string): D1PreparedStatement {
  return db
    .prepare("SELECT * FROM endfield_binding_accounts WHERE uid = ?1 ORDER BY provider, account_id")
    .bind(uid);
}

export async function getBindingCatalog(db: D1Database, uid: string) {
  const [binding, roles, accounts] = await db.batch([
    selectBinding(db, uid),
    selectBindingRoles(db, uid),
    selectAccounts(db, uid),
  ]);
  return {
    binding: (binding.results[0] as EndfieldBindingRow | undefined) ?? null,
    roles: roles.results as EndfieldBindingRoleRow[],
    accounts: accounts.results as EndfieldBindingAccountRow[],
  };
}

export async function listBindingAccounts(db: D1Database, uid: string) {
  const { results } = await selectAccounts(db, uid).all<EndfieldBindingAccountRow>();
  return results;
}

function prepareNeedsReauth(
  db: D1Database,
  uid: string,
  account: BindingAccountRevision,
  expectedVersion?: number,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE endfield_binding_accounts
       SET needs_reauth = 1, revision = revision + 1, updated_at = CURRENT_TIMESTAMP
       WHERE uid = ?1 AND provider = ?2 AND account_id = ?3 AND revision = ?4
         AND (?5 IS NULL OR ?5 = (SELECT version FROM endfield_binding_versions WHERE uid = ?1))`,
    )
    .bind(uid, account.provider, account.account_id, account.revision, expectedVersion ?? null);
}

// The revision stays unchanged through both role writes so even an empty catalog uses
// the same CAS. Ownership collisions leave the entire saved catalog untouched.
function prepareCatalogReplacement(
  db: D1Database,
  uid: string,
  account: BindingAccountRevision,
  roles: readonly EndfieldRoleOption[],
  expectedVersion?: number,
): D1PreparedStatement[] {
  const ownsCatalog = `EXISTS (
    SELECT 1 FROM endfield_binding_accounts AS a
    WHERE a.uid = ?1 AND a.provider = ?2 AND a.account_id = ?3 AND a.revision = ?5
  ) AND (?6 IS NULL OR ?6 = (SELECT version FROM endfield_binding_versions WHERE uid = ?1))
  AND NOT EXISTS (
    SELECT 1 FROM json_each(?4) AS role
    JOIN endfield_binding_roles AS owned
      ON owned.uid = ?1 AND owned.provider = ?2
      AND owned.server_id = role.value ->> '$.serverId' AND owned.role_id = role.value ->> '$.roleId'
    WHERE owned.account_id <> ?3
  )`;
  const params = [
    uid,
    account.provider,
    account.account_id,
    JSON.stringify(roles),
    account.revision,
    expectedVersion ?? null,
  ] as const;
  return [
    db.prepare(upsertRolesSql(ownsCatalog)).bind(...params),
    db.prepare(pruneRolesSql(ownsCatalog)).bind(...params),
    db
      .prepare(
        `UPDATE endfield_binding_accounts
         SET catalog_synced_at = CURRENT_TIMESTAMP, needs_reauth = 0,
             revision = revision + 1, updated_at = CURRENT_TIMESTAMP
         WHERE uid = ?1 AND provider = ?2 AND account_id = ?3 AND (${ownsCatalog})`,
      )
      .bind(...params),
  ];
}

export async function applyBindingCatalogUpdates(
  db: D1Database,
  uid: string,
  updates: readonly BindingCatalogUpdate[],
  expectedVersion?: number,
): Promise<Set<string>> {
  if (updates.length === 0) {
    return new Set();
  }

  const statements: D1PreparedStatement[] = [];
  const revisionWriteIndexes = updates.map((update) => {
    if (update.kind === "replace") {
      statements.push(
        ...prepareCatalogReplacement(db, uid, update.account, update.roles, expectedVersion),
      );
    } else {
      statements.push(prepareNeedsReauth(db, uid, update.account, expectedVersion));
    }
    return statements.length - 1;
  });

  const results = await db.batch([...statements, ...prepareBindingReconciliation(db, uid)]);
  return new Set(
    updates
      .filter((_, index) => results[revisionWriteIndexes[index]].meta.changes > 0)
      .map(({ account }) => account.account_id),
  );
}
