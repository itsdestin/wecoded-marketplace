-- Mesh relay: registry of device sets that may use the PUBLIC relay (mode "open").
--
-- WHY a table: in public mode the Worker must know, before it wakes or creates any Durable Object,
-- whether a set (room) was properly created. A room is only listed here after its first device
-- proved it holds the key that names the room (a signature over a Worker challenge) and paid a
-- small proof-of-work. An unlisted room is a plain 404 and creates NO object.
-- WHY D1 and not a counter object or KV: the count and byte ceilings need one consistent answer
-- (KV is eventually consistent); D1 is already bound and billed in this account, and a read per
-- connection is the cheapest read the platform offers.
-- WHY nothing personal: room ids are hashes of public keys; no address, no name, no device id.
--
-- connected: 0 until the first device actually signed in on the relay; unconnected rows are swept
--            after an hour (so registering rooms and never using them cannot fill the table).
-- paired:    1 once a second device joined (the larger allowance and the 90-day idle rule apply).
-- bytes:     bytes the set holds, as last reported by its object (approximate; refreshed at most
--            every ten minutes while the set is busy, and when the object wakes).
CREATE TABLE mesh_rooms (
  room       TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,   -- ms
  last_seen  INTEGER NOT NULL,   -- ms; refreshed at most hourly
  connected  INTEGER NOT NULL DEFAULT 0,
  paired     INTEGER NOT NULL DEFAULT 0,
  bytes      INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX mesh_rooms_last_seen ON mesh_rooms(last_seen);

-- Pairing meeting ids opened by a member of a registered room, so the public front door can answer
-- "was this meeting opened by someone real?" in one read instead of asking up to eight rooms.
-- No room id is stored: the front door only needs to know the id is live.
CREATE TABLE mesh_meets (
  m          TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL    -- ms
) WITHOUT ROWID;

-- Paired sets erased after 90 idle days: only the room hash, so returning devices are told to pair again and the room is never started again.
-- Outside mesh_rooms, so it takes no place under the set ceiling.
CREATE TABLE mesh_erased (room TEXT PRIMARY KEY) WITHOUT ROWID;
