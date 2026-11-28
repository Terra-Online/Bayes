export async function recordFeedbackThread(
  db: D1Database,
  threadId: string,
  submissionId: string,
  recipientUserId: string,
): Promise<void> {
  const record = await db
    .prepare(
      `INSERT INTO feedback_threads (thread_id, submission_id, recipient_user_id)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(thread_id) DO UPDATE SET thread_id = excluded.thread_id
       WHERE feedback_threads.submission_id = excluded.submission_id
         AND feedback_threads.recipient_user_id = excluded.recipient_user_id
       RETURNING thread_id`,
    )
    .bind(threadId, submissionId, recipientUserId)
    .first<{ thread_id: string }>();
  if (!record) {
    throw new Error("Discord feedback thread conflicts with its original submission.");
  }
}

export function findFeedbackThread(db: D1Database, threadId: string) {
  return db
    .prepare(
      `SELECT submission_id AS submissionId, recipient_user_id AS recipientUserId
       FROM feedback_threads WHERE thread_id = ?1`,
    )
    .bind(threadId)
    .first<{ submissionId: string; recipientUserId: string }>();
}
