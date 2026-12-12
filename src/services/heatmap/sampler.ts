import { getHeatmapConfig, type HeatmapConfig } from "@/lib/config";
import type { BindingSelection } from "@/repositories/binding/types";
import { admitCell } from "@/repositories/heatmap/admission";
import { readActivePreference } from "@/repositories/heatmap/preference";
import { hasEndfieldPositionElevation } from "@/services/official/client/positionParser";
import type { EndfieldPositionData } from "@/services/official/client/types";
import type { Bindings } from "@/types/app";

import { cellObservation, sealableThrough, utcHour, type HeatmapCell } from "./contract";
import { recordHeatmapFailure } from "./metrics";

const cooldownMs = 10_000;
const maxHttpSamplers = 1_000;
const httpIdleMs = 5 * 60_000;
const encoder = new TextEncoder();
const keys = new WeakMap<D1Database, { secret: string; material: Promise<ReceiptKey> }>();

type ReceiptKey = { key: CryptoKey; fingerprint: ArrayBuffer };
type SamplerConfig = HeatmapConfig & { receiptSecret: string };
type ObservationTime = { observedAt: number; startedAt?: number; isCurrent?: () => boolean };
type Candidate = { cell: HeatmapCell; time: ObservationTime };

async function importReceiptKey(secret: string): Promise<ReceiptKey> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const fingerprint = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode("bayes:heatmap:receipt-key:v1"),
  );
  return { key, fingerprint: fingerprint.slice(0, 16) };
}

function receiptKey(db: D1Database, secret: string): Promise<ReceiptKey> {
  const previous = keys.get(db);
  if (previous?.secret === secret) {
    return previous.material;
  }
  const material = importReceiptKey(secret).catch((error: unknown) => {
    if (keys.get(db)?.material === material) {
      keys.delete(db);
    }
    throw error;
  });
  keys.set(db, { secret, material });
  return material;
}

function sameCell(a: HeatmapCell | undefined, b: HeatmapCell): boolean {
  return a?.scene === b.scene && a.cx === b.cx && a.cz === b.cz;
}

class HeatmapSampler {
  private last?: Candidate;
  private lastSeen = -Infinity;
  private pending?: HeatmapCell;
  private confirmed = false;
  private queued?: Candidate;
  private draining?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly database: D1Database,
    private readonly heatmapDb: D1Database,
    private readonly config: SamplerConfig,
    private readonly uid: string,
    private readonly selection: BindingSelection,
  ) {}

  matchesIngestionSettings(env: Bindings): boolean {
    const current = getHeatmapConfig(env);
    return (
      current.ingestEnabled &&
      env.HEATMAP_DB === this.heatmapDb &&
      current.receiptSecret === this.config.receiptSecret &&
      current.defaultEnabled === this.config.defaultEnabled &&
      current.policyEpoch === this.config.policyEpoch &&
      current.minContributors === this.config.minContributors &&
      current.sealGraceMinutes === this.config.sealGraceMinutes
    );
  }

  stop(): void {
    this.stopped = true;
    this.queued = undefined;
    this.last = undefined;
    this.breakObservationSequence();
  }

  breakObservationSequence(): void {
    this.pending = undefined;
    this.confirmed = false;
  }

  observe(position: EndfieldPositionData, time: ObservationTime): Promise<void> | undefined {
    if (this.stopped || time.observedAt < this.lastSeen || time.isCurrent?.() === false) {
      return undefined;
    }
    this.lastSeen = time.observedAt;
    const sample = hasEndfieldPositionElevation(position) ? cellObservation(position) : undefined;
    if (!sample || sameCell(this.last?.cell, sample.cell)) {
      this.breakObservationSequence();
      return undefined;
    }
    if (!sameCell(this.pending, sample.cell)) {
      this.pending = sample.cell;
      this.confirmed = sample.inside;
    } else {
      this.confirmed = true;
    }
    if (
      this.last &&
      (!this.confirmed || time.observedAt - this.last.time.observedAt < cooldownMs)
    ) {
      return undefined;
    }
    this.last = { cell: sample.cell, time };
    this.breakObservationSequence();
    // Later movement can replace one queued sample during slow storage operations.
    this.queued = this.last;
    if (!this.draining) {
      this.draining = Promise.resolve().then(() => this.drain());
      return this.draining;
    }
    return undefined;
  }

  private async drain(): Promise<void> {
    try {
      while (this.queued) {
        const candidate = this.queued;
        this.queued = undefined;
        await this.admit(candidate).catch(() => recordHeatmapFailure("ingest"));
      }
    } finally {
      this.draining = undefined;
    }
  }

  private async admit({ cell, time }: Candidate): Promise<void> {
    const hour = utcHour(time.observedAt);
    const eligible = () =>
      !this.stopped &&
      time.isCurrent?.() !== false &&
      hour >= sealableThrough(Date.now(), this.config.sealGraceMinutes) &&
      hour <= utcHour(Date.now());
    if (!eligible()) {
      return;
    }
    const { key, fingerprint } = await receiptKey(this.heatmapDb, this.config.receiptSecret);
    const epoch = this.config.policyEpoch;
    const signed = await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(JSON.stringify([epoch, hour, cell.scene, cell.cx, cell.cz, this.uid])),
    );
    if (!eligible()) {
      return;
    }
    // Primary D1 checks both the selection and the preference in the same snapshot.
    const preference = await readActivePreference(this.database, this.uid, this.selection);
    if (
      !preference ||
      !eligible() ||
      !(preference.enabled === null ? this.config.defaultEnabled : preference.enabled === 1) ||
      (preference.changed_at &&
        (time.startedAt ?? time.observedAt) < Date.parse(preference.changed_at))
    ) {
      return;
    }
    await admitCell(this.heatmapDb, {
      ...cell,
      epoch,
      hour,
      tag: signed.slice(0, 16),
      receiptKey: fingerprint,
      nowHour: utcHour(Date.now()),
      minContributors: this.config.minContributors,
    });
  }
}

export function createHeatmapSampler(
  env: Bindings,
  uid: string,
  selection: BindingSelection,
): HeatmapSampler | undefined {
  const config = getHeatmapConfig(env);
  if (!config.ingestEnabled || !config.receiptSecret || !env.HEATMAP_DB) {
    return undefined;
  }
  return new HeatmapSampler(
    env.DB,
    env.HEATMAP_DB,
    { ...config, receiptSecret: config.receiptSecret },
    uid,
    selection,
  );
}

type CachedSampler = { uid: string; sampler: HeatmapSampler; usedAt: number };
const httpSamplers = new WeakMap<D1Database, Map<string, CachedSampler>>();

export function clearHttpHeatmapSampler(db: D1Database, uid: string): void {
  const cache = httpSamplers.get(db);
  for (const [key, entry] of cache ?? []) {
    if (entry.uid === uid) {
      entry.sampler.stop();
      cache?.delete(key);
    }
  }
}

export function getHttpHeatmapSampler(
  env: Bindings,
  target: { key: string; uid: string; selection: BindingSelection },
): HeatmapSampler | undefined {
  const { key, uid, selection } = target;
  const now = Date.now();
  let cache = httpSamplers.get(env.DB);
  const previous = cache?.get(key);
  cache?.delete(key);
  let sampler: HeatmapSampler | undefined;
  if (
    previous &&
    now - previous.usedAt <= httpIdleMs &&
    previous.sampler.matchesIngestionSettings(env)
  ) {
    sampler = previous.sampler;
  } else {
    previous?.sampler.stop();
    sampler = createHeatmapSampler(env, uid, selection);
  }
  if (!sampler) {
    return undefined;
  }
  if (!cache) {
    cache = new Map();
    httpSamplers.set(env.DB, cache);
  }
  cache.set(key, { uid, sampler, usedAt: now });
  if (cache.size > maxHttpSamplers) {
    const oldest = cache.entries().next().value;
    if (oldest) {
      oldest[1].sampler.stop();
      cache.delete(oldest[0]);
    }
  }
  return sampler;
}
