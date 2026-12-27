import { z } from "zod";

import {
  commentsQuerySchema,
  imagesQuerySchema,
  publicCommentListSchema,
  publicImageListSchema,
  sectionErrorSchema,
  userImageListSchema,
} from "./uploads";

export const detailQuery = z.strictObject({
  markerId: imagesQuerySchema.shape.markerId.unwrap().trim().min(1),
  scope: imagesQuerySchema.shape.scope,
  includeMine: z
    .enum(["0", "1"])
    .optional()
    .describe("1 requires an active user and adds the mine section."),
  imageLimit: imagesQuerySchema.shape.limit.describe("Images per section. Defaults to 6."),
  commentLimit: commentsQuerySchema.shape.limit.describe("Root comments. Defaults to 20."),
  replyLimit: commentsQuerySchema.shape.replyLimit.describe("Replies per parent. Defaults to 10."),
});

export const detailResponse = z.object({
  images: publicImageListSchema,
  mine: userImageListSchema.optional(),
  comments: publicCommentListSchema,
});

export const partialDetailResponse = z.object({
  images: z.union([publicImageListSchema, sectionErrorSchema]),
  mine: z.union([userImageListSchema, sectionErrorSchema]).optional(),
  comments: z.union([publicCommentListSchema, sectionErrorSchema]),
});

export const previewsQuery = z.strictObject({
  markerIds: imagesQuerySchema.shape.markerIds
    .unwrap()
    .min(1)
    .describe("Comma-separated marker IDs. At most 100 distinct IDs, in request order."),
  scope: imagesQuerySchema.shape.scope,
});

export const previewsResponse = publicImageListSchema.extend({
  items: z.array(
    z.union([
      z.object({ markerId: z.string(), imageId: z.string(), url: z.string() }),
      z.object({ markerId: z.string(), imageId: z.null(), url: z.null() }),
    ]),
  ),
});
