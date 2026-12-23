export type Ticket = {
  id: number;
  recipientUserId: string | null;
  threadId: string | null;
  delivery: "pending" | "sending" | "review" | "sent" | "invalid" | "expired" | null;
  attempts: number;
  payload: string | null;
  fingerprint: string | null;
};

function table(issue: boolean) {
  return issue ? "world_issue_tickets" : "feedback_tickets";
}

function fields(issue: boolean) {
  return `id, ${issue ? "NULL" : "recipient_user_id"} AS recipientUserId,
    thread_id AS threadId, delivery, attempts, payload, fingerprint`;
}

export function lookupTicket(db: D1Database, issue: boolean, submissionId: string) {
  return db
    .prepare(`SELECT ${fields(issue)} FROM ${table(issue)} WHERE submission_id=?`)
    .bind(submissionId)
    .first<Ticket>();
}

// A concurrent duplicate must never replace the winning attachment manifest.
// Only a matching owner can restore a legacy reservation with no receipt.
export async function reserveTicket(
  db: D1Database,
  issue: boolean,
  submissionId: string,
  recipient: string | null,
  payload: string,
  fingerprint: string,
  now: number,
  purge: number,
) {
  const name = table(issue);
  const [, , found] = await db.batch<Ticket>([
    db
      .prepare(`INSERT INTO ${name} (submission_id${issue ? "" : ",recipient_user_id"})
      SELECT ?1${issue ? "" : ",?2"} WHERE NOT EXISTS (SELECT 1 FROM ${name} WHERE submission_id=?1)`)
      .bind(submissionId, ...(issue ? [] : [recipient])),
    db
      .prepare(`UPDATE ${name} SET payload=?1, fingerprint=?2, delivery='pending', due_at=?3, purge_at=?4
      WHERE submission_id=?5 AND delivery IS NULL AND thread_id IS NULL
      ${issue ? "" : "AND recipient_user_id IS ?6"}`)
      .bind(payload, fingerprint, now, purge, submissionId, ...(issue ? [] : [recipient])),
    db.prepare(`SELECT ${fields(issue)} FROM ${name} WHERE submission_id=?`).bind(submissionId),
  ]);
  const ticket = found?.results[0];
  if (!ticket) {
    throw new Error("Missing feedback reservation");
  }
  return ticket;
}

export function claimTicket(db: D1Database, issue: boolean, id: number, now: number) {
  return db
    .prepare(`UPDATE ${table(issue)} SET delivery='sending', attempts=attempts+1, due_at=?1
    WHERE id=?2 AND delivery='pending' AND due_at<=?3 AND purge_at>?3 AND thread_id IS NULL
    RETURNING ${fields(issue)}`)
    .bind(now + 120000, id, now)
    .first<Ticket>();
}

export async function finishTicket(
  db: D1Database,
  issue: boolean,
  ticket: Ticket,
  state: Ticket["delivery"],
  error: string | null,
  due: number | null,
  thread: string | null = null,
) {
  const result = await db
    .prepare(`UPDATE ${table(issue)} SET delivery=?, last_error=?, due_at=?, thread_id=?,
    purge_at=min(purge_at,?) WHERE id=? AND attempts=? AND delivery='sending'`)
    .bind(
      state,
      error,
      due,
      thread,
      Date.now() + (thread ? 23 * 3600000 : 30 * 86400000),
      ticket.id,
      ticket.attempts,
    )
    .run();
  if (!result.meta.changes) {
    throw new Error("Feedback delivery lease lost");
  }
}

export async function dueTickets(db: D1Database, issue: boolean, now: number) {
  const name = table(issue);
  // A crashed sender may already have posted. Never blindly resend after lease expiry.
  const stale = await db
    .prepare(`UPDATE ${name} SET delivery='review', last_error='interrupted',due_at=NULL
    WHERE delivery='sending' AND due_at<=? RETURNING id`)
    .bind(now)
    .all<{ id: number }>();
  const due = await db
    .prepare(`SELECT id FROM ${name} WHERE delivery='pending' AND due_at<=?1
    AND purge_at>?1 ORDER BY due_at LIMIT 5`)
    .bind(now)
    .all<{ id: number }>();
  const expired = await db
    .prepare(`SELECT id,payload FROM ${name} WHERE purge_at<=? AND delivery!='sending'
    ORDER BY purge_at LIMIT 25`)
    .bind(now)
    .all<{ id: number; payload: string }>();
  return { stale: stale.results, due: due.results, expired: expired.results };
}

export function purgeTicket(db: D1Database, issue: boolean, id: number, now: number) {
  return db
    .prepare(`UPDATE ${table(issue)} SET payload=NULL,due_at=NULL,purge_at=NULL,
    delivery=CASE WHEN thread_id IS NULL THEN 'expired' ELSE 'sent' END
    WHERE id=? AND purge_at<=? AND delivery!='sending'`)
    .bind(id, now)
    .run();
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
