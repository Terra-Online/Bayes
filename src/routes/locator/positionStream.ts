import {
  createPositionStream,
  type PositionStreamCloseReason,
} from "@/services/official/locator/stream";
import type { LocatorSocketTicketClaims } from "@/services/official/locator/ticket";
import type { LocatorIdentity } from "@/services/official/locator/types";
import { observePositionStream } from "@/services/serviceUsage";
import type { Bindings } from "@/types/app";

import { serializeLocatorError } from "./helpers";

function classifyClientClose(event: CloseEvent): PositionStreamCloseReason {
  if (event.reason === "locator stopped") {
    return "client-stopped";
  }
  if (event.reason === "locator disposed" || event.reason === "page hidden") {
    return "page-lifecycle";
  }
  if (event.reason === "locator upstream state changed") {
    return "client-recovery";
  }
  return "client-closed";
}

export function bridgePositionStream(
  server: WebSocket,
  env: Bindings,
  options: {
    resolveIdentity(): Promise<LocatorIdentity>;
    ticketClaims?: LocatorSocketTicketClaims;
    colo: string | null;
    includeBinding: boolean;
    heatmapVeto?: boolean;
    requestId: string;
    schedule(task: Promise<unknown>): void;
  },
): void {
  let counted = false;
  let connected = false;
  const stream = createPositionStream(
    {
      resolveIdentity: options.resolveIdentity,
      ticketClaims: options.ticketClaims,
      colo: options.colo,
      heatmapVeto: options.heatmapVeto,
    },
    env,
    {
      onEvent(event) {
        let payload: unknown = event;
        if (event.type === "error") {
          payload = {
            type: "error",
            error: serializeLocatorError(event.error, options.requestId),
            requestId: options.requestId,
          };
        } else if (event.type === "position") {
          payload = options.includeBinding
            ? { type: "position", data: event.data, binding: event.binding }
            : { type: "position", data: event.data };
        }
        server.send(JSON.stringify(payload));
        if (event.type === "status" && event.status === "connected") {
          connected = true;
        }
        if (!counted && event.type === "position") {
          counted = true;
          options.schedule(observePositionStream(env.DB, "first_position"));
        }
      },
      onClose(code, reason) {
        if (connected && !counted) {
          counted = true;
          options.schedule(observePositionStream(env.DB, "closed_without_position"));
        }
        server.removeEventListener("close", onClientClose);
        server.removeEventListener("error", onClientError);
        server.removeEventListener("message", onClientMessage);
        try {
          server.close(code, reason);
        } catch {
          // Peer may already be closed.
        }
      },
      schedule: options.schedule,
    },
  );
  function onClientClose(event: CloseEvent) {
    stream.close(event.code || 1000, classifyClientClose(event));
  }
  function onClientError() {
    stream.close(1011, "client-error");
  }
  function onClientMessage(event: MessageEvent) {
    if (event.data === "close") {
      stream.close(1000, "client-command");
    }
  }
  server.accept();
  server.addEventListener("close", onClientClose);
  server.addEventListener("error", onClientError);
  server.addEventListener("message", onClientMessage);
  options.schedule(stream.start());
}
