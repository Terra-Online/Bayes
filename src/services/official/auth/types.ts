import type { EndfieldBindingAccountRow, EndfieldBindingRow } from "@/repositories/binding/types";
import type { EndfieldRoleOption } from "@/services/official/client/types";
import type { EndfieldDeviceProfile } from "@/services/official/contract/deviceProfile";
import type { EndfieldProvider } from "@/services/official/contract/provider";

import type { publicBinding } from "./publicBinding";

export type PendingEndfieldSession = {
  provider: EndfieldProvider;
  deviceProfile?: EndfieldDeviceProfile;
  cred: string;
  token: string;
  accountToken?: string;
  officialUid?: string;
  roles: EndfieldRoleOption[];
  catalogComplete?: boolean;
  createdAt: number;
};

export type CredentialValues = {
  cred: string;
  token: string;
  accountToken?: string;
  deviceProfile: EndfieldDeviceProfile;
};

export type DecryptedAccountCredentials = CredentialValues & { account: EndfieldBindingAccountRow };

export type DecryptedBinding = CredentialValues & {
  binding: EndfieldBindingRow;
  publicBinding: ReturnType<typeof publicBinding>;
  accountId: string | null;
  accountRevision: number;
  wsBaseUrl?: string;
};
