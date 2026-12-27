// Public-mode set registration: a stranger can never make the relay create a Durable Object (the object is what costs money).
// A set's FIRST device proves itself in the headers of its own first connection, and routes.ts lists the room before any object is touched:
//   Mesh-Create: <signing key hex>.<signature hex>
// The key must hash to the room (rooms are self-certifying) and sign "relay-create" || host dialled || room. Then the per-address creation
// limit and the registry's ceilings. A captured proof can only re-list the SAME room.
//
// The relay still sees only public information: the public key, hashes, a signature.
import type { Env } from "../types";
import { bytesToHex, isEd25519Point, roomIdFor, verifyEd25519 } from "./auth";
import { KEY_HEX, SIG_HEX, isHex } from "./protocol";
import { registerRoom } from "./registry";
import { meshCount } from "./metrics";
import { addressKey, limiterAllows, networkPrefix, type RelayLimiter } from "./routes";

const enc = new TextEncoder();

/** The bytes the first device signs. */
export function createMessage(aud: string, roomHex: string): Uint8Array {
  return enc.encode(`youcoded-mesh/v1/relay-create\0${aud}\0${roomHex}`);
}
/** A keyed hash of a network prefix (HMAC with the Worker secret, truncated). It cannot be turned back into an address; rows holding it expire in an hour. */
async function networkHash(secret: string, prefix: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`net\0${prefix}`)))).slice(0, 16);
}
const refuse = (env: Env, status: number, reason: string) => { meshCount(env, "refusal", reason); return new Response(reason, { status }); };

/** null = the room is now listed; otherwise the answer to send instead of the connection. A bad proof is a plain 404, like any unlisted room. */
export async function registerFromUpgrade(req: Request, env: Env, room: string): Promise<Response | null> {
  // Fails closed: no secret, no limiter or no database means nobody can create a set.
  const secret = env.MESH_CHALLENGE_SECRET;
  if (!secret || secret.length < 16 || !env.DB) return refuse(env, 503, "unavailable");
  // Keyed on the IPv6 /48 (review M2), wider than the /64 used for connections: one home or one attacker holds a whole block.
  const gate = await limiterAllows(env.MESH_CREATE_LIMITER as RelayLimiter | undefined, "open", `mesh-relay:create:${addressKey(req.headers.get("CF-Connecting-IP"), 3)}`);
  if (gate === "limited") return refuse(env, 429, "rate-limited");
  if (gate === "unavailable") return refuse(env, 503, "unavailable");

  const [signKey, sig] = (req.headers.get("Mesh-Create") ?? "").split(".");
  if (!isHex(signKey, KEY_HEX) || !isHex(sig, SIG_HEX) || (await roomIdFor(signKey)) !== room || !(await isEd25519Point(signKey))
    || !(await verifyEd25519(signKey, createMessage(new URL(req.url).host, room), sig))) return refuse(env, 404, "bad-proof");

  let r: "created" | "exists" | "full" | "busy";
  const from = networkPrefix(req.headers.get("CF-Connecting-IP"));
  // WHY so short (the first 12 bits of the keyed hash): it is kept as long as the set, and must not point back to anyone.
  try { r = await registerRoom(env, room, Date.now(), await networkHash(secret, from), parseInt((await networkHash(secret, `bucket ${from}`)).slice(0, 3), 16)); } catch { return refuse(env, 503, "unavailable"); }
  // "full" = a real ceiling (sets or bytes): space has to be freed. "busy" = the creation limits (hourly cap, this network's share): try again later.
  if (r === "full") return refuse(env, 503, "ceiling");
  if (r === "busy") return refuse(env, 429, "busy");
  if (r === "created") meshCount(env, "set_created");
  return null;
}
