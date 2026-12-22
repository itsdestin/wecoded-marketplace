import { test } from "node:test";
import assert from "node:assert/strict";
import { normalise, ownFacts } from "../sources/wecoded.mjs";

const git = (answers) => (args) => answers[args[0]](args);

test("our own plugin is listed with the last commit and tree of its own folder", async () => {
  const run = git({ "rev-parse": (a) => (a[1] === "--is-shallow-repository" ? "false" : "tree1"), log: () => "commit1" });
  assert.deepEqual(ownFacts("./demo/", run), { commit: "commit1", tree: "tree1" });
  const index = [{ id: "demo", type: "plugin", displayName: "Demo", description: "d", sourceMarketplace: "youcoded", sourceType: "local", sourceRef: "demo" }];
  const files = async () => ({ ok: true, files: [] });
  const { rows } = await normalise(index, files, async () => ({}), { demo: "commit1:anything" }, () => ({ commit: "commit1", tree: "tree1" }));
  assert.equal(rows.length, 1); // never skipped: its words can change without its folder moving
  assert.equal(rows[0].catalog.sourceCommit, "commit1");
  assert.equal(rows[0].catalog.sourceTree, "tree1");
});

test("a shallow checkout or an odd path says nothing", () => {
  assert.deepEqual(ownFacts("demo", git({ "rev-parse": () => "true" })), {});
  assert.deepEqual(ownFacts("../x"), {});
  assert.deepEqual(ownFacts("--all"), {});
});
