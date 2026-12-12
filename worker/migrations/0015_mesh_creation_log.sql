-- Mesh relay: a sliding log of recent set creations (second review M2), replacing the fixed one-hour counter of 0014.
-- WHY a log, not a counter: the window slides (one burst cannot block a whole hour), and the per-network share can be counted.
-- WHY `net` is a keyed hash of the network PREFIX (IPv4 /24, IPv6 /48), made with the Worker's secret: it cannot be turned back into an address,
-- and rows are deleted after an hour. No address is ever stored.
CREATE TABLE mesh_create_log (
  net TEXT NOT NULL,
  at  INTEGER NOT NULL   -- ms
);
CREATE INDEX mesh_create_log_at ON mesh_create_log(at);
CREATE INDEX mesh_create_log_net ON mesh_create_log(net, at);

-- The totals trigger no longer keeps the fixed window; sets/bytes keep following the rows.
DROP TRIGGER mesh_rooms_ai;
CREATE TRIGGER mesh_rooms_ai AFTER INSERT ON mesh_rooms BEGIN
  UPDATE mesh_totals SET sets = sets + 1, bytes = bytes + NEW.bytes WHERE id = 1;
END;
