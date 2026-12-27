-- Replies from the assistant that someone reported from inside the phone app (Google Play requires in-app
-- reporting of AI output). Anonymous on purpose: no account, address or device is stored with the text.
-- Rows are deleted after 90 days (src/maintenance.ts), as the privacy policy promises.
CREATE TABLE ai_reply_reports (
  id          TEXT PRIMARY KEY,
  reply       TEXT NOT NULL,
  reason      TEXT,
  created_at  INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX idx_ai_reply_reports_created ON ai_reply_reports(created_at);
