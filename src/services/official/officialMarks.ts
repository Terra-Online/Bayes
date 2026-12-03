import { ApiError } from "@/lib/errors";
import { getBinding } from "@/repositories/binding/repository";
import type { DecryptedBinding } from "@/services/official/auth/types";
import { getEndfieldMapMarkList } from "@/services/official/client/mapClient";
import officialMarkerHashToPointId from "@/services/official/officialMarkerHashToPointId.json";
import type { OfficialMapMark, OfficialMarksResult } from "@/services/official/types";
import type { Bindings } from "@/types/app";

import {
  createCredentialRecoveryScope,
  readActiveBindingCredentials,
  recoverBindingCredentials,
} from "./auth/credentials";
import { publicBinding } from "./auth/publicBinding";
import {
  bindingSelection,
  bindingVersionConflict,
  matchesBindingSelection,
} from "./auth/selection";

const OFFICIAL_MARKER_HASH_TO_POINT_ID = officialMarkerHashToPointId as Record<string, string>;

function collectOfficialMarkers(value: unknown, output: OfficialMapMark[] = []): OfficialMapMark[] {
  if (!value || typeof value !== "object") {
    return output;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectOfficialMarkers(item, output);
    }
    return output;
  }

  const record = value as Record<string, unknown>;
  const candidate =
    record.marker && typeof record.marker === "object"
      ? (record.marker as Record<string, unknown>)
      : record;
  if (
    (typeof candidate.id === "string" || typeof candidate.id === "number") &&
    typeof candidate.isUserMarked === "boolean"
  ) {
    output.push({
      id: String(candidate.id),
      isUserMarked: candidate.isUserMarked,
    });
    if (candidate !== record) {
      return output;
    }
  }

  for (const item of Object.values(record)) {
    collectOfficialMarkers(item, output);
  }
  return output;
}

async function getOfficialMarks(binding: DecryptedBinding): Promise<OfficialMarksResult> {
  const [map01, map02] = await Promise.all([
    getEndfieldMapMarkList({
      provider: binding.binding.provider,
      roleId: binding.binding.role_id,
      serverId: Number(binding.binding.server_id),
      mapId: "map01",
      cred: binding.cred,
      token: binding.token,
      deviceProfile: binding.deviceProfile,
    }),
    getEndfieldMapMarkList({
      provider: binding.binding.provider,
      roleId: binding.binding.role_id,
      serverId: Number(binding.binding.server_id),
      mapId: "map02",
      cred: binding.cred,
      token: binding.token,
      deviceProfile: binding.deviceProfile,
    }),
  ]);

  const raw = { map01, map02 };
  return {
    raw,
    markers: collectOfficialMarkers(raw),
  };
}

function officialMarkedPointIds(markedIds: string[]): string[] {
  return [
    ...new Set(
      markedIds
        .map((id) => OFFICIAL_MARKER_HASH_TO_POINT_ID[id.toLowerCase()])
        .filter((id): id is string => Boolean(id)),
    ),
  ];
}

export async function readOfficialMarks(
  input: { uid: string; expectedVersion?: number },
  env: Bindings,
) {
  let binding: DecryptedBinding;
  try {
    binding = await readActiveBindingCredentials(
      {
        uid: input.uid,
        expectedSelection:
          input.expectedVersion === undefined
            ? undefined
            : { bindingVersion: input.expectedVersion },
      },
      env,
    );
  } catch (error) {
    if (error instanceof ApiError && error.code === "ENDFIELD_BINDING_MISMATCH") {
      throw bindingVersionConflict();
    }
    throw error;
  }

  const selection = bindingSelection(binding.binding);
  const accountId = binding.accountId;
  async function requirePinnedSelection() {
    const latest = await getBinding(env.DB, input.uid);
    if (
      !matchesBindingSelection(latest, selection) ||
      latest.status !== "enabled" ||
      latest.account_id !== accountId
    ) {
      throw bindingVersionConflict();
    }
    return latest;
  }

  let result: OfficialMarksResult;
  try {
    result = await getOfficialMarks(binding).catch(async (rejection) => {
      const recovered = await recoverBindingCredentials(
        { uid: input.uid, rejectedCredentials: binding, rejection },
        { env, recoveryScope: createCredentialRecoveryScope() },
      );
      return getOfficialMarks(recovered);
    });
  } catch (error) {
    await requirePinnedSelection();
    throw error;
  }
  const latest = await requirePinnedSelection();
  const markedIds = [
    ...new Set(result.markers.filter((marker) => marker.isUserMarked).map((marker) => marker.id)),
  ];
  return {
    binding: publicBinding(latest),
    timestamp: new Date().toISOString(),
    markedIds,
    pointIds: officialMarkedPointIds(markedIds),
    markers: result.markers,
    raw: result.raw,
  };
}
