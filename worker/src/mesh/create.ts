// Public-mode set creation: the two HTTPS calls a first device makes BEFORE it dials the relay, so a stranger
// can never make the relay create a Durable Object (the object is what costs money).
//
//   GET  /mesh/create-challenge?room=<hex>  -> { challenge, bits, ttlMs }   stateless: nothing is stored; the room is inside the challenge
//   POST /mesh/create/<room>         body { challenge, signKey, sig, pow }  -> 200 { created: boolean }
//
// What the second call must prove, cheapest check first (a flood pays for the expensive ones last):
//   1. the challenge is ours (HMAC with a Worker secret that covers the ROOM), still fresh (2 minutes) and made for this purpose, so one
//      challenge can start one create (review M1c: before, one challenge served every room an attacker cared to try);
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
import { registerRoom, relistLive, reportRoom } from "./registry";
import { meshCount } from "./metrics";
import { addressKey, limiterAllows, networkPrefix, meshMode, meshRelayEnabled, type RelayLimiter } from "./routes";

const enc = new TextEncoder();
const L = "youcoded-mesh/v1/";
export const CHALLENGE_TTL_MS = 2 * 60_000;
/** 22 bits = about 4 million hashes on average (review M1c: 18 bits cost an attacker only ~0.2 s of CPU per set). COST ON AN HONEST DEVICE, an
 *  estimate to be MEASURED before launch: a laptop doing SHA-256 in plain code, a few seconds; a weak phone, perhaps 20 to 60 seconds, so the
 *  app must grind in a background worker and show "setting up sync". It happens once per new set. Tunable with MESH_POW_BITS without a new app. */
export const DEFAULT_POW_BITS = 22;
const MAX_BODY = 1024;

/** The least work the server will run with in public mode. WHY (second review S7): a mistyped MESH_POW_BITS ("2" for "22") would silently turn the
 *  work off; below this floor the creation routes refuse (503) instead. MESH_POW_FLOOR_BITS exists ONLY so the test suite can use cheap work; a
 *  test pins that production config never sets it. THE APP must cap the `bits` it is willing to grind at 26 (a hostile or broken relay must not be
 *  able to make a phone work for hours). */
export const POW_FLOOR_BITS = 16;
export function powBits(env: Pick<Env, "MESH_POW_BITS">): number {
  const n = Number(env.MESH_POW_BITS);
  return env.MESH_POW_BITS !== undefined && Number.isInteger(n) && n >= 0 && n <= 30 ? n : DEFAULT_POW_BITS;
}
function powFloor(env: Pick<Env, "MESH_POW_FLOOR_BITS">): number {
  const n = Number(env.MESH_POW_FLOOR_BITS);
  return env.MESH_POW_FLOOR_BITS !== undefined && Number.isInteger(n) && n >= 0 ? n : POW_FLOOR_BITS;
}

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${L}create-challenge\0${text}`))));
}
/** challenge = "<ms>.<nonce>.<mac>"; the mac covers the purpose, the ROOM, the time and the nonce, so it cannot be used for anything else. */
export async function makeChallenge(secret: string, room: string, now: number): Promise<string> {
  const body = `${now}.${randomHex(8)}`;
  return `${body}.${await hmacHex(secret, `${room}.${body}`)}`;
}
export async function challengeOk(secret: string, room: string, challenge: string, now: number): Promise<"ok" | "bad" | "stale"> {
  const m = /^(\d{10,16})\.([0-9a-f]{16})\.([0-9a-f]{64})$/.exec(challenge);
  if (!m) return "bad";
  const expect = await hmacHex(secret, `${room}.${m[1]}.${m[2]}`);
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

/** A keyed hash of a network prefix (HMAC with the Worker secret, truncated). It cannot be turned back into an address; rows holding it expire in an hour. */
async function networkHash(secret: string, prefix: string): Promise<string> {
  return (await hmacHex(secret, `net\0${prefix}`)).slice(0, 16);
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const refuse = (env: Env, status: number, reason: string) => { meshCount(env, "refusal", reason); return json({ error: reason }, status); };

/** Reads a body of at most `cap` bytes, or null if it is bigger. WHY (review S1): the cap is enforced BEFORE buffering: a declared length over the
 *  cap is refused unread, and a body with no (or a lying) length is read as a stream and abandoned the moment it passes the cap. */
export async function readCapped(req: Request, cap: number): Promise<string | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > cap)) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) { try { await reader.cancel(); } catch { /* already closed */ } return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.byteLength; }
  return new TextDecoder().decode(all);
}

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
  // Keyed on the /64 for IPv6 (review M1b): one home or one attacker holds a whole /64, so a per-full-address key would be no limit at all.
  // Challenges and creations share the creation limiter, one token per request, 6 a minute: so at most 3 fully proven creates a minute per
  // network (each create = one challenge + one post). (An earlier comment said so while one challenge could be reused; now it cannot.)
  // Creation is keyed on the IPv6 /48 (second review M2), wider than the /64 used for connections: this is the lever worth guarding hardest.
  if (powBits(env) < powFloor(env)) return refuse(env, 503, "unavailable"); // misconfigured work: refuse rather than run with it off
  const gate = await limiterAllows(env.MESH_CREATE_LIMITER as RelayLimiter | undefined, "open", `mesh-relay:create:${addressKey(req.headers.get("CF-Connecting-IP"), 3)}`);
  if (gate === "limited") return refuse(env, 429, "rate-limited");
  if (gate === "unavailable") return refuse(env, 503, "unavailable");

  const now = Date.now();
  if (isChallenge) {
    const want = url.searchParams.get("room");
    if (!isHex(want, ROOM_HEX)) return refuse(env, 400, "bad-request");
    return json({ challenge: await makeChallenge(secret, want, now), bits: powBits(env), ttlMs: CHALLENGE_TTL_MS });
  }

  const room = m![1]!;
  if (!isHex(room, ROOM_HEX)) return refuse(env, 400, "bad-request");
  let text: string | null;
  try { text = await readCapped(req, MAX_BODY); } catch { return refuse(env, 400, "bad-request"); }
  if (text === null) return refuse(env, 413, "bad-request");
  let body: unknown;
  try { body = JSON.parse(text); } catch { return refuse(env, 400, "bad-request"); }
  // WHY (review M4): JSON `null`, a number, a string or an array parse fine and would throw on the field reads below.
  if (typeof body !== "object" || body === null || Array.isArray(body)) return refuse(env, 400, "bad-request");
  const { challenge, signKey, sig, pow } = body as Record<string, unknown>;
  if (typeof challenge !== "string" || typeof pow !== "string" || !isHex(signKey, KEY_HEX) || !isHex(sig, SIG_HEX)) return refuse(env, 400, "bad-request");

  const c = await challengeOk(secret, room, challenge, now);
  if (c === "bad") return refuse(env, 403, "bad-challenge");
  if (c === "stale") return refuse(env, 403, "stale-challenge");
  if (!(await powOk(challenge, room, pow, powBits(env)))) return refuse(env, 403, "bad-pow");
  if ((await roomIdFor(signKey)) !== room) return refuse(env, 403, "key-room-mismatch");
  if (!(await isEd25519Point(signKey))) return refuse(env, 403, "bad-key");
  if (!(await verifyEd25519(signKey, createMessage(url.host, room, challenge), sig))) return refuse(env, 403, "bad-signature");

  let r: "created" | "exists" | "full" | "busy";
  try { r = await registerRoom(env, room, now, await networkHash(secret, networkPrefix(req.headers.get("CF-Connecting-IP")))); } catch { return refuse(env, 503, "unavailable"); }
  // Ask the object about this room (only here, after the caller proved the key). WHY also after "created": the room may be a RE-listing of a live set
  // whose old row was lost; the new row starts at 0 bytes while the object still holds a reservation, so the object's own figure is written in now
  // (otherwise the total would stay understated until the object next changed its reservation).
  const askObject = async (): Promise<{ paired: boolean; bytes: number } | null> => {
    const res = await env.MESH_RELAY?.get(env.MESH_RELAY.idFromName(room)).fetch(new Request("https://mesh-relay.internal/relist-check", { headers: { "X-Mesh-Kind": "relist-check", "X-Mesh-Room": room } }));
    if (!res || res.status !== 200) return null;
    const live = (await res.json()) as { paired?: boolean; bytes?: number };
    return { paired: live.paired === true, bytes: Math.max(0, Math.floor(Number(live.bytes) || 0)) };
  };
  if (r === "created") {
    meshCount(env, "set_created");
    try { const live = await askObject(); if (live) { await reportRoom(env, room, { connected: true, paired: live.paired, bytes: live.bytes }, now); return json({ created: false, relisted: true }); } } catch { /* the next absolute write by the object heals it */ }
    return json({ created: true });
  }
  if (r === "full" || r === "busy") {
    // The limits refuse NEW sets, never a set that is alive. The caller has just proved it holds the key, so it may ask the object whether it
    // holds a roster; if it does, the room is re-listed past the limits. A stranger cannot reach this without the proof.
    try {
      const live = await askObject();
      if (live) { await relistLive(env, room, now, live); meshCount(env, "set_created", "relisted"); return json({ created: false, relisted: true }); }
    } catch { return refuse(env, 503, "unavailable"); }
    // "ceiling" = a real ceiling (sets or bytes): space has to be freed. "busy" = the creation limits (hourly cap, this network's share, a pause): try again later.
    return r === "full" ? refuse(env, 503, "ceiling") : (() => { const x = refuse(env, 429, "busy"); x.headers.set("Retry-After", "600"); return x; })();
  }
  return json({ created: false });
}
