import { raceAbort } from "@/lib/abort";
import { getBindingSummary } from "@/repositories/binding/repository";
import type { BindingSummaryRow } from "@/repositories/binding/types";
import { getHttpHeatmapSampler } from "@/services/heatmap/sampler";
import {
  createCredentialRecoveryScope,
  isAutoRefreshableEndfieldError,
  recoverBindingCredentials,
  readBindingCredentials,
} from "@/services/official/auth/credentials";
import { publicBinding } from "@/services/official/auth/publicBinding";
import {
  bindingMismatch,
  bindingSelection,
  matchesBindingSelection,
} from "@/services/official/auth/selection";
import type { DecryptedBinding } from "@/services/official/auth/types";
import type { EndfieldPositionRequest } from "@/services/official/client/positionSocket";
import { createSigningKeyScope } from "@/services/official/client/signature";
import type { Bindings } from "@/types/app";

import {
  getPositionCacheKey,
  POSITION_CACHE_FRESH_MS,
  POSITION_CACHE_STALE_MS,
  readPositionCache,
} from "./cache";
import { createPositionRefreshScope, refreshPositionCache } from "./positionCache";
import { issueLocatorSocketTicket } from "./ticket";
import type {
  LocatorIdentity,
  PositionCacheEntry,
  PositionCacheState,
  PositionReadTelemetry,
} from "./types";

type PositionReadResult = {
  data: PositionCacheEntry["data"];
  binding: DecryptedBinding["publicBinding"];
  cacheState: PositionCacheState;
  ageMs: number;
  backgroundRefresh?: Promise<void>;
  heatmapSample?: Promise<void>;
  socketTicket?: string;
};

export async function readPosition(
  input: {
    identity: LocatorIdentity;
    expectedBindingVersion?: number;
    includeSocketTicket?: boolean;
    heatmapVeto?: boolean;
    signal?: AbortSignal;
    colo?: string | null;
  },
  env: Bindings,
  telemetry?: PositionReadTelemetry,
): Promise<PositionReadResult> {
  const { uid } = input.identity;
  const { expectedBindingVersion, signal } = input;
  if (telemetry) {
    telemetry.colo = input.colo ?? null;
  }
  signal?.throwIfAborted();

  const bindingStartedAt = Date.now();
  const initial = await readBindingCredentials(
    {
      uid,
      expectedSelection:
        expectedBindingVersion === undefined
          ? undefined
          : { bindingVersion: expectedBindingVersion },
    },
    env,
    { signal },
  ).finally(() => {
    if (telemetry) {
      telemetry.bindingLoadMs = Math.max(0, Date.now() - bindingStartedAt);
    }
  });
  signal?.throwIfAborted();
  const selection = bindingSelection(initial.binding);
  const requireActiveSelection = async () => {
    signal?.throwIfAborted();
    const startedAt = Date.now();
    const current = await raceAbort(getBindingSummary(env.DB, uid), signal).finally(() => {
      if (telemetry) {
        telemetry.stages.activeSelectionChecks += 1;
        telemetry.stages.activeSelectionMs =
          (telemetry.stages.activeSelectionMs ?? 0) + Math.max(0, Date.now() - startedAt);
      }
    });
    signal?.throwIfAborted();
    if (!matchesBindingSelection(current, selection) || current.status !== "enabled") {
      throw bindingMismatch();
    }
    return current;
  };
  const key = getPositionCacheKey(uid, initial.binding);
  const cached = readPositionCache(env, key);
  const ageMs = cached ? Math.max(0, Date.now() - cached.refreshedAt) : 0;
  let cacheState: PositionCacheState = "miss";
  if (cached && ageMs <= POSITION_CACHE_STALE_MS) {
    cacheState = ageMs <= POSITION_CACHE_FRESH_MS ? "fresh" : "stale";
  }
  if (telemetry) {
    telemetry.provider = selection.provider;
    telemetry.cacheState = cacheState;
  }
  // Capture the sampler before I/O so an already stopped session cannot recreate it.
  const sampler =
    !input.heatmapVeto && cacheState !== "fresh"
      ? getHttpHeatmapSampler(env, { key, uid, selection })
      : undefined;
  const sample = (entry: PositionCacheEntry, startedAt: number) =>
    sampler?.observe(entry.data, {
      observedAt: entry.refreshedAt,
      startedAt,
      isCurrent: () => !signal?.aborted,
    });

  let binding: BindingSummaryRow = initial.binding;
  let data: PositionCacheEntry["data"];
  let fresh: { entry: PositionCacheEntry; startedAt: number } | undefined;
  if (cached && cacheState !== "miss") {
    data = cached.data;
  } else {
    const scope = createPositionRefreshScope(env);
    const signingKeys = createSigningKeyScope();
    const addSocketStage = (
      stage:
        | "socketTokenMs"
        | "socketUpgradeMs"
        | "socketAuthAckAfterUpgradeMs"
        | "socketFirstPositionAfterUpgradeMs",
      elapsedMs: number,
    ) => {
      if (telemetry) {
        telemetry.stages[stage] =
          (telemetry.stages[stage] ?? 0) + Math.max(0, Math.round(elapsedMs));
      }
    };
    const timing: EndfieldPositionRequest["timing"] = telemetry && {
      onHttpAttempt(elapsedMs: number) {
        telemetry.stages.httpAttempts += 1;
        telemetry.upstreamHttpMs =
          (telemetry.upstreamHttpMs ?? 0) + Math.max(0, Math.round(elapsedMs));
      },
      onSocketAttempt(elapsedMs: number) {
        telemetry.stages.socketAttempts += 1;
        telemetry.upstreamSocketMs =
          (telemetry.upstreamSocketMs ?? 0) + Math.max(0, Math.round(elapsedMs));
      },
      onSocketToken: (elapsedMs) => addSocketStage("socketTokenMs", elapsedMs),
      onSocketUpgrade: (elapsedMs) => addSocketStage("socketUpgradeMs", elapsedMs),
      onSocketAuthAck: (elapsedMs) => addSocketStage("socketAuthAckAfterUpgradeMs", elapsedMs),
      onSocketFirstPosition: (elapsedMs) =>
        addSocketStage("socketFirstPositionAfterUpgradeMs", elapsedMs),
    };
    const fetchPosition = async (credentials: DecryptedBinding) => {
      const startedAt = Date.now();
      const entry = await refreshPositionCache(scope, key, credentials, {
        signal,
        signingKeys,
        timing,
      });
      return { entry, startedAt };
    };
    const refreshed = await fetchPosition(initial)
      .catch(async (rejection) => {
        signal?.throwIfAborted();
        if (!isAutoRefreshableEndfieldError(rejection)) {
          throw rejection;
        }
        const recoveryStartedAt = Date.now();
        const recovered = await recoverBindingCredentials(
          { uid, rejectedCredentials: initial, rejection, signal },
          { env, recoveryScope: createCredentialRecoveryScope() },
        ).finally(() => {
          if (telemetry) {
            telemetry.recoveryMs = Math.max(0, Date.now() - recoveryStartedAt);
          }
        });
        signal?.throwIfAborted();
        return fetchPosition(recovered);
      })
      .catch(async (error) => {
        signal?.throwIfAborted();
        await requireActiveSelection();
        signal?.throwIfAborted();
        throw error;
      });
    data = refreshed.entry.data;
    binding = await requireActiveSelection();
    fresh = refreshed;
  }

  signal?.throwIfAborted();
  let socketTicket: string | undefined;
  if (input.includeSocketTicket) {
    const ticketStartedAt = Date.now();
    try {
      socketTicket = await raceAbort(
        issueLocatorSocketTicket(env, {
          uid,
          ...selection,
          heatmapVeto: input.heatmapVeto ? true : undefined,
        }),
        signal,
      );
    } finally {
      if (telemetry) {
        telemetry.ticketIssueMs = Math.max(0, Date.now() - ticketStartedAt);
      }
    }
    binding = await requireActiveSelection();
  }
  signal?.throwIfAborted();

  let backgroundRefresh: Promise<void> | undefined;
  if (cacheState === "stale") {
    // The refresh uses its own scope and the upstream client's stage deadlines.
    const startedAt = Date.now();
    backgroundRefresh = refreshPositionCache(createPositionRefreshScope(env), key, initial).then(
      (entry) => sample(entry, startedAt),
      () => undefined,
    );
  }
  return {
    data,
    binding: publicBinding(binding),
    cacheState,
    ageMs: cacheState === "miss" ? 0 : ageMs,
    socketTicket,
    backgroundRefresh,
    heatmapSample: fresh && sample(fresh.entry, fresh.startedAt),
  };
}
