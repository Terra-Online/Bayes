import { z } from "zod";

import { providerSchema } from "@/services/official/contract/provider";

const expectedUid = z
  .string()
  .min(1)
  .max(32)
  .optional()
  .describe(
    "Public UID confirmed before binding. Send the same UID at exchange and role selection. An account change returns 409 ENDFIELD_BINDING_ACCOUNT_MISMATCH.",
  );

export const exchangeTokenSchema = z.object({
  provider: providerSchema,
  token: z.string().trim().min(8).max(4096),
  expectedUid,
  deviceId: z
    .string()
    .trim()
    .regex(/^(?:B)?[A-Za-z0-9+/=_-]{20,256}$/)
    .optional(),
});

export const exchangeCodeSchema = z.object({
  provider: providerSchema,
  code: z.string().trim().min(4).max(4096),
  expectedUid,
  deviceId: z
    .string()
    .trim()
    .regex(/^(?:B)?[A-Za-z0-9+/=_-]{20,256}$/)
    .optional(),
});

export const bindRoleSchema = z.object({
  flowId: z.string().trim().min(16).max(128),
  serverId: z.number().int().positive(),
  roleId: z.string().trim().min(1).max(128),
  expectedUid,
});

export const boundPublicBindingSchema = z.object({
  bound: z.literal(true),
  enabled: z.boolean(),
  provider: providerSchema,
  serverId: z.number(),
  roleId: z.string(),
  bindingVersion: z.number().int().positive(),
  nickname: z.string(),
  serverName: z.string(),
  updatedAt: z.string(),
});

export const publicBindingSchema = z
  .union([
    z.object({ bound: z.literal(false), enabled: z.literal(false) }),
    boundPublicBindingSchema,
  ])
  .meta({ ref: "Binding" });
export const bindingResponseSchema = z.object({ binding: publicBindingSchema });
export const bindingMutationResponseSchema = bindingResponseSchema.extend({ ok: z.literal(true) });
export const bindingExchangeResponseSchema = z.object({
  flowId: z.string(),
  roles: z.array(
    z.object({
      serverId: z.number(),
      roleId: z.string(),
      nickname: z.string(),
      level: z.number(),
      serverType: z.string(),
      serverName: z.string(),
      isDefault: z.boolean(),
    }),
  ),
});

export const bindingRoleSummarySchema = z.object({
  accountId: z.string().min(1),
  provider: providerSchema,
  serverId: z.number().int().positive(),
  roleId: z.string().min(1),
  nickname: z.string(),
  level: z.number().int().nonnegative(),
  serverType: z.string(),
  serverName: z.string(),
  isDefault: z.boolean(),
  needsReauth: z.boolean(),
  updatedAt: z.string(),
});
export const bindingRolesResponseSchema = z.object({
  binding: publicBindingSchema,
  roles: z.array(bindingRoleSummarySchema),
  catalogSynced: z.boolean(),
  needsReauth: z.boolean(),
});
export const refreshBindingRolesBodySchema = z
  .object({ accountId: z.string().trim().min(1).max(256).optional() })
  .strict()
  .optional();
export const refreshBindingRolesResponseSchema = bindingRolesResponseSchema.extend({
  results: z.array(
    z.object({
      accountId: z.string().min(1),
      status: z.enum(["synced", "needsReauth", "unavailable"]),
    }),
  ),
});
export const switchRoleSchema = z
  .object({
    provider: providerSchema,
    serverId: z.number().int().positive(),
    roleId: z.string().trim().min(1).max(128),
    expectedVersion: z.number().int().positive().optional(),
  })
  .strict();
export const switchRoleResponseSchema = z.object({
  ok: z.literal(true),
  binding: boundPublicBindingSchema,
  roles: z.array(bindingRoleSummarySchema),
});
export const unlinkBindingBodySchema = z.object({}).strict().optional();

export const officialMarksQuerySchema = z.object({
  expectedVersion: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().positive())
    .optional(),
});
export const officialMarksResponseSchema = z.object({
  binding: publicBindingSchema,
  timestamp: z.string(),
  markedIds: z.array(z.string()),
  pointIds: z.array(z.string()),
  markers: z.array(z.object({ id: z.string(), isUserMarked: z.boolean() })),
  raw: z
    .object({
      map01: z.object({ code: z.number(), message: z.string().optional(), data: z.unknown() }),
      map02: z.object({ code: z.number(), message: z.string().optional(), data: z.unknown() }),
    })
    .describe(
      "Upstream-owned map payloads; clients should use pointIds and markers for the stable Bayes representation.",
    ),
});
