import { Hono } from "hono";
import type { HonoEnv } from "../types";
import { requireAuth } from "../auth/middleware";
import { badRequest, notFound, tooMany } from "../lib/errors";
import { randomToken } from "../lib/crypto";
import { checkRateLimit } from "../lib/rate-limit";
import { allowAppEvent, clientIp } from "../app/routes";
import { parseJsonBody } from "../lib/parse-json";
import { requireAdminAccount } from "../auth/admin";
import { requireAdminAuth } from "../auth/admin-middleware";

export const reportRoutes = new Hono<HonoEnv>();

// Admin check now lives in ../auth/admin: ADMIN_USER_IDS holds bare GitHub
// numeric ids, matched against the caller's github identity via `identities`.

// POST /reports/item — any authed user flags a marketplace item (plugin or theme).
// WHY: Apple requires a way to report content other people made.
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

// POST /reports/ai-reply — someone flagged a reply the assistant gave them. No sign-in: most people who chat have
// no YouCoded account, and Google Play wants the report to work for everyone. Nothing that identifies the sender
// is stored. The daily ceiling bounds what a script can write, since the per-address limit is per minute.
export const AI_REPLY_MAX = 4000;
export const AI_REPLY_REASON_MAX = 500;
export const AI_REPLY_DAILY_MAX = 500;
export const AI_REPLY_PER_ADDRESS_DAILY = 20;
reportRoutes.post("/reports/ai-reply", async (c) => {
  if (!(await allowAppEvent(c, "ai-reply"))) throw tooMany("too many reports");
  // Without this one address could fill the shared daily ceiling and block everyone's reports.
  if (!(await checkRateLimit(`ai-reply-day:${clientIp(c)}`, AI_REPLY_PER_ADDRESS_DAILY, 86400))) throw tooMany("too many reports");
  if (Number(c.req.header("Content-Length") ?? 0) > 32_768) throw badRequest("report too long");
  const body = await parseJsonBody<{ reply?: unknown; reason?: unknown }>(c);
  if (typeof body.reply !== "string" || body.reply.trim() === "") throw badRequest("missing reply");
  if (body.reply.length > AI_REPLY_MAX) throw badRequest("reply too long");
  if (body.reason !== undefined && typeof body.reason !== "string") throw badRequest("reason must be text");
  if (body.reason && body.reason.length > AI_REPLY_REASON_MAX) throw badRequest("reason too long");
  const now = Math.floor(Date.now() / 1000);
  const today = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM ai_reply_reports WHERE created_at > ?")
    .bind(now - 86400).first<{ n: number }>();
  if ((today?.n ?? 0) >= AI_REPLY_DAILY_MAX) throw tooMany("too many reports");
  await c.env.DB.prepare("INSERT INTO ai_reply_reports (id, reply, reason, created_at) VALUES (?, ?, ?, ?)")
    .bind(randomToken(16), body.reply, body.reason?.trim() || null, now).run();
  return c.json({ ok: true });
});

// GET /admin/ai-reply-reports — open reports, oldest first.
reportRoutes.get("/admin/ai-reply-reports", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const { results } = await c.env.DB
    .prepare("SELECT id, reply, reason, created_at FROM ai_reply_reports WHERE resolved_at IS NULL ORDER BY created_at ASC")
    .all();
  return c.json({ reports: results });
});

reportRoutes.post("/admin/ai-reply-reports/:id/resolve", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const res = await c.env.DB.prepare("UPDATE ai_reply_reports SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL")
    .bind(Math.floor(Date.now() / 1000), c.req.param("id")).run();
  if (res.meta.changes === 0) throw notFound("report not found");
  return c.json({ ok: true });
});
