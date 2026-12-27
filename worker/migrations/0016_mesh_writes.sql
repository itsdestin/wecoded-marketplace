-- Mesh relay: rows written by all sets per UTC day, drawn in portions, so the whole public relay has a daily ceiling.
CREATE TABLE mesh_writes (
  day  INTEGER PRIMARY KEY,
  rows INTEGER NOT NULL
);
