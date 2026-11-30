CREATE TABLE feedback_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id TEXT NOT NULL UNIQUE,
  thread_id TEXT UNIQUE,
  recipient_user_id TEXT REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX idx_feedback_tickets_recipient ON feedback_tickets(recipient_user_id);

INSERT INTO feedback_tickets (submission_id, thread_id, recipient_user_id)
SELECT submission_id, thread_id, recipient_user_id
FROM feedback_threads
ORDER BY length(thread_id), thread_id;
