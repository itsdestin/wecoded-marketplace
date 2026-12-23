import { env, SELF } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { sendReportAlert } from "../src/security/alarms";
import { createTestAccount, issueTestSession } from "./helpers";

// Q-10 (marketplace overhaul deck): delete your own comment; report someone else's, with a queue to act on them.
let n = 0;
async function person(githubId?: string) {
  n += 1;
  const account = await createTestAccount({ githubId: githubId ?? `cr-${n}-${crypto.randomUUID()}`, login: `cr${n}` });
  return { ...account, token: await issueTestSession(account) };
}
const call = (path: string, token: string | null, method = "GET", body?: unknown) => SELF.fetch(`https://test.local${path}`, {
  method,
  headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
async function comment(userId: string, id: string, hidden = 0) {
  await env.DB.prepare("INSERT INTO comments (id, user_id, plugin_id, text, created_at, hidden) VALUES (?, ?, 'foo', 'words', 1000, ?)")
    .bind(id, userId, hidden).run();
}
const row = (id: string) => env.DB.prepare("SELECT hidden FROM comments WHERE id = ?").bind(id).first<{ hidden: number }>();
const report = (token: string | null, comment_id: unknown, reason?: string) =>
  call("/reports/comment", token, "POST", { comment_id, reason });

beforeEach(async () => {
  for (const t of ["comment_reports", "comments"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
});

describe("DELETE /comments/:id", () => {
  it("removes your own comment, and its reports, for good", async () => {
    const author = await person();
    const other = await person();
    await comment(author.userId, "mine");
    expect((await report(other.token, "mine")).status).toBe(200);
    expect((await call("/comments/mine", author.token, "DELETE")).status).toBe(200);
    expect(await row("mine")).toBeNull();
    expect((await env.DB.prepare("SELECT id FROM comment_reports").all()).results).toHaveLength(0);
  });

  it("refuses someone else's comment (404) and a caller who is not signed in (401)", async () => {
    const author = await person();
    const other = await person();
    await comment(author.userId, "theirs");
    expect((await call("/comments/theirs", other.token, "DELETE")).status).toBe(404);
    expect((await call("/comments/theirs", null, "DELETE")).status).toBe(401);
    expect(await row("theirs")).not.toBeNull();
  });
});

describe("POST /reports/comment", () => {
  it("needs sign-in, a visible comment that is not your own, and a short reason", async () => {
    const author = await person();
    const other = await person();
    await comment(author.userId, "c1");
    await comment(author.userId, "held", 1);
    expect((await report(null, "c1")).status).toBe(401);
    expect((await report(other.token, "nope")).status).toBe(404);
    expect((await report(other.token, "held")).status).toBe(404);
    expect((await report(other.token, 7)).status).toBe(400);
    expect((await report(other.token, "c1", "y".repeat(501))).status).toBe(400);
    expect((await report(author.token, "c1")).status).toBe(400);
  });

  it("counts a person once, and one person alone never hides a comment", async () => {
    const author = await person();
    const other = await person();
    await comment(author.userId, "c1");
    const ids = new Set<string>();
    for (const reason of ["spam", "spam again", "still spam"]) {
      ids.add((await (await report(other.token, "c1", reason)).json<{ id: string }>()).id);
    }
    expect(ids.size).toBe(1);
    expect(await row("c1")).toEqual({ hidden: 0 });
  });

  it("hides a comment once three people have reported it", async () => {
    const author = await person();
    await comment(author.userId, "c1");
    for (let i = 0; i < 2; i++) await report((await person()).token, "c1");
    expect(await row("c1")).toEqual({ hidden: 0 });
    await report((await person()).token, "c1");
    expect(await row("c1")).toEqual({ hidden: 1 });
  });
});

describe("admin comment-report queue", () => {
  const resolve = (token: string, id: string, resolution: string) =>
    call(`/admin/comment-reports/${id}/resolve`, token, "POST", { resolution });
  const open = async (token: string) =>
    (await (await call("/admin/comment-reports", token)).json<{ reports: Array<Record<string, unknown>> }>()).reports;

  it("shows the reported words to admins only", async () => {
    const author = await person();
    const other = await person();
    const admin = await person("424242");
    await comment(author.userId, "c1");
    await report(other.token, "c1", "rude");
    expect((await call("/admin/comment-reports", other.token)).status).toBe(403);
    expect(await open(admin.token)).toEqual([expect.objectContaining({
      comment_id: "c1", plugin_id: "foo", text: "words", comment_hidden: 0, author_user_id: author.userId, reason: "rude",
    })]);
  });

  it("dismissing restores a comment the reports hid, and it cannot be re-reported into hiding", async () => {
    const author = await person();
    const admin = await person("424242");
    await comment(author.userId, "c1");
    const reporters = [await person(), await person(), await person()];
    for (const r of reporters) await report(r.token, "c1");
    const [first] = await open(admin.token);
    expect((await resolve(admin.token, String(first!.id), "maybe")).status).toBe(400);
    expect((await resolve(admin.token, String(first!.id), "dismissed")).status).toBe(200);
    expect(await row("c1")).toEqual({ hidden: 0 });
    expect(await open(admin.token)).toEqual([]);
    expect((await resolve(admin.token, String(first!.id), "removed")).status).toBe(404);
    for (const r of reporters) await report(r.token, "c1");
    for (let i = 0; i < 3; i++) await report((await person()).token, "c1");
    expect(await row("c1")).toEqual({ hidden: 0 });
  });

  it("dismissing never un-hides a comment the automatic check or an admin had hidden", async () => {
    const author = await person();
    const other = await person();
    const admin = await person("424242");
    await comment(author.userId, "c1");
    await report(other.token, "c1");
    await env.DB.prepare("UPDATE comments SET hidden = 1 WHERE id = 'c1'").run();
    const [only] = await open(admin.token);
    await resolve(admin.token, String(only!.id), "dismissed");
    expect(await row("c1")).toEqual({ hidden: 1 });
  });

  it("dismissing does not undo a takedown an admin made after the reports hid it", async () => {
    const author = await person();
    const admin = await person("424242");
    await comment(author.userId, "c1");
    for (let i = 0; i < 3; i++) await report((await person()).token, "c1");
    expect((await call("/admin/comments/c1", admin.token, "DELETE")).status).toBe(200);
    const [first] = await open(admin.token);
    await resolve(admin.token, String(first!.id), "dismissed");
    expect(await row("c1")).toEqual({ hidden: 1 });
  });

  it("removing hides the comment (never deletes it) and closes every report on it", async () => {
    const author = await person();
    const admin = await person("424242");
    await comment(author.userId, "c1");
    await report((await person()).token, "c1");
    await report((await person()).token, "c1");
    const [first] = await open(admin.token);
    expect((await resolve(admin.token, String(first!.id), "removed")).status).toBe(200);
    expect(await row("c1")).toEqual({ hidden: 1 });
    expect(await open(admin.token)).toEqual([]);
  });
});

it("the hourly push counts comment reports too, without saying whose or what", async () => {
  const author = await person();
  await comment(author.userId, "c1");
  await env.DB.prepare("INSERT INTO comment_reports (id, comment_id, reporter_user_id, reason, created_at) VALUES ('r1', 'c1', ?, 'secret words', 999000)")
    .bind((await person()).userId).run();
  await env.CATALOG_KV!.delete("report-alert:announced-before");
  const bodies: string[] = [];
  const fetchFake = (async (_url: string, init: RequestInit) => { bodies.push(String(init.body)); return new Response(""); }) as unknown as typeof fetch;
  await sendReportAlert({ DB: env.DB, CATALOG_KV: env.CATALOG_KV, NTFY_TOPIC: "topic-x" }, 1_000_000, fetchFake);
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("1");
  expect(bodies[0]).not.toContain("secret words");
});

// Deleting an account takes its reports with it. Without a restore, three throwaway accounts could report a
// comment and then delete themselves, leaving it hidden with nothing in the queue and no route to show it.
describe("a reporter who deletes their account", () => {
  const erase = async (token: string) => expect((await call("/auth/account", token, "DELETE")).status).toBe(204);

  it("shows the comment again once no report is left to decide", async () => {
    const author = await person();
    const reporters = [await person(), await person(), await person()];
    await comment(author.userId, "c1");
    for (const r of reporters) expect((await report(r.token, "c1")).status).toBe(200);
    expect((await row("c1"))!.hidden).toBe(1);
    // One report left: still hidden, still in the queue for a person to decide.
    await erase(reporters[0]!.token);
    await erase(reporters[1]!.token);
    expect((await row("c1"))!.hidden).toBe(1);
    await erase(reporters[2]!.token);
    expect((await row("c1"))!.hidden).toBe(0);
  });

  it("does not show a comment that something other than reports hid", async () => {
    const author = await person();
    const reporter = await person();
    await comment(author.userId, "held", 1);
    await env.DB.prepare("INSERT INTO comment_reports (id, comment_id, reporter_user_id, created_at) VALUES ('x', 'held', ?, 1)")
      .bind(reporter.userId).run();
    await erase(reporter.token);
    expect((await row("held"))!.hidden).toBe(1);
  });
});
