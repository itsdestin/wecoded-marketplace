import { env, SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { createTestAccount, issueTestSession } from "./helpers";
import { pruneExpired } from "../src/maintenance";
import { sendReportAlert } from "../src/security/alarms";
import { AI_REPLY_DAILY_MAX, AI_REPLY_PER_ADDRESS_DAILY } from "../src/reports/routes";

const URL_ = "https://test.local/reports/ai-reply";
const post = (body: unknown, headers: Record<string, string> = {}) =>
  SELF.fetch(URL_, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("POST /reports/ai-reply", () => {
  it("stores the reply and reason without a sign-in, and nothing about the sender", async () => {
    expect((await post({ reply: "something awful", reason: " cruel " }, { "CF-Connecting-IP": "203.0.113.9" })).status).toBe(200);
    const row = await env.DB.prepare("SELECT * FROM ai_reply_reports").first<Record<string, unknown>>();
    expect(Object.keys(row!).sort()).toEqual(["created_at", "id", "reason", "reply", "resolved_at"]);
    expect(row).toMatchObject({ reply: "something awful", reason: "cruel" });
    expect(JSON.stringify(row)).not.toContain("203.0.113.9");
  });

  it("refuses an empty, overlong or mistyped report", async () => {
    for (const body of [{}, { reply: "  " }, { reply: 3 }, { reply: "x".repeat(4001) }, { reply: "x", reason: "y".repeat(501) }, { reply: "x", reason: 1 }]) {
      expect((await post(body)).status, JSON.stringify(body).slice(0, 40)).toBe(400);
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_reply_reports").first<{ n: number }>())!.n).toBe(0);
  });

  it("stops at the daily ceiling, with an answer the page can read", async () => {
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO ai_reply_reports (id, reply, created_at) SELECT 'r' || i, 'x', ? FROM n`
    ).bind(AI_REPLY_DAILY_MAX, now).run();
    const res = await post({ reply: "one more" }, { Origin: "https://appassets.androidplatform.net" });
    expect(res.status).toBe(429);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("limits one address a day, so it cannot use up everyone's reports", async () => {
    const from = (ip: string) => post({ reply: "x" }, { "CF-Connecting-IP": ip });
    for (let i = 0; i < AI_REPLY_PER_ADDRESS_DAILY; i++) expect((await from("203.0.113.50")).status).toBe(200);
    expect((await from("203.0.113.50")).status).toBe(429);
    expect((await from("203.0.113.51")).status).toBe(200);
  });

  it("lets both phone apps' pages post it", async () => {
    for (const Origin of ["https://appassets.androidplatform.net", "null"]) {
      const pre = await SELF.fetch(URL_, { method: "OPTIONS", headers: { Origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
      expect(pre.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect((await post({ reply: "x" }, { Origin })).headers.get("Access-Control-Allow-Origin")).toBe("*");
    }
  });
});

describe("AI-reply report queue", () => {
  it("is for admins only, and a resolved report leaves it", async () => {
    await post({ reply: "bad" });
    const user = await issueTestSession(await createTestAccount({ githubId: "1", login: "u" }));
    const admin = await issueTestSession(await createTestAccount({ githubId: "424242", login: "admin" }));
    const list = (t: string) => SELF.fetch("https://test.local/admin/ai-reply-reports", { headers: { Authorization: `Bearer ${t}` } });
    expect((await list(user)).status).toBe(403);
    const { reports } = await (await list(admin)).json<{ reports: Array<{ id: string; reply: string }> }>();
    expect(reports.map((r) => r.reply)).toEqual(["bad"]);
    const resolve = (t: string) => SELF.fetch(`https://test.local/admin/ai-reply-reports/${reports[0]!.id}/resolve`, { method: "POST", headers: { Authorization: `Bearer ${t}` } });
    expect((await resolve(user)).status).toBe(403);
    expect((await resolve(admin)).status).toBe(200);
    expect((await resolve(admin)).status).toBe(404);
    expect((await (await list(admin)).json<{ reports: unknown[] }>()).reports).toEqual([]);
  });

  it("deletes reports after 90 days", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const [id, age] of [["old", 91], ["new", 89]] as const) {
      await env.DB.prepare("INSERT INTO ai_reply_reports (id, reply, created_at) VALUES (?, 'x', ?)").bind(id, now - age * 86400).run();
    }
    await pruneExpired(env.DB, now);
    const { results } = await env.DB.prepare("SELECT id FROM ai_reply_reports").all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual(["new"]);
  });

  it("is announced to the owner as a count, never the words", async () => {
    await env.DB.prepare("INSERT INTO ai_reply_reports (id, reply, created_at) VALUES ('a', 'secret words', 900)").run();
    const bodies: string[] = [];
    const fake = (async (_u: string, init: RequestInit) => { bodies.push(String(init.body)); return new Response(""); }) as unknown as typeof fetch;
    await sendReportAlert({ DB: env.DB, CATALOG_KV: env.CATALOG_KV, NTFY_TOPIC: "t" }, 1000, fake);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("AI replies: 1");
    expect(bodies[0]).not.toContain("secret");
  });
});
