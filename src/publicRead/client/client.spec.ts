import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PublicSubmissionImage } from "@/repositories/submission/types";
import { publicReadResponse } from "@/routes/uploads/responses";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn<(request: Request, init?: RequestInit) => Promise<Response>>(),
}));

vi.mock("cloudflare:workers", () => ({
  exports: {
    PublicReadCache: {
      fetch: mocks.fetch,
    },
  },
}));

import { readPublicImagesFromWorkersCache } from "./client";

describe("public image cache responses", () => {
  const image: PublicSubmissionImage = {
    snapshotId: "snapshot-image",
    id: "image",
    markerId: "marker",
    url: "https://assets.example/image.webp",
    content: "Visible image",
    author: null,
    status: "active",
    upvoteCount: 0,
    flagCount: 0,
    createdAt: "2026-09-10T00:00:00.000Z",
  };

  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.fetch.mockRejectedValue(new Error("Unconfigured public cache fetch"));
  });
  afterEach(() => vi.restoreAllMocks());

  it("keeps the exact public cache key and request encoding for each normalized marker", async () => {
    mocks.fetch.mockImplementation(async () => Response.json({ items: [] }));
    const payload = {
      markerIds: ["点位 + &", "a/#?", " 点位 + & ", "0123", "123", "*.-_"],
      limit: 6,
      cacheNamespace: "test" as const,
      assetBaseUrl: "https://assets.example/path~a",
    };
    const result = await readPublicImagesFromWorkersCache(payload);
    expect(result).toMatchObject({ ok: true, payload: { items: [] } });
    const suffix = "&limit=24&namespace=test&assetBaseUrl=https%3A%2F%2Fassets.example%2Fpath%7Ea";
    const paths = [
      "/images?markerId=*.-_" + suffix,
      "/images?markerId=0123" + suffix,
      "/images?markerId=123" + suffix,
      "/images?markerId=a%2F%23%3F" + suffix,
      "/images?markerId=%E7%82%B9%E4%BD%8D+%2B+%26" + suffix,
    ];
    expect(
      mocks.fetch.mock.calls.map(([request, init]) => [request.url, init?.cf?.cacheKey]),
    ).toEqual(paths.map((path) => ["https://public-read-cache.internal" + path, "/v3" + path]));
  });

  it("rejects a malformed successful cache reply and allows a later read to succeed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ items: {} }))
      .mockResolvedValueOnce(Response.json({ items: [image] }));
    const payload = {
      markerIds: ["marker"],
      limit: 6,
      cacheNamespace: "prod" as const,
      assetBaseUrl: "https://assets.example",
    };
    const failed = publicReadResponse(await readPublicImagesFromWorkersCache(payload), true);
    expect(failed.status).toBe(502);
    expect(failed.headers.get("cache-control")).toBe("private, no-store");
    expect(await failed.json()).toEqual({
      code: "PUBLIC_CACHE_READ_FAILED",
      message: "Public cache reads failed.",
    });

    const recovered = publicReadResponse(await readPublicImagesFromWorkersCache(payload), true);
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("cache-control")).toMatch(/^public, max-age=\d+$/);
    expect(await recovered.json()).toEqual({ items: [image] });
  });

  it("keeps usable markers when another cache reply has no items array", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.fetch.mockImplementation(async (request) =>
      new URL(request.url).searchParams.get("markerId") === "broken"
        ? Response.json({ items: null })
        : Response.json({ items: [image] }),
    );
    const response = publicReadResponse(
      await readPublicImagesFromWorkersCache({
        markerIds: ["marker", "broken"],
        limit: 6,
        cacheNamespace: "prod",
        assetBaseUrl: "https://assets.example",
      }),
      true,
    );
    expect(response.status).toBe(200);
    // Caching a partial list would hide the failed marker even after it recovers.
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      items: [image],
      partial: true,
      failedMarkerIds: ["broken"],
    });
  });

  it("preserves overload backoff when every marker fails by a different cause", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.fetch.mockImplementation(async (request) => {
      if (new URL(request.url).searchParams.get("markerId") === "overloaded") {
        throw Object.assign(new Error("Too much work queued"), { overloaded: true });
      }
      return Response.json({ items: null });
    });
    const response = publicReadResponse(
      await readPublicImagesFromWorkersCache({
        markerIds: ["malformed", "overloaded"],
        limit: 6,
        cacheNamespace: "prod",
        assetBaseUrl: "https://assets.example",
      }),
      true,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      code: "PUBLIC_CACHE_READ_FAILED",
      message: "Public cache reads failed.",
    });
  });
});
