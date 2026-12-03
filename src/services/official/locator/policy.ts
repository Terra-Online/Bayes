import { raceAbort } from "@/lib/abort";
import { decryptSecretWithKey, getSecretAesKey } from "@/lib/crypto";
import { ApiError } from "@/lib/errors";
import { getBinding } from "@/repositories/binding/repository";
import type { BindingSelection, EndfieldBindingRow } from "@/repositories/binding/types";
import { invalidateBindingCaches } from "@/services/official/auth/credentialCache";
import { getCredentialSecret } from "@/services/official/auth/credentials";
import { getBindingDeviceProfile } from "@/services/official/auth/deviceProfile";
import { publicBinding } from "@/services/official/auth/publicBinding";
import {
  bindingMismatch,
  bindingSelection,
  matchesBindingSelection,
} from "@/services/official/auth/selection";
import { agreePolicy } from "@/services/official/client/mapClient";
import type { Bindings } from "@/types/app";

export async function preparePositionPolicy(
  input: { uid: string; signal?: AbortSignal },
  env: Bindings,
) {
  input.signal?.throwIfAborted();
  const binding = await raceAbort(getBinding(env.DB, input.uid), input.signal);
  input.signal?.throwIfAborted();
  if (!binding) {
    throw new ApiError(404, "ENDFIELD_BINDING_NOT_FOUND", "Endfield binding is not configured.");
  }
  if (binding.status !== "enabled") {
    throw new ApiError(409, "ENDFIELD_BINDING_DISABLED", "Endfield binding is disabled.");
  }
  return binding;
}

export async function authorizePositionPolicy(
  input: {
    binding: EndfieldBindingRow;
    target?: Partial<Omit<BindingSelection, "serverId">> & { serverId?: number | string };
    signal?: AbortSignal;
  },
  env: Bindings,
) {
  const { binding, target, signal } = input;
  if (
    !matchesBindingSelection(binding, {
      ...target,
      serverId: target?.serverId === undefined ? undefined : Number(target.serverId),
    })
  ) {
    throw bindingMismatch();
  }
  signal?.throwIfAborted();
  const key = await raceAbort(getSecretAesKey(getCredentialSecret(env)), signal);
  signal?.throwIfAborted();
  const [cred, token] = await raceAbort(
    Promise.all([
      decryptSecretWithKey(binding.cred_enc, key),
      decryptSecretWithKey(binding.token_enc, key),
    ]),
    signal,
  );
  signal?.throwIfAborted();
  // Profile lookup verifies that the prepared selection is still active before the write.
  const deviceProfile = await getBindingDeviceProfile(env.DB, binding, {
    signal,
    onUpdated: () => invalidateBindingCaches(env, binding.uid),
  });
  signal?.throwIfAborted();
  // Authorization is an upstream write. Preserve the existing single attempt.
  await agreePolicy({
    provider: binding.provider,
    roleId: binding.role_id,
    serverId: Number(binding.server_id),
    cred,
    token,
    deviceProfile,
    signal,
  });
  signal?.throwIfAborted();
  const current = await raceAbort(getBinding(env.DB, binding.uid), signal);
  signal?.throwIfAborted();
  if (
    !matchesBindingSelection(current, bindingSelection(binding)) ||
    current.status !== "enabled"
  ) {
    throw bindingMismatch();
  }
  return publicBinding(current);
}
