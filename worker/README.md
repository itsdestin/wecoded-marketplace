# Marketplace Worker

Cloudflare Worker backing install tracking, **thumbs + comments**, and theme likes for the YouCoded marketplace.

## Local dev

```bash
npm ci
npm run db:migrate:local
npm run dev
```

Worker runs at http://localhost:8787. The D1 `marketplace` DB is miniflare-local; data does NOT hit production.

## Tests

```bash
npm test         # run once
npm run test:watch
```

Tests use `@cloudflare/vitest-pool-workers` against a miniflare D1 with migrations applied fresh per run.

## Deployment

Automatic on push to `master` when `worker/**` changes. Manual: `npm run deploy` with `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` set.

## Secrets

Set via `wrangler secret put <name>`:
- `GH_CLIENT_ID` — GitHub OAuth App client ID
- `GH_CLIENT_SECRET` — GitHub OAuth App client secret
- `ADMIN_USER_IDS` — comma-separated GitHub numeric ids who can use `/admin/*` (matched against the caller's GitHub identity via the `identities` table — see `src/auth/admin.ts`)

## Tail logs

```bash
npx wrangler tail
```

## Reset a single user's sessions (if a token leaks)

`user_id` is the opaque platform account id (`acct_<hex>`), not a `github:<id>`. Look it up from the caller's GitHub numeric id via the `identities` table if needed.

```bash
npx wrangler d1 execute marketplace --remote --command \
  "DELETE FROM sessions WHERE user_id = 'acct_<hex>';"
```

## Moderation workflow

Star reviews and reports on them are retired. Their tables stay for account export and deletion.

### Item reports (a skill, plugin or theme itself)

The app's Report button on an item's page posts `POST /reports/item` (`{item_kind: 'plugin'|'theme', item_id, reason?}`).

1. Queue: `GET /admin/item-reports` (open reports, oldest first; admin bearer token or `X-GitHub-PAT`). New ones are pushed hourly on the alarm channel.
2. Decide: take the item down by its own route if warranted.
3. Clear it: `POST /admin/item-reports/<id>/resolve` with `{"resolution": "dismissed"}` or `{"resolution": "removed"}`.

### Comments (marketplace overhaul)

A person deletes their own with `DELETE /comments/<id>` (a real delete) and reports another's with
`POST /reports/comment` (`{comment_id, reason?}`; no app buttons yet). Three different people reporting one
comment hides it until an admin decides.

1. Queue: `GET /admin/comment-reports` (open reports with the comment's words, oldest first). They are counted in the
   same hourly alarm as item reports.
2. Decide: `POST /admin/comment-reports/<id>/resolve` with `{"resolution": "removed"}` (hides it) or
   `{"resolution": "dismissed"}` (shows it again if the reports hid it; reports cannot hide it a second time).
   Either closes every open report on that comment.

The recent-comments list catches what nobody reports:

- `GET /admin/comments` — the 100 most recent visible comments, newest first. Add `?hidden=1`
  to see what has already been taken down, `?limit=` up to 500.
- `DELETE /admin/comments/<id>` — hides one. Returns `404` if the id is unknown, so a stale
  list reports itself instead of claiming success.

Both need an admin GitHub identity, the same gate as the item-report queue. Hiding sets
`hidden = 1` and **never deletes the row** — a mistaken takedown is reversible and the row is
the only record the comment existed.

`POST /comments` runs the `llama-guard-3-8b` classifier; flagged text is
stored with `hidden = 1` and never listed by `GET /comments/<id>`. Note the classifier
**fails open** when the AI binding is missing, and it is missing under test — so this path is
only ever exercised in production, which is exactly why the admin routes above exist.

Thumbs (`POST /thumbs`) carry no text and are not classified; they are install-gated instead
(one vote per account per plugin, `value: null` clears it).

### Catalog

- `GET /admin/catalog/health` — is the catalog still being fed? Reports the catalog version
  and, per source, how many listings are live, when its last ingest run finished, and what
  that run retired. Same admin GitHub identity as the takedown routes above. A stalled ingest
  raises no error anywhere — the rows simply stop changing — so a `lastFinishedAt` that is
  hours old is the only tell. (GitHub also disables a repo's `schedule:` triggers after 60
  days of no activity.)
- `POST /admin/catalog/upsert` / `POST /admin/catalog/finish` / `GET /admin/catalog/shas` —
  the hourly ingest job's own routes. Gated by the `CATALOG_INGEST_TOKEN` shared secret in the
  `X-Catalog-Token` header, not by an admin session: the caller is a GitHub Action.

## D1 backups

D1 auto-snapshots on paid plans; on free plan, export weekly:

```bash
npx wrangler d1 export marketplace --remote --output marketplace-$(date +%F).sql
```
