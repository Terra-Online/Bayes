import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { migrateNativeDatabase } from "./native-test-database.mjs";
import { bundleFixture, Miniflare, root } from "./worker-test-runtime.mjs";

test("Bayes and the delivery Worker submit forum posts through their service binding", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "bayes-feedback-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const [bayes, feedback] = await Promise.all([
    bundleFixture(temporary, "openapiRuntime"),
    bundleFixture(temporary, "feedback", join(root, "oem-feedback/src/index.ts")),
  ]);
  const forum = "1462378579403735251";
  const threadId = "1462378579403735252";
  const sent = [];
  const requests = [];
  let upstreamStatus = 201;
  const worker = new Miniflare({
    workers: [
      {
        ...bayes,
        name: "bayes",
        d1Databases: { DB: "feedback-test-db" },
        bindings: {
          BETTER_AUTH_URL: "https://api.opendfieldmap.org",
          BETTER_AUTH_SECRET: "local-feedback-test-secret-at-least-32-characters",
          GOOGLE_CLIENT_ID: "test-google",
          GOOGLE_CLIENT_SECRET: "test-google-secret",
          GITHUB_CLIENT_ID: "test-github",
          GITHUB_CLIENT_SECRET: "test-github-secret",
          DISCORD_CLIENT_ID: "test-discord",
          DISCORD_CLIENT_SECRET: "test-discord-secret",
        },
        ratelimits: {
          OEM_FEEDBACK_RATE_LIMIT: { namespace_id: "104", simple: { limit: 3, period: 60 } },
        },
        serviceBindings: { OEM_FEEDBACK: "oem-feedback" },
        outboundService: () => assert.fail("Only the feedback Worker may contact Discord"),
      },
      {
        ...feedback,
        name: "oem-feedback",
        bindings: { DISCORD_BOT_TOKEN: "stub-discord-token", DISCORD_FORUM_ID: forum },
        durableObjects: { SUBMISSIONS: { className: "Submission", useSQLite: true } },
        outboundService: async (request) => {
          requests.push({ url: request.url, authorization: request.headers.get("authorization") });
          sent.push(await request.json());
          return Response.json(
            { id: threadId, parent_id: forum, message: { id: threadId } },
            { status: upstreamStatus },
          );
        },
      },
    ],
  });
  try {
    const db = await worker.getD1Database("DB", "bayes");
    await migrateNativeDatabase(db);
    await db
      .prepare(
        "INSERT INTO users (id, email, name, nickname, email_verified, uid_number, uid_suffix) VALUES ('test', 'test@example.test', 'Test', 'OEMTester', 1, 100001, 'AA')",
      )
      .run();
    const now = new Date().toISOString();
    await db
      .prepare(
        "INSERT INTO auth_sessions (id, userId, token, expiresAt, createdAt, updatedAt) VALUES ('feedback-session', 'test', 'feedback-token', ?1, ?2, ?2)",
      )
      .bind(new Date(Date.now() + 86400000).toISOString(), now)
      .run();

    const submit = (input, headers = {}) =>
      worker.dispatchFetch("https://api.opendfieldmap.org/feedback/v1", {
        method: "POST",
        headers: {
          origin: "https://opendfieldmap.org",
          "content-type": "application/json",
          "cf-connecting-ip": "192.0.2.1",
          ...headers,
        },
        body: JSON.stringify(input),
      });

    const body = "**Add a filter**\nDetails @everyone";
    const input = { submissionId: randomUUID(), body };
    const signedIn = { authorization: "Bearer feedback-token" };
    const reply = await submit(input, signedIn);
    assert.deepEqual(requests, [
      {
        url: `https://discord.com/api/v10/channels/${forum}/threads`,
        authorization: "Bot stub-discord-token",
      },
    ]);
    assert.equal(reply.status, 200, await reply.clone().text());
    assert.deepEqual(await reply.json(), { threadId });
    assert.deepEqual(sent[0].message.allowed_mentions, { parse: [] });
    assert.deepEqual(sent[0].message.embeds, [
      { description: body, author: { name: "OEMTester · OEM UID 100001AA" } },
    ]);

    const replay = await submit(input, signedIn);
    assert.equal(replay.status, 200, await replay.clone().text());
    assert.deepEqual(await replay.json(), { threadId });
    assert.equal(sent.length, 1);

    const guest = await submit({ submissionId: randomUUID(), body: "Guest suggestion" });
    assert.equal(guest.status, 200);
    assert.equal(sent[1].message.embeds[0].author.name, "Guest");
    const throttled = await submit({ submissionId: randomUUID(), body: "Rate limited" });
    assert.equal(throttled.status, 429);
    assert.equal(sent.length, 2);

    const separateIp = { "cf-connecting-ip": "192.0.2.2" };
    const forged = await submit(
      { ...input, author: { uid: "9876", nickname: "Spoof" } },
      separateIp,
    );
    assert.equal(forged.status, 422);
    upstreamStatus = 502;
    const uncertain = { submissionId: randomUUID(), body: "Confirm failed delivery" };
    const failed = await submit(uncertain, separateIp);
    assert.equal(failed.status, 409);
    upstreamStatus = 201;
    const retried = await submit(uncertain, separateIp);
    assert.equal(retried.status, 409);
    assert.equal(sent.length, 3);
  } finally {
    await worker.dispose();
  }
});
