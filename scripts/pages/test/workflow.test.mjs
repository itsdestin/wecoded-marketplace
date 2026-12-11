// Pins the safety of the page-submission workflow. Plain text checks (no YAML library in this repo's scripts):
// the file is small and these rules are about what must NOT appear in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeApi } from "../run-check.mjs";
import { runCheck } from "../check-pr.mjs";

const wf = (n) => fs.readFileSync(new URL(`../../../.github/workflows/${n}`, import.meta.url), "utf8");
const check = wf("pages-pr-check.yml");
const code = check.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");

test("it runs only for pull_request_target on pages/**, never on a push (so never on session/** branches)", () => {
  assert.match(code, /^on:\n  pull_request_target:/m);
  assert.doesNotMatch(code, /^\s{2}(push|pull_request|workflow_dispatch|schedule|issue_comment|workflow_run):/m);
  assert.match(code, /paths:\n\s+- 'pages\/\*\*'/);
});

test("it checks out the BASE commit only and never the pull request's head", () => {
  assert.match(code, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(code, /persist-credentials: false/);
  assert.equal((code.match(/actions\/checkout@/g) ?? []).length, 1);
  assert.doesNotMatch(code, /pull_request\.head\.(sha|ref)/);
  assert.doesNotMatch(code, /refs\/pull\//);
});

test("no PR-controlled text is ever placed in a run: line (values come in as env)", () => {
  const lines = code.split("\n");
  lines.forEach((l, i) => {
    if (/^\s*run:/.test(l)) {
      assert.doesNotMatch(l, /\$\{\{/, `run line uses an expression: ${l}`);
      // a block scalar: every following more-indented line must be expression-free too
      if (/run:\s*[|>]/.test(l)) for (let j = i + 1; j < lines.length && /^\s{10,}/.test(lines[j]); j++) assert.doesNotMatch(lines[j], /\$\{\{/);
    }
  });
});

test("least permissions: read the repo, write only pull-request comments and labels", () => {
  assert.match(code, /^permissions:\n  contents: read\n  pull-requests: write\n/m);
  assert.doesNotMatch(code, /contents: write|issues: write|actions: write|id-token|packages:/);
});

test("AUTO-MERGE IS OFF: no merge step or merge call exists in any page workflow or its runner", () => {
  assert.doesNotMatch(code, /\b(gh pr merge|pulls\/.*\/merge|automerge|enable-auto-merge|merge-method|squash|workflow_dispatch|actions\/github-script|peter-evans|pascalgn)/i);
  assert.doesNotMatch(code, /\bPUT\b/);
  const runner = fs.readFileSync(new URL("../run-check.mjs", import.meta.url), "utf8");
  // the only mention of merging in the runner is the function that always throws, and the check is never given autoMerge
  assert.match(runner, /async merge\(\) \{ throw new Error\("automatic merging is not enabled"\); \}/);
  assert.doesNotMatch(runner, /autoMerge:\s*true/);
  assert.doesNotMatch(runner, /method:\s*"PUT"|"PUT"/);
  assert.match(runner, /runCheck\(api, author, \{\}\)/);
});

test("the runner can never merge: a fully valid submission is commented on and left open", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => { calls.push(`${init.method ?? "GET"} ${url}`); return new Response("{}", { status: 404 }); };
  const api = makeApi({ fetchImpl, token: "t", repo: "o/r", prNumber: 5, headRepo: "x/r", baseSha: "a".repeat(40) });
  await assert.rejects(() => api.merge("b".repeat(40)), /not enabled/);
  // And through runCheck with a fake API that would accept a merge if asked: autoMerge is not passed, so it is never asked.
  let asked = false;
  const fake = { headSha: async () => "s", listFiles: async () => ({ files: [], truncated: false }), tree: async () => [], baseOwners: async () => null, blob: async () => Buffer.alloc(0), merge: async () => { asked = true; }, comment: async () => {}, label: async () => {} };
  await runCheck(fake, "sam", {});
  assert.equal(asked, false);
  assert.ok(!calls.some((c) => c.startsWith("PUT")));
});

test("the runner refuses odd context values instead of building URLs from them", () => {
  const ok = { token: "t", repo: "o/r", prNumber: 1, headRepo: "x/r", baseSha: "a".repeat(40) };
  assert.doesNotThrow(() => makeApi(ok));
  for (const bad of [{ repo: "o/r/../x" }, { headRepo: "x/r?a=b" }, { baseSha: "main" }, { prNumber: 0 }, { prNumber: 1.5 }]) assert.throws(() => makeApi({ ...ok, ...bad }), /bad context/);
});

test("a page-only change redeploys nothing and rebuilds no plugin index; a page change DOES rebuild the pages catalog", () => {
  const deploy = wf("worker-deploy.yml");
  assert.match(deploy, /paths:\n\s+- "worker\/\*\*"\n\s+- "\.github\/workflows\/worker-deploy\.yml"/);   // no pages/** (nor **) here
  assert.match(wf("validate-plugin-pr.yml"), /- '!pages\/\*\*'/);
  const ingest = wf("catalog-ingest.yml");
  assert.match(ingest, /push:\n\s+branches: \[master\]\n\s+paths:\n\s+- 'pages\/\*\*'/);
  assert.match(ingest, /IN_SOURCE: \$\{\{ github\.event_name == 'push' && 'pages' \|\| inputs\.source \}\}/);
});
