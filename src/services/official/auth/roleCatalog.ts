import { ApiError } from "@/lib/errors";
import {
  applyBindingCatalogUpdates,
  getBindingCatalog,
  listBindingAccounts,
  type BindingCatalogUpdate,
} from "@/repositories/binding/catalog";
import { getSwitchState, switchBinding } from "@/repositories/binding/selection";
import type {
  BindingRoleKey,
  EndfieldBindingAccountRow,
  EndfieldBindingRoleRow,
} from "@/repositories/binding/types";
import { getEndfieldRoleCatalog } from "@/services/official/client/roleClient";
import type { EndfieldRoleCatalog } from "@/services/official/client/types";
import type { Bindings } from "@/types/app";

import { invalidateBindingCaches } from "./credentialCache";
import {
  accountNotFound,
  createCredentialRecoveryScope,
  isEndfieldAccountAuthFailure,
  readAccountCredentials,
  recoverAccountCredentials,
} from "./credentials";
import { boundPublicBinding, publicBinding } from "./publicBinding";
import { bindingVersionConflict, matchesBindingSelection } from "./selection";

function roleSummary(row: EndfieldBindingRoleRow) {
  return {
    accountId: row.account_id,
    provider: row.provider,
    serverId: row.server_id,
    roleId: row.role_id,
    nickname: row.role_nickname ?? "",
    level: row.level,
    serverType: row.server_type ?? "",
    serverName: row.server_name ?? "",
    isDefault: row.is_default === 1,
    needsReauth: row.needs_reauth === 1,
    updatedAt: row.updated_at,
  };
}

function publicRoleCatalog(stored: Awaited<ReturnType<typeof getBindingCatalog>>) {
  return {
    binding: publicBinding(stored.binding),
    roles: stored.roles.map(roleSummary),
    catalogSynced: stored.accounts.every((account) => account.catalog_synced_at !== null),
    needsReauth: stored.accounts.some((account) => account.needs_reauth === 1),
  };
}

type VerifiedCatalog =
  | BindingCatalogUpdate
  | { kind: "unavailable"; account: EndfieldBindingAccountRow };

async function verifyAccountCatalog(
  initial: EndfieldBindingAccountRow,
  env: Bindings,
): Promise<VerifiedCatalog> {
  let account = initial;
  try {
    let credentials = await readAccountCredentials(
      { uid: account.uid, accountId: account.account_id },
      env,
    );
    account = credentials.account;
    function readCatalog() {
      return getEndfieldRoleCatalog(
        account.provider,
        credentials.cred,
        credentials.token,
        credentials.deviceProfile,
      );
    }

    let catalog: EndfieldRoleCatalog;
    try {
      catalog = await readCatalog();
    } catch (rejection) {
      credentials = await recoverAccountCredentials(account, rejection, {
        env,
        recoveryScope: createCredentialRecoveryScope(),
      });
      account = credentials.account;
      catalog = await readCatalog();
    }
    return catalog.complete
      ? { kind: "replace", account, roles: catalog.roles }
      : { kind: "unavailable", account };
  } catch (error) {
    return { kind: isEndfieldAccountAuthFailure(error) ? "needsReauth" : "unavailable", account };
  }
}

type RefreshResult = {
  accountId: string;
  status: "synced" | "needsReauth" | "unavailable";
};

async function saveVerifiedCatalogs(
  uid: string,
  verified: readonly VerifiedCatalog[],
  env: Bindings,
  expectedVersion?: number,
): Promise<Set<string>> {
  const updates = verified.filter((result) => result.kind !== "unavailable");
  const applied = await applyBindingCatalogUpdates(env.DB, uid, updates, expectedVersion);
  if (applied.size > 0) {
    invalidateBindingCaches(env, uid);
  }
  return applied;
}

export async function listBindingRoles(input: { uid: string }, env: Bindings) {
  const stored = await getBindingCatalog(env.DB, input.uid);
  const activeAccount = stored.accounts.find(
    (account) => account.account_id === stored.binding?.account_id,
  );
  if (activeAccount?.catalog_synced_at === null && activeAccount.needs_reauth === 0) {
    const verified = await verifyAccountCatalog(activeAccount, env);
    await saveVerifiedCatalogs(input.uid, [verified], env);
    return publicRoleCatalog(await getBindingCatalog(env.DB, input.uid));
  }
  return publicRoleCatalog(stored);
}

export async function refreshBindingRoles(
  input: { uid: string; accountId?: string },
  env: Bindings,
) {
  const saved = await listBindingAccounts(env.DB, input.uid);
  const accounts =
    input.accountId === undefined
      ? saved
      : saved.filter((account) => account.account_id === input.accountId);
  if (input.accountId !== undefined && accounts.length === 0) {
    throw accountNotFound();
  }

  const verified: VerifiedCatalog[] = [];
  for (let index = 0; index < accounts.length; index += 2) {
    verified.push(
      ...(await Promise.all(
        accounts.slice(index, index + 2).map((account) => verifyAccountCatalog(account, env)),
      )),
    );
  }
  const applied = await saveVerifiedCatalogs(input.uid, verified, env);
  const results: RefreshResult[] = verified.map(({ account, kind }) => {
    const accountId = account.account_id;
    if (!applied.has(accountId)) {
      return { accountId, status: "unavailable" };
    }
    return { accountId, status: kind === "replace" ? "synced" : kind };
  });
  return { ...publicRoleCatalog(await getBindingCatalog(env.DB, input.uid)), results };
}

type SwitchInput = BindingRoleKey & { uid: string; expectedVersion?: number };

function roleNotFound() {
  return new ApiError(404, "ENDFIELD_ROLE_NOT_FOUND", "Endfield role was not found.");
}

function accountReauthRequired() {
  return new ApiError(
    409,
    "ENDFIELD_ACCOUNT_REAUTH_REQUIRED",
    "Authorize this Endfield account again.",
  );
}

function catalogUnavailable() {
  return new ApiError(
    502,
    "ENDFIELD_ROLE_CATALOG_UNAVAILABLE",
    "Could not verify the Endfield role catalog.",
  );
}

async function readSwitchTarget(db: D1Database, input: SwitchInput) {
  const state = await getSwitchState(db, input.uid, input);
  if (input.expectedVersion !== undefined && input.expectedVersion !== state.version) {
    throw bindingVersionConflict();
  }
  if (!state.account) {
    throw roleNotFound();
  }
  if (state.account.needs_reauth) {
    throw accountReauthRequired();
  }
  return { ...state, account: state.account };
}

function activeSwitchResult(
  state: Awaited<ReturnType<typeof readSwitchTarget>>,
  input: SwitchInput,
) {
  if (matchesBindingSelection(state.binding, input) && state.binding.status === "enabled") {
    return {
      ok: true as const,
      binding: boundPublicBinding(state.binding),
      roles: state.roles.map(roleSummary),
    };
  }
  return null;
}

export async function switchOfficialRole(input: SwitchInput, env: Bindings) {
  const target = await readSwitchTarget(env.DB, input);
  const current = activeSwitchResult(target, input);
  if (current) {
    return current;
  }

  const verified = await verifyAccountCatalog(target.account, env);
  if (verified.kind === "unavailable") {
    throw catalogUnavailable();
  }
  if (
    verified.kind === "needsReauth" ||
    !verified.roles.some((role) => role.serverId === input.serverId && role.roleId === input.roleId)
  ) {
    const applied = await saveVerifiedCatalogs(input.uid, [verified], env, input.expectedVersion);
    if (applied.has(verified.account.account_id)) {
      throw verified.kind === "needsReauth" ? accountReauthRequired() : roleNotFound();
    }
    await readSwitchTarget(env.DB, input);
    throw catalogUnavailable();
  }

  const { binding, roles } = await switchBinding(env.DB, input, verified.account);
  if (binding) {
    invalidateBindingCaches(env, input.uid);
    return {
      ok: true as const,
      binding: boundPublicBinding(binding),
      roles: roles.map(roleSummary),
    };
  }
  const latest = activeSwitchResult(await readSwitchTarget(env.DB, input), input);
  if (latest) {
    return latest;
  }
  throw catalogUnavailable();
}
