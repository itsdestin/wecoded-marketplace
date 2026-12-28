// The tables of one relay room, as ordered steps: a room's version is the number of steps it has run.
//
// CHANGING A TABLE: add a step at the end. Never edit a step that has been deployed, since rooms that ran it do not run it
// again. A step only ADDS (a table, an index, a column that is nullable or has a default): after a rollback the older server
// meets a newer room and serves it as it is, so what it does not know about must not get in its way.

export type Run = (text: string, ...bind: unknown[]) => Record<string, unknown>[];
export type Step = (q: Run) => void;

function version1(q: Run): void {
  // w = the writing device and t = when it was stored (review 2): per-writer quotas, freeing a removed writer's frames, and the 90-day control expiry.
  // sz = what the frame is charged (its bytes plus FRAME_OVERHEAD_BYTES). WHY not WITHOUT ROWID: that layout puts a 1 to 4 KiB frame on a page
  // of its own, three times its charge on disk.
  q(`CREATE TABLE IF NOT EXISTS frames(g TEXT, seq INTEGER, sz INTEGER, b BLOB, w TEXT, t INTEGER, line INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(g,seq))`);
  q(`CREATE TABLE IF NOT EXISTS groups(g TEXT PRIMARY KEY, next_seq INTEGER NOT NULL, bytes INTEGER NOT NULL,
          last_line_at INTEGER NOT NULL, last_touch INTEGER NOT NULL, released_through INTEGER NOT NULL,
          has_line INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`);
  // WHY has_line (review finding 5): the 30-day rule and set-full release are about CHAT LINES. A group becomes a line group on its first
  // `line:true` hold; a group that never had one (the roster group, other control traffic) is a control group, which neither rule may touch.
  q(`CREATE TABLE IF NOT EXISTS recv(g TEXT, dev TEXT, through INTEGER NOT NULL, PRIMARY KEY(g,dev)) WITHOUT ROWID`);
  // A removed device keeps its row (removed=1) as a ban, so it cannot simply be re-added (threat model R-6, partly).
  q(`CREATE TABLE IF NOT EXISTS roster(dev TEXT PRIMARY KEY, sign_key TEXT NOT NULL, added_at INTEGER NOT NULL, removed INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`);
  // Per-sender numbering for duplicate/replay refusal. Key is (device, run session): the app picks a
  // fresh random session on every start and counts from 1 (T5 C4), so a restart can never look like a replay.
  q(`CREATE TABLE IF NOT EXISTS senders(dev TEXT, session TEXT, last_n INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY(dev,session)) WITHOUT ROWID`);
  // No declared type on v: it holds both numbers and the room id text.
  q(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v) WITHOUT ROWID`);
  // Signed roster changes the relay has accepted (review finding 8): just ids, so the relay can check a new statement's
  // stated ancestry. rseen = the statement's `seen` list; rintro = the entry that introduced each device.
  q(`CREATE TABLE IF NOT EXISTS rentries(id TEXT PRIMARY KEY, signer TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, t INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`);
  // WHY t (review finding 4): the per-device hourly limit counts accepted statements by the relay's own clock. t=0 marks the creator's
  // genesis placeholder, which is not a statement and never counts.
  q(`CREATE TABLE IF NOT EXISTS rseen(id TEXT NOT NULL, sid TEXT NOT NULL, PRIMARY KEY(id,sid)) WITHOUT ROWID`);
  q(`CREATE TABLE IF NOT EXISTS rintro(dev TEXT PRIMARY KEY, entry TEXT NOT NULL) WITHOUT ROWID`);
  // WHY (a removed device must be able to learn it was removed, even when the device that removed it joined after its last visit): every accepted add and remove statement, exactly as its signer put it, in the order
  // the relay accepted them. Statements are plain signed data (the device list entries themselves are sealed and the relay cannot read them), so a removed device can check, with signatures alone and the keys it
  // already trusts, that its remover was admitted by a chain of members and then signed its removal. Handed back ONLY to the removed device itself (after it proved its key) and only up to its own removal.
  // Public data only: ids, public keys, a time and signatures. Adds are at most MAX_KNOWN_KEYS and removals at most that many, so the whole history is small.
  q(`CREATE TABLE IF NOT EXISTS rstmts(seq INTEGER PRIMARY KEY, entry TEXT NOT NULL, kind TEXT NOT NULL, signer TEXT NOT NULL, target TEXT NOT NULL, target_key TEXT, seen TEXT NOT NULL, at INTEGER NOT NULL, sig TEXT NOT NULL)`);
  // Pairing meetings this ROOM has opened (opened only by an authenticated member). The meeting id itself is the key; the
  // meeting object holds the actual pipe. Kept for an hour so the per-room hourly cap can count them.
  q(`CREATE TABLE IF NOT EXISTS meets(m TEXT PRIMARY KEY, created INTEGER NOT NULL, expires INTEGER NOT NULL, opener TEXT NOT NULL DEFAULT '') WITHOUT ROWID`);
  q(`CREATE INDEX IF NOT EXISTS rentries_signer ON rentries(signer, t)`);
  // WHY these columns: a writer's quota and a fetch's "has anyone else written" are answered from the index, without reading the writer's chat lines or the asker's own frames.
  q(`CREATE INDEX IF NOT EXISTS frames_w ON frames(w, line, g, seq, sz)`);
}

export const SCHEMA_STEPS: Step[] = [version1];

/** Brings a room's tables up to date: the missing steps in order, all of them or none. A room that is already there, or
 *  newer than this server, is left exactly as it is. A failed step throws, so the room does not serve on half a change. */
export function upgradeTables(storage: DurableObjectStorage, q: Run): void {
  storage.transactionSync(() => {
    q(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v) WITHOUT ROWID`);
    const have = Number(q(`SELECT v FROM meta WHERE k='schema'`)[0]?.v ?? 0);
    if (have >= SCHEMA_STEPS.length) return;
    for (const step of SCHEMA_STEPS.slice(have)) step(q);
    q(`INSERT INTO meta(k,v) VALUES('schema',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`, SCHEMA_STEPS.length);
  });
}
