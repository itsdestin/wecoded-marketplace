import { Hono } from "hono";
import type { HonoEnv } from "../types";
import { cachedText } from "../lib/kv-cache";

export const statsRoutes = new Hono<HonoEnv>();

interface PluginAgg { installs: number; thumbs_up: number; thumbs_down: number }
interface ThemeAgg { likes: number; installs: number }

// Task 22: the app records a theme install under a `theme:<slug>` plugin id,
// because `installs` is one table for both kinds. Everything below keys off
// this one constant so the split is stated once.
const THEME_ID_PREFIX = "theme:";

// WHY a shared cached copy: this route is public, unauthenticated and runs three
// whole-table scans, so a loop of requests could burn the day's database read
// allowance. Everyone now shares one answer that is at most half an hour old.
// WHY half an hour: each refresh is one KV save per region, and the free plan allows
// about 1,000 saves a day across the whole account. Two minutes used up to 720.
export const DEFAULT_STATS_TTL_SEC = 1800;

statsRoutes.get("/stats", async (c) => {
  const ttl = c.env.STATS_CACHE_TTL_SEC !== undefined ? Number(c.env.STATS_CACHE_TTL_SEC) : DEFAULT_STATS_TTL_SEC;
  const body = await cachedText(c.env.CATALOG_KV, "stats:v1", Number.isFinite(ttl) ? ttl : DEFAULT_STATS_TTL_SEC, () => computeStats(c.env.DB));
  c.header("Cache-Control", "public, max-age=300");
  c.header("Content-Type", "application/json");
  return c.body(body);
});

async function computeStats(db: D1Database): Promise<string> {
  const installRows = await db
    .prepare("SELECT plugin_id, COUNT(*) AS n FROM installs GROUP BY plugin_id")
    .all<{ plugin_id: string; n: number }>();
  const likeRows = await db
    .prepare("SELECT theme_id, COUNT(*) AS n FROM theme_likes GROUP BY theme_id")
    .all<{ theme_id: string; n: number }>();
  // Marketplace overhaul: one-tap votes. SUM over CASE keeps it one GROUP BY.
  const thumbRows = await db
    .prepare(
      `SELECT plugin_id,
              SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END) AS up,
              SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END) AS down
       FROM thumbs GROUP BY plugin_id`
    )
    .all<{ plugin_id: string; up: number; down: number }>();

  // Every entry carries every field: MarketplaceCard reads thumbs_up/thumbs_down
  // straight off the object, so a partially-seeded entry would render undefined.
  const EMPTY: PluginAgg = { installs: 0, thumbs_up: 0, thumbs_down: 0 };
  // Same reasoning for themes: MarketplaceCard reads .installs and .likes off
  // the object, so an entry seeded by only one of the two queries still needs
  // both fields present.
  const EMPTY_THEME: ThemeAgg = { likes: 0, installs: 0 };
  const themes: Record<string, ThemeAgg> = {};

  const plugins: Record<string, PluginAgg> = {};
  for (const r of installRows.results) {
    // A `theme:` row belongs to themes[] ONLY. Leaving it in plugins[] as well
    // would report the same install twice under two different ids.
    if (r.plugin_id.startsWith(THEME_ID_PREFIX)) {
      const slug = r.plugin_id.slice(THEME_ID_PREFIX.length);
      if (!slug) continue; // a bare "theme:" names nothing — drop it
      themes[slug] = { ...EMPTY_THEME, installs: r.n };
      continue;
    }
    plugins[r.plugin_id] = { ...EMPTY, installs: r.n };
  }
  for (const r of thumbRows.results) {
    const entry = plugins[r.plugin_id] ?? { ...EMPTY };
    entry.thumbs_up = r.up;
    entry.thumbs_down = r.down;
    plugins[r.plugin_id] = entry;
  }

  for (const r of likeRows.results) {
    const entry = themes[r.theme_id] ?? { ...EMPTY_THEME };
    entry.likes = r.n;
    themes[r.theme_id] = entry;
  }

  return JSON.stringify({
    generated_at: Math.floor(Date.now() / 1000),
    plugins,
    themes,
  });
}
