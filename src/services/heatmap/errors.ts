import { ApiError } from "@/lib/errors";

import { recordHeatmapFailure } from "./metrics";

export function heatmapUnavailable(): never {
  recordHeatmapFailure("storage");
  throw new ApiError(503, "HEATMAP_UNAVAILABLE", "The heatmap service is temporarily unavailable.");
}
