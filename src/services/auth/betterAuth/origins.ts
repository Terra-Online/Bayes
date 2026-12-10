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
export const DEFAULT_NATIVE_RESET_PASSWORD_URL = "https://opendfieldmap.org/reset-password";

const DEFAULT_TRUSTED_ORIGINS = [
  ...DEFAULT_FRONTEND_ORIGINS,
  DEFAULT_AUTH_BASE_URL,
  CN_AUTH_BASE_URL,
];

export function parseAuthTrustedOrigins(env: Bindings): string[] {
  const origins = parseOriginList(env.TRUSTED_ORIGINS ?? env.CORS_ORIGINS);
  if (isLocalBackendUrl(env.BETTER_AUTH_URL)) {
    origins.push(...LOCAL_BROWSER_ORIGIN_PATTERNS);
  } else if (origins.length === 0) {
    origins.push(...DEFAULT_TRUSTED_ORIGINS);
  }
  const baseURL = new URL(authCookieOptions(env).baseURL);
  origins.push(baseURL.origin);
  const reset = URL.parse(env.NATIVE_RESET_PASSWORD_URL ?? DEFAULT_NATIVE_RESET_PASSWORD_URL);
  if (reset?.protocol === "https:" || reset?.protocol === "http:") {
    origins.push(reset.origin);
  }
  return addFrontendOrigins([...new Set(origins)], env.FRONTEND_ORIGIN_ADDITIONS);
}

function useLocalCookies(baseUrl: string | undefined): boolean {
  return isLocalBackendUrl(baseUrl) || URL.parse(baseUrl?.trim() ?? "")?.protocol === "http:";
}

export function resolveCookieAttributes(
  baseUrl: string | undefined,
): { sameSite: "none"; secure: true; httpOnly: true; partitioned: true } | undefined {
  if (useLocalCookies(baseUrl)) {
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
      cookiePrefix: useLocalCookies(env.BETTER_AUTH_URL)
        ? undefined
        : PARTITIONED_AUTH_COOKIE_PREFIX,
      defaultCookieAttributes: resolveCookieAttributes(env.BETTER_AUTH_URL),
    },
  };
}
