import { env, SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { createTestAccount, issueTestSession } from "./helpers";

describe("retired star reviews, still called by app 1.2.x", () => {
  it("lists nothing, even when rows are stored", async () => {
    const acct = await createTestAccount();
    await env.DB.prepare("INSERT INTO ratings (user_id, plugin_id, stars, review_text, created_at, updated_at) VALUES (?, 'p1', 5, 'old', 1, 1)")
      .bind(acct.userId).run();
    const res = await SELF.fetch("https://test.local/ratings/p1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ratings: [] });
  });

  it("refuses a new review with a message and stores nothing", async () => {
    const acct = await createTestAccount();
    const res = await SELF.fetch("https://test.local/ratings", {
      method: "POST",
      headers: { Authorization: `Bearer ${await issueTestSession(acct)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ plugin_id: "p1", stars: 5 }),
    });
    expect(res.status).toBe(410);
    expect(await res.json()).toHaveProperty("message");
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM ratings WHERE user_id = ?").bind(acct.userId).first<{ n: number }>();
    expect(row!.n).toBe(0);
  });
});
