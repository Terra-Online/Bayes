import { Hono } from "hono";

import { isLocalBackendUrl } from "@/lib/isLocalBackendUrl";
import { invokeBetterAuthHandler } from "@/services/auth/betterAuth";
import type { AppEnv } from "@/types/app";

const DEFAULT_LOCAL_EMAIL = "dev@opendfieldmap.local";
const DEFAULT_LOCAL_PASSWORD = "LocalDevPassword123!";
const DEFAULT_LOCAL_NAME = "LocalDev";

export function createRoutes() {
  return new Hono<AppEnv<{ requestId?: string }>>()
    .put("/r2", async (c) => {
      const requestUrl = new URL(c.req.url);
      if (
        c.env.UAT_ISOLATED === "true" ||
        !isLocalBackendUrl(c.env.BETTER_AUTH_URL) ||
        !isLocalBackendUrl(c.req.url) ||
        c.req.header("x-demo-local-sync") !== "1"
      ) {
        return c.json({ error: "not_found" }, 404);
      }
      const objectKey = requestUrl.searchParams.get("key")?.trim();
      if (!objectKey) {
        return c.json({ error: "missing_key" }, 400);
      }
      const contentType = c.req.header("content-type") ?? "application/octet-stream";
      await c.env.UGC_BUCKET.put(objectKey, await c.req.arrayBuffer(), {
        httpMetadata: { contentType },
      });
      return c.json({ ok: true, key: objectKey });
    })
    .post("/auth/login", async (c) => {
      if (!isLocalBackendUrl(c.env.BETTER_AUTH_URL) || !isLocalBackendUrl(c.req.url)) {
        return c.json({ error: "not_found" }, 404);
      }
      let body: { email?: string; password?: string; name?: string } = {};
      try {
        body = await c.req.json();
      } catch {
        // Use default local dev credentials when body is empty.
      }
      const email = body.email?.trim().toLowerCase() || DEFAULT_LOCAL_EMAIL;
      const password = body.password || DEFAULT_LOCAL_PASSWORD;
      const name = body.name?.trim() || DEFAULT_LOCAL_NAME;
      const requestId = c.get("requestId") ?? "local-dev-auth";

      const signInResponse = await invokeBetterAuthHandler(c.env, c.req.raw, {
        requestId,
        authPath: "/sign-in/email",
        jsonBody: { email, password },
      });
      if (signInResponse.ok) {
        return signInResponse;
      }

      const signUpResponse = await invokeBetterAuthHandler(c.env, c.req.raw, {
        requestId,
        authPath: "/sign-up/email",
        jsonBody: { email, password, name },
      });
      if (signUpResponse.ok) {
        await c.env.DB.prepare("UPDATE users SET email_verified = 1 WHERE email = ?")
          .bind(email)
          .run();
      }
      return signUpResponse;
    });
}
