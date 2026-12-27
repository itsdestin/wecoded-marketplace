// Mesh relay registry (public mode): which rooms may reach a Durable Object, how much the relay holds, and the
// purge sweep. All state is room ids (hashes of public keys) and numbers: no address, no name, no device id.
//
// WHY D1 (see migrations/0013_mesh_registry.sql, 0014_mesh_totals.sql): one consistent answer for the ceilings, already bound and billed.
//
// ---- THE MONEY ARITHMETIC (public mode), second review. Storage is $0.20 per GB-month of Durable Object SQLite (Cloudflare's price list, 2026-12-27).
//   Defaults: 100,000 sets, a 100 GiB byte budget, a free floor of 1 MiB per set, 1 MiB reservation chunks.
//   HOW BYTES ARE COUNTED: a set stores the first 1 MiB (PUBLIC_UNPAIRED_CAP_BYTES, the "floor") without asking anyone. Every byte above the floor
//      must first be RESERVED from the relay-wide budget, in 1 MiB chunks, atomically (`reserveBytes`: the registry total is checked and raised in
//      one statement). A set reserves BEFORE it stores and gives back only AFTER bytes are freed (whole chunks at once, anything left by a trailing
//      alarm 10 minutes later), so the registry total is never behind the truth, even when a set uploads and then goes silent.
//      "Bytes" are what messages are CHARGED (their size plus FRAME_OVERHEAD_BYTES), which the disk used can pass by up to 1.7 times for
//      messages of 1.5 to 3 KiB.
//   THEREFORE (a hard bound, not an estimate):  charged bytes <= reserved bytes + sets x floor.
//      reserved bytes <= 100 GiB budget, plus the roster-exempt overshoot below.
//      sets x floor   <= 100,000 x 1 MiB = 97.7 GiB.
//   ROSTER-EXEMPT BYTES: a device-removal frame (roster group) may reserve past the budget, but only up to 110% of it (EXEMPT_CEILING_FACTOR), so a
//      removal of a lost phone still gets through when the relay is full, and an attacker still cannot push the total further. Overshoot <= 10 GiB.
//   WORST CASE TOTAL = 100 GiB + 10 GiB + 97.7 GiB = 207.7 GiB, about $45 a month at $0.20 per GB. (Unpaired sets alone: at most 97.7 GiB,
//      about $19.5, and they can never block a paired set: the budget is only spent above the floor.)
//   A paired set keeps the full 1 GiB cap the app relies on: it is just charged to the budget above its floor.
//   The old comment here claimed an overshoot of "300 MiB per writing set per 30 s"; that described a design that polled the total and is gone.
import type { Env } from "../types";
import { MEET_HEX, ROOM_HEX, DAY_MS, isHex } from "./protocol";
import { meshCount } from "./metrics";

/** An unpaired set idle this long is erased (design "Limits with no account": unproven sets are purged after 7 idle days). */
export const UNPAIRED_IDLE_ERASE_MS = 7 * DAY_MS;
/** A registered set whose first device never signed in is dropped (after asking its object) once it is this old and untouched. */
export const UNCONNECTED_TTL_MS = 60 * 60_000;
/** last_seen is written at most this often per room (rows written are billed). */
export const LAST_SEEN_THROTTLE_MS = 60 * 60_000;
/** What an unpaired set may hold at the public relay (see the arithmetic above). */
export const PUBLIC_UNPAIRED_CAP_BYTES = 1024 * 1024;
/** Byte reservations are taken in chunks this big (one registry write per chunk, not per frame). WHY no bigger than the floor: a set that
 *  stores one byte over it takes a whole chunk, so a bigger chunk lets the budget be filled with a fraction of the upload. */
export const RESERVE_CHUNK_BYTES = 1024 * 1024;
/** Roster-group holds may reserve up to this multiple of the byte budget (see the arithmetic above). */
export const EXEMPT_CEILING_FACTOR = 1.1;
/** The trailing settle of a reservation: armed whenever the reservation differs from what is needed, so the final value is always sent. */
export const RESERVE_REPORT_MS = 10 * 60_000;
/** Each network (IPv4 /24, IPv6 /48) may take at most this share of the hourly creation cap; a quarter of the cap is a lane for networks with no creation in the last hour. */
export const PER_NETWORK_SHARE = 0.1;
export const RESERVED_LANE_SHARE = 0.25;
/** A sweep row whose object could not be asked waits this long before it is asked again, so failing rows cannot starve the rest (S6). */
export const SWEEP_BACKOFF_MS = 3 * 60 * 60_000;

export const DEFAULT_MAX_SETS = 100_000;
export const DEFAULT_MAX_BYTES = 100 * 1024 * 1024 * 1024;
/** New sets per hour, whole relay. WHY 120: filling 100,000 sets then takes about 35 days (the alarm fires at 80% of this long before), while an
 *  honest launch day of 120 new sets an hour is far above any real adoption rate. */
export const DEFAULT_MAX_CREATES_PER_HOUR = 120;
/** Rows written per UTC day, all sets together. Cloudflare charges $1.00 per million rows written past 50 million a month (Durable Objects
 *  SQLite and D1 alike), so a day at this ceiling costs at most about $5 and a month of them about $150. */
export const DEFAULT_MAX_WRITES_PER_DAY = 5_000_000;

type Db = Pick<Env, "DB">;
function num(raw: string | undefined, fallback: number, zeroOk = false): number {
  const n = Number(raw);
  return Number.isFinite(n) && (n > 0 || (zeroOk && raw !== undefined && raw.trim() !== "" && n === 0)) ? n : fallback;
}
export function ceilings(env: Pick<Env, "MESH_MAX_SETS" | "MESH_MAX_BYTES" | "MESH_MAX_CREATES_PER_HOUR" | "MESH_MAX_WRITES_PER_DAY">): { sets: number; bytes: number; perHour: number; writes: number } {
  return { sets: num(env.MESH_MAX_SETS, DEFAULT_MAX_SETS), bytes: num(env.MESH_MAX_BYTES, DEFAULT_MAX_BYTES), writes: num(env.MESH_MAX_WRITES_PER_DAY, DEFAULT_MAX_WRITES_PER_DAY, true), perHour: num(env.MESH_MAX_CREATES_PER_HOUR, DEFAULT_MAX_CREATES_PER_HOUR, true) /* "0" = PAUSE: refuse every new set */ };
}

export async function roomRegistered(env: Db, room: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS x FROM mesh_rooms WHERE room=?").bind(room).first());
}

/** Front door, on every connection: ONE read says whether the room is listed; a write happens only when last_seen is an hour stale.
 *  WHY not a single UPDATE...RETURNING (review S4): that would write a row on every connection, and writes cost about a thousand times a read. */
export async function touchRegistered(env: Db, room: string, now: number): Promise<boolean> {
  const r = await env.DB.prepare("SELECT last_seen FROM mesh_rooms WHERE room=?").bind(room).first<{ last_seen: number }>();
  if (!r) return false;
  if (r.last_seen < now - LAST_SEEN_THROTTLE_MS) await env.DB.prepare("UPDATE mesh_rooms SET last_seen=? WHERE room=? AND last_seen<?").bind(now, room, now - LAST_SEEN_THROTTLE_MS).run();
  return true;
}

/** Registers a room unless a ceiling is reached. WHY one batch against the one-row totals table (not COUNT/SUM over every room): the sets
 *  ceiling, the byte budget and the creation limits are decided together with the insert, so a burst cannot overshoot.
 *  CREATION LIMITS (second review M2), all over a SLIDING hour of `mesh_create_log` (one row per creation; `net` = keyed hash of the network prefix):
 *    - the whole relay: at most `perHour` (0 = paused: nothing new);
 *    - one network: at most 10% of that (at least 1);
 *    - a lane: only 75% of the cap is open to networks that already created a set this hour; the last quarter is for networks that have not.
 *  HONEST LIMIT: this raises an attacker's cost (many networks, and the lane for newcomers), it does NOT make a lockout
 *  impossible: someone with thousands of networks can still use the whole cap. Turnstile (a human check) or creation backed by a sign-in are the
 *  stronger options and are the owner's decision.
 *  An already-listed room is answered first ("exists") without touching any of this. */
export async function registerRoom(env: Db & Pick<Env, "MESH_MAX_SETS" | "MESH_MAX_BYTES" | "MESH_MAX_CREATES_PER_HOUR">, room: string, now: number, net = "unknown"): Promise<"created" | "exists" | "full" | "busy"> {
  if (await roomRegistered(env, room)) return "exists";
  const c = ceilings(env);
  const since = now - 3_600_000;
  const per = Math.max(1, Math.floor(c.perHour * PER_NETWORK_SHARE));
  const general = Math.floor(c.perHour * (1 - RESERVED_LANE_SHARE));
  const attempt = async () => {
    const [r] = await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO mesh_rooms(room, created_at, last_seen, connected, paired, bytes)
         SELECT ?1, ?2, ?2, 0, 0, 0 FROM mesh_totals
          WHERE id=1 AND sets < ?3
            AND (SELECT COUNT(*) FROM mesh_create_log WHERE at > ?4) < ?5
            AND (SELECT COUNT(*) FROM mesh_create_log WHERE at > ?4 AND net = ?6) < ?7
            AND ((SELECT COUNT(*) FROM mesh_create_log WHERE at > ?4) < ?8 OR (SELECT COUNT(*) FROM mesh_create_log WHERE at > ?4 AND net = ?6) = 0)`
      ).bind(room, now, c.sets, since, c.perHour, net, per, general),
      // changes() = rows the insert above wrote: the log row exists only when a set was really created
      env.DB.prepare("INSERT INTO mesh_create_log(net, at) SELECT ?1, ?2 WHERE changes() > 0").bind(net, now),
    ]);
    return r!.meta.changes > 0;
  };
  const refusal = async (): Promise<"full" | "busy"> => {
    // "full" = the ceiling on sets: wait for space. "busy" = the creation limits (hourly cap, a network's share, a pause): try again later.
    // WHY not the byte budget: what other sets hold never keeps a new set out; its free first bytes need none of it.
    const t = await env.DB.prepare("SELECT sets FROM mesh_totals WHERE id=1").first<{ sets: number }>();
    return t && t.sets < c.sets ? "busy" : "full";
  };
  if (await attempt()) return "created";
  if (await roomRegistered(env, room)) return "exists";
  // S2: a missing totals row would make every attempt read as "full" for ever, silently. Repair it once and try again.
  if (await ensureTotals(env)) return (await attempt()) ? "created" : (await roomRegistered(env, room)) ? "exists" : await refusal();
  return await refusal();
}

/** Inserts the totals row if it is missing (true = it was). Recomputed from the rooms by `reconcileTotals`. */
export async function ensureTotals(env: Db): Promise<boolean> {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO mesh_totals(id, sets, bytes, win_start, win_n) SELECT 1, COUNT(*), COALESCE(SUM(bytes),0), 0, 0 FROM mesh_rooms").run();
  return r.meta.changes > 0;
}

/** Hourly: make the totals row equal the rooms table (a missing row is created). ONE statement compares and fixes, so a row that is changing
 *  under it cannot raise a false alarm: `drifted` is true only if the stored numbers really differed at the moment of the fix. The sizes of the
 *  drift come from an earlier read and are only indicative. */
export async function reconcileTotals(env: Db): Promise<{ repaired: boolean; drifted: boolean; setsDrift: number; bytesDrift: number }> {
  const repaired = await ensureTotals(env);
  const t = await env.DB.prepare("SELECT sets, bytes FROM mesh_totals WHERE id=1").first<{ sets: number; bytes: number }>();
  const a = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS b FROM mesh_rooms").first<{ n: number; b: number }>();
  const fix = await env.DB.prepare(
    `UPDATE mesh_totals SET sets=(SELECT COUNT(*) FROM mesh_rooms), bytes=(SELECT COALESCE(SUM(bytes),0) FROM mesh_rooms)
      WHERE id=1 AND (sets <> (SELECT COUNT(*) FROM mesh_rooms) OR bytes <> (SELECT COALESCE(SUM(bytes),0) FROM mesh_rooms))`
  ).run();
  return { repaired, drifted: fix.meta.changes > 0, setsDrift: Math.abs((t?.sets ?? 0) - (a?.n ?? 0)), bytesDrift: Math.abs((t?.bytes ?? 0) - (a?.b ?? 0)) };
}

/** ABSOLUTE and idempotent (second review S1/S2): sets this room's reservation to exactly `want`, provided the relay-wide total with this room's
 *  old amount swapped for `want` stays at or under `limit` (a decrease always fits). One statement: the check and the write cannot be split by another
 *  set, the totals trigger moves the total with the row, and repeating it after a lost reply writes the same value, so a retry can neither double
 *  count nor leak (and it heals an earlier leak). "norow" = this room has no registry row; "full" = it does not fit. */
export async function setReservation(env: Db, room: string, want: number, limit: number): Promise<"ok" | "full" | "norow" | "unavailable"> {
  const r = await env.DB.prepare("UPDATE mesh_rooms SET bytes = ?1 WHERE room = ?2 AND (?1 <= bytes OR (SELECT bytes FROM mesh_totals WHERE id=1) - bytes + ?1 <= ?3)").bind(want, room, limit).run();
  if (r.meta.changes > 0) return "ok";
  if (!(await roomRegistered(env, room))) return "norow";
  // A missing totals row makes the check above fail for EVERY room: that is a registry fault, not "the relay is full". Repair it and report it as temporary.
  if (!(await env.DB.prepare("SELECT 1 AS x FROM mesh_totals WHERE id=1").first())) { await ensureTotals(env); return "unavailable"; }
  return "full";
}

/** Takes `rows` of the day's ceiling on rows written, unless that would pass `limit`. One statement, so two sets cannot both take the last. */
export async function takeWrites(env: Db, day: number, rows: number, limit: number): Promise<boolean> {
  if (rows > limit) return false;
  const r = await env.DB.prepare("INSERT INTO mesh_writes(day, rows) VALUES(?1, ?2) ON CONFLICT(day) DO UPDATE SET rows = rows + excluded.rows WHERE rows + excluded.rows <= ?3").bind(day, rows, limit).run();
  return r.meta.changes > 0;
}
export async function writesOn(env: Db, day: number): Promise<number> {
  return (await env.DB.prepare("SELECT rows FROM mesh_writes WHERE day=?").bind(day).first<{ rows: number }>())?.rows ?? 0;
}

/** A room whose OBJECT holds a roster is re-listed whatever the ceilings say (review M3): the object is the truth, and refusing it would lock a
 *  live set out. Only the object itself calls it. */
export async function relistLive(env: Db, room: string, now: number, f: { paired: boolean; bytes: number }): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO mesh_rooms(room, created_at, last_seen, connected, paired, bytes) VALUES(?,?,?,1,?,?)")
    .bind(room, now, now, f.paired ? 1 : 0, Math.max(0, Math.floor(f.bytes))).run();
}

/** Object side: signed in (connected), paired, or size changed. Never throws into the relay; retried once (review M3). */
export async function reportRoom(env: Db, room: string, f: { connected?: boolean; paired?: boolean; bytes?: number }, now: number): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await env.DB.prepare("UPDATE mesh_rooms SET last_seen=?1, connected=CASE WHEN ?2 THEN 1 ELSE connected END, paired=CASE WHEN ?3 THEN 1 ELSE paired END, bytes=COALESCE(?4, bytes), retry_at=0 WHERE room=?5")
        .bind(now, f.connected ? 1 : 0, f.paired ? 1 : 0, f.bytes ?? null, room).run();
      return;
    } catch { /* retry once; after that the sweep's ask-the-object step repairs the row */ }
  }
}

export async function forgetRoom(env: Db, room: string): Promise<void> {
  try { await env.DB.prepare("DELETE FROM mesh_rooms WHERE room=?").bind(room).run(); } catch { /* the sweep removes it later */ }
}

// ---- erased paired sets (WHY only the hash: nothing else about the set is kept)
export async function markErased(env: Db, room: string): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO mesh_erased(room) VALUES(?)").bind(room).run();
}
export async function wasErased(env: Db, room: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS x FROM mesh_erased WHERE room=?").bind(room).first());
}

// ---- pairing meeting ids
export async function recordMeet(env: Db, m: string, expiresAt: number): Promise<void> {
  try { await env.DB.prepare("INSERT OR REPLACE INTO mesh_meets(m, expires_at) VALUES(?,?)").bind(m, expiresAt).run(); } catch { /* the meeting is then unreachable; the member retries */ }
}
export async function meetLive(env: Db, m: string, now: number): Promise<boolean> {
  return isHex(m, MEET_HEX) && !!(await env.DB.prepare("SELECT 1 AS x FROM mesh_meets WHERE m=? AND expires_at>?").bind(m, now).first());
}

/** Totals for the counters and the attack alarms: one row, plus creations in the last (sliding) hour. */
export async function registryTotals(env: Db, now = Date.now()): Promise<{ sets: number; bytes: number; createdThisHour: number }> {
  const r = await env.DB.prepare("SELECT sets, bytes FROM mesh_totals WHERE id=1").first<{ sets: number; bytes: number }>();
  const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM mesh_create_log WHERE at > ?").bind(now - 3_600_000).first<{ n: number }>();
  return { sets: r?.sets ?? 0, bytes: r?.bytes ?? 0, createdThisHour: c?.n ?? 0 };
}

/** Rows the sweep asks about per hourly run: never fewer than may be created in an hour, or dead rows pile up. Each costs an object call and one
 *  or two database calls, so this needs the paid plan (1,000 subrequests a run; the free plan's 50 would cut a run short). */
export function sweepBatch(env: { MESH_MAX_CREATES_PER_HOUR?: string }): number {
  return Math.max(DEFAULT_MAX_CREATES_PER_HOUR, ceilings(env).perHour);
}

/** The hourly sweep (called from the hourly cron). Returns how many rooms it erased/dropped.
 *  A row is ASKED ABOUT (its object is asked "are you idle by your own clock?") when
 *    - it never connected, is over an hour old and has not been seen for an hour; or
 *    - it is unpaired and unseen for 7 days; or
 *    - it is unseen for 91 days.
 *  The OBJECT decides. "gone" (nothing to keep, or erased now) removes the row; "alive" means the object repairs its own row (connected, paired,
 *  bytes) and the row stays: a live set's row is NEVER deleted on the registry's say-so. There is no early purge under pressure (owner/review: it
 *  erased honest sets).
 *  Fairness: oldest first, at most `batch` (sweepBatch) per run and a time budget (20 s), and a row whose object could not be reached backs off
 *  for three hours. */
export async function sweepRegistry(env: Db & Pick<Env, "MESH_RELAY" | "APP_ANALYTICS" | "MESH_MAX_CREATES_PER_HOUR">, now: number, batch = sweepBatch(env), budgetMs = 20_000): Promise<number> {
  let n = 0;
  const started = Date.now();
  await env.DB.prepare("DELETE FROM mesh_meets WHERE expires_at<?").bind(now).run();
  await env.DB.prepare("DELETE FROM mesh_create_log WHERE at<?").bind(now - 3_600_000).run();
  await env.DB.prepare("DELETE FROM mesh_writes WHERE day<?").bind(Math.floor(now / DAY_MS) - 30).run();
  const stale = await env.DB.prepare(
    `SELECT room FROM mesh_rooms
      WHERE retry_at<=?1 AND ((connected=0 AND created_at<?2 AND last_seen<?2) OR (paired=0 AND last_seen<?3) OR last_seen<?4)
      ORDER BY last_seen LIMIT ?5`
  ).bind(now, now - UNCONNECTED_TTL_MS, now - UNPAIRED_IDLE_ERASE_MS, now - 91 * DAY_MS, batch).all<{ room: string }>();
  for (const { room } of stale.results) {
    if (Date.now() - started > budgetMs) break; // the rest wait for the next hour, oldest first
    if (!isHex(room, ROOM_HEX)) { await forgetRoom(env, room); continue; }
    let gone = false;
    try {
      const res = await env.MESH_RELAY!.get(env.MESH_RELAY!.idFromName(room)).fetch(new Request("https://mesh-relay.internal/purge-check", { headers: { "X-Mesh-Kind": "purge-check", "X-Mesh-Room": room } }));
      if (res.status !== 200) throw new Error("not answered");
      gone = (await res.text()) === "gone";
    } catch {
      // its own try: a database failure here must not abort the rest of the sweep
      try { await env.DB.prepare("UPDATE mesh_rooms SET retry_at=? WHERE room=?").bind(now + SWEEP_BACKOFF_MS, room).run(); } catch { /* asked again next hour */ }
      continue;
    }
    if (gone) { await forgetRoom(env, room); n++; meshCount(env, "erase", "idle"); }
    else await env.DB.prepare("UPDATE mesh_rooms SET last_seen=?, retry_at=0 WHERE room=? AND last_seen<?").bind(now, room, now).run(); // alive: not asked again for a while (the object has also repaired its row)
  }
  return n;
}
