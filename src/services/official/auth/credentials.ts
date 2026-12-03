import { raceAbort } from "@/lib/abort";
import { decryptSecretWithKey, encryptSecretWithKey, getSecretAesKey } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import {
  getAccountRoleDeviceProfile,
  getBinding,
  getBindingAccount,
  getBindingWithStoredDeviceProfile,
  updateBindingCredentials,
} from "@/repositories/binding/repository";
import type { BindingSelection, EndfieldBindingAccountRow } from "@/repositories/binding/types";
import {
  generateEndfieldCredByCode,
  grantEndfieldOAuthCode,
  refreshEndfieldAuth,
} from "@/services/official/client/authClient";
import {
  createEndfieldDeviceId,
  createEndfieldDeviceProfile,
  SKLAND_DEVICE_PROFILE_USER_AGENT,
} from "@/services/official/client/deviceProfile";
import {
  isEndfieldCredentialErrorCode,
  isEndfieldCredentialExpiredErrorCode,
  isEndfieldDeviceErrorCode,
} from "@/services/official/client/positionParser";
import {
  parseEndfieldDeviceProfile,
  type EndfieldDeviceProfile,
} from "@/services/official/contract/deviceProfile";
import type { Bindings } from "@/types/app";

import {
  invalidateBindingCaches,
  getCredentialCache,
  readDecryptedBindingCache,
  writeDecryptedBindingCache,
} from "./credentialCache";
import {
  createHistoricalDeviceProfile,
  readHistoricalDeviceProfile,
  resolveActiveDeviceProfile,
  stripDeviceProfileJoin,
} from "./deviceProfile";
import { publicBinding } from "./publicBinding";
import { bindingMismatch, bindingSelection, matchesBindingSelection } from "./selection";
import type { CredentialValues, DecryptedAccountCredentials, DecryptedBinding } from "./types";

// Create once per request or connection. A recovery can be shared within one account,
// while callers validate their own active selection before using the winning credentials.
export type CredentialRecoveryScope = Map<string, Promise<DecryptedAccountCredentials>>;
export type CredentialDependencies = {
  env: Bindings;
  recoveryScope: CredentialRecoveryScope;
};

export function createCredentialRecoveryScope(): CredentialRecoveryScope {
  return new Map();
}

export function getCredentialSecret(env: Bindings): string {
  const secret = env.ENDFIELD_CREDENTIAL_SECRET ?? env.BETTER_AUTH_SECRET;
  if (!secret || secret.trim().length < 16) {
    throw new ApiError(
      503,
      "ENDFIELD_CREDENTIAL_SECRET_MISSING",
      "Endfield credential encryption secret is not configured.",
    );
  }
  return secret;
}

async function decryptCredentials(
  row: Pick<EndfieldBindingAccountRow, "cred_enc" | "token_enc" | "account_token_enc">,
  deviceProfile: EndfieldDeviceProfile,
  secret: string,
): Promise<CredentialValues> {
  const key = await getSecretAesKey(secret);
  const [cred, token, accountToken] = await Promise.all([
    decryptSecretWithKey(row.cred_enc, key),
    decryptSecretWithKey(row.token_enc, key),
    row.account_token_enc
      ? decryptSecretWithKey(row.account_token_enc, key).catch(() => undefined)
      : undefined,
  ]);
  return { cred, token, accountToken, deviceProfile };
}

/** Reads the current projection before using any cached decrypted values. */
export async function readActiveBindingCredentials(
  input: { uid: string; expectedSelection?: Partial<BindingSelection> },
  env: Bindings,
  options: { bypassCache?: boolean; signal?: AbortSignal } = {},
): Promise<DecryptedBinding> {
  const { signal } = options;
  signal?.throwIfAborted();
  const cache = getCredentialCache(env);
  const revision = cache.revision;
  const stored = await raceAbort(getBindingWithStoredDeviceProfile(env.DB, input.uid), signal);
  signal?.throwIfAborted();
  if (!stored) {
    throw new ApiError(404, "ENDFIELD_BINDING_NOT_FOUND", "Endfield binding is not configured.");
  }
  if (stored.status !== "enabled") {
    throw new ApiError(409, "ENDFIELD_BINDING_DISABLED", "Endfield binding is disabled.");
  }
  if (input.expectedSelection && !matchesBindingSelection(stored, input.expectedSelection)) {
    throw bindingMismatch();
  }
  const cached = options.bypassCache ? null : readDecryptedBindingCache(env, input.uid, stored);
  if (cached) {
    const binding = stripDeviceProfileJoin(stored);
    return { ...cached, binding, publicBinding: publicBinding(binding) };
  }

  const secret = getCredentialSecret(env);
  const { row, deviceProfile } = await resolveActiveDeviceProfile(env.DB, stored, {
    signal,
    onUpdated: () => invalidateBindingCaches(env, input.uid),
  });
  signal?.throwIfAborted();
  const binding = stripDeviceProfileJoin(row);
  const decrypted: DecryptedBinding = {
    ...(await raceAbort(decryptCredentials(binding, deviceProfile, secret), signal)),
    binding,
    publicBinding: publicBinding(binding),
    accountId: row.account_id,
    accountRevision: row.account_revision ?? 0,
    wsBaseUrl: env.ENDFIELD_WS_BASE_URL,
  };
  signal?.throwIfAborted();
  if (row.account_revision !== stored.account_revision) {
    invalidateBindingCaches(env, input.uid);
  }
  if (getCredentialCache(env) === cache && cache.revision === revision) {
    writeDecryptedBindingCache(env, input.uid, decrypted);
  }
  return decrypted;
}

/** Backward-compatible entry point for active operations. */
export const readBindingCredentials = readActiveBindingCredentials;

export function accountNotFound() {
  return new ApiError(404, "ENDFIELD_ACCOUNT_NOT_FOUND", "Endfield account was not found.");
}

export async function readAccountCredentials(
  input: { uid: string; accountId: string },
  env: Bindings,
  signal?: AbortSignal,
): Promise<DecryptedAccountCredentials> {
  signal?.throwIfAborted();
  const secret = getCredentialSecret(env);
  let generated: EndfieldDeviceProfile | undefined;
  async function readAccount() {
    signal?.throwIfAborted();
    const stored = await raceAbort(getBindingAccount(env.DB, input.uid, input.accountId), signal);
    signal?.throwIfAborted();
    if (!stored) {
      throw accountNotFound();
    }
    return stored;
  }

  let account = await readAccount();
  let deviceProfile = parseEndfieldDeviceProfile(account.device_profile);
  for (let attempt = 0; !deviceProfile && attempt < 3; attempt += 1) {
    signal?.throwIfAborted();
    const active = await raceAbort(getBindingWithStoredDeviceProfile(env.DB, input.uid), signal);
    signal?.throwIfAborted();
    const activeAccountBinding =
      active?.account_id === account.account_id && active.provider === account.provider
        ? active
        : null;
    const historical = readHistoricalDeviceProfile(activeAccountBinding);
    const roleProfile = historical.profile
      ? null
      : await raceAbort(getAccountRoleDeviceProfile(env.DB, account), signal);
    signal?.throwIfAborted();
    const profile =
      historical.profile ??
      roleProfile ??
      (generated ??= await raceAbort(createHistoricalDeviceProfile(), signal));
    signal?.throwIfAborted();
    const repairWrite = updateBindingCredentials(env.DB, {
      account,
      credEnc: account.cred_enc,
      tokenEnc: account.token_enc,
      deviceProfile: profile,
      preserveRoleDeviceProfile: historical.fromRole || roleProfile !== null,
      repairSelection: activeAccountBinding
        ? { ...bindingSelection(activeAccountBinding), status: activeAccountBinding.status }
        : undefined,
    }).then((updated) => {
      if (updated) {
        invalidateBindingCaches(env, input.uid);
      }
      return updated;
    });
    await raceAbort(repairWrite, signal);
    account = await readAccount();
    deviceProfile = parseEndfieldDeviceProfile(account.device_profile);
  }
  if (!deviceProfile) {
    throw new ApiError(
      503,
      "ENDFIELD_DEVICE_PROFILE_UNAVAILABLE",
      "Could not repair the device profile.",
    );
  }
  const decrypted = await raceAbort(decryptCredentials(account, deviceProfile, secret), signal);
  signal?.throwIfAborted();
  return { account, ...decrypted };
}

function upstreamErrorDetails(error: ApiError) {
  return error.details as { upstreamCode?: unknown; upstreamStatus?: unknown } | undefined;
}

export function isEndfieldAccountAuthFailure(error: unknown): boolean {
  if (!(error instanceof ApiError)) {
    return false;
  }
  const details = upstreamErrorDetails(error);
  if (typeof details?.upstreamStatus === "number" && details.upstreamStatus >= 500) {
    return false;
  }
  return (
    error.status === 401 ||
    details?.upstreamStatus === 401 ||
    details?.upstreamStatus === 403 ||
    isEndfieldCredentialErrorCode(details?.upstreamCode)
  );
}

export function isAutoRefreshableEndfieldError(error: unknown): boolean {
  if (!(error instanceof ApiError)) {
    return false;
  }
  const details = upstreamErrorDetails(error);
  if (isEndfieldCredentialExpiredErrorCode(details?.upstreamCode)) {
    return false;
  }
  return (
    error.code === "ENDFIELD_CREDENTIAL_REJECTED" ||
    error.code === "ENDFIELD_DEVICE_REJECTED" ||
    details?.upstreamStatus === 401 ||
    details?.upstreamStatus === 403 ||
    isEndfieldCredentialErrorCode(details?.upstreamCode) ||
    isEndfieldDeviceErrorCode(details?.upstreamCode)
  );
}

async function requestCredentialReplacement(
  credentials: DecryptedAccountCredentials,
  signal?: AbortSignal,
): Promise<{ cred: string; token: string; deviceProfile: EndfieldDeviceProfile }> {
  const { account, cred } = credentials;
  let { deviceProfile } = credentials;
  async function refresh() {
    const refreshed = await refreshEndfieldAuth({
      provider: account.provider,
      cred,
      deviceProfile,
      signal,
    });
    return { cred: refreshed.cred ?? cred, token: refreshed.token!, deviceProfile };
  }

  let rejection: unknown;
  try {
    return await refresh();
  } catch (error) {
    signal?.throwIfAborted();
    rejection = error;
  }

  const deviceRejected =
    rejection instanceof ApiError &&
    (rejection.code === "ENDFIELD_DEVICE_REJECTED" ||
      isEndfieldDeviceErrorCode(upstreamErrorDetails(rejection)?.upstreamCode));
  if (deviceRejected) {
    try {
      deviceProfile = createEndfieldDeviceProfile(
        await createEndfieldDeviceId(),
        SKLAND_DEVICE_PROFILE_USER_AGENT,
      );
      return await refresh();
    } catch (error) {
      signal?.throwIfAborted();
      rejection = error;
    }
  }
  if (!credentials.accountToken) {
    throw rejection;
  }

  const grant = await grantEndfieldOAuthCode(
    account.provider,
    credentials.accountToken,
    deviceProfile,
    signal,
  );
  const officialUid = typeof grant.uid === "string" ? grant.uid.trim() : "";
  if (officialUid && account.official_uid && officialUid !== account.official_uid) {
    throw new ApiError(
      401,
      "ENDFIELD_CREDENTIAL_REJECTED",
      "The authorization grant belongs to a different Endfield account.",
    );
  }
  const generated = await generateEndfieldCredByCode(
    account.provider,
    grant.code,
    deviceProfile,
    signal,
  );
  return { ...generated, deviceProfile };
}

async function performCredentialRefresh(
  rejected: Pick<EndfieldBindingAccountRow, "account_id" | "uid" | "cred_enc" | "token_enc">,
  env: Bindings,
  signal?: AbortSignal,
): Promise<DecryptedAccountCredentials> {
  const input = { uid: rejected.uid, accountId: rejected.account_id };
  const latest = await readAccountCredentials(input, env, signal);
  signal?.throwIfAborted();
  if (
    latest.account.cred_enc !== rejected.cred_enc ||
    latest.account.token_enc !== rejected.token_enc
  ) {
    return latest;
  }

  const replacement = await requestCredentialReplacement(latest, signal);
  signal?.throwIfAborted();
  const secret = getCredentialSecret(env);
  const key = await raceAbort(getSecretAesKey(secret), signal);
  signal?.throwIfAborted();
  const [credEnc, tokenEnc] = await raceAbort(
    Promise.all([
      encryptSecretWithKey(replacement.cred, key),
      encryptSecretWithKey(replacement.token, key),
    ]),
    signal,
  );
  signal?.throwIfAborted();
  const credentialWrite = updateBindingCredentials(env.DB, {
    account: latest.account,
    credEnc,
    tokenEnc,
    ...(replacement.deviceProfile !== latest.deviceProfile
      ? { deviceProfile: replacement.deviceProfile }
      : {}),
  }).then((updated) => {
    if (updated) {
      invalidateBindingCaches(env, input.uid);
    }
    return updated;
  });
  await raceAbort(credentialWrite, signal);
  return readAccountCredentials(input, env, signal);
}

export async function recoverAccountCredentials(
  rejected: Pick<EndfieldBindingAccountRow, "account_id" | "uid" | "cred_enc" | "token_enc">,
  rejection: unknown,
  { env, recoveryScope }: CredentialDependencies,
  signal?: AbortSignal,
): Promise<DecryptedAccountCredentials> {
  signal?.throwIfAborted();
  if (!isAutoRefreshableEndfieldError(rejection)) {
    throw rejection;
  }
  const key = `${rejected.uid}:${rejected.account_id}`;
  const pending = recoveryScope.get(key);
  if (signal) {
    // Shared refreshes own their lifetime. A new cancellable refresh belongs to this caller.
    return raceAbort(pending ?? performCredentialRefresh(rejected, env, signal), signal);
  }
  if (pending) {
    return pending;
  }

  const refresh = performCredentialRefresh(rejected, env);
  recoveryScope.set(key, refresh);
  try {
    return await refresh;
  } finally {
    if (recoveryScope.get(key) === refresh) {
      recoveryScope.delete(key);
    }
  }
}

async function requireUnchangedActiveBinding(
  db: D1Database,
  rejected: DecryptedBinding,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const row = await raceAbort(getBinding(db, rejected.binding.uid), signal);
  signal?.throwIfAborted();
  if (
    !matchesBindingSelection(row, bindingSelection(rejected.binding)) ||
    row.status !== "enabled" ||
    row.account_id !== rejected.accountId
  ) {
    throw bindingMismatch();
  }
}

/** Best-effort recovery after an observed rejection. The business operation owns its retry. */
export async function recoverBindingCredentials(
  input: {
    uid: string;
    rejectedCredentials: DecryptedBinding;
    rejection: unknown;
    signal?: AbortSignal;
  },
  dependencies: CredentialDependencies,
): Promise<DecryptedBinding> {
  const { rejectedCredentials: rejected, rejection, uid, signal } = input;
  signal?.throwIfAborted();
  if (!isAutoRefreshableEndfieldError(rejection) || !rejected.accountId) {
    throw rejection;
  }
  const { env } = dependencies;
  if (uid !== rejected.binding.uid) {
    throw bindingMismatch();
  }
  await requireUnchangedActiveBinding(env.DB, rejected, signal);
  try {
    await recoverAccountCredentials(
      {
        uid,
        account_id: rejected.accountId,
        cred_enc: rejected.binding.cred_enc,
        token_enc: rejected.binding.token_enc,
      },
      rejection,
      dependencies,
      signal,
    );
    signal?.throwIfAborted();
    const recovered = await readActiveBindingCredentials(
      { uid, expectedSelection: bindingSelection(rejected.binding) },
      env,
      { bypassCache: true, signal },
    );
    signal?.throwIfAborted();
    if (recovered.accountId !== rejected.accountId) {
      throw bindingMismatch();
    }
    return recovered;
  } catch (error) {
    signal?.throwIfAborted();
    await requireUnchangedActiveBinding(env.DB, rejected, signal);
    signal?.throwIfAborted();
    throw error;
  }
}
