import type { ApiEnvelope, EndfieldPositionData } from "./types";

const textDecoder = new TextDecoder();
const positionsWithoutElevation = new WeakSet<EndfieldPositionData>();

export function hasEndfieldPositionElevation(position: EndfieldPositionData): boolean {
  return !positionsWithoutElevation.has(position);
}

export type EndfieldSocketEnvelope = {
  type?: number;
  data?: unknown;
  msgId?: string;
};

export function isEndfieldCredentialErrorCode(value: unknown): boolean {
  let code = Number.NaN;
  if (typeof value === "number") {
    code = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    code = Number(value);
  }
  return code === 10000 || code === 10002;
}

/** 10002 means the game login session is no longer valid and must be rebound. */
export function isEndfieldCredentialExpiredErrorCode(value: unknown): boolean {
  let code = Number.NaN;
  if (typeof value === "number") {
    code = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    code = Number(value);
  }
  return code === 10002;
}

export function isEndfieldDeviceErrorCode(value: unknown): boolean {
  let code = Number.NaN;
  if (typeof value === "number") {
    code = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    code = Number(value);
  }
  return code === 10001;
}

function normalizeCoordinate(value: unknown, fallback?: number): number | null {
  if ((value === undefined || value === null) && fallback !== undefined) {
    return fallback;
  }
  if (typeof value !== "number" && typeof value !== "string") {
    return null;
  }
  if (typeof value === "string" && value.trim() === "") {
    return null;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function encodeWebSocketMessage(data: string | ArrayBuffer): string {
  if (typeof data === "string") {
    return data;
  }
  return textDecoder.decode(data);
}

export function parseEndfieldSocketEnvelope(
  data: string | ArrayBuffer,
): EndfieldSocketEnvelope | null {
  try {
    const raw = encodeWebSocketMessage(data).trim();
    if (!raw) {
      return null;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const { type, data: payload, msgId } = parsed as Record<string, unknown>;
    let normalizedType = Number.NaN;
    if (typeof type === "number") {
      normalizedType = type;
    } else if (typeof type === "string" && type.trim() !== "") {
      normalizedType = Number(type);
    }
    return {
      type: Number.isFinite(normalizedType) ? normalizedType : undefined,
      data: payload,
      msgId: typeof msgId === "string" ? msgId : undefined,
    };
  } catch {
    return null;
  }
}

export function normalizeEndfieldPositionData(value: unknown): EndfieldPositionData | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const candidate = value as Partial<EndfieldPositionData>;
  const pos = candidate.pos;
  const x = normalizeCoordinate((pos as { x?: unknown } | undefined)?.x);
  const y = normalizeCoordinate((pos as { y?: unknown } | undefined)?.y, 0);
  const z = normalizeCoordinate((pos as { z?: unknown } | undefined)?.z);
  if (
    !pos ||
    typeof pos !== "object" ||
    x === null ||
    y === null ||
    z === null ||
    typeof candidate.levelId !== "string" ||
    typeof candidate.isOnline !== "boolean" ||
    typeof candidate.mapId !== "string"
  ) {
    return null;
  }

  const position: EndfieldPositionData = {
    pos: {
      x,
      y,
      z,
    },
    levelId: candidate.levelId,
    isOnline: candidate.isOnline,
    mapId: candidate.mapId,
  };
  if (pos.y == null) {
    positionsWithoutElevation.add(position);
  }
  return position;
}

function findPositionData(value: unknown, depth = 0): EndfieldPositionData | null {
  if (depth > 4 || !value) {
    return null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      return null;
    }
    try {
      return findPositionData(JSON.parse(trimmed) as unknown, depth + 1);
    } catch {
      return null;
    }
  }

  if (typeof value !== "object") {
    return null;
  }

  const direct = normalizeEndfieldPositionData(value);
  if (direct) {
    return direct;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = findPositionData(item, depth + 1);
      if (nested) {
        return nested;
      }
    }
    return null;
  }

  const record = value as Record<string, unknown>;
  for (const key of ["data", "payload", "message", "body", "position"]) {
    const nested = findPositionData(record[key], depth + 1);
    if (nested) {
      return nested;
    }
  }

  return null;
}

export function positionFromEnvelope(
  frame: EndfieldSocketEnvelope | null,
): EndfieldPositionData | null {
  if (!frame) {
    return null;
  }
  return findPositionData(frame.type === 1012 ? frame.data : frame);
}

export function errorFromEnvelope(
  frame: EndfieldSocketEnvelope | null,
): ApiEnvelope<unknown> | null {
  if (!frame?.data || typeof frame.data !== "object") {
    return null;
  }

  const parsed = frame.data as { code?: unknown; message?: string; data?: unknown };
  let code = Number.NaN;
  if (typeof parsed.code === "number") {
    code = parsed.code;
  } else if (typeof parsed.code === "string" && parsed.code.trim() !== "") {
    code = Number(parsed.code);
  }
  return Number.isFinite(code) && code !== 0
    ? {
        code,
        message: parsed.message,
        data: parsed.data,
      }
    : null;
}

export function parseEndfieldPositionSocketMessage(
  data: string | ArrayBuffer,
): EndfieldPositionData | null {
  return positionFromEnvelope(parseEndfieldSocketEnvelope(data));
}

export function parseEndfieldPositionSocketError(
  data: string | ArrayBuffer,
): ApiEnvelope<unknown> | null {
  return errorFromEnvelope(parseEndfieldSocketEnvelope(data));
}
