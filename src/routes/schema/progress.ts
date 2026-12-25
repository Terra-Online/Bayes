import { z } from "zod";

import { PROGRESS_HISTORY_LIMIT } from "@/services/progress/model";

// The domain normalizers own manifest hashing, canonical ordering, and patch
// semantics. These HTTP schemas describe their wire inputs without revalidating.
const hashSchema = z
  .string()
  .describe("SHA-256 hex hash of the canonical manifest; trimmed and lowercased by the server.");
export const markerManifestSchema = z.object({
  markerIndexHash: hashSchema,
  pointIds: z.array(z.string()).min(1),
});
export const archiveManifestSchema = z.object({
  archiveIndexHash: hashSchema,
  archiveIds: z.array(z.string().max(256)).min(1).max(20000).describe("Sorted unique archive IDs."),
});
export const markerStateQuerySchema = z.object({ markerIndexHash: hashSchema });
export const archiveStateQuerySchema = z.object({ archiveIndexHash: hashSchema });
export const markerSyncSchema = z.object({
  source: z.enum(["auto", "manual", "overwrite", "import", "exit"]).optional(),
  baseRevision: z
    .string()
    .optional()
    .describe(
      "Revision of the state this patch was prepared against. Use the latest state response; an absent or empty value represents an initial state.",
    ),
  clientMutationId: z
    .string()
    .describe(
      "Identity of this mutation. Reuse with the identical request on a network retry; use a new identity after reconciliation.",
    ),
  markerIndexHash: hashSchema,
  setPointIds: z.array(z.string()).optional(),
  clearPointIds: z.array(z.string()).optional(),
  confirmClearAll: z
    .boolean()
    .optional()
    .describe(
      "Set true only after the user confirms clearing all visible markers at baseRevision.",
    ),
  updatedAt: z.number().min(0).describe("Client modification time in epoch milliseconds."),
});
export const historyQuerySchema = z.object({ version: z.string().optional() });
export const historyResponseSchema = z.union([
  z.object({
    revision: z.string(),
    markerIndexHash: z.string(),
    items: z
      .array(
        z.object({
          version: z.number(),
          total: z.number(),
          createdAt: z.number().nullable(),
          source: z.string(),
          restoredFrom: z.number().nullable(),
          added: z.number().nullable(),
          removed: z.number().nullable(),
        }),
      )
      .max(PROGRESS_HISTORY_LIMIT),
  }),
  z.object({ version: z.number(), pointIds: z.array(z.string()), visible: z.number() }),
]);
export const restoreSchema = markerSyncSchema
  .omit({ source: true, setPointIds: true, clearPointIds: true, confirmClearAll: true })
  .extend({
    targetVersion: z.number().int().positive(),
    baseVersion: z.number().int().positive(),
    baseRevision: hashSchema,
  });
export const archiveSyncSchema = z.object({
  baseRevision: z
    .string()
    .optional()
    .describe(
      "Revision of the state this patch was prepared against. Use the latest state response; an absent or empty value represents an initial state.",
    ),
  clientMutationId: z
    .string()
    .describe(
      "Identity of this mutation. Reuse with the identical request on a network retry; use a new identity after reconciliation.",
    ),
  archiveIndexHash: hashSchema,
  setArchiveIds: z.array(z.string()).max(20000).optional(),
  clearArchiveIds: z.array(z.string()).max(20000).optional(),
  updatedAt: z.number().min(0).describe("Client modification time in epoch milliseconds."),
});
export const markerProgressSchema = z
  .object({
    revision: z
      .string()
      .describe("Opaque concurrency token to send as the next mutation baseRevision."),
    markerIndexHash: z.string(),
    updatedAt: z.number().nullable(),
    pointIds: z.array(z.string()),
    retainedPointIds: z
      .array(z.string())
      .describe(
        "Selected point IDs outside the requested manifest. Preserve them when reconciling progress across manifest changes.",
      ),
  })
  .meta({ ref: "MarkerProgress" });
export const archiveProgressSchema = z
  .object({
    revision: z
      .string()
      .describe("Opaque concurrency token to send as the next mutation baseRevision."),
    archiveIndexHash: z.string(),
    updatedAt: z.number().nullable(),
    archiveIds: z.array(z.string()),
  })
  .meta({ ref: "ArchiveProgress" });
export const markerStateResponseSchema = z.object({ progress: markerProgressSchema });
export const archiveStateResponseSchema = z.object({ progress: archiveProgressSchema });
export const markerSyncResponseSchema = z.object({
  ok: z.literal(true),
  unchanged: z.literal(true).optional(),
  progress: markerProgressSchema.extend({
    pointIds: z
      .array(z.string())
      .optional()
      .describe(
        "When absent, the response acknowledges the mutation without returning the full selected set. Read state when a complete set is needed.",
      ),
  }),
});
export const archiveSyncResponseSchema = z.object({
  ok: z.literal(true),
  unchanged: z.literal(true).optional(),
  progress: archiveProgressSchema.extend({
    archiveIds: z
      .array(z.string())
      .optional()
      .describe(
        "When absent, the response acknowledges the mutation without returning the full selected set. Read state when a complete set is needed.",
      ),
  }),
});
export const markerManifestResponseSchema = z.object({
  ok: z.literal(true),
  manifest: z.object({ markerIndexHash: z.string() }),
});
export const archiveManifestResponseSchema = z.object({
  ok: z.literal(true),
  manifest: z.object({ archiveIndexHash: z.string() }),
});
export const collectionRatesResponseSchema = z.object({
  schemaVersion: z.literal(1),
  asOf: z.number().int().describe("Unix milliseconds at the start of this snapshot."),
  catalogHash: z.string(),
  minimumEligible: z.number().int().describe("Necessary floor, not a sufficient sample size."),
  cohort: z.literal("region-family-v1"),
  maxHalfWidth: z
    .number()
    .describe("Maximum unrounded 95% Wilson half-width in probability units."),
  points: z
    .array(z.tuple([z.string(), z.number().int(), z.number().int()]))
    .describe("Rows of [pointId, marked, eligible]."),
});
export const progressStatsResponseSchema = z.object({
  markerIndexHash: z.string(),
  pointCount: z.number(),
  totalSyncedUsers: z.number(),
  sampleSize: z.number(),
  counts: z.string().describe("Base64-encoded Uint32 counts in manifest order."),
  updatedAt: z.number().nullable(),
});
