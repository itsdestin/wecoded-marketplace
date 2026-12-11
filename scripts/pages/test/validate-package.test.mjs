import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { validatePackage, deriveMeta, reservedProblem, jsonDepth, jsonShape, PackageError, LIMITS } from "../validate-package.mjs";
import { buildDoc, gz } from "./helpers.mjs";

const cases = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/package-cases.json", import.meta.url)), "utf8")).cases;
const run = (c) => validatePackage(gz(buildDoc(c)), c.appVersion ? { appVersion: c.appVersion } : {});

for (const c of cases) {
  test(`shared case: ${c.name}`, () => {
    if (c.expect === "ok") return assert.ok(run(c).contentId.startsWith("sha256:"));
    assert.throws(() => run(c), (e) => e instanceof PackageError && e.code === c.expect, c.expect);
  });
}

const base = () => buildDoc({ files: [{ path: "page.html", text: "x" }] });
const code = (doc) => { try { validatePackage(gz(doc)); } catch (e) { return e.code; } return "ok"; };

test("not gzip is refused", () => assert.throws(() => validatePackage(Buffer.from("hello")), { code: "BAD_FORMAT" }));

test("an inflated-JSON bomb stops at the cap", () => {
  const bomb = gzipSync(Buffer.alloc(LIMITS.maxInflatedJson + 10, 0x20));
  assert.ok(bomb.length < 100_000);
  assert.throws(() => validatePackage(bomb), { code: "TOO_BIG" });
});

test("more than 200 files is refused before any file is decoded", () => {
  const doc = base();
  doc.files = Array.from({ length: 201 }, (_, i) => ({ path: `f${i}.js`, size: 1, encoding: "utf8", data: 1e9 })); // data would crash if decoded
  assert.equal(code(doc), "TOO_MANY_FILES");
});

test("decoded total over 20 MB is refused (declared sizes are checked before decoding)", () => {
  const doc = base();
  doc.files.push({ path: "run.mjs", size: LIMITS.maxDecodedTotal + 1, encoding: "base64", data: "" });
  doc.files[0].size = 1;
  assert.equal(code(doc), "TOO_BIG");
});

test("page.html over 5 MB is refused", () => {
  const big = "a".repeat(LIMITS.maxPageHtml + 1);
  assert.equal(code(buildDoc({ files: [{ path: "page.html", text: big }] })), "HTML_TOO_BIG");
});

test("starter data nested deeper than 20 levels is refused; 20 is fine", () => {
  const nest = (n) => { let v = 1; for (let i = 0; i < n; i++) v = { a: v }; return v; };
  assert.equal(code({ ...base(), starterData: nest(40) }), "STARTER_DEEP");
  assert.equal(code({ ...base(), starterData: nest(18) }), "ok");
});

test("starter data over 1 MB is refused", () => {
  assert.equal(code({ ...base(), starterData: { s: "a".repeat(LIMITS.maxStarterData + 1) } }), "STARTER_TOO_BIG");
});

test("jsonDepth ignores brackets inside strings", () => assert.equal(jsonDepth('{"a":"[[[[{{{{"}'), 1));

test("a changed helper changes contentId (helpers are part of the content)", () => {
  const mk = (t) => validatePackage(gz(buildDoc({
    files: [{ path: "page.html", text: "x" }, { path: "run.mjs", text: "a" }, { path: "helper.mjs", text: t }],
    page: { name: "P", programFiles: ["run.mjs", "helper.mjs"], connections: [{ id: "c", kind: "program", file: "run.mjs" }] },
  }))).contentId;
  assert.notEqual(mk("1"), mk("2"));
});

test("reserved and lookalike names are refused", () => {
  assert.match(reservedProblem({ id: "youcoded-money-3f9a2c", name: "Money" }), /reserved/);
  assert.match(reservedProblem({ id: "money-3f9a2c", name: "ＹouＣoded Budget" }), /reserved/); // fullwidth lookalike
  assert.match(reservedProblem({ id: "money-3f9a2c", name: "Y o u C o d e d" }), /reserved/);
  assert.equal(reservedProblem({ id: "money-3f9a2c", name: "My budget" }), null);
});

test("meta is derived from the package: abilities from connection kinds, owner from the argument", () => {
  const r = validatePackage(gz(buildDoc({
    files: [{ path: "page.html", text: "x" }, { path: "run.mjs", text: "a" }],
    page: { name: "P", programFiles: ["run.mjs"], connections: [{ id: "c", kind: "program", file: "run.mjs" }, { id: "d", kind: "web" }] },
  })));
  const m = deriveMeta(r, "sam");
  assert.deepEqual(m.abilities, ["program", "web"]);
  assert.equal(m.owner, "sam");
  assert.equal(m.id, "money-3f9a2c");
});

// Review 1 finding 14: counting containers, so a "[]" bomb is refused before JSON.parse.
test("27 MB of [] is refused as TOO_BIG before it is parsed (nodes, not only depth)", () => {
  const text = '{"format":"youcoded-page","a":[' + "[],".repeat(9_000_000) + "[]]}";
  const bomb = gzipSync(Buffer.from(text));
  const t0 = performance.now();
  assert.throws(() => validatePackage(bomb), { code: "TOO_BIG" });
  assert.ok(performance.now() - t0 < 3000);
});
test("jsonShape counts containers and depth, ignoring brackets in strings", () => {
  assert.deepEqual(jsonShape('{"a":[1,[2]],"b":"[[[["}'), { depth: 3, nodes: 3 });
  assert.ok(jsonShape("[[[[[[", 3).nodes > 3);
});
test("page.json with 300,000 containers is refused", () => {
  const doc = base();
  const pj = Buffer.from('{"name":"Money","connections":[],"x":[' + "[],".repeat(300_000) + "[]]}");
  doc.files = doc.files.filter((f) => f.path !== "page.json").concat([{ path: "page.json", size: pj.length, encoding: "utf8", data: pj.toString("utf8") }]);
  assert.equal(code(doc), "BAD_FORMAT");
});
