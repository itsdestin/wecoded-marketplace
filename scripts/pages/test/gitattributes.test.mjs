import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Review 1 finding 16: the design asks for `pages/** -text` so no checkout converts a listing's bytes.
test("the repo marks pages/** as not text", () => {
  const text = readFileSync(fileURLToPath(new URL("../../../.gitattributes", import.meta.url)), "utf8");
  assert.ok(text.split("\n").some((l) => l.trim() === "pages/** -text"));
});
