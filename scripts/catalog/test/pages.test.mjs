// The pages source (scripts/catalog/sources/pages.mjs): rows come only from verified folders, the owner comes only
// from the merge history, and nothing in a row moves on its own (rule 3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalise, mayBeEmpty } from "../sources/pages.mjs";
import { validatePackage, deriveMeta } from "../../pages/validate-package.mjs";
import { buildDoc, gz } from "../../pages/test/helpers.mjs";
import { CATALOG_SOURCES, DESTINATION_COLLECTOR, makeEntry } from "../lib/entry.mjs";

const COMMIT = "a".repeat(40);
function folder({ owner = "sam", page, pkg } = {}) {
  const pkgBytes = gz(buildDoc({ files: [{ path: "page.html", text: "<h1>Hi</h1>" }], page: page ?? { name: "Money", icon: "dollar", connections: [{ id: "c1", kind: "open" }] }, pkg }));
  const result = validatePackage(pkgBytes, { appVersion: "999.0.0" });
  const metaText = JSON.stringify(deriveMeta(result, owner), null, 2) + "\n";
  return { id: result.pkg.id, metaText, pkgBytes, owner, sourceCommit: COMMIT };
}

test("a verified folder becomes one catalog row in the existing shape", () => {
  const { entries, problems } = normalise([folder()]);
  assert.deepEqual(problems, []);
  const [e] = entries;
  assert.equal(e.id, "money-3f9a2c");
  assert.equal(e.type, "page");
  assert.equal(e.catalog.itemType, "page");
  assert.equal(e.author, "sam");
  assert.equal(e.catalog.sourceCommit, COMMIT);
  assert.equal(e.catalog.scan.status, "unchecked");            // nobody reviewed what it does
  assert.match(e.catalog.page.contentId, /^sha256:/);
  assert.equal(e.catalog.page.icon, "dollar");
  assert.equal(e.catalog.page.programs, false);
  assert.match(e.catalog.page.fileHashes["package.page"], /^[0-9a-f]{64}$/);
  assert.deepEqual(e.catalog.page.connections, [{ id: "c1", kind: "open" }]);
});

test("rule 3: the same folder gives byte-identical rows, with no clock or run id in them", () => {
  const a = JSON.stringify(normalise([folder()]).entries[0]);
  const b = JSON.stringify(normalise([folder()]).entries[0]);
  assert.equal(a, b);
  assert.doesNotMatch(a, /checkedAt|publishedAt|updatedAt|stars/);
});

test("the owner is the merge history's, never the package's: a meta.json naming someone else is not listed", () => {
  const f = folder({ owner: "mallory" });          // meta.json says mallory
  const { entries, problems } = normalise([{ ...f, owner: "sam" }]); // history says sam
  assert.equal(entries.length, 0);
  assert.match(problems[0], /meta\.json does not match/);
});

test("no owner in the history, a bad commit id or a program-less lie are refused, never guessed", () => {
  assert.equal(normalise([{ ...folder(), owner: "" }]).entries.length, 0);
  assert.equal(normalise([{ ...folder(), owner: "a b" }]).entries.length, 0);
  assert.equal(normalise([{ ...folder(), sourceCommit: "main" }]).entries.length, 0);
});

test("a package that fails validation, or sits in the wrong folder, emits no row", () => {
  assert.equal(normalise([{ ...folder(), pkgBytes: Buffer.from("not gzip") }]).entries.length, 0);
  assert.match(normalise([{ ...folder(), id: "other-abcdef" }]).problems[0], /does not match its folder/);
});

test("a page with a program says so, and the program line is the only capability the row adds", () => {
  // buildDoc has only page.html unless extra files are given: build the doc with the program file.
  const bytes = gz(buildDoc({ files: [{ path: "page.html", text: "x" }, { path: "run.mjs", text: "1" }], page: { name: "Money", programFiles: ["run.mjs"], connections: [{ id: "p", kind: "program", file: "run.mjs" }] } }));
  const result = validatePackage(bytes, { appVersion: "999.0.0" });
  const { entries } = normalise([{ id: result.pkg.id, metaText: JSON.stringify(deriveMeta(result, "sam")), pkgBytes: bytes, owner: "sam", sourceCommit: COMMIT }]);
  assert.equal(entries[0].catalog.page.programs, true);
  assert.deepEqual(entries[0].catalog.capabilities.map((c) => c.kind), ["shell"]);
});

test("the source is wired in: a destination, its own collector, and allowed to be empty", () => {
  assert.ok(CATALOG_SOURCES.includes("pages"));
  assert.equal(DESTINATION_COLLECTOR.pages, "pages");
  assert.equal(mayBeEmpty, true);
  assert.equal(makeEntry({ id: "x", itemType: "prompt" }).type, "prompt");
});
