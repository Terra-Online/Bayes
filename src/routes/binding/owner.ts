import { ApiError } from "@/lib/errors";

export const expectedUidHeader = {
  name: "x-oem-expected-uid",
  in: "header",
  required: false,
  schema: { type: "string" },
  description:
    "Public UID from the client session. A different signed-in account returns 409 ENDFIELD_BINDING_ACCOUNT_MISMATCH.",
} as const;

export function requireBindingOwner(publicUid: string, expectedUid?: string) {
  if (expectedUid !== undefined && expectedUid !== publicUid) {
    throw new ApiError(409, "ENDFIELD_BINDING_ACCOUNT_MISMATCH", "The signed-in account changed.");
  }
}
