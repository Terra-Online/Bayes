import type { HonoRequest } from "hono";
import { z } from "zod";

import { ApiError } from "@/lib/errors";
import { jsonBody } from "@/routes/openapi/operation";
import { commentEditSchema, commentSubmissionSchema } from "@/routes/schema/uploads";

const fields = z.object({
  content: z.string(),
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

export async function readCommentWriteBody(request: HonoRequest, edit: boolean) {
  if (!request.header("content-type")?.toLowerCase().startsWith("multipart/form-data")) {
    return { payload: await request.json<unknown>().catch(() => null) };
  }

  const form = await request.formData().catch(() => null);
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
            markerId: form?.get("markerId"),
            poiHash: form?.get("poiHash"),
            poiType: form?.get("poiType"),
            parentId: form?.get("parentId") ?? undefined,
          }),
    },
  };
}
