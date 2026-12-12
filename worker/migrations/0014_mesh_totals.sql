-- Mesh relay: one-row running totals for the registry (review M1/M2/S3), kept by triggers so no statement ever scans mesh_rooms.
--   sets / bytes     what the ceilings are checked against (one primary-key read instead of COUNT/SUM over every row)
--   win_start/win_n  the global "new sets per hour" window: a set inserted more than an hour after win_start opens a new window.
--                    It counts INSERTS, not live rows, so creating-then-deleting sets cannot reset it.
-- WHY triggers: the counters change in the same transaction as the row, so they cannot drift or be skipped by a code path.
CREATE TABLE mesh_totals (
  id        INTEGER PRIMARY KEY CHECK (id = 1),
  sets      INTEGER NOT NULL,
  bytes     INTEGER NOT NULL,
  win_start INTEGER NOT NULL,
  win_n     INTEGER NOT NULL
);
INSERT INTO mesh_totals(id, sets, bytes, win_start, win_n)
  SELECT 1, COUNT(*), COALESCE(SUM(bytes), 0), 0, 0 FROM mesh_rooms;

CREATE TRIGGER mesh_rooms_ai AFTER INSERT ON mesh_rooms BEGIN
  UPDATE mesh_totals SET
    sets = sets + 1,
    bytes = bytes + NEW.bytes,
    win_n = CASE WHEN NEW.created_at - win_start >= 3600000 THEN 1 ELSE win_n + 1 END,
    win_start = CASE WHEN NEW.created_at - win_start >= 3600000 THEN NEW.created_at ELSE win_start END
  WHERE id = 1;
END;
CREATE TRIGGER mesh_rooms_ad AFTER DELETE ON mesh_rooms BEGIN
  UPDATE mesh_totals SET sets = MAX(0, sets - 1), bytes = MAX(0, bytes - OLD.bytes) WHERE id = 1;
END;
CREATE TRIGGER mesh_rooms_au AFTER UPDATE OF bytes ON mesh_rooms BEGIN
  UPDATE mesh_totals SET bytes = MAX(0, bytes + NEW.bytes - OLD.bytes) WHERE id = 1;
END;

-- Sweep ordering and back-off (S6): when a row's object could not be asked, wait until this time before asking again.
ALTER TABLE mesh_rooms ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
