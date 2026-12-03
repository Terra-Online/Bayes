import { ApiError } from "@/lib/errors";
import type { BindingSelection, EndfieldBindingRow } from "@/repositories/binding/types";

export function bindingSelection(binding: EndfieldBindingRow): BindingSelection {
  return {
    provider: binding.provider,
    serverId: binding.server_id,
    roleId: binding.role_id,
    bindingVersion: binding.binding_version,
  };
}

export function matchesBindingSelection(
  binding: EndfieldBindingRow | null,
  expected: Partial<BindingSelection>,
): binding is EndfieldBindingRow {
  return (
    binding !== null &&
    (expected.provider === undefined || binding.provider === expected.provider) &&
    (expected.serverId === undefined || binding.server_id === expected.serverId) &&
    (expected.roleId === undefined || binding.role_id === expected.roleId) &&
    (expected.bindingVersion === undefined || binding.binding_version === expected.bindingVersion)
  );
}

export function bindingMismatch() {
  return new ApiError(409, "ENDFIELD_BINDING_MISMATCH", "The active Endfield binding changed.");
}

export function bindingVersionConflict() {
  return new ApiError(
    409,
    "ENDFIELD_BINDING_VERSION_CONFLICT",
    "The active Endfield binding changed. Read the binding again.",
  );
}
