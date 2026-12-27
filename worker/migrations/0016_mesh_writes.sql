-- Mesh relay: rows written per UTC day, reserved in portions, so the whole public relay has a daily ceiling.
-- k is a part of the ceiling ('main', 'young', 'spare') or one network bucket's share of that part ('young:123').
CREATE TABLE mesh_writes (
  day  INTEGER NOT NULL,
  k    TEXT NOT NULL,
  rows INTEGER NOT NULL,
  PRIMARY KEY (day, k)
) WITHOUT ROWID;
-- One of 4096 numbers for the network block a set was made from, so one network has its own share. Thousands of networks have the same
-- number; no address and no full hash is kept. -1 = not known.
ALTER TABLE mesh_rooms ADD COLUMN bucket INTEGER NOT NULL DEFAULT -1;
CREATE INDEX mesh_rooms_bytes ON mesh_rooms(bucket, paired, created_at, bytes) WHERE bytes > 0;
