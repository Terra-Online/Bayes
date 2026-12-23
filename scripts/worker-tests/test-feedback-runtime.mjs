import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { makeSignature } from "better-auth/crypto";

import { migrateNativeDatabase } from "./native-test-database.mjs";
import { bundleFixture, Miniflare, root, within } from "./worker-test-runtime.mjs";

test("Bayes and the delivery Worker submit forum posts through their service binding", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "bayes-feedback-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const [bayes, feedback] = await Promise.all([
    bundleFixture(temporary, "openapiRuntime"),
    bundleFixture(temporary, "feedback", join(root, "oem-feedback/src/index.ts")),
  ]);
  const forum = "1462378579403735251";
  const issueChannel = "1462378792235438132";
  let issueType = 15;
  const threadId = "1462378579403735252";
  const authSecret = "local-feedback-test-secret-at-least-32-characters";
  const relaySecret = "test-feedback-relay-secret-at-least-32-characters";
  const sent = [];
  const requests = [];
  const attachments = [];
  let upstreamStatus = 201;
  let socket;
  const worker = new Miniflare({
    workers: [
      {
        ...bayes,
        name: "bayes",
        d1Databases: { DB: "feedback-test-db" },
        r2Buckets: { TICKETS: "test-ticket-files" },
        bindings: {
          BETTER_AUTH_URL: "https://api.opendfieldmap.org",
          BETTER_AUTH_SECRET: authSecret,
          GOOGLE_CLIENT_ID: "test-google",
          GOOGLE_CLIENT_SECRET: "test-google-secret",
          GITHUB_CLIENT_ID: "test-github",
          GITHUB_CLIENT_SECRET: "test-github-secret",
          DISCORD_CLIENT_ID: "test-discord",
          DISCORD_CLIENT_SECRET: "test-discord-secret",
          OEM_FEEDBACK_BRIDGE_SECRET: relaySecret,
        },
        durableObjects: {
          OEM_NOTIFICATION_DO: { className: "OEMNotificationDO", useSQLite: true },
        },
        ratelimits: {
          OEM_AUTH_RATE_LIMIT: { namespace_id: "102", simple: { limit: 120, period: 60 } },
          OEM_FEEDBACK_RATE_LIMIT: { namespace_id: "104", simple: { limit: 3, period: 60 } },
        },
        serviceBindings: { OEM_FEEDBACK: "oem-feedback" },
        outboundService: () => assert.fail("Only the feedback Worker may contact Discord"),
      },
      {
        ...feedback,
        name: "oem-feedback",
        bindings: {
          DISCORD_BOT_TOKEN: "stub-discord-token",
          DISCORD_FORUM_ID: forum,
          DISCORD_ISSUE_CHANNEL_ID: issueChannel,
        },
        durableObjects: { SUBMISSIONS: { className: "Submission", useSQLite: true } },
        outboundService: async (request) => {
          if (request.method === "GET") {
            assert.equal(request.url, `https://discord.com/api/v10/channels/${issueChannel}`);
            assert.equal(request.headers.get("authorization"), "Bot stub-discord-token");
            return Response.json({
              id: issueChannel,
              guild_id: "1338365284448206899",
              type: issueType,
            });
          }
          requests.push({ url: request.url, authorization: request.headers.get("authorization") });
          const multipart = request.headers.get("content-type")?.startsWith("multipart/form-data");
          const messageAttachments = [];
          if (multipart) {
            const form = await request.formData();
            const files = [...form.keys()].filter((key) => key.startsWith("files["));
            for (const [index, key] of files.entries()) {
              assert.equal(key, `files[${index}]`);
              const file = form.get(key);
              assert.ok(file instanceof File);
              attachments.push({
                name: file.name,
                type: file.type,
                size: file.size,
                sha256: createHash("sha256")
                  .update(Buffer.from(await file.arrayBuffer()))
                  .digest("hex"),
              });
              messageAttachments.push({ id: String(BigInt(threadId) + BigInt(index)) });
            }
            sent.push(JSON.parse(form.get("payload_json")));
          } else {
            sent.push(await request.json());
          }
          const postedThreadId = String(BigInt(threadId) + BigInt(sent.length - 1));
          return Response.json(
            {
              id: postedThreadId,
              channel_id: request.url.endsWith("/messages") ? issueChannel : undefined,
              parent_id: request.url.includes(issueChannel) ? issueChannel : forum,
              message: {
                id: postedThreadId,
                ...(multipart ? { attachments: messageAttachments } : {}),
              },
            },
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

    const submit = async (input, headers = {}) => {
      // Node and Miniflare have separate FormData implementations. Encode the
      // actual HTTP request once so Miniflare receives the browser-style boundary.
      const request = new Request("https://api.opendfieldmap.org/feedback/v1", {
        method: "POST",
        headers: {
          origin: "https://opendfieldmap.org",
          ...(input instanceof FormData ? {} : { "content-type": "application/json" }),
          "cf-connecting-ip": "192.0.2.1",
          ...headers,
        },
        body: input instanceof FormData ? input : JSON.stringify(input),
      });
      return worker.dispatchFetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: await request.arrayBuffer(),
      });
    };

    const body = "**Add a filter**\nDetails @everyone";
    const input = { submissionId: "01234567-89ab-4def-8901-23456789abcd", body };
    const signedIn = { authorization: "Bearer feedback-token" };
    const reply = await submit(input, signedIn);
    assert.deepEqual(requests, [
      {
        url: `https://discord.com/api/v10/channels/${forum}/threads`,
        authorization: "Bot stub-discord-token",
      },
    ]);
    assert.equal(reply.status, 200, await reply.clone().text());
    assert.deepEqual(await reply.json(), { threadId, ticket: "OEMFB-A001" });
    assert.equal(sent[0].name, "[OEM Suggestion] OEMFB-A001");
    assert.deepEqual(sent[0].message.allowed_mentions, { parse: [] });
    assert.deepEqual(sent[0].message.embeds, [
      { description: body, author: { name: "OEMTester | OEM ID 100001AA" } },
    ]);

    const replay = await submit(input, signedIn);
    assert.equal(replay.status, 200, await replay.clone().text());
    assert.deepEqual(await replay.json(), { threadId, ticket: "OEMFB-A001" });
    assert.equal(sent.length, 1);

    const guest = await submit({ submissionId: randomUUID(), body: "Guest suggestion" });
    assert.equal(guest.status, 200);
    const { threadId: guestThread, ticket: guestTicket } = await guest.json();
    assert.equal(guestTicket, "OEMFB-A002");
    assert.equal(sent[1].name, "[OEM Suggestion] OEMFB-A002");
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

    const imageId = randomUUID();
    const makeForm = (files, submissionId = imageId) => {
      const form = new FormData();
      form.set("body", "Map error with a screenshot");
      form.set("submissionId", submissionId);
      for (const file of files) {
        form.append("file", file);
      }
      return form;
    };
    const imageIp = { "cf-connecting-ip": "192.0.2.3" };
    const bytes = new Uint8Array(15 * 1024 * 1024);
    bytes.set([137, 80, 78, 71]);
    bytes[bytes.length - 1] = 63;
    const image = new File([bytes], "map.png", { type: "image/png" });
    const secondBytes = new Uint8Array(9 * 1024 * 1024);
    secondBytes.set([137, 80, 78, 71]);
    secondBytes[secondBytes.length - 1] = 127;
    const second = new File([secondBytes], "detail.png", { type: "image/png" });
    const imageReply = await submit(makeForm([image, second]), imageIp);
    assert.equal(imageReply.status, 200, await imageReply.clone().text());
    assert.deepEqual(attachments[0], {
      name: "map.png",
      type: "image/png",
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    assert.deepEqual(attachments[1], {
      name: "detail.png",
      type: "image/png",
      size: secondBytes.length,
      sha256: createHash("sha256").update(secondBytes).digest("hex"),
    });
    assert.deepEqual(sent[3].message.attachments, [
      { id: 0, filename: "map.png" },
      { id: 1, filename: "detail.png" },
    ]);
    assert.equal(sent[3].message.embeds[0].description, "Map error with a screenshot");
    const imageReplay = await submit(makeForm([image, second]), imageIp);
    assert.equal(imageReplay.status, 200);
    const changed = await submit(makeForm([second, image]), imageIp);
    assert.equal(changed.status, 422);
    assert.equal(attachments.length, 2);

    const event = {
      guildId: "1338365284448206899",
      forumId: forum,
      threadId,
      messageId: "1470000000000000001",
      authorName: "工单组",
      body: "收到\n已修复。",
    };
    const signedReply = (payload, { tampered = false, secondsAgo = 0 } = {}) => {
      const body = JSON.stringify(payload);
      const timestamp = String(Math.floor(Date.now() / 1000) - secondsAgo);
      const signature = createHmac("sha256", relaySecret)
        .update(`${timestamp}.${body}`)
        .digest("hex");
      return worker.dispatchFetch("https://api.opendfieldmap.org/feedback/v1/discord-replies", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-oem-feedback-timestamp": timestamp,
          "x-oem-feedback-signature": signature,
        },
        body: tampered ? body.replace("已修复", "未修复") : body,
      });
    };
    assert.equal((await signedReply(event, { tampered: true })).status, 401);
    assert.equal((await signedReply(event, { secondsAgo: 600 })).status, 401);
    assert.equal((await signedReply({ ...event, forumId: "1470000000000000000" })).status, 422);
    assert.equal((await signedReply({ ...event, recipientUserId: "spoofed" })).status, 422);

    const socketUrl = new URL("/notify/v1/live?access_token=feedback-token", await worker.ready);
    socketUrl.protocol = "ws:";
    socket = new WebSocket(socketUrl);
    const liveMessages = [];
    let resolveReady;
    let resolveReply;
    const ready = new Promise((resolve) => {
      resolveReady = resolve;
    });
    const liveReply = new Promise((resolve) => {
      resolveReply = resolve;
    });
    socket.addEventListener("message", ({ data }) => {
      const payload = JSON.parse(data);
      if (payload.event === "notification.ready") {
        resolveReady();
      }
      if (payload.notification?.type === "community.feedback.reply") {
        liveMessages.push(payload);
        resolveReply(payload);
      }
    });
    await within(ready);
    const recorded = await signedReply(event);
    assert.equal(recorded.status, 200, await recorded.clone().text());
    assert.deepEqual(await recorded.json(), { status: "recorded" });
    assert.deepEqual(await (await signedReply(event)).json(), { status: "duplicate" });
    assert.deepEqual(
      await (
        await signedReply({ ...event, threadId: guestThread, messageId: "1470000000000000002" })
      ).json(),
      { status: "untracked" },
    );
    const inbox = await worker.dispatchFetch(
      "https://api.opendfieldmap.org/notify/v1/community/messages",
      {
        headers: signedIn,
      },
    );
    assert.equal(inbox.status, 200, await inbox.clone().text());
    const messages = await inbox.json();
    assert.equal(messages.items.length, 1);
    assert.equal(messages.unread.community, 1);
    assert.equal(messages.items[0].type, "community.feedback.reply");
    assert.deepEqual(messages.items[0].payload.feedbackReply, {
      ticket: "OEMFB-A001",
      guildId: event.guildId,
      threadId: event.threadId,
      messageId: event.messageId,
      authorName: event.authorName,
      body: event.body,
    });
    const pushed = await within(liveReply);
    assert.deepEqual(pushed.notification, messages.items[0]);
    assert.equal(pushed.unread.community, 1);
    assert.equal(liveMessages.length, 1);

    await db.batch([
      db.prepare(
        "INSERT INTO users (id, email, name, nickname, email_verified, uid_number, uid_suffix) VALUES ('other', 'other@example.test', 'Other', 'Other', 1, 100002, 'AB')",
      ),
      db
        .prepare(
          "INSERT INTO auth_sessions (id, userId, token, expiresAt, createdAt, updatedAt) VALUES ('other-session', 'other', 'other-token', ?1, ?2, ?2)",
        )
        .bind(new Date(Date.now() + 86400000).toISOString(), now),
    ]);
    const otherInbox = await worker.dispatchFetch(
      "https://api.opendfieldmap.org/notify/v1/community/messages",
      {
        headers: { authorization: "Bearer other-token" },
      },
    );
    assert.equal(otherInbox.status, 200);
    assert.deepEqual((await otherInbox.json()).items, []);

    const invalidIp = { "cf-connecting-ip": "192.0.2.4" };
    const invalidType = new File(["unsupported"], "text.txt", { type: "text/plain" });
    const badMime = await submit(makeForm([invalidType], randomUUID()), invalidIp);
    assert.equal(badMime.status, 422);
    assert.equal((await badMime.json()).code, "MIME_NOT_ALLOWED");
    const oversized = new File([image, "extra bytes"], "map.png", { type: "image/png" });
    const badSize = await submit(makeForm([oversized], randomUUID()), invalidIp);
    assert.equal(badSize.status, 422);
    assert.equal((await badSize.json()).code, "UPLOAD_SIZE_INVALID");
    const small = new File(["extra image"], "extra.png", { type: "image/png" });
    const badCount = await submit(makeForm(Array(11).fill(small), randomUUID()), invalidIp);
    assert.equal(badCount.status, 422);
    assert.equal((await badCount.json()).code, "FEEDBACK_ATTACHMENT_COUNT");
    const tooLarge = await submit(makeForm([image, second, small], randomUUID()), {
      "cf-connecting-ip": "192.0.2.5",
    });
    assert.equal(tooLarge.status, 422);
    assert.equal((await tooLarge.json()).code, "FEEDBACK_ATTACHMENT_TOTAL");
    assert.equal(attachments.length, 2);

    const signature = await makeSignature("feedback-token", authSecret);
    const browser = {
      "cf-connecting-ip": "192.0.2.6",
      cookie: `__Secure-oem-chips.session_token=${encodeURIComponent(`feedback-token.${signature}`)}`,
    };
    const validCookie = await submit({ submissionId: randomUUID(), body: "Signed in" }, browser);
    assert.equal(validCookie.status, 200, await validCookie.clone().text());
    assert.equal(sent.at(-1).message.embeds[0].author.name, "OEMTester | OEM ID 100001AA");
    await db
      .prepare("UPDATE auth_sessions SET expiresAt = ?1 WHERE id = 'feedback-session'")
      .bind(new Date(Date.now() - 60_000).toISOString())
      .run();
    const expiredCookie = await submit(
      { submissionId: randomUUID(), body: "Session expired" },
      browser,
    );
    assert.equal(expiredCookie.status, 200, await expiredCookie.clone().text());
    assert.equal(sent.at(-1).message.embeds[0].author.name, "Guest");

    const { latest } = await db.prepare("SELECT MAX(id) AS latest FROM feedback_tickets").first();
    const concurrent = await Promise.all(
      [7, 8].map(async (i) => {
        const response = await submit(
          { submissionId: randomUUID(), body: `Concurrent suggestion ${i}` },
          { "cf-connecting-ip": `192.0.2.${i}` },
        );
        assert.equal(response.status, 200, await response.clone().text());
        return (await response.json()).ticket;
      }),
    );
    assert.deepEqual(
      concurrent.sort(),
      [latest + 1, latest + 2].map((id) => `OEMFB-A${String(id).padStart(3, "0")}`),
    );

    const beforeWorld = sent.length;
    for (const origin of ["https://world.opendfieldmap.org", "https://world.oem.re"]) {
      const response = await submit(
        { submissionId: randomUUID(), body: "World suggestion" },
        { origin, "cf-connecting-ip": "192.0.2.21" },
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("access-control-allow-origin"), origin);
    }
    const denied = await submit(
      { submissionId: randomUUID(), body: "Untrusted origin" },
      { origin: "https://world.oem.re.example.org" },
    );
    assert.equal(denied.status, 403);
    assert.equal(sent.length, beforeWorld + 2);

    const diagnostic = {
      submissionId: randomUUID(),
      body: "terrain/fill @everyone exceeded sample budget",
      issue: {
        build: "main-local.js",
        browser: "Firefox",
        locale: "en-US",
        device: "Mac",
        display: "1512x982",
        stage: "pipeline",
        adapter: "default",
        limits: "32 B",
        features: "texture-compression-bc",
      },
    };
    const world = { origin: "https://world.oem.re", ...signedIn, "cf-connecting-ip": "192.0.2.74" };
    const mainSite = { ...signedIn, "cf-connecting-ip": "192.0.2.73" };
    assert.equal((await submit(diagnostic, mainSite)).status, 403);
    const issue = await submit(diagnostic, world);
    assert.equal(issue.status, 200, await issue.clone().text());
    const receipt = await issue.json();
    assert.equal(receipt.ticket, "OEMIS-B001");
    assert.equal(
      requests.at(-1).url,
      `https://discord.com/api/v10/channels/${issueChannel}/threads`,
    );
    assert.equal(sent.at(-1).name, "[OEM Issue]OEMIS-B001");
    assert.deepEqual(sent.at(-1).message.allowed_mentions, { parse: [] });
    const details = sent.at(-1).message.embeds[0];
    assert.equal(details.author, undefined);
    assert.ok(details.description.includes(diagnostic.body));
    assert.ok(
      details.fields.some((field) => field.name === "limits" && field.value.includes("32 B")),
    );
    const delivered = sent.length;
    assert.deepEqual(await (await submit(diagnostic, world)).json(), receipt);
    assert.equal(
      (await submit({ ...diagnostic, issue: { ...diagnostic.issue, display: "changed" } }, world))
        .status,
      422,
    );
    assert.equal(sent.length, delivered);
    issueType = 0;
    const text = await submit(
      { ...diagnostic, submissionId: randomUUID() },
      { ...world, origin: "https://world.opendfieldmap.org", "cf-connecting-ip": "192.0.2.75" },
    );
    assert.equal((await text.json()).ticket, "OEMIS-B002");
    assert.equal(
      requests.at(-1).url,
      `https://discord.com/api/v10/channels/${issueChannel}/messages`,
    );
    assert.equal(sent.at(-1).content, "[OEM Issue]OEMIS-B002");
    const issueCount = await db.prepare("SELECT count(*) AS n FROM world_issue_tickets").first("n");
    assert.equal(issueCount, 2);

    const relay = await worker.getWorker("oem-feedback");
    const internalSubmit = (input) =>
      relay.fetch("https://feedback.internal/submit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          submissionId: randomUUID(),
          body: "Legacy payload",
          author: null,
          ...input,
        }),
      });
    const oldBayes = await internalSubmit({});
    assert.equal(oldBayes.status, 200);
    assert.equal(sent.at(-1).name, "[OEM Suggestion]");
    const posted = sent.length;
    const expiredReceipt = await internalSubmit({
      ticket: "OEMFB-A001",
      confirmedThreadId: threadId,
    });
    assert.deepEqual(await expiredReceipt.json(), { threadId });
    assert.equal(sent.length, posted);

    upstreamStatus = 401;
    const outageId = randomUUID();
    const outageIp = { "cf-connecting-ip": "192.0.2.94" };
    const queued = await submit(makeForm([image, second], outageId), outageIp);
    assert.equal(queued.status, 202, await queued.clone().text());
    const saved = await queued.json();
    assert.equal(saved.queued, true);
    const read = () =>
      db.prepare("SELECT * FROM feedback_tickets WHERE submission_id=?").bind(outageId).first();
    const pending = await read();
    assert.equal(pending.delivery, "pending");
    const draft = JSON.parse(pending.payload);
    assert.equal(draft.input.body, "Map error with a screenshot");
    const bucket = await worker.getR2Bucket("TICKETS", "bayes");
    assert.equal((await bucket.head(draft.files[0].key)).size, image.size);
    const queuedIssue = await submit(
      { ...diagnostic, submissionId: randomUUID() },
      { ...world, ...outageIp },
    );
    assert.equal(queuedIssue.status, 202);
    const beforeRetry = sent.length;
    upstreamStatus = 201;
    const backend = await worker.getWorker("bayes");
    await db.batch(
      ["feedback_tickets", "world_issue_tickets"].map((table) =>
        db.prepare(`UPDATE ${table} SET due_at=0 WHERE delivery='pending'`),
      ),
    );
    await backend.scheduled();
    assert.equal(sent.length, beforeRetry + 2);
    assert.equal(sent.at(-1).name, "[OEM Suggestion] " + saved.ticket);
    assert.deepEqual(attachments.slice(-2), attachments.slice(0, 2));
    assert.equal((await read()).delivery, "sent");
    assert.equal(
      await db
        .prepare("SELECT delivery FROM feedback_tickets WHERE submission_id=?")
        .bind(uncertain.submissionId)
        .first("delivery"),
      "review",
    );
    await db
      .prepare("UPDATE feedback_tickets SET purge_at=0 WHERE submission_id=?")
      .bind(outageId)
      .run();
    await backend.scheduled();
    assert.equal((await read()).payload, null);
    assert.equal(await bucket.head(draft.files[0].key), null);
    assert.equal(sent.length, beforeRetry + 2);
  } finally {
    socket?.close();
    await worker.dispose();
  }
});
