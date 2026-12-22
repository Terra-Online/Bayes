import { Hono } from "hono";
import { cors } from "hono/cors";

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
  const app = new Hono<AppEnv>()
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
          const local = isLocalBackendUrl(c.env.BETTER_AUTH_URL);
          if (local && isLocalBrowserOrigin(origin)) {
            return origin;
          }
          const configured = parseOriginList(c.env.CORS_ORIGINS);
          const allowedOrigins = configured.length > 0 || local ? configured : DEFAULT_CORS_ORIGINS;
          return addFrontendOrigins(allowedOrigins, c.env.FRONTEND_ORIGIN_ADDITIONS).includes(
            origin,
          )
            ? origin
            : null;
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
