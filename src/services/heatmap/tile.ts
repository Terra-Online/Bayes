import { gunzipSync, gzipSync } from "node:zlib";

import { sha256Hex } from "@/lib/crypto";

import { gridVersion, tileSize } from "./contract";

const magic = 0x484d3031;
const headerBytes = 8;
const tileCells = tileSize * tileSize;
const uint32Max = 0xffff_ffffn;
const uint64Max = 0xffff_ffff_ffff_ffffn;

export type TileCounts = ReadonlyMap<number, bigint>;
export type TileEncoding = "identity" | "gzip";
export type TileBody = { etag: string; encoding: TileEncoding; body: ArrayBuffer };

export async function encodeTile(counts: TileCounts): Promise<TileBody | undefined> {
  let width = 4;
  let nonempty = false;
  for (const [index, count] of counts) {
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= tileCells ||
      count < 0n ||
      count > uint64Max
    ) {
      throw new Error("Invalid heatmap tile count.");
    }
    nonempty ||= count > 0n;
    if (count > uint32Max) {
      width = 8;
    }
  }
  if (!nonempty) {
    return undefined;
  }
  const raw = new ArrayBuffer(headerBytes + tileCells * width);
  const view = new DataView(raw);
  view.setUint32(0, magic);
  view.setUint8(4, gridVersion);
  view.setUint8(5, width);
  view.setUint16(6, 0, true);
  for (const [index, count] of counts) {
    const offset = headerBytes + index * width;
    if (width === 4) {
      view.setUint32(offset, Number(count), true);
    } else {
      view.setBigUint64(offset, count, true);
    }
  }
  const compressed = gzipSync(new Uint8Array(raw), { level: 6 });
  const encoding = compressed.byteLength < raw.byteLength ? "gzip" : "identity";
  // Normalize the gzip host OS marker so runtime portability does not change the validator.
  compressed[9] = 255;
  const body = encoding === "gzip" ? Uint8Array.from(compressed).buffer : raw;
  return { body, encoding, etag: `"${await sha256Hex(body)}"` };
}

export function decodeTile({ body, encoding }: Pick<TileBody, "body" | "encoding">): TileCounts {
  const bytes = encoding === "gzip" ? gunzipSync(new Uint8Array(body)) : new Uint8Array(body);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint8(5);
  if (
    view.getUint32(0) !== magic ||
    view.getUint8(4) !== gridVersion ||
    view.getUint16(6, true) !== 0 ||
    (width !== 4 && width !== 8) ||
    view.byteLength !== headerBytes + width * tileCells
  ) {
    throw new Error("Invalid heatmap tile format.");
  }
  const counts = new Map<number, bigint>();
  for (let index = 0; index < tileCells; index++) {
    const offset = headerBytes + index * width;
    // Skip empty cells before allocating a BigInt, including both halves of a 64-bit count.
    const low = view.getUint32(offset, true);
    if (width === 4) {
      if (low !== 0) {
        counts.set(index, BigInt(low));
      }
    } else if (low !== 0 || view.getUint32(offset + 4, true) !== 0) {
      counts.set(index, view.getBigUint64(offset, true));
    }
  }
  return counts;
}

export function sumTiles(tiles: Iterable<TileCounts | undefined>): TileCounts {
  const sum = new Map<number, bigint>();
  for (const tile of tiles) {
    for (const [index, count] of tile ?? []) {
      sum.set(index, (sum.get(index) ?? 0n) + count);
    }
  }
  return sum;
}
