import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPrFiles, runCheck } from "../check-pr.mjs";
import { validatePackage, deriveMeta } from "../validate-package.mjs";
import { buildDoc, gz } from "./helpers.mjs";

const ID = "money-3f9a2c";
const two = (id = ID, status = "added") => [
  { filename: `pages/${id}/package.page`, status }, { filename: `pages/${id}/meta.json`, status },
];
const base = { owners: {} };

test("a clean two-file submission for a new id passes", () => {
  assert.deepEqual(checkPrFiles(two(), "sam", base), { ok: true, id: ID, isNew: true });
});

test("a clean update by the recorded owner passes (case-insensitive login)", () => {
  assert.equal(checkPrFiles(two(ID, "modified"), "SAM", { owners: { [ID]: "sam" } }).ok, true);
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
  "a symlink entry": [{ ...two()[0], mode: "120000" }, two()[1]],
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
  test(`no merge: ${name}`, () => assert.equal(checkPrFiles(files, "sam", base).ok, false));
}

test("no merge: the list may be truncated", () => assert.equal(checkPrFiles(two(), "sam", base, { truncated: true }).ok, false));
test("no merge: a non-owner touching an existing id", () => assert.equal(checkPrFiles(two(ID, "modified"), "eve", { owners: { [ID]: "sam" } }).ok, false));

// ---- the whole check with a fake GitHub ----
function fakeApi({ files = two(), page, owner = "sam", metaOverride, baseOwner = null, mergeFails = false } = {}) {
  const doc = buildDoc({ files: [{ path: "page.html", text: "hello" }], ...(page ?? {}) });
  const bytes = gz(doc);
  const meta = { ...deriveMeta(validatePackage(bytes), owner), ...(metaOverride ?? {}) };
  const log = { merged: [], comments: [], labels: [] };
  return {
    log,
    headSha: async () => "sha-checked",
    listFiles: async () => ({ files, truncated: false }),
    baseOwners: async () => baseOwner,
    blob: async (p) => (p.endsWith("package.page") ? bytes : Buffer.from(JSON.stringify(meta))),
    merge: async (sha) => { if (mergeFails) throw new Error("409 head moved"); log.merged.push(sha); },
    comment: async (t) => { log.comments.push(t); },
    label: async (l) => { log.labels.push(l); },
  };
}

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
