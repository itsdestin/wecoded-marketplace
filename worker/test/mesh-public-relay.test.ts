/// <reference types="vite/client" />
import { env, createExecutionContext, waitOnExecutionContext, listDurableObjectIds } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import wranglerToml from "../wrangler.toml?raw";
import { Conn, bytesOf, inRoom, joinMeeting, makeSet, newDevice, newMeetId, openMeeting, sign, type Device } from "./mesh-helpers";
import { bytesToHex, randomHex } from "../src/mesh/auth";
import { DAY_MS } from "../src/mesh/protocol";
import { CHALLENGE_TTL_MS, createMessage, makeChallenge, powBits, powOk } from "../src/mesh/create";
import { sweepRegistry } from "../src/mesh/registry";
import { meshHourly } from "../src/mesh/hourly";

// PUBLIC relay mode ("open"): a set exists only after its first device proved its key and paid a small proof-of-work, and every
// ceiling and purge rule. The front door runs here in "open" mode while the test environment's own relay stays "test-open", so the
// tests drive `worker.fetch` directly with the environment overridden (the same way mesh-relay-gate.test.ts does).

const SECRET = "test-only-mesh-challenge-secret";
const ok = { limit: async () => ({ success: true }) };
const openEnv = (extra: Record<string, unknown> = {}) =>
  ({ ...env, MESH_RELAY_MODE: "open", MESH_CHALLENGE_SECRET: SECRET, MESH_RATE_LIMITER: ok, MESH_CREATE_LIMITER: ok, MESH_POW_BITS: "8", ...extra }) as any;

async function call(e: any, path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://test.local${path}`, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const objects = async () => (await listDurableObjectIds(env.MESH_RELAY)).length;
const rows = async () => Number((await env.DB.prepare("SELECT COUNT(*) n FROM mesh_rooms").first<{ n: number }>())!.n);
const rowOf = (room: string) => env.DB.prepare("SELECT * FROM mesh_rooms WHERE room=?").bind(room).first<any>();

/** What the app will do: ask for a challenge, grind the work, sign, post. `tweak` lets a test break exactly one part. */
async function solve(d: Device, challenge: string, bits: number, room = d.room): Promise<string> {
  for (let i = 0; ; i++) {
    const pow = i.toString(16).padStart(8, "0");
    if (await powOk(challenge, room, pow, bits)) return pow;
  }
}
async function create(d: Device, e = openEnv(), tweak: { challenge?: string; room?: string; signer?: Device; aud?: string; pow?: string; noPow?: boolean } = {}) {
  const ch = await (await call(e, "/mesh/create-challenge")).json() as { challenge: string; bits: number };
  const challenge = tweak.challenge ?? ch.challenge;
  const room = tweak.room ?? d.room;
  const pow = tweak.pow ?? (tweak.noPow ? "00" : await solve(d, challenge, powBits(e), room));
  const sig = await sign(tweak.signer ?? d, createMessage(tweak.aud ?? "test.local", room, challenge));
  return call(e, `/mesh/create/${room}`, { method: "POST", body: JSON.stringify({ challenge, signKey: d.signKey, sig, pow }) });
}
/** Dial a room through the OPEN front door; returns the status, or a Conn when the upgrade was accepted. */
async function dial(room: string, e = openEnv()): Promise<Response | Conn> {
  const res = await call(e, `/mesh/relay/${room}?v=1`, { headers: { Upgrade: "websocket" } });
  return res.status === 101 ? new Conn(res.webSocket!, room) : res;
}

beforeEach(async () => { await env.DB.prepare("DELETE FROM mesh_rooms").run(); await env.DB.prepare("DELETE FROM mesh_meets").run(); });

describe("public mode is off unless asked for", () => {
  it("the creation routes are plain 404s in off, allowlist and test-open mode, and when the flag is off", async () => {
    for (const e of [{ MESH_RELAY_MODE: "off" }, { MESH_RELAY_MODE: "allowlist" }, { MESH_RELAY_MODE: "test-open" }, { MESH_RELAY_ENABLED: "0" }]) {
      const o = openEnv(e);
      expect((await call(o, "/mesh/create-challenge")).status).toBe(404);
      expect((await call(o, `/mesh/create/${"ab".repeat(32)}`, { method: "POST", body: "{}" })).status).toBe(404);
    }
  });
  it("fails closed: no secret, a short secret, no creation limiter or no database all refuse with 503", async () => {
    for (const e of [{ MESH_CHALLENGE_SECRET: undefined }, { MESH_CHALLENGE_SECRET: "short" }, { MESH_CREATE_LIMITER: undefined }, { MESH_CREATE_LIMITER: { limit: async () => { throw new Error("down"); } } }, { DB: undefined }]) {
      expect((await call(openEnv(e), "/mesh/create-challenge")).status).toBe(503);
    }
  });
  it("production config: no secret value, no open mode, and the relay's own limiters are declared", () => {
    const prod = wranglerToml.slice(0, wranglerToml.search(/^\[env\.test\]\s*$/m));
    expect(prod).not.toMatch(/^MESH_CHALLENGE_SECRET/m);
    expect(prod).toMatch(/name = "MESH_RATE_LIMITER"/);
    expect(prod).toMatch(/name = "MESH_CREATE_LIMITER"/);
    expect(prod.match(/^MESH_RELAY_MODE\s*=\s*"([^"]*)"/m)?.[1]).toBe("off");
    expect(prod.match(/^MESH_RELAY_ENABLED\s*=\s*"([^"]*)"/m)?.[1]).toBe("0");
  });
});

describe("a set is created only with proof", () => {
  it("the whole path works: challenge, proof, registration, then a normal first sign-in creates the set", async () => {
    const d = await newDevice("first");
    expect((await create(d)).status).toBe(200);
    expect(await rowOf(d.room)).toMatchObject({ connected: 0, paired: 0, bytes: 0 });
    const c = await dial(d.room);
    expect(c).toBeInstanceOf(Conn);
    const r = await (c as Conn).auth(d, { firstDevice: true });
    expect(r.h).toMatchObject({ op: "auth-result", r: "ok", created: true });
    await new Promise((x) => setTimeout(x, 30));
    // (the object's own mode is test-open here; the registry write for "connected" is checked in the purge tests where the mode is flipped)
  });

  it("a stranger with no proof creates nothing: no row, no object, in every way of leaving a part out", async () => {
    const d = await newDevice();
    const before = await objects();
    expect((await create(d, openEnv(), { noPow: true, pow: "ffff" })).status).toBe(403);                 // work not done
    expect((await call(openEnv(), `/mesh/create/${d.room}`, { method: "POST", body: "{}" })).status).toBe(400); // nothing at all
    expect((await call(openEnv(), `/mesh/create/${d.room}`, { method: "POST", body: "not json" })).status).toBe(400);
    expect((await call(openEnv(), `/mesh/create/${d.room}`, { method: "POST", body: "x".repeat(5000) })).status).toBe(413);
    expect((await call(openEnv(), `/mesh/create/${d.room}`, { method: "GET" })).status).toBe(405);
    expect(await rows()).toBe(0);
    expect(await objects()).toBe(before);
  });

  it("an unlisted room is a plain 404 and creates NO object, even for a valid signed challenge that was never posted", async () => {
    const d = await newDevice();
    const before = await objects();
    await call(openEnv(), "/mesh/create-challenge");
    const r = await dial(d.room);
    expect((r as Response).status).toBe(404);
    const nonWs = await call(openEnv(), `/mesh/relay/${d.room}?v=1`);
    expect(nonWs.status).toBe(404);                         // no oracle: not 426 either
    expect(await (await call(openEnv(), "/mesh/not-a-route")).text()).toBe(await nonWs.text());
    expect(await objects()).toBe(before);
  });

  it("a challenge for key A cannot register room B: wrong key to room is refused", async () => {
    const a = await newDevice(), b = await newDevice();
    expect((await create(a, openEnv(), { room: b.room })).status).toBe(403);   // A's key presented for B's room
    expect((await create(b, openEnv(), { room: a.room })).status).toBe(403);
    expect((await (await create(a, openEnv(), { room: b.room })).json() as any).error).toBe("key-room-mismatch");
    expect(await rows()).toBe(0);
  });

  it("someone else's signature (right key hash, wrong signer) and a signature for another relay name are refused", async () => {
    const a = await newDevice(), b = await newDevice();
    expect(((await (await create(a, openEnv(), { signer: b })).json()) as any).error).toBe("bad-signature");
    expect(((await (await create(a, openEnv(), { aud: "evil.example" })).json()) as any).error).toBe("bad-signature");
    expect(await rows()).toBe(0);
  });

  it("work done for a different room is refused (it cannot be reused for a second set)", async () => {
    const a = await newDevice(), b = await newDevice();
    const ch = (await (await call(openEnv(), "/mesh/create-challenge")).json()) as { challenge: string };
    const powForA = await solve(a, ch.challenge, 8);
    // present A's work for B's own (valid) key and signature: must fail on the work unless it happens to also solve for B (check it does not)
    let pow = powForA;
    while (await powOk(ch.challenge, b.room, pow, 8)) pow = (parseInt(pow, 16) + 1).toString(16).padStart(8, "0"); // make sure it truly is not valid for B
    const res = await create(b, openEnv(), { challenge: ch.challenge, pow });
    expect(((await res.json()) as any).error).toBe("bad-pow");
  });

  it("replay and expiry: a forged or expired challenge is refused; a replayed proof only re-lists the same room", async () => {
    const d = await newDevice();
    // forged mac, wrong secret, expired, from the future
    const good = await makeChallenge(SECRET, Date.now());
    const forged = good.slice(0, -1) + (good.endsWith("0") ? "1" : "0");
    expect(((await (await create(d, openEnv(), { challenge: forged })).json()) as any).error).toBe("bad-challenge");
    expect(((await (await create(d, openEnv(), { challenge: await makeChallenge("another-secret-entirely", Date.now()) })).json()) as any).error).toBe("bad-challenge");
    expect(((await (await create(d, openEnv(), { challenge: await makeChallenge(SECRET, Date.now() - CHALLENGE_TTL_MS - 1000) })).json()) as any).error).toBe("stale-challenge");
    expect(((await (await create(d, openEnv(), { challenge: await makeChallenge(SECRET, Date.now() + 60_000) })).json()) as any).error).toBe("stale-challenge");
    expect(await rows()).toBe(0);
    // replay of one good proof
    const ch = await makeChallenge(SECRET, Date.now());
    const pow = await solve(d, ch, 8);
    const sig = await sign(d, createMessage("test.local", d.room, ch));
    const post = () => call(openEnv(), `/mesh/create/${d.room}`, { method: "POST", body: JSON.stringify({ challenge: ch, signKey: d.signKey, sig, pow }) });
    expect(await (await post()).json()).toEqual({ created: true });
    expect(await (await post()).json()).toEqual({ created: false });
    expect(await rows()).toBe(1);
  });

  it("a challenge carries no per-visitor state: the Worker stores nothing when it hands one out", async () => {
    const before = await rows(), objs = await objects();
    for (let i = 0; i < 5; i++) await call(openEnv(), "/mesh/create-challenge");
    expect(await rows()).toBe(before);
    expect(await objects()).toBe(objs);
  });

  it("a stranger cannot fill storage: a thousand bad attempts leave no row, and the limiter stops the flood", async () => {
    const d = await newDevice();
    let n = 0;
    const counting = { limit: async () => ({ success: ++n <= 20 }) };
    const e = openEnv({ MESH_CREATE_LIMITER: counting });
    const statuses = new Set<number>();
    for (let i = 0; i < 40; i++) statuses.add((await call(e, `/mesh/create/${d.room}`, { method: "POST", body: JSON.stringify({ challenge: "x", signKey: d.signKey, sig: "00".repeat(64), pow: "00" }) })).status);
    expect(statuses.has(429)).toBe(true);
    expect(await rows()).toBe(0);
  });
});

describe("limits", () => {
  it("per-address creation limit: refused with 429 before any proof is looked at; the key names the address", async () => {
    const keys: string[] = [];
    const e = openEnv({ MESH_CREATE_LIMITER: { limit: async (o: any) => { keys.push(o.key); return { success: false }; } } });
    const d = await newDevice();
    expect((await call(e, "/mesh/create-challenge", { headers: { "CF-Connecting-IP": "9.9.9.9" } })).status).toBe(429);
    expect(keys).toEqual(["mesh-relay:create:9.9.9.9"]);
    expect(await rows()).toBe(0);
    void d;
  });
  it("connections use the relay's OWN limiter (not the analytics one); limited = 429, absent or broken = 503, and no registry read happens first", async () => {
    const d = await newDevice();
    await create(d);
    let analyticsTouched = false;
    const analytics = { limit: async () => { analyticsTouched = true; return { success: true }; } };
    const limited = { limit: async () => ({ success: false }) };
    expect(((await dial(d.room, openEnv({ MESH_RATE_LIMITER: limited, EVENT_RATE_LIMITER: analytics }))) as Response).status).toBe(429);
    expect(((await dial(d.room, openEnv({ MESH_RATE_LIMITER: undefined, EVENT_RATE_LIMITER: analytics }))) as Response).status).toBe(503);
    expect(((await dial(d.room, openEnv({ MESH_RATE_LIMITER: { limit: async () => { throw new Error("x"); } } }))) as Response).status).toBe(503);
    expect(analyticsTouched).toBe(false);
    // a limited address cannot even learn whether a room is listed (same answer for an unlisted room)
    expect(((await dial("cd".repeat(32), openEnv({ MESH_RATE_LIMITER: limited }))) as Response).status).toBe(429);
  });
  it("the ceiling on sets refuses NEW sets only; sets already listed keep working", async () => {
    const a = await newDevice(), b = await newDevice(), c = await newDevice();
    const e = openEnv({ MESH_MAX_SETS: "2" });
    expect((await create(a, e)).status).toBe(200);
    expect((await create(b, e)).status).toBe(200);
    const refused = await create(c, e);
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as any).error).toBe("ceiling");
    expect(await rowOf(c.room)).toBeNull();
    expect((await create(a, e)).status).toBe(200);                       // an existing set re-listing itself is not a new set
    const conn = await dial(a.room, e);                                   // and still connects
    expect(conn).toBeInstanceOf(Conn);
    expect((await (conn as Conn).auth(a, { firstDevice: true })).h.r).toBe("ok");
  });
  it("the ceiling on bytes held refuses NEW sets only", async () => {
    const a = await newDevice(), b = await newDevice();
    expect((await create(a)).status).toBe(200);
    await env.DB.prepare("UPDATE mesh_rooms SET bytes=? WHERE room=?").bind(5_000, a.room).run();
    const e = openEnv({ MESH_MAX_BYTES: "5000" });
    expect((await create(b, e)).status).toBe(503);
    expect(await rowOf(b.room)).toBeNull();
    expect(await dial(a.room, e)).toBeInstanceOf(Conn);
  });
  it("the hourly job raises the 'nearly full' alarm at 90% and publishes totals", async () => {
    await meshHourly(openEnv(), Date.now());
    expect(await meshHourly(openEnv({ MESH_MAX_SETS: "100" }), Date.now())).toEqual([]);
    const a = await newDevice();
    await create(a);
    const alarms = await meshHourly(openEnv({ MESH_MAX_SETS: "1" }), Date.now());
    expect(alarms.map((x) => x.key)).toEqual(["mesh-ceiling"]);
    expect(alarms[0]!.title).not.toMatch(/\d/); // vague wording: the channel is public
  });
});

describe("purge", () => {
  const stale = (room: string, ageMs: number, extra = "") => env.DB.prepare(`UPDATE mesh_rooms SET last_seen=?, created_at=? ${extra} WHERE room=?`).bind(Date.now() - ageMs, Date.now() - ageMs, room).run();

  it("rooms nobody ever signed in to are dropped after an hour, rows and all", async () => {
    const a = await newDevice(), b = await newDevice();
    await create(a); await create(b);
    await stale(a.room, 2 * 60 * 60_000);
    expect(await sweepRegistry(openEnv(), Date.now())).toBe(1);
    expect(await rowOf(a.room)).toBeNull();
    expect(await rowOf(b.room)).not.toBeNull();
  });

  it("an unpaired set idle 7 days is erased by its own alarm, and its registry row goes with it", async () => {
    const d = await newDevice();
    await create(d);
    await inRoom(d.room, (r) => { r.mode = "open"; });
    const c = (await dial(d.room)) as Conn;
    expect((await c.auth(d, { firstDevice: true })).h.r).toBe("ok");
    await new Promise((x) => setTimeout(x, 30));
    expect(await rowOf(d.room)).toMatchObject({ connected: 1 });
    c.ws.close(1000, "bye");
    await new Promise((x) => setTimeout(x, 30));
    // 6 days: still there. 8 days: erased.
    await inRoom(d.room, (r) => { const base = Date.now(); r.now = () => base + 6 * DAY_MS; });
    await inRoom(d.room, (r) => r.alarm());
    expect(await rowOf(d.room)).not.toBeNull();
    await inRoom(d.room, (r) => { const base = Date.now(); r.now = () => base + 8 * DAY_MS; });
    await inRoom(d.room, (r) => r.alarm());
    expect(await rowOf(d.room)).toBeNull();
    const left = await inRoom(d.room, (r: any) => r.sql.exec("SELECT count(*) n FROM roster").one().n);
    expect(left).toBe(0);
  });

  it("a PAIRED set keeps the 90-day rule (not erased at 8 days) and the registry learns it is paired", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected) VALUES(?,?,?,1)").bind(room, Date.now(), Date.now()).run();
    await inRoom(room, (r) => { r.mode = "open"; });
    for (const c of conns) c.ws.close(1000, "bye");
    await new Promise((x) => setTimeout(x, 30));
    await inRoom(room, (r) => { const base = Date.now(); r.now = () => base + 8 * DAY_MS; });
    await inRoom(room, (r) => r.alarm());
    expect((await inRoom(room, (r: any) => r.sql.exec("SELECT count(*) n FROM roster").one().n))).toBe(2);
    await inRoom(room, (r) => { const base = Date.now(); r.now = () => base + 91 * DAY_MS; });
    await inRoom(room, (r) => r.alarm());
    expect((await inRoom(room, (r: any) => r.sql.exec("SELECT count(*) n FROM roster").one().n))).toBe(0);
    expect(await rowOf(room)).toBeNull();
    void devices;
  });

  it("the hourly sweep is the backstop: it asks an idle set's object to erase itself, then forgets the row; a live set is left alone", async () => {
    const idle = await makeSet(["x"]), live = await makeSet(["y"]);
    for (const s of [idle, live]) await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired) VALUES(?,?,?,1,0)").bind(s.room, Date.now(), Date.now() - 8 * DAY_MS).run();
    for (const s of [idle, live]) await inRoom(s.room, (r) => { r.mode = "open"; });
    idle.conns[0]!.ws.close(1000, "bye");
    await new Promise((x) => setTimeout(x, 30));
    await inRoom(idle.room, (r) => { const base = Date.now(); r.now = () => base + 8 * DAY_MS; });
    expect(await sweepRegistry(openEnv(), Date.now())).toBe(1);
    expect(await rowOf(idle.room)).toBeNull();
    expect(await rowOf(live.room)).not.toBeNull();                       // still has an open connection: alive by its own clock
    expect(await inRoom(live.room, (r: any) => r.sql.exec("SELECT count(*) n FROM roster").one().n)).toBe(1);
  });
});

describe("pairing meeting uses the registry, not a loop over rooms", () => {
  it("works with far more than 8 sets listed; an id nobody opened is a 404 and touches no object", async () => {
    for (let i = 0; i < 12; i++) { const d = await newDevice(); await create(d); }
    const { room, conns } = await makeSet(["owner"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    const o = await openMeeting(conns[0]!);
    const touches: string[] = [];
    const spy = { idFromName: (n: string) => (touches.push(n.startsWith("meet:") ? "meet" : "room"), env.MESH_RELAY.idFromName(n)), get: (id: any) => env.MESH_RELAY.get(id) };
    const e = openEnv({ MESH_RELAY: spy });
    const res = await call(e, `/mesh/meet/${o.m}?v=1`, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(101);
    expect(touches).toEqual(["meet"]);                                    // one object, the meeting; no room was asked
    touches.length = 0;
    expect((await call(e, `/mesh/meet/${newMeetId()}?v=1`, { headers: { Upgrade: "websocket" } })).status).toBe(404);
    expect(touches).toEqual([]);
    // limiter first, registry second; broken registry fails closed
    expect((await call(openEnv({ MESH_RATE_LIMITER: undefined }), `/mesh/meet/${o.m}?v=1`, { headers: { Upgrade: "websocket" } })).status).toBe(503);
    void bytesOf; void joinMeeting; void randomHex; void bytesToHex;
  });
});

describe("counters carry no ids", () => {
  it("every counter row is an event word, a fixed reason word and a number", async () => {
    const written: any[] = [];
    const e = openEnv({ APP_ANALYTICS: { writeDataPoint: (p: any) => written.push(p) } });
    const d = await newDevice();
    await call(e, `/mesh/create/${d.room}`, { method: "POST", body: JSON.stringify({ challenge: "zz", signKey: d.signKey, sig: "00".repeat(64), pow: "00" }) });
    await create(d, e);
    await dial(d.room, e);
    expect(written.length).toBeGreaterThanOrEqual(3);
    for (const p of written) {
      expect(p.blobs[0]).toMatch(/^mesh_(set_created|connection|refusal|erase|bytes_held|sets_held)$/);
      expect(p.blobs[1]).toMatch(/^[a-z-]*$/);
      expect(JSON.stringify(p)).not.toContain(d.room);
      expect(p.indexes).toEqual(["mesh"]);
    }
    expect(written.some((p) => p.blobs[0] === "mesh_set_created")).toBe(true);
    expect(written.some((p) => p.blobs[0] === "mesh_refusal" && p.blobs[1] === "bad-challenge")).toBe(true);
  });
});
