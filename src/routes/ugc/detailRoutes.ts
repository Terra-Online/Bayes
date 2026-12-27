import { Hono } from "hono";
import type { z } from "zod";

import { getUgcReadConfig } from "@/lib/config";
import { ApiError, toApiError } from "@/lib/errors";
import { rateLimit } from "@/middleware/rate-limit";
import { jsonResponse, operation, optionalSessionSecurity } from "@/routes/openapi/operation";
import { detailQuery, detailResponse, partialDetailResponse } from "@/routes/schema/ugc";
import { getOptionalAuthIdentity } from "@/routes/uploads/helpers";
import { assertActiveUser } from "@/routes/uploads/middleware";
import {
  resolveImageScope,
  resolvePrivateAssetBaseUrl,
  resolvePublicAssetBaseUrl,
} from "@/routes/uploads/scope";
import { DEFAULT_MARKER_IMAGE_LIMIT } from "@/services/ugc/contract/imageLimits";
import { readPointDetail } from "@/services/ugc/read/detail";
import type { AppEnv, AuthUser } from "@/types/app";

type DetailEnv = AppEnv<{
  requestId: string;
  authUser?: AuthUser;
  detail: z.output<typeof detailQuery>;
}>;

const ownerLimit = rateLimit<DetailEnv>("auth");

export function createRoutes() {
  return new Hono<DetailEnv>().get(
    "/detail",
    operation("ugcGetDetail", "UGC", "Read the gallery and comment tree for one marker", {
      security: optionalSessionSecurity,
      query: detailQuery,
      errors: [401, 403, 429, 503],
      description:
        "Private, no-store. Reads current gallery visibility. Invalid credentials fall back to anonymous reads unless includeMine=1. On 401 or 403 retry public content without credentials or includeMine. On 207 keep successful sections and retry only the failed reads.",
      response: detailResponse,
      responses: {
        207: jsonResponse(partialDetailResponse, "At least one requested section failed"),
      },
    }),
    rateLimit("public"),
    async (c, next) => {
      const parsed = detailQuery.safeParse(c.req.query());
      if (!parsed.success || c.req.queries("markerId")?.length !== 1) {
        throw new ApiError(
          422,
          "VALIDATION_ERROR",
          "Invalid point detail query.",
          parsed.error?.flatten(),
        );
      }
      c.set("detail", parsed.data);
      if (parsed.data.includeMine === "1") {
        c.set("authUser", await assertActiveUser(c));
        return ownerLimit(c, next);
      }
      await next();
    },
    async (c) => {
      const query = c.get("detail");
      const owner = c.get("authUser");
      const viewer =
        owner ??
        (await getOptionalAuthIdentity(c.env, {
          cookie: c.req.header("cookie"),
          authorization: c.req.header("authorization"),
        }));
      const config = getUgcReadConfig(c.env);
      const { images, comments, mine } = await readPointDetail(c.env, {
        markerId: query.markerId,
        scope: resolveImageScope(c.req.raw, config.ugcUploadPathPrefix, query.scope),
        imageLimit: query.imageLimit ?? DEFAULT_MARKER_IMAGE_LIMIT,
        commentLimit: query.commentLimit ?? 20,
        replyLimit: query.replyLimit ?? 10,
        assetBaseUrl: resolvePublicAssetBaseUrl(c.req.url, config.ugcAssetBaseUrl),
        privateAssetBaseUrl: resolvePrivateAssetBaseUrl(c.req.url),
        viewer: viewer ? { uid: viewer.uid, includeMine: Boolean(owner) } : undefined,
      });
      if (
        images.status === "rejected" &&
        comments.status === "rejected" &&
        (!owner || mine.status === "rejected")
      ) {
        throw new ApiError(503, "DETAIL_UNAVAILABLE", "Point content is temporarily unavailable.");
      }
      function section<T>(name: string, result: PromiseSettledResult<T>) {
        if (result.status === "fulfilled") {
          return { items: result.value };
        }
        const { code, status, message } = toApiError(result.reason);
        console.error("[ugc] section failed", { name, code, requestId: c.get("requestId") });
        return { error: { code, status, message } };
      }
      const partial = [images, comments, mine].some((part) => part.status === "rejected");
      c.header("Cache-Control", "private, no-store");
      if (partial) {
        c.header("x-oem-partial-response", "true");
      }
      return c.json(
        {
          images:
            owner && images.status === "fulfilled"
              ? { items: images.value, partial: false }
              : section("images", images),
          comments: section("comments", comments),
          ...(owner ? { mine: section("mine", mine) } : {}),
        } satisfies z.output<typeof partialDetailResponse>,
        partial ? 207 : 200,
      );
    },
  );
}
