// SQL fragment helpers for admin analytics queries. Every helper returns
// strings that are safe to interpolate into a SQL query because it strictly
// sanitizes the values it pulls from env vars or request query params.
//
// Why strings, not parameterized queries: Cloudflare's AE SQL endpoint
// takes raw text/plain SQL; there's no parameter binding API.
//
// Contract for the query-param helpers: invalid input never errors and never
// reaches the SQL as raw text — the clause is simply omitted (or, for the
// timestamp expression, falls back to plain `timestamp`).
import type { Env } from "../types";

// ─── What the owner's numbers count: three rules ─────────────────────────────
// Destin, 2026-12-13: "simplify the logic for what we include/exclude". Every
// exclusion is one of three rules, each kept in ONE place:
//   1. A test copy never sends. Decided in the app (`analyticsSuppression` in
//      youcoded desktop/src/main/analytics-service.ts); nothing to filter here.
//   2. Your devices send, marked as yours: myDevicesClause(). The team mark the
//      app sets (blob8) plus the hand-kept KNOWN_DEV_DEVICES list. The dashboard's
//      one switch, "Include my devices" (include_admins=1), lets them back in.
//   3. Old mistakes are cleaned up: cleanupClause(). A fixed, dated list of
//      check-ins sent before rule 1 caught them. Always on; no switch reaches it.
// countedClause() is 2 + 3; every admin query that counts devices uses it.
// (The old "Hide test builds" and "Hide one-day devices" switches were removed:
// rule 1 and rule 3 replace the first; the second hid real one-time users.)

// The hand-kept list of the owner's device hashes, as quoted SQL literals.
// Each comma-separated token is scanned for exactly one run of 64 consecutive
// hex characters — the first such run is the hash. Any surrounding injection
// characters (apostrophes, semicolons, SQL keywords) are non-hex and thus
// not captured. Tokens with no 64-hex run are dropped.
function knownDevHashes(env: Env): string[] {
  const raw = env.KNOWN_DEV_DEVICES ?? "";
  if (!raw) return [];
  // Match the first run of exactly 64 hex chars from each comma-separated token.
  // The negative lookahead/lookbehind prevent matching a substring of a longer
  // hex run (e.g. 128-char token should not produce a truncated hash).
  const EXACT_64_HEX = /(?<![a-f0-9])([a-f0-9]{64})(?![a-f0-9])/i;
  const hashes = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((token) => {
      const captured = token.match(EXACT_64_HEX)?.[1];
      return captured ? captured.toLowerCase() : null;
    })
    .filter((h): h is string => h !== null)
    .map((h) => `'${h}'`);
  return hashes;
}

// RULE 2. Leaves out the owner's and contributors' devices: anything the app
// marked as a team device (blob8, analytics deck D-2, 2026-10-31) plus the
// hand-kept hash list. Returns "" only when the owner asked to include them.
export function myDevicesClause(env: Env, includeMine: boolean): string {
  if (includeMine) return "";
  const hashes = knownDevHashes(env);
  const team = "AND blob8 != 'team'";
  return hashes.length ? `${team} AND blob2 NOT IN (${hashes.join(",")})` : team;
}

// The rows rule 2 leaves out, as one condition — used only to COUNT them
// (/excluded), never to return them.
export function myDevicesRows(env: Env): string {
  const hashes = knownDevHashes(env);
  return hashes.length ? `(blob8 = 'team' OR blob2 IN (${hashes.join(",")}))` : "blob8 = 'team'";
}

// ── RULE 3: the cleanup list ──
// Historical packaged smoke tests reported ordinary beta versions before the
// client learned to suppress analytics. Keep this user-approved list exact:
// broad prerelease patterns would erase other real beta users too.
const HISTORICAL_CI_VERSIONS = [
  "1.2.4-releasetest",
  "1.3.0-beta",
  "1.3.0-beta.71",
  "1.3.0-beta.73",
  "1.3.0-beta.74",
  "1.3.0-beta.77",
  "1.3.0-beta.78",
  "1.3.0-beta.79",
  "1.3.0-beta.81",
  "1.3.0-beta.84",
  "1.3.0-beta.85",
  "1.3.0-beta.86",
] as const;

// Version names only test builds carry. The app now refuses to send from them
// (rule 1; -test since 2026-12-13); these remove what older builds sent (e.g. 1.3.0-dev, 1.3.3-test.1).
const TEST_BUILD_PATTERNS = ["%-releasetest", "%-dev", "%-dev.%", "%-test", "%-test.%"] as const;

// Automated machines that installed the REAL release and counted as new users: the
// release walk-through on GitHub's Windows and Mac machines (before rule 1 knew about
// CI machines), and Microsoft's winget validation, which installs each submitted
// version on a fresh Windows machine. Times are UTC, a few minutes wide, from the run
// logs or the winget pull request's validation run. WHY a time window and not
// the device: a runner's device id cannot be recovered afterwards. A runner is a
// fresh machine, so dropping its rows removes it entirely; a real user on the same
// version and system inside the same few minutes would drop too (accepted).
// Adding a run is one line.
interface RunnerWindow { from: string; to: string; version: string; systems: readonly ("win" | "mac")[]; why: string }
const RUNNER_WINDOWS: readonly RunnerWindow[] = [
  { from: "2026-11-03 03:44:00", to: "2026-11-03 03:50:00", version: "1.3.3", systems: ["win", "mac"], why: "release walk-through run 41573958801" },
  { from: "2026-12-13 10:55:00", to: "2026-12-13 10:59:00", version: "1.3.4", systems: ["win", "mac"], why: "release walk-through run 49100838845" },
  { from: "2026-12-13 11:56:00", to: "2026-12-13 12:05:00", version: "1.3.4", systems: ["win", "mac"], why: "release walk-through runs 49106506219, 49106847911" },
  // Validation ran 03:41–04:46; the one new 1.3.5 device checked in once, 03:50–03:53,
  // with no website download click that day (Destin, 2026-12-14: "clean it up").
  { from: "2026-12-14 03:48:00", to: "2026-12-14 03:56:00", version: "1.3.5", systems: ["win"], why: "winget validation of microsoft/winget-pkgs#505873" },
];

// One row is a cleanup row when any part of the list matches it.
// Constant text: nothing from a request reaches it.
function cleanupRows(): string {
  const ci = `blob3 IN (${HISTORICAL_CI_VERSIONS.map((v) => `'${v}'`).join(",")})`;
  const testBuilds = TEST_BUILD_PATTERNS.map((p) => `blob3 LIKE '${p}'`).join(" OR ");
  const runners = RUNNER_WINDOWS.map((w) =>
    `(blob4 = 'desktop' AND blob5 IN (${w.systems.map((o) => `'${o}'`).join(",")}) AND blob3 = '${w.version}' AND timestamp >= toDateTime('${w.from}') AND timestamp < toDateTime('${w.to}'))`
  ).join(" OR ");
  return `(${ci} OR ${testBuilds} OR ${runners})`;
}

// RULE 3, applied everywhere, including "first seen" (new devices, retention).
// WHY one clause everywhere (Destin, 2026-12-13: one place per rule) although a
// version filter can move a device's first day (see /installs). Where that can
// touch a real person, and why it is accepted:
// - the historical CI list includes published betas (1.3.0-beta.86) that real
//   testers may have run; such a tester's first day moves to their next version.
//   Those builds are from September 2026, so their check-ins leave the 90-day
//   store within days of this change (2026-12-13).
// - a computer that once ran a -dev/-test build (owner, contributors) has its first
//   day moved to its first release day.
// - a real user on the same version and system inside a runner window (minutes).
export function cleanupClause(): string {
  return `AND NOT ${cleanupRows()}`;
}

// The rows rule 3 removes, to COUNT them (/excluded).
export function cleanupRowsClause(): string {
  return `AND ${cleanupRows()}`;
}

// Rules 2 + 3: what every device count uses.
export function countedClause(env: Env, includeMine: boolean): string {
  return `${myDevicesClause(env, includeMine)} ${cleanupClause()}`.trim();
}

// Returns "AND timestamp > toDateTime('<iso>')" or "" if cutover disabled.
// Extracts the first ISO-8601 date/datetime from the raw value — injection
// characters surrounding or appended to a valid date are non-ISO and thus
// not captured by the extraction regex.
export function cutoverClause(env: Env): string {
  const raw = env.CUTOVER_TIMESTAMP ?? "";
  if (!raw) return "";
  // Extract the first ISO-8601 date or datetime from the raw string.
  // Accepted forms: YYYY-MM-DD, YYYY-MM-DDTHH:MM:SSZ, etc.
  // Apostrophes, semicolons, SQL keywords, and "--" are not in the charset
  // [0-9T:\-Z.] so they break the match boundary automatically.
  const match = raw.match(
    /(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?)/
  );
  if (!match) return "";
  return `AND timestamp > toDateTime('${match[1]}')`;
}

// Returns the SQL expression for an event's LOCAL wall-clock time, so day and
// week buckets line up with the admin's calendar instead of UTC midnight.
// `tz_offset` is integer minutes where local = UTC + offset (e.g. 60 for CET,
// -300 for EST — the opposite sign of JS getTimezoneOffset()).
// WHY the strict shape: the count is interpolated into an INTERVAL literal, so
// only a bare 1-4 digit integer within ±840 (±14h, the real-world extremes)
// is accepted; the emitted digits come from the parsed number, not the input.
// 0 and anything invalid fall back to plain `timestamp` (identical to UTC SQL).
// AE requires the quoted count: INTERVAL '60' MINUTE.
export function localTimestampExpr(rawOffset: string | undefined): string {
  const raw = rawOffset ?? "";
  if (!/^-?\d{1,4}$/.test(raw)) return "timestamp";
  const minutes = Number(raw);
  if (!Number.isInteger(minutes) || minutes === 0 || minutes < -840 || minutes > 840) {
    return "timestamp";
  }
  return minutes > 0
    ? `(timestamp + INTERVAL '${minutes}' MINUTE)`
    : `(timestamp - INTERVAL '${Math.abs(minutes)}' MINUTE)`;
}

// WHY these expressions: a phone never fills the OS field — the pre-1.3.1
// Kotlin app sent "android" with it empty, and the app from the next release
// on sends "android" with it empty again — so an empty OS means a phone.
// CAVEAT (corrected 2026-11-02): phones on 1.3.1–1.3.3 ran the engine's Linux
// build and sent "desktop" with OS "linux"; nothing in those rows tells them
// apart from Linux computers, so they are counted as Linux.
export const PLATFORM_EXPR = "if(blob4 = 'android' OR blob5 = '', 'android', 'desktop')";
// Windows / Mac / Linux / Android, the same four the website's download buttons use.
export const OS_EXPR = "if(blob4 = 'android' OR blob5 = '', 'android', blob5)";

// Row filter for one platform: `desktop`, `android`, or one of the four
// systems `win`, `mac`, `linux` (Android counts as its own system). Anything
// else returns "". An allowlist (not a charset) because the set is closed.
export function platformClause(raw: string | undefined): string {
  if (raw === "android") return "AND (blob4 = 'android' OR blob5 = '')";
  if (raw === "desktop") return "AND blob4 = 'desktop' AND blob5 != ''";
  if (raw === "win" || raw === "mac" || raw === "linux") return `AND blob4 = 'desktop' AND blob5 = '${raw}'`;
  return "";
}

// Returns "AND blob3 = '<version>'" for a plausible version string, else "".
// The charset [0-9A-Za-z.+-] covers semver incl. prerelease/build suffixes
// (1.4.0-releasetest, 1.4.0+abc) and excludes quotes, spaces, semicolons and
// backslashes, so the value can't break out of the SQL string literal.
export function versionClause(raw: string | undefined): string {
  if (raw === undefined || !/^[0-9A-Za-z.+-]{1,64}$/.test(raw)) return "";
  return `AND blob3 = '${raw}'`;
}

// ── "From this version on" (since_version) ──
// WHY (Destin, 2026-12-21: "idc about 1.3.4 or 1.3.5 issues. only 1.3.6+"): the setup
// and came-back cards should count only apps from a given release onward, because
// older releases under-recorded setup. Analytics Engine can't compare versions as
// numbers ("1.3.10" sorts before "1.3.6" as text), so the route first asks which
// version names exist, picks the ones at or above the floor here, and filters on
// that exact list.

// The floor itself: plain X.Y.Z only. Anything else means "no floor".
export function parseVersionFloor(raw: string | undefined): [number, number, number] | null {
  const m = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/.exec(raw ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// The version names at or above the floor. A prerelease (1.3.6-beta.2) sits below
// its release, so only later cores' prereleases count — betas are testers, not the
// newcomers these cards are about. Names failing versionClause's charset are dropped,
// so nothing unsafe reaches the SQL text.
export function versionsAtLeast(names: readonly string[], floor: [number, number, number]): string[] {
  const out: string[] = [];
  for (const name of names) {
    if (!/^[0-9A-Za-z.+-]{1,64}$/.test(name)) continue;
    const m = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(name);
    if (!m) continue;
    const core = [Number(m[1]), Number(m[2]), Number(m[3])];
    let cmp = 0;
    for (let i = 0; i < 3 && cmp === 0; i++) cmp = (core[i] ?? 0) - floor[i]!;
    if (cmp > 0 || (cmp === 0 && !m[4])) out.push(name);
  }
  return out.sort();
}

// SQL list for an already-filtered set of names. An empty set becomes a list that
// matches no real version, so "nothing from 1.3.6 on yet" reads as zero, not as "all".
// WHY not ('') (review, 2026-12-21): a row with a blank version would match that.
export const NO_VERSION = "0.0.0-none";
export function versionListSql(names: readonly string[]): string {
  return names.length ? `(${names.map((n) => `'${n}'`).join(",")})` : `('${NO_VERSION}')`;
}
