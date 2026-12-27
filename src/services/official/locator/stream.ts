import { ApiError } from "@/lib/errors";
import type { BindingSelection } from "@/repositories/binding/types";
import { clearHttpHeatmapSampler, createHeatmapSampler } from "@/services/heatmap/sampler";
import {
  createCredentialRecoveryScope,
  isAutoRefreshableEndfieldError,
  recoverBindingCredentials,
  readBindingCredentials,
} from "@/services/official/auth/credentials";
import {
  bindingMismatch,
  bindingSelection,
  matchesBindingSelection,
} from "@/services/official/auth/selection";
import type { DecryptedBinding } from "@/services/official/auth/types";
import {
  errorFromEnvelope,
  isEndfieldCredentialErrorCode,
  isEndfieldCredentialExpiredErrorCode,
  isEndfieldDeviceErrorCode,
  positionFromEnvelope,
} from "@/services/official/client/positionParser";
import {
  connectEndfieldPositionSocket,
  type EndfieldPositionConnection,
  type EndfieldPositionTermination,
} from "@/services/official/client/positionSocket";
import { createSigningKeyScope } from "@/services/official/client/signature";
import type { EndfieldProvider } from "@/services/official/contract/provider";
import type { Bindings } from "@/types/app";

import { getPositionCacheKey, writePositionCache } from "./cache";
import { positionReconnectDelay } from "./reconnect";
import type { LocatorSocketTicketClaims } from "./ticket";
import type { PositionCacheEntry, LocatorIdentity } from "./types";

export type LocatorStreamEvent =
  | { type: "status"; status: "connecting" | "connected" | "reconnecting"; reason?: string }
  | {
      type: "position";
      data: PositionCacheEntry["data"];
      binding: DecryptedBinding["publicBinding"];
    }
  | { type: "error"; error: unknown };

type PositionStreamCallbacks = {
  onEvent(event: LocatorStreamEvent): void;
  onClose(code: number, reason: string): void;
  schedule(task: Promise<unknown>): void;
};

export type PositionStreamCloseReason =
  | "client-closed"
  | "client-stopped"
  | "page-lifecycle"
  | "client-recovery"
  | "client-command"
  | "client-error"
  | "send-failed"
  | "binding-changed"
  | "stream-unavailable";

const positionStreamCloseText: Record<PositionStreamCloseReason, string> = {
  "client-closed": "client closed",
  "client-stopped": "locator stopped",
  "page-lifecycle": "locator disposed",
  "client-recovery": "locator upstream state changed",
  "client-command": "closed",
  "client-error": "client socket error",
  "send-failed": "send failed",
  "binding-changed": "binding changed",
  "stream-unavailable": "locator stream unavailable",
};

function isBindingStateError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === "ENDFIELD_BINDING_MISMATCH" ||
      error.code === "ENDFIELD_BINDING_DISABLED" ||
      error.code === "ENDFIELD_BINDING_NOT_FOUND")
  );
}

export function createPositionStream(
  input: {
    resolveIdentity(): Promise<LocatorIdentity>;
    ticketClaims?: LocatorSocketTicketClaims;
    colo?: string | null;
    heatmapVeto?: boolean;
  },
  env: Bindings,
  callbacks: PositionStreamCallbacks,
) {
  const recoveryScope = createCredentialRecoveryScope();
  const signingKeys = createSigningKeyScope();
  let closed = false;
  let upstream: EndfieldPositionConnection | undefined;
  const lifetime = new AbortController();
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let upstreamGeneration = 0;
  let reconnectAttempt = 0;
  let upstreamSubscribedAt: number | undefined;
  let pinned: { uid: string; selection: BindingSelection } | undefined;
  let sampler: ReturnType<typeof createHeatmapSampler>;
  const streamStartedAt = Date.now();
  const colo = input.colo ?? null;
  let provider: EndfieldProvider | null = input.ticketClaims?.provider ?? null;
  let wsTokenMs: number | null = null;
  let wsUpgradeMs: number | null = null;
  let authAckMs: number | null = null;
  let authAckStartedAt: number | undefined;
  let firstPositionMs: number | null = null;
  let upstreamDisconnectCount = 0;

  const finishAuthAck = () => {
    if (authAckMs === null && authAckStartedAt !== undefined) {
      authAckMs = Math.max(0, Date.now() - authAckStartedAt);
    }
  };

  const close = (code = 1000, reason: PositionStreamCloseReason = "client-closed") => {
    if (closed) {
      return;
    }
    closed = true;
    sampler?.stop();
    if (pinned && (reason === "client-stopped" || reason === "client-command")) {
      clearHttpHeatmapSampler(env.DB, pinned.uid);
    }
    finishAuthAck();
    // eslint-disable-next-line no-console -- Locator telemetry contains only bounded dimensions and measurements.
    console.log({
      event: "locator.position_stream",
      schemaVersion: 1,
      provider,
      colo,
      wsTokenMs,
      wsUpgradeMs,
      authAckMs,
      firstPositionMs,
      upstreamDisconnectCount,
      closeReason: reason,
    });
    upstreamGeneration += 1;
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    lifetime.abort();
    const closeText = positionStreamCloseText[reason];
    upstream?.close(1000, closeText);
    upstream = undefined;
    callbacks.onClose(code, closeText);
  };

  const scheduleReconnect = (
    reason: "upstream-closed" | "upstream-error" | "credentials-refresh" | "bridge-failed",
    termination?: EndfieldPositionTermination,
  ) => {
    if (closed || reconnectTimer !== undefined) {
      return;
    }
    const upstreamLifetimeMs =
      upstreamSubscribedAt === undefined ? 0 : Date.now() - upstreamSubscribedAt;
    if (upstreamSubscribedAt !== undefined && Date.now() - upstreamSubscribedAt >= 60_000) {
      reconnectAttempt = 0;
    }
    upstreamSubscribedAt = undefined;
    sampler?.breakObservationSequence();
    const delay = positionReconnectDelay(reconnectAttempt++);
    console.warn("[locator][position-stream] reconnect scheduled", {
      reason,
      delayMs: delay,
      upstreamLifetimeMs,
      lifetimeMs: Date.now() - streamStartedAt,
      reconnectAttempt,
      ...(termination
        ? {
            upstreamTermination: termination.kind,
            upstreamPhase: termination.phase,
            upstreamCode: termination.code,
            upstreamConnectionLifetimeMs: termination.lifetimeMs,
          }
        : {}),
    });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void bridgeUpstream();
    }, delay);
    upstream?.close(1000, "reconnecting");
    upstream = undefined;
  };

  const emit = (payload: LocatorStreamEvent) => {
    if (closed) {
      return false;
    }
    try {
      callbacks.onEvent(payload);
      return true;
    } catch {
      close(1011, "send-failed");
      return false;
    }
  };

  const isCurrent = (generation: number) => !closed && generation === upstreamGeneration;

  const closeForBindingChange = () => {
    emit({ type: "error", error: bindingMismatch() });
    close(1008, "binding-changed");
  };

  const recoverAndReconnect = async (
    uid: string,
    rejectedCredentials: DecryptedBinding,
    rejection: unknown,
    generation: number,
  ): Promise<boolean> => {
    if (!isCurrent(generation)) {
      return false;
    }
    try {
      // Recovery verifies the active selection and account both before and after refreshing.
      await recoverBindingCredentials(
        { uid, rejectedCredentials, rejection },
        { env, recoveryScope },
      );
    } catch (error) {
      if (isCurrent(generation) && isBindingStateError(error)) {
        closeForBindingChange();
      }
      return false;
    }
    if (!isCurrent(generation)) {
      return false;
    }
    scheduleReconnect("credentials-refresh");
    return true;
  };

  const bridgeUpstream = async (admittedBinding?: DecryptedBinding) => {
    if (closed || !pinned) {
      return;
    }
    const { uid, selection } = pinned;
    const generation = ++upstreamGeneration;
    const firstAttempt = admittedBinding !== undefined;
    let upgradeFinishedAt: number | undefined;
    let attemptedBinding: DecryptedBinding | undefined;
    const startFirstAuthAck = () => {
      if (firstAttempt) {
        authAckStartedAt ??= upgradeFinishedAt ?? Date.now();
      }
    };
    const endUpstream = (
      reason: "upstream-closed" | "upstream-error",
      termination: EndfieldPositionTermination,
    ) => {
      if (!isCurrent(generation)) {
        return;
      }
      startFirstAuthAck();
      finishAuthAck();
      upstreamGeneration += 1;
      upstreamDisconnectCount += 1;
      emit({
        type: "status",
        status: "reconnecting",
        reason: reason === "upstream-closed" ? "upstream closed" : "upstream error",
      });
      scheduleReconnect(reason, termination);
    };
    try {
      if (!firstAttempt) {
        emit({
          type: "status",
          status: "connecting",
        });
      }
      if (closed) {
        return;
      }
      const currentBinding =
        admittedBinding ??
        (await readBindingCredentials({ uid, expectedSelection: selection }, env, {
          bypassCache: true,
        }));
      if (!isCurrent(generation)) {
        return;
      }
      attemptedBinding = currentBinding;
      // The active selection is pinned for this upstream generation. Rebuild
      // the key after reconnecting, and still validate each received frame.
      const positionKey = getPositionCacheKey(uid, currentBinding.binding);
      const isCurrentStream = () => isCurrent(generation);
      const connectedSocket = await connectEndfieldPositionSocket(
        {
          provider: currentBinding.binding.provider,
          roleId: currentBinding.binding.role_id,
          serverId: Number(currentBinding.binding.server_id),
          cred: currentBinding.cred,
          token: currentBinding.token,
          wsBaseUrl: env.ENDFIELD_WS_BASE_URL,
          signal: lifetime.signal,
          deviceProfile: currentBinding.deviceProfile,
          signingKeys,
        },
        {
          onTokenFetched: firstAttempt
            ? (elapsedMs) => {
                if (isCurrent(generation)) {
                  wsTokenMs = Math.max(0, Math.round(elapsedMs));
                }
              }
            : undefined,
          onUpgradeCompleted: firstAttempt
            ? (elapsedMs) => {
                if (isCurrent(generation)) {
                  wsUpgradeMs = Math.max(0, Math.round(elapsedMs));
                  upgradeFinishedAt = Date.now();
                }
              }
            : undefined,
          onAuthenticated: () => {
            if (isCurrent(generation)) {
              startFirstAuthAck();
              finishAuthAck();
            }
          },
          onSubscribed: () => {
            if (!isCurrent(generation)) {
              return;
            }
            upstreamSubscribedAt ??= Date.now();
            emit({
              type: "status",
              status: "connected",
            });
          },
          onMessage: (frame) => {
            if (!isCurrent(generation)) {
              return;
            }
            const error = errorFromEnvelope(frame);
            if (error) {
              startFirstAuthAck();
              finishAuthAck();
              const credentialRejected = isEndfieldCredentialErrorCode(error.code);
              const credentialExpired = isEndfieldCredentialExpiredErrorCode(error.code);
              const deviceRejected = isEndfieldDeviceErrorCode(error.code);
              let code = "ENDFIELD_POSITION_UNAVAILABLE";
              let message =
                "Player is not currently logged into the game or position is unavailable.";
              if (deviceRejected) {
                code = "ENDFIELD_DEVICE_REJECTED";
                message = error.message ?? "Endfield device information was rejected.";
              } else if (credentialRejected) {
                code = "ENDFIELD_CREDENTIAL_REJECTED";
                message = error.message ?? "Endfield credential was rejected.";
              }
              const rejection = new ApiError(deviceRejected ? 502 : 401, code, message, {
                upstreamCode: error.code,
                upstreamMessage: error.message,
              });
              const errorPayload: LocatorStreamEvent = { type: "error", error: rejection };
              sampler?.breakObservationSequence();
              if ((credentialRejected && !credentialExpired) || deviceRejected) {
                const recoveryGeneration = ++upstreamGeneration;
                emit({
                  type: "status",
                  status: "reconnecting",
                  reason: deviceRejected ? "refreshing device profile" : "refreshing credentials",
                });
                upstream?.close(1000, "refreshing credentials");
                upstream = undefined;
                const recovery = recoverAndReconnect(
                  uid,
                  currentBinding,
                  rejection,
                  recoveryGeneration,
                ).then((reconnecting) => {
                  if (!reconnecting && isCurrent(recoveryGeneration)) {
                    emit(errorPayload);
                  }
                });
                callbacks.schedule(recovery);
                return;
              }
              emit(errorPayload);
              return;
            }

            const position = positionFromEnvelope(frame);
            if (!position) {
              return;
            }
            const observedAt = Date.now();
            writePositionCache(env, positionKey, {
              data: position,
              refreshedAt: observedAt,
            });
            const forwarded = emit({
              type: "position",
              data: position,
              binding: currentBinding.publicBinding,
            });
            if (forwarded) {
              const task = sampler?.observe(position, {
                observedAt,
                isCurrent: isCurrentStream,
              });
              if (task) {
                callbacks.schedule(task);
              }
            }
            if (forwarded && firstPositionMs === null) {
              firstPositionMs = Math.max(0, Date.now() - streamStartedAt);
              // eslint-disable-next-line no-console -- Locator telemetry contains only bounded dimensions and measurements.
              console.log({
                event: "locator.position_stream_first_position",
                schemaVersion: 1,
                provider,
                colo,
                firstPositionMs,
              });
            }
          },
          onClose: (termination) => endUpstream("upstream-closed", termination),
          onError: (termination) => endUpstream("upstream-error", termination),
        },
      );
      if (!isCurrent(generation)) {
        connectedSocket.close(1000, "connection superseded");
        return;
      }
      startFirstAuthAck();
      upstream = connectedSocket;
    } catch (error) {
      if (!isCurrent(generation)) {
        return;
      }
      if (isBindingStateError(error)) {
        closeForBindingChange();
        return;
      }
      const details =
        error instanceof ApiError
          ? (error.details as { upstreamCode?: unknown; upstreamStatus?: unknown } | undefined)
          : undefined;
      if (
        error instanceof ApiError &&
        isEndfieldCredentialExpiredErrorCode(details?.upstreamCode)
      ) {
        emit({
          type: "error",
          error,
        });
        return;
      }
      if (attemptedBinding && isAutoRefreshableEndfieldError(error)) {
        const reconnecting = await recoverAndReconnect(uid, attemptedBinding, error, generation);
        if (reconnecting || !isCurrent(generation)) {
          return;
        }
        if (
          error instanceof ApiError &&
          (error.code === "ENDFIELD_CREDENTIAL_REJECTED" ||
            isEndfieldCredentialErrorCode(details?.upstreamCode) ||
            (error.code === "ENDFIELD_POSITION_SOCKET_UNAVAILABLE" &&
              (details?.upstreamStatus === 401 || details?.upstreamStatus === 403)))
        ) {
          emit({
            type: "error",
            error,
          });
          return;
        }
      }
      emit({
        type: "error",
        error,
      });
      scheduleReconnect("bridge-failed");
    }
  };

  const initializeStream = async () => {
    if (closed) {
      return;
    }
    try {
      const { ticketClaims } = input;
      const { uid } = ticketClaims ?? (await input.resolveIdentity());
      if (closed) {
        return;
      }
      const credentials = await readBindingCredentials(
        ticketClaims ? { uid, expectedSelection: ticketClaims } : { uid },
        env,
        { bypassCache: true },
      );
      if (closed) {
        return;
      }
      if (
        ticketClaims &&
        (ticketClaims.uid !== credentials.binding.uid ||
          !matchesBindingSelection(credentials.binding, ticketClaims))
      ) {
        closeForBindingChange();
        return;
      }
      pinned = { uid, selection: bindingSelection(credentials.binding) };
      if (!input.heatmapVeto && !ticketClaims?.heatmapVeto) {
        sampler = createHeatmapSampler(env, uid, pinned.selection);
      }
      provider = pinned.selection.provider;
      void bridgeUpstream(credentials);
    } catch (error) {
      emit({
        type: "error",
        error,
      });
      const status = error instanceof ApiError ? error.status : 500;
      if (status === 409 && isBindingStateError(error)) {
        close(1008, "binding-changed");
      } else {
        close(status === 401 || status === 404 ? 1008 : 1011, "stream-unavailable");
      }
    }
  };

  return {
    close,
    start() {
      emit({ type: "status", status: "connecting" });
      return initializeStream();
    },
  };
}
