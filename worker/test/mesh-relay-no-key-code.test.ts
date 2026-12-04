import { describe, expect, it } from "vitest";

// Threat model Y-1 (standards review): the relay holds no key code. If a future change pulls a sealing, key-making or secret-handling routine into the
// relay, this fails. The relay only VERIFIES signatures (public keys); it never seals, opens, derives or generates anything secret.
describe("the relay never imports key code", () => {
  // (the Workers test pool has no file system: Vite hands the sources over as text)
  const sources = import.meta.glob("../src/mesh/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const files = Object.keys(sources);
  it("has files to scan", () => { expect(files.length).toBeGreaterThan(3); });
  for (const f of files) {
    it(`${f} imports nothing from the app and names no sealing, key-making or secret code`, () => {
      const src = sources[f]!;
      expect(src).not.toMatch(/from\s+["'][^"']*(youcoded|desktop)[^"']*["']/);
      expect(src).not.toMatch(/\b(frameKey|purposeKey|aeadOpen|aeadSeal|newSetSecret|generateIdentity|signWith|hpkeSeal|hpkeOpen|chacha20poly1305|createPrivateKey|generateKey)\b/);
    });
  }
});
