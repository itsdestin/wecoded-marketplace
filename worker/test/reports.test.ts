import { env, SELF } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { app } from "../src/index";
import { createTestAccount, issueTestSession } from "./helpers";

// Reports against a marketplace item (plugin or theme), not a review — Apple requires a way to report content
// other people made (iPhone App Store deck, Q-5).
describe("POST /reports/item", () => {
  const post = (token: string | null, body: unknown) => SELF.fetch("https://test.local/reports/item", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

  it("records a report against a plugin, including one whose id has a slash", async () => {
    const reporter = await createTestAccount({ login: "reporter" });
    const token = await issueTestSession(reporter);
    const res = await post(token, { item_kind: "plugin", item_id: "bundle/skill", reason: "spam" });
    expect(res.status).toBe(200);
    const body = await res.json<{ ok: boolean; id: string }>();
    expect(body.ok).toBe(true);
    const row = await env.DB.prepare("SELECT * FROM item_reports WHERE id = ?").bind(body.id)
      .first<{ item_kind: string; item_id: string; reporter_user_id: string; reason: string; resolved_at: number | null }>();
    expect(row).toMatchObject({ item_kind: "plugin", item_id: "bundle/skill", reporter_user_id: reporter.userId, reason: "spam", resolved_at: null });
  });

  it("records a theme report with no reason", async () => {
    const token = await issueTestSession(await createTestAccount({ login: "r2" }));
    expect((await post(token, { item_kind: "theme", item_id: "golden-sunbreak" })).status).toBe(200);
  });

  it("keeps one open report per person per item: a repeat updates its reason, a resolved one allows a new report", async () => {
    const reporter = await createTestAccount({ login: "repeat" });
    const token = await issueTestSession(reporter);
    const first = await (await post(token, { item_kind: "theme", item_id: "dup-theme", reason: "spam" })).json<{ id: string }>();
    const second = await (await post(token, { item_kind: "theme", item_id: "dup-theme", reason: "spam, and a scam link" })).json<{ id: string }>();
    expect(second.id).toBe(first.id);
    const rows = await env.DB.prepare("SELECT reason FROM item_reports WHERE reporter_user_id = ?").bind(reporter.userId).all<{ reason: string }>();
    expect(rows.results.map((r) => r.reason)).toEqual(["spam, and a scam link"]);
    await env.DB.prepare("UPDATE item_reports SET resolved_at = 1 WHERE id = ?").bind(first.id).run();
    const third = await (await post(token, { item_kind: "theme", item_id: "dup-theme" })).json<{ id: string }>();
    expect(third.id).not.toBe(first.id);
  });

  it("refuses an unknown kind, a missing or overlong id, and an overlong reason", async () => {
    const token = await issueTestSession(await createTestAccount({ login: "r3" }));
    const cases: Array<[unknown, string]> = [
      [{ item_kind: "comment", item_id: "x" }, "unknown item kind"],
      [{ item_id: "x" }, "unknown item kind"],
      [{ item_kind: "plugin" }, "missing item id"],
      [{ item_kind: "plugin", item_id: "   " }, "missing item id"],
      [{ item_kind: "plugin", item_id: "x".repeat(201) }, "item id too long"],
      [{ item_kind: "plugin", item_id: "x", reason: "y".repeat(501) }, "reason too long"],
    ];
    for (const [body, message] of cases) {
      const res = await post(token, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.text()).toContain(message);
    }
    const { results } = await env.DB.prepare("SELECT id FROM item_reports").all();
    expect(results).toHaveLength(0);
  });

  it("401s without a sign-in", async () => {
    expect((await post(null, { item_kind: "plugin", item_id: "x" })).status).toBe(401);
  });
});

describe("admin item-report queue", () => {
  // The reporter must be a real account: item_reports.reporter_user_id cascades from users (deleted with the account).
  const seed = async (id: string, resolved: number | null) => {
    const reporter = await createTestAccount({ githubId: `rep-${id}`, login: `rep-${id}` });
    await env.DB.prepare(
      `INSERT INTO item_reports (id, item_kind, item_id, reporter_user_id, reason, created_at, resolved_at)
       VALUES (?, 'plugin', 'foo', ?, 'spam', ?, ?)`
    ).bind(id, reporter.userId, 1000, resolved).run();
  };

  it("lists only open reports, to admins only", async () => {
    await seed("open1", null);
    await seed("done1", 2000);
    const nonAdmin = await issueTestSession(await createTestAccount({ githubId: "1", login: "u" }));
    expect((await SELF.fetch("https://test.local/admin/item-reports", { headers: { Authorization: `Bearer ${nonAdmin}` } })).status).toBe(403);
    const admin = await issueTestSession(await createTestAccount({ githubId: "424242", login: "admin" }));
    const res = await SELF.fetch("https://test.local/admin/item-reports", { headers: { Authorization: `Bearer ${admin}` } });
    expect(res.status).toBe(200);
    const body = await res.json<{ reports: Array<{ id: string }> }>();
    expect(body.reports.map((r) => r.id)).toEqual(["open1"]);
  });

  it("accepts the GitHub token the other admin tools use, and still refuses a non-admin's", async () => {
    await createTestAccount({ githubId: "424242", login: "admin" });
    await createTestAccount({ githubId: "1", login: "u" });
    const list = async (pat: string, githubId: number) => {
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id: githubId })));
      return (await app.request("/admin/item-reports", { headers: { "X-GitHub-PAT": pat } }, env)).status;
    };
    expect(await list("ghp_admin", 424242)).toBe(200);
    expect(await list("ghp_other", 1)).toBe(403);
    vi.unstubAllGlobals();
  });

  it("resolves a report as dismissed or removed, and 404s one already resolved", async () => {
    await seed("open2", null);
    const admin = await issueTestSession(await createTestAccount({ githubId: "424242", login: "admin" }));
    const resolve = (id: string, resolution: string) => SELF.fetch(`https://test.local/admin/item-reports/${id}/resolve`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin}` }, body: JSON.stringify({ resolution }),
    });
    expect((await resolve("open2", "maybe")).status).toBe(400);
    expect((await resolve("open2", "dismissed")).status).toBe(200);
    const row = await env.DB.prepare("SELECT resolution, resolved_at FROM item_reports WHERE id='open2'").first<{ resolution: string; resolved_at: number | null }>();
    expect(row?.resolution).toBe("dismissed");
    expect(row?.resolved_at).not.toBeNull();
    expect((await resolve("open2", "removed")).status).toBe(404);
  });
});
