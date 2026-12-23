# What merging `session/polish-campaign` would change (not merged, not deployed)

Merging to `master` deploys the server and applies one database change (a new, empty table) by itself.

## What people would notice

| Where | Before | After | Who |
|---|---|---|---|
| Todoist in the Marketplace | Install button that always failed | "Coming soon" | every app version, within about an hour |
| Messaging listing | said SMS and iMessage | says Google Messages on a Windows computer | every app version, within about an hour |
| Marketplace, "Newest first" (app 1.3.6) | plugins are not reordered at all | a plugin whose files change after the merge moves to the top | 1.3.6 |
| Sharing a page with "Everyone" | refused: "not taking pages yet" | opens a **public** request on GitHub from the person's account. Nothing is listed until you merge it by hand | the next app version (1.3.6 has no page sharing) |
| Update notices | a change to any plugin in a shared repository can count as an update to all of them | only a change to that plugin's own folder, for installs made from then on | the next app version |

## New on the server, nothing to see yet

- **Delete your own comment, report someone else's.** No app has the buttons yet. Deleting is permanent. When three different people report one comment it is hidden until you decide; dismissing shows it again, and it cannot be hidden by reports a second time. Your phone alert counts these reports with the others. There is no screen for the queue yet (`GET /admin/comment-reports`, `POST /admin/comment-reports/:id/resolve`).
- **"Originally forked from" / "See variants" data.** A plugin can declare `basedOn` in its `plugin.json`. None does yet, and the app's publisher does not write it yet.
- **"Recently updated" dates.** Recorded from the merge on; nothing gets a date backwards in time.

## Not changed by merging

- **The featured list.** The proposed one is `featured.proposed.json`; `featured.json` is as it was. Approving it means replacing one with the other.
- **Page Builder** (0.3.0 to 0.7.0): built into the app at a fixed copy, so it reaches people with the next app update.
- **The security warning (vite):** the fix is in test tools only. The affected part was never in the running server.

## Undoing it

Revert the merge and push; the old server code redeploys. The new table can stay, empty or not (`DROP TABLE comment_reports;` removes it). Two things do not come back: a comment someone deleted, and a page request someone already opened.

The first hourly catalog run can fail once if it starts before the deploy finishes; the next one succeeds.
