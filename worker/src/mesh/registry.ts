// Mesh relay registry (public mode): which rooms may reach a Durable Object, how much the relay holds, and the
// purge sweep. All state is room ids (hashes of public keys) and numbers: no address, no name, no device id.
//
// WHY D1 (see migrations/0013_mesh_registry.sql, 0014_mesh_totals.sql): one consistent answer for the ceilings, already bound and billed.
//
// ---- THE MONEY ARITHMETIC (public mode). Price below is TO BE CONFIRMED against the account's Durable Object SQLite storage rate
//      (assumed $0.20 per GB-month; the design's own figure of "100 GB is about $20 a month" uses the same rate).
//   Ceilings (defaults, tunable):  10,000 sets  and  100 GiB held  and  120 new sets per hour.
//   An UNPAIRED set (one device) holds at most 10 MiB in public mode (PUBLIC_UNPAIRED_CAP_BYTES). A set of one has nobody to hand data to, so
//     the relay only needs its roster frames (4 MiB per writer at most) and a little control traffic.
//   => ALL possible unpaired sets together: 10,000 x 10 MiB = 97.7 GiB, which is UNDER the 100 GiB byte ceiling by construction, so unpaired
//      sets alone can never exceed the budget (about $20 a month) and can never jam creation by bytes.
//   A PAIRED set keeps the full 900 MiB cap (the app relies on it). To pair, an attacker needs a second key and signed roster statements, and
//      each set still costs a proof-of-work, a creation slot (120 an hour, so at most 2,880 a day) and a /64-keyed limiter token.
//   The 100 GiB ceiling is enforced on HOLDS: every object reads the registry's running byte total (at most every 30 s while it is used) and,
//      once it is at or over the ceiling, refuses new non-roster holds with the existing "over-limit / set / full" answer. The roster group is
//      still held (a removal of a stolen device must always get through; it is capped at 4 MiB per device).
//   Overshoot bound: between two reads a set can add at most min(its cap, 10 MiB/s x 30 s = 300 MiB). So stored bytes <= 100 GiB + 300 MiB x
//      (sets writing in that 30 s). That is a bounded, stated number, not "unbounded"; it is NOT a hard cap at exactly 100 GiB.
//   Bytes freed by delivery are reported too (throttled to once every 10 minutes per object), so the total falls again and creation reopens.
import type { Env } from "../types";
import { MEET_HEX, ROOM_HEX, DAY_MS, isHex } from "./protocol";
import { meshCount } from "./metrics";

/** An unpaired set idle this long is erased (design "Limits with no account": unproven sets are purged after 7 idle days). */
export const UNPAIRED_IDLE_ERASE_MS = 7 * DAY_MS;
/** While the registry is at or over this fraction of the SET ceiling, unpaired sets are purged after only one idle day (review M1d): the
 *  top fifth of the ceiling is kept free for sets that actually paired. */
export const HEADROOM_FRACTION = 0.8;
export const UNPAIRED_IDLE_ERASE_PRESSURE_MS = DAY_MS;
/** A registered set whose first device never signed in is dropped (after asking its object) once it is this old and untouched. */
export const UNCONNECTED_TTL_MS = 60 * 60_000;
/** last_seen is written at most this often per room (rows written are billed). */
export const LAST_SEEN_THROTTLE_MS = 60 * 60_000;
/** What an unpaired set may hold at the public relay (see the arithmetic above). */
export const PUBLIC_UNPAIRED_CAP_BYTES = 10 * 1024 * 1024;
/** A sweep row whose object could not be asked waits this long before it is asked again, so failing rows cannot starve the rest (S6). */
export const SWEEP_BACKOFF_MS = 3 * 60 * 60_000;

export const DEFAULT_MAX_SETS = 10_000;
export const DEFAULT_MAX_BYTES = 100 * 1024 * 1024 * 1024;
/** New sets per hour, whole relay. WHY 120: filling 10,000 sets then takes about 3.5 days (the alarm fires at 80% of this long before), while an
 *  honest launch day of 120 new sets an hour is far above any real adoption rate. */
export const DEFAULT_MAX_CREATES_PER_HOUR = 120;

type Db = Pick<Env, "DB">;
function num(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
export function ceilings(env: Pick<Env, "MESH_MAX_SETS" | "MESH_MAX_BYTES" | "MESH_MAX_CREATES_PER_HOUR">): { sets: number; bytes: number; perHour: number } {
  return { sets: num(env.MESH_MAX_SETS, DEFAULT_MAX_SETS), bytes: num(env.MESH_MAX_BYTES, DEFAULT_MAX_BYTES), perHour: num(env.MESH_MAX_CREATES_PER_HOUR, DEFAULT_MAX_CREATES_PER_HOUR) };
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

/** Registers a room unless a ceiling is reached. WHY one statement against the one-row totals table (not COUNT/SUM over every row): the sets
 *  ceiling, the byte ceiling and the global new-sets-per-hour cap are decided together with the insert, so a burst cannot overshoot, and a
 *  creation attempt costs one primary-key read. An already-listed room is answered first ("exists") without touching the totals. */
export async function registerRoom(env: Db & Pick<Env, "MESH_MAX_SETS" | "MESH_MAX_BYTES" | "MESH_MAX_CREATES_PER_HOUR">, room: string, now: number): Promise<"created" | "exists" | "full"> {
  if (await roomRegistered(env, room)) return "exists";
  const c = ceilings(env);
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO mesh_rooms(room, created_at, last_seen, connected, paired, bytes)
     SELECT ?1, ?2, ?2, 0, 0, 0 FROM mesh_totals
      WHERE id=1 AND sets < ?3 AND bytes < ?4 AND (CASE WHEN ?2 - win_start >= 3600000 THEN 0 ELSE win_n END) < ?5`
  ).bind(room, now, c.sets, c.bytes, c.perHour).run();
  if (r.meta.changes > 0) return "created";
  return (await roomRegistered(env, room)) ? "exists" : "full";
}

/** A room whose OBJECT holds a roster is re-listed whatever the ceilings say (review M3): the object is the truth, and refusing it would lock a
 *  live set out. Only called after the caller proved the key (src/mesh/create.ts), so strangers cannot use it to wake objects. */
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

// ---- pairing meeting ids
export async function recordMeet(env: Db, m: string, expiresAt: number): Promise<void> {
  try { await env.DB.prepare("INSERT OR REPLACE INTO mesh_meets(m, expires_at) VALUES(?,?)").bind(m, expiresAt).run(); } catch { /* the meeting is then unreachable; the member retries */ }
}
export async function meetLive(env: Db, m: string, now: number): Promise<boolean> {
  return isHex(m, MEET_HEX) && !!(await env.DB.prepare("SELECT 1 AS x FROM mesh_meets WHERE m=? AND expires_at>?").bind(m, now).first());
}

/** Totals for the counters and the attack alarms: one row. */
export async function registryTotals(env: Db, now = Date.now()): Promise<{ sets: number; bytes: number; createdThisHour: number }> {
  const r = await env.DB.prepare("SELECT sets, bytes, win_start, win_n FROM mesh_totals WHERE id=1").first<{ sets: number; bytes: number; win_start: number; win_n: number }>();
  if (!r) return { sets: 0, bytes: 0, createdThisHour: 0 };
  return { sets: r.sets, bytes: r.bytes, createdThisHour: now - r.win_start >= 3_600_000 ? 0 : r.win_n };
}

/** The hourly sweep (called from the hourly cron). Returns how many rooms it erased/dropped.
 *  A row is ASKED ABOUT (its object is asked "are you idle by your own clock?") when
 *    - it never connected, is over an hour old and has not been seen for an hour; or
 *    - it is unpaired and unseen for 7 days (one day while the registry is at 80% of the set ceiling); or
 *    - it is unseen for 91 days.
 *  The OBJECT decides. "gone" (nothing to keep, or erased now) removes the row; "alive" means the object repairs its own row (connected, paired,
 *  bytes) and the row stays: a live set's row is NEVER deleted on the registry's say-so (review M3).
 *  Fairness (S6): oldest first, at most `batch` per run, and a row whose object could not be reached backs off for three hours. */
export async function sweepRegistry(env: Db & Pick<Env, "MESH_RELAY" | "APP_ANALYTICS" | "MESH_MAX_SETS" | "MESH_MAX_BYTES" | "MESH_MAX_CREATES_PER_HOUR">, now: number, batch = 50): Promise<number> {
  let n = 0;
  await env.DB.prepare("DELETE FROM mesh_meets WHERE expires_at<?").bind(now).run();
  const t = await registryTotals(env, now);
  const pressure = t.sets >= ceilings(env).sets * HEADROOM_FRACTION;
  const unpairedLimit = pressure ? UNPAIRED_IDLE_ERASE_PRESSURE_MS : UNPAIRED_IDLE_ERASE_MS;
  const stale = await env.DB.prepare(
    `SELECT room FROM mesh_rooms
      WHERE retry_at<=?1 AND ((connected=0 AND created_at<?2 AND last_seen<?2) OR (paired=0 AND last_seen<?3) OR last_seen<?4)
      ORDER BY last_seen LIMIT ?5`
  ).bind(now, now - UNCONNECTED_TTL_MS, now - unpairedLimit, now - 91 * DAY_MS, batch).all<{ room: string }>();
  for (const { room } of stale.results) {
    if (!isHex(room, ROOM_HEX)) { await forgetRoom(env, room); continue; }
    let gone = false;
    try {
      const res = await env.MESH_RELAY!.get(env.MESH_RELAY!.idFromName(room)).fetch(new Request("https://mesh-relay.internal/purge-check", { headers: { "X-Mesh-Kind": "purge-check", "X-Mesh-Room": room, "X-Mesh-Idle-Ms": String(unpairedLimit) } }));
      if (res.status !== 200) throw new Error("not answered");
      gone = (await res.text()) === "gone";
    } catch {
      await env.DB.prepare("UPDATE mesh_rooms SET retry_at=? WHERE room=?").bind(now + SWEEP_BACKOFF_MS, room).run();
      continue;
    }
    if (gone) { await forgetRoom(env, room); n++; meshCount(env, "erase", "idle"); }
    else await env.DB.prepare("UPDATE mesh_rooms SET last_seen=?, retry_at=0 WHERE room=? AND last_seen<?").bind(now, room, now).run(); // alive: not asked again for a while (the object has also repaired its row)
  }
  return n;
}
