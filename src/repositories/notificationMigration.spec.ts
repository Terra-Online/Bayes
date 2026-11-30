import { afterEach, expect, it } from "vitest";

import { findFeedbackThread } from "@/repositories/feedback";
import { discordFeedbackGuild, type ReplyNotification } from "@/services/feedback/contract/reply";
import { collectNotifications } from "@/services/notify/collect";
import { createTestDatabase, type TestDatabase } from "@/test/database/createTestDatabase";
import { applyMigrations, migrations } from "@/test/database/migrations";
import { insertLegacyUser } from "@/test/fixtures/legacyUsers";
import { insertSubmission } from "@/test/fixtures/submissions";
import { insertUser } from "@/test/fixtures/users";

import {
  createFeedbackReplyNotification,
  getNotificationUnreadCounts,
  listNotifications,
  serializeNotificationItem,
} from "./notifications";

let database: TestDatabase;
afterEach(() => database?.close());

it("flattens legacy cards under the unified user ID, preserves reads and targets, and skips old audits", async () => {
  database = createTestDatabase(migrations.filter((file) => file < "0040"));
  const owner = insertLegacyUser(database.sqlite, { uid: "owner", uid_number: 100001 });
  database.sqlite
    .prepare("INSERT INTO auth_users (id, name, email) VALUES ('owner-auth', 'Owner', ?)")
    .run(owner.email);
  for (const id of ["a", "b"]) {
    insertSubmission(database.sqlite, { id, userId: "owner" });
  }
  database.sqlite.exec(`INSERT INTO notifications
    (id,recipient_user_id,category,type,dedupe_key,read_at,created_at) VALUES
    ('unread','owner','system','system.submission.approved','group:unread',NULL,'2026-10-01 00:00:00'),
    ('read','owner','system','system.submission.approved','group:read','read-at','2026-10-02 00:00:00'),
    ('no-children','owner','community','community.comment.reply','old-reply',NULL,'2026-10-03 00:00:00');
    INSERT INTO notification_messages
      (id,notification_id,actor_user_id,submission_id,marker_id,payload_json,dedupe_key,created_at) VALUES
    ('u1','unread','owner','a','point-a','{"kind":"comment"}','system:a:snapshot-a:pending_openai:approved','2026-10-01 00:00:00'),
    ('u2','unread',NULL,'b','point-b','{"kind":"comment"}','event:u2','2026-10-01 00:00:01'),
    ('r1','read',NULL,'a','point-a','{"kind":"comment"}','event:r1','2026-10-02 00:00:00'),
    ('r2','read',NULL,'b','point-b','{"kind":"comment"}','event:r2','2026-10-02 00:00:01');
    INSERT INTO ugc_snapshots_review_audit
      (id,snapshot_id,from_status,to_status,source,created_at)
    VALUES('old-audit','snapshot-a','pending_openai','approved','ai','2026-10-01T00:00:00.000Z');`);
  applyMigrations(
    database.sqlite,
    migrations.filter((file) => file >= "0040"),
  );
  expect(
    database.sqlite
      .prepare(`SELECT id,submission_id,marker_id,read_at FROM notifications ORDER BY id`)
      .all(),
  ).toEqual([
    { id: "legacy-message:r2", submission_id: "b", marker_id: "point-b", read_at: "read-at" },
    { id: "legacy-message:u2", submission_id: "b", marker_id: "point-b", read_at: null },
    { id: "no-children", submission_id: null, marker_id: null, read_at: null },
    { id: "read", submission_id: "a", marker_id: "point-a", read_at: "read-at" },
    { id: "unread", submission_id: "a", marker_id: "point-a", read_at: null },
  ]);
  expect(
    database.sqlite
      .prepare("SELECT user_id,system_unread,community_unread FROM notification_counters")
      .get(),
  ).toEqual({ user_id: "owner-auth", system_unread: 2, community_unread: 1 });
  expect(
    database.sqlite
      .prepare("SELECT actor_user_id, recipient_user_id FROM notifications WHERE id = 'unread'")
      .get(),
  ).toEqual({ actor_user_id: "owner-auth", recipient_user_id: "owner-auth" });
  expect(
    database.sqlite
      .prepare("SELECT id,event_sequence,operation_kind FROM ugc_snapshots_review_audit")
      .get(),
  ).toEqual({ id: "old-audit", event_sequence: 1, operation_kind: "legacy" });
  expect(await collectNotifications(database.db, "owner-auth")).toEqual([]);
  expect(database.sqlite.prepare("SELECT COUNT(*) AS count FROM notifications").get()).toEqual({
    count: 5,
  });
  expect(database.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("aborts a legacy identity collision without deleting either original card", () => {
  database = createTestDatabase(migrations.filter((file) => file < "0042"));
  insertUser(database.sqlite, { uid: "owner" });
  database.sqlite.exec(`INSERT INTO notifications
    (id,recipient_user_id,category,type,dedupe_key) VALUES
    ('group','owner','system','system.submission.approved','group'),
    ('legacy-message:second','owner','system','system.submission.approved','saved');
    INSERT INTO notification_messages(id,notification_id,dedupe_key,created_at) VALUES
    ('first','group','first','2026-10-01T00:00:00.000Z'),
    ('second','group','second','2026-10-01T00:00:01.000Z');`);
  expect(() =>
    applyMigrations(
      database.sqlite,
      migrations.filter((file) => file >= "0042"),
    ),
  ).toThrow();
  expect(database.sqlite.prepare("SELECT id FROM notifications ORDER BY id").all()).toEqual([
    { id: "group" },
    { id: "legacy-message:second" },
  ]);
  expect(
    database.sqlite.prepare("SELECT COUNT(*) AS count FROM notification_messages").get(),
  ).toEqual({ count: 2 });
});

it("preserves production feedback replies and ticket recipients during the inbox cutover", async () => {
  const inboxMigrations = ["0041_ugc_event_facts.sql", "0042_notification_inbox.sql"];
  database = createTestDatabase(migrations.filter((file) => !inboxMigrations.includes(file)));
  insertUser(database.sqlite, { uid: "recipient" });
  const reply: ReplyNotification = {
    ticket: "OEMFB-A001",
    guildId: discordFeedbackGuild,
    threadId: "1470000000000000002",
    messageId: "1470000000000000003",
    authorName: "Moderator",
    body: "We received your suggestion.",
  };
  const readAt = "2026-11-28T11:00:00.000Z";
  database.sqlite
    .prepare(
      "INSERT INTO feedback_tickets (submission_id, thread_id, recipient_user_id) VALUES (?, ?, ?)",
    )
    .run("submission", reply.threadId, "recipient");
  database.sqlite
    .prepare(
      `INSERT INTO notifications
       (id, recipient_user_id, category, type, payload_json, dedupe_key, created_at, read_at)
       VALUES ('saved-reply', 'recipient', 'community', 'community.feedback.reply', ?, ?, ?, ?)`,
    )
    .run(
      JSON.stringify({ feedbackReply: reply }),
      `feedback:discord:${reply.messageId}`,
      "2026-11-28T10:00:00.000Z",
      readAt,
    );

  applyMigrations(database.sqlite, inboxMigrations);

  expect(await findFeedbackThread(database.db, reply.threadId)).toMatchObject({
    id: 1,
    recipientUserId: "recipient",
  });
  const { items } = await listNotifications(database.db, {
    userId: "recipient",
    category: "community",
    limit: 10,
  });
  expect(items.map(serializeNotificationItem)).toEqual([
    expect.objectContaining({
      id: "saved-reply",
      type: "community.feedback.reply",
      payload: { feedbackReply: reply },
      readAt,
    }),
  ]);
  expect(await createFeedbackReplyNotification(database.db, "recipient", reply)).toBeNull();
  expect(await getNotificationUnreadCounts(database.db, "recipient")).toEqual({
    system: 0,
    community: 0,
    total: 0,
  });
  expect(database.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});
