import { Hono } from "hono";
import { z } from "zod";

import { getUgcReadConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { rateLimit } from "@/middleware/rate-limit";
import { readPublicImagesFromWorkersCache } from "@/publicRead/client/client";
import { resolvePublicImageCacheNamespace } from "@/publicRead/client/scope";
import { getPublicImageById } from "@/repositories/submission/getPublicImage";
import {
  listActiveImagesByMarker,
  listUserImagesByMarker,
} from "@/repositories/submission/listImages";
import { sessionSecurity, optionalSessionSecurity, jsonResponse } from "@/routes/openapi/operation";
import * as docs from "@/routes/schema/uploads";
import { imageQuerySchema, imagesQuerySchema } from "@/routes/schema/uploads";
import { queryOperation, type QueryDomain } from "@/routes/ugc/queryOperation";
import { DEFAULT_MARKER_IMAGE_LIMIT } from "@/services/ugc/contract/imageLimits";
import { readImageViewerFeed } from "@/services/ugc/read/feeds";
import { readImageSections } from "@/services/ugc/read/imageSections";
import type { AppEnv } from "@/types/app";

import { getOptionalAuthIdentity, hasAuthCredentials, requireMarkerIds } from "./helpers";
import { imageListRateLimit, parseImageListAccess, requireActiveUser } from "./middleware";
import { imageSectionsResponse, publicReadResponse, viewerReadResponse } from "./responses";
import { resolveImageScope, resolvePrivateAssetBaseUrl, resolvePublicAssetBaseUrl } from "./scope";

export function createRoutes(domain: QueryDomain) {
  const read = queryOperation(domain);
  return (
    new Hono<AppEnv<{ requestId: string }>>()
      .get(
        "/images/mine",
        read("images/mine", "listMyImages", "Images", "List own images by marker", {
          errors: [429, 503],
          security: sessionSecurity,
          query: docs.imagesQuerySchema,
          response: docs.userImageListSchema,
          description: "Active user required. markerId and markerIds are optional for own images.",
        }),
        requireActiveUser,
        rateLimit("auth"),
        async (c) => {
          const user = c.get("authUser");

          const parsed = imagesQuerySchema.safeParse({
            markerId: c.req.query("markerId"),
            markerIds: c.req.query("markerIds"),
            scope: c.req.query("scope"),
            limit: c.req.query("limit"),
            publicOnly: c.req.query("publicOnly") === "1" ? "1" : undefined,
          });
          if (!parsed.success) {
            throw new ApiError(
              422,
              "VALIDATION_ERROR",
              "Invalid image query.",
              parsed.error.flatten(),
            );
          }

          const ids = requireMarkerIds(parsed.data, false);
          const config = getUgcReadConfig(c.env);
          const scope = resolveImageScope(c.req.raw, config.ugcUploadPathPrefix, parsed.data.scope);
          const items = await listUserImagesByMarker(c.env.DB, {
            userId: user.uid,
            markerIds: ids,
            assetBaseUrl: resolvePublicAssetBaseUrl(c.req.url, config.ugcAssetBaseUrl),
            privateAssetBaseUrl: resolvePrivateAssetBaseUrl(c.req.url),
            pathPrefix: scope.pathPrefix,
            excludePathPrefix: scope.excludePathPrefix,
            limit: parsed.data.limit,
          });

          const response = c.json({ items } satisfies z.output<typeof docs.userImageListSchema>);
          response.headers.set("Cache-Control", "private, no-store");
          return response;
        },
      )
      // Keep after /images/mine so "mine" is not treated as an image ID.
      .get(
        "/images/:id",
        read("images/{id}", "getImage", "Images", "Read a public image", {
          errors: [404, 429, 503],
          security: optionalSessionSecurity,
          query: docs.imageQuerySchema,
          response: docs.imageItemSchema,
          description:
            "Session credentials add viewer data when valid; invalid credentials fall back to the anonymous view.",
        }),
        rateLimit("public"),
        async (c) => {
          const parsed = imageQuerySchema.safeParse({
            markerId: c.req.query("markerId"),
            scope: c.req.query("scope"),
          });
          if (!parsed.success) {
            throw new ApiError(
              422,
              "VALIDATION_ERROR",
              "Invalid image query.",
              parsed.error.flatten(),
            );
          }

          const config = getUgcReadConfig(c.env);
          const scope = resolveImageScope(c.req.raw, config.ugcUploadPathPrefix, parsed.data.scope);
          const identity = await getOptionalAuthIdentity(c.env, {
            cookie: c.req.header("cookie"),
            authorization: c.req.header("authorization"),
          });
          const item = await getPublicImageById(c.env.DB, {
            id: c.req.param("id"),
            markerId: parsed.data.markerId,
            assetBaseUrl: resolvePublicAssetBaseUrl(c.req.url, config.ugcAssetBaseUrl),
            ...scope,
            viewerUserId: identity?.uid,
          });
          if (!item) {
            throw new ApiError(404, "NOT_FOUND", "Image not found.");
          }
          const response = c.json({ item } satisfies z.output<typeof docs.imageItemSchema>);
          response.headers.set("Cache-Control", "private, no-store");
          return response;
        },
      )
      .get(
        "/images",
        read("images", "listImages", "Images", "List images by marker", {
          errors: [401, 403, 429, 503],
          security: optionalSessionSecurity,
          query: docs.imageListQuerySchema,
          description:
            "Supply markerId or comma-separated markerIds. publicOnly=1 skips viewer data and allows complete reads to be cached. Ordinary reads use private, no-store and fall back to the anonymous view when session credentials are invalid. includeMine=1 requires an active user (401/403 on access failure) and returns images and mine sections. A 200 list can still be partial. For 207 responses, inspect both section errors and images.partial; preserve every successful section and marker result.",
          responses: {
            200: jsonResponse(z.union([docs.publicImageListSchema, docs.imageSectionsSchema])),
            207: jsonResponse(docs.imageSectionsSchema, "One or more sections are incomplete"),
          },
        }),
        parseImageListAccess,
        imageListRateLimit,
        async (c) => {
          const access = c.get("imageListAccess");
          const query = c.req.query();
          const parsed = docs.imageListQuerySchema.safeParse({
            ...query,
            publicOnly:
              access.kind === "includeMine" || query.publicOnly === "1"
                ? query.publicOnly
                : undefined,
          });
          if (!parsed.success) {
            throw new ApiError(
              422,
              "VALIDATION_ERROR",
              "Invalid image query.",
              parsed.error.flatten(),
            );
          }
          const detail = parsed.data.view === "detail";
          if (
            detail &&
            (!parsed.data.markerId || parsed.data.markerIds !== undefined || parsed.data.publicOnly)
          ) {
            throw new ApiError(
              422,
              "VALIDATION_ERROR",
              "Detail reads require one markerId and cannot use publicOnly.",
            );
          }
          const ids = requireMarkerIds(parsed.data);
          const config = getUgcReadConfig(c.env);
          const scope = resolveImageScope(c.req.raw, config.ugcUploadPathPrefix, parsed.data.scope);
          const limit = parsed.data.limit ?? DEFAULT_MARKER_IMAGE_LIMIT;
          const assetBaseUrl = resolvePublicAssetBaseUrl(c.req.url, config.ugcAssetBaseUrl);

          if (access.kind === "includeMine") {
            const result = await readImageSections(c.env, {
              viewerUserId: access.user.uid,
              markerIds: ids,
              limit,
              scope,
              assetBaseUrl,
              privateAssetBaseUrl: resolvePrivateAssetBaseUrl(c.req.url),
              detail,
            });
            return imageSectionsResponse(result, c.get("requestId"));
          }

          const publicOnly = parsed.data.publicOnly === "1";
          const credentials = publicOnly
            ? {}
            : {
                cookie: c.req.header("cookie"),
                authorization: c.req.header("authorization"),
              };
          if (detail) {
            const identity = await getOptionalAuthIdentity(c.env, credentials);
            const items = await listActiveImagesByMarker(c.env.DB, {
              markerIds: ids,
              assetBaseUrl,
              limit,
              ...scope,
              viewerUserId: identity?.uid,
            });
            c.header("Cache-Control", "private, no-store");
            return c.json({ items } satisfies z.output<typeof docs.publicImageListSchema>);
          }

          const publicResponsePromise = readPublicImagesFromWorkersCache({
            markerIds: ids,
            limit,
            cacheNamespace: resolvePublicImageCacheNamespace(scope),
            assetBaseUrl,
          });

          if (publicOnly || !hasAuthCredentials(credentials)) {
            return publicReadResponse(await publicResponsePromise, publicOnly);
          }

          const [publicResponse, identity] = await Promise.all([
            publicResponsePromise,
            getOptionalAuthIdentity(c.env, credentials),
          ]);
          if (!identity || !publicResponse.ok) {
            return publicReadResponse(publicResponse);
          }

          const { payload } = publicResponse;
          const images = await readImageViewerFeed(c.env.DB, {
            viewerUserId: identity.uid,
            markerIds: ids,
            publicImages: payload.items,
            scope,
          });

          return viewerReadResponse(publicResponse, images);
        },
      )
  );
}
