import {
  DEFAULT_FRONTEND_ORIGINS,
  isLocalBrowserOrigin,
  parseOriginList,
} from "@/lib/browserOrigins";
import { addFrontendOrigins } from "@/lib/frontendOriginAdditions";
import { isLocalBackendUrl } from "@/lib/isLocalBackendUrl";
import { CN_AUTH_BASE_URL, DEFAULT_AUTH_BASE_URL } from "@/services/auth/betterAuth/origins";
import type { Bindings } from "@/types/app";

export type FrontendOriginSettings = Pick<
  Bindings,
  "TRUSTED_ORIGINS" | "CORS_ORIGINS" | "BETTER_AUTH_URL" | "FRONTEND_ORIGIN_ADDITIONS"
>;

type RequestOriginInfo = { origin?: string; referer?: string };

export type SocialCallbackUrls = {
  callbackURL: string;
  newUserCallbackURL: string;
  errorCallbackURL: string;
};

function readOriginFromUrl(raw: string | null): string | null {
  if (!raw) {
    return null;
  }

  try {
    const url = new URL(raw);
    return url.origin;
  } catch {
    return null;
  }
}

export function isTrustedFrontendOrigin(env: FrontendOriginSettings, origin: string): boolean {
  const backendOrigins = [
    DEFAULT_AUTH_BASE_URL,
    CN_AUTH_BASE_URL,
    readOriginFromUrl(env.BETTER_AUTH_URL ?? null),
  ];
  if (backendOrigins.includes(origin)) {
    return false;
  }

  const local = isLocalBackendUrl(env.BETTER_AUTH_URL);
  if (local && isLocalBrowserOrigin(origin)) {
    return true;
  }
  const configured = parseOriginList(env.TRUSTED_ORIGINS ?? env.CORS_ORIGINS).filter(
    (candidate) => !backendOrigins.includes(candidate),
  );
  const trustedOrigins = configured.length > 0 || local ? configured : DEFAULT_FRONTEND_ORIGINS;
  return addFrontendOrigins(trustedOrigins, env.FRONTEND_ORIGIN_ADDITIONS).includes(origin);
}

export function resolveTrustedRequestOrigin(
  env: FrontendOriginSettings,
  request: RequestOriginInfo,
): string | null {
  const candidates = [request.origin?.trim() || null, readOriginFromUrl(request.referer ?? null)];

  return (
    candidates.find((origin) => origin !== null && isTrustedFrontendOrigin(env, origin)) ?? null
  );
}

function resolveTrustedCallbackUrl(
  env: FrontendOriginSettings,
  raw: string | undefined,
  baseOrigin: string,
): string | null {
  if (!raw || raw.trim().length === 0) {
    return null;
  }

  const value = raw.trim();
  if (value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) {
    return new URL(value, baseOrigin).toString();
  }

  try {
    const url = new URL(value);
    return isTrustedFrontendOrigin(env, url.origin) ? url.toString() : null;
  } catch {
    return null;
  }
}

export function isTrustedCallbackUrlForResponse(env: FrontendOriginSettings, raw: string): boolean {
  const origin = readOriginFromUrl(raw);
  return origin !== null && isTrustedFrontendOrigin(env, origin);
}

export function applyDefaultSocialCallbackUrls(
  env: FrontendOriginSettings,
  request: RequestOriginInfo,
  input: Partial<SocialCallbackUrls>,
): SocialCallbackUrls | null {
  const defaultOrigin = resolveTrustedRequestOrigin(env, request);
  // Without a trusted request origin, callers keep their original callback fields.
  if (!defaultOrigin) {
    return null;
  }

  const callbackURL =
    resolveTrustedCallbackUrl(env, input.callbackURL, defaultOrigin) ?? defaultOrigin;
  return {
    callbackURL,
    newUserCallbackURL:
      resolveTrustedCallbackUrl(env, input.newUserCallbackURL, defaultOrigin) ?? callbackURL,
    errorCallbackURL:
      resolveTrustedCallbackUrl(env, input.errorCallbackURL, defaultOrigin) ?? callbackURL,
  };
}

function toSafeUrlLog(raw: string | null): {
  origin: string | null;
  pathname: string | null;
  hasError: boolean;
  hasAuthCode: boolean;
  trusted: boolean | null;
} {
  if (!raw) {
    return {
      origin: null,
      pathname: null,
      hasError: false,
      hasAuthCode: false,
      trusted: null,
    };
  }

  try {
    const url = new URL(raw);
    return {
      origin: url.origin,
      pathname: url.pathname,
      hasError: url.searchParams.has("error"),
      hasAuthCode: url.searchParams.has("auth_code"),
      trusted: null,
    };
  } catch {
    return {
      origin: null,
      pathname: null,
      hasError: false,
      hasAuthCode: false,
      trusted: null,
    };
  }
}

export function toSafeTrustedUrlLog(env: FrontendOriginSettings, raw: string | null) {
  const details = toSafeUrlLog(raw);
  if (!raw) {
    return details;
  }

  return {
    ...details,
    trusted: isTrustedCallbackUrlForResponse(env, raw),
  };
}
