// Card #365 (Destin: "i dont see where the downloads wouldve come from with website analytics alone"): the
// website's download buttons go through https://api.youcoded.ai/dl?to=<GitHub installer address>, which counts
// one download and sends the browser straight on to that same GitHub file. The app's own updates never come here,
// so this counts real downloads from the site, not updates.
//
// What is stored: a count per UTC day, campaign and system. Never the address, browser, visit or the file name.
// What is NOT counted (the person is still sent on): bots and link previews by their browser name, a HEAD request,
// anyone past the shared per-address limit, and every request while website analytics is switched off.
import { Hono } from 'hono';
import { requireAdminAuth } from '../auth/admin-middleware';
import { requireAdminAccount } from '../auth/admin';
import type { HonoEnv } from '../types';
import { DAY, dayOf, fail, labels, campaignCode } from './validation';

export const RELEASES_PAGE = 'https://github.com/itsdestin/youcoded/releases';
type Platform = 'Windows' | 'macOS' | 'Linux' | 'Android';

// Only an installer on this project's GitHub releases: anything else would make the link an open redirect.
// The system comes from the file's ending, never from anything the page says.
export function installerPlatform(to: string | undefined): Platform | null {
  if (!to) return null;
  try {
    const url = new URL(to);
    // WHY href === to: only an address already in its exact, normal form is accepted, so what was checked is exactly
    // what the browser is sent to. Parsing quietly drops tabs and line breaks, which would then break the redirect.
    if (url.href !== to) return null;
    if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash) return null;
    const m = /^\/itsdestin\/youcoded\/releases\/download\/[A-Za-z0-9._-]{1,64}\/[A-Za-z0-9._-]{1,160}\.(exe|dmg|AppImage|deb|rpm|pacman|apk)$/.exec(url.pathname);
    if (!m) return null;
    const ext = m[1]!.toLowerCase();
    return ext === 'exe' ? 'Windows' : ext === 'dmg' ? 'macOS' : ext === 'apk' ? 'Android' : 'Linux';
  } catch { return null; }
}

// WHY by browser name: crawlers, link previews and command-line fetchers announce themselves; real browsers do not
// contain these words. A missing browser name is a script, not a person.
const BOT_RE = /bot|crawl|spider|slurp|preview|fetch|curl|wget|python|java\/|go-http|httpclient|okhttp|axios|node-fetch|undici|headless|lighthouse|facebookexternalhit|whatsapp|telegram|discord|slack|skype|embedly|vkshare|pinterest|bingpreview|scan|monitor|check/i;
export const looksLikeBot = (agent: string | undefined) => !agent || agent.length > 512 || BOT_RE.test(agent);

async function underLimit(c: any): Promise<boolean> {
  const limiter = c.env.EVENT_RATE_LIMITER as RateLimit | undefined;
  if (!limiter) return true; // tests and local runs have no limiter binding
  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  try { return (await limiter.limit({ key: `dl:${ip}` })).success; } catch { return true; }
}

async function count(c: any, platform: Platform): Promise<void> {
  const db = c.env.DB as D1Database;
  const code = c.req.query('c'), source = c.req.query('s') ?? null, campaign = c.req.query('cp') ?? null;
  // The campaign is looked up, never created: a made-up code or label counts as untagged.
  let campaignId = 0;
  if (campaignCode(code)) {
    campaignId = (await db.prepare('SELECT id FROM site_campaigns WHERE code=?').bind(code).first<{ id: number }>())?.id ?? 0;
  } else if (source && campaign && labels(source) && labels(campaign)) {
    campaignId = (await db.prepare('SELECT id FROM site_campaigns WHERE source=? AND campaign=?').bind(source, campaign).first<{ id: number }>())?.id ?? 0;
  }
  const day = dayOf(Math.floor(Date.now() / 1000));
  await db.prepare(`INSERT INTO site_link_downloads(day,campaign_id,platform,downloads) VALUES(?,?,?,1)
    ON CONFLICT(day,campaign_id,platform) DO UPDATE SET downloads=downloads+1`).bind(day, campaignId, platform).run();
}

export const downloadLinkRoutes = new Hono<HonoEnv>();

downloadLinkRoutes.on(['GET', 'HEAD'], '/dl', async (c) => {
  const to = c.req.query('to');
  const platform = installerPlatform(to);
  // A bad or missing address still takes the person somewhere useful: the releases page.
  if (!platform) return c.redirect(RELEASES_PAGE, 302);
  if (c.req.method === 'GET' && c.env.SITE_ANALYTICS_ENABLED === '1' && !looksLikeBot(c.req.header('User-Agent')) && await underLimit(c)) {
    // WHY after the answer (waitUntil): the download must never wait on, or fail because of, the count.
    const work = count(c, platform).catch((err) => console.error('download count failed:', err instanceof Error ? err.message : String(err)));
    try { c.executionCtx.waitUntil(work); } catch { await work; }
  }
  c.header('Cache-Control', 'no-store'); // every press must reach us to be counted
  c.header('Referrer-Policy', 'no-referrer');
  return c.redirect(to!, 302);
});

// Owner report: GET /admin/analytics/website-downloads?days=30 → rows {day, platform, source, campaign, downloads}.
downloadLinkRoutes.get('/admin/analytics/website-downloads', requireAdminAuth, async (c) => {
  await requireAdminAccount(c);
  const days = Number(c.req.query('days') ?? '90');
  if (!Number.isInteger(days) || days < 1 || days > 90) throw fail(400, 'invalid_query');
  const now = Math.floor(Date.now() / 1000), start = dayOf(now - (days - 1) * DAY);
  const rows = (await c.env.DB.prepare(`SELECT d.day,d.platform,coalesce(c.source,'') source,coalesce(c.campaign,'') campaign,d.downloads
    FROM site_link_downloads d LEFT JOIN site_campaigns c ON c.id=d.campaign_id WHERE d.day>=? ORDER BY d.day,d.platform`).bind(start)
    .all<{ day: string; platform: string; source: string; campaign: string; downloads: number }>()).results;
  return c.json({ version: 1, start, enabled: c.env.SITE_ANALYTICS_ENABLED === '1', rows });
});
