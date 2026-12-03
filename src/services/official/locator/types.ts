import type { EndfieldPositionData } from "@/services/official/client/types";
import type { EndfieldProvider } from "@/services/official/contract/provider";

export type PositionCacheEntry = {
  data: EndfieldPositionData;
  refreshedAt: number;
};

export type LocatorIdentity = { uid: string };

export type PositionCacheState = "fresh" | "stale" | "miss";

export type PositionReadTelemetry = {
  provider: EndfieldProvider | null;
  colo: string | null;
  cacheState: PositionCacheState | null;
  bindingLoadMs: number | null;
  ticketIssueMs: number | null;
  upstreamHttpMs: number | null;
  upstreamSocketMs: number | null;
  recoveryMs: number | null;
};
