-- Card #365: downloads counted by our own link (api.youcoded.ai/dl), one row per UTC day, campaign and system.
-- Counts only: no address, browser or visit is stored. Kept 90 days like the rest of the website numbers.
CREATE TABLE site_link_downloads (
  day TEXT NOT NULL,
  campaign_id INTEGER NOT NULL DEFAULT 0,
  platform TEXT NOT NULL CHECK(platform IN ('Windows','macOS','Linux','Android')),
  downloads INTEGER NOT NULL DEFAULT 0 CHECK(downloads>=0),
  PRIMARY KEY(day,campaign_id,platform)
);
