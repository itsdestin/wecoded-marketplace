import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPrFiles, runCheck, CHECKER_MARKER } from "../check-pr.mjs";
import { validatePackage, deriveMeta } from "../validate-package.mjs";
import { buildDoc, gz } from "./helpers.mjs";

const ID = "money-3f9a2c";
const two = (id = ID, status = "added") => [
  { filename: `pages/${id}/package.page`, status }, { filename: `pages/${id}/meta.json`, status },
];
const base = { owners: {} };
// Owner map: null = the lookup succeeded and found no such page (a NEW id); undefined = never answered.
const newBase = { owners: { [ID]: null } };
// The real git-tree shape (GET /git/trees/{sha}?recursive=1): path, mode, type. The files API has no mode.
const treeOf = (files, over = {}) => files.map((f) => ({ path: f.filename, mode: "100644", type: "blob", ...(over[f.filename] ?? {}) }));
const check = (files, author, b, o = {}) => checkPrFiles(files, author, b, { tree: treeOf(files), ...o });

test("a clean two-file submission for a new id passes", () => {
  assert.deepEqual(check(two(), "sam", newBase), { ok: true, id: ID, isNew: true });
});

test("a clean update by the recorded owner passes (case-insensitive login)", () => {
  assert.equal(check(two(ID, "modified"), "SAM", { owners: { [ID]: "sam" } }).ok, true);
});

// Every hostile pull request from the design's 3.10 table must end in "no merge".
const bad = {
  "a workflow file besides the page": [...two(), { filename: ".github/workflows/x.yml", status: "added" }],
  "only a workflow file": [{ filename: ".github/workflows/x.yml", status: "added" }, { filename: "pages/a-123456/meta.json", status: "added" }],
  "the Worker source": [...two().slice(0, 1), { filename: "worker/src/a.ts", status: "modified" }],
  "the skills index": [...two().slice(0, 1), { filename: "skills/index.json", status: "modified" }],
  "path with .. into worker": [{ filename: "pages/../worker/a", status: "added" }, two()[1]],
  "path that climbs out of the id": [{ filename: "pages/a-123456/../../x", status: "added" }, two()[1]],
  "a rename from worker/ into pages/": [{ filename: `pages/${ID}/package.page`, status: "renamed", previous_filename: "worker/x" }, two()[1]],
  "a rename that only claims added": [{ ...two()[0], previous_filename: "worker/x" }, two()[1]],
  "a delete under pages/": [{ ...two()[0], status: "removed" }, two()[1]],
  "two ids": [two()[0], { filename: "pages/other-abcdef/meta.json", status: "added" }],
  "three files": [...two(), { filename: `pages/${ID}/extra.js`, status: "added" }],
  "an uppercase id": two("Money-3f9a2c"),
  "a 7-character suffix": two("money-3f9a2cd"),
  "an id with no suffix": two("money"),
  "both entries the same file": [two()[0], two()[0]],
  "a 101-file PR": Array.from({ length: 101 }, (_, i) => ({ filename: `pages/${ID}/f${i}`, status: "added" })),
  "a copied entry": [{ ...two()[0], status: "copied" }, two()[1]],
  "a changed-status entry": [{ ...two()[0], status: "changed" }, two()[1]],
};
for (const [name, files] of Object.entries(bad)) {
  test(`no merge: ${name}`, () => assert.equal(check(files, "sam", newBase).ok, false));
}

test("no merge: the list may be truncated", () => assert.equal(check(two(), "sam", newBase, { truncated: true }).ok, false));
test("no merge: a non-owner touching an existing id", () => assert.equal(check(two(ID, "modified"), "eve", { owners: { [ID]: "sam" } }).ok, false));

// Review finding 3a: the real files API sends no mode, so the mode must come from the git tree.
test("no merge: meta.json is a symlink in the head tree (mode 120000), files API shows nothing odd", () => {
  const files = two();
  assert.equal(checkPrFiles(files, "sam", newBase, { tree: treeOf(files, { [files[1].filename]: { mode: "120000" } }) }).ok, false);
});
test("no merge: package.page is a submodule (160000 commit)", () => {
  const files = two();
  assert.equal(checkPrFiles(files, "sam", newBase, { tree: treeOf(files, { [files[0].filename]: { mode: "160000", type: "commit" } }) }).ok, false);
});
test("no merge: an executable file (100755)", () => {
  const files = two();
  assert.equal(checkPrFiles(files, "sam", newBase, { tree: treeOf(files, { [files[0].filename]: { mode: "100755" } }) }).ok, false);
});
test("no merge: the tree is missing or lacks the paths", () => {
  assert.equal(checkPrFiles(two(), "sam", newBase).ok, false);
  assert.equal(checkPrFiles(two(), "sam", newBase, { tree: [] }).ok, false);
});
// Review finding 3b.
test("no merge: ownership lookup never answered (undefined) is not 'new'", () => assert.equal(check(two(), "sam", base).ok, false));
test("no merge: modified on an id nobody owns (new id must be added)", () => assert.equal(check(two(ID, "modified"), "sam", newBase).ok, false));
test("no merge: added over an id that already has an owner", () => assert.equal(check(two(ID, "added"), "sam", { owners: { [ID]: "sam" } }).ok, false));
test("no merge: one file added, one modified", () => {
  const f = [{ ...two()[0], status: "added" }, { ...two()[1], status: "modified" }];
  assert.equal(check(f, "sam", newBase).ok, false);
});

// ---- the whole check with a fake GitHub ----
// Like the real API, every read takes the sha it should read from; `heads` is the sequence of values headSha()
// returns (the last repeats), and `contentAt` lets a sha serve different bytes (the A->B->A attack).
function fakeApi({ files = two(), page, owner = "sam", metaOverride, baseOwner = null, mergeFails = false, treeOver = {}, ownersThrows = false, ownersValue, heads = ["sha-checked"], contentAt } = {}) {
  const build = (pg) => {
    const doc = buildDoc({ files: [{ path: "page.html", text: "hello" }], ...(pg ?? {}) });
    const bytes = gz(doc);
    return { bytes, meta: { ...deriveMeta(validatePackage(bytes), owner), ...(metaOverride ?? {}) } };
  };
  const main = build(page);
  const log = { merged: [], comments: [], labels: [], reads: [], headCalls: 0 };
  return {
    log,
    headSha: async () => { const h = heads[Math.min(log.headCalls, heads.length - 1)]; log.headCalls++; return h; },
    listFiles: async (sha) => { log.reads.push(["files", sha]); return { files, truncated: false }; },
    tree: async (sha) => { log.reads.push(["tree", sha]); return treeOf(files, treeOver); },
    baseOwners: async () => { if (ownersThrows) throw new Error("500"); return ownersValue !== undefined ? ownersValue : baseOwner; },
    blob: async (p, sha) => {
      log.reads.push(["blob", sha]);
      const c = contentAt?.[sha] ? build(contentAt[sha]) : main;
      return p.endsWith("package.page") ? c.bytes : Buffer.from(JSON.stringify(c.meta));
    },
    merge: async (sha) => { if (mergeFails) throw new Error("409 head moved"); log.merged.push(sha); },
    comment: async (t) => { log.comments.push(t); },
    label: async (l) => { log.labels.push(l); },
  };
}

test("no merge: the head tree shows meta.json as a symlink (full run)", async () => {
  const api = fakeApi({ treeOver: { [`pages/${ID}/meta.json`]: { mode: "120000" } } });
  assert.equal((await runCheck(api, "sam", { autoMerge: true })).merged, false);
  assert.equal(api.log.merged.length, 0);
});
test("no merge: the ownership lookup fails (API error) instead of looking like a new id", async () => {
  const api = fakeApi({ files: two(ID, "added"), ownersThrows: true });
  assert.equal((await runCheck(api, "sam", { autoMerge: true })).merged, false);
  assert.equal(api.log.merged.length, 0);
});
test("no merge: the ownership lookup returns something that is neither an owner nor an explicit null", async () => {
  const api = fakeApi({ ownersValue: false });
  assert.equal((await runCheck(api, "sam", { autoMerge: true })).merged, false);
  assert.equal(api.log.merged.length, 0);
});
test("every read is pinned to the one head sha, and the head is re-read before merging", async () => {
  const api = fakeApi();
  await runCheck(api, "sam", { autoMerge: true });
  assert.ok(api.log.reads.length >= 4);
  assert.ok(api.log.reads.every(([, sha]) => sha === "sha-checked"), JSON.stringify(api.log.reads));
  assert.ok(api.log.headCalls >= 2);
});
test("A->B->A: head=A (bad) is read, B (clean) appears, A returns; the checker still reads A and refuses", async () => {
  // A serves a package that is not valid; B would be clean. The checker must judge A's bytes only.
  const api = fakeApi({ heads: ["A", "B", "A"], contentAt: { A: { pkg: { id: "youcoded-x-3f9a2c" } } } });
  const r = await runCheck(api, "sam", { autoMerge: true });
  assert.equal(r.merged, false);
  assert.equal(api.log.merged.length, 0);
  assert.ok(api.log.reads.every(([, sha]) => sha === "A"));
});
test("a head that moves after the checks (even if it moves back) ends in no merge without calling merge", async () => {
  const api = fakeApi({ heads: ["A", "B"] });
  const r = await runCheck(api, "sam", { autoMerge: true });
  assert.equal(r.merged, false);
  assert.equal(api.log.merged.length, 0);
});

test("a valid submission with autoMerge on merges, pinned to the checked head sha", async () => {
  const api = fakeApi();
  const r = await runCheck(api, "sam", { autoMerge: true });
  assert.equal(r.merged, true);
  assert.deepEqual(api.log.merged, ["sha-checked"]);
});

test("with autoMerge off (the default) a valid submission only gets a comment", async () => {
  const api = fakeApi();
  const r = await runCheck(api, "sam");
  assert.equal(r.merged, false);
  assert.equal(api.log.merged.length, 0);
  assert.equal(api.log.comments.length, 1);
});

test("a head that moves between check and merge ends in no merge", async () => {
  const api = fakeApi({ mergeFails: true });
  const r = await runCheck(api, "sam", { autoMerge: true });
  assert.equal(r.merged, false);
  assert.match(api.log.comments[0], /changed after it was checked/);
});

test("a meta.json that lies about the owner is refused", async () => {
  const api = fakeApi({ metaOverride: { owner: "someone-else" } });
  assert.equal((await runCheck(api, "sam", { autoMerge: true })).merged, false);
  assert.deepEqual(api.log.labels, ["needs-human"]);
});

test("a bad package (reserved name) is refused with a readable comment", async () => {
  const api = fakeApi({ page: { pkg: { id: "youcoded-x-3f9a2c" } }, files: two("youcoded-x-3f9a2c") });
  const r = await runCheck(api, "sam", { autoMerge: true });
  assert.equal(r.merged, false);
  assert.match(api.log.comments[0], /reserved/);
});

test("a package whose id differs from its folder is refused", async () => {
  const api = fakeApi({ files: two("other-abcdef") });
  assert.equal((await runCheck(api, "sam", { autoMerge: true })).merged, false);
});

test("an update by a non-owner of an existing id is refused", async () => {
  const api = fakeApi({ files: two(ID, "modified"), baseOwner: "sam" });
  assert.equal((await runCheck(api, "eve", { autoMerge: true })).merged, false);
});

test("an update by the owner merges", async () => {
  const api = fakeApi({ files: two(ID, "modified"), baseOwner: "sam" });
  assert.equal((await runCheck(api, "sam", { autoMerge: true })).merged, true);
});

test("every comment the checker writes starts with the marker the app looks for", async () => {
  const refused = fakeApi({ metaOverride: { owner: "someone-else" } });
  await runCheck(refused, "sam", { autoMerge: true });
  assert.ok(refused.log.comments.every((c) => c.startsWith(CHECKER_MARKER)));
  const ok = fakeApi();
  await runCheck(ok, "sam");
  assert.ok(ok.log.comments.every((c) => c.startsWith(CHECKER_MARKER)));
});

// WHY: a page and a plugin share one id space on the server. A merged page holding a plugin's id would make every
// later pages upload fail, so the check says so before anyone merges it.
test("a new page may not take the id of a marketplace listing", async () => {
  const api = fakeApi();
  api.listedIds = async () => new Set([ID]);
  const r = await runCheck(api, "sam", { autoMerge: true });
  assert.equal(r.merged, false);
  assert.equal(api.log.merged.length, 0);
  assert.match(api.log.comments[0], /already used/);
});
