import type { EndfieldProvider } from "@/services/official/contract/provider";

export type BindingStatus = "enabled" | "disabled";
export type BindingRoleKey = {
  provider: EndfieldProvider;
  serverId: number;
  roleId: string;
};
export type BindingSelection = BindingRoleKey & { bindingVersion: number };

export type EndfieldBindingRow = {
  uid: string;
  provider: EndfieldProvider;
  server_id: number;
  role_id: string;
  role_nickname: string | null;
  server_name: string | null;
  cred_enc: string;
  token_enc: string;
  account_token_enc: string | null;
  device_profile: string | null;
  status: BindingStatus;
  binding_version: number;
  account_id: string | null;
  updated_at: string;
};

export type BindingSummaryRow = Pick<
  EndfieldBindingRow,
  | "provider"
  | "server_id"
  | "role_id"
  | "binding_version"
  | "status"
  | "role_nickname"
  | "server_name"
  | "updated_at"
>;

export type EndfieldRoleDeviceProfileRow = {
  role_id: string;
  device_profile: string;
};

export type EndfieldBindingWithDeviceProfileRow = EndfieldBindingRow & {
  role_device_profile: string | null;
  account_device_profile: string | null;
  account_revision: number | null;
};

export type EndfieldBindingAccountRow = {
  account_id: string;
  uid: string;
  provider: EndfieldProvider;
  official_uid: string | null;
  cred_enc: string;
  token_enc: string;
  account_token_enc: string | null;
  device_profile: string | null;
  catalog_synced_at: string | null;
  needs_reauth: 0 | 1;
  revision: number;
};

export type AccountCredentialStamp = Pick<
  EndfieldBindingAccountRow,
  "account_id" | "uid" | "provider" | "revision" | "cred_enc" | "token_enc"
>;

export type EndfieldBindingRoleRow = {
  account_id: string;
  provider: EndfieldProvider;
  server_id: number;
  role_id: string;
  role_nickname: string | null;
  level: number;
  server_type: string | null;
  server_name: string | null;
  is_default: 0 | 1;
  needs_reauth: 0 | 1;
  updated_at: string;
};
