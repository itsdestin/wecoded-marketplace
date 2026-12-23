// The workflow's runner: reads ONE pull request through the GitHub API as DATA and hands it to check-pr.mjs.
//
// Run by .github/workflows/pages-pr-check.yml from a checkout of the BASE branch only. This file never reads a
// file from the pull request's own tree on disk and never executes anything the pull request contains: every byte
// of the submission arrives as an API answer (blobs) and goes straight into the validator as data.
//
// AUTOMATIC MERGING IS OFF AND CANNOT BE TURNED ON FROM HERE. `api.merge` below always throws, and the check is
// always called with autoMerge false. The owner has not approved automatic merging (design 9.1 item 13 / the
// first-real-page rule). Turning it on is a deliberate code change plus a workflow change, both reviewed, and
// tests in scripts/pages/test/workflow.test.mjs fail until that is done on purpose.
import fs from "node:fs";
import { runCheck, PATH_RE } from "./check-pr.mjs";

const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const MAX_BLOB = 30 * 1024 * 1024;

/** @param {{fetchImpl?: typeof fetch, token: string, repo: string, prNumber: number, headRepo: string, baseSha: string}} ctx */
export function makeApi(ctx) {
  const { token, repo, prNumber, headRepo, baseSha } = ctx;
  const f = ctx.fetchImpl ?? fetch;
  if (!REPO_RE.test(repo) || !REPO_RE.test(headRepo) || !SHA_RE.test(baseSha) || !Number.isInteger(prNumber) || prNumber < 1) throw new Error("bad context");
  const call = async (method, path, body) => {
    const res = await f(`https://api.github.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "wecoded-pages-check", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const ok = (r, what) => { if (r.status !== 200) throw new Error(`${what}: ${r.status}`); return r.json; };
  let files = [];
  const entries = new Map(); // path -> {sha, size, mode, type} from the head repo's git tree, walked folder by folder

  return {
    async headSha() { const pr = ok(await call("GET", `/repos/${repo}/pulls/${prNumber}`), "pull request"); return pr?.head?.sha; },
    async listFiles() {
      const list = ok(await call("GET", `/repos/${repo}/pulls/${prNumber}/files?per_page=100`), "file list");
      files = Array.isArray(list) ? list : [];
      return { files, truncated: files.length >= 100 };
    },
    // WHY a walk and not the recursive tree: the head repo is the sender's fork of this whole repository; only the
    // two paths being judged are read, one folder level at a time.
    async tree(sha) {
      if (!SHA_RE.test(sha)) throw new Error("bad sha");
      const out = [];
      for (const f of files) {
        if (!PATH_RE.test(f?.filename ?? "")) continue;
        const segs = f.filename.split("/");
        let treeSha = sha;
        let hit = null;
        for (let i = 0; i < segs.length; i++) {
          const t = ok(await call("GET", `/repos/${headRepo}/git/trees/${treeSha}`), "tree");
          if (t.truncated) throw new Error("tree truncated");
          const e = (t.tree ?? []).find((x) => x.path === segs[i]);
          if (!e) { hit = null; break; }
          hit = e; treeSha = e.sha;
        }
        if (hit) { out.push({ path: f.filename, mode: hit.mode, type: hit.type }); entries.set(f.filename, hit); }
      }
      return out;
    },
    async blob(path, _sha) {
      const e = entries.get(path);
      if (!e || e.type !== "blob" || !SHA_RE.test(e.sha)) throw new Error("not a plain file");
      if (typeof e.size === "number" && e.size > MAX_BLOB) throw new Error("too large");
      const b = ok(await call("GET", `/repos/${headRepo}/git/blobs/${e.sha}`), "blob");
      if (b.encoding !== "base64") throw new Error("unexpected encoding");
      return Buffer.from(b.content, "base64");
    },
    // null ONLY for a clean "no such page"; anything else that is not an answer throws (checker treats a throw as "unknown").
    async baseOwners(id) {
      if (!/^[a-z0-9][a-z0-9-]{0,56}-[a-z0-9]{6}$/.test(id)) throw new Error("bad id");
      const r = await call("GET", `/repos/${repo}/contents/pages/${id}/meta.json?ref=${baseSha}`);
      if (r.status === 404) return null;
      const j = ok(r, "base meta.json");
      const owner = JSON.parse(Buffer.from(j.content ?? "", "base64").toString("utf8"))?.owner;
      if (typeof owner !== "string" || !LOGIN_RE.test(owner)) throw new Error("base owner unreadable");
      return owner;
    },
    // From the BASE checkout this file runs in, never from the pull request.
    async listedIds() { return new Set(JSON.parse(fs.readFileSync(new URL("../../index.json", import.meta.url), "utf8")).map((e) => e.id)); },
    // HARD-DISABLED. See the header: nothing in this workflow may merge.
    async merge() { throw new Error("automatic merging is not enabled"); },
    async comment(text) { await call("POST", `/repos/${repo}/issues/${prNumber}/comments`, { body: text.slice(0, 4000) }); },
    async label(name) { await call("POST", `/repos/${repo}/issues/${prNumber}/labels`, { labels: [name] }); },
  };
}

// Entry point (only when run directly). Every value comes from env, never from the shell line.
if (import.meta.url === `file://${process.argv[1]}`) {
  const author = process.env.PR_AUTHOR ?? "";
  if (!LOGIN_RE.test(author)) { console.error("bad author"); process.exit(1); }
  const api = makeApi({
    token: process.env.GH_TOKEN ?? "", repo: process.env.REPO ?? "", prNumber: Number(process.env.PR_NUMBER), headRepo: process.env.HEAD_REPO ?? "", baseSha: process.env.BASE_SHA ?? "",
  });
  // autoMerge is NOT passed: check-and-comment only.
  const result = await runCheck(api, author, {});
  console.log(JSON.stringify({ merged: result.merged, checked: result.checked, reason: result.reason }));
}
