// The app drops a featured id it cannot find WITHOUT saying so, and a row whose ids all fail disappears. So a
// typo in featured.json goes unnoticed for months; this is what notices. `featured.proposed.json` is a list
// waiting for approval: the app never reads it, and it is checked so that approving it is just a rename.
//
// Rows may also hold theme slugs (themes live in another repository); none do today, so add them here if one does.
// Deliberately NOT under scripts/catalog/test: the hourly catalog job runs those, and a bad banner must not
// stop the whole store from updating.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (f) => JSON.parse(fs.readFileSync(new URL(`../../${f}`, import.meta.url), "utf8"));
const listed = new Set(read("index.json").filter((e) => !e.deprecated).map((e) => e.id));

for (const file of ["featured.json", "featured.proposed.json"]) {
  if (!fs.existsSync(new URL(`../../${file}`, import.meta.url))) continue;
  test(`${file}: every banner and row id is a live listing, and no row repeats one`, () => {
    const featured = read(file);
    const lists = [["banner", (featured.hero ?? []).map((h) => h.id)], ...(featured.rails ?? []).map((r) => [r.title, r.slugs])];
    for (const [where, ids] of lists) {
      assert.deepEqual(ids.filter((id) => !listed.has(id)), [], `${where}: not a live listing`);
      assert.equal(new Set(ids).size, ids.length, `${where}: the same id twice`);
    }
  });
}
