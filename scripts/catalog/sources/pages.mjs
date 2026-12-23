// The pages source: one catalog row per folder of `pages/<id>/` in THIS repository.
//
// WHY it follows the other sources exactly (a pure `normalise` + a `collect`, rows through
// makeEntry, the skip key `<commit>:<scan rules>`, retire list computed by build.mjs) and does
// not invent a second index: the app, the ratings and the install counts already read ONE catalog.
//
// What a row is made from, and what it is NEVER made from:
//   - package.page and meta.json, re-validated here with the same twin the PR check uses. A folder
//     that fails validation emits no row (it is simply retired; the mass-retire guard covers a bad run).
//   - `author` / owner = the GitHub login of whoever FIRST merged the folder (the pull request's author,
//     taken from the merge history). It is never read from the package or from meta.json: a stranger
//     cannot claim to be someone else, and meta.json's own owner must agree with the history or the row
//     is dropped.
// Rule 3 (docs/catalog.md): nothing in a row may move by itself. Every field below comes from the two
// files or from commit ids, never from a clock, a star count or a download total.
import { createHash } from "node:crypto";
import { github } from "../lib/http.mjs";
import { makeEntry } from "../lib/entry.mjs";
import { skipKey, SCAN_RULES_VERSION } from "../lib/capabilities.mjs";
import { validatePackage, deriveMeta, reservedProblem, PackageError } from "../../pages/validate-package.mjs";

export const REPO = "itsdestin/wecoded-marketplace";
const BRANCH = "master";
/** WHY exported: build.mjs treats "0 rows" as a broken source for every other source. A marketplace
 *  with no public pages yet is a normal, healthy state, so this source says so itself. */
export const mayBeEmpty = true;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const FOLDER_FILE_RE = /^pages\/([a-z0-9][a-z0-9-]{0,56}-[a-z0-9]{6})\/(package\.page|meta\.json)$/;
const MAX_PACKAGE_BYTES = 30 * 1024 * 1024;
const MAX_META_BYTES = 64 * 1024;
/** How many connection lines a row carries (the app caps what it reads again). */
const MAX_CONNECTIONS = 40;
const MAX_CONNECTIONS_JSON = 24 * 1024;

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** The connection lines of page.json as DATA for the app to parse with its own parser; capped so a
 *  hostile or huge page cannot bloat the catalog every device downloads. */
function connectionsOf(pageJson) {
  const raw = Array.isArray(pageJson?.connections) ? pageJson.connections.slice(0, MAX_CONNECTIONS) : [];
  const kept = raw.filter((c) => c && typeof c === "object" && !Array.isArray(c) && typeof c.kind === "string");
  return JSON.stringify(kept).length <= MAX_CONNECTIONS_JSON ? kept : [];
}

/**
 * Pure: turn already-fetched page folders into catalog rows. Returns [] entries for anything that
 * does not verify (and says why in `problems`, for the log).
 * @param {{id:string, metaText:string, pkgBytes:Buffer, owner:string, sourceCommit:string}[]} pages
 */
export function normalise(pages) {
  const entries = [];
  const problems = [];
  for (const p of pages) {
    try {
      if (!LOGIN_RE.test(p.owner ?? "")) throw new Error("no verified owner in the merge history");
      if (!/^[0-9a-f]{40}$/.test(p.sourceCommit ?? "")) throw new Error("no source commit");
      const result = validatePackage(p.pkgBytes, { appVersion: "999.0.0" });
      if (result.pkg.id !== p.id) throw new Error("package id does not match its folder");
      const bad = reservedProblem(result.pkg);
      if (bad) throw new Error(bad);
      let meta;
      try { meta = JSON.parse(p.metaText); } catch { throw new Error("meta.json is not JSON"); }
      // The folder's own meta.json must say exactly what the package implies, with the HISTORY's owner.
      const expected = deriveMeta(result, p.owner);
      if (JSON.stringify(sortDeep(meta)) !== JSON.stringify(sortDeep(expected))) throw new Error("meta.json does not match the package");
      const pageJson = result.pageJson;
      const programFiles = Array.isArray(pageJson.programFiles) ? pageJson.programFiles : [];
      const hasProgram = programFiles.length > 0;
      const icon = typeof pageJson.icon === "string" && /^[a-z0-9-]{1,32}$/.test(pageJson.icon) ? pageJson.icon : undefined;
      entries.push(makeEntry({
        source: "pages", id: result.pkg.id, itemType: "page", displayName: result.pkg.name,
        description: result.pkg.description ?? "", category: "other", author: p.owner,
        // The page's own number, as text, because SkillEntry.version is a string.
        version: String(result.pkg.version),
        sourceType: "page", sourceRef: `pages/${p.id}`,
        origin: "community", sourceCommit: p.sourceCommit,
        // A program is the one thing a listing can do that is not "talk to a named place": it is the
        // card's "Runs commands on your computer" line. Everything else the app words itself from `page.connections`.
        capabilities: hasProgram ? [{ kind: "shell", label: "Runs a program on your computer" }] : [],
        // Honest: CI checks the FORMAT and who owns the folder; nobody has reviewed what the page does.
        scan: { status: "unchecked", rules: SCAN_RULES_VERSION },
        page: {
          contentId: result.contentId,
          displayVersion: result.pkg.version,
          minApp: meta.minApp,
          ...(icon ? { icon } : {}),
          abilities: meta.abilities,
          programs: hasProgram,
          connections: connectionsOf(pageJson),
          ...(meta.basedOn ? { basedOn: meta.basedOn } : {}),
          // The app verifies the bytes it downloads against these before it trusts them.
          fileHashes: { "package.page": sha256(p.pkgBytes) },
        },
      }));
    } catch (e) {
      problems.push(`${p.id}: ${e instanceof PackageError ? `package refused: ${e.message}` : e.message}`);
    }
  }
  return { entries, problems };
}

function sortDeep(v) {
  return Array.isArray(v) ? v.map(sortDeep) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v;
}

async function rawBytes(sha, path, max) {
  const res = await fetch(`https://raw.githubusercontent.com/${REPO}/${sha}/${path}`);
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > max) throw new Error(`${path} is larger than allowed`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > max) throw new Error(`${path} is larger than allowed`);
  return buf;
}

/** The login of whoever FIRST merged this folder: the author of the pull request behind its oldest commit.
 *  Returns null when history cannot say (then the page is skipped this hour, never guessed). */
async function firstMerger(id) {
  let oldest = null;
  for (let page = 1; page <= 5; page++) {
    const list = await github(`/repos/${REPO}/commits?sha=${BRANCH}&path=${encodeURIComponent(`pages/${id}/meta.json`)}&per_page=100&page=${page}`);
    if (!Array.isArray(list) || list.length === 0) break;
    oldest = list[list.length - 1];
    if (list.length < 100) { page = 99; }
    else if (page === 5) return null; // more history than we will walk: refuse rather than guess
  }
  if (!oldest?.sha) return null;
  const pulls = await github(`/repos/${REPO}/commits/${oldest.sha}/pulls`);
  const pr = Array.isArray(pulls) ? pulls.find((x) => x?.merged_at && x?.base?.ref === BRANCH) : null;
  const login = pr?.user?.login ?? oldest.author?.login ?? null;
  return typeof login === "string" && LOGIN_RE.test(login) ? login : null;
}

export async function collect({ log, known = {} }) {
  const head = await github(`/repos/${REPO}/commits/${BRANCH}`);
  if (!head?.sha) throw new Error("could not read the marketplace's default branch");
  const tree = (await github(`/repos/${REPO}/git/trees/${head.sha}?recursive=1`));
  if (!tree || tree.truncated) throw new Error("the repository tree was truncated; refusing to guess which pages exist");
  const ids = new Map();
  for (const t of tree.tree ?? []) {
    const m = t.type === "blob" && FOLDER_FILE_RE.exec(t.path);
    if (!m) continue;
    const e = ids.get(m[1]) ?? {};
    e[m[2]] = t.size ?? 0;
    ids.set(m[1], e);
  }
  const todo = [];
  const skipped = [];
  for (const [id, sizes] of ids) {
    if (!sizes["package.page"] || !sizes["meta.json"]) { log(`${id}: needs both files — not listed`); continue; }
    // The newest commit that touched the folder: it pins the files AND is the skip key, so a page row
    // is rewritten only when its folder changes (rule 3), not whenever the branch moves.
    const last = await github(`/repos/${REPO}/commits?sha=${BRANCH}&path=${encodeURIComponent(`pages/${id}`)}&per_page=1`);
    const commit = Array.isArray(last) ? last[0]?.sha : null;
    if (!commit) { log(`${id}: no history found — skipped this hour`); if (known[id] !== undefined) skipped.push(id); continue; }
    if (known[id] === skipKey(commit)) { skipped.push(id); continue; }
    if (sizes["package.page"] > MAX_PACKAGE_BYTES || sizes["meta.json"] > MAX_META_BYTES) { log(`${id}: too large — not listed`); continue; }
    const owner = await firstMerger(id);
    if (!owner) { log(`${id}: owner not found in the merge history — skipped this hour`); if (known[id] !== undefined) skipped.push(id); continue; }
    todo.push({ id, owner, sourceCommit: commit });
  }
  const fetched = [];
  for (const t of todo) {
    try {
      fetched.push({ ...t, pkgBytes: await rawBytes(t.sourceCommit, `pages/${t.id}/package.page`, MAX_PACKAGE_BYTES), metaText: (await rawBytes(t.sourceCommit, `pages/${t.id}/meta.json`, MAX_META_BYTES)).toString("utf8") });
    } catch (e) { log(`${t.id}: ${e.message} — skipped this hour`); if (known[t.id] !== undefined) skipped.push(t.id); }
  }
  const { entries, problems } = normalise(fetched);
  for (const p of problems) log(`not listed: ${p}`);
  log(`${entries.length} pages listed, ${skipped.length} unchanged`);
  return { entries, skipped };
}
