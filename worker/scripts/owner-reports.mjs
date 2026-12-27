#!/usr/bin/env node
// The owner's queue, using the GitHub sign-in `gh` already has.
//   node scripts/owner-reports.mjs                        reported assistant replies, oldest first
//   node scripts/owner-reports.mjs resolve <id>           take one off the list
//   node scripts/owner-reports.mjs delete-account <name>  a deletion asked for by email, once they proved the GitHub account is theirs
import { execFileSync } from "node:child_process";

const [cmd = "list", arg] = process.argv.slice(2);
const routes = {
  list: ["GET", "/admin/ai-reply-reports"],
  resolve: ["POST", `/admin/ai-reply-reports/${encodeURIComponent(arg ?? "")}/resolve`],
  "delete-account": ["DELETE", `/admin/accounts/${encodeURIComponent(arg ?? "")}`],
};
if (!routes[cmd] || (cmd !== "list" && !arg)) { console.error("usage: owner-reports.mjs [list | resolve <id> | delete-account <github name>]"); process.exit(2); }
const [method, path] = routes[cmd];
const pat = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
const res = await fetch(`https://api.youcoded.ai${path}`, { method, headers: { "X-GitHub-PAT": pat } });
if (!res.ok) { console.error(`failed: ${res.status} ${await res.text()}`); process.exit(1); }
if (cmd !== "list") console.log("done");
else {
  const { reports } = await res.json();
  if (!reports.length) console.log("No open reports.");
  for (const r of reports) console.log(`\n${r.id} · ${new Date(r.created_at * 1000).toISOString().slice(0, 10)}\nNote: ${r.reason ?? "(none)"}\n${r.reply}`);
}
