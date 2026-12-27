import { env, SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { createTestAccount, issueTestSession } from "./helpers";

// The website promises that someone without the app can have their account deleted by email.
describe("DELETE /admin/accounts/:login", () => {
  const del = (login: string, token: string) => SELF.fetch(`https://test.local/admin/accounts/${login}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
  const users = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())!.n;

  it("deletes the named account for an admin, whatever the letter case, and nobody else", async () => {
    const admin = await issueTestSession(await createTestAccount({ githubId: "424242", login: "admin" }));
    const gone = await createTestAccount({ githubId: "7", login: "Leaving" });
    await createTestAccount({ githubId: "8", login: "staying" });
    expect((await del("leaving", admin)).status).toBe(204);
    expect(await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(gone.userId).first()).toBeNull();
    expect(await users()).toBe(2);
    expect((await del("leaving", admin)).status).toBe(404);
  });

  it("refuses everyone else, and refuses to guess between two accounts with one name", async () => {
    const user = await issueTestSession(await createTestAccount({ githubId: "9", login: "someone" }));
    const admin = await issueTestSession(await createTestAccount({ githubId: "424242", login: "admin" }));
    await createTestAccount({ githubId: "10", login: "twin" });
    await createTestAccount({ githubId: "11", login: "twin" });
    expect((await del("admin", user)).status).toBe(403);
    expect((await del("twin", admin)).status).toBe(404);
    expect(await users()).toBe(4);
  });
});
