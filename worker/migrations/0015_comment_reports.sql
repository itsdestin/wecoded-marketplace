-- Reports against a marketplace COMMENT (marketplace overhaul deck, Q-10: "Delete your own comment; report
-- someone else's, with a queue for you to act on reports"). A table of its own: item_reports only allows
-- plugin and theme, and these rows must go when the comment itself is deleted.
--
-- Adds a table and nothing else. To undo: DROP TABLE comment_reports; (and remove the routes that read it).
--
-- resolution: 'dismissed' (the comment stays) or 'removed' (the admin hid it).
-- hid_comment = 1 means these reports are what hid the comment, so dismissing them may show it again. A comment
-- hidden by the automatic text check or by an admin never carries it.
CREATE TABLE comment_reports (
  id               TEXT PRIMARY KEY,
  comment_id       TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  -- Cascades like item_reports.reporter_user_id: reports you filed go when your account is deleted.
  reporter_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason           TEXT,
  created_at       INTEGER NOT NULL,
  resolved_at      INTEGER,
  resolution       TEXT,
  hid_comment      INTEGER NOT NULL DEFAULT 0
);
-- One report per person per comment, ever: a dismissed report cannot be filed again.
CREATE UNIQUE INDEX idx_comment_reports_one ON comment_reports(reporter_user_id, comment_id);
CREATE INDEX idx_comment_reports_comment ON comment_reports(comment_id);
CREATE INDEX idx_comment_reports_open ON comment_reports(resolved_at, created_at);
