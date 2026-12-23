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

// How many different people it takes to hide a comment before anyone has looked at it. One or two cannot
// silence somebody; the queue (and the push alert) puts it in front of a person either way.
const HIDE_COMMENT_AT = 3;

// POST /reports/comment { comment_id, reason? } — report someone else's comment (Q-10).
reportRoutes.post("/reports/comment", requireAuth, async (c) => {
  const reporter = c.get("userId");
  if (!(await checkRateLimit(`report-comment:${reporter}`, 20, 3600))) throw tooMany("too many reports per hour");
  const body = await parseJsonBody<{ comment_id?: unknown; reason?: unknown }>(c);
  if (typeof body.comment_id !== "string" || !body.comment_id) throw badRequest("missing comment id");
  const reason = typeof body.reason === "string" && body.reason ? body.reason : null;
  if (reason && reason.length > 500) throw badRequest("reason too long");

  // A hidden comment is answered like a missing one: nobody can see it to report it.
  const comment = await c.env.DB
    .prepare("SELECT user_id FROM comments WHERE id = ? AND hidden = 0")
    .bind(body.comment_id)
    .first<{ user_id: string }>();
  if (!comment) throw notFound("comment not found");
  if (comment.user_id === reporter) throw badRequest("you can delete your own comment instead");

  // Reporting twice keeps the one report; a newer reason replaces the old one while it is still open.
  const row = await c.env.DB
    .prepare(
      `INSERT INTO comment_reports (id, comment_id, reporter_user_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(reporter_user_id, comment_id) DO UPDATE SET reason =
         CASE WHEN resolved_at IS NULL AND excluded.reason IS NOT NULL THEN excluded.reason ELSE reason END
       RETURNING id`
    )
    .bind(randomToken(16), body.comment_id, reporter, reason, Math.floor(Date.now() / 1000))
    .first<{ id: string }>();

  // One transaction: mark the reports that hide it, then hide it. A comment a person has already judged
  // ('dismissed') is never hidden by a pile-on again.
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `UPDATE comment_reports SET hid_comment = 1
         WHERE comment_id = ?1 AND resolved_at IS NULL
           AND (SELECT hidden FROM comments WHERE id = ?1) = 0
           AND (SELECT COUNT(*) FROM comment_reports WHERE comment_id = ?1 AND resolved_at IS NULL) >= ?2
           AND NOT EXISTS (SELECT 1 FROM comment_reports WHERE comment_id = ?1 AND resolution = 'dismissed')`
      )
      .bind(body.comment_id, HIDE_COMMENT_AT),
    c.env.DB
      .prepare(
        `UPDATE comments SET hidden = 1 WHERE id = ?1
           AND EXISTS (SELECT 1 FROM comment_reports WHERE comment_id = ?1 AND resolved_at IS NULL AND hid_comment = 1)`
      )
      .bind(body.comment_id),
  ]);
  return c.json({ ok: true, id: row!.id });
});

// GET /admin/comment-reports — open reports with the words they are about, oldest first.
reportRoutes.get("/admin/comment-reports", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const { results } = await c.env.DB
    .prepare(
      `SELECT r.id, r.comment_id, r.reporter_user_id, r.reason, r.created_at,
              m.plugin_id, m.text, m.user_id AS author_user_id, m.hidden AS comment_hidden
       FROM comment_reports r JOIN comments m ON m.id = r.comment_id
       WHERE r.resolved_at IS NULL ORDER BY r.created_at ASC`
    )
    .all();
  return c.json({ reports: results });
});

// POST /admin/comment-reports/:id/resolve — body {resolution: 'dismissed' | 'removed'}. Decides the COMMENT, so
// every open report on it closes. Removing hides it (never deletes, so it can be undone); dismissing shows it
// again only if the reports were what hid it.
reportRoutes.post("/admin/comment-reports/:id/resolve", requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const body = await parseJsonBody<{ resolution?: string }>(c);
  if (body.resolution !== "dismissed" && body.resolution !== "removed") throw badRequest("unknown resolution");
  const report = await c.env.DB
    .prepare("SELECT comment_id FROM comment_reports WHERE id = ? AND resolved_at IS NULL")
    .bind(c.req.param("id"))
    .first<{ comment_id: string }>();
  if (!report) throw notFound("report not found");
  const act = body.resolution === "removed"
    ? c.env.DB.prepare("UPDATE comments SET hidden = 1 WHERE id = ?").bind(report.comment_id)
    : c.env.DB
        .prepare(
          `UPDATE comments SET hidden = 0 WHERE id = ?1
             AND EXISTS (SELECT 1 FROM comment_reports WHERE comment_id = ?1 AND resolved_at IS NULL AND hid_comment = 1)`
        )
        .bind(report.comment_id);
  await c.env.DB.batch([
    act,
    c.env.DB
      .prepare("UPDATE comment_reports SET resolved_at = ?, resolution = ? WHERE comment_id = ? AND resolved_at IS NULL")
      .bind(Math.floor(Date.now() / 1000), body.resolution, report.comment_id),
  ]);
  return c.json({ ok: true });
});
