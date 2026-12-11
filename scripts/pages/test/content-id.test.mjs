import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { contentId, pathProblem } from "../content-id.mjs";

const vectors = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/content-id-vectors.json", import.meta.url)), "utf8"));
const toFiles = (fs) => fs.map((f) => ({ path: f.path, bytes: Buffer.from(f.text, "utf8") }));

for (const c of vectors.cases) {
  test(`golden vector: ${c.name}`, () => assert.equal(contentId(toFiles(c.files)), c.contentId));
}

test("file order does not matter", () => {
  const f = toFiles(vectors.cases[0].files);
  assert.equal(contentId([...f].reverse()), contentId(f));
});

test("CRLF and LF give different ids (bytes are never normalised)", () => {
  assert.notEqual(vectors.cases[0].contentId, vectors.cases[1].contentId);
});

test("data.json and dot-files are left out of the id", () => {
  const f = toFiles(vectors.cases[0].files);
  const extra = [...f, { path: "data.json", bytes: Buffer.from("{}") }, { path: ".share/record.json", bytes: Buffer.from("{}") }];
  assert.equal(contentId(extra), contentId(f));
});

test("Unicode and trailing-dot paths are refused", () => {
  for (const p of ["pagé.html", "page.html.", "a/b./c", "../x", "/abs", "a//b", "CON.txt", "a\\b"]) {
    assert.throws(() => contentId([{ path: p, bytes: Buffer.from("x") }]), /content id/, p);
  }
  assert.equal(pathProblem("run/helper.mjs"), null);
});
