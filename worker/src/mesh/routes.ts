// Mesh relay HTTP entry: the one place a request can reach MeshRelayRoom.
//
// WHY A FEATURE FLAG: this Worker deploys automatically from master. The relay must not go live by
// accident, so with MESH_RELAY_ENABLED anything other than the exact string "1" every relay path is
// answered by the ordinary router as an unknown path (404) and NO Durable Object is created or woken.
// wrangler.toml keeps it "0" in production; the test environment sets "1". A locked-down test relay
// goes online later, only after an independent review.
//
// WHY THIS RUNS BEFORE THE HONO ROUTER (same reason as the games rooms in index.ts): the CORS
// middleware would try to add headers to a WebSocket (101) response, which is immutable.
import type { Env } from "../types";
import { registerFromUpgrade } from "./create";
import { wasErased } from "./registry";
import { meetLive, touchRegistered } from "./registry";
import { meshCount } from "./metrics";
import { CLOSE_SET_ERASED, CLOSE_VERSION_REFUSED, MEET_HEX, MESH_MIN_PROTOCOL_VERSION, MESH_PROTOCOL_VERSION, ROOM_HEX, isHex } from "./protocol";

const PATH = /^\/mesh\/relay\/([^/]+)$/;

/** The relay's explicit mode (review finding 2). WHY explicit: before, an EMPTY allow-list meant "open to every
 *  room", so a typo or a dropped variable silently turned a locked-down test relay into a public one.
 *    "off"        nothing is reachable.
 *    "allowlist"  only rooms named in MESH_ALLOWED_ROOMS; empty or missing list = NO room (fails closed).
 *    "open"       the PUBLIC relay: any set may use it, but only after its first device's first connection
 *                 carried a signed proof (src/mesh/create.ts: per-address and global limits) that listed it in the D1
 *                 registry. Needs its own rate-limit bindings and MESH_CHALLENGE_SECRET; without them it refuses (fails closed). Production keeps "off".
 *    "test-open"  any well-formed room, no limiter required. Set ONLY in [env.test] (a test pins that production
 *                 config never contains it); the suite needs fresh random rooms.
 *  A missing mode is "allowlist" (closed with an empty list); any other word is "off". */
export type MeshMode = "off" | "allowlist" | "open" | "test-open";
export function meshMode(env: Pick<Env, "MESH_RELAY_MODE">): MeshMode {
  const raw = env.MESH_RELAY_MODE;
  if (raw === undefined) return "allowlist";
  if (raw === "allowlist" || raw === "open" || raw === "test-open") return raw;
  return "off"; // includes "off" and every typo
}

export function meshRelayEnabled(env: Pick<Env, "MESH_RELAY_ENABLED" | "MESH_RELAY_MODE">): boolean {
  return env.MESH_RELAY_ENABLED === "1" && meshMode(env) !== "off";
}

/** Whether a room may be reached at all. Allow-list mode with an empty list admits nothing (fails closed). */
export function roomAllowed(env: Pick<Env, "MESH_ALLOWED_ROOMS" | "MESH_RELAY_MODE">, room: string): boolean {
  const mode = meshMode(env);
  if (mode === "test-open") return true;
  if (mode === "open") return false; // "open" is decided by the registry (async), see handleMeshRelayRequest
  if (mode !== "allowlist") return false;
  const list = (env.MESH_ALLOWED_ROOMS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes(room);
}

/** Per-address limit on creating a set, and on every upgrade (finding 4). Fails CLOSED: a limiter that errors, or no
 *  limiter at all, refuses, except in test-open mode. WHY its own key prefix: the platform counts per key, so
 *  "mesh-relay:*" keys can never share a counter with the analytics keys that use the same binding. WHY the same
 *  binding: a dedicated ratelimit namespace would need a new `unsafe.bindings` entry in wrangler.toml, which could fail
 *  the automatic deploy; a deploy-verified version would add its own namespace_id and a stricter simple limit. */
export interface RelayLimiter { limit(o: { key: string }): Promise<{ success: boolean }> }
export async function limiterAllows(limiter: RelayLimiter | undefined, mode: MeshMode, key: string): Promise<"ok" | "limited" | "unavailable"> {
  if (!limiter) return mode === "test-open" ? "ok" : "unavailable";
  try { return (await limiter.limit({ key })).success ? "ok" : "limited"; } catch { return "unavailable"; }
}

/** Reads an address into either an IPv4 string or eight IPv6 groups; null if it is neither. Handles: a zone id ("fe80::1%eth0"), a dotted tail
 *  ("::ffff:1.2.3.4", "64:ff9b::1.2.3.4"), the hex form of an IPv4-mapped address ("::ffff:102:304"), and the NAT64 well-known prefix 64:ff9b::/96,
 *  all of which name an IPv4 caller and so are keyed as that IPv4 address (otherwise one machine could present itself in several forms). */
function parseAddress(raw: string | null | undefined): { v4: string } | { v6: string[] } | null {
  let a = (raw ?? "").trim().toLowerCase();
  if (!a) return null;
  a = a.replace(/%.*$/, "").replace(/^\[|\]$/g, "");
  if (!a.includes(":")) return /^\d{1,3}(\.\d{1,3}){3}$/.test(a) && a.split(".").every((x) => Number(x) <= 255) ? { v4: a.split(".").map(Number).join(".") } : null;
  const tail = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (tail) {
    const o = tail[2]!.split(".").map(Number);
    if (o.some((x) => x > 255)) return null;
    a = tail[1]! + ((o[0]! << 8) | o[1]!).toString(16) + ":" + ((o[2]! << 8) | o[3]!).toString(16);
  }
  if ((a.match(/::/g) ?? []).length > 1) return null;
  const [head, rest] = a.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = rest === undefined ? [] : rest ? rest.split(":") : [];
  const g = rest === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  if (g.length !== 8 || !g.every((x) => /^[0-9a-f]{1,4}$/.test(x))) return null;
  const n = g.map((x) => parseInt(x, 16));
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) return { v4: v4(n[6]!, n[7]!) };          // IPv4-mapped
  if (n[0] === 0x64 && n[1] === 0xff9b && n.slice(2, 6).every((x) => x === 0)) return { v4: v4(n[6]!, n[7]!) }; // NAT64 64:ff9b::/96
  return { v6: g.map((x) => x.padStart(4, "0")) };
}
/** The key a rate limit is counted under for one caller. IPv4: the address. IPv6: the first `groups` groups (4 = the /64 used for connections;
 *  3 = the /48 used for creating a set), because one home or attacker routinely holds a whole /64 or /48 and could otherwise rotate addresses
 *  for free (review M1b). A missing or unreadable address shares one "unknown" bucket (strict, never open). */
export function addressKey(ip: string | null | undefined, groups = 4): string {
  const p = parseAddress(ip);
  if (!p) return "unknown";
  if ("v4" in p) return p.v4;
  return p.v6.slice(0, groups).join(":") + `::/${groups * 16}`;
}
/** The NETWORK an address belongs to, for the per-network creation share: IPv4 /24, IPv6 /48. A prefix, never a single address. */
export function networkPrefix(ip: string | null | undefined): string {
  const p = parseAddress(ip);
  if (!p) return "unknown";
  if ("v4" in p) return p.v4.split(".").slice(0, 3).join(".") + ".0/24";
  return p.v6.slice(0, 3).join(":") + "::/48";
}
/** Removes EVERY internal X-Mesh-* header (by prefix, any case) from a request about to be forwarded to an object, so a client can never supply
 *  one (second review S5): a header added to the protocol later is covered without remembering to list it here. */
export function stripInternalHeaders(h: Headers): void {
  for (const k of [...h.keys()]) if (k.toLowerCase().startsWith("x-mesh-")) h.delete(k);
}

/** Rooms recently CONFIRMED listed (per isolate, at most ten minutes). WHY (review S4): if the database errors, a live set must keep working
 *  while a stranger still gets nothing: only a room this isolate has seen listed is let through, so a database outage cannot be used to wake
 *  objects for made-up rooms. Bounded size: the oldest entries go first. */
const listedCache = new Map<string, number>();
const LISTED_CACHE_MS = 10 * 60_000;
const LISTED_CACHE_MAX = 2000;
function rememberListed(room: string, now: number): void {
  listedCache.delete(room);
  listedCache.set(room, now + LISTED_CACHE_MS);
  if (listedCache.size > LISTED_CACHE_MAX) listedCache.delete(listedCache.keys().next().value as string);
}
/** true = listed, false = not listed, "unavailable" = the database could not say and this isolate has no recent confirmation. */
async function listed(env: Env, room: string): Promise<boolean | "unavailable"> {
  const now = Date.now();
  try {
    if (!(await touchRegistered(env, room, now))) { listedCache.delete(room); return false; }
    rememberListed(room, now);
    return true;
  } catch {
    return (listedCache.get(room) ?? 0) > now ? true : "unavailable";
  }
}
export function _resetListedCacheForTests(): void { listedCache.clear(); }

/** Which limiter guards connections. WHY: public mode has its OWN bindings (never the analytics one); the earlier modes keep the
 *  analytics binding so their behaviour and tests are unchanged. A missing binding in public mode refuses (limiterAllows fails closed). */
export function upgradeLimiter(env: Env, mode: MeshMode): RelayLimiter | undefined {
  return (mode === "open" ? env.MESH_RATE_LIMITER : env.EVENT_RATE_LIMITER) as RelayLimiter | undefined;
}

/** Returns a Response when the request is a relay request this module owns, or null to fall through to
 *  the normal router (which then answers 404 exactly as for any unknown path). */
export async function handleMeshRelayRequest(req: Request, env: Env): Promise<Response | null> {
  // Checked before anything else, including before the path is even parsed for a room.
  if (!meshRelayEnabled(env) || !env.MESH_RELAY) return null;
  const url = new URL(req.url);
  const m = PATH.exec(url.pathname);
  if (!m) return null;
  const room = m[1]!;
  // A malformed or unlisted room is indistinguishable from "no such path": no oracle, no object. This check is
  // the gate that keeps strangers from ever creating an object (the Worker cannot verify a signature for an existing
  // room without the object, so the allow-list is what stands in front of it).
  if (!isHex(room, ROOM_HEX)) return null;
  const mode = meshMode(env);
  // Public mode keys on the /64 (addressKey); the earlier modes keep the full address, exactly as before.
  const ip = mode === "open" ? addressKey(req.headers.get("CF-Connecting-IP")) : (req.headers.get("CF-Connecting-IP") ?? "");
  let unlisted = false;
  let erased = false;
  if (mode === "open") {
    // Public mode: the per-address limit comes FIRST (it answers the same for every room, so it reveals nothing), so a flood of
    // guessed room ids cannot become a flood of database reads. Then the registry decides: an unlisted room is a plain 404 and
    // creates no object. WHY fail closed: if the registry cannot be read, nobody is let through to an object.
    const g = await limiterAllows(upgradeLimiter(env, mode), mode, `mesh-relay:upgrade:${ip}`);
    if (g === "limited") { meshCount(env, "refusal", "rate-limited"); return new Response("too many connections from this address", { status: 429 }); }
    if (g === "unavailable") { meshCount(env, "refusal", "unavailable"); return new Response("relay unavailable", { status: 503 }); }
    const isListed = await listed(env, room);
    if (isListed === "unavailable") { meshCount(env, "refusal", "unavailable"); return new Response("relay unavailable", { status: 503 }); }
    unlisted = !isListed;
    // A paired set erased for idleness: "gone" to its devices and to a registration alike, without touching any object.
    if (unlisted) {
      try { erased = await wasErased(env, room); } catch { return new Response("relay unavailable", { status: 503 }); }
    }
    if (unlisted && !erased && !req.headers.get("Mesh-Create")) return null;
  } else if (!roomAllowed(env, room)) return null;
  if (req.method !== "GET" || req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("expected a websocket upgrade", { status: 426 });
  }

  // Version refusal BEFORE a Durable Object exists for this room (a refused client must not create
  // one): accept the socket here, close it with the refusal code and the reason the app shows.
  const vRaw = url.searchParams.get("v");
  const v = vRaw !== null && /^\d{1,6}$/.test(vRaw) ? Number(vRaw) : NaN;
  if (!(v >= MESH_MIN_PROTOCOL_VERSION && v <= MESH_PROTOCOL_VERSION)) {
    return closedSocket(CLOSE_VERSION_REFUSED, "This app and the relay speak different versions. Update YouCoded.");
  }

  // Per-address limit on EVERY upgrade, before any object is created or woken (finding 4). Unlisted rooms never get here.
  if (mode !== "open") { // open mode charged the limiter above, before the registry read
    const gate = await limiterAllows(upgradeLimiter(env, mode), mode, `mesh-relay:upgrade:${ip || "unknown"}`);
    if (gate === "limited") return new Response("too many connections from this address", { status: 429 });
    if (gate === "unavailable") return new Response("relay unavailable", { status: 503 });
  } else {
    meshCount(env, "connection");
  }

  if (erased) return closedSocket(CLOSE_SET_ERASED, "set erased");
  if (unlisted) {
    const refused = await registerFromUpgrade(req, env, room);
    if (refused) return refused;
  }
  const stub = env.MESH_RELAY.get(env.MESH_RELAY.idFromName(room));
  const fwd = new Request("https://mesh-relay.internal/connect", req);
  // WHY set (not append) and delete first: the room object trusts these headers; only this code may write them.
  stripInternalHeaders(fwd.headers);
  fwd.headers.set("X-Mesh-Room", room);
  // The name the device must have dialled; it signs it into the challenge answer (T5 C9).
  fwd.headers.set("X-Mesh-Aud", url.host);
  // Used only for the per-address set-creation limit and then discarded from the socket's state.
  fwd.headers.set("X-Mesh-Ip", req.headers.get("CF-Connecting-IP") ?? "");
  return stub.fetch(fwd);
}

/** A socket that is accepted only to say why it is closed (a browser-style client cannot read an HTTP refusal). */
export function closedSocket(code: number, reason: string): Response {
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

const MEET_PATH = /^\/mesh\/meet\/([^/]+)$/;

/** Rooms named in MESH_ALLOWED_ROOMS (well-formed ones only, at most 8: each costs one object call per join). */
function allowedRoomList(env: Pick<Env, "MESH_ALLOWED_ROOMS">): string[] {
  return (env.MESH_ALLOWED_ROOMS ?? "").split(",").map((s) => s.trim()).filter((s) => isHex(s, ROOM_HEX)).slice(0, 8);
}

/** The pairing meeting point's front door (/mesh/meet/<id>): same flag, same mode gating, same per-address limiter as the
 *  relay, and the cheap checks all run BEFORE any meeting object is created or woken.
 *
 *  WHO CAN REACH A MEETING in each mode (the new device that is joining is in NO room yet, so it cannot be checked
 *  against an allow-list; the OPENER can, and that is where the gate sits):
 *    off         unreachable (404, nothing touched).
 *    allowlist   the id must have been opened by an authenticated member of an allow-listed room. The front asks each
 *                allow-listed room object (they exist already; at most 8) "did you open this id, still live?" and only
 *                then touches the meeting object. A stranger guessing ids creates nothing (404, same as any unknown path).
 *    test-open   any well-formed id reaches its object, which still refuses an id nobody opened (and wipes itself). The
 *                limiter is optional here, as for rooms. Set only in [env.test].
 *  In every mode the meeting object itself is created only by `meet-open` on a member's room socket. */
export async function handleMeshMeetRequest(req: Request, env: Env): Promise<Response | null> {
  if (!meshRelayEnabled(env) || !env.MESH_RELAY) return null;
  const m = MEET_PATH.exec(new URL(req.url).pathname);
  if (!m) return null;
  const id = m[1]!;
  if (!isHex(id, MEET_HEX)) return null;
  if (req.method !== "GET" || req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("expected a websocket upgrade", { status: 426 });
  const url = new URL(req.url);
  const vRaw = url.searchParams.get("v");
  const v = vRaw !== null && /^\d{1,6}$/.test(vRaw) ? Number(vRaw) : NaN;
  if (!(v >= MESH_MIN_PROTOCOL_VERSION && v <= MESH_PROTOCOL_VERSION)) return null; // a refused version reveals nothing and creates nothing
  const mode = meshMode(env);
  const ip = mode === "open" ? addressKey(req.headers.get("CF-Connecting-IP")) : (req.headers.get("CF-Connecting-IP") ?? "");
  const gate = await limiterAllows(upgradeLimiter(env, mode), mode, `mesh-meet:${ip || "unknown"}`);
  if (gate === "limited") return new Response("too many connections from this address", { status: 429 });
  if (gate === "unavailable") return new Response("relay unavailable", { status: 503 });
  if (mode === "open") {
    // WHY the registry and not the rooms: the member's room recorded the meeting id here when it opened it (relay-room.ts meetOpen),
    // so one read answers "was this opened by a real member, still live?" with no object touched, however many sets exist.
    let live = false;
    try { live = await meetLive(env, id, Date.now()); } catch { return new Response("relay unavailable", { status: 503 }); }
    if (!live) return null;
  }
  if (mode === "allowlist") {
    let opened = false;
    for (const room of allowedRoomList(env)) {
      try {
        const res = await env.MESH_RELAY.get(env.MESH_RELAY.idFromName(room)).fetch(new Request("https://mesh-relay.internal/meet-check", { headers: { "X-Mesh-Kind": "meet-check", "X-Mesh-Meet": id } }));
        if (res.status === 200) { opened = true; break; }
      } catch { /* a room that errors admits nothing */ }
    }
    if (!opened) return null;
  }
  const stub = env.MESH_RELAY.get(env.MESH_RELAY.idFromName(`meet:${id}`));
  const fwd = new Request("https://mesh-relay.internal/meet", req);
  stripInternalHeaders(fwd.headers);
  fwd.headers.set("X-Mesh-Kind", "meet");
  return stub.fetch(fwd);
}
