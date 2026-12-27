import { Hono } from "hono";
import { cors } from "hono/cors";
import { TrieRouter } from "hono/router/trie-router";

import {
  DEFAULT_FRONTEND_ORIGINS,
  isLocalBrowserOrigin,
  isWorldFeedbackOrigin,
  parseOriginList,
} from "./lib/browserOrigins";
import { addFrontendOrigins } from "./lib/frontendOriginAdditions";
import { isLocalBackendUrl } from "./lib/isLocalBackendUrl";
import { onAppError } from "./middleware/error-handler";
import { requestIdMiddleware } from "./middleware/request-id";
import { expectedUidHeader } from "./routes/binding/owner";
import { mountRoutes } from "./routes/route";
import { restrictNativeRedirectHeaders } from "./services/auth/native/responses";
import type { AppEnv } from "./types/app";

const DEFAULT_CORS_ORIGINS = [...DEFAULT_FRONTEND_ORIGINS, "https://admin.opendfieldmap.org"];

export function createApp() {
  // Reuse only the parsed deployment settings. World paths and loopback
  // eligibility still depend on the incoming origin, path and method.
  let corsPolicy:
    | {
        base: string | undefined;
        configured: string | undefined;
        additions: string | undefined;
        local: boolean;
        origins: Set<string>;
      }
    | undefined;
  // The overlapping wildcard and parameter routes already select TrieRouter.
  // Build it once instead of trying a regexp router on the first request.
  const app = new Hono<AppEnv>({ router: new TrieRouter() })
    .use("/auth/v1/*", async (c, next) => {
      await next();
      restrictNativeRedirectHeaders(c.req.path, c.res);
    })
    .use("*", requestIdMiddleware)
    .use(
      "*",
      cors({
        origin: (origin, c) => {
          if (isWorldFeedbackOrigin(origin)) {
            const method =
              c.req.method === "OPTIONS"
                ? c.req.header("Access-Control-Request-Method")
                : c.req.method;
            return c.req.path === "/feedback/v1" && method === "POST" ? origin : null;
          }
          const {
            BETTER_AUTH_URL: base,
            CORS_ORIGINS: configured,
            FRONTEND_ORIGIN_ADDITIONS: additions,
          } = c.env;
          if (
            !corsPolicy ||
            corsPolicy.base !== base ||
            corsPolicy.configured !== configured ||
            corsPolicy.additions !== additions
          ) {
            const local = isLocalBackendUrl(base);
            const parsed = parseOriginList(configured);
            const allowed = parsed.length || local ? parsed : DEFAULT_CORS_ORIGINS;
            corsPolicy = {
              base,
              configured,
              additions,
              local,
              origins: new Set(addFrontendOrigins(allowed, additions)),
            };
          }
          if (corsPolicy.local && isLocalBrowserOrigin(origin)) {
            return origin;
          }
          return corsPolicy.origins.has(origin) ? origin : null;
        },
        allowMethods: (origin) =>
          isWorldFeedbackOrigin(origin)
            ? ["POST"]
            : ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowHeaders: [
          "Content-Type",
          "Authorization",
          "x-request-id",
          "x-oem-locale",
          expectedUidHeader.name,
          "If-None-Match",
        ],
        exposeHeaders: ["x-request-id", "ETag"],
        credentials: true,
        maxAge: 86400,
      }),
    )
    .onError(onAppError);

  mountRoutes(app);

  return app;
}
