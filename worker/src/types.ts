export interface Env {
  DB: D1Database;
  AI: Ai;
  // Single global PresenceRoom Durable Object (friends-only presence fan-out,
  // challenge relay, last_seen_at writes — spec §3). Bound in wrangler.toml.
  PRESENCE: DurableObjectNamespace;
  // Per-account SyncGroupRoom Durable Object (idFromName(userId)) — relays
  // metadata-only "space-updated" signals between a user's own devices so
  // pulls happen instantly instead of waiting for the 120s poll (SyncHub §6).
  SYNC_HUB: DurableObjectNamespace;
  // Versus-game relay rooms. Binding names are what partyserver turns into the
  // URL name (CONNECTFOUR -> /parties/connectfour/<room>), so do not rename.
  CONNECTFOUR: DurableObjectNamespace;
  CHESS: DurableObjectNamespace;
  // Mesh relay (src/mesh/). OPTIONAL and gated: routes exist only when MESH_RELAY_ENABLED is
  // exactly "1" ("0" in production wrangler.toml, "1" in [env.test]); otherwise every relay path is a 404
  // and no Durable Object is created. MESH_ALLOWED_ROOMS (comma-separated room ids) optionally
  // restricts a test relay to named sets.
  MESH_RELAY?: DurableObjectNamespace;
  MESH_RELAY_ENABLED?: string;
  MESH_ALLOWED_ROOMS?: string;
  // Explicit relay mode: "off" | "allowlist" (default when unset) | "open" (NOT implemented: treated as off) | "test-open"
  // (tests only: any valid room, no limiter required). See src/mesh/routes.ts meshMode().
  MESH_RELAY_MODE?: string;
  // Public ("open") mode only (src/mesh/create.ts, registry.ts). Secret for the stateless creation challenge (set as a Worker secret,
  // 16+ characters; without it nobody can create a set). Ceilings on NEW sets and the proof-of-work difficulty are optional overrides.
  MESH_CHALLENGE_SECRET?: string;
  MESH_MAX_SETS?: string;
  MESH_MAX_BYTES?: string;
  MESH_POW_BITS?: string;
  MESH_MAX_CREATES_PER_HOUR?: string;
  MESH_SWEEP_BATCH?: string; // rows the hourly sweep asks about per run (default 12; about 200 on the paid plan)
  MESH_POW_FLOOR_BITS?: string; // tests only (see src/mesh/create.ts); never set in production
  // The relay's own rate-limit bindings (not the analytics one): connections / meetings, and set creation.
  MESH_RATE_LIMITER?: RateLimit;
  MESH_CREATE_LIMITER?: RateLimit;
  // Optional: omitted in [env.test] (vitest-pool-workers can't resolve AE binding).
  // All callers must use env.APP_ANALYTICS?.writeDataPoint() to stay test-safe.
  APP_ANALYTICS?: AnalyticsEngineDataset;
  GH_CLIENT_ID: string;
  GH_CLIENT_SECRET: string;
  ADMIN_USER_IDS: string;  // comma-separated GitHub numeric ids (matched via identities — see src/auth/admin.ts)
  // Cloudflare Analytics Engine SQL API credentials used ONLY by admin analytics
  // routes. CF_ANALYTICS_TOKEN is a narrow-scope token (Analytics Engine: Read)
  // distinct from the broader CF_API_TOKEN used by CI for `wrangler deploy`.
  CF_ACCOUNT_ID: string;
  CF_ANALYTICS_TOKEN: string;
  // ISO-8601 timestamp of when the device-id-keyed client became dominant.
  // Empty string until Task 16 sets it — queries treat "" as epoch (no filter).
  CUTOVER_TIMESTAMP: string;
  // Comma-separated 64-hex SHA-256 hashes of known dev/admin device IDs.
  // Set via `wrangler secret put KNOWN_DEV_DEVICES` (Task 15) — absent until then.
  // adminFilterClause() uses these to exclude dev traffic from analytics queries.
  KNOWN_DEV_DEVICES?: string;
  // Presence ghost-socket staleness threshold in ms. Set ONLY in [env.test.vars]
  // so eviction is reachable in a test run; production omits it and uses the
  // generous in-code rollout default (presence-room.ts STALE_DEFAULT_MS).
  PRESENCE_STALE_MS?: string;
  // Shared secret the catalog-ingest GitHub Action presents on
  // POST /admin/catalog/*. Set by CI (wrangler secret put); [env.test.vars]
  // carries a fixed test value. Empty/absent -> those routes answer 503.
  CATALOG_INGEST_TOKEN?: string;
  // Kill switch for GET /catalog. "0" -> 503, which both clients already handle by
  // falling back to index.json. A bad ingest run reaches every device within the
  // hour; this is the way to stop it with a commit instead of a code change.
  CATALOG_ENABLED?: string;
  // Where the pre-built catalog object lives. OPTIONAL on purpose: GET /catalog
  // falls back to assembling the body out of D1 when the namespace is absent or
  // empty, so an unprovisioned binding degrades to slower, never to broken.
  CATALOG_KV?: KVNamespace;
  // How long a lone head-to-head report waits for its partner, in ms (games
  // §6.2). Set ONLY in [env.test.vars] so the attestation timeout is reachable
  // inside a test run; production omits it and uses the in-code default
  // (presence-room.ts RESULT_TIMEOUT_MS).
  GAME_RESULT_TIMEOUT_MS?: string;
  // OFF by default; a server-only secret derives irreversible page keys and signs capabilities.
  SITE_ANALYTICS_ENABLED?: string;
  SITE_ANALYTICS_SECRET?: string;
  SITE_CAMPAIGN_CAPACITY?: string;
  // "1" = refuse sign-ins that are not bound to the starting computer (card #55).
  // Leave unset until every supported app sends a loopback port; see auth/device-flow.ts.
  REQUIRE_LOOPBACK_SIGNIN?: string;
  // Phone alert channel for the hourly attack alarms (src/security/alarms.ts). Secret, pushed by CI
  // from repo secret NTFY_TOPIC; unset -> alarms only go to the server log.
  NTFY_TOPIC?: string;
  // Optional overrides for the alarm thresholds (per hour). Unset -> the defaults in alarms.ts.
  ALARM_SIGNIN_START_LIMIT?: string;
  ALARM_NEW_SESSION_LIMIT?: string;
  ALARM_GAME_TICKET_LIMIT?: string;
  // Seconds GET /stats may be served from the KV copy (default 300). "0" disables
  // the cache; tests set it so data changes show up at once.
  STATS_CACHE_TTL_SEC?: string;
  // Where the list of real theme names comes from (the community theme registry).
  // Empty/unset -> theme names are only format-checked. Cached in KV for an hour.
  THEME_REGISTRY_URL?: string;
  // Comma-separated GitHub token scopes the admin X-GitHub-PAT path must carry
  // (e.g. "repo"). Unset -> any token GitHub accepts for the admin's account, as before.
  // DO NOT SET if an admin uses a fine-grained token: GitHub sends no scope header for those, so
  // every one would be refused. Only classic tokens carry scopes.
  ADMIN_PAT_REQUIRED_SCOPES?: string;
  // Workers rate-limiting binding (wrangler.toml [[ratelimits]]): per internet
  // address, per minute, for the public analytics write paths (app check-ins
  // and website visits). Optional: omitted in [env.test].
  EVENT_RATE_LIMITER?: RateLimit;
}

// NOTE: full-row interfaces (UserRow/IdentityRow/SessionRow/RatingRow) used to
// live here and were removed 2026-07-22 as dead code. Every query in this worker
// declares its own inline shape for just the columns it SELECTs (e.g.
// `.first<{ user_id: string; last_used_at: number }>()` in auth/sessions.ts),
// so the whole-row types were never referenced. Keep that convention — an
// inline shape can't drift out of sync with the columns its query asks for.

export type HonoEnv = { Bindings: Env; Variables: { userId: string } };
