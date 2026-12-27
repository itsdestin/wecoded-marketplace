import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { cors } from "hono/cors";
import type { Env, HonoEnv } from "./types";
import { authRoutes } from "./auth/routes";
import { accountRoutes } from "./auth/account";
import { installRoutes } from "./installs/routes";
import { ratingRoutes } from "./ratings/routes";
import { feedbackRoutes } from "./feedback/routes";
import { catalogRoutes } from "./catalog/routes";
import { themeRoutes } from "./themes/routes";
import { statsRoutes } from "./stats/routes";
import { reportRoutes } from "./reports/routes";
import { appRoutes } from "./app/routes";
import { socialRoutes } from "./social/routes";
import { gameRoutes } from "./games/routes";
import { syncRoutes } from "./sync/routes";
import { adminAnalyticsRoutes } from "./admin/analytics";
import { adminDashboardRoute } from "./admin/dashboard-route";
import { pruneExpired } from "./maintenance";
import { siteAnalyticsRoutes } from "./site-analytics/routes";
import { saveDailyTotals } from "./admin/daily-totals";
import { routePartykitRequest } from "partyserver";
import { securityRoutes } from "./security/routes";
import { isRoomCode, redeemTicket } from "./games/tickets";
import { checkAlarms, sendAlarms, type Alarm } from "./security/alarms";
import { meshHourly } from "./mesh/hourly";
import { handleMeshMeetRequest, handleMeshRelayRequest } from "./mesh/routes";

const app = new Hono<HonoEnv>();

// Allowlist of origins permitted to call the worker for AUTHENTICATED routes
// (writes — installs, ratings POST/DELETE, theme likes, reports, admin).
// Keep this tight — these are the only surfaces that should legitimately make
// authenticated calls to the marketplace API.
const ALLOWED_ORIGINS = [
  "https://youcoded.com",
  "app://youcoded",          // Electron packaged app
  "http://localhost:5173",     // desktop dev
  "http://localhost:5223",     // desktop dev (offset via YOUCODED_PORT_OFFSET=50)
  "http://localhost:9901",     // Android LocalBridgeServer
];

// CORS strategy:
//   PUBLIC READ endpoints (GET /stats, GET /ratings/:plugin_id) accept any
//   origin because the data is already public — Android's WebView loads React
//   from `file:///android_asset/web/index.html`, which sends `Origin: null`,
//   and that's not in (and shouldn't be in) the strict allowlist below.
//   Allowing `*` for these specific public-read endpoints fixes the "Couldn't
//   load reviews" error on Android without broadening write-endpoint CORS.
//
//   EVERYTHING ELSE keeps the strict origin allowlist. Writes are gated by
//   `requireAuth` (Bearer token) regardless of CORS, but the allowlist is a
//   defense-in-depth layer that prevents `null`-origin contexts (sandboxed
//   iframes, file:// pages, data: URLs) from even attempting writes.
const publicReadCors = cors({
  origin: "*",
  allowMethods: ["GET"],
  // If-None-Match/ETag are what make GET /catalog cheap: the client sends back the
  // version it holds and gets an empty 304 instead of several megabytes. A browser
  // cannot READ a response header it was not granted, so without exposeHeaders the
  // remote web UI and the workbench would re-download the whole catalog every hour.
  // (Desktop fetches from Electron's main process and Android from Kotlin — neither
  // is subject to CORS, so this is for browser clients only.)
  allowHeaders: ["Content-Type", "If-None-Match"],
  exposeHeaders: ["ETag"],
  credentials: false,
});

const strictCors = cors({
  origin: (origin) => (ALLOWED_ORIGINS.includes(origin ?? "") ? origin! : null),
  // PATCH/PUT added for the account endpoints (PATCH /auth/profile, PUT
  // /auth/handle) — without them the browser preflight fails and the renderer
  // can't call them under CORS (tests use SELF.fetch, which bypasses CORS).
  allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
  allowHeaders: ["Content-Type", "Authorization"],
  credentials: false,
});

// Path matcher for public-read endpoints. Tight: GET /stats exact, GET
// /ratings/<single-segment plugin_id>, GET /comments/<plugin_id> (one or two
// segments). Anything else falls through to strict.
function isPublicReadPath(path: string): boolean {
  if (path === "/stats") return true;
  if (path.startsWith("/ratings/")) {
    const rest = path.slice("/ratings/".length);
    return rest.length > 0 && !rest.includes("/");
  }
  // /comments/<plugin_id> OR /comments/<bundle>/<member> — a bundle member's id
  // carries a slash (spec §1.4). Two segments max; Android's WebView sends
  // `Origin: null`, so a miss here is a CORS block, not just a 404.
  if (path.startsWith("/comments/")) {
    const parts = path.slice("/comments/".length).split("/");
    return parts.length <= 2 && parts.every((p) => p.length > 0);
  }
  // The catalog itself, and one listing out of it. Same two-segment allowance as
  // /comments — a bundle member's id carries a slash.
  if (path === "/catalog") return true;
  if (path.startsWith("/catalog/")) {
    const parts = path.slice("/catalog/".length).split("/");
    return parts.length <= 2 && parts.every((p) => p.length > 0);
  }
  return false;
}

app.use("*", async (c, next) => {
  // Website ingestion has an intentionally separate, exact-origin CORS policy.
  // WHY it must run before strictCors: its public POSTs are not authenticated API writes.
  if (c.req.path === "/site-analytics/start" || c.req.path === "/site-analytics/update") {
    const origin = c.req.header("Origin");
    if (c.req.method === "OPTIONS") {
      const method = c.req.header("Access-Control-Request-Method");
      const requested = (c.req.header("Access-Control-Request-Headers") ?? "").toLowerCase().split(",").map((v) => v.trim()).filter(Boolean);
      if (origin !== "https://youcoded.ai" || method !== "POST" || requested.some((v) => v !== "content-type")) return c.text("", 403);
      return c.body(null, 204, { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin, Access-Control-Request-Method, Access-Control-Request-Headers" });
    }
    if (origin === "https://youcoded.ai") c.header("Access-Control-Allow-Origin", origin);
    return next();
  }
  // For OPTIONS preflight, the browser sets `Access-Control-Request-Method`
  // to the actual upcoming method. Honor that to dispatch correctly — without
  // it, a preflight for `GET /stats` arrives as `OPTIONS /stats` and the
  // method check below would route it to strictCors instead of publicReadCors.
  const requestedMethod = c.req.header("Access-Control-Request-Method") ?? c.req.method;
  if (requestedMethod === "GET" && isPublicReadPath(c.req.path)) {
    return publicReadCors(c, next);
  }
  return strictCors(c, next);
});

// Error handler: HTTPException responses (badRequest, forbidden, tooMany, etc.)
// keep their own status+body. Any other thrown Error becomes JSON 500 instead
// of Hono's default plain-text so admin-skill + dashboard callers can parse the
// message — and so the admin analytics SQL-API errors are debuggable in prod.
app.onError((err, c) => {
  // Website POST errors must be readable by the exact allowed browser origin too.
  const siteCors = (response: Response) => {
    if ((c.req.path === "/site-analytics/start" || c.req.path === "/site-analytics/update") && c.req.header("Origin") === "https://youcoded.ai") response.headers.set("Access-Control-Allow-Origin", "https://youcoded.ai");
    return response;
  };
  if (err instanceof HTTPException) return siteCors(err.getResponse());
  const message = err instanceof Error ? err.message : "internal error";
  // Full detail always goes to the server log.
  console.error("worker onError:", message);
  // WHY generic for everyone else: raw database/runtime messages can name tables,
  // columns or internal URLs. Only a signed-in caller on an /admin/ route (the
  // analytics skill debugging Analytics Engine SQL) still gets the real text.
  let userId: string | undefined;
  try { userId = c.get("userId"); } catch { /* not set */ }
  const detailOk = c.req.path.startsWith("/admin/") && Boolean(userId);
  return c.json({ ok: false, error: detailOk ? message : "internal error" }, 500);
});

app.get("/health", (c) => c.json({ ok: true }));
app.route("/", authRoutes);
app.route("/", accountRoutes);
app.route("/", installRoutes);
app.route("/", ratingRoutes);
app.route("/", themeRoutes);
app.route("/", statsRoutes);
app.route("/", reportRoutes);
app.route("/", feedbackRoutes);
app.route("/", catalogRoutes);
app.route("/", securityRoutes);
app.route("/", appRoutes);
app.route("/", socialRoutes);
app.route("/", gameRoutes);
app.route("/", syncRoutes);
app.route("/", adminAnalyticsRoutes);
app.route("/", adminDashboardRoute);
app.route("/", siteAnalyticsRoutes);

// Export the fetch handler plus a scheduled() handler for the daily maintenance
// cron. The export shape changes from `app` to `{ fetch, scheduled }`, but
// SELF.fetch (and Cloudflare's runtime) accept either shape, so HTTP routing is
// unchanged. Cron trigger is declared in wrangler.toml [triggers].
// Must match the hourly entry in wrangler.toml [triggers].
const HOURLY_ALARM_CRON = "41 * * * *";

/** True for any /parties/<name>/... path whose party segment names the Mesh relay binding, however it is spelled
 *  (case, underscores, percent-encoding), so no spelling slips past an exact-match check. */
function isMeshRelayParty(pathname: string): boolean {
  const parts = pathname.split("/");
  // Only a full /parties/<party>/<name> path is a lobby request partyserver would route; a bare party name falls through as before.
  if (!parts[3]) return false;
  const seg = parts[2] ?? "";
  let decoded = seg;
  try { decoded = decodeURIComponent(seg); } catch { /* keep the raw segment */ }
  return decoded.toLowerCase().replace(/[-_]/g, "") === "meshrelay";
}

export default {
  // WHY the games check runs BEFORE Hono: the CORS middleware above would try to
  // add headers to a WebSocket (101) response, which is immutable. The game
  // rooms (/parties/connectfour/<room>, /parties/chess/<room>) are matched here
  // first; anything else (including a non-matching /parties/... path) falls
  // through to the normal router untouched, so no existing route is affected.
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // WHY: a zone rate-limit rule only guards the custom domain, so the Mesh answers on that one host and nowhere else
    // (not on *.workers.dev), before anything is read or counted. Unset (tests, a local server): any host.
    const url = new URL(req.url);
    if (env.MESH_HOST && url.pathname.startsWith("/mesh/") && url.hostname !== env.MESH_HOST) return new Response("404 Not Found", { status: 404 });
    if (new URL(req.url).pathname.startsWith("/parties/")) {
      // WHY: partyserver auto-exposes EVERY Durable Object binding under its kebab-case name, so the Mesh relay
      // binding is reachable as /parties/mesh-relay/<name> whatever MESH_RELAY_ENABLED says (review finding 1).
      // Today the games ticket check stops it; this refuses it explicitly so loosening that check can never expose
      // the relay. The answer is what an unknown party answered before the binding existed (400 "Invalid request").
      if (isMeshRelayParty(new URL(req.url).pathname)) return new Response("Invalid request", { status: 400 });
      const res = await routePartykitRequest(req, env as unknown as Cloudflare.Env, {
        // WHY here: sign-in is checked BEFORE the request reaches (or wakes) a room.
        // Browsers cannot send headers on a WebSocket, so the app sends a one-time ticket
        // (POST /games/ticket) as ?ticket=. The room learns who the player is from the
        // headers set below, which we overwrite, so a client cannot forge them.
        async onBeforeConnect(request, lobby) {
          if (isMeshRelayParty(`/parties/${lobby.party}/x`)) return new Response("Invalid request", { status: 400 }); // belt and braces for finding 1
          if (!isRoomCode(lobby.name)) return new Response("invalid room code", { status: 400 });
          const url = new URL(request.url);
          const player = await redeemTicket(env.DB, url.searchParams.get("ticket"), lobby.party, lobby.name, Math.floor(Date.now() / 1000));
          if (!player) return new Response("sign-in ticket missing, expired or not for this room", { status: 401 });
          const headers = new Headers(request.headers);
          headers.set("X-Room-User-Id", player.userId);
          headers.set("X-Room-Username", encodeURIComponent(player.username));
          // The ticket stays in the address but is already spent, so it is worthless.
          return new Request(request, { headers });
        },
        // WHY: a plain GET used to wake (and create) a room for any made-up name. Answer the
        // same "Not implemented" the room gave, without touching a Durable Object at all.
        onBeforeRequest(_req, lobby) {
          if (isMeshRelayParty(`/parties/${lobby.party}/x`)) return new Response("Invalid request", { status: 400 }); // finding 1
          return new Response("Not implemented", { status: 404 });
        },
      });
      if (res) return res;
    }
    // Mesh relay: flag-gated (MESH_RELAY_ENABLED), answers null when off so the router 404s as usual.
    if (new URL(req.url).pathname.startsWith("/mesh/relay/")) {
      const res = await handleMeshRelayRequest(req, env);
      if (res) return res;
    }
    // Pairing meeting point: same flag and gating (src/mesh/routes.ts handleMeshMeetRequest).
    // Public-mode set creation (challenge + proof): null unless the relay is enabled in "open" mode.
    if (new URL(req.url).pathname.startsWith("/mesh/meet/")) {
      const res = await handleMeshMeetRequest(req, env);
      if (res) return res;
    }
    return app.fetch(req, env, ctx);
  },
  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    // WHY (security apparatus, 2026-11): the hourly trigger only runs the attack alarms
    // (src/security/alarms.ts); the daily trigger keeps doing maintenance as before.
    if (event.cron === HOURLY_ALARM_CRON) {
      // Public relay housekeeping (no-op unless the relay is on in "open" mode): drop registry rows that never connected, ask idle sets to
      // erase, forget expired meetings, and publish the counters. Its own catch: a failed sweep must not silence the attack alarms.
      let meshAlarms: Alarm[] = [];
      try { meshAlarms = await meshHourly(env, Date.now()); }
      catch (e) { console.error("mesh hourly sweep failed:", e instanceof Error ? e.message : String(e)); }
      const alarms = [...(await checkAlarms(env, Math.floor(Date.now() / 1000))), ...meshAlarms];
      await sendAlarms(env, alarms);
      return;
    }
    await pruneExpired(env.DB, Math.floor(Date.now() / 1000));
    // Daily app totals kept past the 90-day analytics limit. Its own catch: a
    // failed analytics query must not mark the maintenance run as failed, and
    // the next night re-saves the last week anyway.
    try { await saveDailyTotals(env); }
    catch (e) { console.error("daily totals not saved:", e instanceof Error ? e.message : String(e)); }
  },
};
// Also export the raw Hono app so tests that dispatch via `app.request(...)`
// (rather than SELF.fetch) keep working after the default export became a
// `{ fetch, scheduled }` module object.
export { app };
export type { Env };
// Durable Object class must be exported from the worker entrypoint so the
// runtime can instantiate it for the PRESENCE binding (spec §3).
export { PresenceRoom } from "./social/presence-room";
// SyncGroupRoom must also be exported from the entrypoint so the runtime can
// instantiate it for the SYNC_HUB binding (SyncHub §6).
export { SyncGroupRoom } from "./sync/room";
// Versus-game relay rooms (replace the dead hosted-PartyKit rooms, 2026-11-01).
export { ConnectFourRoom, ChessRoom } from "./games/relay-room";
// Mesh relay room (inert unless MESH_RELAY_ENABLED = "1"; see src/mesh/routes.ts).
export { MeshRelayRoom } from "./mesh/relay-room";
