type Ticket = {
  id: number;
  recipientUserId: string | null;
  threadId: string | null;
};

export async function reserveFeedbackTicket(
  db: D1Database,
  submissionId: string,
  recipientUserId: string | null,
): Promise<Ticket> {
  const [, found] = await db.batch<Ticket>([
    db
      .prepare(
        `INSERT INTO feedback_tickets (submission_id, recipient_user_id)
       SELECT ?1, ?2
       WHERE NOT EXISTS (SELECT 1 FROM feedback_tickets WHERE submission_id = ?1)`,
      )
      .bind(submissionId, recipientUserId),
    db
      .prepare(
        `SELECT id, recipient_user_id AS recipientUserId, thread_id AS threadId
       FROM feedback_tickets WHERE submission_id = ?1`,
      )
      .bind(submissionId),
  ]);
  const ticket = found?.results?.[0];
  if (!ticket) {
    throw new Error("The reserved feedback ticket could not be read.");
  }
  return ticket;
}

export async function reserveIssueTicket(db: D1Database, submissionId: string): Promise<Ticket> {
  // INSERT OR IGNORE would advance AUTOINCREMENT on each replay.
  const [, found] = await db.batch<Ticket>([
    db
      .prepare(
        `INSERT INTO world_issue_tickets (submission_id)
       SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM world_issue_tickets WHERE submission_id = ?1)`,
      )
      .bind(submissionId),
    db
      .prepare(
        `SELECT id, NULL AS recipientUserId, thread_id AS threadId
       FROM world_issue_tickets WHERE submission_id = ?1`,
      )
      .bind(submissionId),
  ]);
  const ticket = found?.results?.[0];
  if (!ticket) {
    throw new Error("The reserved World issue could not be read.");
  }
  return ticket;
}

export async function recordFeedbackThread(
  db: D1Database,
  ticketId: number,
  threadId: string,
  issue = false,
): Promise<void> {
  const table = issue ? "world_issue_tickets" : "feedback_tickets";
  const record = await db
    .prepare(
      `UPDATE ${table} SET thread_id = ?2
       WHERE id = ?1 AND (thread_id IS NULL OR thread_id = ?2)
       RETURNING thread_id`,
    )
    .bind(ticketId, threadId)
    .first<{ thread_id: string }>();
  if (!record) {
    throw new Error("Discord feedback thread conflicts with its original submission.");
  }
}

export function findFeedbackThread(db: D1Database, threadId: string) {
  return db
    .prepare(
      `SELECT id, recipient_user_id AS recipientUserId
       FROM feedback_tickets WHERE thread_id = ?1`,
    )
    .bind(threadId)
    .first<{ id: number; recipientUserId: string | null }>();
}
