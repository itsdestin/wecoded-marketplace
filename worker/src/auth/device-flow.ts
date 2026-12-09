// Helpers for binding a sign-in to the app that started it (card #55).
//
// The weakness being closed: a sign-in link by itself says nothing about WHO asked
// for it. If an attacker starts a sign-in, sends the link to a victim, and the
// victim approves it at GitHub, the attacker (who holds the device_code) would get
// the victim's session. The fix is a second secret that only travels from the
// server to the approving browser to http://127.0.0.1:<port> on THAT computer. The
// attacker's own computer never receives it, so the attacker's poll cannot finish.

import type { D1Database } from "@cloudflare/workers-types";
import { randomToken, sha256Hex, constantTimeEqual } from "../lib/crypto";

/** Ports below 1024 are privileged; the app listens on an ordinary high port. */
export function isValidLoopbackPort(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1024 && raw <= 65535;
}

/**
 * First four 16-bit groups of an IPv6 address, with any "::" shorthand expanded first.
 * WHY: splitting the short text form on ":" counts "::" as one piece, so addresses in the
 * same /64 (e.g. 2001:db8::aaaa:1 and 2001:db8::bbbb:2) landed in different buckets and
 * dodged the per-network cap.
 */
function ipv6Prefix64(ip: string): string {
  let addr = (ip.split("%")[0] ?? ip).toLowerCase();
  // A trailing dotted IPv4 (::ffff:1.2.3.4) stands for two 16-bit groups.
  const v4 = addr.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a = 0, b = 0, c = 0, d = 0] = v4.slice(2).map(Number);
    addr = v4[1] + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const [head, tail, extra] = addr.split("::");
  if (extra !== undefined) return addr; // malformed; keep distinct rather than guess
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === undefined ? 0 : Math.max(0, 8 - h.length - t.length);
  const groups = [...h, ...Array<string>(fill).fill("0"), ...t].slice(0, 4);
  // Normalise leading zeros so "0db8" and "db8" match.
  return groups.map((g) => (parseInt(g, 16) || 0).toString(16)).join(":");
}

/**
 * Keyed, day-salted fingerprint of a caller address, for the short-lived
 * "how many sign-ins has this network started" count. Not reversible without the
 * server secret, changes every day, and lives only as long as the device_codes row.
 * IPv6 callers are grouped by their /64 so one machine cannot dodge the cap by
 * rotating the low bits of its address.
 */
export async function ipBucket(secret: string, ip: string, nowSec: number): Promise<string> {
  const day = Math.floor(nowSec / 86400);
  let who = ip;
  // WHY: an IPv4 caller shown in mapped form (::ffff:1.2.3.4) has all-zero first four groups,
  // so every such caller would share one bucket and lock each other out. Use the IPv4 itself.
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) who = mapped[1] as string;
  else if (ip.includes(":")) who = ipv6Prefix64(ip);
  return (await sha256Hex(`signin-bucket|${secret}|${day}|${who}`)).slice(0, 24);
}

/**
 * Called once GitHub has approved. Marks the row authorised and, when the app
 * registered a loopback port, mints the one-time secret and returns where to send
 * the browser. Returns null for older apps (no loopback), who finish by polling alone.
 */
export async function authorizeDeviceCode(
  db: D1Database,
  csrfState: string,
  userId: string
): Promise<{ port: number; secret: string } | null> {
  const row = await db
    .prepare("SELECT loopback_port FROM device_codes WHERE csrf_state = ?")
    .bind(csrfState)
    .first<{ loopback_port: number | null }>();
  const port = row?.loopback_port ?? null;
  let secret: string | null = null;
  let hash: string | null = null;
  if (port !== null) {
    secret = randomToken(32);
    hash = await sha256Hex(secret);
  }
  await db
    .prepare("UPDATE device_codes SET authorized_user_id = ?, loopback_hash = ? WHERE csrf_state = ?")
    .bind(userId, hash, csrfState)
    .run();
  return port !== null && secret ? { port, secret } : null;
}

/** True when this poll may collect the session. Rows without a loopback hash (older apps) need nothing extra. */
export async function loopbackSecretOk(storedHash: string | null, presented: unknown): Promise<boolean> {
  if (!storedHash) return true;
  if (typeof presented !== "string" || presented.length !== 64) return false;
  return constantTimeEqual(await sha256Hex(presented), storedHash);
}
