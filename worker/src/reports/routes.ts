import { Hono } from "hono";
import type { HonoEnv } from "../types";
import { requireAuth } from "../auth/middleware";
import { badRequest, notFound, tooMany } from "../lib/errors";
import { randomToken } from "../lib/crypto";
import { checkRateLimit } from "../lib/rate-limit";
import { parseJsonBody } from "../lib/parse-json";
import { requireAdminAccount } from "../auth/admin";
import { requireAdminAuth } from "../auth/admin-middleware";

export const reportRoutes = new Hono<HonoEnv>();

// Admin check now lives in ../auth/admin: ADMIN_USER_IDS holds bare GitHub
// numeric ids, matched against the caller's github identity via `identities`.

// POST /reports — any authed user flags a rating for moderation review
reportRoutes.post("/reports", requireAuth, async (c) => {
  // Rate limit: reports are cheap to submit but spammy reports waste mod time.
  // 20/hour is enough for a legit moderation sweep, prevents report-bombing.
  const reporter = c.get("userId");
  if (!(await checkRateLimit(`reports:${reporter}`, 20, 3600))) {
    throw tooMany("too many reports per hour");
  }
  // parseJsonBody, not c.req.json(): malformed input becomes a 400, not a 500. See
  // lib/parse-json.ts.
  const body = await parseJsonBody<{ rating_user_id?: string; rating_plugin_id?: string; reason?: string }>(c);
  if (!body.rating_user_id || !body.rating_plugin_id) throw badRequest("missing fields");
  if (body.reason && body.reason.length > 500) throw badRequest("reason too long");
  const id = randomToken(16);
  await c.env.DB
    .prepare(
      `INSERT INTO reports (id, rating_user_id, rating_plugin_id, reporter_user_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(id, body.rating_user_id, body.rating_plugin_id, reporter, body.reason ?? null, Math.floor(Date.now() / 1000))
    .run();
  return c.json({ ok: true, id });
});

// POST /reports/item — any authed user flags a marketplace item (plugin or theme).
// WHY (iPhone App Store deck Q-5; Apple requires reporting of content other people made): reviews could be
// reported, items could not. Same sign-in and the SAME hourly bucket as review reports, so the two together
// still cap one account at 20 reports an hour.
const ITEM_KINDS = ["plugin", "theme"] as const;
reportRoutes.post("/reports/item", requireAuth, async (c) => {
  const reporter = c.get("userId");
  if (!(await checkRateLimit(`reports:${reporter}`, 20, 3600))) {
    throw tooMany("too many reports per hour");
  }
  const body = await parseJsonBody<{ item_kind?: string; item_id?: string; reason?: string }>(c);
  if (!body.item_kind || !(ITEM_KINDS as readonly string[]).includes(body.item_kind)) throw badRequest("unknown item kind");
  if (typeof body.item_id !== "string" || body.item_id.trim() === "") throw badRequest("missing item id");
  if (body.item_id.length > 200) throw badRequest("item id too long");
  if (body.reason !== undefined && typeof body.reason !== "string") throw badRequest("reason must be text");
  if (body.reason && body.reason.length > 500) throw badRequest("reason too long");
  // WHY one open report per person per item (fresh review F6): checkRateLimit() limits nothing on the live Worker
  // (workers.dev has no Cache API — see the worker-backend rule), so repeats would otherwise pile into the admin
  // queue. A repeat updates the open report's reason and answers with its id; a resolved report allows a new one.
  const existing = await c.env.DB
    .prepare("SELECT id FROM item_reports WHERE reporter_user_id = ? AND item_kind = ? AND item_id = ? AND resolved_at IS NULL")
    .bind(reporter, body.item_kind, body.item_id)
    .first<{ id: string }>();
  if (existing) {
    if (body.reason) {
      await c.env.DB.prepare("UPDATE item_reports SET reason = ? WHERE id = ?").bind(body.reason, existing.id).run();
    }
    return c.json({ ok: true, id: existing.id });
  }
  const id = randomToken(16);
  await c.env.DB
    .prepare(
      `INSERT INTO item_reports (id, item_kind, item_id, reporter_user_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(id, body.item_kind, body.item_id, reporter, body.reason || null, Math.floor(Date.now() / 1000))
    .run();
  return c.json({ ok: true, id });
});

// GET /admin/item-reports — admin queue of unresolved item reports, oldest first.
// WHY a sibling of /admin/reports, not merged into it: that queue's rows are shaped by the ratings join, and its
// only consumer (the README's moderation steps) reads them that way.
reportRoutes.get("/admin/item-reports", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const { results } = await c.env.DB
    .prepare("SELECT * FROM item_reports WHERE resolved_at IS NULL ORDER BY created_at ASC")
    .all();
  return c.json({ reports: results });
});

// POST /admin/item-reports/:id/resolve — body {resolution: 'dismissed' | 'removed'}. Taking an item down is its
// own step (catalog/theme routes); this only clears the report from the queue with what was decided.
reportRoutes.post("/admin/item-reports/:id/resolve", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const body = await parseJsonBody<{ resolution?: string }>(c);
  if (body.resolution !== "dismissed" && body.resolution !== "removed") throw badRequest("unknown resolution");
  const res = await c.env.DB
    .prepare("UPDATE item_reports SET resolved_at = ?, resolution = ? WHERE id = ? AND resolved_at IS NULL")
    .bind(Math.floor(Date.now() / 1000), body.resolution, c.req.param("id"))
    .run();
  if (res.meta.changes === 0) throw notFound("report not found");
  return c.json({ ok: true });
});

// DELETE /admin/ratings/:user_id/:plugin_id — admin hides a rating and resolves
// any open reports against it in a single step
reportRoutes.delete("/admin/ratings/:user_id/:plugin_id", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  // Account ids are opaque acct_<hex> (no special chars), but older admin
  // tooling URL-encoded this segment — keep decoding; it's a no-op for acct_ ids.
  const userId = decodeURIComponent(c.req.param("user_id"));
  const pluginId = c.req.param("plugin_id");
  // WHY: 2 (not 1) marks "removed by an admin" on the rating itself, so it survives re-posts, deletes
  // and report rows going away. Public reads only check hidden = 0, so it stays hidden everywhere.
  const res = await c.env.DB
    .prepare("UPDATE ratings SET hidden = 2 WHERE user_id = ? AND plugin_id = ?")
    .bind(userId, pluginId)
    .run();
  // WHY: resolve open reports even when no rating row changed. The author may have deleted the
  // rating (or the report named a rating that never existed); otherwise that report could never
  // be cleared from the admin queue. We only 404 when there was nothing at all to act on.
  const resolved = await c.env.DB
    .prepare(
      `UPDATE reports SET resolved_at = ?, resolution = 'hidden'
       WHERE rating_user_id = ? AND rating_plugin_id = ? AND resolved_at IS NULL`
    )
    .bind(Math.floor(Date.now() / 1000), userId, pluginId)
    .run();
  if (res.meta.changes === 0 && resolved.meta.changes === 0) throw notFound("rating not found");
  return c.json({ ok: true });
});

// GET /admin/reports — admin queue of unresolved reports with rating context
reportRoutes.get("/admin/reports", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const { results } = await c.env.DB
    .prepare(
      `SELECT r.*, rt.stars, rt.review_text
       FROM reports r
       LEFT JOIN ratings rt ON rt.user_id = r.rating_user_id AND rt.plugin_id = r.rating_plugin_id
       WHERE r.resolved_at IS NULL
       ORDER BY r.created_at ASC`
    )
    .all();
  return c.json({ reports: results });
});
