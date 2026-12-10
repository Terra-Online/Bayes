import { ApiError, transientDependencyError } from "@/lib/errors";
import { resolveBrowserSessionHeaders } from "@/services/auth/browserSession";
import type { Bindings } from "@/types/app";

import { createAuth } from "./createAuth";

type BetterAuthInvocationContext = {
  // This is the original public request path, for example /auth/v1/register.
  // Conflict mapping uses this path to identify registration requests.
  publicPath: string;
  // The Better Auth endpoint path excludes /auth/v1, for example /sign-in/email-otp.
  // Conflict mapping uses this path to distinguish OTP requests from OTP submissions.
  authPath: string;
  // The application supplies this tracing ID. Conflict responses include it.
  requestId: string;
};

type BetterAuthRequestOptions = {
  requestId: string;
  // Omit this path when the public URL already addresses the Better Auth endpoint.
  authPath?: string;
  // Routes may have consumed raw_request's JSON body. Use this replacement body instead.
  jsonBody?: object;
  headerOverrides?: Record<string, string>;
  redactLogs?: boolean;
  waitUntil?: (promise: Promise<unknown>) => void;
};

// raw_request is borrowed from the HTTP entrypoint. Do not modify its headers.
// Keep its body unread for raw forwarding. JSON operations supply jsonBody instead.
// This path never injects Authorization from the access_token query parameter.
// Better Auth's handler runs router middleware and IP rate limits.
export async function invokeBetterAuthHandler(
  env: Bindings,
  raw_request: Request,
  options: BetterAuthRequestOptions,
): Promise<Response> {
  const errors: unknown[] = [];
  const auth = createAuth(env, {
    onError: (error) => errors.push(error),
    redactLogs: options.redactLogs,
    waitUntil: options.waitUntil,
  });
  const target = new URL(raw_request.url);
  const context: BetterAuthInvocationContext = {
    publicPath: target.pathname,
    authPath: options.authPath ?? target.pathname.replace(/^\/auth\/v1/, ""),
    requestId: options.requestId,
  };
  if (options.authPath !== undefined) {
    target.pathname = `/auth/v1${options.authPath}`;
  }
  const hasJsonBody = options.jsonBody !== undefined;
  const method = hasJsonBody ? "POST" : raw_request.method.toUpperCase();
  const raw_headers = raw_request.headers;
  const forwarded_headers = buildAuthForwardHeaders(raw_headers, {
    forceJson: hasJsonBody,
    headerOverrides: options.headerOverrides,
  });
  // This helper copies headers only when a legacy cookie needs an alias.
  // The original credentials remain available on raw_request for cache invalidation.
  const patched_headers = resolveBrowserSessionHeaders(auth, forwarded_headers).headers;
  const body = hasJsonBody ? JSON.stringify(options.jsonBody) : raw_request.body;
  const request = new Request(target.toString(), {
    method,
    headers: patched_headers,
    body: !["GET", "HEAD"].includes(method) ? body : undefined,
  });
  try {
    const response = await auth.handler(request);
    if (response.status >= 500) {
      for (const error of errors) {
        const conflict = authConflictResponse(context, error);
        if (conflict) {
          return conflict;
        }
      }
    }
    return response;
  } catch (error) {
    for (const original of [error, ...errors]) {
      const conflict = authConflictResponse(context, original);
      if (conflict) {
        return conflict;
      }
    }
    if (options.redactLogs) {
      throw (
        transientDependencyError(error) ??
        new ApiError(500, "INTERNAL_ERROR", "Authentication failed.")
      );
    }
    throw error;
  }
}

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
];

const FORWARDED_HEADER_ALLOWLIST = [
  "authorization",
  "cookie",
  "user-agent",
  "accept",
  "accept-language",
  "content-type",
  "cf-connecting-ip",
  "x-request-id",
  "x-oem-locale",
  "origin",
  "referer",
];

// Create one owned header set from the original request allowlist.
// Preserve the existing omission of empty header values.
function buildAuthForwardHeaders(
  raw_headers: Headers,
  options?: { forceJson?: boolean; headerOverrides?: Record<string, string> },
): Headers {
  const forwardedHeaders = new Headers();

  for (const headerName of FORWARDED_HEADER_ALLOWLIST) {
    const value = raw_headers.get(headerName);
    if (value) {
      forwardedHeaders.set(headerName, value);
    }
  }

  if (options?.forceJson) {
    forwardedHeaders.set("content-type", "application/json");
    forwardedHeaders.set("accept", "application/json");
  }

  if (options?.headerOverrides) {
    for (const [name, value] of Object.entries(options.headerOverrides)) {
      forwardedHeaders.set(name, value);
    }
  }

  for (const headerName of HOP_BY_HOP_HEADERS) {
    forwardedHeaders.delete(headerName);
  }

  return forwardedHeaders;
}

function uniqueConstraint(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    const cause = current as { message?: unknown; cause?: unknown };
    if (typeof cause.message === "string") {
      const match =
        /UNIQUE constraint failed: (users\.email|auth_verifications\.identifier)(?=\s*(?:$|: SQLITE_|\[))/i.exec(
          cause.message,
        );
      if (match) {
        return match[1]!.toLowerCase();
      }
    }
    current = cause.cause;
  }
  return undefined;
}

function authConflictResponse(
  context: BetterAuthInvocationContext,
  error: unknown,
): Response | undefined {
  const constraint = uniqueConstraint(error);
  let status: number;
  let code: string;
  let message: string;
  if (constraint === "users.email" && context.publicPath.endsWith("/register")) {
    status = 409;
    code = "USER_ALREADY_EXISTS";
    message = "A user with this email already exists.";
  } else if (
    constraint === "auth_verifications.identifier" &&
    context.authPath === "/email-otp/send-verification-otp"
  ) {
    status = 429;
    code = "RATE_LIMITED";
    message = "Please wait before requesting another verification code.";
  } else if (
    constraint === "auth_verifications.identifier" &&
    [
      "/sign-in/email-otp",
      "/email-otp/verify-email",
      "/email-otp/reset-password",
      "/email-otp/change-email",
    ].includes(context.authPath)
  ) {
    status = 400;
    code = "INVALID_OTP";
    message = "Verification code could not be used. Please request a new code.";
  } else {
    return undefined;
  }
  return new Response(JSON.stringify({ code, message, requestId: context.requestId }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      ...(status === 429 ? { "retry-after": "1" } : {}),
    },
  });
}
