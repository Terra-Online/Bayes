import type { EndfieldBindingRow } from "@/repositories/binding/types";

export function publicBinding(row: EndfieldBindingRow | null) {
  if (!row) {
    return {
      bound: false as const,
      enabled: false as const,
    };
  }

  return boundPublicBinding(row);
}

export function boundPublicBinding(row: EndfieldBindingRow) {
  return {
    bound: true as const,
    enabled: row.status === "enabled",
    provider: row.provider,
    serverId: row.server_id,
    roleId: row.role_id,
    bindingVersion: row.binding_version,
    nickname: row.role_nickname ?? "",
    serverName: row.server_name ?? "",
    updatedAt: row.updated_at,
  };
}
