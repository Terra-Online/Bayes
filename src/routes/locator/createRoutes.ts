import { Hono } from "hono";
import type { z } from "zod";

import { raceAbort } from "@/lib/abort";
import { ApiError } from "@/lib/errors";
import { requireAuth } from "@/middleware/auth";
import { parseInput } from "@/routes/input";
import { parseOptionalJson } from "@/routes/jsonBody";
import { operation, sessionSecurity, jsonBody } from "@/routes/openapi/operation";
import * as docs from "@/routes/schema/locator";
import { agreeSchema } from "@/routes/schema/locator";
import { readHeatmapPreference, updateHeatmapPreference } from "@/services/heatmap/preference";
import { preparePositionPolicy, authorizePositionPolicy } from "@/services/official/locator/policy";
import type { AppEnv } from "@/types/app";

export function createRoutes() {
  return new Hono<AppEnv<{ requestId: string }>>()
    .use("/*", requireAuth)
    .get(
      "/heatmap-preference",
      operation("getHeatmapPreference", "Locator", "Read the account's heatmap preference", {
        errors: [503],
        security: sessionSecurity,
        query: docs.heatmapPreferenceQuerySchema,
        response: docs.heatmapPreferenceReadSchema,
      }),
      async (c) => {
        const { includeUid } = parseInput(docs.heatmapPreferenceQuerySchema, c.req.query());
        const user = c.get("authUser");
        const preference = await readHeatmapPreference(c.env, user.uid);
        const result = includeUid ? { ...preference, uid: user.publicUid } : preference;
        c.header("Cache-Control", "private, no-store");
        return c.json(result satisfies z.output<typeof docs.heatmapPreferenceReadSchema>);
      },
    )
    .put(
      "/heatmap-preference",
      operation("setHeatmapPreference", "Locator", "Update the account's heatmap preference", {
        errors: [409, 503],
        security: sessionSecurity,
        body: docs.heatmapPreferenceUpdateSchema,
        response: docs.heatmapPreferenceSchema,
        description:
          "Send the revision last read and expectedUid to guard against account changes. A revision conflict includes the current preference in details. An account mismatch returns 409 HEATMAP_ACCOUNT_MISMATCH without preference details. Disabling stops new collection by active locator sessions.",
      }),
      async (c) => {
        const parsed = docs.heatmapPreferenceUpdateSchema.safeParse(
          parseOptionalJson(await c.req.text()),
        );
        if (!parsed.success) {
          throw new ApiError(
            422,
            "VALIDATION_ERROR",
            "Invalid heatmap preference.",
            parsed.error.flatten(),
          );
        }
        const user = c.get("authUser");
        const { expectedUid, ...update } = parsed.data;
        if (expectedUid !== undefined && expectedUid !== user.publicUid) {
          throw new ApiError(409, "HEATMAP_ACCOUNT_MISMATCH", "The signed-in account changed.");
        }
        const preference = await updateHeatmapPreference(c.env, user.uid, update);
        c.header("Cache-Control", "private, no-store");
        return c.json(preference satisfies z.output<typeof docs.heatmapPreferenceSchema>);
      },
    )
    .post(
      "/agree-policy",
      operation("agreeLocatorPolicy", "Locator", "Agree to the locator policy", {
        errors: [404, 409, 502, 503],
        security: sessionSecurity,
        requestBody: jsonBody(docs.agreeSchema, false),
        response: docs.policyResponseSchema,
        description:
          "Requires an official binding. Binding checks precede payload validation, and any supplied target fields must match the active binding. To update the account's heatmap preference, send heatmapEnabled and the heatmapRevision last read.",
      }),
      async (c) => {
        const user = c.get("authUser");
        // Prepare before payload validation to preserve binding-error precedence;
        // authorization below uses the same binding snapshot.
        const signal = c.req.raw.signal;
        const binding = await preparePositionPolicy({ uid: user.uid, signal }, c.env);

        const rawBody = await raceAbort(c.req.text(), signal);
        signal.throwIfAborted();
        const payload = parseOptionalJson(rawBody);
        const parsed = agreeSchema.safeParse(payload);
        if (!parsed.success) {
          throw new ApiError(
            422,
            "VALIDATION_ERROR",
            "Invalid agree-policy payload.",
            parsed.error.flatten(),
          );
        }

        const enabled = parsed.data?.heatmapEnabled;
        const revision = parsed.data?.heatmapRevision;
        const preference =
          enabled === undefined || revision === undefined
            ? undefined
            : await raceAbort(readHeatmapPreference(c.env, user.uid), signal);
        if (preference && preference.revision !== revision) {
          throw new ApiError(
            409,
            "HEATMAP_PREFERENCE_CONFLICT",
            "The heatmap preference changed. Read the latest preference and try again.",
            preference,
          );
        }
        const result = await authorizePositionPolicy(
          { binding, target: parsed.data, signal },
          c.env,
        );
        if (enabled !== undefined && revision !== undefined) {
          signal.throwIfAborted();
          await updateHeatmapPreference(c.env, user.uid, {
            enabled,
            revision,
            noticeVersion: parsed.data?.noticeVersion,
          });
        }
        return c.json({ ok: true, binding: result } satisfies z.output<
          typeof docs.policyResponseSchema
        >);
      },
    );
}
