import { ApiError } from "@/lib/errors";

export function parseOptionalJson(body: string): unknown {
  if (body === "") {
    return undefined;
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new ApiError(422, "VALIDATION_ERROR", "Malformed JSON body.");
  }
}
