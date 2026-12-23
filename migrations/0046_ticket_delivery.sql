-- NULL state denotes historical reservations without a recoverable payload.
ALTER TABLE feedback_tickets ADD COLUMN payload TEXT;
ALTER TABLE feedback_tickets ADD COLUMN fingerprint TEXT;
ALTER TABLE feedback_tickets ADD COLUMN delivery TEXT CHECK (delivery IN ('pending','sending','review','sent','invalid','expired'));
ALTER TABLE feedback_tickets ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feedback_tickets ADD COLUMN due_at INTEGER;
ALTER TABLE feedback_tickets ADD COLUMN purge_at INTEGER;
ALTER TABLE feedback_tickets ADD COLUMN last_error TEXT;
CREATE INDEX feedback_tickets_due ON feedback_tickets(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX feedback_tickets_purge ON feedback_tickets(purge_at) WHERE purge_at IS NOT NULL;

-- NULL state denotes historical reservations without a recoverable payload.
ALTER TABLE world_issue_tickets ADD COLUMN payload TEXT;
ALTER TABLE world_issue_tickets ADD COLUMN fingerprint TEXT;
ALTER TABLE world_issue_tickets ADD COLUMN delivery TEXT CHECK (delivery IN ('pending','sending','review','sent','invalid','expired'));
ALTER TABLE world_issue_tickets ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE world_issue_tickets ADD COLUMN due_at INTEGER;
ALTER TABLE world_issue_tickets ADD COLUMN purge_at INTEGER;
ALTER TABLE world_issue_tickets ADD COLUMN last_error TEXT;
CREATE INDEX world_issue_tickets_due ON world_issue_tickets(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX world_issue_tickets_purge ON world_issue_tickets(purge_at) WHERE purge_at IS NOT NULL;
