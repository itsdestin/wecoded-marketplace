// The ingest routes and the public reads. The three rules these lock in are the
// ones that keep an hourly job inside D1's free tier and keep a degraded run from
// visibly damaging the catalog — see the plan's Architecture section.
import { env, SELF } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { createTestAccount, issueTestSession } from "./helpers";
import { entry, TOKEN } from "./catalog-fixtures";
import { catalogDisabled } from "../src/catalog/routes";

const post = (path: string, body: unknown) => SELF.fetch(`https://test.local${path}`, { method: "POST", headers: TOKEN, body: JSON.stringify(body) });
const version = async () => (await env.DB.prepare("SELECT version FROM catalog_meta WHERE id = 'v'").first<{ version: number }>())!.version;
const stored = async (id: string) => JSON.parse((await env.DB.prepare("SELECT entry_json FROM catalog_items WHERE id = ?").bind(id).first<{ entry_json: string }>())!.entry_json);

describe("catalog ingest routes", () => {
  beforeEach(async () => {
    for (const t of ["catalog_items", "catalog_runs"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });

  it("upserts rows, indexes type / part_of, and reports the count", async () => {
    const res = await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [
      entry("bundle"),
      entry("bundle/skill-a", { catalog: { itemType: "skill", partOf: { id: "bundle", displayName: "Bundle" }, origin: { tier: "community" }, scan: { status: "unchecked" }, capabilities: [] } }),
    ] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, upserted: 2, unchanged: 0 });
    const row = await env.DB.prepare("SELECT item_type, part_of_id FROM catalog_items WHERE id = ?").bind("bundle/skill-a").first();
    expect(row).toEqual({ item_type: "skill", part_of_id: "bundle" });
  });

  it("a second upsert of the same id replaces the row", async () => {
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [entry("x", { description: "old" })] });
    const res = await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r2", entries: [entry("x", { description: "new" })] });
    expect(await res.json()).toEqual({ ok: true, upserted: 1, unchanged: 0 });
    expect((await stored("x")).description).toBe("new");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM catalog_items").first<{ n: number }>())!.n).toBe(1);
  });

  it("an IDENTICAL upsert writes nothing and leaves the catalog version alone", async () => {
    // This is the write budget: Docker and copilot send every row every hour, and D1's
    // free tier allows 100,000 row-writes a day. Unchanged must cost zero writes.
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("same")] });
    const before = await version();
    const res = await post("/admin/catalog/upsert", { source: "docker", run_id: "r2", entries: [entry("same")] });
    expect(await res.json()).toEqual({ ok: true, upserted: 0, unchanged: 1 });
    expect(await version()).toBe(before);
  });

  it("stamps publishedAt on first sight and keeps it afterwards", async () => {
    const { publishedAt: _drop, ...noDate } = entry("dated");
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [noDate] });
    const first = (await stored("dated")).publishedAt as string;
    expect(first).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const res = await post("/admin/catalog/upsert", { source: "docker", run_id: "r2", entries: [noDate] });
    expect(await res.json()).toEqual({ ok: true, upserted: 0, unchanged: 1 });   // the stamp did not make it "changed"
    expect((await stored("dated")).publishedAt).toBe(first);
  });

  it("finish retires exactly the listed ids of that source, and records the run", async () => {
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("docker-a"), entry("docker-b")] });
    const res = await post("/admin/catalog/finish", { source: "docker", run_id: "r1", retire: ["docker-b"] });
    expect(await res.json()).toEqual({ ok: true, retired: 1 });
    const dep = async (id: string) => (await env.DB.prepare("SELECT deprecated FROM catalog_items WHERE id = ?").bind(id).first<{ deprecated: number }>())!.deprecated;
    expect(await dep("docker-b")).toBe(1);
    expect(await dep("docker-a")).toBe(0);
    const run = await env.DB.prepare("SELECT upserted, retired, finished_at FROM catalog_runs WHERE id = 'r1' AND source = 'docker'")
      .first<{ upserted: number; retired: number; finished_at: number }>();
    expect(run).toMatchObject({ upserted: 2, retired: 1 });
    expect(run!.finished_at).toBeGreaterThan(0);
  });

  it("a retired listing that comes back upstream is put back on sale", async () => {
    // WHY: the revived entry serialises to the same JSON as the stored one; the write-skip
    // used to drop it, leaving deprecated = 1 forever.
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("docker-a"), entry("docker-b")] });
    await post("/admin/catalog/finish", { source: "docker", run_id: "r1", retire: ["docker-b"] });
    const v = await version();
    const res = await post("/admin/catalog/upsert", { source: "docker", run_id: "r2", entries: [entry("docker-a"), entry("docker-b")] });
    expect(await res.json()).toEqual({ ok: true, upserted: 1, unchanged: 1 });
    const dep = (await env.DB.prepare("SELECT deprecated FROM catalog_items WHERE id = 'docker-b'").first<{ deprecated: number }>())!.deprecated;
    expect(dep).toBe(0);
    expect(await version()).toBeGreaterThan(v);
  });

  it("finish never touches another source's rows, even if named", async () => {
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("docker-a")] });
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [entry("w1")] });
    const res = await post("/admin/catalog/finish", { source: "docker", run_id: "r1", retire: ["w1"] });
    expect(await res.json()).toEqual({ ok: true, retired: 0 });
  });

  it("finish REFUSES to retire most of a source in one run", async () => {
    // A scraper whose upstream moved a folder: 20 rows last hour, 2 this hour → an 18-id list.
    const many = Array.from({ length: 20 }, (_, i) => entry(`c${String(i).padStart(2, "0")}`));
    await post("/admin/catalog/upsert", { source: "cursorrules", run_id: "r1", entries: many });
    await post("/admin/catalog/finish", { source: "cursorrules", run_id: "r1", retire: [] });
    const gone = many.slice(2).map((e) => e.id);
    const res = await post("/admin/catalog/finish", { source: "cursorrules", run_id: "r2", retire: gone });
    expect(await res.json()).toEqual({ ok: true, retired: 0, refused: { wouldRetire: 18, live: 20 } });
    // Nothing was delisted, and the refusal is on the run record.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM catalog_items WHERE deprecated = 1").first<{ n: number }>())!.n).toBe(0);
    expect((await env.DB.prepare("SELECT note FROM catalog_runs WHERE id = 'r2' AND source = 'cursorrules'").first<{ note: string }>())!.note)
      .toMatch(/refused/);
    // …and the override goes through.
    const forced = await post("/admin/catalog/finish", { source: "cursorrules", run_id: "r2", retire: gone, allow_mass_retire: true });
    expect((await forced.json<{ retired: number }>()).retired).toBe(18);
  });

  it("health reports live counts and when each source last finished", async () => {
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("h1"), entry("h2")] });
    await post("/admin/catalog/finish", { source: "docker", run_id: "r1", retire: [] });
    // Admin identity, not the ingest token — this one is for a person, not the robot.
    // Same helper pair the reports tests use (test/helpers.ts); githubId 424242 is the
    // id configured in [env.test.vars] ADMIN_USER_IDS.
    const token = await issueTestSession(await createTestAccount({ githubId: "424242", login: "admin" }));
    const res = await SELF.fetch("https://test.local/admin/catalog/health", { headers: { Authorization: `Bearer ${token}` } });
    const body = await res.json<{ version: number; publishedVersion: number | null; sources: Array<{ source: string; live: number; lastFinishedAt: number }> }>();
    expect(body.sources).toEqual([expect.objectContaining({ source: "docker", live: 2 })]);
    // publishedVersion is the whole point of this route in production: if it lags
    // `version` across a run that changed rows, the KV publish is failing silently
    // and every request is quietly paying the old per-request D1 price.
    expect(body.publishedVersion).toBe(body.version);
    expect(body.sources[0]!.lastFinishedAt).toBeGreaterThan(0);
    // …and the ingest token alone does not open it — a robot credential is not a person.
    expect((await SELF.fetch("https://test.local/admin/catalog/health", { headers: { "X-Catalog-Token": "test-ingest-token" } })).status).toBe(401);
  });

  it("a small source is exempt from the retire guard", async () => {
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("s1"), entry("s2"), entry("s3")] });
    expect((await (await post("/admin/catalog/finish", { source: "docker", run_id: "r1", retire: ["s2", "s3"] })).json<{ retired: number }>()).retired).toBe(2);
  });

  it("a write bumps the catalog version, a retire bumps it, an empty finish does not", async () => {
    const before = await version();
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [
      entry("vv", { catalog: { itemType: "tool", origin: { tier: "community" }, capabilities: [],
        sourceCommit: "abc1234", scan: { status: "checked", checkedAt: "2026-08-28T00:00:00Z", rules: "3" } } }),
    ] });
    const afterWrite = await version();
    expect(afterWrite).toBeGreaterThan(before);
    await post("/admin/catalog/finish", { source: "docker", run_id: "r1", retire: [] });
    expect(await version()).toBe(afterWrite);                 // nothing changed for a client
    await post("/admin/catalog/finish", { source: "docker", run_id: "r2", retire: ["vv"] });
    expect(await version()).toBeGreaterThan(afterWrite);      // a delisting is a change
  });

  it("rejects batches over 500, ids over 128 chars, or a missing source", async () => {
    const big = Array.from({ length: 501 }, (_, i) => entry(`e${i}`));
    expect((await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: big })).status).toBe(400);
    expect((await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("x".repeat(129))] })).status).toBe(400);
    expect((await post("/admin/catalog/upsert", { run_id: "r1", entries: [entry("q")] })).status).toBe(400);
  });

  it("NEVER downgrades: a degraded run keeps the stored scan, licence, stars and commit — and writes nothing", async () => {
    const good = entry("keeper", { catalog: { itemType: "plugin", origin: { tier: "youcoded" },
      scan: { status: "checked", checkedAt: "2026-08-28T00:00:00Z" },
      capabilities: [{ kind: "shell", label: "Runs commands on your computer" }],
      license: "MIT", sourceCommit: "abc1234", stars: 91 } });
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [good] });

    // r2 is what a rate-limited run emits: it could not read the files or the repo.
    const degraded = entry("keeper", { catalog: { itemType: "plugin", origin: { tier: "youcoded" },
      scan: { status: "unchecked" }, capabilities: [] } });
    const res = await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r2", entries: [degraded] });
    // Merged back to exactly what was stored → the write-skip sees no difference.
    expect(await res.json()).toEqual({ ok: true, upserted: 0, unchanged: 1 });

    const cat = (await stored("keeper")).catalog;
    expect(cat.scan).toEqual({ status: "checked", checkedAt: "2026-08-28T00:00:00Z" });
    expect(cat.license).toBe("MIT");
    expect(cat.stars).toBe(91);
    expect(cat.sourceCommit).toBe("abc1234");
    expect(cat.capabilities).toHaveLength(1);
  });

  it("a degraded run that saw a NEW commit keeps the scanned commit, so unread code is never listed as checked", async () => {
    const good = entry("moved", { catalog: { itemType: "plugin", origin: { tier: "youcoded" },
      scan: { status: "checked", checkedAt: "2026-08-28T00:00:00Z", rules: "1" }, capabilities: [], sourceCommit: "a".repeat(40) } });
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [good] });
    const unread = entry("moved", { catalog: { itemType: "plugin", origin: { tier: "youcoded" },
      scan: { status: "unchecked" }, capabilities: [], sourceCommit: "b".repeat(40) } });
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r2", entries: [unread] });
    const cat = (await stored("moved")).catalog;
    expect(cat.scan.status).toBe("checked");
    expect(cat.sourceCommit).toBe("a".repeat(40));
    // And a later run that DID read the new commit moves both together.
    const read = entry("moved", { catalog: { itemType: "plugin", origin: { tier: "youcoded" },
      scan: { status: "caution", checkedAt: "2026-08-29T00:00:00Z", rules: "1", findings: ["x"] }, capabilities: [], sourceCommit: "b".repeat(40) } });
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r3", entries: [read] });
    const after = (await stored("moved")).catalog;
    expect(after.sourceCommit).toBe("b".repeat(40));
    expect(after.scan.status).toBe("caution");
  });

  it("an UPGRADE still wins — a real scan replaces an unchecked one", async () => {
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [entry("up")] });
    const better = entry("up", { catalog: { itemType: "plugin", origin: { tier: "youcoded" },
      scan: { status: "caution", checkedAt: "2026-08-28T01:00:00Z", findings: ["Downloads and runs code from the internet (install.sh)"] },
      capabilities: [], license: "MIT", sourceCommit: "def5678" } });
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r2", entries: [better] });
    const cat = (await stored("up")).catalog;
    expect(cat.scan.status).toBe("caution");
    expect(cat.scan.findings).toHaveLength(1);
  });

  it("shas lists EVERY live id with its commit and rule version, and drops retired ones", async () => {
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [
      entry("a", { catalog: { itemType: "plugin", origin: { tier: "youcoded" }, scan: { status: "checked", rules: "1" }, capabilities: [], sourceCommit: "aaa1111" } }),
      entry("b"),   // no commit, no rules — still listed, so the ingest knows it exists
    ] });
    const shas = async () => (await (await SELF.fetch("https://test.local/admin/catalog/shas?source=wecoded", { headers: TOKEN })).json<{ shas: Record<string, string> }>()).shas;
    expect(await shas()).toEqual({ a: "aaa1111:1", b: ":" });
    await post("/admin/catalog/finish", { source: "wecoded", run_id: "r1", retire: ["b"] });
    expect(await shas()).toEqual({ a: "aaa1111:1" });
  });
});

describe("GET /catalog", () => {
  beforeEach(async () => {
    for (const t of ["catalog_items", "catalog_runs"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });

  it("returns live rows only, with a 5-minute cache header and an ETag", async () => {
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("shown"), entry("gone")] });
    await post("/admin/catalog/finish", { source: "docker", run_id: "r1", retire: ["gone"] });
    const res = await SELF.fetch("https://test.local/catalog");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("etag")).toBeTruthy();
    const body = await res.json<{ generated_at: number; entries: Array<{ id: string; catalog: unknown }> }>();
    expect(body.entries.map((e) => e.id)).toEqual(["shown"]);
    expect(body.entries[0]!.catalog).toBeTruthy();
    expect(typeof body.generated_at).toBe("number");
  });

  it("answers 304 with an empty body when the client already has this version", async () => {
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("a")] });
    const first = await SELF.fetch("https://test.local/catalog");
    const etag = first.headers.get("etag")!;
    const again = await SELF.fetch("https://test.local/catalog", { headers: { "If-None-Match": etag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    // A new upsert moves the ETag, so the client fetches for real again.
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r2", entries: [entry("b")] });
    const third = await SELF.fetch("https://test.local/catalog", { headers: { "If-None-Match": etag } });
    expect(third.status).toBe(200);
  });

  it("the kill switch turns the catalog off without a code change", async () => {
    // env is snapshotted at worker start, so drive the branch directly.
    expect(catalogDisabled({ CATALOG_ENABLED: "0" })).toBe(true);
    expect(catalogDisabled({ CATALOG_ENABLED: "1" })).toBe(false);
    expect(catalogDisabled({})).toBe(false);
  });

  it("a bundle MEMBER id (with a slash) resolves", async () => {
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [
      entry("superpowers/brainstorming", { catalog: { itemType: "skill", partOf: { id: "superpowers", displayName: "Superpowers" }, origin: { tier: "verified" }, scan: { status: "unchecked" }, capabilities: [] } }),
    ] });
    const res = await SELF.fetch("https://test.local/catalog/superpowers/brainstorming");
    expect(res.status).toBe(200);
    expect((await res.json<{ entry: { id: string } }>()).entry.id).toBe("superpowers/brainstorming");
  });

  it("answers 304 from the version row, without reading the catalog", async () => {
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("a1")] });
    const first = await SELF.fetch("https://test.local/catalog");
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^"cat-\d+"$/);
    const again = await SELF.fetch("https://test.local/catalog", { headers: { "If-None-Match": etag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    // A write moves the version, so the same conditional request now gets the payload.
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r2", entries: [entry("a2")] });
    const third = await SELF.fetch("https://test.local/catalog", { headers: { "If-None-Match": etag } });
    expect(third.status).toBe(200);
    expect(third.headers.get("etag")).not.toBe(etag);
  });

  it("returns more than one internal page", async () => {
    const many = Array.from({ length: 500 }, (_, i) => entry(`e${String(i).padStart(3, "0")}`));
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: many });
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("e500"), entry("e501")] });
    const body = await (await SELF.fetch("https://test.local/catalog")).json<{ entries: unknown[] }>();
    expect(body.entries.length).toBe(502);
  });

  it("GET /catalog/:id returns one entry or 404", async () => {
    await post("/admin/catalog/upsert", { source: "docker", run_id: "r1", entries: [entry("one")] });
    expect((await (await SELF.fetch("https://test.local/catalog/one")).json<{ entry: { id: string } }>()).entry.id).toBe("one");
    expect((await SELF.fetch("https://test.local/catalog/none")).status).toBe(404);
  });
});

describe("a re-scan that found nothing new is not a change", () => {
  beforeEach(async () => {
    for (const t of ["catalog_items", "catalog_runs"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });

  // WHY THIS EXISTS. The ingest cannot skip a plugin it has no upstream commit for — our
  // own `local` plugins have no GitHub HEAD to compare — so it re-reads their files every
  // hour and stamps `scan.checkedAt` with the time it read them. That timestamp alone made
  // ~71 rows differ every single hour: they were rewritten, the catalog version was bumped,
  // and the ETag moved. A moving ETag means EVERY client on EVERY device re-downloads the
  // whole multi-megabyte catalog once an hour — Android over mobile data — which is the
  // exact cost the ETag exists to prevent. A verdict that did not change must not look like
  // a change just because we looked at it again.
  it("a fresh checkedAt with an identical verdict writes nothing and holds the ETag", async () => {
    const scanned = (checkedAt: string) => entry("ours", { catalog: {
      itemType: "plugin", origin: { tier: "youcoded" }, capabilities: [],
      scan: { status: "checked", checkedAt, rules: "1" },
    } });
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [scanned("2026-08-30T00:00:00Z")] });
    const before = await version();
    const etagBefore = (await SELF.fetch("https://test.local/catalog")).headers.get("etag");

    // The next hour: same files, same verdict, later clock.
    const res = await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r2", entries: [scanned("2026-08-30T01:00:00Z")] });
    expect(await res.json()).toEqual({ ok: true, upserted: 0, unchanged: 1 });
    expect(await version()).toBe(before);
    expect((await SELF.fetch("https://test.local/catalog")).headers.get("etag")).toBe(etagBefore);
    // The stored age is the one from when the verdict was actually established.
    expect((await stored("ours")).catalog.scan.checkedAt).toBe("2026-08-30T00:00:00Z");
  });

  it("but a verdict that really moved still writes, and carries its new age", async () => {
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [entry("moved", { catalog: {
      itemType: "plugin", origin: { tier: "youcoded" }, capabilities: [],
      scan: { status: "checked", checkedAt: "2026-08-30T00:00:00Z", rules: "1" } } })] });
    const before = await version();
    const res = await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r2", entries: [entry("moved", { catalog: {
      itemType: "plugin", origin: { tier: "youcoded" }, capabilities: [],
      scan: { status: "caution", checkedAt: "2026-08-30T01:00:00Z", findings: ["Downloads and runs code from the internet (install.sh)"], rules: "1" } } })] });
    expect(await res.json()).toEqual({ ok: true, upserted: 1, unchanged: 0 });
    expect(await version()).toBeGreaterThan(before);
    const cat = (await stored("moved")).catalog;
    expect(cat.scan.status).toBe("caution");
    expect(cat.scan.checkedAt).toBe("2026-08-30T01:00:00Z");
  });

  // A rule-set bump must re-scan the world — that is the whole point of `rules` being
  // half the ingest's skip key. It must NOT be swallowed as "same verdict".
  it("a new scan-rules version is a real change even with the same status", async () => {
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [entry("rules", { catalog: {
      itemType: "plugin", origin: { tier: "youcoded" }, capabilities: [],
      scan: { status: "checked", checkedAt: "2026-08-30T00:00:00Z", rules: "1" } } })] });
    const before = await version();
    const res = await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r2", entries: [entry("rules", { catalog: {
      itemType: "plugin", origin: { tier: "youcoded" }, capabilities: [],
      scan: { status: "checked", checkedAt: "2026-08-30T01:00:00Z", rules: "2" } } })] });
    expect(await res.json()).toEqual({ ok: true, upserted: 1, unchanged: 0 });
    expect(await version()).toBeGreaterThan(before);
  });
});

describe("a star count is not a catalog change", () => {
  beforeEach(async () => {
    for (const t of ["catalog_items", "catalog_runs"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });

  // WHY THIS EXISTS. Same failure as the `checkedAt` one above, different field. A
  // snapshot of GET /catalog taken either side of one ingest run was diffed field by
  // field: 97 rows differed and the ONLY field that had moved was `catalog.stars` —
  // e.g. agent-sdk-dev 35664 -> 35665, one new GitHub star. Every one of those rows was
  // rewritten, which bumped catalog_meta.version, which IS the ETag, so the next client
  // to ask got a 4.6 MB 200 instead of a free 304 — 24 full re-downloads per device per
  // day, Android over mobile data. And nothing renders the number: neither the desktop
  // renderer nor the Android app reads `catalog.stars`.
  const starred = (stars: number, extra: Record<string, unknown> = {}) => entry("starry", { catalog: {
    itemType: "plugin", origin: { tier: "community" }, scan: { status: "unchecked" }, capabilities: [], stars,
  }, ...extra });

  it("a changed star count alone writes nothing and holds the ETag", async () => {
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [starred(35664)] });
    const before = await version();
    const etagBefore = (await SELF.fetch("https://test.local/catalog")).headers.get("etag");

    // The next hour: the repo gained one GitHub star and nothing else moved.
    const res = await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r2", entries: [starred(35665)] });
    expect(await res.json()).toEqual({ ok: true, upserted: 0, unchanged: 1 });
    expect(await version()).toBe(before);
    expect((await SELF.fetch("https://test.local/catalog")).headers.get("etag")).toBe(etagBefore);
    expect((await stored("starry")).catalog.stars).toBe(35664);      // the stored count is kept
  });

  // Stars must NOT freeze forever: any row that genuinely changed takes the fresh count,
  // so the number stays accurate everywhere except rows nothing else ever touches.
  it("a star change alongside a real change writes, and stores the NEW count", async () => {
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [starred(100)] });
    const before = await version();
    const res = await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r2", entries: [starred(101, { description: "now describes itself" })] });
    expect(await res.json()).toEqual({ ok: true, upserted: 1, unchanged: 0 });
    expect(await version()).toBeGreaterThan(before);
    const row = await stored("starry");
    expect(row.description).toBe("now describes itself");
    expect(row.catalog.stars).toBe(101);
  });

  it("a first insert stores the star count it was given", async () => {
    const res = await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [starred(7)] });
    expect(await res.json()).toEqual({ ok: true, upserted: 1, unchanged: 0 });
    expect((await stored("starry")).catalog.stars).toBe(7);
  });
});

// Public pages (pages sharing task 22). A page's id is chosen by a stranger, so these pin: it cannot take over
// another listing, pages stay out of the big catalog, they have their own version, and ratings/installs accept them.
describe("public pages in the catalog", () => {
  const PAGE = "money-3f9a2c";
  const pageEntry = (id = PAGE, extra: Record<string, unknown> = {}) => entry(id, {
    type: "page", sourceType: "page", sourceRef: `pages/${id}`,
    catalog: { itemType: "page", origin: { tier: "community" }, scan: { status: "unchecked" }, capabilities: [], page: { contentId: "sha256:x" } },
    ...extra,
  });
  const pagesVersion = async () => (await env.DB.prepare("SELECT version FROM catalog_meta WHERE id = 'pages'").first<{ version: number }>())?.version ?? 0;
  beforeEach(async () => {
    for (const t of ["catalog_items", "catalog_runs", "installs", "sessions", "identities", "users"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
    await env.DB.prepare("DELETE FROM catalog_meta WHERE id = 'pages'").run();
  });

  it("accepts the pages source and only page-shaped ids", async () => {
    expect((await post("/admin/catalog/upsert", { source: "pages", run_id: "r1", entries: [pageEntry()] })).status).toBe(200);
    expect((await post("/admin/catalog/upsert", { source: "pages", run_id: "r1", entries: [pageEntry("youcoded-inbox")] })).status).toBe(400);
    expect((await post("/admin/catalog/upsert", { source: "pages", run_id: "r1", entries: [pageEntry("../x-aaaaaa")] })).status).toBe(400);
  });

  it("a page can never take over a plugin's row, and a plugin source can never take over a page", async () => {
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [entry("money-3f9a2c")] });
    expect((await post("/admin/catalog/upsert", { source: "pages", run_id: "r2", entries: [pageEntry()] })).status).toBe(400);
    expect((await stored("money-3f9a2c")).type).toBe("plugin");
    await env.DB.prepare("DELETE FROM catalog_items").run();
    await post("/admin/catalog/upsert", { source: "pages", run_id: "r3", entries: [pageEntry()] });
    expect((await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r4", entries: [entry("money-3f9a2c")] })).status).toBe(400);
    expect((await stored("money-3f9a2c")).type).toBe("page");
  });

  it("keeps pages out of GET /catalog and serves them on GET /catalog/pages", async () => {
    await post("/admin/catalog/upsert", { source: "wecoded", run_id: "r1", entries: [entry("plain")] });
    await post("/admin/catalog/upsert", { source: "pages", run_id: "r2", entries: [pageEntry()] });
    const big = await (await SELF.fetch("https://test.local/catalog")).json<{ entries: Array<{ id: string }> }>();
    expect(big.entries.map((e) => e.id)).toEqual(["plain"]);
    const res = await SELF.fetch("https://test.local/catalog/pages");
    expect(res.status).toBe(200);
    const pages = await res.json<{ entries: Array<{ id: string }> }>();
    expect(pages.entries.map((e) => e.id)).toEqual([PAGE]);
    // "pages" is a route, not a listing id, and the single-entry read still works for a page id.
    expect((await SELF.fetch(`https://test.local/catalog/${PAGE}`)).status).toBe(200);
  });

  it("a page change moves only the pages version, so the big catalog's cached copy stays valid", async () => {
    const before = await version();
    await post("/admin/catalog/upsert", { source: "pages", run_id: "r1", entries: [pageEntry()] });
    expect(await version()).toBe(before);
    expect(await pagesVersion()).toBe(1);
    // identical re-send writes nothing and keeps the ETag
    await post("/admin/catalog/upsert", { source: "pages", run_id: "r2", entries: [pageEntry()] });
    expect(await pagesVersion()).toBe(1);
    const etag = (await SELF.fetch("https://test.local/catalog/pages")).headers.get("etag")!;
    const again = await SELF.fetch("https://test.local/catalog/pages", { headers: { "If-None-Match": etag } });
    expect(again.status).toBe(304);
  });

  it("retiring a page (the owner deleted its folder) removes it from the list", async () => {
    await post("/admin/catalog/upsert", { source: "pages", run_id: "r1", entries: [pageEntry()] });
    await post("/admin/catalog/finish", { source: "pages", run_id: "r2", retire: [PAGE] });
    const pages = await (await SELF.fetch("https://test.local/catalog/pages")).json<{ entries: unknown[] }>();
    expect(pages.entries).toEqual([]);
  });

  it("ratings-style id checks and install counts accept a page id", async () => {
    await post("/admin/catalog/upsert", { source: "pages", run_id: "r1", entries: [pageEntry()] });
    const account = await createTestAccount({ login: "pagefan" });
    const token = await issueTestSession(account);
    const inst = await SELF.fetch("https://test.local/installs", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ plugin_id: PAGE }) });
    expect(inst.status).toBe(200);
    const unknown = await SELF.fetch("https://test.local/installs", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ plugin_id: "nobody-aaaaaa" }) });
    expect(unknown.status).toBe(400);
    const stats = await (await SELF.fetch("https://test.local/stats")).json<{ plugins: Record<string, { installs: number }> }>();
    expect(stats.plugins[PAGE]?.installs).toBe(1);
  });
});

// WHY (marketplace complete §"Recently updated"): `updatedAt` is when a listing's own files last changed.
// It is stamped here, from the folder's identity, so another plugin's commit in a shared repo never moves it.
describe("updatedAt: when a listing's own files last changed", () => {
  beforeEach(async () => {
    for (const t of ["catalog_items", "catalog_runs"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });
  const cat = (extra: Record<string, unknown>) => ({ itemType: "plugin", origin: { tier: "community" },
    scan: { status: "checked", checkedAt: "2026-08-28T00:00:00Z", rules: "1" }, capabilities: [], ...extra });
  const send = (extra: Record<string, unknown>, top: Record<string, unknown> = {}) =>
    post("/admin/catalog/upsert", { source: "wecoded", run_id: "r", entries: [entry("u", { catalog: cat(extra), ...top })] });
  const folder = { sourceType: "git-subdir", sourceSubdir: "plugins/u" };

  it("is not set on first sight, then moves only when the folder does", async () => {
    await send({ sourceTree: "t1", sourceCommit: "c1" }, folder);
    expect((await stored("u")).updatedAt).toBeUndefined();
    await send({ sourceTree: "t1", sourceCommit: "c2" }, folder);   // a neighbour's commit
    expect((await stored("u")).updatedAt).toBeUndefined();
    await send({ sourceTree: "t2", sourceCommit: "c3" }, folder);
    const when = (await stored("u")).updatedAt as string;
    expect(when).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const res = await send({ sourceTree: "t2", sourceCommit: "c3" }, folder);
    expect(await res.json()).toEqual({ ok: true, upserted: 0, unchanged: 1 });
    expect((await stored("u")).updatedAt).toBe(when);
  });

  it("a folder hash appearing for the first time is not an update", async () => {
    await send({ sourceCommit: "c1" }, folder);
    await send({ sourceCommit: "c2", sourceTree: "t1" }, folder);
    expect((await stored("u")).updatedAt).toBeUndefined();
  });

  it("a whole-repo plugin moves with its commit; a folder in a shared repo with no hash never does", async () => {
    await send({ sourceCommit: "c1" });
    await send({ sourceCommit: "c2" });
    expect((await stored("u")).updatedAt).toBeDefined();
    await env.DB.prepare("DELETE FROM catalog_items").run();
    await send({ sourceCommit: "c1" }, folder);
    await send({ sourceCommit: "c2" }, folder);
    expect((await stored("u")).updatedAt).toBeUndefined();
  });

  it("the folder hash travels with its commit: an unread new commit keeps the old pair", async () => {
    await send({ sourceTree: "t1", sourceCommit: "c1" }, folder);
    await send({ sourceTree: "t2", sourceCommit: "c2", scan: { status: "unchecked" } }, folder);
    expect((await stored("u")).catalog).toMatchObject({ sourceCommit: "c1", sourceTree: "t1" });
    expect((await stored("u")).updatedAt).toBeUndefined();
  });

  it("a new commit sent without a folder hash drops the old commit's hash", async () => {
    await send({ sourceTree: "t1", sourceCommit: "c1" }, folder);
    await send({ sourceCommit: "c2" }, folder);
    expect((await stored("u")).catalog.sourceTree).toBeUndefined();
  });
});

describe("basedOn (\"Originally forked from\")", () => {
  it("is stored as sent, and goes when the author removes it", async () => {
    const cat = (extra: Record<string, unknown>) => ({ itemType: "plugin", origin: { tier: "youcoded" }, scan: { status: "unchecked" }, capabilities: [], ...extra });
    const send = (extra: Record<string, unknown>) => post("/admin/catalog/upsert", { source: "wecoded", run_id: "r", entries: [entry("kid", { catalog: cat(extra) })] });
    await send({ basedOn: { id: "parent" } });
    expect((await stored("kid")).catalog.basedOn).toEqual({ id: "parent" });
    await send({});
    expect((await stored("kid")).catalog.basedOn).toBeUndefined();
  });
});
