import {
  DEFAULT_FRONTEND_ORIGINS,
  LOCAL_BROWSER_ORIGIN_PATTERNS,
  parseOriginList,
} from "@/lib/browserOrigins";
import { addFrontendOrigins } from "@/lib/frontendOriginAdditions";
import { isLocalBackendUrl } from "@/lib/isLocalBackendUrl";
import { readEnv } from "@/lib/utils";
import type { Bindings } from "@/types/app";

export const DEFAULT_AUTH_BASE_URL = "https://api.opendfieldmap.org";
export const CN_AUTH_BASE_URL = "https://api.opendfieldmap.cn";
export const PARTITIONED_AUTH_COOKIE_PREFIX = "oem-chips";

const DEFAULT_TRUSTED_ORIGINS = [
  ...DEFAULT_FRONTEND_ORIGINS,
  DEFAULT_AUTH_BASE_URL,
  CN_AUTH_BASE_URL,
];

export function parseAuthTrustedOrigins(env: Bindings): string[] {
  const configured = parseOriginList(env.TRUSTED_ORIGINS ?? env.CORS_ORIGINS);
  if (isLocalBackendUrl(env.BETTER_AUTH_URL)) {
    const origins = [...new Set([...configured, ...LOCAL_BROWSER_ORIGIN_PATTERNS])];
    return addFrontendOrigins(origins, env.FRONTEND_ORIGIN_ADDITIONS);
  }
  const origins = configured.length > 0 ? configured : DEFAULT_TRUSTED_ORIGINS;
  return addFrontendOrigins(origins, env.FRONTEND_ORIGIN_ADDITIONS);
}

export function resolveCookieAttributes(
  baseUrl: string | undefined,
): { sameSite: "none"; secure: true; httpOnly: true; partitioned: true } | undefined {
  if (isLocalBackendUrl(baseUrl)) {
    return undefined;
  }

  return {
    sameSite: "none",
    secure: true,
    httpOnly: true,
    partitioned: true,
  };
}

export function authCookieOptions(env: Pick<Bindings, "BETTER_AUTH_URL">) {
  return {
    baseURL: readEnv(env.BETTER_AUTH_URL) ?? DEFAULT_AUTH_BASE_URL,
    advanced: {
      cookiePrefix: isLocalBackendUrl(env.BETTER_AUTH_URL)
        ? undefined
        : PARTITIONED_AUTH_COOKIE_PREFIX,
      defaultCookieAttributes: resolveCookieAttributes(env.BETTER_AUTH_URL),
    },
  };
}
