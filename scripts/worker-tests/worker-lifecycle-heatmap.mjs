import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { get } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";

import { within } from "./worker-test-runtime.mjs";

const hourMs = 3_600_000;
const scene = "base01_lv001";

async function rawGet(url, headers) {
  return new Promise((resolve, reject) => {
    const request = get(url, { headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () =>
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks),
        }),
      );
    });
    request.on("error", reject);
  });
}

export async function testHeatmap(t, { worker, heatmapDb, read, connect, authHeaders }) {
  await t.test(
    "native HTTP, two browser-style sockets, and a retry share one receipt",
    async (scenario) => {
      const game = await worker.getWorker("upstream");
      assert.equal(
        (await game.fetch("https://game.test/test/mode", { method: "POST", body: "heatmap" }))
          .status,
        200,
      );
      await read("seed-binding");
      const observe = async (path) => {
        const stream = await connect(path, authHeaders);
        scenario.after(() => {
          if (stream.socket.readyState === 1) {
            stream.socket.close(1000);
          }
        });
        const frames = [];
        for (let i = 0; i < 4; i++) {
          frames.push(JSON.parse(await stream.next()));
          if (frames.at(-1).type === "position") {
            break;
          }
        }
        assert.deepEqual(
          frames.map(({ type, status }) => status ?? type),
          ["connecting", "connected", "position"],
        );
        assert.equal(frames.at(-1).data.levelId, scene);
        return stream;
      };
      const sockets = await Promise.all([
        observe("locator/position-stream"),
        observe("locator/position-stream"),
      ]);
      const cells = heatmapDb.prepare("SELECT scene, cx, cz, n FROM hm_cell");
      let rows;
      for (let attempt = 0; attempt < 40; attempt++) {
        rows = (await cells.all()).results;
        if (rows.length > 0) {
          break;
        }
        await delay(15);
      }
      assert.deepEqual(rows, [{ scene, cx: -25, cz: -4, n: 1 }]);
      await delay(275); // Let the HTTP cache return a stale position and refresh upstream.
      const http = await worker.dispatchFetch(
        "https://fixture.test/locator/position?socket_ticket=1",
        { headers: authHeaders },
      );
      assert.equal(http.status, 200);
      assert.ok(["stale", "miss"].includes(http.headers.get("x-locator-cache")));
      const { socketTicket } = await http.json();
      assert.ok(socketTicket);
      sockets.push(
        await observe(`locator/position-stream?ticket=${encodeURIComponent(socketTicket)}`),
      );
      for (const stream of sockets) {
        stream.socket.send("close");
        assert.equal((await within(stream.closed)).code, 1000);
      }
      assert.deepEqual((await cells.all()).results, rows);
      assert.deepEqual(
        (await heatmapDb.prepare("SELECT length(tag) AS bytes, COUNT(*) AS n FROM hm_seen").all())
          .results,
        [{ bytes: 16, n: 1 }],
      );
    },
  );

  await t.test(
    "native D1 registration and publishing serve strong gzip validators and anonymous CORS",
    async () => {
      const { hour } = await heatmapDb.prepare("SELECT MIN(hour) AS hour FROM hm_cell").first();
      const base = await worker.ready;
      const prefix = `/locator/heatmap/v1/v2/${scene}/p/120d/${hour + 1}/0`;
      const tileUrl = new URL(`${prefix}/-1/-1.hm`, base);
      const before = await within(rawGet(tileUrl));
      assert.equal(before.status, 404);
      const insert = heatmapDb.prepare(
        "INSERT INTO hm_admit (hour, tag, scene, cx, cz) VALUES (?, ?, ?, ?, ?)",
      );
      for (let i = 1; i <= 4; i++) {
        await insert.bind(hour, new Uint8Array(16).fill(i).buffer, scene, -25, -4).run();
      }
      const response = await worker.dispatchFetch("https://fixture.test/test-heatmap-publish", {
        method: "POST",
        body: String((hour + 1) * hourMs + 5 * 60_000),
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(
        await heatmapDb
          .prepare("SELECT published_through, generation FROM hm_head WHERE scene = ?")
          .bind(scene)
          .first(),
        { published_through: hour + 1, generation: 1 },
      );
      const tile = await within(
        rawGet(tileUrl, { "accept-encoding": "gzip", origin: "http://localhost:5173" }),
      );
      assert.equal(tile.status, 200);
      assert.equal(tile.headers["content-encoding"], "gzip");
      assert.equal(tile.headers["access-control-allow-origin"], "http://localhost:5173");
      assert.match(tile.headers["access-control-expose-headers"], /ETag/i);
      const body = gunzipSync(tile.body);
      assert.equal(body.subarray(0, 8).toString("hex"), "484d303102040000");
      assert.equal(body.readUInt32LE(8 + (252 * 256 + 231) * 4), 5);
      assert.equal(tile.headers.etag, `"${createHash("sha256").update(tile.body).digest("hex")}"`);
      const copy = await worker.dispatchFetch("https://fixture.test/test-heatmap-copy", {
        method: "POST",
        body: tileUrl.pathname.replace("/locator/heatmap/v1/", ""),
      });
      assert.equal(copy.status, 200);
      assert.equal(copy.headers.get("etag"), tile.headers.etag);
      assert.equal(copy.headers.get("x-test-encoding"), "gzip");
      assert.deepEqual(Buffer.from(await copy.arrayBuffer()), tile.body);
      const shared = await within(
        rawGet(tileUrl, {
          "accept-encoding": "gzip",
          cookie: "unrelated=1",
          origin: "http://localhost:5176",
        }),
      );
      assert.deepEqual(shared.body, tile.body);
      assert.equal(shared.headers.etag, tile.headers.etag);
      assert.equal(shared.headers["access-control-allow-origin"], "http://localhost:5176");
      const conditional = await within(
        rawGet(tileUrl, {
          "accept-encoding": "gzip",
          "if-none-match": `W/${tile.headers.etag}`,
          origin: "http://localhost:5176",
        }),
      );
      assert.equal(conditional.status, 304);
      assert.equal(conditional.headers.etag, tile.headers.etag);
      assert.equal(conditional.headers["access-control-allow-origin"], "http://localhost:5176");
      assert.equal(conditional.body.length, 0);
      const empty = await within(rawGet(new URL(`${prefix}/0/0.hm`, base)));
      assert.equal(empty.status, 204);
      const preflight = await worker.dispatchFetch(tileUrl, {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:5173",
          "access-control-request-method": "GET",
          "access-control-request-headers": "if-none-match",
        },
      });
      assert.equal(preflight.status, 204);
      assert.match(preflight.headers.get("access-control-allow-headers"), /if-none-match/i);
      const currentManifest = await read(`locator/heatmap?scene=${scene}`);
      assert.equal(
        currentManifest.blocks[0].tileUrl.replace("{lod}/{tx}/{tz}", "0/-1/-1"),
        `/locator/heatmap/v1/v2/${scene}/p/current/${hour + 1}/0/-1/-1.hm`,
      );
      const manifest = await read(`locator/heatmap?scene=${scene}&window=all`);
      assert.equal(manifest.publishedThrough, new Date((hour + 1) * hourMs).toISOString());
      assert.equal(
        manifest.blocks[0].tileUrl.replace("{lod}/{tx}/{tz}", "0/-1/-1"),
        `/locator/heatmap/v1/v2/${scene}/p/all/${hour + 1}/0/-1/-1.hm`,
      );
    },
  );
}
