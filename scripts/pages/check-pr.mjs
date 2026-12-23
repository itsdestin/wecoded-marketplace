// The guard for automatic merging of page submissions (design doc 3.10, spike S1 layer A).
//
// This file is PURE LOGIC plus an injectable `api`; it is not wired to any workflow in this batch,
// and nothing here can merge on its own. WHY it exists as a pure function: the one thing standing
// between a bug and an automatic merge into a repo whose master deploys the production Worker is
// the path allow-list below, so it is tested offline against a list of hostile pull requests.
//
// Rules: a PR is mergeable only if EVERY changed path is pages/<id>/package.page or
// pages/<id>/meta.json for ONE id, both present, status added or modified only. There is no
// "except" list that could grow by accident: the regex is the whole allow-list.
import { validatePackage, deriveMeta, reservedProblem, PackageError } from "./validate-package.mjs";

// WHY a marker first in every comment: the app shows a rejection reason only from a comment written by this workflow,
// recognised by its bot login and this marker, so a stranger commenting on the PR cannot put words in the marketplace's mouth.
export const CHECKER_MARKER = "<!-- youcoded-page-check -->";
export const PATH_RE = /^pages\/([a-z0-9][a-z0-9-]{0,56}-[a-z0-9]{6})\/(package\.page|meta\.json)$/;
export const OK_STATUS = new Set(["added", "modified"]);

const no = (reason) => ({ ok: false, reason });

/**
 * @param {{filename:string,status:string,previous_filename?:string}[]} files  the PR's file list from the API
 * @param {string} author  the PR author's GitHub login
 * @param {{owners: Record<string,string|null>}} base  per id: the owner recorded on the BASE branch, or null when the
 *   lookup SUCCEEDED and found no such page. An id that is missing from the map (undefined) means the lookup did not
 *   happen or failed -> no merge. WHY: "no owner found" must never be confused with "the API failed" (review finding 3b).
 * @param {{truncated?: boolean, tree?: {path:string,mode:string,type:string}[]}} [opts] truncated: the API list may be
 *   incomplete -> refuse. tree: the git tree entries of the PR head (REQUIRED).
 * @returns {{ok:true,id:string,isNew:boolean}|{ok:false,reason:string}}
 */
export function checkPrFiles(files, author, base, opts = {}) {
  if (opts.truncated) return no("file list may be truncated");
  if (!Array.isArray(files) || files.length !== 2) return no("a page submission changes exactly two files");
  let id = null;
  const seen = new Set();
  for (const f of files) {
    if (!f || typeof f.filename !== "string") return no("unreadable file entry");
    if (!OK_STATUS.has(f.status)) return no(`status ${f.status} is not allowed`);
    if (f.previous_filename) return no("renames are not allowed");
    const m = PATH_RE.exec(f.filename);
    if (!m) return no(`path not allowed: ${f.filename}`);
    if (id !== null && id !== m[1]) return no("two different page ids");
    id = m[1];
    seen.add(m[2]);
  }
  if (seen.size !== 2) return no("both package.page and meta.json are required");
  if (!/[A-Za-z0-9-]/.test(author || "")) return no("no author");
  // WHY the mode comes from the git TREE, not the files list: GET /pulls/{n}/files has no `mode` field, so the old
  // check was dead against the real API and a symlink named meta.json sailed through (review finding 3a). Both
  // paths must be plain blobs (100644). A missing tree fails closed.
  if (!Array.isArray(opts.tree)) return no("could not read the file modes");
  for (const f of files) {
    const t = opts.tree.find((e) => e && e.path === f.filename);
    if (!t || t.mode !== "100644" || t.type !== "blob") return no("only plain files are allowed");
  }
  const owner = base?.owners?.[id];
  // undefined = the lookup never positively answered; refuse rather than guess "new".
  if (owner === undefined) return no("could not confirm who owns this page id");
  const isNew = owner === null;
  // WHY status is tied to isNew: a new id must be added, an existing one modified (never the reverse).
  const want = isNew ? "added" : "modified";
  if (files.some((f) => f.status !== want)) return no(isNew ? "a new page must be added, not modified" : "an existing page must be modified, not added");
  // An existing id is only ever touched by the owner recorded on the base branch.
  if (!isNew && owner.toLowerCase() !== author.toLowerCase()) return no("this page belongs to someone else");
  return { ok: true, id, isNew };
}

/**
 * Full check of one PR using an injected `api` (a fake in tests, GitHub in a workflow later):
 *   api.headSha(); api.listFiles(sha) -> {files, truncated}; api.tree(sha) -> [{path,mode,type}];
 *   api.blob(path, sha) -> Buffer (file contents at that sha, as DATA);
 *   api.baseOwners(id) -> login | null (null ONLY for a clean "no such page"; MUST throw on any other failure);
 *   api.merge(sha); api.comment(text); api.label(name);
 *   api.listedIds() -> Set of marketplace listing ids (optional).
 * WHY every read is pinned to ONE sha captured once: otherwise an attacker can show the checker head A (bad),
 * force-push B (clean) for the reads, then push A back, and the merge pin still matches (review finding 3c, the
 * A->B->A case). The head is re-read before reading is trusted and again immediately before merging; any movement
 * is a no-merge.
 * @param {{autoMerge?: boolean}} opts autoMerge false = check-and-comment only
 */
export async function runCheck(api, author, opts = {}) {
  const checkedSha = await api.headSha();
  if (typeof checkedSha !== "string" || !checkedSha) return refuse(api, "could not read the submission's head");
  const moved = async () => (await api.headSha()) !== checkedSha;
  let files, truncated, tree;
  try { ({ files, truncated } = await api.listFiles(checkedSha)); tree = await api.tree(checkedSha); }
  catch { return refuse(api, "could not read the submission"); }
  if (!Array.isArray(files)) return refuse(api, "could not read the submission");
  const owners = {};
  const idGuess = files.map((f) => PATH_RE.exec(f?.filename ?? "")?.[1]).find(Boolean);
  if (idGuess) {
    let o;
    try { o = await api.baseOwners(idGuess); } catch { return refuse(api, "could not confirm who owns this page id"); }
    // Only a string (owner) or an explicit null (clean "none") counts as an answer.
    if (typeof o === "string" && o) owners[idGuess] = o;
    else if (o === null) owners[idGuess] = null;
  }
  const verdict = checkPrFiles(files, author, { owners }, { truncated, tree });
  if (!verdict.ok) return refuse(api, verdict.reason);
  // WHY: pages and plugins share one id space on the server, which rejects a whole pages upload over one clash.
  if (verdict.isNew) {
    let taken;
    try { taken = await api.listedIds?.(); } catch { return refuse(api, "could not check whether this page id is free"); }
    if (taken?.has(verdict.id)) return refuse(api, "that id is already used by a marketplace listing");
  }

  let pkgBytes, meta;
  try {
    pkgBytes = await api.blob(`pages/${verdict.id}/package.page`, checkedSha);
    meta = JSON.parse((await api.blob(`pages/${verdict.id}/meta.json`, checkedSha)).toString("utf8"));
  } catch { return refuse(api, "could not read the submitted files"); }
  let result;
  try { result = validatePackage(pkgBytes, { appVersion: "999.0.0" }); }
  catch (e) { return refuse(api, e instanceof PackageError ? `package refused: ${e.message}` : "package refused"); }
  if (result.pkg.id !== verdict.id) return refuse(api, "package id does not match its folder");
  const bad = reservedProblem(result.pkg);
  if (bad) return refuse(api, bad);
  // WHY owner = the PR author, never the package: the author cannot claim to be someone else.
  const expected = deriveMeta(result, author);
  if (JSON.stringify(sortDeep(meta)) !== JSON.stringify(sortDeep(expected))) return refuse(api, "meta.json does not match the package");
  if (!verdict.isNew && (typeof meta.owner !== "string" || meta.owner.toLowerCase() !== owners[verdict.id].toLowerCase())) return refuse(api, "owner may not change");
  if (!opts.autoMerge) { await api.comment(CHECKER_MARKER + "\nChecked: this page submission is valid. Automatic merging is off, so a person will merge it."); return { merged: false, checked: true }; }
  // Re-verify the head is still the one checked, immediately before merging; merge pinned to the same sha.
  try { if (await moved()) return refuse(api, "the submission changed after it was checked; nothing was merged"); }
  catch { return refuse(api, "the submission changed after it was checked; nothing was merged"); }
  try { await api.merge(checkedSha); } catch { return refuse(api, "the submission changed after it was checked; nothing was merged"); }
  return { merged: true, checked: true };
}

async function refuse(api, reason) {
  await api.label("needs-human");
  await api.comment(`${CHECKER_MARKER}\nThis submission was not merged automatically: ${reason}.`);
  return { merged: false, checked: false, reason };
}
function sortDeep(v) {
  return Array.isArray(v) ? v.map(sortDeep) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v;
}
