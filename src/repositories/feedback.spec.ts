import { expect, it } from "vitest";

import { findFeedbackThread, reserveFeedbackTicket } from "@/repositories/feedback";
import { createTestDatabase } from "@/test/database/createTestDatabase";
import { applyMigrations, migrations } from "@/test/database/migrations";

it("preserves a registered thread when sequential tickets are introduced", async () => {
  const database = createTestDatabase(migrations.filter((file) => file < "0042"));
  try {
    database.sqlite.exec(`
      INSERT INTO users (id, email, name, nickname, email_verified, uid_number, uid_suffix)
      VALUES ('submitter', 'submitter@example.test', 'Submitter', 'Submitter', 1, 100001, 'AA');
      INSERT INTO feedback_threads (thread_id, submission_id, recipient_user_id)
      VALUES ('1462378579403735252', 'legacy-submission', 'submitter');
    `);
    applyMigrations(
      database.sqlite,
      migrations.filter((file) => file >= "0042"),
    );

    expect(await findFeedbackThread(database.db, "1462378579403735252")).toEqual({
      id: 1,
      recipientUserId: "submitter",
    });
    expect(await reserveFeedbackTicket(database.db, "legacy-submission", "submitter")).toEqual({
      id: 1,
      recipientUserId: "submitter",
      threadId: "1462378579403735252",
    });
    expect(await reserveFeedbackTicket(database.db, "new-submission", null)).toEqual({
      id: 2,
      recipientUserId: null,
      threadId: null,
    });
  } finally {
    database.close();
  }
});
