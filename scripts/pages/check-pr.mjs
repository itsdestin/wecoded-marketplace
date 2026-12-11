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

export const PATH_RE = /^pages\/([a-z0-9][a-z0-9-]{0,56}-[a-z0-9]{6})\/(package\.page|meta\.json)$/;
export const OK_STATUS = new Set(["added", "modified"]);

const no = (reason) => ({ ok: false, reason });

/**
 * @param {{filename:string,status:string,previous_filename?:string,mode?:string}[]} files  the PR's file list from the API
 * @param {string} author  the PR author's GitHub login
 * @param {{owners: Record<string,string>}} base  owner recorded in meta.json on the BASE branch, per existing id
 * @param {{truncated?: boolean}} [opts] truncated: the API list may be incomplete -> refuse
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
    // WHY refuse any mode but a plain file when it is given: a symlink entry (120000) or a
    // submodule (160000) can point outside the folder even when its name looks right.
    if (f.mode !== undefined && f.mode !== "100644") return no("only plain files are allowed");
    const m = PATH_RE.exec(f.filename);
    if (!m) return no(`path not allowed: ${f.filename}`);
    if (id !== null && id !== m[1]) return no("two different page ids");
    id = m[1];
    seen.add(m[2]);
  }
  if (seen.size !== 2) return no("both package.page and meta.json are required");
  if (!/[A-Za-z0-9-]/.test(author || "")) return no("no author");
  const owner = base?.owners?.[id];
  const isNew = owner === undefined;
  // An existing id is only ever touched by the owner recorded on the base branch.
  if (!isNew && owner.toLowerCase() !== author.toLowerCase()) return no("this page belongs to someone else");
  return { ok: true, id, isNew };
}

/**
 * Full check of one PR using an injected `api` (a fake in tests, GitHub in a workflow later):
 *   api.listFiles() -> {files, truncated}; api.headSha(); api.blob(path) -> Buffer (file contents
 *   from the PR head, as DATA); api.baseOwners(id) -> login|null; api.merge(sha); api.comment(text); api.label(name).
 * Never merges unless every check passed; merge is pinned to the head sha that was checked.
 * @param {{autoMerge?: boolean}} opts autoMerge false = check-and-comment only
 */
export async function runCheck(api, author, opts = {}) {
  const checkedSha = await api.headSha();
  const { files, truncated } = await api.listFiles();
  const owners = {};
  const idGuess = files.map((f) => PATH_RE.exec(f.filename)?.[1]).find(Boolean);
  if (idGuess) { const o = await api.baseOwners(idGuess); if (o) owners[idGuess] = o; }
  const verdict = checkPrFiles(files, author, { owners }, { truncated });
  if (!verdict.ok) return refuse(api, verdict.reason);

  let pkgBytes, meta;
  try {
    pkgBytes = await api.blob(`pages/${verdict.id}/package.page`);
    meta = JSON.parse((await api.blob(`pages/${verdict.id}/meta.json`)).toString("utf8"));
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
  if (!verdict.isNew) {
    const baseOwner = (await api.baseOwners(verdict.id)) ?? "";
    if (baseOwner.toLowerCase() !== author.toLowerCase() || meta.owner.toLowerCase() !== baseOwner.toLowerCase()) return refuse(api, "owner may not change");
  }
  if (!opts.autoMerge) { await api.comment("Checked: this page submission is valid. Automatic merging is off, so a person will merge it."); return { merged: false, checked: true }; }
  try { await api.merge(checkedSha); } catch { return refuse(api, "the submission changed after it was checked; nothing was merged"); }
  return { merged: true, checked: true };
}

async function refuse(api, reason) {
  await api.label("needs-human");
  await api.comment(`This submission was not merged automatically: ${reason}.`);
  return { merged: false, checked: false, reason };
}
function sortDeep(v) {
  return Array.isArray(v) ? v.map(sortDeep) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v;
}
