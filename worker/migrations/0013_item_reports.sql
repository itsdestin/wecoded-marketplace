-- Reports against a marketplace ITEM (a plugin/skill or a theme), not a review.
--
-- WHY (Destin's iPhone App Store deck, Q-5 "include it, add Report"): Apple requires apps that show content
-- other people made to let a user report it. Reviews already have the `reports` table; items had no way to be
-- flagged at all. Kept apart from `reports` because that table's columns name a rating (user + plugin) and its
-- admin queue joins ratings.
--
-- item_id is the catalog id for plugins and the slug for themes (the ids the app already sends elsewhere).
-- resolution: 'dismissed' (left listed) or 'removed' (the admin took the item down by its own route).
CREATE TABLE item_reports (
  id               TEXT PRIMARY KEY,
  item_kind        TEXT NOT NULL CHECK (item_kind IN ('plugin', 'theme')),
  item_id          TEXT NOT NULL,
  -- ON DELETE CASCADE like reports.reporter_user_id: "Delete my account" is one DELETE FROM users that relies on
  -- cascades (src/auth/account.ts), and the privacy policy promises reports you filed go with your account.
  reporter_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason           TEXT,
  created_at       INTEGER NOT NULL,
  resolved_at      INTEGER,
  resolution       TEXT
);
CREATE INDEX idx_item_reports_item ON item_reports(item_kind, item_id);
CREATE INDEX idx_item_reports_open ON item_reports(resolved_at);
