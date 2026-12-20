// github/awesome-copilot, mirrored: its plugin marketplace plus the standalone skills,
// specialists and instruction files that live loose in the repo tree.
// As with docker.mjs, NOTHING here may vary per run — see the note in that file.
import { getJson, github } from "../lib/http.mjs";
import { makeEntry, slug } from "../lib/entry.mjs";
import { isSafeGitRef } from "./wecoded.mjs";
const REPO = "github/awesome-copilot", CLONE = `https://github.com/${REPO}.git`, RAW = `https://raw.githubusercontent.com/${REPO}/main`;

export function normalise(marketplace, { repoSha, resolveRef, tree = [], unavailable = new Set() }) {
  const out = [];
  const common = { source: "awesome-copilot", mirroredFrom: "github/awesome-copilot", scan: { status: "unchecked" }, capabilities: [] };
  for (const p of marketplace.plugins ?? []) {
    if (unavailable.has(p.name)) continue;
    if (typeof p.source === "string") {
      out.push(makeEntry({ ...common, id: `copilot-${slug(p.name)}`, itemType: "plugin", displayName: p.name, description: p.description, author: "GitHub",
        repoUrl: `https://github.com/${REPO}/tree/main/${p.source}`, tags: (p.keywords ?? []).slice(0, 6), version: p.version,
        sourceType: "git-subdir", sourceRef: CLONE, sourceSubdir: p.source, origin: "verified", license: "MIT", sourceCommit: repoSha, upstreamId: p.name }));
    } else if (p.source && p.source.source === "github" && p.source.repo) {
      const ref = p.source.ref;
      out.push(makeEntry({ ...common, id: `copilot-${slug(p.name)}`, itemType: "plugin", displayName: p.name, description: p.description, author: p.author?.name ?? p.source.repo.split("/")[0],
        repoUrl: `https://github.com/${p.source.repo}`, tags: (p.keywords ?? []).slice(0, 6), version: p.version,
        sourceType: "url", sourceRef: `https://github.com/${p.source.repo}.git`, origin: "community", license: p.license, sourceCommit: resolveRef(p.source.repo, ref, p.name), upstreamId: `${p.source.repo}@${ref ?? "HEAD"}` }));
    }
  }
  // Standalone items in the repo tree: skills, agents (specialists), instructions (prompts).
  for (const t of tree) {
    const m = t.match(/^skills\/([^/]+)\/SKILL\.md$/); if (m) out.push(makeEntry({ ...common, id: `copilot-skill-${slug(m[1])}`, itemType: "skill", displayName: titleCase(m[1]), description: `Skill from github/awesome-copilot: ${m[1]}.`, author: "GitHub", repoUrl: `https://github.com/${REPO}/tree/main/skills/${m[1]}`, sourceType: "git-subdir", sourceRef: CLONE, sourceSubdir: `skills/${m[1]}`, origin: "verified", license: "MIT", sourceCommit: repoSha, upstreamId: `skills/${m[1]}` }));
    const a = t.match(/^agents\/([^/]+)\.agent\.md$/); if (a) out.push(makeEntry({ ...common, id: `copilot-agent-${slug(a[1])}`, itemType: "specialist", displayName: titleCase(a[1]), description: `Specialist from github/awesome-copilot: ${a[1]}.`, author: "GitHub", repoUrl: `https://github.com/${REPO}/blob/main/${t}`, sourceType: "file", sourceRef: `${RAW}/${t}`, origin: "verified", license: "MIT", sourceCommit: repoSha, upstreamId: t }));
    const i = t.match(/^instructions\/([^/]+)\.instructions\.md$/); if (i) out.push(makeEntry({ ...common, id: `copilot-instructions-${slug(i[1])}`, itemType: "prompt", displayName: titleCase(i[1]), description: `Instructions from github/awesome-copilot: ${i[1]}.`, author: "GitHub", repoUrl: `https://github.com/${REPO}/blob/main/${t}`, sourceType: "file", sourceRef: `${RAW}/${t}`, origin: "verified", license: "MIT", sourceCommit: repoSha, upstreamId: t }));
  }
  return out;
}
const titleCase = (s) => s.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/** The commit a tag, branch or id names, or undefined when GitHub says there is no such thing.
 *  422 is GitHub's answer for an unknown name in an existing repo (a missing repo is 404 → null).
 *  Any other failure is thrown: an outage must not read as "the plugin is gone". */
async function commitOf(gh, repo, ref) {
  // WHY: this list is third-party text and these values go into a GitHub address; `../` would reach another one.
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !isSafeGitRef(ref) || repo.split("/").some((s) => /^\.+$/.test(s))) return undefined;
  try { return (await gh(`/repos/${repo}/commits/${ref.split("/").map(encodeURIComponent).join("/")}`))?.sha; }
  catch (err) { if (err?.status === 422) return undefined; throw err; }
}

/** Look up every external plugin's commit once.
 *
 *  WHY one bad entry no longer stops the list (2026-12-18): a plugin's author renamed their repo and
 *  dropped the tag awesome-copilot points at; that single 422 froze all of this source for days.
 *  A dead name falls back to the exact commit awesome-copilot itself records for the plugin (`sha`),
 *  if that still exists. With neither, the plugin is left out: without a commit the app refuses to
 *  install it anyway. It returns by itself once upstream is corrected. If many vanish at once, the
 *  retire guard (over 20% of a source) still turns the run red. */
export async function resolveExternal(plugins, { gh = github, log = () => {} } = {}) {
  const refCache = new Map();
  const unavailable = new Set();
  const recordedFor = new Map();
  const lookup = async (repo, ref) => {
    const k = `${repo}@${ref}`;
    if (!refCache.has(k)) refCache.set(k, await commitOf(gh, repo, ref ?? "HEAD"));
    return refCache.get(k);
  };
  for (const p of plugins) {
    if (!p.source || typeof p.source !== "object" || !p.source.repo) continue;
    const { repo, ref, sha } = p.source;
    if (await lookup(repo, ref)) continue;
    const recorded = sha ? await lookup(repo, sha) : undefined;
    if (recorded) {
      // The full commit GitHub returned (the app compares it exactly to spot updates), kept per plugin: two
      // plugins can share a dead tag and have different recorded commits.
      recordedFor.set(p.name, recorded);
      log(`WARNING ${p.name}: ${repo} has no "${ref ?? "HEAD"}"; using the commit awesome-copilot recorded (${recorded.slice(0, 10)})`);
    } else { unavailable.add(p.name); log(`WARNING ${p.name}: ${repo} has no "${ref ?? "HEAD"}" and no usable recorded commit; left out`); }
  }
  return { resolveRef: (repo, ref, name) => recordedFor.get(name) ?? refCache.get(`${repo}@${ref}`), unavailable };
}

export async function collect({ log }) {
  const marketplace = await getJson(`${RAW}/.github/plugin/marketplace.json`);
  const head = await github(`/repos/${REPO}/commits/HEAD`);
  const tree = (await github(`/repos/${REPO}/git/trees/${head.sha}?recursive=1`))?.tree?.map((t) => t.path) ?? [];
  // Resolve external refs up front (one call each) so normalise stays pure.
  const { resolveRef, unavailable } = await resolveExternal(marketplace.plugins ?? [], { log });
  const entries = normalise(marketplace, { repoSha: head.sha, resolveRef, tree, unavailable });
  log(`${entries.length} rows (plugins + skills + specialists + instructions)`);
  return { entries };
}
