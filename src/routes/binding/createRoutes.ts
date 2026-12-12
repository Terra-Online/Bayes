import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { z } from "zod";

import { ApiError } from "@/lib/errors";
import { requireAuth } from "@/middleware/auth";
import { rateLimit } from "@/middleware/rate-limit";
import { getBinding } from "@/repositories/binding/repository";
import { parseOptionalJson } from "@/routes/jsonBody";
import { jsonBody, operation, sessionSecurity } from "@/routes/openapi/operation";
import * as docs from "@/routes/schema/binding";
import { bindRoleSchema, exchangeCodeSchema, exchangeTokenSchema } from "@/routes/schema/binding";
import {
  exchangeBindingToken,
  exchangeBindingCode,
  bindRole,
  disableBinding,
  unlinkBinding,
} from "@/services/official/auth/binding";
import { publicBinding } from "@/services/official/auth/publicBinding";
import {
  listBindingRoles,
  refreshBindingRoles,
  switchOfficialRole,
} from "@/services/official/auth/roleCatalog";
import type { AppEnv } from "@/types/app";

const privateResponse = createMiddleware<AppEnv>(async (c, next) => {
  c.header("cache-control", "private, no-store");
  await next();
});

function requireBindingOwner(publicUid: string, expectedUid?: string) {
  if (expectedUid !== undefined && expectedUid !== publicUid) {
    throw new ApiError(409, "ENDFIELD_BINDING_ACCOUNT_MISMATCH", "The signed-in account changed.");
  }
}

export function createRoutes() {
  return new Hono<AppEnv<{ requestId: string }>>()
    .use("/endfield/*", privateResponse, requireAuth, rateLimit("binding"))
    .get(
      "/endfield/status",
      operation("getBindingStatus", "Binding", "Read official account binding", {
        errors: [429, 503],
        security: sessionSecurity,
        response: docs.bindingResponseSchema,
      }),
      async (c): Promise<Response> => {
        const user = c.get("authUser");
        const binding = await getBinding(c.env.DB, user.uid);
        return c.json({ binding: publicBinding(binding) } satisfies z.output<
          typeof docs.bindingResponseSchema
        >);
      },
    )
    .get(
      "/endfield/roles",
      operation("listBindingRoles", "Binding", "List saved official accounts' roles", {
        errors: [429, 503],
        security: sessionSecurity,
        response: docs.bindingRolesResponseSchema,
      }),
      async (c): Promise<Response> => {
        const user = c.get("authUser");
        const result = await listBindingRoles({ uid: user.uid }, c.env);
        return c.json(result satisfies z.output<typeof docs.bindingRolesResponseSchema>);
      },
    )
    .post(
      "/endfield/roles/refresh",
      operation("refreshBindingRoles", "Binding", "Refresh saved official roles", {
        errors: [404, 429, 503],
        security: sessionSecurity,
        requestBody: jsonBody(docs.refreshBindingRolesBodySchema.unwrap(), false),
        response: docs.refreshBindingRolesResponseSchema,
      }),
      async (c): Promise<Response> => {
        const user = c.get("authUser");
        const parsed = docs.refreshBindingRolesBodySchema.safeParse(
          parseOptionalJson(await c.req.text()),
        );
        if (!parsed.success) {
          throw new ApiError(
            422,
            "VALIDATION_ERROR",
            "Invalid role refresh payload.",
            parsed.error.flatten(),
          );
        }
        const result = await refreshBindingRoles({ uid: user.uid, ...parsed.data }, c.env);
        return c.json(result satisfies z.output<typeof docs.refreshBindingRolesResponseSchema>);
      },
    )
    .post(
      "/endfield/switch-role",
      operation("switchOfficialRole", "Binding", "Switch to a saved official role", {
        errors: [404, 409, 429, 502, 503],
        security: sessionSecurity,
        body: docs.switchRoleSchema,
        response: docs.switchRoleResponseSchema,
      }),
      async (c): Promise<Response> => {
        const user = c.get("authUser");
        const parsed = docs.switchRoleSchema.safeParse(await c.req.json().catch(() => undefined));
        if (!parsed.success) {
          throw new ApiError(
            422,
            "VALIDATION_ERROR",
            "Invalid role selection.",
            parsed.error.flatten(),
          );
        }
        const result = await switchOfficialRole({ uid: user.uid, ...parsed.data }, c.env);
        return c.json(result satisfies z.output<typeof docs.switchRoleResponseSchema>);
      },
    )
    .post(
      "/endfield/exchange-token",
      operation("exchangeBindingToken", "Binding", "Begin binding with an account token", {
        errors: [404, 409, 429, 502, 503],
        security: sessionSecurity,
        body: docs.exchangeTokenSchema,
        response: docs.bindingExchangeResponseSchema,
      }),
      async (c): Promise<Response> => {
        const user = c.get("authUser");
        const payload = await c.req.json().catch(() => undefined);
        const parsed = exchangeTokenSchema.safeParse(payload);
        if (!parsed.success) {
          throw new ApiError(
            422,
            "VALIDATION_ERROR",
            "Invalid exchange payload.",
            parsed.error.flatten(),
          );
        }

        const { expectedUid, ...exchange } = parsed.data;
        requireBindingOwner(user.publicUid, expectedUid);
        try {
          const result = await exchangeBindingToken(
            { uid: user.uid, ...exchange, userAgent: c.req.header("user-agent") },
            c.env,
          );
          return c.json(result satisfies z.output<typeof docs.bindingExchangeResponseSchema>);
        } catch (error) {
          if (error instanceof ApiError) {
            console.warn("[binding][endfield][exchange-token] failed", {
              requestId: c.get("requestId"),
              provider: parsed.data.provider,
              code: error.code,
              status: error.status,
              details: error.details,
            });
          }
          throw error;
        }
      },
    )
    .post(
      "/endfield/exchange-code",
      operation("exchangeBindingCode", "Binding", "Begin binding with an authorization code", {
        errors: [404, 409, 429, 502, 503],
        security: sessionSecurity,
        body: docs.exchangeCodeSchema,
        response: docs.bindingExchangeResponseSchema,
      }),
      async (c): Promise<Response> => {
        const user = c.get("authUser");
        const parsed = exchangeCodeSchema.safeParse(await c.req.json());
        if (!parsed.success) {
          throw new ApiError(
            422,
            "VALIDATION_ERROR",
            "Invalid exchange payload.",
            parsed.error.flatten(),
          );
        }

        const { expectedUid, ...exchange } = parsed.data;
        requireBindingOwner(user.publicUid, expectedUid);
        const result = await exchangeBindingCode(
          { uid: user.uid, ...exchange, userAgent: c.req.header("user-agent") },
          c.env,
        );
        return c.json(result satisfies z.output<typeof docs.bindingExchangeResponseSchema>);
      },
    )
    .post(
      "/endfield/bind-role",
      operation("bindOfficialRole", "Binding", "Select and bind an official role", {
        errors: [404, 409, 410, 429, 503],
        security: sessionSecurity,
        body: docs.bindRoleSchema,
        response: docs.bindingMutationResponseSchema,
      }),
      async (c): Promise<Response> => {
        const user = c.get("authUser");
        const parsed = bindRoleSchema.safeParse(await c.req.json().catch(() => undefined));
        if (!parsed.success) {
          throw new ApiError(
            422,
            "VALIDATION_ERROR",
            "Invalid role payload.",
            parsed.error.flatten(),
          );
        }

        const { expectedUid, ...selection } = parsed.data;
        requireBindingOwner(user.publicUid, expectedUid);
        const binding = await bindRole({ uid: user.uid, ...selection }, c.env);
        return c.json({ ok: true, binding: publicBinding(binding) } satisfies z.output<
          typeof docs.bindingMutationResponseSchema
        >);
      },
    )
    .post(
      "/endfield/disable",
      operation("disableBinding", "Binding", "Disable official binding", {
        errors: [429, 503],
        security: sessionSecurity,
        response: docs.bindingMutationResponseSchema,
      }),
      async (c): Promise<Response> => {
        const user = c.get("authUser");
        const binding = await disableBinding({ uid: user.uid }, c.env);
        return c.json({ ok: true, binding: publicBinding(binding) } satisfies z.output<
          typeof docs.bindingMutationResponseSchema
        >);
      },
    )
    .post(
      "/endfield/unlink",
      operation("unlinkBinding", "Binding", "Unlink official binding", {
        errors: [429, 503],
        security: sessionSecurity,
        requestBody: jsonBody(docs.unlinkBindingBodySchema.unwrap(), false),
        response: docs.bindingMutationResponseSchema,
      }),
      async (c): Promise<Response> => {
        const user = c.get("authUser");
        const parsed = docs.unlinkBindingBodySchema.safeParse(
          parseOptionalJson(await c.req.text()),
        );
        if (!parsed.success) {
          throw new ApiError(
            422,
            "VALIDATION_ERROR",
            "Invalid unlink payload.",
            parsed.error.flatten(),
          );
        }
        await unlinkBinding({ uid: user.uid }, c.env);
        return c.json({ ok: true, binding: publicBinding(null) } satisfies z.output<
          typeof docs.bindingMutationResponseSchema
        >);
      },
    );
}
