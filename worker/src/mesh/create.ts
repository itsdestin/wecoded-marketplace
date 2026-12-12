// Public-mode set creation: the two HTTPS calls a first device makes BEFORE it dials the relay, so a stranger
// can never make the relay create a Durable Object (the object is what costs money).
//
//   GET  /mesh/create-challenge      -> { challenge, bits, ttlMs }   stateless: nothing is stored
//   POST /mesh/create/<room>         body { challenge, signKey, sig, pow }  -> 200 { created: boolean }
//
// What the second call must prove, cheapest check first (a flood pays for the expensive ones last):
//   1. the challenge is ours (HMAC with a Worker secret), still fresh (2 minutes) and made for this purpose;
//   2. a small proof-of-work bound to that challenge AND this room (hashcash: SHA-256 with N leading zero bits);
//   3. signKey hashes to <room> (rooms are self-certifying) and is a real Ed25519 point;
//   4. sig is that key's signature over "relay-create" || aud || room || challenge (aud = the host dialled, so a
//      signature cannot be replayed at another relay);
//   5. the per-address creation limit, then the global ceilings (a room is registered only if both allow it).
// Replay: a captured proof can only re-register the SAME room, which is already registered (answered "created: false"):
// the signature and the work are bound to the room, so they cannot be spent on any other. After 2 minutes it is refused.
//
// The relay still sees only public information: the public key, hashes, a signature.
import type { Env } from "../types";
import { bytesToHex, hexToBytes, isEd25519Point, randomHex, roomIdFor, verifyEd25519 } from "./auth";
import { KEY_HEX, ROOM_HEX, SIG_HEX, isHex } from "./protocol";
import { registerRoom } from "./registry";
import { meshCount } from "./metrics";
import { limiterAllows, meshMode, meshRelayEnabled, type RelayLimiter } from "./routes";

const enc = new TextEncoder();
const L = "youcoded-mesh/v1/";
export const CHALLENGE_TTL_MS = 2 * 60_000;
export const DEFAULT_POW_BITS = 18; // about a quarter of a million hashes: well under a second on a laptop, a few seconds on a weak phone
const MAX_BODY = 1024;

export function powBits(env: Pick<Env, "MESH_POW_BITS">): number {
  const n = Number(env.MESH_POW_BITS);
  return Number.isInteger(n) && n >= 0 && n <= 30 ? n : DEFAULT_POW_BITS;
}

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${L}create-challenge\0${text}`))));
}
/** challenge = "<ms>.<nonce>.<mac>"; the mac covers the purpose, the time and the nonce, so it cannot be used for anything else. */
export async function makeChallenge(secret: string, now: number): Promise<string> {
  const body = `${now}.${randomHex(8)}`;
  return `${body}.${await hmacHex(secret, body)}`;
}
export async function challengeOk(secret: string, challenge: string, now: number): Promise<"ok" | "bad" | "stale"> {
  const m = /^(\d{10,16})\.([0-9a-f]{16})\.([0-9a-f]{64})$/.exec(challenge);
  if (!m) return "bad";
  const expect = await hmacHex(secret, `${m[1]}.${m[2]}`);
  let diff = 0; // constant-time compare
  for (let i = 0; i < 64; i++) diff |= expect.charCodeAt(i) ^ m[3]!.charCodeAt(i);
  if (diff !== 0) return "bad";
  const age = now - Number(m[1]);
  return age >= -5000 && age <= CHALLENGE_TTL_MS ? "ok" : "stale";
}

/** SHA-256( label || challenge || 0x00 || room bytes || pow bytes ) must start with `bits` zero bits. */
export async function powOk(challenge: string, roomHex: string, powHex: string, bits: number): Promise<boolean> {
  if (!/^[0-9a-f]{2,32}$/.test(powHex) || powHex.length % 2) return false;
  const a = enc.encode(`${L}relay-pow\0${challenge}\0`), r = hexToBytes(roomHex), p = hexToBytes(powHex);
  const all = new Uint8Array(a.length + r.length + p.length);
  all.set(a); all.set(r, a.length); all.set(p, a.length + r.length);
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  let left = bits;
  for (let i = 0; left > 0; i++, left -= 8) {
    const mask = left >= 8 ? 0xff : (0xff << (8 - left)) & 0xff;
    if ((h[i]! & mask) !== 0) return false;
  }
  return true;
}
/** The bytes the first device signs. */
export function createMessage(aud: string, roomHex: string, challenge: string): Uint8Array {
  return enc.encode(`${L}relay-create\0${aud}\0${roomHex}\0${challenge}`);
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const refuse = (env: Env, status: number, reason: string) => { meshCount(env, "refusal", reason); return json({ error: reason }, status); };

/** Returns a Response for the two creation routes in public ("open") mode, or null (the router then answers an ordinary 404). */
export async function handleMeshCreateRequest(req: Request, env: Env): Promise<Response | null> {
  if (!meshRelayEnabled(env) || meshMode(env) !== "open") return null;
  const url = new URL(req.url);
  const isChallenge = url.pathname === "/mesh/create-challenge";
  const m = /^\/mesh\/create\/([^/]+)$/.exec(url.pathname);
  if (!isChallenge && !m) return null;
  if (isChallenge ? req.method !== "GET" : req.method !== "POST") return new Response("method not allowed", { status: 405 });

  // Fails closed: no secret, no limiter or no database means nobody can create a set.
  const secret = env.MESH_CHALLENGE_SECRET;
  if (!secret || secret.length < 16 || !env.DB) return refuse(env, 503, "unavailable");
  const ip = req.headers.get("CF-Connecting-IP") ?? "";
  // Challenges and creations share the creation limiter, charged per request: one create costs two tokens.
  const gate = await limiterAllows(env.MESH_CREATE_LIMITER as RelayLimiter | undefined, "open", `mesh-relay:create:${ip || "unknown"}`);
  if (gate === "limited") return refuse(env, 429, "rate-limited");
  if (gate === "unavailable") return refuse(env, 503, "unavailable");

  const now = Date.now();
  if (isChallenge) return json({ challenge: await makeChallenge(secret, now), bits: powBits(env), ttlMs: CHALLENGE_TTL_MS });

  const room = m![1]!;
  if (!isHex(room, ROOM_HEX)) return refuse(env, 400, "bad-request");
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY) return refuse(env, 413, "bad-request");
  let body: Record<string, unknown>;
  try {
    const text = await req.text();
    if (text.length > MAX_BODY) return refuse(env, 413, "bad-request");
    body = JSON.parse(text);
  } catch { return refuse(env, 400, "bad-request"); }
  const { challenge, signKey, sig, pow } = body;
  if (typeof challenge !== "string" || typeof pow !== "string" || !isHex(signKey, KEY_HEX) || !isHex(sig, SIG_HEX)) return refuse(env, 400, "bad-request");

  const c = await challengeOk(secret, challenge, now);
  if (c === "bad") return refuse(env, 403, "bad-challenge");
  if (c === "stale") return refuse(env, 403, "stale-challenge");
  if (!(await powOk(challenge, room, pow, powBits(env)))) return refuse(env, 403, "bad-pow");
  if ((await roomIdFor(signKey)) !== room) return refuse(env, 403, "key-room-mismatch");
  if (!(await isEd25519Point(signKey))) return refuse(env, 403, "bad-key");
  if (!(await verifyEd25519(signKey, createMessage(url.host, room, challenge), sig))) return refuse(env, 403, "bad-signature");

  let r: "created" | "exists" | "full";
  try { r = await registerRoom(env, room, now); } catch { return refuse(env, 503, "unavailable"); }
  if (r === "full") return refuse(env, 503, "ceiling"); // new sets only; existing sets never pass through here
  if (r === "created") meshCount(env, "set_created");
  return json({ created: r === "created" });
}
