import { Hono } from "hono";
import type { z } from "zod";

import { getUgcReadConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { rateLimit } from "@/middleware/rate-limit";
import { readPublicCommentsFromWorkersCache } from "@/publicRead/client/client";
import { resolvePublicCommentCacheNamespace } from "@/publicRead/client/scope";
import { getCommentAttachment } from "@/repositories/submission/imageAssets";
import { listUserCommentsByMarker } from "@/repositories/submission/listComments";
import { operation, sessionSecurity, optionalSessionSecurity } from "@/routes/openapi/operation";
import * as docs from "@/routes/schema/uploads";
import { commentQuerySchema, commentsQuerySchema } from "@/routes/schema/uploads";
import { queryOperation, type QueryDomain } from "@/routes/ugc/queryOperation";
import { readCommentContext, readCommentViewerFeed } from "@/services/ugc/read/feeds";
import type { AppEnv } from "@/types/app";

import { getOptionalAuthIdentity, hasAuthCredentials, requireMarkerIds } from "./helpers";
import { requireActiveUser } from "./middleware";
import { publicReadResponse, viewerReadResponse } from "./responses";
import { resolveImageScope } from "./scope";

export function createQueries(domain: QueryDomain) {
  const read = queryOperation(domain);
  return (
    new Hono<AppEnv<{ requestId: string }>>()
      .get(
        "/comments/mine",
        read("comments/mine", "listMyComments", "Comments", "List own comments by marker", {
          errors: [429, 503],
          security: sessionSecurity,
          query: docs.commentsQuerySchema,
          response: docs.userCommentListSchema,
          description: "Active user required. Supply markerId or comma-separated markerIds.",
        }),
        requireActiveUser,
        rateLimit("auth"),
        async (c) => {
          const user = c.get("authUser");

          const parsed = commentsQuerySchema.safeParse({
            markerId: c.req.query("markerId"),
            markerIds: c.req.query("markerIds"),
            scope: c.req.query("scope"),
            limit: c.req.query("limit"),
            replyLimit: c.req.query("replyLimit"),
            publicOnly: c.req.query("publicOnly") === "1" ? "1" : undefined,
          });
          if (!parsed.success) {
            throw new ApiError(
              422,
              "VALIDATION_ERROR",
              "Invalid comment query.",
              parsed.error.flatten(),
            );
          }

          const ids = requireMarkerIds(parsed.data);
          const items = await listUserCommentsByMarker(c.env.DB, {
            userId: user.uid,
            markerIds: ids,
            limit: parsed.data.limit ?? 50,
          });

          const response = c.json({ items } satisfies z.output<typeof docs.userCommentListSchema>);
          response.headers.set("Cache-Control", "private, no-store");
          return response;
        },
      )
      .get(
        "/comments",
        read("comments", "listComments", "Comments", "List public comment trees", {
          errors: [429, 503],
          security: optionalSessionSecurity,
          query: docs.commentsQuerySchema,
          response: docs.publicCommentListSchema,
          description:
            "Supply markerId or comma-separated markerIds. A signed-in viewer may see their own pending comments and edits; their presence does not establish public visibility. publicOnly=1 returns the public view without viewer data and allows complete reads to be cached. Ordinary reads use private, no-store. Invalid session credentials fall back to the anonymous view. limit caps root branches; replyLimit caps branches per parent. Hidden connectors appear as placeholders.",
        }),
        rateLimit("public"),
        async (c) => {
          const parsed = commentsQuerySchema.safeParse({
            markerId: c.req.query("markerId"),
            markerIds: c.req.query("markerIds"),
            scope: c.req.query("scope"),
            limit: c.req.query("limit"),
            replyLimit: c.req.query("replyLimit"),
            publicOnly: c.req.query("publicOnly") === "1" ? "1" : undefined,
          });
          if (!parsed.success) {
            throw new ApiError(
              422,
              "VALIDATION_ERROR",
              "Invalid comment query.",
              parsed.error.flatten(),
            );
          }

          const ids = requireMarkerIds(parsed.data);
          const limit = parsed.data.limit ?? 20;
          const replyLimit = parsed.data.replyLimit ?? 3;
          const cacheNamespace = resolvePublicCommentCacheNamespace(
            resolveImageScope(
              c.req.raw,
              getUgcReadConfig(c.env).ugcUploadPathPrefix,
              parsed.data.scope,
            ),
          );
          const publicResponsePromise = readPublicCommentsFromWorkersCache({
            markerIds: ids,
            limit,
            replyLimit,
            cacheNamespace,
          });

          if (parsed.data.publicOnly === "1") {
            return publicReadResponse(await publicResponsePromise, true);
          }
          const credentials = {
            cookie: c.req.header("cookie"),
            authorization: c.req.header("authorization"),
          };
          if (!hasAuthCredentials(credentials)) {
            return publicReadResponse(await publicResponsePromise);
          }

          const [publicResponse, identity] = await Promise.all([
            publicResponsePromise,
            getOptionalAuthIdentity(c.env, credentials),
          ]);
          if (!identity || !publicResponse.ok) {
            return publicReadResponse(publicResponse);
          }

          const { payload } = publicResponse;
          const items = await readCommentViewerFeed(c.env.DB, {
            markerIds: ids,
            viewerUserId: identity.uid,
            publicComments: payload.items,
          });

          return viewerReadResponse(publicResponse, items);
        },
      )
      // Keep after /comments/mine so "mine" is not treated as a comment ID.
      .get(
        "/comments/:id",
        read("comments/{id}", "getCommentContext", "Comments", "Read a comment and its context", {
          errors: [404, 429, 503],
          security: optionalSessionSecurity,
          query: docs.commentQuerySchema,
          response: docs.commentItemSchema,
          description:
            "Invalid session credentials fall back to the anonymous view. path includes ancestors and the target; replies contains bounded descendants. Hidden targets and connectors use the placeholder node type.",
        }),
        rateLimit("public"),
        async (c) => {
          const parsed = commentQuerySchema.safeParse({
            markerId: c.req.query("markerId"),
          });
          if (!parsed.success) {
            throw new ApiError(
              422,
              "VALIDATION_ERROR",
              "Invalid comment query.",
              parsed.error.flatten(),
            );
          }

          const identity = await getOptionalAuthIdentity(c.env, {
            cookie: c.req.header("cookie"),
            authorization: c.req.header("authorization"),
          });
          const item = await readCommentContext(c.env.DB, {
            id: c.req.param("id"),
            markerId: parsed.data.markerId,
            ...(identity ? { viewerUserId: identity.uid } : {}),
          });
          if (!item) {
            throw new ApiError(404, "COMMENT_NOT_FOUND", "Comment not found.");
          }

          const response = c.json({ item } satisfies z.output<typeof docs.commentItemSchema>);
          response.headers.set("Cache-Control", "private, no-store");
          return response;
        },
      )
  );
}

// Attachments are durable file URLs and stay on the uploads host path.
export function createRoutes() {
  return createQueries("uploads").get(
    "/comments/:id/snapshots/:snapshotId/attachments/:attachmentId",
    operation("getCommentAttachment", "Comments", "Read a comment screenshot", {
      parameters: [{ in: "header", name: "If-None-Match", schema: { type: "string" } }],
      errors: [404, 429, 503],
      security: optionalSessionSecurity,
      description:
        "Serves public versions, the uploader's pending version, or the unchanged public screenshot on an administrator's own pending edit.",
      responses: {
        304: { description: "Public attachment unchanged" },
        200: {
          description: "Screenshot bytes",
          content: { "image/*": { schema: { type: "string", format: "binary" } } },
        },
      },
    }),
    rateLimit("public"),
    async (c) => {
      const identity = await getOptionalAuthIdentity(c.env, {
        cookie: c.req.header("cookie"),
        authorization: c.req.header("authorization"),
      });
      const attachment = await getCommentAttachment(
        c.env.DB,
        c.req.param("id"),
        c.req.param("snapshotId"),
        c.req.param("attachmentId"),
        identity?.uid,
      );
      if (!attachment) {
        throw new ApiError(404, "IMAGE_NOT_FOUND", "Comment screenshot was not found.");
      }
      return commentImage(c.env.UGC_BUCKET, attachment, c.req.raw, (task) =>
        c.executionCtx.waitUntil(task),
      );
    },
  );
}

async function commentImage(
  bucket: R2Bucket,
  image: { filePath: string; mimeType: string; published: number },
  request: Request,
  defer: (task: Promise<void>) => void,
) {
  // Authorization always precedes the internal byte cache, including conditional reads.
  const headers = new Headers({
    "Content-Type": image.mimeType,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": image.published ? "private, no-cache" : "private, no-store",
  });
  const cache =
    image.published && typeof caches !== "undefined"
      ? await caches.open("comment-images").catch(() => null)
      : null;
  const key = new URL("/_internal/" + image.filePath, request.url).href;
  if (image.published) {
    const etag = '"' + image.filePath.split("/").at(-1) + '"';
    headers.set("ETag", etag);
    if (request.headers.get("If-None-Match") === etag) {
      return new Response(null, { status: 304, headers });
    }
    const hit = await cache?.match(key).catch(() => undefined);
    if (hit) {
      return new Response(hit.body, { headers });
    }
  }
  const object = await bucket.get(image.filePath);
  if (!object) {
    throw new ApiError(404, "IMAGE_NOT_FOUND", "Comment screenshot was not found.");
  }
  const response = new Response(object.body, { headers });
  if (cache) {
    const copy = response.clone();
    copy.headers.set("Cache-Control", "public, max-age=2592000");
    defer(cache.put(key, copy).catch(() => undefined));
  }
  return response;
}
