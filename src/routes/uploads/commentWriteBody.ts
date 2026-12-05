import type { HonoRequest } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { z } from "zod";

import { getImageUploadConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { jsonBody } from "@/routes/openapi/operation";
import { commentEditSchema, commentSubmissionSchema } from "@/routes/schema/uploads";
import type { AppEnv } from "@/types/app";

// Includes UTF-8 comment source, IDs, filename and multipart boundaries.
const FORM_OVERHEAD_BYTES = 64 * 1024;

export const limitCommentUpload = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.req.header("content-type")?.toLowerCase().startsWith("multipart/form-data")) {
    return next();
  }
  const { maxUploadBytes } = getImageUploadConfig(c.env);
  return bodyLimit({
    maxSize: maxUploadBytes + FORM_OVERHEAD_BYTES,
    onError: () => {
      throw new ApiError(422, "UPLOAD_SIZE_INVALID", "Screenshot upload is too large.", {
        maxBytes: maxUploadBytes,
      });
    },
  })(c, next);
});

const fields = z.object({
  content: z.string(),
  expectedPublicUid: z
    .string()
    .optional()
    .describe("Public UID of the account that selected the file."),
  spoiler: z.enum(["true", "false"]).optional(),
});
const submissionForm = commentSubmissionSchema.merge(fields);
const editForm = commentEditSchema.omit({ attachment: true }).merge(fields);

export function commentWriteBody(edit: boolean) {
  const json = jsonBody(edit ? commentEditSchema : commentSubmissionSchema);
  const form = z.toJSONSchema(edit ? editForm : submissionForm);
  return {
    ...json,
    content: {
      ...json.content,
      "multipart/form-data": {
        schema: {
          type: "object" as const,
          properties: { ...form.properties, file: { type: "string" as const, format: "binary" } },
          required: [...(form.required ?? []), "file"],
        },
      },
    },
  };
}

export async function readCommentWriteBody(request: HonoRequest, edit: boolean, publicUid: string) {
  if (!request.header("content-type")?.toLowerCase().startsWith("multipart/form-data")) {
    return { payload: await request.json<unknown>().catch(() => null) };
  }

  const form = await request.formData().catch((error: unknown) => {
    // Invalid multipart is a TypeError. Let the body limiter handle stream overruns.
    if (error instanceof TypeError) {
      return null;
    }
    throw error;
  });
  const expectedPublicUid = form?.get("expectedPublicUid");
  if (expectedPublicUid != null && expectedPublicUid !== publicUid) {
    throw new ApiError(
      409,
      "COMMENT_ACCOUNT_CHANGED",
      "The signed-in account changed before upload.",
    );
  }
  const files = form?.getAll("file");
  const file = files?.[0];
  if (files?.length !== 1 || !(file instanceof File)) {
    throw new ApiError(422, "UPLOAD_FILE_MISSING", "Exactly one image file is required.");
  }
  const spoiler = fields.shape.spoiler.safeParse(form?.get("spoiler") ?? undefined);
  if (!spoiler.success) {
    throw new ApiError(422, "VALIDATION_ERROR", "Invalid attachment spoiler flag.");
  }
  return {
    file,
    spoiler: spoiler.data === "true",
    payload: {
      content: form?.get("content"),
      ...(edit
        ? { parentSnapshotId: form?.get("parentSnapshotId") }
        : {
            clientRequestId: form?.get("clientRequestId") ?? undefined,
            markerId: form?.get("markerId"),
            poiHash: form?.get("poiHash"),
            poiType: form?.get("poiType"),
            parentId: form?.get("parentId") ?? undefined,
          }),
    },
  };
}
