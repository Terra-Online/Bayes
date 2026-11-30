CREATE TABLE feedback_threads (
  thread_id TEXT PRIMARY KEY NOT NULL,
  submission_id TEXT NOT NULL UNIQUE,
  recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX idx_feedback_threads_recipient ON feedback_threads(recipient_user_id);
