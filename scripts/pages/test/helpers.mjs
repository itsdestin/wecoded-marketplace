// Builds a package from a shared fixture case (see fixtures/package-cases.json).
import { gzipSync } from "node:zlib";
import { contentId, } from "../content-id.mjs";
import { canonicalPageJson } from "../validate-package.mjs";

// WHY the try: a case with an unsafe path cannot be fingerprinted, and the validator must
// refuse it for its path before it ever looks at the id.
function safeId(files) { try { return contentId(files); } catch { return "sha256:" + "0".repeat(64); } }

export function buildDoc(c) {
  const files = c.files.map((f) => ({ path: f.path, bytes: Buffer.from(f.text, "utf8") }));
  const page = c.page ?? { name: "Money", connections: [] };
  if (!files.some((f) => f.path === "page.json")) files.push({ path: "page.json", bytes: Buffer.from(c.page && "updatedAt" in c.page ? JSON.stringify(page) : canonicalPageJson(page)) });
  const doc = {
    format: "youcoded-page", formatVersion: 1, id: "money-3f9a2c", name: "Money", description: "d", version: 1,
    contentId: safeId(files), minApp: "1.0.0", createdAt: "2026-12-10T00:00:00Z",
    files: files.map((f) => ({ path: f.path, size: f.bytes.length, encoding: "utf8", data: f.bytes.toString("utf8") })),
    ...(c.pkg ?? {}),
  };
  for (const f of doc.files) Object.assign(f, c.fileTweaks?.[f.path] ?? {});
  return doc;
}
export const gz = (doc) => gzipSync(Buffer.from(JSON.stringify(doc)));
