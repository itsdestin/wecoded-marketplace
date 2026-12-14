// Saves each finished UTC day's app totals into D1 so history outlives the
// 90-day Analytics Engine limit (analytics deck U-4, Destin 2026-10-31: "keep
// daily totals", never device IDs). Run by the daily cron (index.ts scheduled).
//
// WHY the last 7 days are re-saved every night: a check-in that arrives late
// (a phone offline over a weekend) still lands in its day. Older days are kept
// as first saved, unless they were saved before the counting rules last changed
// (RULES_CHANGED): those are saved again once, so history follows the rules too.
// WHY at most 60 days back: a device's "first seen" is only
// trustworthy well inside the 90-day window (see NEW_DEVICE_HORIZON).
import type { Env } from "../types";
import { runAnalyticsQuery } from "../lib/analytics-query";
import { countedClause, cutoverClause, PLATFORM_EXPR } from "../lib/admin-filter";

const BACKFILL_DAYS = 60;
const REFRESH_DAYS = 7;
// When the counting rules (lib/admin-filter.ts) last changed, in unix seconds. A saved
// day older than this inside the 60-day window is recomputed once with today's rules.
// Bump it whenever a rule changes what counts. WHY a date AFTER the expected deploy: the
// old code keeps saving nightly until this ships, stamping old-rule rows with a newer
// time; a date past the deploy still catches them (until then every night simply
// recomputes the window, which is harmless). Set at merge time: the three rules +
// cleanup list (2026-12-13), deploy expected well before 2026-12-31.
export const RULES_CHANGED = Date.UTC(2026, 11, 31) / 1000;

export async function saveDailyTotals(env: Env, now: Date = new Date()): Promise<number> {
  const today = now.toISOString().slice(0, 10);
  const oldest = new Date(now.getTime() - BACKFILL_DAYS * 86400000).toISOString().slice(0, 10);
  const refreshFrom = new Date(now.getTime() - REFRESH_DAYS * 86400000).toISOString().slice(0, 10);
  // The same rules as the dashboard's default view: your devices and the cleanup
  // list left out (lib/admin-filter.ts, "three rules").
  const filter = `${cutoverClause(env)} ${countedClause(env, false)}`;
  const [active, fresh] = await Promise.all([
    runAnalyticsQuery<{ day: string; platform: string; devices: number }>(
      env,
      `SELECT toDate(timestamp) AS day, ${PLATFORM_EXPR} AS platform, count(DISTINCT blob2) AS devices
       FROM youcoded_app_events
       WHERE blob1 = 'heartbeat' AND timestamp > NOW() - INTERVAL '${BACKFILL_DAYS + 1}' DAY
         ${filter}
       GROUP BY day, platform`
    ),
    runAnalyticsQuery<{ day: string; platform: string; devices: number }>(
      env,
      `SELECT toDate(first_seen) AS day, platform, count() AS devices
       FROM (
         SELECT blob2, ${PLATFORM_EXPR} AS platform, MIN(timestamp) AS first_seen
         FROM youcoded_app_events
         WHERE blob1 = 'heartbeat' ${filter}
         GROUP BY blob2, platform
       )
       WHERE first_seen > NOW() - INTERVAL '${BACKFILL_DAYS + 1}' DAY
       GROUP BY day, platform`
    ),
  ]);
  const rows = new Map<string, { day: string; platform: string; active: number; fresh: number }>();
  const key = (day: string, platform: string) => `${day}|${platform}`;
  const at = (r: { day: string; platform: string }) => {
    const day = String(r.day).slice(0, 10);
    const platform = r.platform === "android" ? "android" : "desktop";
    const k = key(day, platform);
    if (!rows.has(k)) rows.set(k, { day, platform, active: 0, fresh: 0 });
    return rows.get(k)!;
  };
  for (const r of active) at(r).active = Number(r.devices) || 0;
  for (const r of fresh) at(r).fresh = Number(r.devices) || 0;
  const savedAt = Math.floor(now.getTime() / 1000);
  // Only finished days inside the trusted window.
  const keep = [...rows.values()].filter((r) => r.day < today && r.day >= oldest);
  // Replace a saved day when it is recent OR was saved before the rules changed.
  const upsert = "INSERT INTO app_daily_totals(day,platform,active,new_devices,saved_at) VALUES(?,?,?,?,?) "
    + "ON CONFLICT(day, platform) DO UPDATE SET active = excluded.active, new_devices = excluded.new_devices, saved_at = excluded.saved_at "
    + "WHERE excluded.day >= ? OR app_daily_totals.saved_at < ?";
  // WHY after the upserts (order matters: they mark what they replaced as saved now):
  // a day saved under older rules whose devices were ALL removed by the new rules has
  // no row in `keep`, so it is still old here; zero it, so it does not keep its old count.
  // `saved_at != savedAt` leaves alone what this run just wrote (a run dated before
  // RULES_CHANGED, as in tests, would otherwise zero its own rows).
  const zeroStale = env.DB.prepare(
    "UPDATE app_daily_totals SET active = 0, new_devices = 0, saved_at = ? WHERE saved_at < ? AND saved_at != ? AND day >= ? AND day < ?"
  ).bind(savedAt, RULES_CHANGED, savedAt, oldest, today);
  // WHY no zeroing on an empty answer: Analytics Engine answering with nothing at all
  // (an outage that still says 200) must never wipe saved history.
  if (!keep.length) return 0;
  await env.DB.batch([
    ...keep.map((r) => env.DB.prepare(upsert).bind(r.day, r.platform, r.active, r.fresh, savedAt, refreshFrom, RULES_CHANGED)),
    zeroStale,
  ]);
  return keep.length;
}
