import { z } from "zod";

import { providerSchema } from "@/services/official/contract/provider";

import { publicBindingSchema } from "./binding";

const noticeVersion = z.string().trim().min(1).max(64);
const heatmapRevision = z.number().int().nonnegative();
const heatmapQuery = z
  .literal("0")
  .optional()
  .describe("Veto collection for this request and any socket ticket it issues.");

export const agreeSchema = z
  .object({
    provider: providerSchema.optional(),
    serverId: z.union([z.number().int().positive(), z.string().trim().min(1).max(64)]).optional(),
    roleId: z.string().trim().min(1).max(128).optional(),
    bindingVersion: z.number().int().positive().optional(),
    heatmapEnabled: z.boolean().optional(),
    heatmapRevision: heatmapRevision.optional(),
    noticeVersion: noticeVersion.optional(),
  })
  .refine(
    ({ heatmapEnabled, heatmapRevision }) => {
      return heatmapEnabled === undefined || heatmapRevision !== undefined;
    },
    { path: ["heatmapRevision"], message: "Send the heatmap preference revision last read." },
  )
  .optional();

export const positionQuerySchema = z.object({
  expectedBindingVersion: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int().positive())
    .optional(),
  socket_ticket: z.enum(["1"]).optional(),
  binding: z.enum(["1", "true"]).optional(),
  includeBinding: z.enum(["1", "true"]).optional(),
  heatmap: heatmapQuery,
});
export const positionStreamQuerySchema = z.object({
  ticket: z.string().optional(),
  binding: z.enum(["1", "true"]).optional(),
  includeBinding: z.enum(["1", "true"]).optional(),
  heatmap: heatmapQuery,
});
export const positionDataSchema = z.object({
  pos: z.object({ x: z.number(), y: z.number(), z: z.number() }),
  levelId: z.string(),
  isOnline: z.boolean(),
  mapId: z.string(),
});
export const positionResponseSchema = z.object({
  data: positionDataSchema,
  socketTicket: z.string().optional(),
  binding: publicBindingSchema.optional(),
});
export const policyResponseSchema = z.object({ ok: z.literal(true), binding: publicBindingSchema });

export const heatmapPreferenceQuerySchema = z.object({
  includeUid: z.literal("1").optional().describe("Include the signed-in account's public UID."),
});

export const heatmapPreferenceUpdateSchema = z.object({
  enabled: z.boolean(),
  revision: heatmapRevision,
  noticeVersion: noticeVersion.optional(),
  expectedUid: z.string().min(1).max(32).optional().describe("Public UID from the client session."),
});

export const heatmapPreferenceSchema = z.object({
  enabled: z.boolean(),
  revision: z.number().int().nonnegative().describe("Zero means no preference has been saved."),
  noticeVersion,
  changedAt: z.iso.datetime().optional(),
});

export const heatmapPreferenceReadSchema = heatmapPreferenceSchema.extend({
  uid: z.string().optional().describe("Returned only with includeUid=1."),
});
