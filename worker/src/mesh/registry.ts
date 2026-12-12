// Mesh relay registry (public mode): which rooms may reach a Durable Object, how much the relay holds, and the
// purge sweep. All state is room ids (hashes of public keys) and numbers: no address, no name, no device id.
//
// WHY D1 (see migrations/0013_mesh_registry.sql): one consistent answer for the ceilings, already bound and billed.
import type { Env } from "../types";
import { MEET_HEX, ROOM_HEX, DAY_MS, isHex } from "./protocol";
import { meshCount } from "./metrics";

/** An unpaired set idle this long is erased (design "Limits with no account": unproven sets are purged after 7 idle days). */
export const UNPAIRED_IDLE_ERASE_MS = 7 * DAY_MS;
/** A registered set whose first device never signed in is dropped from the registry after this (it holds nothing). */
export const UNCONNECTED_TTL_MS = 60 * 60_000;
/** last_seen is written at most this often per room (rows written are billed). */
export const LAST_SEEN_THROTTLE_MS = 60 * 60_000;

// Ceilings that refuse NEW sets only. Defaults: 10,000 sets and 100 GiB held (the design's suggested ceiling, about $20 a month);
// both tunable with a Worker variable. WHY a sets ceiling as well as bytes: a set costs a Durable Object and rows even when empty.
export const DEFAULT_MAX_SETS = 10_000;
export const DEFAULT_MAX_BYTES = 100 * 1024 * 1024 * 1024;

type Db = Pick<Env, "DB">;
function num(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
export function ceilings(env: Pick<Env, "MESH_MAX_SETS" | "MESH_MAX_BYTES">): { sets: number; bytes: number } {
  return { sets: num(env.MESH_MAX_SETS, DEFAULT_MAX_SETS), bytes: num(env.MESH_MAX_BYTES, DEFAULT_MAX_BYTES) };
}

export async function roomRegistered(env: Db, room: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS x FROM mesh_rooms WHERE room=?").bind(room).first());
}

/** Registers a room unless a ceiling is reached. WHY one statement: the count, the byte total and the insert are decided together,
 *  so a burst of creations cannot all pass the check and overshoot. "exists" means already registered (idempotent). */
export async function registerRoom(env: Db & Pick<Env, "MESH_MAX_SETS" | "MESH_MAX_BYTES">, room: string, now: number): Promise<"created" | "exists" | "full"> {
  const c = ceilings(env);
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO mesh_rooms(room, created_at, last_seen, connected, paired, bytes)
     SELECT ?1, ?2, ?2, 0, 0, 0
      WHERE (SELECT COUNT(*) FROM mesh_rooms) < ?3 AND (SELECT COALESCE(SUM(bytes),0) FROM mesh_rooms) < ?4`
  ).bind(room, now, c.sets, c.bytes).run();
  if (r.meta.changes > 0) return "created";
  return (await roomRegistered(env, room)) ? "exists" : "full";
}

/** Front door, on a connection: refresh last_seen at most hourly. A write only happens when the row is actually stale. */
export async function touchRoom(env: Db, room: string, now: number): Promise<void> {
  await env.DB.prepare("UPDATE mesh_rooms SET last_seen=? WHERE room=? AND last_seen<?").bind(now, room, now - LAST_SEEN_THROTTLE_MS).run();
}

/** Object side: the set's first device signed in (connected), or its size / pairing changed. Never throws into the relay. */
export async function reportRoom(env: Db, room: string, f: { connected?: boolean; paired?: boolean; bytes?: number }, now: number): Promise<void> {
  try {
    await env.DB.prepare("UPDATE mesh_rooms SET last_seen=?1, connected=CASE WHEN ?2 THEN 1 ELSE connected END, paired=CASE WHEN ?3 THEN 1 ELSE paired END, bytes=COALESCE(?4, bytes) WHERE room=?5")
      .bind(now, f.connected ? 1 : 0, f.paired ? 1 : 0, f.bytes ?? null, room).run();
  } catch { /* the registry is bookkeeping; a failed write must not break a set's traffic. The hourly sweep and next report repair it. */ }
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

/** Totals for the counters and the attack alarm. */
export async function registryTotals(env: Db): Promise<{ sets: number; bytes: number }> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS b FROM mesh_rooms").first<{ n: number; b: number }>();
  return { sets: r?.n ?? 0, bytes: r?.b ?? 0 };
}

/** The hourly sweep (called from the hourly cron). Returns how many rooms it erased/dropped.
 *   1. rows whose first device never signed in: dropped after an hour (no object holds anything: an abandoned object erases itself).
 *   2. unpaired sets idle 7 days, and any set idle 91 days: the object is asked to erase itself if (by its OWN clock) it really is idle,
 *      then the row goes. The object also does this on its own alarm; this is the backstop for an object that missed it.
 *   3. expired meeting ids.
 *  At most `batch` objects are asked per run, so a flood of stale rows cannot turn one cron run into a long loop. */
export async function sweepRegistry(env: Db & Pick<Env, "MESH_RELAY" | "APP_ANALYTICS">, now: number, batch = 50): Promise<number> {
  let n = 0;
  const unconnected = await env.DB.prepare("DELETE FROM mesh_rooms WHERE connected=0 AND created_at<?").bind(now - UNCONNECTED_TTL_MS).run();
  n += unconnected.meta.changes;
  await env.DB.prepare("DELETE FROM mesh_meets WHERE expires_at<?").bind(now).run();
  const stale = await env.DB.prepare(
    "SELECT room FROM mesh_rooms WHERE connected=1 AND ((paired=0 AND last_seen<?1) OR last_seen<?2) LIMIT ?3"
  ).bind(now - UNPAIRED_IDLE_ERASE_MS, now - 91 * DAY_MS, batch).all<{ room: string }>();
  for (const { room } of stale.results) {
    if (!isHex(room, ROOM_HEX)) { await forgetRoom(env, room); continue; }
    let gone = false;
    try {
      const res = await env.MESH_RELAY!.get(env.MESH_RELAY!.idFromName(room)).fetch(new Request("https://mesh-relay.internal/purge-check", { headers: { "X-Mesh-Kind": "purge-check", "X-Mesh-Room": room } }));
      gone = res.status === 200 && (await res.text()) === "gone";
    } catch { continue; } // object unreachable: keep the row, try again next hour
    if (gone) { await forgetRoom(env, room); n++; meshCount(env, "erase", "idle"); }
    else await env.DB.prepare("UPDATE mesh_rooms SET last_seen=? WHERE room=?").bind(now, room).run(); // alive by its own clock: stop re-asking for an hour
  }
  return n;
}
