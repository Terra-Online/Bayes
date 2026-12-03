import { encryptSecretWithKey, getSecretAesKey } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import { createRedisClient } from "@/lib/redis";
import {
  activateBinding,
  deleteBinding,
  disableBinding as disableStoredBinding,
  findMatchingAccounts,
  hasBindingFlowReceipt,
  pruneExpiredBindingFlowReceipts,
} from "@/repositories/binding/selection";
import {
  generateEndfieldCredByCode,
  grantEndfieldOAuthCode,
} from "@/services/official/client/authClient";
import {
  createEndfieldDeviceId,
  createEndfieldDeviceProfile,
  SKLAND_DEVICE_PROFILE_USER_AGENT,
} from "@/services/official/client/deviceProfile";
import { getEndfieldRoleCatalog } from "@/services/official/client/roleClient";
import type { GenerateCredData } from "@/services/official/client/types";
import type { EndfieldDeviceProfile } from "@/services/official/contract/deviceProfile";
import type { EndfieldProvider } from "@/services/official/contract/provider";
import type { Bindings } from "@/types/app";

import { invalidateBindingCaches } from "./credentialCache";
import { getCredentialSecret } from "./credentials";
import {
  getPendingKey,
  deletePendingSession,
  readPendingSession,
  savePendingSession,
  type PendingSessionDependencies,
} from "./pendingSession";

const FLOW_RECEIPT_TTL_MS = 15 * 60 * 1000;

function pendingDependencies(env: Bindings): PendingSessionDependencies {
  return {
    redis: () => createRedisClient(env),
    key: (uid, flowId) => getPendingKey(env, uid, flowId),
  };
}
type ExchangeInput = {
  uid: string;
  provider: EndfieldProvider;
  deviceId?: string;
  userAgent?: string;
};

async function exchangeDeviceProfile(input: ExchangeInput): Promise<EndfieldDeviceProfile> {
  let deviceId = input.deviceId;
  if (!deviceId) {
    try {
      deviceId = await createEndfieldDeviceId();
    } catch (error) {
      throw new ApiError(
        502,
        "ENDFIELD_DEVICE_ID_GENERATION_FAILED",
        "Failed to obtain a Skland device id.",
        {
          cause: error instanceof Error ? error.message : "unknown",
        },
      );
    }
  }
  // Keep the supplied device ID even if the caller sends a short, unusable user agent.
  const userAgent = input.deviceId
    ? (input.userAgent?.trim() ?? "")
    : SKLAND_DEVICE_PROFILE_USER_AGENT;
  return createEndfieldDeviceProfile(deviceId, userAgent.length >= 32 ? userAgent : undefined);
}

async function startBindingFlow(
  input: ExchangeInput & { accountToken?: string; officialUid?: string },
  deviceProfile: EndfieldDeviceProfile,
  generated: GenerateCredData,
  pending: PendingSessionDependencies,
) {
  const { roles, complete } = await getEndfieldRoleCatalog(
    input.provider,
    generated.cred,
    generated.token,
    deviceProfile,
  );
  if (roles.length === 0) {
    throw new ApiError(404, "ENDFIELD_ROLE_NOT_FOUND", "No Endfield roles found on this account.");
  }
  const flowId = await savePendingSession(pending, input.uid, {
    provider: input.provider,
    deviceProfile,
    cred: generated.cred,
    token: generated.token,
    accountToken: input.accountToken,
    officialUid: input.officialUid,
    roles,
    catalogComplete: complete,
    createdAt: Date.now(),
  });
  return { flowId, roles };
}

export async function exchangeBindingToken(
  input: ExchangeInput & { token: string },
  env: Bindings,
) {
  const deviceProfile = await exchangeDeviceProfile(input);
  const grant = await grantEndfieldOAuthCode(input.provider, input.token, deviceProfile);
  const generated = await generateEndfieldCredByCode(input.provider, grant.code, deviceProfile);
  const officialUid = typeof grant.uid === "string" ? grant.uid.trim() || undefined : undefined;
  return startBindingFlow(
    { ...input, accountToken: input.token, officialUid },
    deviceProfile,
    generated,
    pendingDependencies(env),
  );
}

export async function exchangeBindingCode(input: ExchangeInput & { code: string }, env: Bindings) {
  const deviceProfile = await exchangeDeviceProfile(input);
  const generated = await generateEndfieldCredByCode(input.provider, input.code, deviceProfile);
  return startBindingFlow(input, deviceProfile, generated, pendingDependencies(env));
}

function expiredFlow() {
  return new ApiError(
    410,
    "ENDFIELD_BINDING_FLOW_EXPIRED",
    "Binding flow expired. Please exchange the token again.",
  );
}

export async function bindRole(
  input: { uid: string; flowId: string; serverId: number; roleId: string },
  env: Bindings,
) {
  const { uid } = input;
  const dependencies = pendingDependencies(env);
  const flowKey = await dependencies.key(uid, input.flowId);
  if (await hasBindingFlowReceipt(env.DB, uid, flowKey)) {
    throw expiredFlow();
  }
  const pending = await readPendingSession(dependencies, flowKey);
  const role = pending.roles.find(
    (item) => item.serverId === input.serverId && item.roleId === input.roleId,
  );
  if (!role) {
    throw new ApiError(
      404,
      "ENDFIELD_ROLE_NOT_FOUND",
      "Selected role is not available in this binding flow.",
    );
  }

  const secret = getCredentialSecret(env);
  const key = await getSecretAesKey(secret);
  const [cred, token, accountToken] = await Promise.all([
    encryptSecretWithKey(pending.cred, key),
    encryptSecretWithKey(pending.token, key),
    pending.accountToken ? encryptSecretWithKey(pending.accountToken, key) : undefined,
  ]);
  const identity = {
    uid,
    provider: pending.provider,
    officialUid: pending.officialUid,
    roles: pending.roles,
  };
  const deviceProfile = pending.deviceProfile ?? createEndfieldDeviceProfile();

  // Re-evaluate account ownership if another binding flow changed it before the batch.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const candidates = await findMatchingAccounts(env.DB, identity);
    const [account] = candidates;
    if (
      candidates.length > 1 ||
      (account?.official_uid && pending.officialUid && account.official_uid !== pending.officialUid)
    ) {
      if (await hasBindingFlowReceipt(env.DB, uid, flowKey)) {
        throw expiredFlow();
      }
      throw new ApiError(
        409,
        "ENDFIELD_ACCOUNT_IDENTITY_CONFLICT",
        "The provided authorization conflicts with a saved Endfield account.",
      );
    }

    const now = Date.now();
    const saved = await activateBinding(env.DB, {
      ...identity,
      existingAccountId: account?.account_id,
      role,
      encrypted: { cred, token, accountToken },
      catalogComplete: pending.catalogComplete === true,
      deviceProfile,
      receipt: { flowKey, expiresAt: now + FLOW_RECEIPT_TTL_MS },
    });
    if (saved) {
      invalidateBindingCaches(env, uid);
      // The committed receipt covers replay if Redis deletion fails.
      await Promise.allSettled([
        deletePendingSession(dependencies, flowKey),
        pruneExpiredBindingFlowReceipts(env.DB, now),
      ]);
      return saved;
    }
    if (await hasBindingFlowReceipt(env.DB, uid, flowKey)) {
      throw expiredFlow();
    }
  }
  throw new ApiError(
    503,
    "ENDFIELD_BINDING_BUSY",
    "The Endfield binding changed. Please try again.",
  );
}

export async function disableBinding(input: { uid: string }, env: Bindings) {
  const binding = await disableStoredBinding(env.DB, input.uid);
  invalidateBindingCaches(env, input.uid);
  return binding;
}

export async function unlinkBinding(input: { uid: string }, env: Bindings): Promise<void> {
  await deleteBinding(env.DB, input.uid);
  invalidateBindingCaches(env, input.uid);
}
