// Tiny fetch helpers — no deps, like scripts/sync.js. GitHub calls are
// authenticated (60/hr unauthenticated is not survivable) and rate-limit aware:
// below 200 remaining we stop rather than get banned. The budget is 1,000/hr per
// repository for Actions' GITHUB_TOKEN, so hitting this is a signal that the
// "only re-read what changed" skip has stopped working — not a reason to raise it.
export class RateLimited extends Error {}

async function check(res, url) {
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`);
  return res;
}

export async function getJson(url, { headers = {} } = {}) {
  return (await check(await fetch(url, { headers }), url)).json();
}
export async function getText(url, { headers = {} } = {}) {
  return (await check(await fetch(url, { headers }), url)).text();
}
export async function postJson(url, body, { headers = {} } = {}) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${url} → ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

const GH_API = "https://api.github.com";
export const github = Object.assign(async function github(pathOrUrl) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is required for GitHub API calls");
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${GH_API}${pathOrUrl}`;
  // A dropped connection makes fetch throw rather than answer; it is held as `down` so it can be retried too.
  const ask = () => fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "wecoded-catalog" } })
    .catch((err) => ({ down: err }));
  let res = await ask();
  // WHY: one brief hiccup (a 502, then a dropped connection, on one of ~170 lookups, both seen 2026-12-19) failed
  // a whole source and emailed Destin. Two more tries, a few seconds apart; a real outage still fails the run.
  // WHY `outage`: some callers carry on after a failure, ~420 calls in a row; waiting on each would outlast the
  // job's 30 minutes. Once every try of one call has failed, later calls get a single try.
  for (const ms of github.outage ? [] : github.retryWaitsMs) {
    if (!res.down && res.status < 500) break;
    await new Promise((r) => setTimeout(r, ms));
    res = await ask();
  }
  if (res.down || res.status >= 500) github.outage = true;
  if (res.down) throw res.down;
  const remaining = Number(res.headers.get("x-ratelimit-remaining") ?? "1000");
  github.remaining = remaining;
  if (res.status === 403 && remaining === 0) throw new RateLimited(`GitHub rate limit hit (resets ${res.headers.get("x-ratelimit-reset")})`);
  if (remaining < 200) throw new RateLimited(`GitHub rate limit nearly exhausted (${remaining} left)`);
  if (res.status === 404) return null;
  // WHY the status on the error: a caller may need to tell "this does not exist" (422 for an unknown
  // commit name) from "GitHub is having trouble" (5xx), which must still fail the run.
  if (!res.ok) throw Object.assign(new Error(`GET ${url} → ${res.status}`), { status: res.status });
  return res.json();
}, { remaining: Infinity, retryWaitsMs: [2000, 5000], outage: false });

export function githubRaw(owner, repo, sha, path) {
  return getText(`https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${path}`);
}
