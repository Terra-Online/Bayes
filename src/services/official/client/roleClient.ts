import { ApiError } from "@/lib/errors";
import type { EndfieldDeviceProfile } from "@/services/official/contract/deviceProfile";
import type { EndfieldProvider } from "@/services/official/contract/provider";

import { parseApiEnvelope } from "./envelope";
import { buildDeviceHeaders, buildUrl, getEndfieldHosts } from "./hosts";
import { getEndfieldTimestamp, getSignature } from "./signature";
import type { EndfieldRoleCatalog, EndfieldRoleOption } from "./types";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function displayText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function parseEndfieldRoleCatalog(data: unknown): EndfieldRoleCatalog {
  const list = record(data)?.list;
  if (!Array.isArray(list)) {
    return { roles: [], complete: false };
  }

  type CatalogCandidate = Pick<EndfieldRoleOption, "serverId" | "roleId" | "isDefault"> &
    Partial<Pick<EndfieldRoleOption, "nickname" | "level" | "serverType" | "serverName">>;
  const roles = new Map<string, CatalogCandidate>();
  let complete = true;

  function addRole(value: unknown, isDefault: boolean) {
    const role = record(value);
    const rawServerId = role?.serverId;
    const serverId =
      typeof rawServerId === "string" && /^\d+$/.test(rawServerId.trim())
        ? Number(rawServerId)
        : rawServerId;
    const roleId = typeof role?.roleId === "string" ? role.roleId.trim() : "";
    if (
      !role ||
      typeof serverId !== "number" ||
      !Number.isSafeInteger(serverId) ||
      serverId <= 0 ||
      !roleId ||
      roleId.length > 128
    ) {
      complete = false;
      return;
    }

    const key = `${serverId}:${roleId}`;
    const previous = roles.get(key);
    const level =
      typeof role.level === "number" && Number.isSafeInteger(role.level) && role.level >= 0
        ? Math.max(previous?.level ?? 0, role.level)
        : previous?.level;
    roles.set(key, {
      serverId,
      roleId,
      nickname: previous?.nickname ?? displayText(role.nickname),
      level,
      serverType: previous?.serverType ?? displayText(role.serverType),
      serverName: previous?.serverName ?? displayText(role.serverName),
      isDefault: (previous?.isDefault ?? false) || isDefault || role.isDefault === true,
    });
  }

  for (const value of list) {
    const entry = record(value);
    if (typeof entry?.appCode !== "string" || !entry.appCode.trim()) {
      complete = false;
      continue;
    }
    if (entry.appCode !== "endfield") {
      continue;
    }
    const groups = entry.bindingList;
    if (!Array.isArray(groups)) {
      complete = false;
      continue;
    }
    for (const value of groups) {
      const group = record(value);
      if (!group) {
        complete = false;
        continue;
      }
      if (Array.isArray(group.roles)) {
        for (const role of group.roles) {
          addRole(role, false);
        }
      } else if (group.roles !== undefined || group.defaultRole == null) {
        complete = false;
      }
      if (group.defaultRole != null) {
        addRole(group.defaultRole, true);
      }
    }
  }

  return {
    roles: Array.from(roles.values(), (role) => ({
      ...role,
      nickname: role.nickname ?? "Unknown",
      level: role.level ?? 0,
      serverType: role.serverType ?? "",
      serverName: role.serverName ?? "",
    })),
    complete,
  };
}

export async function getEndfieldRoleCatalog(
  provider: EndfieldProvider,
  cred: string,
  token: string,
  deviceProfile?: EndfieldDeviceProfile,
): Promise<EndfieldRoleCatalog> {
  const hosts = getEndfieldHosts(provider);
  const path = "/api/v1/game/player/binding";
  const timestamp = getEndfieldTimestamp();
  const sign = await getSignature(path, timestamp, token, "", deviceProfile?.deviceId ?? "");

  const response = await fetch(buildUrl(hosts.baseUrl, path), {
    method: "GET",
    headers: {
      accept: "*/*",
      cred,
      platform: "3",
      timestamp,
      vname: "1.0.0",
      sign,
      "accept-language": "en-US",
      "sk-language": "en",
      ...buildDeviceHeaders(deviceProfile),
    },
  });

  if (response.status === 404) {
    throw new ApiError(404, "ENDFIELD_ROLE_NOT_FOUND", "No Endfield roles found on this account.", {
      upstreamStatus: response.status,
      provider,
    });
  }
  try {
    return parseEndfieldRoleCatalog(await parseApiEnvelope<unknown>(response));
  } catch (error) {
    if (
      (response.status === 401 || response.status === 403) &&
      error instanceof ApiError &&
      error.code === "ENDFIELD_BAD_RESPONSE"
    ) {
      throw new ApiError(401, "ENDFIELD_CREDENTIAL_REJECTED", "Endfield credential was rejected.", {
        upstreamStatus: response.status,
      });
    }
    throw error;
  }
}

export async function getEndfieldRoles(
  provider: EndfieldProvider,
  cred: string,
  token: string,
  deviceProfile?: EndfieldDeviceProfile,
): Promise<EndfieldRoleOption[]> {
  return (await getEndfieldRoleCatalog(provider, cred, token, deviceProfile)).roles;
}
