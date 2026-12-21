import { env, SELF } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { createTestAccount, issueTestSession } from "./helpers";
import { installerPlatform, looksLikeBot, RELEASES_PAGE } from "../src/site-analytics/download-link";

const FILE = "https://github.com/itsdestin/youcoded/releases/download/v1.3.6/YouCoded-Setup-1.3.6.exe";
const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const dl = (query: string, init: RequestInit = {}) =>
  SELF.fetch(`https://api.youcoded.ai/dl?${query}`, { redirect: "manual", headers: { "User-Agent": BROWSER }, ...init });
const total = async () => Number(await env.DB.prepare("SELECT coalesce(sum(downloads),0) n FROM site_link_downloads").first("n"));
// WHY wait: the count is written after the redirect is answered (waitUntil).
const settle = async (want: number) => { for (let i = 0; i < 50 && (await total()) !== want; i++) await new Promise((r) => setTimeout(r, 10)); };

describe("our download link", () => {
  beforeEach(async () => { await env.DB.prepare("DELETE FROM site_link_downloads").run(); await env.DB.prepare("DELETE FROM site_campaigns").run(); });

  it("sends the browser on to the same GitHub file and counts one download for its system", async () => {
    const res = await dl(`to=${encodeURIComponent(FILE)}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(FILE);
    await settle(1);
    const row = await env.DB.prepare("SELECT platform,campaign_id,downloads FROM site_link_downloads").first();
    expect(row).toEqual({ platform: "Windows", campaign_id: 0, downloads: 1 });
  });

  it("never sends anyone off our releases: any other address goes to the releases page, uncounted", async () => {
    for (const bad of ["https://evil.example/x.exe", "https://github.com/someone/else/releases/download/v1/x.exe", `${FILE}?x=1`, FILE.replace(".exe", "\n.exe"), FILE.replace("/v1", "/x/../v1"), "javascript:alert(1)", ""]) {
      const res = await dl(`to=${encodeURIComponent(bad)}`);
      expect(res.headers.get("Location")).toBe(RELEASES_PAGE);
    }
    expect(await total()).toBe(0);
  });

  it("does not count bots, link previews, a missing browser name or a HEAD request, but still sends them on", async () => {
    for (const agent of ["Googlebot/2.1", "facebookexternalhit/1.1", "curl/8.4", "Slackbot-LinkExpanding 1.0", ""]) {
      const res = await dl(`to=${encodeURIComponent(FILE)}`, { headers: { "User-Agent": agent } });
      expect(res.headers.get("Location")).toBe(FILE);
    }
    await dl(`to=${encodeURIComponent(FILE)}`, { method: "HEAD" });
    await new Promise((r) => setTimeout(r, 100)); // settle: nothing should arrive
    expect(await total()).toBe(0);
  });

  it("credits a known campaign by its code or labels, and never creates one", async () => {
    await env.DB.prepare("INSERT INTO site_campaigns(id,source,campaign,created_at,code) VALUES(7,'reddit','launch',0,'k7qm2x')").run();
    await dl(`to=${encodeURIComponent(FILE)}&c=k7qm2x`);
    await dl(`to=${encodeURIComponent(FILE)}&s=reddit&cp=launch`);
    await dl(`to=${encodeURIComponent(FILE)}&c=zzzzzz`);
    await settle(3);
    const rows = (await env.DB.prepare("SELECT campaign_id,downloads FROM site_link_downloads ORDER BY campaign_id").all()).results;
    expect(rows).toEqual([{ campaign_id: 0, downloads: 1 }, { campaign_id: 7, downloads: 2 }]);
    expect(await env.DB.prepare("SELECT count(*) n FROM site_campaigns").first("n")).toBe(1);
  });

  it("tells the system from the file ending only", () => {
    expect(installerPlatform(FILE)).toBe("Windows");
    expect(installerPlatform(FILE.replace(".exe", "-arm64.dmg"))).toBe("macOS");
    expect(installerPlatform(FILE.replace(".exe", ".AppImage"))).toBe("Linux");
    expect(installerPlatform(FILE.replace(".exe", ".apk"))).toBe("Android");
    expect(installerPlatform(FILE.replace(".exe", ".zip"))).toBeNull();
    expect(looksLikeBot(BROWSER)).toBe(false);
  });

  it("the owner report lists counts by day, system and campaign, for admins only", async () => {
    await env.DB.prepare("INSERT INTO site_campaigns(id,source,campaign,created_at,code) VALUES(7,'reddit','launch',0,'k7qm2x')").run();
    const today = new Date().toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO site_link_downloads VALUES(?,7,'macOS',3),(?,0,'Windows',2)").bind(today, today).run();
    expect((await SELF.fetch("https://test.local/admin/analytics/website-downloads?days=7")).status).toBe(401);
    const token = issueTestSession(await createTestAccount({ githubId: "424242" }));
    const res = await SELF.fetch("https://test.local/admin/analytics/website-downloads?days=7", { headers: { Authorization: `Bearer ${await token}` } });
    expect(res.status).toBe(200);
    const body = await res.json() as { rows: unknown[] };
    expect(body.rows).toEqual([
      { day: today, platform: "Windows", source: "", campaign: "", downloads: 2 },
      { day: today, platform: "macOS", source: "reddit", campaign: "launch", downloads: 3 },
    ]);
  });
});
