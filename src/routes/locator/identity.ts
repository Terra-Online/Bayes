import type { Context } from "hono";

import { requireBindingOwner } from "@/routes/binding/owner";
import { getRequestAuthCredentials } from "@/services/auth/requestCredentials";
import { resolveAuthIdentity, resolveAuthUser } from "@/services/auth/session";
import type { LocatorIdentity } from "@/services/official/locator/types";
import type { AppEnv } from "@/types/app";

export async function resolveLocatorIdentity<E extends AppEnv>(
  c: Context<E>,
  expectedUid?: string,
): Promise<LocatorIdentity> {
  const credentials = getRequestAuthCredentials(c.req.raw);
  // Only guarded reads need the public UID from the authenticated profile.
  if (expectedUid !== undefined) {
    const user = await resolveAuthUser(c.env, credentials);
    requireBindingOwner(user.publicUid, expectedUid);
    return { uid: user.uid };
  }
  const { uid } = await resolveAuthIdentity(c.env, credentials);
  return { uid };
}
