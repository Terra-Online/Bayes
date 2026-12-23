-- Independent numbering for anonymous World failures. No diagnostic payload is retained here.
CREATE TABLE world_issue_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id TEXT NOT NULL UNIQUE,
  thread_id TEXT UNIQUE
);
