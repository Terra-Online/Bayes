import type { Bindings } from "@/types/app";

export const TEST_UPLOAD_PREFIX = "_test";
export const TEST_OBJECT_PREFIX = `${TEST_UPLOAD_PREFIX}/`;

// UAT shares the production bucket. An authorized D1 row alone cannot grant access.
export function isUgcKeyAllowed(env: Pick<Bindings, "UAT_ISOLATED">, key: string | null): boolean {
  return env.UAT_ISOLATED !== "true" || key?.startsWith(TEST_OBJECT_PREFIX) === true;
}

export interface ImageReadScope {
  pathPrefix?: string;
  excludePathPrefix?: string;
}
