import { Hono } from "hono";
import type { z } from "zod";

import { ApiError } from "@/lib/errors";
import { requireAuth } from "@/middleware/auth";
import { operation, sessionSecurity } from "@/routes/openapi/operation";
import * as docs from "@/routes/schema/binding";
import { readOfficialMarks } from "@/services/official/officialMarks";
import type { AppEnv } from "@/types/app";

export function createRoutes() {
  return new Hono<AppEnv>().use("/*", requireAuth).get(
    "/official",
    operation("getOfficialMarks", "Official sync", "Read official marks and mapped point IDs", {
      errors: [404, 409, 502, 503],
      security: sessionSecurity,
      query: docs.officialMarksQuerySchema,
      response: docs.officialMarksResponseSchema,
    }),
    async (c) => {
      const user = c.get("authUser");
      const parsed = docs.officialMarksQuerySchema.safeParse(c.req.query());
      if (!parsed.success) {
        throw new ApiError(
          422,
          "VALIDATION_ERROR",
          "Invalid binding version.",
          parsed.error.flatten(),
        );
      }
      const result = await readOfficialMarks({ uid: user.uid, ...parsed.data }, c.env);
      c.header("cache-control", "private, no-store");
      return c.json(result satisfies z.output<typeof docs.officialMarksResponseSchema>);
    },
  );
}
