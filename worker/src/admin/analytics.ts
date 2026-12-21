// Privacy-by-construction contract: every query in this file aggregates
// device_id (blob2) via count(DISTINCT), count()/countIf() over a per-device
// subquery, or omits it from SELECT entirely. Raw device_id_hashes never
// leave the Worker — don't add a route that returns them, even for debugging.
//
// Dimension policy (Destin, 2026-09-13): time, app version (blob3) and
// platform (blob4) may be combined as filters/groupings. Country (blob6) and
// region (blob7) stay single-dimension — /countries and /regions ignore every
// user dimension filter (include_admins remains a device-debug override), and
// no other route filters or groups by them.
// EXCEPTION (Destin, 2026-11-08): /day — the owner's one-day drill-down —
// groups one day's devices by version × system × country × region, because
// he asked to see "which regions or countries those versions were from" for a
// specific day. Still counts only (count(DISTINCT blob2)); no hash leaves.
//
// SQL dialect: Cloudflare Analytics Engine uses a narrow SQL subset — NOT
// full ClickHouse. Quirks learned the hard way (422 responses):
// - Cardinality is `count(DISTINCT col)`. ClickHouse's `uniq()` is rejected.
// - `INTERVAL '30' DAY` — count must be a QUOTED STRING LITERAL; no WEEK unit.
// - `count()` alone works; use `count(DISTINCT col)` for cardinality.
// - No CASE WHEN, dateDiff, CTEs, JOIN or UNION — use countIf/if and
//   toUnixTimestamp arithmetic instead.
// See: https://developers.cloudflare.com/analytics/analytics-engine/sql-reference/
import { Hono, type Context } from "hono";
import type { HonoEnv } from "../types";
import { requireAdminAuth } from "../auth/admin-middleware";
import { runAnalyticsQuery } from "../lib/analytics-query";
import {
  cleanupRowsClause,
  countedClause,
  cutoverClause,
  localTimestampExpr,
  myDevicesClause,
  myDevicesRows,
  OS_EXPR,
  parseVersionFloor,
  PLATFORM_EXPR,
  platformClause,
  versionClause,
  versionListSql,
  versionsAtLeast,
} from "../lib/admin-filter";
import { requireAdminAccount } from "../auth/admin";

// Always returns an integer in [1, max], so it is safe to interpolate.
function clampInt(raw: string | undefined, fallback: number, max: number): number {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

function clampDays(raw: string | undefined, fallback: number): number {
  return clampInt(raw, fallback, 90);
}

function clampWeeks(raw: string | undefined, fallback: number): number {
  return clampInt(raw, fallback, 12);
}

function includeAdmins(query: string | undefined): boolean {
  return query === "1";
}

// What every device count leaves out: your devices (unless include_admins=1)
// and the cleanup list. The three rules: lib/admin-filter.ts.
function deviceFilter(c: Context<HonoEnv>): string {
  return countedClause(c.env, includeAdmins(c.req.query("include_admins")));
}

export const adminAnalyticsRoutes = new Hono<HonoEnv>();

// The `since_version=X.Y.Z` floor as an SQL list of version names, or null when no
// (valid) floor was asked for. Costs one small extra query: which version names were
// seen in the 90 days the store keeps (see versionsAtLeast for why).
async function sinceVersionList(c: Context<HonoEnv>): Promise<string | null> {
  const floor = parseVersionFloor(c.req.query("since_version"));
  if (!floor) return null;
  const seen = await runAnalyticsQuery<{ version: string }>(
    c.env,
    `SELECT blob3 AS version FROM youcoded_app_events
     WHERE blob1 IN ('heartbeat', 'milestone') AND timestamp > NOW() - INTERVAL '90' DAY
     GROUP BY version`
  );
  return versionListSql(versionsAtLeast(seen.map((r) => String(r.version)), floor));
}

// Days back that "new device" can be trusted (see /installs).
export const NEW_DEVICE_HORIZON = 83;

// GET /admin/analytics/dau?days=30 — devices active per LOCAL day.
// Params: tz_offset, platform, version.
adminAnalyticsRoutes.get("/admin/analytics/dau", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const days = clampDays(c.req.query("days"), 30);
  const local = localTimestampExpr(c.req.query("tz_offset"));
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const platform = platformClause(c.req.query("platform"));
  const version = versionClause(c.req.query("version"));
  // WHY N+1 days only with tz_offset: buckets are then LOCAL days but the window
  // is measured back from UTC NOW(), so one extra day keeps the oldest local day
  // fully covered (the client trims to N). Without an offset the window stays
  // exactly N days, so older callers (the /analytics skill)
  // get the same rows as before.
  const windowDays = local === "timestamp" ? days : days + 1;
  const rows = await runAnalyticsQuery<{ day: string; devices: number }>(
    c.env,
    `SELECT toDate(${local}) AS day, count(DISTINCT blob2) AS devices
     FROM youcoded_app_events
     WHERE blob1 = 'heartbeat' ${cutover} AND timestamp > NOW() - INTERVAL '${windowDays}' DAY ${filter} ${platform} ${version}
     GROUP BY day ORDER BY day`
  );
  return c.json(rows);
});

// GET /admin/analytics/mau?days=N — distinct devices over the last N days (default 30).
// Params: platform, version.
// WHY `days` (Destin, 2026-11-09): the Analytics page's 7/30/90-day range now drives
// every card, so "active devices" must follow it too. The answer echoes `days` so the
// page can tell this server (ranged mau/countries/regions) from an older one that
// would silently answer with 30 days whatever was asked.
adminAnalyticsRoutes.get("/admin/analytics/mau", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const platform = platformClause(c.req.query("platform"));
  const version = versionClause(c.req.query("version"));
  const days = clampDays(c.req.query("days"), 30);
  const rows = await runAnalyticsQuery<{ devices: number }>(
    c.env,
    `SELECT count(DISTINCT blob2) AS devices
     FROM youcoded_app_events
     WHERE blob1 = 'heartbeat' ${cutover} AND timestamp > NOW() - INTERVAL '${days}' DAY ${filter} ${platform} ${version}`
  );
  return c.json({ mau: rows[0]?.devices ?? 0, days });
});

// GET /admin/analytics/installs?days=N — derived from first-seen device per LOCAL day.
// Params: tz_offset, platform. `version` is ignored.
//
// WHY no version-based filter: a row filter on blob3 would redefine first-seen
// as "first heartbeat outside that filter", so upgrades can count as installs.
// Platform is safe to filter — the device hash is per-platform. The cleanup
// list (rule 3) is applied here too; what that can move: see cleanupClause().
//
// AE SQL subquery support: subqueries in FROM work in production.
adminAnalyticsRoutes.get("/admin/analytics/installs", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  // WHY capped at NEW_DEVICE_HORIZON: check-ins are kept 90 days, so every
  // long-time user's OLDEST surviving check-in sits at the 90-day edge and looks
  // like a first launch. The last week before the edge is never reported.
  const days = Math.min(clampDays(c.req.query("days"), 90), NEW_DEVICE_HORIZON);
  const local = localTimestampExpr(c.req.query("tz_offset"));
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const platform = platformClause(c.req.query("platform"));
  const rows = await runAnalyticsQuery<{ day: string; installs: number }>(
    c.env,
    `SELECT toDate(toStartOfDay(first_seen)) AS day, count() AS installs
     FROM (
       SELECT blob2, MIN(${local}) AS first_seen
       FROM youcoded_app_events
       WHERE blob1 = 'heartbeat' ${cutover} ${filter} ${platform}
       GROUP BY blob2
     )
     WHERE first_seen > NOW() - INTERVAL '${days}' DAY
     GROUP BY day ORDER BY day`
  );
  return c.json(rows);
});

// GET /admin/analytics/versions?days=1 — devices by version over a rolling
// window (default 1 day = the original rolling 24h). Params: platform.
adminAnalyticsRoutes.get("/admin/analytics/versions", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const days = clampDays(c.req.query("days"), 1);
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const platform = platformClause(c.req.query("platform"));
  const rows = await runAnalyticsQuery<{ version: string; devices: number }>(
    c.env,
    `SELECT blob3 AS version, count(DISTINCT blob2) AS devices
     FROM youcoded_app_events
     WHERE blob1 = 'heartbeat' ${cutover} AND timestamp > NOW() - INTERVAL '${days}' DAY ${filter} ${platform}
     GROUP BY version ORDER BY devices DESC`
  );
  return c.json(rows);
});

// GET /admin/analytics/platforms — rolling 30-day split. Params: version.
adminAnalyticsRoutes.get("/admin/analytics/platforms", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const version = versionClause(c.req.query("version"));
  const rows = await runAnalyticsQuery<{ platform: string; devices: number }>(
    c.env,
    `SELECT ${PLATFORM_EXPR} AS platform, count(DISTINCT blob2) AS devices
     FROM youcoded_app_events
     WHERE blob1 = 'heartbeat' ${cutover} AND timestamp > NOW() - INTERVAL '30' DAY ${filter} ${version}
     GROUP BY platform ORDER BY devices DESC`
  );
  return c.json(rows);
});

// GET /admin/analytics/countries?days=N — top 20 over the last N days (default 30).
// Deliberately ignores platform/version/tz_offset: geography is never
// cross-tabulated with other dimensions (fingerprint risk at low cell counts).
// WHY `days` is allowed (Destin, 2026-11-09): the page's range drives every card. A
// shorter span is only a time window, not another dimension, and reveals less than
// the owner's one-day view (/day) already does.
adminAnalyticsRoutes.get("/admin/analytics/countries", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const days = clampDays(c.req.query("days"), 30);
  const rows = await runAnalyticsQuery<{ country: string; devices: number }>(
    c.env,
    `SELECT blob6 AS country, count(DISTINCT blob2) AS devices
     FROM youcoded_app_events
     WHERE blob1 = 'heartbeat' ${cutover} AND timestamp > NOW() - INTERVAL '${days}' DAY ${filter}
     GROUP BY country ORDER BY devices DESC LIMIT 20`
  );
  return c.json(rows);
});

// GET /admin/analytics/regions?days=N — top 20 ISO 3166-2 regions over the last N days
// (default 30). Deliberately ignores every user dimension filter — see /countries.
adminAnalyticsRoutes.get("/admin/analytics/regions", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const days = clampDays(c.req.query("days"), 30);
  const rows = await runAnalyticsQuery<{ region: string; devices: number }>(
    c.env,
    `SELECT blob7 AS region, count(DISTINCT blob2) AS devices
     FROM youcoded_app_events
     WHERE blob1 = 'heartbeat' ${cutover} AND timestamp > NOW() - INTERVAL '${days}' DAY ${filter}
     GROUP BY region ORDER BY devices DESC LIMIT 20`
  );
  return c.json(rows);
});

// GET /admin/analytics/active-by-version?days=30 — devices per LOCAL day per
// version (for a stacked adoption chart). Params: tz_offset, platform.
// Window is N+1 days only with tz_offset, for the same reason as /dau.
adminAnalyticsRoutes.get("/admin/analytics/active-by-version", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const days = clampDays(c.req.query("days"), 30);
  const local = localTimestampExpr(c.req.query("tz_offset"));
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const platform = platformClause(c.req.query("platform"));
  const windowDays = local === "timestamp" ? days : days + 1;
  const rows = await runAnalyticsQuery<{ day: string; version: string; devices: number }>(
    c.env,
    `SELECT toDate(${local}) AS day, blob3 AS version, count(DISTINCT blob2) AS devices
     FROM youcoded_app_events
     WHERE blob1 = 'heartbeat' ${cutover} AND timestamp > NOW() - INTERVAL '${windowDays}' DAY ${filter} ${platform}
     GROUP BY day, version ORDER BY day`
  );
  return c.json(rows);
});

// Returns the strict YYYY-MM-DD and the following day for a real calendar date,
// or null. WHY strict: both strings are interpolated into SQL literals.
export function dayBounds(raw: string | undefined): { start: string; next: string } | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const t = Date.parse(raw + "T00:00:00Z");
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== raw) return null;
  return { start: raw, next: new Date(t + 86_400_000).toISOString().slice(0, 10) };
}

// GET /admin/analytics/day?date=YYYY-MM-DD — everything about ONE local day,
// for the dashboard's "click a day" panel. Params: tz_offset, platform,
// version, include_admins.
// Returns { date, active, newDevices, newBySystem, milestones, versions, systems,
// countries, regions, breakdown } where breakdown = [{version, os, country, region, devices}].
// WHY newBySystem + milestones (Destin, 2026-11-09: "expanded detail metrics are vital"):
// the panel sets that day's new devices per system beside the website's download
// clicks per platform, and shows which setup steps were reached that day.
// WHY separate totals instead of summing `breakdown`: a device that updated
// or travelled mid-day sits in two breakdown rows; each total counts it once.
// WHY newDevices ignores version: same as /installs (a version row
// filter would redefine "first seen").
adminAnalyticsRoutes.get("/admin/analytics/day", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const bounds = dayBounds(c.req.query("date"));
  if (!bounds) return c.json({ error: "date must be YYYY-MM-DD" }, 400);
  const local = localTimestampExpr(c.req.query("tz_offset"));
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const platform = platformClause(c.req.query("platform"));
  const version = versionClause(c.req.query("version"));
  const inDay = `${local} >= toDateTime('${bounds.start} 00:00:00') AND ${local} < toDateTime('${bounds.next} 00:00:00')`;
  const where = `WHERE blob1 = 'heartbeat' ${cutover} AND ${inDay} ${filter} ${platform} ${version}`;
  const q = <T>(sql: string) => runAnalyticsQuery<T>(c.env, sql);
  const [total, versions, systems, countries, regions, breakdown, fresh, newBySystem, milestones] = await Promise.all([
    q<{ devices: number }>(`SELECT count(DISTINCT blob2) AS devices FROM youcoded_app_events ${where}`),
    q<{ version: string; devices: number }>(`SELECT blob3 AS version, count(DISTINCT blob2) AS devices FROM youcoded_app_events ${where} GROUP BY version ORDER BY devices DESC`),
    q<{ os: string; devices: number }>(`SELECT ${OS_EXPR} AS os, count(DISTINCT blob2) AS devices FROM youcoded_app_events ${where} GROUP BY os ORDER BY devices DESC`),
    q<{ country: string; devices: number }>(`SELECT blob6 AS country, count(DISTINCT blob2) AS devices FROM youcoded_app_events ${where} GROUP BY country ORDER BY devices DESC`),
    q<{ region: string; devices: number }>(`SELECT blob7 AS region, count(DISTINCT blob2) AS devices FROM youcoded_app_events ${where} GROUP BY region ORDER BY devices DESC`),
    q<{ version: string; os: string; country: string; region: string; devices: number }>(
      `SELECT blob3 AS version, ${OS_EXPR} AS os, blob6 AS country, blob7 AS region, count(DISTINCT blob2) AS devices
       FROM youcoded_app_events ${where}
       GROUP BY version, os, country, region ORDER BY devices DESC LIMIT 500`
    ),
    q<{ devices: number }>(
      `SELECT count() AS devices FROM (
         SELECT blob2, MIN(${local}) AS first_seen
         FROM youcoded_app_events
         WHERE blob1 = 'heartbeat' ${cutover} ${filter} ${platform}
         GROUP BY blob2
       )
       WHERE first_seen >= toDateTime('${bounds.start} 00:00:00') AND first_seen < toDateTime('${bounds.next} 00:00:00')`
    ),
    // Same first-seen rule as `fresh`, split by system (as /new-by-os does over a range).
    q<{ os: string; devices: number }>(
      `SELECT os, count() AS devices FROM (
         SELECT blob2, ${OS_EXPR} AS os, MIN(${local}) AS first_seen
         FROM youcoded_app_events
         WHERE blob1 = 'heartbeat' ${cutover} ${filter} ${platform}
         GROUP BY blob2, os
       )
       WHERE first_seen >= toDateTime('${bounds.start} 00:00:00') AND first_seen < toDateTime('${bounds.next} 00:00:00')
       GROUP BY os ORDER BY devices DESC`
    ),
    // One-time setup steps reported that day (same shape as /milestones).
    q<{ milestone: string; devices: number }>(
      `SELECT blob9 AS milestone, count(DISTINCT blob2) AS devices
       FROM youcoded_app_events
       WHERE blob1 = 'milestone' AND ${inDay} ${filter} ${platform}
       GROUP BY milestone ORDER BY devices DESC`
    ),
  ]);
  return c.json({
    date: bounds.start,
    active: Number(total[0]?.devices ?? 0),
    newDevices: Number(fresh[0]?.devices ?? 0),
    newBySystem,
    milestones,
    versions,
    systems,
    countries,
    regions,
    breakdown,
  });
});

// GET /admin/analytics/weekly?weeks=12 — distinct devices per LOCAL week
// (weeks start SUNDAY: Analytics Engine's toStartOfWeek returns Sundays, measured
// live 2026-09-13, although its docs say Monday). Params: tz_offset, platform, version.
// WHY W*7+7 capped at 90: the extra week lets the oldest requested week be
// complete even though the current week is still in progress; 90 days is the
// AE retention ceiling, so asking for more would only return nothing extra.
adminAnalyticsRoutes.get("/admin/analytics/weekly", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const weeks = clampWeeks(c.req.query("weeks"), 12);
  const windowDays = Math.min(90, weeks * 7 + 7);
  const local = localTimestampExpr(c.req.query("tz_offset"));
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const platform = platformClause(c.req.query("platform"));
  const version = versionClause(c.req.query("version"));
  const rows = await runAnalyticsQuery<{ week: string; devices: number }>(
    c.env,
    `SELECT toStartOfWeek(${local}) AS week, count(DISTINCT blob2) AS devices
     FROM youcoded_app_events
     WHERE blob1 = 'heartbeat' ${cutover} AND timestamp > NOW() - INTERVAL '${windowDays}' DAY ${filter} ${platform} ${version}
     GROUP BY week ORDER BY week`
  );
  return c.json(rows);
});

// GET /admin/analytics/retention?weeks=8 — weekly install cohorts and how many
// of each came back. Params: tz_offset, platform (only).
//
// WHY this shape:
// - dN counts devices whose LAST local heartbeat is on or after local day N
//   (counting the install day as day 0) — "came back on or after day N",
//   i.e. unbounded retention, not "active exactly on day N". AE lacks
//   dateDiff/CASE, so it's toUnixTimestamp arithmetic inside countIf.
// - blob2 never leaves the subquery; the outer SELECT only counts devices.
// - No version filter: row filters on blob3 would redefine first-seen
//   (see /installs).
// - since_version=X.Y.Z instead keeps only devices whose EVERY check-in in the
//   store is on that release or later: new on it, not updated to it. A device
//   that updated from an older release is left out whole, so first-seen is
//   never redefined. (Destin, 2026-12-21: only 1.3.6+ matters.)
// - Caveats for readers: devices whose history predates the 90-day AE
//   retention can look new in the oldest cohorts, and young cohorts haven't
//   had time to reach d14/d30 yet.
adminAnalyticsRoutes.get("/admin/analytics/retention", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const weeks = clampWeeks(c.req.query("weeks"), 8);
  const local = localTimestampExpr(c.req.query("tz_offset"));
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const platform = platformClause(c.req.query("platform"));
  const sinceInstallDay = "toUnixTimestamp(last_seen) - toUnixTimestamp(toStartOfDay(first_seen))";
  const floor = await sinceVersionList(c);
  const rows = await runAnalyticsQuery<{
    cohort: string;
    devices: number;
    d1: number;
    d7: number;
    d14: number;
    d30: number;
  }>(
    c.env,
    `SELECT toStartOfWeek(first_seen) AS cohort, count() AS devices,
            countIf(${sinceInstallDay} >= 86400) AS d1,
            countIf(${sinceInstallDay} >= 604800) AS d7,
            countIf(${sinceInstallDay} >= 1209600) AS d14,
            countIf(${sinceInstallDay} >= 2592000) AS d30
     FROM (
       SELECT blob2, MIN(${local}) AS first_seen, MAX(${local}) AS last_seen${
         floor ? `, count() AS checkins, countIf(blob3 IN ${floor}) AS on_floor` : ""}
       FROM youcoded_app_events
       WHERE blob1 = 'heartbeat' ${cutover} ${filter} ${platform}
       GROUP BY blob2
     )
     WHERE first_seen > NOW() - INTERVAL '${weeks * 7}' DAY${floor ? " AND on_floor = checkins" : ""}
     GROUP BY cohort ORDER BY cohort`
  );
  return c.json(rows);
});

// GET /admin/analytics/os — rolling 30-day split by Windows / Mac / Linux /
// Android, the website's four download buttons (deck X-2). Params: version.
adminAnalyticsRoutes.get("/admin/analytics/os", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const days = clampDays(c.req.query("days"), 30);
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const version = versionClause(c.req.query("version"));
  const rows = await runAnalyticsQuery<{ os: string; devices: number }>(
    c.env,
    `SELECT ${OS_EXPR} AS os, count(DISTINCT blob2) AS devices
     FROM youcoded_app_events
     WHERE blob1 = 'heartbeat' ${cutover} AND timestamp > NOW() - INTERVAL '${days}' DAY ${filter} ${version}
     GROUP BY os ORDER BY devices DESC`
  );
  return c.json(rows);
});

// GET /admin/analytics/new-by-os?days=N — devices first seen in the window, by
// system, to set beside the website's download clicks per platform (deck X-2).
adminAnalyticsRoutes.get("/admin/analytics/new-by-os", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const days = Math.min(clampDays(c.req.query("days"), 30), NEW_DEVICE_HORIZON);
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const rows = await runAnalyticsQuery<{ os: string; devices: number }>(
    c.env,
    `SELECT os, count() AS devices
     FROM (
       SELECT blob2, ${OS_EXPR} AS os, MIN(timestamp) AS first_seen
       FROM youcoded_app_events
       WHERE blob1 = 'heartbeat' ${cutover} ${filter}
       GROUP BY blob2, os
     )
     WHERE first_seen > NOW() - INTERVAL '${days}' DAY
     GROUP BY os ORDER BY devices DESC`
  );
  return c.json(rows);
});

// GET /admin/analytics/milestones?days=90 — the setup staircase (deck U-2):
// how many devices reached each one-time step. Params: platform, weekly, daily, tz_offset,
// since_version (only steps sent by that release or later; a step is sent once, by
// the release installed at the time), by=os (adds an `os` column: Windows / Mac /
// Linux / Android side by side, so one system's trouble can't hide in the total).
// Still no exact `version`: the /day panel and Overview rely on that (see /day).
adminAnalyticsRoutes.get("/admin/analytics/milestones", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const days = clampDays(c.req.query("days"), 90);
  const filter = deviceFilter(c);
  const platform = platformClause(c.req.query("platform"));
  // weekly=1 adds a week column (Sunday starts, like /weekly) for the Overview's journey table.
  // daily=1 adds a day column instead (same day shape as /installs), for the Overview's daily
  // check of new devices vs first opens vs download clicks (card #366). Wins over weekly.
  const daily = c.req.query("daily") === "1";
  const weekly = !daily && c.req.query("weekly") === "1";
  // WHY tz_offset: the Overview lines these weeks up with new devices, which are
  // counted in the owner's own time zone; UTC weeks put a Saturday-evening setup
  // in the next week's row.
  const local = localTimestampExpr(c.req.query("tz_offset"));
  const byOs = c.req.query("by") === "os";
  const floor = await sinceVersionList(c);
  const since = floor ? `AND blob3 IN ${floor}` : "";
  const rows = await runAnalyticsQuery<{ milestone: string; devices: number; week?: string; day?: string; os?: string }>(
    c.env,
    `SELECT ${daily ? `toDate(toStartOfDay(${local})) AS day, ` : ""}${weekly ? `toStartOfWeek(${local}) AS week, ` : ""}${byOs ? `${OS_EXPR} AS os, ` : ""}blob9 AS milestone, count(DISTINCT blob2) AS devices
     FROM youcoded_app_events
     WHERE blob1 = 'milestone' AND timestamp > NOW() - INTERVAL '${days}' DAY ${filter} ${platform} ${since}
     GROUP BY ${daily ? "day, " : ""}${weekly ? "week, " : ""}${byOs ? "os, " : ""}milestone ORDER BY devices DESC`
  );
  return c.json(rows);
});

// GET /admin/analytics/opt-outs?days=90 — how many apps switched analytics
// off (deck U-6). The notice carries no device hash, so this counts notices.
adminAnalyticsRoutes.get("/admin/analytics/opt-outs", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const days = clampDays(c.req.query("days"), 90);
  const team = includeAdmins(c.req.query("include_admins")) ? "" : "AND blob8 != 'team'";
  const rows = await runAnalyticsQuery<{ optOuts: number }>(
    c.env,
    `SELECT count() AS optOuts FROM youcoded_app_events
     WHERE blob1 = 'opt_out' AND timestamp > NOW() - INTERVAL '${days}' DAY ${team}`
  );
  return c.json({ optOuts: Number(rows[0]?.optOuts ?? 0) });
});

// GET /admin/analytics/excluded?days=N — how much the default view leaves out
// (deck D-5), one number per server rule: `myDevices` (rule 2: your devices) and
// `cleanedUp` (rule 3: devices with check-ins on the cleanup list). Counts only.
// Default 30 days; the page passes its range.
adminAnalyticsRoutes.get("/admin/analytics/excluded", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const cutover = cutoverClause(c.env);
  const days = clampDays(c.req.query("days"), 30);
  const count = async (where: string) => {
    const rows = await runAnalyticsQuery<{ devices: number }>(
      c.env,
      `SELECT count(DISTINCT blob2) AS devices FROM youcoded_app_events
       WHERE blob1 = 'heartbeat' ${cutover} AND timestamp > NOW() - INTERVAL '${days}' DAY ${where}`
    );
    return Number(rows[0]?.devices ?? 0);
  };
  const [myDevices, cleanedUp] = await Promise.all([
    count(`AND ${myDevicesRows(c.env)}`),
    // Your own devices are counted once, under myDevices, never again here.
    count(`${cleanupRowsClause()} ${myDevicesClause(c.env, false)}`),
  ]);
  return c.json({ myDevices, cleanedUp, days });
});

// GET /admin/analytics/lapsed — devices that stopped coming back (deck U-3):
// seen in the last 90 days, but not in the last 14. `byWeek` buckets them by the
// week of their last check-in. Params: platform.
adminAnalyticsRoutes.get("/admin/analytics/lapsed", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const cutover = cutoverClause(c.env);
  const filter = deviceFilter(c);
  const platform = platformClause(c.req.query("platform"));
  const perDevice = `SELECT blob2, MAX(timestamp) AS last_seen
       FROM youcoded_app_events
       WHERE blob1 = 'heartbeat' ${cutover} ${filter} ${platform}
       GROUP BY blob2`;
  const [totals, byWeek] = await Promise.all([
    runAnalyticsQuery<{ stopped: number; seen: number }>(
      c.env,
      `SELECT countIf(last_seen < NOW() - INTERVAL '14' DAY) AS stopped, count() AS seen FROM (${perDevice})`
    ),
    runAnalyticsQuery<{ week: string; devices: number }>(
      c.env,
      `SELECT toStartOfWeek(last_seen) AS week, count() AS devices FROM (${perDevice})
       WHERE last_seen < NOW() - INTERVAL '14' DAY GROUP BY week ORDER BY week`
    ),
  ]);
  return c.json({ stopped: Number(totals[0]?.stopped ?? 0), seen: Number(totals[0]?.seen ?? 0), byWeek });
});

// GET /admin/analytics/history — daily totals kept past the 90-day limit (deck
// U-4), saved nightly by saveDailyTotals(). Totals only, never device hashes.
adminAnalyticsRoutes.get("/admin/analytics/history", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const rows = await c.env.DB.prepare(
    "SELECT day, platform, active, new_devices AS newDevices FROM app_daily_totals ORDER BY day, platform"
  ).all<{ day: string; platform: string; active: number; newDevices: number }>();
  return c.json(rows.results);
});
