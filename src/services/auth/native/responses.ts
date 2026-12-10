import { ApiError } from "@/lib/errors";
import { toUserResponse } from "@/routes/response/userResponse";
import type { AuthUser } from "@/types/app";

export const NATIVE_AUTH_PATH = "/auth/v1/native";
export const NATIVE_APP_CALLBACK = "com.terraonline.oemios://auth/callback";
export const NATIVE_CACHE_CONTROL = "private, no-store";
const redirectHeaders = ["location", "cache-control", "referrer-policy"];

export function invalidNativeToken(status: 400 | 401 = 400): ApiError {
  return new ApiError(status, "INVALID_TOKEN", "Authentication token is invalid or expired.");
}

export function nativeRedirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": NATIVE_CACHE_CONTROL,
      "referrer-policy": "no-referrer",
    },
  });
}

export function restrictNativeRedirectHeaders(path: string, response: Response): void {
  const location = response.headers.get("location");
  if (
    response.status !== 302 ||
    !location ||
    (path !== `${NATIVE_AUTH_PATH}/authorize` &&
      !(path.startsWith("/auth/v1/callback/") && location.startsWith(`${NATIVE_APP_CALLBACK}?`)))
  ) {
    return;
  }

  const extra: string[] = [];
  response.headers.forEach((_, key) => {
    if (!redirectHeaders.includes(key)) {
      extra.push(key);
    }
  });
  for (const key of extra) {
    response.headers.delete(key);
  }
}

export function nativeSessionResponse(user: AuthUser, cookie: string): Response {
  return Response.json(
    { user: toUserResponse(user) },
    {
      headers: { "set-cookie": cookie, "cache-control": NATIVE_CACHE_CONTROL },
    },
  );
}
