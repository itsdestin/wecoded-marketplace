import { env, SELF } from "cloudflare:test";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTestAccount, issueTestSession } from "./helpers";
import { cleanupClause } from "../src/lib/admin-filter";

// Admin caller: an account whose github identity id matches ADMIN_USER_IDS
// ("424242" in [env.test.vars]). isAdminAccount looks this up in `identities`.
async function seedAdmin(): Promise<string> {
  const acct = await createTestAccount({ githubId: "424242" });
  return issueTestSession(acct);
}

function mockCfSql(rows: unknown[]) {
  globalThis.fetch = vi.fn(async () =>
    new Response(JSON.stringify({ meta: [], data: rows }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  ) as any;
}

const origFetch = globalThis.fetch;

async function clearAuth() {
  for (const t of ["sessions", "identities", "users"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
}

// Fetches `path` as the admin and returns the SQL sent to the (mocked) AE API.
async function sqlFor(token: string, path: string): Promise<string> {
  const res = await SELF.fetch(`https://test.local${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(200);
  const calls = (globalThis.fetch as any).mock.calls;
  return calls[calls.length - 1][1].body as string;
}

// Params that must never leak into the SQL: an unsupported platform, a version
// carrying a quote, a non-numeric offset, and the retired hide_test /
// hide_one_day switches (now ignored).
const INVALID_FILTERS =
  `platform=ios&version=${encodeURIComponent("1';DROP")}&tz_offset=abc&hide_one_day=1`;

// The cleanup list (rule 3) is always in the SQL and itself names versions and
// systems, so it is taken out before looking for a USER filter's shape.
function withoutCleanup(sql: string): string {
  return sql.split(cleanupClause()).join(" ");
}

function expectNoRowFilters(fullSql: string) {
  const sql = withoutCleanup(fullSql);
  expect(sql).not.toContain("AND blob4 =");
  expect(sql).not.toContain("AND (blob4");
  expect(withoutCleanup(sql)).not.toContain("AND blob3 = '");
  expect(sql).not.toContain("MINUTE");
  expect(sql).not.toContain("DROP");
}

const CLEANUP = "AND NOT (blob3 IN ('1.2.4-releasetest'";

describe("cleanup list (rule 3)", () => {
  beforeEach(async () => { await clearAuth(); mockCfSql([]); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("applies to row-count metrics and is not bypassed by include_admins", async () => {
    const token = await seedAdmin();
    const endpoints = [
      "/admin/analytics/dau?include_admins=1",
      "/admin/analytics/mau?include_admins=1",
      "/admin/analytics/versions?include_admins=1",
      "/admin/analytics/platforms?include_admins=1",
      "/admin/analytics/countries?include_admins=1",
      "/admin/analytics/regions?include_admins=1",
      "/admin/analytics/active-by-version?include_admins=1",
      "/admin/analytics/weekly?include_admins=1",
    ];

    for (const endpoint of endpoints) {
      const sql = await sqlFor(token, endpoint);
      expect(sql, endpoint).toContain(CLEANUP);
      expect(sql, endpoint).toContain("'1.3.0-beta.86'");
      expect(sql, endpoint).not.toContain("'1.3.0-beta.80'");
    }
  });

  it("also applies to new devices, retention, setup steps and lapsed devices", async () => {
    const token = await seedAdmin();
    for (const endpoint of [
      "/admin/analytics/installs?include_admins=1",
      "/admin/analytics/retention?include_admins=1",
      "/admin/analytics/new-by-os?include_admins=1",
      "/admin/analytics/milestones?include_admins=1",
      "/admin/analytics/lapsed?include_admins=1",
      "/admin/analytics/os?include_admins=1",
    ]) {
      expect(await sqlFor(token, endpoint), endpoint).toContain(CLEANUP);
    }
  });

  it("removes the release walk-through's GitHub machines", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/installs");
    expect(sql).toContain("blob3 = '1.3.4' AND timestamp >= toDateTime('2026-12-13 10:55:00')");
  });

  it("ignores the retired hide_test and hide_one_day switches", async () => {
    const token = await seedAdmin();
    for (const endpoint of ["dau", "mau", "versions", "installs", "weekly", "os"]) {
      const plain = await sqlFor(token, `/admin/analytics/${endpoint}`);
      const withOld = await sqlFor(token, `/admin/analytics/${endpoint}?hide_test=1&hide_one_day=1`);
      expect(withOld, endpoint).toBe(plain);
    }
    // hide_one_day used to run a second query first; now there is only one.
    const before = (globalThis.fetch as any).mock.calls.length;
    await sqlFor(token, "/admin/analytics/dau?hide_one_day=1");
    expect((globalThis.fetch as any).mock.calls.length - before).toBe(1);
  });
});

describe("GET /admin/analytics/dau", () => {
  beforeEach(async () => { await clearAuth(); mockCfSql([{ day: "2026-05-15", devices: 5 }]); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("returns 401 without auth", async () => {
    const res = await SELF.fetch("https://test.local/admin/analytics/dau");
    expect(res.status).toBe(401);
  });

  it("returns 'devices' column for an admin", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/dau", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json<Array<{ day: string; devices: number }>>();
    expect(body).toEqual([{ day: "2026-05-15", devices: 5 }]);
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("count(DISTINCT blob2) AS devices");
  });

  // Test env config: CUTOVER_TIMESTAMP and KNOWN_DEV_DEVICES are set as
  // non-empty in [env.test.vars] (wrangler.toml). They flow into c.env at
  // route-handle time and should be interpolated into the SQL.
  it("includes cutover clause from CUTOVER_TIMESTAMP", async () => {
    const token = await seedAdmin();
    await SELF.fetch("https://test.local/admin/analytics/dau", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("toDateTime('2026-05-15T00:00:00Z')");
  });

  it("includes admin filter from KNOWN_DEV_DEVICES", async () => {
    const token = await seedAdmin();
    await SELF.fetch("https://test.local/admin/analytics/dau", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain(`AND blob2 NOT IN ('${"a".repeat(64)}')`);
  });

  it("?include_admins=1 omits the admin filter", async () => {
    const token = await seedAdmin();
    await SELF.fetch("https://test.local/admin/analytics/dau?include_admins=1", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).not.toContain("blob2 NOT IN");
    expect(sql).toContain(CLEANUP);
  });

  it("without params keeps the original N-day UTC window (older callers unchanged)", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/dau");
    expect(sql).toContain("toDate(timestamp) AS day");
    expect(sql).toContain("INTERVAL '30' DAY");
    expectNoRowFilters(sql);
  });

  it("applies tz_offset, platform, version", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(
      token,
      "/admin/analytics/dau?days=7&tz_offset=-300&platform=android&version=1.2.3"
    );
    expect(sql).toContain("toDate((timestamp - INTERVAL '300' MINUTE)) AS day");
    expect(sql).toContain("INTERVAL '8' DAY");
    expect(sql).toContain("AND (blob4 = 'android' OR blob5 = '')");
    expect(sql).toContain("AND blob3 = '1.2.3'");
  });

  it("drops invalid params and clamps days", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, `/admin/analytics/dau?days=999&${INVALID_FILTERS}`);
    expect(sql).toContain("toDate(timestamp) AS day");
    expect(sql).toContain("INTERVAL '90' DAY");
    expectNoRowFilters(sql);
  });
});

describe("GET /admin/analytics/mau", () => {
  beforeEach(async () => { await clearAuth(); mockCfSql([{ devices: 16 }]); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("returns devices count under mau key", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/mau", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json<{ mau: number; days: number }>();
    // WHY `days` is echoed: the Analytics page uses it to tell a server that follows
    // the chosen range from an older one that always answers with 30 days.
    expect(body).toEqual({ mau: 16, days: 30 });
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("count(DISTINCT blob2) AS devices");
    expectNoRowFilters(sql);
  });

  it("applies platform, version but not tz_offset", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(
      token,
      "/admin/analytics/mau?platform=desktop&version=1.0&tz_offset=60"
    );
    expect(sql).toContain("INTERVAL '30' DAY");
    expect(sql).toContain("AND blob4 = 'desktop'");
    expect(sql).toContain("AND blob3 = '1.0'");
    expect(sql).not.toContain("MINUTE");
  });

  it("drops invalid params", async () => {
    const token = await seedAdmin();
    expectNoRowFilters(await sqlFor(token, `/admin/analytics/mau?${INVALID_FILTERS}`));
  });

  // The page's 7/30/90-day range drives this count (Destin, 2026-11-09).
  it("follows ?days and echoes it, clamped to 1..90", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/mau?days=7", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(await res.json()).toEqual({ mau: 16, days: 7 });
    expect((globalThis.fetch as any).mock.calls[0][1].body as string).toContain("INTERVAL '7' DAY");
    expect(await sqlFor(token, "/admin/analytics/mau?days=9999")).toContain("INTERVAL '90' DAY");
    expect(await sqlFor(token, "/admin/analytics/mau?days=1;DROP")).toContain("INTERVAL '30' DAY");
  });
});

describe("GET /admin/analytics/versions", () => {
  beforeEach(async () => { await clearAuth(); mockCfSql([{ version: "1.3.0", devices: 5 }]); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("returns devices column", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/versions", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("count(DISTINCT blob2) AS devices");
    expect(sql).toContain("blob3 AS version");
    // Default stays the original rolling 24h.
    expect(sql).toContain("INTERVAL '1' DAY");
    expectNoRowFilters(sql);
  });

  it("applies days, platform but not version", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(
      token,
      "/admin/analytics/versions?days=7&platform=android&version=1.0"
    );
    expect(sql).toContain("INTERVAL '7' DAY");
    expect(sql).toContain("AND (blob4 = 'android' OR blob5 = '')");
    expect(withoutCleanup(sql)).not.toContain("AND blob3 = '");
  });

  it("clamps days and drops invalid params", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, `/admin/analytics/versions?days=999&${INVALID_FILTERS}`);
    expect(sql).toContain("INTERVAL '90' DAY");
    expectNoRowFilters(sql);
  });
});

describe("GET /admin/analytics/platforms", () => {
  beforeEach(async () => { await clearAuth(); mockCfSql([{ platform: "desktop", devices: 11 }]); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("returns devices column", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/platforms", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("count(DISTINCT blob2) AS devices");
    // A check-in with no OS is a phone, even one that said "desktop" (1.3.1–1.3.3).
    expect(sql).toContain("if(blob4 = 'android' OR blob5 = '', 'android', 'desktop') AS platform");
    expectNoRowFilters(sql);
  });

  it("applies version but not platform", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(
      token,
      "/admin/analytics/platforms?version=1.0&platform=android"
    );
    expect(sql).toContain("AND blob3 = '1.0'");
    expect(sql).not.toContain("AND blob4 =");
  expect(sql).not.toContain("AND (blob4");
  });

  it("drops invalid params", async () => {
    const token = await seedAdmin();
    expectNoRowFilters(await sqlFor(token, `/admin/analytics/platforms?${INVALID_FILTERS}`));
  });
});

describe("GET /admin/analytics/countries", () => {
  beforeEach(async () => { await clearAuth(); mockCfSql([{ country: "US", devices: 15 }]); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("returns devices column", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/countries", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("count(DISTINCT blob2) AS devices");
    expect(sql).toContain("blob6 AS country");
    expect(sql).toContain("LIMIT 20");
  });

  // Privacy policy (2026-09-13): geography is never combined with other dimensions.
  it("ignores every user dimension filter", async () => {
    const token = await seedAdmin();
    const plain = await sqlFor(token, "/admin/analytics/countries");
    // A time window is not another dimension: ?days narrows the span and nothing else.
    expect(plain).toContain("INTERVAL '30' DAY");
    const week = await sqlFor(token, "/admin/analytics/countries?days=7");
    expect(week).toBe(plain.replace("INTERVAL '30' DAY", "INTERVAL '7' DAY"));
    expect(await sqlFor(token, "/admin/analytics/countries?days=7 OR 1=1")).toBe(plain);
    const filtered = await sqlFor(
      token,
      "/admin/analytics/countries?platform=android&version=1.0&tz_offset=60"
    );
    expect(filtered).toBe(plain);
  });
});

describe("GET /admin/analytics/regions", () => {
  beforeEach(async () => {
    await clearAuth();
    mockCfSql([
      { region: "US-CA", devices: 5 },
      { region: "US-TX", devices: 3 },
    ]);
  });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("returns top regions for an admin", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/regions", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json<Array<{ region: string; devices: number }>>();
    expect(body).toEqual([
      { region: "US-CA", devices: 5 },
      { region: "US-TX", devices: 3 },
    ]);
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("blob7 AS region");
    expect(sql).toContain("LIMIT 20");
  });

  it("returns 401 without auth", async () => {
    const res = await SELF.fetch("https://test.local/admin/analytics/regions");
    expect(res.status).toBe(401);
  });

  // Privacy policy (2026-09-13): geography is never combined with other dimensions.
  it("ignores every user dimension filter", async () => {
    const token = await seedAdmin();
    const plain = await sqlFor(token, "/admin/analytics/regions");
    // A time window is not another dimension: ?days narrows the span and nothing else.
    expect(plain).toContain("INTERVAL '30' DAY");
    const week = await sqlFor(token, "/admin/analytics/regions?days=7");
    expect(week).toBe(plain.replace("INTERVAL '30' DAY", "INTERVAL '7' DAY"));
    expect(await sqlFor(token, "/admin/analytics/regions?days=7 OR 1=1")).toBe(plain);
    const filtered = await sqlFor(
      token,
      "/admin/analytics/regions?platform=android&version=1.0&tz_offset=60"
    );
    expect(filtered).toBe(plain);
  });
});

describe("GET /admin/analytics/installs (derived from first-seen)", () => {
  beforeEach(async () => {
    await clearAuth();
    mockCfSql([{ day: "2026-05-15", installs: 7 }]);
  });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("returns derived first-seen counts for an admin", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/installs?days=7", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json<Array<{ day: string; installs: number }>>();
    expect(body).toEqual([{ day: "2026-05-15", installs: 7 }]);
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("MIN(timestamp) AS first_seen");
    expect(sql).toContain("INTERVAL '7' DAY");
    expectNoRowFilters(sql);
  });

  it("applies tz_offset and platform but no version-based filters", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(
      token,
      "/admin/analytics/installs?tz_offset=60&platform=desktop&version=1.0"
    );
    expect(sql).toContain("MIN((timestamp + INTERVAL '60' MINUTE)) AS first_seen");
    expect(sql).toContain("toDate(toStartOfDay(first_seen)) AS day");
    expect(sql).toContain("AND blob4 = 'desktop'");
    expect(withoutCleanup(sql)).not.toContain("blob3");
    expect(sql).not.toContain("NOT LIKE");
  });

  it("drops invalid params", async () => {
    const token = await seedAdmin();
    expectNoRowFilters(await sqlFor(token, `/admin/analytics/installs?${INVALID_FILTERS}`));
  });
});

describe("GET /admin/analytics/active-by-version", () => {
  const rows = [
    { day: "2026-09-12", version: "1.4.0", devices: 4 },
    { day: "2026-09-12", version: "1.3.9", devices: 2 },
  ];
  beforeEach(async () => { await clearAuth(); mockCfSql(rows); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("returns 401 without auth", async () => {
    const res = await SELF.fetch("https://test.local/admin/analytics/active-by-version");
    expect(res.status).toBe(401);
  });

  it("returns rows as-is with the day × version grouping", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/active-by-version", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(rows);
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain(
      "SELECT toDate(timestamp) AS day, blob3 AS version, count(DISTINCT blob2) AS devices"
    );
    expect(sql).toContain("INTERVAL '30' DAY");
    expect(sql).toContain("GROUP BY day, version ORDER BY day");
    expect(sql).toContain("toDateTime('2026-05-15T00:00:00Z')");
    expect(sql).toContain(`AND blob2 NOT IN ('${"a".repeat(64)}')`);
    expectNoRowFilters(sql);
  });

  it("applies tz_offset, platform but not version", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(
      token,
      "/admin/analytics/active-by-version?days=14&tz_offset=120&platform=android&version=1.0"
    );
    expect(sql).toContain("toDate((timestamp + INTERVAL '120' MINUTE)) AS day");
    expect(sql).toContain("INTERVAL '15' DAY");
    expect(sql).toContain("AND (blob4 = 'android' OR blob5 = '')");
    expect(withoutCleanup(sql)).not.toContain("AND blob3 = '");
  });

  it("drops invalid params and clamps days", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(
      token,
      `/admin/analytics/active-by-version?days=999&${INVALID_FILTERS}`
    );
    expect(sql).toContain("INTERVAL '90' DAY");
    expectNoRowFilters(sql);
  });
});

describe("GET /admin/analytics/weekly", () => {
  const rows = [{ week: "2026-09-07", devices: 12 }];
  beforeEach(async () => { await clearAuth(); mockCfSql(rows); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("returns 401 without auth", async () => {
    const res = await SELF.fetch("https://test.local/admin/analytics/weekly");
    expect(res.status).toBe(401);
  });

  it("defaults to 12 weeks, capped at the 90-day window", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/weekly", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(rows);
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("SELECT toStartOfWeek(timestamp) AS week, count(DISTINCT blob2) AS devices");
    expect(sql).toContain("INTERVAL '90' DAY");
    expect(sql).toContain("GROUP BY week ORDER BY week");
    expect(sql).toContain(`AND blob2 NOT IN ('${"a".repeat(64)}')`);
    expectNoRowFilters(sql);
  });

  it("applies weeks, tz_offset, platform, version", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(
      token,
      "/admin/analytics/weekly?weeks=2&tz_offset=-60&platform=desktop&version=1.4.0"
    );
    expect(sql).toContain("toStartOfWeek((timestamp - INTERVAL '60' MINUTE)) AS week");
    expect(sql).toContain("INTERVAL '21' DAY");
    expect(sql).toContain("AND blob4 = 'desktop'");
    expect(sql).toContain("AND blob3 = '1.4.0'");
  });

  it("clamps weeks and drops invalid params", async () => {
    const token = await seedAdmin();
    const high = await sqlFor(token, `/admin/analytics/weekly?weeks=999&${INVALID_FILTERS}`);
    expect(high).toContain("INTERVAL '90' DAY");
    expectNoRowFilters(high);
    const low = await sqlFor(token, "/admin/analytics/weekly?weeks=-5");
    expect(low).toContain("INTERVAL '14' DAY");
    const junk = await sqlFor(token, "/admin/analytics/weekly?weeks=abc");
    expect(junk).toContain("INTERVAL '90' DAY");
  });
});

describe("GET /admin/analytics/retention", () => {
  const rows = [{ cohort: "2026-08-31", devices: 10, d1: 6, d7: 4, d14: 3, d30: 0 }];
  beforeEach(async () => { await clearAuth(); mockCfSql(rows); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("returns 401 without auth", async () => {
    const res = await SELF.fetch("https://test.local/admin/analytics/retention");
    expect(res.status).toBe(401);
  });

  it("returns cohort rows over an 8-week default window", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/retention", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(rows);
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("SELECT toStartOfWeek(first_seen) AS cohort, count() AS devices");
    const since = "toUnixTimestamp(last_seen) - toUnixTimestamp(toStartOfDay(first_seen))";
    expect(sql).toContain(`countIf(${since} >= 86400) AS d1`);
    expect(sql).toContain(`countIf(${since} >= 604800) AS d7`);
    expect(sql).toContain(`countIf(${since} >= 1209600) AS d14`);
    expect(sql).toContain(`countIf(${since} >= 2592000) AS d30`);
    expect(sql).toContain("MIN(timestamp) AS first_seen, MAX(timestamp) AS last_seen");
    expect(sql).toContain("INTERVAL '56' DAY");
    expect(sql).toContain("GROUP BY cohort ORDER BY cohort");
    expect(sql).toContain(`AND blob2 NOT IN ('${"a".repeat(64)}')`);
    // Privacy: blob2 only appears inside the per-device subquery.
    expect(sql.slice(0, sql.indexOf("FROM ("))).not.toContain("blob2");
    expectNoRowFilters(sql);
  });

  it("applies weeks, tz_offset and platform but not version", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(
      token,
      "/admin/analytics/retention?weeks=4&tz_offset=120&platform=desktop&version=1.0"
    );
    expect(sql).toContain(
      "MIN((timestamp + INTERVAL '120' MINUTE)) AS first_seen, MAX((timestamp + INTERVAL '120' MINUTE)) AS last_seen"
    );
    expect(sql).toContain("INTERVAL '28' DAY");
    expect(sql).toContain("AND blob4 = 'desktop'");
    expect(withoutCleanup(sql)).not.toContain("blob3");
    expect(sql).not.toContain("NOT LIKE");
  });

  it("clamps weeks and drops invalid params", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, `/admin/analytics/retention?weeks=999&${INVALID_FILTERS}`);
    expect(sql).toContain("INTERVAL '84' DAY");
    expectNoRowFilters(sql);
  });
});

describe("analytics dashboard additions: systems, setup steps, exclusions, lapsed devices, history", () => {
  beforeEach(async () => { await clearAuth(); mockCfSql([]); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("splits by the four systems, with an empty OS counted as Android", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/os");
    expect(sql).toContain("if(blob4 = 'android' OR blob5 = '', 'android', blob5) AS os");
    expect(sql).toContain("blob8 != 'team'");
  });

  it("counts setup steps per device from milestone events only", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/milestones?platform=win");
    expect(sql).toContain("blob1 = 'milestone'");
    expect(sql).toContain("count(DISTINCT blob2)");
    expect(sql).toContain("AND blob4 = 'desktop' AND blob5 = 'win'");
  });

  it("groups setup steps by week when asked", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/milestones?weekly=1");
    expect(sql).toContain("toStartOfWeek(timestamp) AS week");
    expect(sql).toContain("GROUP BY week, milestone");
    expect(await sqlFor(token, "/admin/analytics/milestones?weekly=1&tz_offset=-420")).toContain("toStartOfWeek((timestamp - INTERVAL '420' MINUTE)) AS week");
  });

  it("caps new devices short of the 90-day edge", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/installs?days=90");
    expect(sql).toContain("INTERVAL '83' DAY");
  });

  it("My devices includes team devices again", async () => {
    const token = await seedAdmin();
    expect(await sqlFor(token, "/admin/analytics/dau")).toContain("blob8 != 'team'");
    expect(await sqlFor(token, "/admin/analytics/dau?include_admins=1")).not.toContain("blob8");
  });

  it("reports one count per server rule: your devices and the cleanup list", async () => {
    const token = await seedAdmin();
    mockCfSql([{ devices: 3 }]);
    const res = await SELF.fetch("https://test.local/admin/analytics/excluded?days=7", { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ myDevices: 3, cleanedUp: 3, days: 7 });
    const [mine, cleaned] = (globalThis.fetch as any).mock.calls.map((c: any[]) => c[1].body as string);
    expect(mine).toContain(`AND (blob8 = 'team' OR blob2 IN ('${"a".repeat(64)}'))`);
    expect(mine).toContain("INTERVAL '7' DAY");
    // Cleaned-up devices are counted outside your own devices, so none is counted twice.
    expect(cleaned).toContain("AND (blob3 IN ('1.2.4-releasetest'");
    expect(cleaned).toContain("AND blob8 != 'team'");
  });

  it("counts devices not seen for 14 days as stopped", async () => {
    const token = await seedAdmin();
    mockCfSql([{ stopped: 4, seen: 10 }]);
    const res = await SELF.fetch("https://test.local/admin/analytics/lapsed", { headers: { Authorization: `Bearer ${token}` } });
    const body = await res.json() as any;
    expect(body.stopped).toBe(4);
    const sql = (globalThis.fetch as any).mock.calls[0][1].body as string;
    expect(sql).toContain("INTERVAL '14' DAY");
  });

  it("saves finished days' totals nightly and serves them as history", async () => {
    const { saveDailyTotals } = await import("../src/admin/daily-totals");
    await env.DB.prepare("DELETE FROM app_daily_totals").run();
    mockCfSql([
      { day: "2026-10-29", platform: "desktop", devices: 7 },
      { day: "2026-10-29", platform: "android", devices: 2 },
      { day: "2026-10-31", platform: "desktop", devices: 99 }, // today: unfinished, not saved
    ]);
    const saved = await saveDailyTotals(env as any, new Date("2026-10-31T06:17:00Z"));
    expect(saved).toBe(2);
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/history", { headers: { Authorization: `Bearer ${token}` } });
    const rows = await res.json() as any[];
    expect(rows.map((r) => [r.day, r.platform, r.active])).toEqual([["2026-10-29", "android", 2], ["2026-10-29", "desktop", 7]]);
  });

  it("nightly totals count with your devices and the cleanup list left out", async () => {
    const { saveDailyTotals } = await import("../src/admin/daily-totals");
    mockCfSql([]);
    await saveDailyTotals(env as any, new Date("2026-12-20T06:17:00Z"));
    const sqls = (globalThis.fetch as any).mock.calls.map((c: any[]) => c[1].body as string);
    expect(sqls).toHaveLength(2);
    for (const sql of sqls) {
      expect(sql).toContain(CLEANUP);
      expect(sql).toContain("blob8 != 'team'");
    }
  });

  it("re-saves an old day saved under older counting rules, and keeps one saved since", async () => {
    const { saveDailyTotals, RULES_CHANGED } = await import("../src/admin/daily-totals");
    await env.DB.prepare("DELETE FROM app_daily_totals").run();
    const before = RULES_CHANGED - 86400, after = RULES_CHANGED + 86400;
    const ins = "INSERT INTO app_daily_totals(day,platform,active,new_devices,saved_at) VALUES(?,?,?,?,?)";
    await env.DB.batch([
      env.DB.prepare(ins).bind("2026-11-03", "desktop", 5, 3, before), // old rules: recomputed
      env.DB.prepare(ins).bind("2026-11-04", "desktop", 4, 1, before), // old rules, nothing left now: zeroed
      env.DB.prepare(ins).bind("2026-11-05", "desktop", 9, 9, after),  // already under new rules: kept
    ]);
    mockCfSql([
      { day: "2026-11-03", platform: "desktop", devices: 3 },
      { day: "2026-11-05", platform: "desktop", devices: 1 },
    ]);
    await saveDailyTotals(env as any, new Date("2026-12-20T06:17:00Z"));
    const rows = (await env.DB.prepare("SELECT day, active, new_devices FROM app_daily_totals ORDER BY day").all<any>()).results;
    expect(rows.map((r: any) => [r.day, r.active, r.new_devices])).toEqual([
      ["2026-11-03", 3, 3],
      ["2026-11-04", 0, 0],
      ["2026-11-05", 9, 9],
    ]);
  });

  it("an empty answer from Analytics Engine never wipes saved history", async () => {
    const { saveDailyTotals, RULES_CHANGED } = await import("../src/admin/daily-totals");
    await env.DB.prepare("DELETE FROM app_daily_totals").run();
    await env.DB.prepare("INSERT INTO app_daily_totals(day,platform,active,new_devices,saved_at) VALUES(?,?,?,?,?)")
      .bind("2026-11-03", "desktop", 5, 3, RULES_CHANGED - 86400).run();
    mockCfSql([]);
    await saveDailyTotals(env as any, new Date("2026-12-20T06:17:00Z"));
    const row = await env.DB.prepare("SELECT active FROM app_daily_totals WHERE day = '2026-11-03'").first<any>();
    expect(row.active).toBe(5);
  });
});

// The dashboard's "click a day" panel (Destin, 2026-11-08).
describe("GET /admin/analytics/day", () => {
  beforeEach(async () => { await clearAuth(); mockCfSql([{ devices: 2 }]); });
  afterEach(() => { globalThis.fetch = origFetch; });

  function allSql(): string[] {
    return (globalThis.fetch as any).mock.calls.map((c: any[]) => c[1].body as string);
  }

  it("returns 401 without auth", async () => {
    const res = await SELF.fetch("https://test.local/admin/analytics/day?date=2026-11-05");
    expect(res.status).toBe(401);
  });

  it("refuses a date that is not a real YYYY-MM-DD, without querying", async () => {
    const token = await seedAdmin();
    for (const bad of ["", "2026-02-30", "2026-11-05'--", "11/05/2026"]) {
      const res = await SELF.fetch(`https://test.local/admin/analytics/day?date=${encodeURIComponent(bad)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status, bad).toBe(400);
    }
    expect((globalThis.fetch as any).mock.calls.length).toBe(0);
  });

  it("bounds every query to that local day and returns totals plus the breakdown", async () => {
    const token = await seedAdmin();
    const res = await SELF.fetch("https://test.local/admin/analytics/day?date=2026-11-05&tz_offset=-420", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.date).toBe("2026-11-05");
    expect(body.active).toBe(2);
    expect(body.newDevices).toBe(2);
    expect(Array.isArray(body.breakdown)).toBe(true);
    const sqls = allSql();
    expect(sqls.length).toBe(9);
    expect(Array.isArray(body.newBySystem)).toBe(true);
    expect(Array.isArray(body.milestones)).toBe(true);
    // The setup-steps query reads milestone events; every other one reads check-ins only.
    const steps = sqls.filter((s) => s.includes("blob1 = 'milestone'"));
    expect(steps.length).toBe(1);
    expect(steps[0]).toContain("count(DISTINCT blob2) AS devices");
    for (const sql of sqls) {
      // Every part of the day — totals, new devices, setup steps — follows the counting rules.
      expect(sql).toContain(CLEANUP);
      expect(sql).toContain("toDateTime('2026-11-05 00:00:00')");
      expect(sql).toContain("toDateTime('2026-11-06 00:00:00')");
      expect(sql).toContain("(timestamp - INTERVAL '420' MINUTE)");
      if (sql !== steps[0]) expect(sql).toContain("blob1 = 'heartbeat'");
      expect(sql).toContain(`blob2 NOT IN ('${"a".repeat(64)}')`);
    }
    const breakdown = sqls.find((s) => s.includes("GROUP BY version, os, country, region"))!;
    expect(breakdown).toContain("count(DISTINCT blob2) AS devices");
    expect(breakdown).not.toMatch(/SELECT[^]*\bblob2 AS/);
  });

  it("applies platform, version to the day, but not to new devices", async () => {
    const token = await seedAdmin();
    await SELF.fetch("https://test.local/admin/analytics/day?date=2026-11-05&platform=mac&version=1.3.1", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const sqls = allSql();
    // First-seen and setup-step queries ignore version/test-build filters, like /installs and /milestones.
    const fresh = sqls.filter((s) => s.includes("first_seen") || s.includes("blob1 = 'milestone'"));
    expect(fresh.length).toBe(3);
    for (const sql of sqls) expect(sql).toContain("AND blob4 = 'desktop' AND blob5 = 'mac'");
    for (const sql of sqls.filter((s) => !fresh.includes(s))) {
      expect(sql).toContain("AND blob3 = '1.3.1'");
    }
    for (const sql of fresh) {
      expect(sql).not.toContain("blob3 = '1.3.1'");
      expect(sql).not.toContain("NOT LIKE");
    }
  });

  it("drops invalid filters", async () => {
    const token = await seedAdmin();
    await SELF.fetch(`https://test.local/admin/analytics/day?date=2026-11-05&${INVALID_FILTERS}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    for (const sql of allSql()) expectNoRowFilters(sql);
  });
});

describe("since_version and by=os (Destin, 2026-12-21: only 1.3.6+)", () => {
  // Answers the "which versions exist" question with a list; every other query with [].
  function mockVersionsThenRows() {
    globalThis.fetch = vi.fn(async (_url: string, init: any) => {
      const sql = String(init?.body ?? "");
      const data = sql.includes("SELECT blob3 AS version")
        ? [{ version: "1.3.4" }, { version: "1.3.5" }, { version: "1.3.6" }, { version: "1.3.10" }, { version: "1.3.6-beta.1" }]
        : [];
      return new Response(JSON.stringify({ meta: [], data }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as any;
  }
  beforeEach(async () => { await clearAuth(); mockVersionsThenRows(); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("counts setup steps only from releases at or above the floor", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/milestones?since_version=1.3.6");
    expect(sql).toContain("AND blob3 IN ('1.3.10','1.3.6')");
    expect(sql).toContain("blob1 = 'milestone'");
  });

  it("splits setup steps by system when asked", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/milestones?by=os");
    expect(sql).toContain("if(blob4 = 'android' OR blob5 = '', 'android', blob5) AS os");
    expect(sql).toContain("GROUP BY os, milestone");
  });

  it("keeps only devices new on the floor release in retention", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/retention?since_version=1.3.6");
    expect(sql).toContain("count() AS checkins, countIf(blob3 IN ('1.3.10','1.3.6')) AS on_floor");
    expect(sql).toContain("AND on_floor = checkins");
    // Privacy: blob2 still only inside the per-device subquery.
    expect(sql.slice(0, sql.indexOf("FROM ("))).not.toContain("blob2");
  });

  it("ignores a malformed floor and asks no extra question", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, `/admin/analytics/milestones?since_version=${encodeURIComponent("1.3.6';DROP")}`);
    expect(sql).not.toContain("DROP");
    expect(withoutCleanup(sql)).not.toContain("blob3 IN");
    expect((globalThis.fetch as any).mock.calls.length).toBe(1);
  });

  it("counts nothing when no release at or above the floor exists yet", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/milestones?since_version=9.0.0");
    expect(sql).toContain("AND blob3 IN ('0.0.0-none')");
  });

  it("combines the floor with by=os and weekly", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/milestones?since_version=1.3.6&by=os&weekly=1");
    expect(sql).toContain("GROUP BY week, os, milestone");
    expect(sql).toContain("AND blob3 IN ('1.3.10','1.3.6')");
  });
});

describe("milestones by day (card #366)", () => {
  beforeEach(async () => { await clearAuth(); mockCfSql([]); });
  afterEach(() => { globalThis.fetch = origFetch; });

  it("groups setup steps by local day when asked, like /installs", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/milestones?daily=1&days=30");
    expect(sql).toContain("toDate(toStartOfDay(timestamp)) AS day");
    expect(sql).toContain("GROUP BY day, milestone");
    expect(await sqlFor(token, "/admin/analytics/milestones?daily=1&tz_offset=-420")).toContain("toDate(toStartOfDay((timestamp - INTERVAL '420' MINUTE))) AS day");
  });

  it("daily wins over weekly", async () => {
    const token = await seedAdmin();
    const sql = await sqlFor(token, "/admin/analytics/milestones?daily=1&weekly=1");
    expect(sql).not.toContain("AS week");
  });
});
