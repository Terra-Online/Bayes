import type { HonoRequest } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { z } from "zod";

import { getImageUploadConfig } from "@/lib/config";
import { ApiError } from "@/lib/errors";
import { jsonBody } from "@/routes/openapi/operation";
import { commentEditSchema, commentSubmissionSchema } from "@/routes/schema/uploads";
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from "@/services/ugc/contract/attachmentLimits";
import type { AppEnv } from "@/types/app";

// Includes UTF-8 comment source, IDs, filename and multipart boundaries.
const FORM_OVERHEAD_BYTES = 64 * 1024;

export const limitCommentUpload = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.req.header("content-type")?.toLowerCase().startsWith("multipart/form-data")) {
    return next();
  }
  const { maxUploadBytes } = getImageUploadConfig(c.env);
  return bodyLimit({
    maxSize: Math.min(MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS * maxUploadBytes) + FORM_OVERHEAD_BYTES,
    onError: () => {
      throw new ApiError(422, "UPLOAD_SIZE_INVALID", "Screenshot upload is too large.", {
        maxBytes: Math.min(MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS * maxUploadBytes),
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
  attachments: z
    .string()
    .describe("Ordered JSON array of {fileIndex, spoiler} or retained {id, spoiler} entries."),
});
const submissionForm = commentSubmissionSchema.merge(fields);
const editForm = commentEditSchema.merge(fields);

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
          properties: {
            ...form.properties,
            file: {
              type: "array" as const,
              maxItems: MAX_ATTACHMENTS,
              items: { type: "string" as const, format: "binary" },
            },
          },
          required: [...(form.required ?? []), "file"],
        },
      },
    },
  };
}

export async function readCommentWriteBody(request: HonoRequest, edit: boolean, publicUid: string) {
  if (!request.header("content-type")?.toLowerCase().startsWith("multipart/form-data")) {
    return { files: [] as File[], payload: await request.json<unknown>().catch(() => null) };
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
  const files = form?.getAll("file") ?? [];
  if (
    !files.length ||
    files.length > MAX_ATTACHMENTS ||
    !files.every((file): file is File => file instanceof File)
  ) {
    throw new ApiError(422, "UPLOAD_FILE_MISSING", "Expected one to ten image files.");
  }
  let attachments: unknown;
  try {
    attachments = JSON.parse(String(form?.get("attachments")));
  } catch {
    throw new ApiError(422, "VALIDATION_ERROR", "Invalid attachment list.");
  }
  return {
    files,
    payload: {
      content: form?.get("content"),
      attachments,
      clientRequestId: form?.get("clientRequestId") ?? undefined,
      ...(edit
        ? { parentSnapshotId: form?.get("parentSnapshotId") }
        : {
            markerId: form?.get("markerId"),
            poiHash: form?.get("poiHash"),
            poiType: form?.get("poiType"),
            parentId: form?.get("parentId") ?? undefined,
          }),
    },
  };
}
