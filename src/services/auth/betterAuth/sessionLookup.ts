import type { BetterAuthOptions, DBAdapter } from "better-auth";

import { findSessionWithUser } from "@/repositories/sessionLookup";

// Only specialize the exact token + user lookup. Better Auth still owns
// credential verification, output filtering, expiration, renewal and hooks.
export function installSessionLookup<Options extends BetterAuthOptions>(
  adapter: DBAdapter<Options>,
  db: D1Database,
): void {
  const findOne = adapter.findOne.bind(adapter);
  adapter.findOne = <T>(input: Parameters<typeof findOne>[0]) => {
    const criterion = input.where[0];
    if (
      input.model === "session" &&
      input.join?.user === true &&
      Object.keys(input.join).length === 1 &&
      Object.keys(input).length === 3 &&
      input.where.length === 1 &&
      criterion?.field === "token" &&
      typeof criterion.value === "string" &&
      Object.keys(criterion).length === 2
    ) {
      return findSessionWithUser(db, criterion.value) as Promise<T | null>;
    }
    return findOne<T>(input);
  };
}
