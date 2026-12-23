// Plain-JS twin of the app's package-format validator (youcoded/desktop/src/main/pages/sharing/package-format.ts).
//
// WHY a twin: CI re-checks every page submission with no TypeScript build and without trusting
// the app that made it. Both validators are run against test/fixtures/package-cases.json so
// they refuse and accept the same things. Rules: design doc section 2.6.
// One known difference: the app also runs its own connection parser (a page that silently loses
// connection lines is refused there); CI cannot import app code, so here a connection is only
// checked for shape and for its program file being in the package.
import { gunzipSync } from "node:zlib";
import { contentId, pathProblem, isDotPath } from "./content-id.mjs";

// WHY (review 3, finding 10): text a stranger writes is drawn in listings and popups; a right-to-left override reorders the words beside it and a name of
// zero-width spaces draws as nothing. KEEP IN STEP with PAGE_SESSION_HIDDEN_CHARS in youcoded/desktop/src/shared/pages-types.ts (the app's own test compares them).
export const HIDDEN_CHARS = /[\p{Cf}\u{E0000}-\u{E007F}]/u;

function hasHiddenText(root) {
  const stack = [root];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") { if (HIDDEN_CHARS.test(v)) return true; }
    else if (Array.isArray(v)) stack.push(...v);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { if (HIDDEN_CHARS.test(k)) return true; stack.push(x); }
  }
  return false;
}

export const LIMITS = {
  maxFiles: 200,
  maxInflatedJson: 28 * 1024 * 1024, // 20 MB of bytes is about 27 MB as base64
  maxDecodedTotal: 20 * 1024 * 1024,
  maxPageHtml: 5 * 1024 * 1024,
  maxStarterData: 1024 * 1024,
  maxStarterDepth: 20,
  // Containers in the whole package JSON and in page.json (review 1, finding 14). Real packages hold a few hundred.
  maxJsonNodes: 2_000_000,
  maxPageJsonNodes: 200_000,
  maxName: 80,
  maxDescription: 500,
};
export const PROGRAM_EXTENSIONS = [".mjs", ".js", ".cjs", ".py", ".sh"];
export const SUPPORTED_FORMAT_VERSION = 1;
const RESERVED_WORDS = ["youcoded", "wecoded", "official"];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,56}-[a-z0-9]{6}$/;

export class PackageError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, msg) => { throw new PackageError(code, msg); };

/**
 * A path that is also a folder of another path (a.js and a.js/b.js), case-insensitively. Such a set passes every other
 * rule yet can never be written to disk: a live listing nobody could install (review 1, finding 11). Returns the path or null.
 */
export function pathCollision(paths) {
  const files = new Set(); const dirs = new Set();
  for (const p of paths) {
    const lower = p.toLowerCase();
    if (dirs.has(lower)) return p;
    const parts = lower.split("/");
    for (let i = 1; i < parts.length; i++) { const anc = parts.slice(0, i).join("/"); if (files.has(anc)) return p; dirs.add(anc); }
    files.add(lower);
  }
  return null;
}

/**
 * Depth AND number of containers ([ and {) in JSON text, one pass, before JSON.parse; ignores brackets inside
 * strings. WHY the count (review 1, finding 14): depth alone let 27 MB of "[]," through (0.9 s, 640 MB to parse).
 * Stops past `maxNodes` so hostile text is refused without walking all of it.
 */
export function jsonShape(text, maxNodes = Infinity) {
  let depth = 0, max = 0, nodes = 0, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") { if (++depth > max) max = depth; if (++nodes > maxNodes) return { depth: max, nodes }; }
    else if (c === "}" || c === "]") depth--;
  }
  return { depth: max, nodes };
}
/** Highest nesting of [ and { in JSON text, ignoring brackets inside strings. Runs BEFORE JSON.parse. */
export function jsonDepth(text) { return jsonShape(text).depth; }

const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;
/** page.json as it travels: keys sorted, `updatedAt` removed (it moves without a real change). */
export function canonicalPageJson(obj) {
  const { updatedAt: _drop, ...rest } = obj;
  return JSON.stringify(sortKeys(rest), null, 2) + "\n";
}

function semverParts(v) { return String(v).split(".").map((n) => parseInt(n, 10) || 0); }
export function appAtLeast(appVersion, minApp) {
  const a = semverParts(appVersion), m = semverParts(minApp);
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (m[i] || 0)) return (a[i] || 0) > (m[i] || 0); }
  return true;
}

function decodeFile(f, state) {
  if (f.encoding !== "utf8" && f.encoding !== "base64") fail("BAD_FILE", `file ${f.path}: unknown encoding`);
  if (!Number.isInteger(f.size) || f.size < 0) fail("SIZE_MISMATCH", `file ${f.path}: bad size`);
  // WHY check the declared size first: refuse before allocating a huge buffer.
  if (state.total + f.size > LIMITS.maxDecodedTotal) fail("TOO_BIG", "package is larger than 20 MB");
  if (typeof f.data !== "string") fail("BAD_FILE", `file ${f.path}: no data`);
  const bytes = f.encoding === "utf8" ? Buffer.from(f.data, "utf8") : Buffer.from(f.data, "base64");
  if (f.encoding === "base64" && bytes.toString("base64") !== f.data) fail("BAD_FILE", `file ${f.path}: not canonical base64`);
  if (bytes.length !== f.size) fail("SIZE_MISMATCH", `file ${f.path}: size says ${f.size}, data is ${bytes.length}`);
  state.total += bytes.length;
  if (state.total > LIMITS.maxDecodedTotal) fail("TOO_BIG", "package is larger than 20 MB");
  return bytes;
}

/**
 * Validate a package's gzip bytes. Throws PackageError(code) or returns
 * { pkg, files:[{path,bytes}], contentId, pageJson }.
 * @param {Uint8Array} gz
 * @param {{appVersion?:string}} [opts] appVersion: the app (or CI "infinity") checking minApp
 */
export function validatePackage(gz, opts = {}) {
  let text;
  try {
    // WHY maxOutputLength: counts while inflating, so a gzip bomb stops at the cap instead of filling memory.
    text = gunzipSync(Buffer.from(gz), { maxOutputLength: LIMITS.maxInflatedJson + 1 }).toString("utf8");
  } catch (e) {
    if (e && e.code === "ERR_BUFFER_TOO_LARGE") fail("TOO_BIG", "package inflates past the allowed size");
    fail("BAD_FORMAT", "not a gzip file");
  }
  if (Buffer.byteLength(text) > LIMITS.maxInflatedJson) fail("TOO_BIG", "package inflates past the allowed size");
  // starterData is the only free-form part: depth is capped on the raw text before any object exists.
  const shape = jsonShape(text, LIMITS.maxJsonNodes);
  if (shape.depth > LIMITS.maxStarterDepth + 1) fail("STARTER_DEEP", "starter data nests too deeply");
  if (shape.nodes > LIMITS.maxJsonNodes) fail("TOO_BIG", "package holds too many nested values");
  let pkg;
  try { pkg = JSON.parse(text); } catch { fail("BAD_FORMAT", "not JSON"); }
  if (!pkg || typeof pkg !== "object" || pkg.format !== "youcoded-page") fail("BAD_FORMAT", "not a youcoded page");
  if (pkg.formatVersion !== SUPPORTED_FORMAT_VERSION) fail("BAD_FORMAT", "unknown format version");
  // WHY a bad minApp is refused (review 1, finding 22): appAtLeast read an unparsable one as 0.0.0 and let it through.
  if (pkg.minApp !== undefined && (typeof pkg.minApp !== "string" || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(pkg.minApp))) fail("BAD_FORMAT", "minApp is not a version");
  if (opts.appVersion !== undefined && typeof pkg.minApp === "string" && !appAtLeast(opts.appVersion, pkg.minApp))
    fail("NEEDS_NEWER_APP", `needs app ${pkg.minApp}`);
  if (typeof pkg.id !== "string" || !ID_RE.test(pkg.id)) fail("BAD_ID", "id is not a lowercase slug ending in 6 random characters");
  if (typeof pkg.name !== "string" || !pkg.name.trim()) fail("BAD_FORMAT", "no name");
  if (HIDDEN_CHARS.test(pkg.name)) fail("BAD_FORMAT", "name holds hidden or text-direction characters");
  if (typeof pkg.description === "string" && HIDDEN_CHARS.test(pkg.description)) fail("BAD_FORMAT", "description holds hidden or text-direction characters");
  // WHY the caps (review 1, finding 18): name and description flow to the record, the popup and the assistant.
  if (pkg.name.length > LIMITS.maxName) fail("BAD_FORMAT", "name is too long");
  if (pkg.description !== undefined && (typeof pkg.description !== "string" || pkg.description.length > LIMITS.maxDescription)) fail("BAD_FORMAT", "description is too long");
  if (!Number.isInteger(pkg.version) || pkg.version < 1) fail("BAD_FORMAT", "bad version");
  if (!Array.isArray(pkg.files)) fail("BAD_FORMAT", "no files");
  // WHY before decoding anything: a package of a million tiny entries must not allocate a million buffers.
  if (pkg.files.length > LIMITS.maxFiles) fail("TOO_MANY_FILES", "more than 200 files");

  const seen = new Set();
  const state = { total: 0 };
  const files = [];
  for (const f of pkg.files) {
    if (!f || typeof f !== "object") fail("BAD_FILE", "bad file entry");
    const bad = pathProblem(f.path);
    if (bad) fail("BAD_PATH", `${bad}: ${JSON.stringify(f.path)}`);
    if (HIDDEN_CHARS.test(f.path)) fail("BAD_PATH", `hidden characters in a file name: ${JSON.stringify(f.path)}`);
    if (isDotPath(f.path)) fail("BAD_PATH", `dot-file: ${f.path}`);
    const lower = f.path.toLowerCase();
    if (seen.has(lower)) fail("CASE_TWIN", `two paths equal ignoring case: ${f.path}`);
    seen.add(lower);
    files.push({ path: f.path, bytes: decodeFile(f, state) });
  }
  const clash = pathCollision(files.map((f) => f.path));
  if (clash) fail("BAD_PATH", `a path is also a folder of another file: ${clash}`);
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  if (!byPath.has("page.html")) fail("BAD_FILE_SET", "no page.html");
  if (!byPath.has("page.json")) fail("BAD_FILE_SET", "no page.json");
  if (byPath.get("page.html").length > LIMITS.maxPageHtml) fail("HTML_TOO_BIG", "page.html over 5 MB");

  // WHY page.json gets the same pre-scan (review 1, finding 14): it travels as a string, so the package-level scan never saw it.
  const pageJsonText = byPath.get("page.json").toString("utf8");
  const pageShape = jsonShape(pageJsonText, LIMITS.maxPageJsonNodes);
  if (pageShape.depth > LIMITS.maxStarterDepth + 1 || pageShape.nodes > LIMITS.maxPageJsonNodes) fail("BAD_FORMAT", "page.json is nested too deeply or holds too many values");
  let pageJson;
  try { pageJson = JSON.parse(pageJsonText); } catch { fail("BAD_FORMAT", "page.json is not JSON"); }
  if (!pageJson || typeof pageJson !== "object" || Array.isArray(pageJson)) fail("BAD_FORMAT", "page.json is not an object");
  if ("updatedAt" in pageJson) fail("BAD_FORMAT", "page.json carries updatedAt (not canonical)");
  if (hasHiddenText(pageJson)) fail("BAD_FORMAT", "page.json holds hidden or text-direction characters");

  const programFiles = pageJson.programFiles === undefined ? [] : pageJson.programFiles;
  if (!Array.isArray(programFiles) || programFiles.some((p) => typeof p !== "string")) fail("PROGRAM_FILES", "programFiles must be a list of paths");
  for (const p of programFiles) {
    if (!byPath.has(p)) fail("PROGRAM_FILES", `programFiles names a missing file: ${p}`);
    if (!PROGRAM_EXTENSIONS.some((e) => p.endsWith(e))) fail("PROGRAM_TYPE", `the app cannot run ${p}`);
  }
  // WHY exact set: anything beyond page.html/page.json/page.md and the declared programs must not travel.
  const allowed = new Set(["page.html", "page.json", "page.md", ...programFiles]);
  for (const f of files) if (!allowed.has(f.path)) fail("BAD_FILE_SET", `file not allowed in a package: ${f.path}`);

  const connections = pageJson.connections === undefined ? [] : pageJson.connections;
  if (!Array.isArray(connections)) fail("BAD_FORMAT", "connections must be a list");
  for (const c of connections) {
    if (!c || typeof c !== "object" || typeof c.kind !== "string") fail("BAD_FORMAT", "a connection has no kind");
    if (c.kind === "program" && !programFiles.includes(c.file)) fail("PROGRAM_FILES", "a program connection names a file that is not in programFiles");
  }

  if (pkg.starterData !== undefined && Buffer.byteLength(JSON.stringify(pkg.starterData)) > LIMITS.maxStarterData)
    fail("STARTER_TOO_BIG", "starter data over 1 MB");

  const computed = contentId(files);
  if (pkg.contentId !== computed) fail("CONTENT_ID_MISMATCH", "declared contentId differs from the files");
  return { pkg, files, contentId: computed, pageJson };
}

/** Lower-case, NFKC, letters and digits only: "Y o u Coded" and fullwidth lookalikes collapse. */
export function foldName(s) { return String(s).normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, ""); }

/** Reserved or lookalike ids/names (design T8). Returns a reason or null. */
export function reservedProblem(pkg) {
  const slug = pkg.id.replace(/-[a-z0-9]{6}$/, "");
  for (const w of RESERVED_WORDS) {
    if (foldName(slug).startsWith(w)) return `id starts with the reserved word "${w}"`;
    if (foldName(pkg.name).startsWith(w)) return `name starts with the reserved word "${w}"`;
  }
  return null;
}

/** What meta.json must say for this package (CI re-derives it; the app writes the same). */
export function deriveMeta(result, owner) {
  const { pkg, pageJson } = result;
  const kinds = new Set((Array.isArray(pageJson.connections) ? pageJson.connections : []).map((c) => c.kind));
  const meta = {
    id: pkg.id, name: pkg.name, description: pkg.description ?? "", version: pkg.version,
    contentId: result.contentId, minApp: pkg.minApp ?? "1.0.0", owner, abilities: [...kinds].sort(),
  };
  if (pkg.basedOn) meta.basedOn = pkg.basedOn;
  return meta;
}
