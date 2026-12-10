import { ApiError } from "@/lib/errors";
import { isLocalBackendUrl, LOOPBACK_HOSTNAMES } from "@/lib/isLocalBackendUrl";
import { authCookieOptions } from "@/services/auth/betterAuth/origins";
import type { Bindings } from "@/types/app";

export function canonicalNativeOrigin(env: Bindings): URL {
  return new URL(authCookieOptions(env).baseURL);
}

export function nativeAppOrigin(env: Bindings, request: Request): string {
  const canonical = canonicalNativeOrigin(env);
  const actual = new URL(request.url).origin;
  // URL normalizes host casing. Retain the configured spelling in the URL
  // returned to the app, whose Swift URL comparison uses the configured host.
  for (const entry of env.NATIVE_API_ORIGINS?.split(",") ?? []) {
    const authority = entry.trim().replace(/\/$/, "");
    const parsed = URL.parse(authority);
    if (
      /^https?:\/\/[^/?#\\]+$/i.test(authority) &&
      parsed &&
      parsed.protocol === canonical.protocol &&
      !parsed.username &&
      !parsed.password &&
      parsed.origin === actual
    ) {
      return authority;
    }
  }
  if (actual === canonical.origin) {
    return actual;
  }
  if (isLocalBackendUrl(env.BETTER_AUTH_URL)) {
    const port = canonical.port ? `:${canonical.port}` : "";
    for (const host of LOOPBACK_HOSTNAMES) {
      if (actual === `${canonical.protocol}//${host}${port}`) {
        return actual;
      }
    }
  }
  throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "This API origin is not allowed.");
}
