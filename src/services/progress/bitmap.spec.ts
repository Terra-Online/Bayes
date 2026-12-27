import { describe, expect, it } from "vitest";

import { checksumProgressBitmap, encodeBase64, decodeBase64 } from "./bitmap";

it("keeps the existing revision for the exact bitmap v1 bytes and manifest metadata", async () => {
  const revision = await checksumProgressBitmap(Uint8Array.of(0x80, 0x01, 0x01), {
    markerIndexHash: "a".repeat(64),
    formatVersion: 1,
    bitsPerPoint: 1,
    pointCount: 17,
  });
  expect(revision).toBe("13b68153a77fcbf56ffaf9846315f0b417f4cfe55c3c06b548c0d93696d0ab8d");
});

describe("progress base64 compatibility", () => {
  it("accepts the same whitespace, unpadded chunks and unused bits as atob", () => {
    for (const value of ["A A=\t=", "YQ", "YWI", "AB==", "AA\nBB\r", "///=", " \f\t"]) {
      const expected = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
      const bytes = decodeBase64(value);
      expect(bytes).toEqual(expected);
      expect(bytes.byteOffset).toBe(0);
      expect(bytes.buffer.byteLength).toBe(bytes.length);
    }
  });

  it("keeps the validation error for malformed bitmap encodings", () => {
    for (const value of ["A", "YQ=", "=AAA", "AA=A", "A=A=", "YQ===", "AA-_", "AA\u0000", "字"]) {
      expect(() => decodeBase64(value)).toThrow(
        expect.objectContaining({ status: 422, code: "INVALID_PROGRESS_MARKER" }),
      );
    }
  });

  it("preserves bytes, empty values and views without exposing the backing buffer", () => {
    for (const size of [0, 1, 2, 3, 255, 4096, 12500]) {
      const backing = Uint8Array.from({ length: size + 6 }, (_, index) => index % 256);
      const bytes = backing.subarray(3, 3 + size);
      const reference = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
      expect(encodeBase64(bytes)).toBe(reference);
      expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes);
    }
  });
});
