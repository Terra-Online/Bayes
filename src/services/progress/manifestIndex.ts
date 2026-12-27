import { getTextFromKv, parseKvJson } from "@/lib/kvJson";

// Manifest keys are content-addressed and have no sliding expiration. Always
// commit to D1 first. On duplicate registration, skip only a byte-identical
// KV value so a missing, damaged or old projection is still repaired.
export async function cacheRegisteredManifest(
  kv: KVNamespace | undefined,
  key: string,
  value: object,
  changes: number,
): Promise<void> {
  if (!kv) {
    return;
  }
  const serialized = JSON.stringify(value);
  if (changes === 0 && (await getTextFromKv(kv, key)) === serialized) {
    return;
  }
  await kv.put(key, serialized);
}

export function indexManifestIds(ids: readonly string[]): ReadonlyMap<string, number> {
  const positions = new Map<string, number>();
  ids.forEach((id, index) => positions.set(id, index));
  return positions;
}

// Registration, replay and same-version state reads often only need the
// ordered list. Build the reverse lookup once, on the first edit or migration.
export function withManifestIndex<T extends object>(manifest: T, ids: readonly string[]) {
  // Invalid stored manifests must still fail during decoding, before caching.
  let index = Array.isArray(ids) ? undefined : indexManifestIds(ids);
  return {
    ...manifest,
    get indexById() {
      return (index ??= indexManifestIds(ids));
    },
  };
}

// Both progress formats use the least significant bit for the first ID.
// Walk only the set bits, in order, excluding any padding in the last byte.
export function idsFromBitmap(bytes: Uint8Array, ids: readonly string[], count: number): string[] {
  const result: string[] = [];
  const end = Math.min(bytes.length, Math.ceil(count / 8));
  for (let byte = 0; byte < end; byte++) {
    let bits = bytes[byte]!;
    while (bits) {
      const index = byte * 8 + 31 - Math.clz32(bits & -bits);
      if (index >= count) {
        break;
      }
      const id = ids[index];
      if (id) {
        result.push(id);
      }
      bits &= bits - 1;
    }
  }
  return result;
}

// Keep one decoded index per manifest kind per isolate. Only identical KV
// contents can reuse it. Missing or repaired entries still follow the live read.
export function createManifestDecoder<Stored, Manifest>(
  build: (stored: Stored) => Manifest,
): (raw: string | null) => Manifest | null {
  let recent: { raw: string; manifest: Manifest } | undefined;
  return (raw) => {
    if (!raw) {
      return null;
    }
    if (recent?.raw === raw) {
      return recent.manifest;
    }
    const stored = parseKvJson<Stored>(raw);
    if (!stored) {
      return null;
    }
    const manifest = build(stored);
    if (raw.length <= 512 * 1024) {
      recent = { raw, manifest };
    }
    return manifest;
  };
}
