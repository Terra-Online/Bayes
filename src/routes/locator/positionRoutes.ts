import { Hono } from "hono";
import type { z } from "zod";

import { ApiError, toApiError } from "@/lib/errors";
import { expectedUidHeader } from "@/routes/binding/owner";
import {
  operation,
  sessionSecurity,
  optionalSessionSecurity,
  jsonResponse,
  apiErrorSchema,
} from "@/routes/openapi/operation";
import * as docs from "@/routes/schema/locator";
import { readPosition } from "@/services/official/locator/position";
import {
  verifyLocatorSocketTicket,
  type LocatorSocketTicketClaims,
} from "@/services/official/locator/ticket";
import type { PositionReadTelemetry } from "@/services/official/locator/types";
import type { AppEnv } from "@/types/app";

import { shouldIncludeBinding } from "./helpers";
import { resolveLocatorIdentity } from "./identity";
import { bridgePositionStream } from "./positionStream";

const positionErrorCodes = [
  "SESSION_REQUIRED",
  "TOKEN_EXPIRED",
  "VALIDATION_ERROR",
  "DEPENDENCY_OVERLOADED",
  "DEPENDENCY_UNAVAILABLE",
  "ENDFIELD_ACCOUNT_NOT_FOUND",
  "ENDFIELD_AUTH_REJECTED",
  "ENDFIELD_BAD_RESPONSE",
  "ENDFIELD_BINDING_ACCOUNT_MISMATCH",
  "ENDFIELD_BINDING_DISABLED",
  "ENDFIELD_BINDING_MISMATCH",
  "ENDFIELD_BINDING_NOT_FOUND",
  "ENDFIELD_CAPTCHA_REQUIRED",
  "ENDFIELD_CODE_MISSING",
  "ENDFIELD_CREDENTIAL_MISSING",
  "ENDFIELD_CREDENTIAL_REJECTED",
  "ENDFIELD_CREDENTIAL_SECRET_MISSING",
  "ENDFIELD_DEVICE_PROFILE_UNAVAILABLE",
  "ENDFIELD_DEVICE_REJECTED",
  "ENDFIELD_GRYPHLINE_TOKEN_INVALID",
  "ENDFIELD_POSITION_UNAVAILABLE",
  "ENDFIELD_POSITION_UPSTREAM_UNAVAILABLE",
  "ENDFIELD_REFRESH_TOKEN_MISSING",
  "ENDFIELD_UPSTREAM_REJECTED",
] as const;

type PositionTelemetry = PositionReadTelemetry & {
  event: "locator.position";
  schemaVersion: 1;
  outcome: "ok" | "error" | "aborted";
  errorCode: (typeof positionErrorCodes)[number] | "INTERNAL_ERROR" | "ABORTED" | null;
};

function readColo(request: Request): string | null {
  const rawColo = (request as Request & { cf?: { colo?: unknown } }).cf?.colo;
  return typeof rawColo === "string" && /^[A-Z]{3}$/.test(rawColo) ? rawColo : null;
}

export function createRoutes() {
  return new Hono<AppEnv<{ requestId: string }>>()
    .get(
      "/position-stream",
      operation("connectPositionStream", "Locator", "Connect to the position WebSocket", {
        errors: [401, 409, 502, 503],
        security: optionalSessionSecurity,
        query: docs.positionStreamQuerySchema,
        description:
          "Upgrade: websocket required. Authenticate with a short-lived ticket or a session. The connection is pinned to the active binding at admission. Identity and upstream failures can be sent as frames after the upgrade. See the client integration guide for the message protocol.",
        responses: {
          101: { description: "WebSocket connection established" },
          426: jsonResponse(apiErrorSchema, "WebSocket upgrade required"),
        },
      }),
      async (c) => {
        if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
          throw new ApiError(
            426,
            "WEBSOCKET_REQUIRED",
            "Use a WebSocket connection for this endpoint.",
          );
        }
        const ticket = c.req.query("ticket");
        let ticketClaims: LocatorSocketTicketClaims | undefined;
        if (ticket !== undefined) {
          const verified = await verifyLocatorSocketTicket(c.env, ticket);
          if (!verified) {
            throw new ApiError(
              401,
              "LOCATOR_SOCKET_TICKET_INVALID",
              "Locator socket ticket is invalid or expired.",
            );
          }
          ticketClaims = verified;
        }
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        bridgePositionStream(server, c.env, {
          resolveIdentity: () => resolveLocatorIdentity(c),
          ticketClaims,
          colo: readColo(c.req.raw),
          includeBinding: shouldIncludeBinding(c),
          heatmapVeto: new URL(c.req.raw.url).searchParams.getAll("heatmap").includes("0"),
          requestId: c.get("requestId"),
          schedule: (task) => c.executionCtx.waitUntil(task),
        });
        return new Response(null, { status: 101, webSocket: client });
      },
    )
    .get(
      "/position",
      operation("getPosition", "Locator", "Read the bound role position", {
        errors: [404, 409, 502, 503, 504],
        security: sessionSecurity,
        query: docs.positionQuerySchema,
        parameters: [expectedUidHeader],
        response: docs.positionResponseSchema,
        description:
          "Requires binding and policy agreement. expectedBindingVersion checks the active selection. socket_ticket=1 issues a short-lived ticket for that selection. Cache state and age are in x-locator-cache and x-locator-age-ms.",
      }),
      async (c) => {
        const colo = readColo(c.req.raw);
        const signal = c.req.raw.signal;
        const telemetry: PositionTelemetry = {
          event: "locator.position",
          schemaVersion: 1,
          provider: null,
          colo,
          cacheState: null,
          bindingLoadMs: null,
          ticketIssueMs: null,
          upstreamHttpMs: null,
          upstreamSocketMs: null,
          recoveryMs: null,
          stages: {
            activeSelectionChecks: 0,
            activeSelectionMs: null,
            httpAttempts: 0,
            socketAttempts: 0,
            socketTokenMs: null,
            socketUpgradeMs: null,
            socketAuthAckAfterUpgradeMs: null,
            socketFirstPositionAfterUpgradeMs: null,
          },
          outcome: "ok",
          errorCode: null,
        };
        try {
          const identity = await resolveLocatorIdentity(c, c.req.header(expectedUidHeader.name));
          // Preserve legacy flag handling while validating the version argument.
          const parsed = docs.positionQuerySchema.safeParse({
            expectedBindingVersion: c.req.query("expectedBindingVersion"),
          });
          if (!parsed.success) {
            throw new ApiError(
              422,
              "VALIDATION_ERROR",
              "Invalid position query.",
              parsed.error.flatten(),
            );
          }
          const result = await readPosition(
            {
              identity,
              expectedBindingVersion: parsed.data.expectedBindingVersion,
              includeSocketTicket: c.req.query("socket_ticket") === "1",
              heatmapVeto: new URL(c.req.raw.url).searchParams.getAll("heatmap").includes("0"),
              signal,
              colo,
            },
            c.env,
            telemetry,
          );
          if (result.backgroundRefresh) {
            c.executionCtx.waitUntil(result.backgroundRefresh);
          }
          if (result.heatmapSample) {
            c.executionCtx.waitUntil(result.heatmapSample);
          }
          const response = c.json({
            data: result.data,
            ...(result.socketTicket ? { socketTicket: result.socketTicket } : {}),
            ...(shouldIncludeBinding(c) ? { binding: result.binding } : {}),
          } satisfies z.output<typeof docs.positionResponseSchema>);
          response.headers.set("cache-control", "private, no-store");
          response.headers.set("x-locator-cache", result.cacheState);
          response.headers.set("x-locator-age-ms", String(result.ageMs));
          return response;
        } catch (error) {
          if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
            telemetry.outcome = "aborted";
            telemetry.errorCode = "ABORTED";
          } else {
            telemetry.outcome = "error";
            const { code } = toApiError(error);
            telemetry.errorCode =
              positionErrorCodes.find((allowed) => allowed === code) ?? "INTERNAL_ERROR";
          }
          throw error;
        } finally {
          // eslint-disable-next-line no-console -- Locator measurements contain only the fields declared above.
          console.log(telemetry);
        }
      },
    );
}
