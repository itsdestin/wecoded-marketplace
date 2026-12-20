import { test } from "node:test";
import assert from "node:assert/strict";
import docker from "./fixtures/docker-sample.json" with { type: "json" };
import copilot from "./fixtures/copilot-marketplace-sample.json" with { type: "json" };
import fs from "node:fs";
import { normalise as normaliseDocker } from "../sources/docker.mjs";
import { normalise as normaliseCopilot, resolveExternal } from "../sources/awesome-copilot.mjs";
import { github } from "../lib/http.mjs";
import { normalise as normaliseRules } from "../sources/cursorrules.mjs";

test("docker: slug from the map key, verified when Docker built the image, secrets/oauth/hosts → capabilities", () => {
  const [brave] = normaliseDocker(docker);
  assert.equal(brave.id, "docker-brave");
  assert.equal(brave.displayName, "Brave Search");
  assert.equal(brave.catalog.itemType, "tool");
  assert.equal(brave.catalog.origin.tier, "verified");          // image starts with mcp/
  assert.equal(brave.catalog.origin.mirroredFrom, "Docker MCP Catalog");
  assert.equal(brave.catalog.license, "MIT");                    // "MIT License" → SPDX
  assert.equal(brave.catalog.upstreamId, "brave");
  assert.equal(brave.repoUrl, "https://github.com/brave/brave-search-mcp-server");
  assert.match(brave.catalog.sourceCommit, /^[0-9a-f]{7,40}$/);  // from source .../tree/<sha>
  assert.ok(brave.catalog.capabilities.some((c) => c.kind === "secret" && c.detail === "BRAVE_API_KEY"));
  assert.ok(brave.catalog.capabilities.some((c) => c.kind === "network"));
  assert.ok(brave.catalog.capabilities.some((c) => c.kind === "adds" && /tool/.test(c.label)));
  assert.equal(brave.catalog.scan.status, "unchecked");           // no files read here; Docker's provenance is not our scan
  assert.equal(brave.sourceType, "mcp-registry");
});

test("copilot: in-repo plugins pin to the repo sha as git-subdir; external ones resolve their tag", () => {
  const rows = normaliseCopilot(copilot, { repoSha: "deadbeef", resolveRef: () => "cafe1234" });
  const inRepo = rows.find((r) => r.id === "copilot-accessibility-kanban");
  assert.equal(inRepo.sourceType, "git-subdir");
  assert.equal(inRepo.sourceRef, "https://github.com/github/awesome-copilot.git");
  assert.equal(inRepo.sourceSubdir, "plugins/accessibility-kanban");
  assert.equal(inRepo.catalog.sourceCommit, "deadbeef");
  assert.equal(inRepo.catalog.origin.tier, "verified");
  assert.equal(inRepo.catalog.license, "MIT");
  const ext = rows.find((r) => r.id === "copilot-agent-council");
  assert.equal(ext.sourceType, "url");
  assert.equal(ext.sourceRef, "https://github.com/Avyayalaya/agent-council.git");
  assert.equal(ext.catalog.sourceCommit, "cafe1234");
  assert.equal(ext.catalog.origin.tier, "community");
});

test("copilot: a dead tag uses the recorded commit, no commit at all drops only that plugin, an outage still fails", async () => {
  const plugins = [
    { name: "good", source: { source: "github", repo: "a/good", ref: "v1" } },
    { name: "retagged", source: { source: "github", repo: "a/moved", ref: "v0.4.1", sha: "abc1234" } },
    { name: "same-tag", source: { source: "github", repo: "a/moved", ref: "v0.4.1", sha: "def5678" } },
    { name: "dead-tag", source: { source: "github", repo: "a/moved", ref: "v9" } },
    { name: "unsafe", source: { source: "github", repo: "a/moved", ref: "../../../users/x" } },
    { name: "gone", source: { source: "github", repo: "a/gone", sha: "ffff000" } },
  ];
  const answers = { "/repos/a/good/commits/v1": "good1", "/repos/a/moved/commits/abc1234": "abc1234full", "/repos/a/moved/commits/def5678": "def5678full" };
  const gh = async (p) => {
    assert.ok(!p.includes(".."));                                          // never asked about another address
    if (answers[p]) return { sha: answers[p] };
    if (p.startsWith("/repos/a/gone")) return null;                          // 404: the repo is gone
    throw Object.assign(new Error(`GET ${p} → 422`), { status: 422 });       // repo exists, name does not
  };
  const warnings = [];
  const { resolveRef, unavailable } = await resolveExternal(plugins, { gh, log: (m) => warnings.push(m) });
  const rows = normaliseCopilot({ plugins }, { repoSha: "r", resolveRef, unavailable });
  assert.deepEqual(rows.map((r) => [r.id, r.catalog.sourceCommit]), [["copilot-good", "good1"], ["copilot-retagged", "abc1234full"], ["copilot-same-tag", "def5678full"]]);
  assert.equal(warnings.length, 5);   // each bad entry is named in the run's log
  const down = async () => { throw Object.assign(new Error("GET x → 502"), { status: 502 }); };
  await assert.rejects(resolveExternal(plugins, { gh: down }), /502/);
});

test("cursorrules: one prompt row per .mdc, CC0, text inline", () => {
  const text = fs.readFileSync(new URL("./fixtures/cursorrules-sample.mdc", import.meta.url), "utf8");
  const [row] = normaliseRules([{ path: "rules/android-jetpack-compose-cursorrules-prompt-file.mdc", text }], { sha: "88ab01d" });
  assert.equal(row.id, "cursorrules-android-jetpack-compose");
  assert.equal(row.type, "prompt");
  assert.equal(row.catalog.itemType, "prompt");
  assert.equal(row.catalog.license, "CC0-1.0");
  assert.equal(row.version, "88ab01d");   // the commit IS the version — see Task 2; "1.0.0" would never move
  assert.match(row.description, /Jetpack Compose/);
  assert.ok(row.prompt.includes("Jetpack Compose"));
  assert.equal(row.catalog.scan.status, "checked");
  assert.deepEqual(row.catalog.capabilities, []);
});

test("github: a brief 5xx or dropped connection is retried, a lasting one still fails, a 422 is not retried", async (t) => {
  const waits = github.retryWaitsMs, token = process.env.GITHUB_TOKEN;
  github.retryWaitsMs = [0, 0]; process.env.GITHUB_TOKEN = "t";
  t.after(() => { github.retryWaitsMs = waits; github.outage = false; if (token === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = token; });
  let calls = 0;
  const answer = (...statuses) => { calls = 0; github.outage = false; t.mock.method(globalThis, "fetch", async () => {
    const status = statuses[Math.min(calls++, statuses.length - 1)];
    if (status === "dropped") throw new TypeError("fetch failed");
    return new Response("{}", { status });
  }); };
  answer(502, 200); assert.deepEqual(await github("/x"), {}); assert.equal(calls, 2);
  answer("dropped", 200); assert.deepEqual(await github("/x"), {}); assert.equal(calls, 2);
  answer("dropped"); await assert.rejects(github("/x"), /fetch failed/); assert.equal(calls, 3);
  answer(502); await assert.rejects(github("/x"), /502/); assert.equal(calls, 3);
  await assert.rejects(github("/y"), /502/); assert.equal(calls, 4);   // outage: no more waiting
  answer(422); await assert.rejects(github("/x"), (e) => e.status === 422); assert.equal(calls, 1);
});
