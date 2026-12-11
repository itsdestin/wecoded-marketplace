// Content fingerprint for a shared Page ("contentId"), CI twin.
//
// WHY a twin: the app (youcoded/desktop/src/main/content-id.ts) and this repo's checker must
// compute the SAME id from the same files, or CI would reject honest pages. Both read the
// shared vectors in test/fixtures/content-id-vectors.json; change one side only together
// with the other and that file. Design: docs/active/specs/2026-12-10-pages-sharing-technical-design.md 2.3.
//
// Algorithm v1: sha256("yc-content-v1\0" || for each file sorted by the UTF-8 bytes of its
// path: u64be(len(path)) || path || u64be(len(bytes)) || bytes), written "sha256:<hex>".
// Bytes are used exactly as given (no newline normalisation), hence `pages/** -text`.
import { createHash } from "node:crypto";

export const CONTENT_ID_PREFIX = "yc-content-v1\0";
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Why a package path is unsafe, or null when it is fine. ASCII `[A-Za-z0-9._-]` and `/` only. */
export function pathProblem(p) {
  if (typeof p !== "string" || p.length === 0) return "empty path";
  if (p.length > 120) return "path longer than 120 characters";
  if (!/^[A-Za-z0-9._\-/]+$/.test(p)) return "path has a character outside A-Z a-z 0-9 . _ - /";
  if (p.startsWith("/")) return "absolute path";
  for (const seg of p.split("/")) {
    if (seg === "") return "empty path segment";
    if (seg === "." || seg === "..") return "dot segment";
    if (seg.endsWith(".")) return "segment ends in a dot (Windows trims it)";
    if (WINDOWS_RESERVED.test(seg.split(".")[0])) return "Windows reserved name";
  }
  return null;
}

/** A dot-file or file inside a dot-folder never travels. */
export function isDotPath(p) {
  return p.split("/").some((s) => s.startsWith("."));
}

function u64be(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

/**
 * @param {{path:string, bytes:Uint8Array}[]} files
 * @returns {string} "sha256:<hex>"
 * data.json and dot-files are skipped (local state, never part of the content); any other
 * unsafe path throws, so a Unicode or trailing-dot name can never be fingerprinted.
 */
export function contentId(files) {
  const kept = [];
  for (const f of files) {
    // WHY the pathProblem guard: a dot path that is also unsafe ("..", non-ASCII) must throw, not vanish.
    if (f.path === "data.json" || (typeof f.path === "string" && isDotPath(f.path) && !pathProblem(f.path))) continue;
    const bad = pathProblem(f.path);
    if (bad) throw new Error(`content id: ${bad}: ${JSON.stringify(f.path)}`);
    kept.push({ path: Buffer.from(f.path, "utf8"), bytes: Buffer.from(f.bytes) });
  }
  kept.sort((a, b) => Buffer.compare(a.path, b.path));
  const h = createHash("sha256");
  h.update(CONTENT_ID_PREFIX);
  for (const f of kept) {
    h.update(u64be(f.path.length)); h.update(f.path);
    h.update(u64be(f.bytes.length)); h.update(f.bytes);
  }
  return "sha256:" + h.digest("hex");
}

