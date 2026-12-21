import { env } from "cloudflare:test";
import { describe, it, expect, afterEach, vi } from "vitest";
import { sendReportAlert } from "../src/security/alarms";
import worker from "../src/index";
import { createTestAccount } from "./helpers";

const NOW = 1_000_000;

async function report(itemId: string, createdAt: number, opts: { reason?: string; resolved?: boolean } = {}) {
  const who = await createTestAccount({ githubId: crypto.randomUUID(), login: "someone" });
  await env.DB.prepare(
    `INSERT INTO item_reports (id, item_kind, item_id, reporter_user_id, reason, created_at, resolved_at)
     VALUES (?, 'plugin', ?, ?, ?, ?, ?)`
  ).bind(crypto.randomUUID(), itemId, who.userId, opts.reason ?? null, createdAt, opts.resolved ? createdAt : null).run();
  return who.userId;
}

function ntfy(status = 200) {
  const bodies: string[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    return new Response("", { status });
  }) as unknown as typeof globalThis.fetch;
  return { bodies, fetch };
}

const alarmEnv = () => ({ DB: env.DB, CATALOG_KV: env.CATALOG_KV, NTFY_TOPIC: "topic-x" });

afterEach(() => vi.unstubAllGlobals());

describe("item report alert", () => {
  it("sends one message naming the items, never the reporter or reason, and only once", async () => {
    const reporter = await report("foo", NOW - 500, { reason: "secret words" });
    await report("foo", NOW - 400);
    await report("bundle/skill", NOW - 300);
    await report("done", NOW - 300, { resolved: true });
    await report("visit https://bad.example now", NOW - 200);
    const out = ntfy();
    await sendReportAlert(alarmEnv(), NOW, out.fetch);
    await sendReportAlert(alarmEnv(), NOW + 3600, out.fetch);
    expect(out.bodies).toHaveLength(1);
    const body = out.bodies[0]!;
    expect(body).toContain("4");
    expect(body).toContain("plugin foo x2");
    expect(body).toContain("plugin bundle/skill");
    for (const hidden of ["done", "secret words", reporter, "bad.example"]) expect(body).not.toContain(hidden);
  });

  it("keeps reports for the next run when a send fails, and picks up ones too new for this run", async () => {
    await report("early", NOW - 500);
    await report("just-now", NOW - 5);
    await sendReportAlert(alarmEnv(), NOW, ntfy(500).fetch);
    const first = ntfy();
    // Several hours late: nothing is dropped.
    await sendReportAlert(alarmEnv(), NOW + 9000, first.fetch);
    expect(first.bodies[0]).toContain("early");
    expect(first.bodies[0]).toContain("just-now");
  });

  it("announces a report held back for being too new in the following run", async () => {
    await report("early", NOW - 500);
    await report("just-now", NOW - 5);
    const out = ntfy();
    await sendReportAlert(alarmEnv(), NOW, out.fetch);
    await sendReportAlert(alarmEnv(), NOW + 3600, out.fetch);
    expect(out.bodies[0]).not.toContain("just-now");
    expect(out.bodies[1]).toContain("just-now");
    expect(out.bodies[1]).not.toContain("early");
  });

  it("caps a flood to one short message", async () => {
    for (let i = 0; i < 40; i++) await report(`item-${i}`, NOW - 500);
    const out = ntfy();
    await sendReportAlert(alarmEnv(), NOW, out.fetch);
    expect(out.bodies).toHaveLength(1);
    expect(out.bodies[0]).toContain("10 more");
    expect(out.bodies[0]!.length).toBeLessThan(4096);
  });

  it.each([
    ["the attack alarms", "device_codes", "New marketplace reports"],
    ["the report alert", "item_reports", "sign-in activity"],
  ])("still sends the other alert when %s fail", async (_name, brokenTable, expected) => {
    const t = Math.floor(Date.now() / 1000);
    await report("foo", t - 500);
    await env.DB.prepare("INSERT INTO device_codes (device_code, user_code, expires_at, created_at) VALUES ('d', 'AAAA-AAAA', ?, ?)")
      .bind(t + 900, t - 60).run();
    const DB = { prepare: (sql: string) => {
      if (sql.includes(brokenTable)) throw new Error("broken");
      return env.DB.prepare(sql);
    } } as unknown as D1Database;
    const out = ntfy();
    vi.stubGlobal("fetch", out.fetch);
    const run = worker.scheduled({ cron: "41 * * * *" } as ScheduledController,
      { ...env, DB, NTFY_TOPIC: "topic-x", ALARM_SIGNIN_START_LIMIT: "1" } as unknown as Parameters<typeof worker.scheduled>[1]);
    await expect(run).rejects.toThrow("broken");
    expect(out.bodies).toHaveLength(1);
    expect(out.bodies[0]).toContain(expected);
  });
});
