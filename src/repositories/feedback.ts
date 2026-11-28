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

export async function recordFeedbackThread(
  db: D1Database,
  ticketId: number,
  threadId: string,
): Promise<void> {
  const record = await db
    .prepare(
      `UPDATE feedback_tickets SET thread_id = ?2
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
