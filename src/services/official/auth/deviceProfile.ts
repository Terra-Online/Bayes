import { raceAbort } from "@/lib/abort";
import { ApiError } from "@/lib/errors";
import {
  getBindingWithStoredDeviceProfile,
  updateBindingCredentials,
} from "@/repositories/binding/repository";
import type {
  EndfieldBindingRow,
  EndfieldBindingWithDeviceProfileRow,
} from "@/repositories/binding/types";
import {
  createEndfieldDeviceId,
  createEndfieldDeviceProfile,
  SKLAND_DEVICE_PROFILE_USER_AGENT,
} from "@/services/official/client/deviceProfile";
import {
  parseEndfieldDeviceProfile,
  type EndfieldDeviceProfile,
} from "@/services/official/contract/deviceProfile";

import { bindingMismatch, bindingSelection, matchesBindingSelection } from "./selection";

export async function createHistoricalDeviceProfile(): Promise<EndfieldDeviceProfile> {
  try {
    return createEndfieldDeviceProfile(
      await createEndfieldDeviceId(),
      SKLAND_DEVICE_PROFILE_USER_AGENT,
    );
  } catch {
    // Historical bindings remain usable during a fingerprint-service outage.
    return createEndfieldDeviceProfile();
  }
}

export function readHistoricalDeviceProfile(row: EndfieldBindingWithDeviceProfileRow | null) {
  const bindingProfile = parseEndfieldDeviceProfile(row?.device_profile);
  const roleProfile = bindingProfile ? null : parseEndfieldDeviceProfile(row?.role_device_profile);
  return { profile: bindingProfile ?? roleProfile, fromRole: roleProfile !== null };
}

export async function resolveActiveDeviceProfile(
  db: D1Database,
  initial: EndfieldBindingWithDeviceProfileRow,
  options: { signal?: AbortSignal; onUpdated?: () => void } = {},
) {
  const { signal, onUpdated } = options;
  const selection = bindingSelection(initial);
  let row = initial;
  let generated: EndfieldDeviceProfile | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    signal?.throwIfAborted();
    const accountProfile = parseEndfieldDeviceProfile(row.account_device_profile);
    if (accountProfile) {
      return { row, deviceProfile: accountProfile };
    }

    const historical = readHistoricalDeviceProfile(row);
    const deviceProfile =
      historical.profile ??
      (generated ??= await raceAbort(createHistoricalDeviceProfile(), signal));
    signal?.throwIfAborted();
    if (row.account_id === null || row.account_revision === null) {
      return { row, deviceProfile };
    }

    const repairWrite = updateBindingCredentials(db, {
      account: {
        account_id: row.account_id,
        uid: row.uid,
        provider: row.provider,
        revision: row.account_revision,
        cred_enc: row.cred_enc,
        token_enc: row.token_enc,
      },
      credEnc: row.cred_enc,
      tokenEnc: row.token_enc,
      deviceProfile,
      preserveRoleDeviceProfile: historical.fromRole,
      repairSelection: { ...selection, status: "enabled" },
    }).then((updated) => {
      if (updated) {
        onUpdated?.();
      }
      return updated;
    });
    await raceAbort(repairWrite, signal);

    signal?.throwIfAborted();
    const latest = await raceAbort(getBindingWithStoredDeviceProfile(db, row.uid), signal);
    signal?.throwIfAborted();
    if (
      !matchesBindingSelection(latest, selection) ||
      latest.status !== "enabled" ||
      latest.account_id !== initial.account_id
    ) {
      throw bindingMismatch();
    }
    row = latest;
  }
  const profile = parseEndfieldDeviceProfile(row.account_device_profile);
  if (profile) {
    return { row, deviceProfile: profile };
  }
  throw new ApiError(
    503,
    "ENDFIELD_DEVICE_PROFILE_UNAVAILABLE",
    "Could not repair the device profile.",
  );
}

export function stripDeviceProfileJoin(
  row: EndfieldBindingWithDeviceProfileRow,
): EndfieldBindingRow {
  const {
    role_device_profile: _legacyProfile,
    account_device_profile: _accountProfile,
    account_revision: _accountRevision,
    ...binding
  } = row;
  return binding;
}

export async function getBindingWithDeviceProfile(
  db: D1Database,
  uid: string,
  options: { signal?: AbortSignal; onUpdated?: () => void } = {},
): Promise<{ binding: EndfieldBindingRow; deviceProfile: EndfieldDeviceProfile } | null> {
  options.signal?.throwIfAborted();
  const stored = await raceAbort(getBindingWithStoredDeviceProfile(db, uid), options.signal);
  options.signal?.throwIfAborted();
  if (!stored || stored.status !== "enabled") {
    return null;
  }
  const { row, deviceProfile } = await resolveActiveDeviceProfile(db, stored, options);
  return { binding: stripDeviceProfileJoin(row), deviceProfile };
}

export async function getBindingDeviceProfile(
  db: D1Database,
  binding: EndfieldBindingRow,
  options: { signal?: AbortSignal; onUpdated?: () => void } = {},
): Promise<EndfieldDeviceProfile> {
  options.signal?.throwIfAborted();
  const stored = await raceAbort(
    getBindingWithStoredDeviceProfile(db, binding.uid),
    options.signal,
  );
  options.signal?.throwIfAborted();
  if (!matchesBindingSelection(stored, bindingSelection(binding)) || stored.status !== "enabled") {
    throw bindingMismatch();
  }
  return (await resolveActiveDeviceProfile(db, stored, options)).deviceProfile;
}
