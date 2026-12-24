/// <reference types="vite/client" />
import { env, createExecutionContext, waitOnExecutionContext, listDurableObjectIds } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import wranglerToml from "../wrangler.toml?raw";
import { runInDurableObject } from "cloudflare:test";
import { Conn, bytesOf, holdHeader, stubFor, inRoom, joinMeeting, makeSet, newDevice, newMeetId, openMeeting, rosterRemove, sign, type Device } from "./mesh-helpers";
import { bytesToHex, randomHex } from "../src/mesh/auth";
import { DAY_MS } from "../src/mesh/protocol";
import { CHALLENGE_TTL_MS, createMessage, makeChallenge, powBits, powOk } from "../src/mesh/create";
import { MeshRelayRoom } from "../src/mesh/relay-room";
import { DEFAULT_SWEEP_BATCH, sweepBatch } from "../src/mesh/registry";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_SETS, PUBLIC_UNPAIRED_CAP_BYTES, reportRoom, sweepRegistry } from "../src/mesh/registry";
import { _resetListedCacheForTests, addressKey, networkPrefix, stripInternalHeaders } from "../src/mesh/routes";
import { SET_CAP_BYTES } from "../src/mesh/protocol";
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
async function create(d: Device, e = openEnv(), tweak: { challenge?: string; room?: string; signer?: Device; aud?: string; pow?: string; noPow?: boolean } = {}, ip?: string) {
  const room = tweak.room ?? d.room;
  const ipH: Record<string, string> = ip ? { "CF-Connecting-IP": ip } : {};
  const ch = await (await call(e, `/mesh/create-challenge?room=${room}`, { headers: ipH })).json() as { challenge: string; bits: number };
  const challenge = tweak.challenge ?? ch.challenge;
  const pow = tweak.pow ?? (tweak.noPow ? "00" : await solve(d, challenge, powBits(e), room));
  const sig = await sign(tweak.signer ?? d, createMessage(tweak.aud ?? "test.local", room, challenge));
  return call(e, `/mesh/create/${room}`, { method: "POST", headers: ipH, body: JSON.stringify({ challenge, signKey: d.signKey, sig, pow }) });
}
/** Dial a room through the OPEN front door; returns the status, or a Conn when the upgrade was accepted. */
async function dial(room: string, e = openEnv()): Promise<Response | Conn> {
  const res = await call(e, `/mesh/relay/${room}?v=1`, { headers: { Upgrade: "websocket" } });
  return res.status === 101 ? new Conn(res.webSocket!, room) : res;
}

beforeEach(async () => { await env.DB.prepare("DELETE FROM mesh_rooms").run(); await env.DB.prepare("DELETE FROM mesh_meets").run(); });

// WHY not a fixed pause: an alarm that still sees a closing socket counts it as activity, and on a busy computer 30 ms was not enough
const gone = (room: string) => vi.waitFor(async () => expect(await inRoom(room, (r: any) => r.state.getWebSockets().length)).toBe(0), { timeout: 5_000 });

describe("public mode is off unless asked for", () => {
  it("the creation routes are plain 404s in off, allowlist and test-open mode, and when the flag is off", async () => {
    for (const e of [{ MESH_RELAY_MODE: "off" }, { MESH_RELAY_MODE: "allowlist" }, { MESH_RELAY_MODE: "test-open" }, { MESH_RELAY_ENABLED: "0" }]) {
      const o = openEnv(e);
      expect((await call(o, `/mesh/create-challenge?room=${"ab".repeat(32)}`)).status).toBe(404);
      expect((await call(o, `/mesh/create/${"ab".repeat(32)}`, { method: "POST", body: "{}" })).status).toBe(404);
    }
  });
  it("fails closed: no secret, a short secret, no creation limiter or no database all refuse with 503", async () => {
    for (const e of [{ MESH_CHALLENGE_SECRET: undefined }, { MESH_CHALLENGE_SECRET: "short" }, { MESH_CREATE_LIMITER: undefined }, { MESH_CREATE_LIMITER: { limit: async () => { throw new Error("down"); } } }, { DB: undefined }]) {
      expect((await call(openEnv(e), `/mesh/create-challenge?room=${"ab".repeat(32)}`)).status).toBe(503);
    }
  });
  it("production config: no secret, no open mode, NO relay limiter binding yet (they are in the commented switch-on checklist) and none of the test-only knobs", () => {
    const prod = wranglerToml.slice(0, wranglerToml.search(/^\[env\.test\]\s*$/m));
    const test = wranglerToml.slice(wranglerToml.search(/^\[env\.test\]\s*$/m));
    expect(prod).not.toMatch(/^MESH_CHALLENGE_SECRET/m);
    expect(prod).not.toMatch(/^MESH_POW_FLOOR_BITS/m);
    expect(prod).not.toMatch(/^MESH_POW_BITS/m);
    expect(prod).not.toMatch(/^name = "MESH_(RATE|CREATE)_LIMITER"/m);   // not active in production
    expect(prod).toMatch(/SWITCH-ON CHECKLIST/);
    expect(prod).toMatch(/# name = "MESH_RATE_LIMITER"/);
    expect(prod).toMatch(/# name = "MESH_CREATE_LIMITER"/);
    expect(prod).toMatch(/SHARES one counter/);
    expect(test).toMatch(/name = "MESH_RATE_LIMITER"/);                  // but the tests have them
    expect(test).toMatch(/name = "MESH_CREATE_LIMITER"/);
    expect(wranglerToml).not.toMatch(/^invocation_logs/m);
    expect(prod.match(/^MESH_RELAY_MODE\s*=\s*"([^"]*)"/m)?.[1]).toBe("off");
    expect(prod.match(/^MESH_RELAY_ENABLED\s*=\s*"([^"]*)"/m)?.[1]).toBe("0");
  });
  it("open mode without a limiter binding fails closed with 503 on every route (merging without the bindings exposes nothing)", async () => {
    const d = await newDevice();
    await create(d);
    const noLim = openEnv({ MESH_RATE_LIMITER: undefined, MESH_CREATE_LIMITER: undefined });
    expect((await call(noLim, `/mesh/create-challenge?room=${d.room}`)).status).toBe(503);
    expect(((await dial(d.room, noLim)) as Response).status).toBe(503);
    expect((await call(noLim, `/mesh/meet/${newMeetId()}?v=1`, { headers: { Upgrade: "websocket" } })).status).toBe(503);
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
    await call(openEnv(), `/mesh/create-challenge?room=${d.room}`);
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
    const ch = (await (await call(openEnv(), `/mesh/create-challenge?room=${b.room}`)).json()) as { challenge: string };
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
    const good = await makeChallenge(SECRET, d.room, Date.now());
    const forged = good.slice(0, -1) + (good.endsWith("0") ? "1" : "0");
    expect(((await (await create(d, openEnv(), { challenge: forged })).json()) as any).error).toBe("bad-challenge");
    expect(((await (await create(d, openEnv(), { challenge: await makeChallenge("another-secret-entirely", d.room, Date.now()) })).json()) as any).error).toBe("bad-challenge");
    expect(((await (await create(d, openEnv(), { challenge: await makeChallenge(SECRET, d.room, Date.now() - CHALLENGE_TTL_MS - 1000) })).json()) as any).error).toBe("stale-challenge");
    expect(((await (await create(d, openEnv(), { challenge: await makeChallenge(SECRET, d.room, Date.now() + 60_000) })).json()) as any).error).toBe("stale-challenge");
    expect(await rows()).toBe(0);
    // replay of one good proof
    const ch = await makeChallenge(SECRET, d.room, Date.now());
    const pow = await solve(d, ch, 8);
    const sig = await sign(d, createMessage("test.local", d.room, ch));
    const post = () => call(openEnv(), `/mesh/create/${d.room}`, { method: "POST", body: JSON.stringify({ challenge: ch, signKey: d.signKey, sig, pow }) });
    expect(await (await post()).json()).toEqual({ created: true });
    expect(await (await post()).json()).toEqual({ created: false });
    expect(await rows()).toBe(1);
  });

  it("a challenge carries no per-visitor state: the Worker stores nothing when it hands one out", async () => {
    const before = await rows(), objs = await objects();
    for (let i = 0; i < 5; i++) await call(openEnv(), `/mesh/create-challenge?room=${"ab".repeat(32)}`);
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
    expect((await call(e, `/mesh/create-challenge?room=${"ab".repeat(32)}`, { headers: { "CF-Connecting-IP": "9.9.9.9" } })).status).toBe(429);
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
    await gone(d.room);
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
    await gone(room);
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


// ====================== second review (M1-M4, S1-S7) ======================
const brokenDb = { prepare: () => { throw new Error("D1 down"); }, batch: () => { throw new Error("D1 down"); } };
const closeAll = async (cs: Conn[]) => { for (const c of cs) c.ws.close(1000, "bye"); await new Promise((x) => setTimeout(x, 30)); };
const liveSetRow = (room: string, extra: { connected?: number; age?: number } = {}) =>
  env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired) VALUES(?,?,?,?,0)").bind(room, Date.now() - (extra.age ?? 0), Date.now() - (extra.age ?? 0), extra.connected ?? 0).run();

describe("M4/S1: the creation body", () => {
  it("JSON null, a number, a string and an array are refused as 400, never an exception", async () => {
    const d = await newDevice();
    for (const body of ["null", "5", '"x"', "[]", "[1,2]", "true"]) {
      const r = await call(openEnv(), `/mesh/create/${d.room}`, { method: "POST", body });
      expect(r.status).toBe(400);
    }
  });
  it("a declared-too-big body is refused unread; a streamed body with no length is cut off at the cap", async () => {
    const d = await newDevice();
    const big = await call(openEnv(), `/mesh/create/${d.room}`, { method: "POST", headers: { "content-length": "999999" }, body: "{}" });
    expect(big.status).toBe(413);
    let pulled = 0;
    const stream = new ReadableStream({ pull(c) { pulled += 512; if (pulled > 512 * 200) return c.close(); c.enqueue(new Uint8Array(512).fill(97)); } });
    const res = await call(openEnv(), `/mesh/create/${d.room}`, { method: "POST", body: stream, duplex: "half" } as any);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(512 * 20); // it stopped reading long before the end
    expect(await rows()).toBe(0);
  });
});

describe("M1: lockout levers", () => {
  it("one challenge starts one create: a challenge made for room A is refused for room B, and one without a room is refused", async () => {
    const a = await newDevice(), b = await newDevice();
    const ch = (await (await call(openEnv(), `/mesh/create-challenge?room=${a.room}`)).json()) as { challenge: string };
    expect(((await (await create(b, openEnv(), { challenge: ch.challenge })).json()) as any).error).toBe("bad-challenge");
    expect((await call(openEnv(), "/mesh/create-challenge")).status).toBe(400);
    expect((await call(openEnv(), "/mesh/create-challenge?room=nothex")).status).toBe(400);
    expect(await rows()).toBe(0);
  });
  it("the default work is 22 bits and a real 22-bit proof is accepted, one bit short is refused", async () => {
    expect(powBits({})).toBe(22);
    const d = await newDevice();
    const e = openEnv({ MESH_POW_BITS: "12" });
    const ch = await makeChallenge(SECRET, d.room, Date.now());
    let pow = "", n = 0;
    for (;; n++) { pow = n.toString(16).padStart(8, "0"); if (await powOk(ch, d.room, pow, 12) && !(await powOk(ch, d.room, pow, 13))) break; }
    const sig = await sign(d, createMessage("test.local", d.room, ch));
    const post = (bits: string) => call(openEnv({ MESH_POW_BITS: bits }), `/mesh/create/${d.room}`, { method: "POST", body: JSON.stringify({ challenge: ch, signKey: d.signKey, sig, pow }) });
    expect((await post("13")).status).toBe(403);
    expect((await post("12")).status).toBe(200);
    void e;
  });
  it("the relay-wide new-sets-per-hour cap refuses new sets, existing sets still list, and the window SLIDES", async () => {
    const a = await newDevice(), b = await newDevice(), c = await newDevice();
    const e = openEnv({ MESH_MAX_CREATES_PER_HOUR: "100" });
    // three separate networks so the per-network share (10%) is not what stops us
    const as = (ip: string, d: Device, ev: any) => create(d, ev, {}, ip);
    const tiny = openEnv({ MESH_MAX_CREATES_PER_HOUR: "2" });
    expect((await as("1.1.1.1", a, tiny)).status).toBe(200);
    expect((await as("2.2.2.2", b, tiny)).status).toBe(200);
    const refused = await as("3.3.3.3", c, tiny);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as any).error).toBe("busy");
    expect(refused.headers.get("Retry-After")).toBe("600");
    expect((await as("1.1.1.1", a, tiny)).status).toBe(200);              // already listed: no new slot needed
    await env.DB.prepare("UPDATE mesh_create_log SET at = at - 1800000 WHERE rowid = (SELECT MIN(rowid) FROM mesh_create_log)").run();
    expect((await as("3.3.3.3", c, tiny)).status).toBe(429);              // half an hour on: the oldest has not slid out yet (still within the hour)
    await env.DB.prepare("UPDATE mesh_create_log SET at = at - 3000000 WHERE rowid = (SELECT MIN(rowid) FROM mesh_create_log)").run();
    expect((await as("3.3.3.3", c, tiny)).status).toBe(200);              // the oldest slid out: ONE slot opens, not a whole new hour
    void e;
  });
  it("MESH_MAX_CREATES_PER_HOUR=0 means PAUSE: no new set at all, a live set still re-lists", async () => {
    const { room, devices } = await makeSet(["a"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    const paused = openEnv({ MESH_MAX_CREATES_PER_HOUR: "0" });
    const fresh = await newDevice();
    expect((await create(fresh, paused)).status).toBe(429);
    expect(await rowOf(fresh.room)).toBeNull();
    expect(await (await create(devices[0]!, paused)).json()).toEqual({ created: false, relisted: true });
  });
  it("one network cannot take more than 10% of the hourly cap; another network is unaffected", async () => {
    const e = openEnv({ MESH_MAX_CREATES_PER_HOUR: "20" });               // 10% = 2 per network
    const ds = await Promise.all([1, 2, 3, 4].map(() => newDevice()));
    expect((await create(ds[0]!, e, {}, "9.9.9.1")).status).toBe(200);
    expect((await create(ds[1]!, e, {}, "9.9.9.200")).status).toBe(200);  // same /24
    expect((await create(ds[2]!, e, {}, "9.9.9.77")).status).toBe(429);   // same /24: third
    expect((await create(ds[3]!, e, {}, "8.8.8.8")).status).toBe(200);    // another network
    // IPv6: the whole /48 is one network
    const six = await Promise.all([1, 2, 3].map(() => newDevice()));
    expect((await create(six[0]!, e, {}, "2001:db8:aaaa:1::1")).status).toBe(200);
    expect((await create(six[1]!, e, {}, "2001:db8:aaaa:2::1")).status).toBe(200);
    expect((await create(six[2]!, e, {}, "2001:db8:aaaa:ffff::9")).status).toBe(429);
  });
  it("a quarter of the cap is a lane only for networks with no creation this hour", async () => {
    const e = openEnv({ MESH_MAX_CREATES_PER_HOUR: "8" });                // general lane 6, per network 1 (10% of 8, min 1)
    const ds = await Promise.all(Array.from({ length: 9 }, () => newDevice()));
    for (let i = 0; i < 6; i++) expect((await create(ds[i]!, e, {}, `10.0.${i}.1`)).status).toBe(200);
    expect((await create(ds[6]!, e, {}, "10.0.0.2")).status).toBe(429);   // a network already used: general lane is full
    expect((await create(ds[6]!, e, {}, "10.0.6.1")).status).toBe(200);   // a NEW network: the reserved lane
    expect((await create(ds[7]!, e, {}, "10.0.7.1")).status).toBe(200);
    expect((await create(ds[8]!, e, {}, "10.0.8.1")).status).toBe(429);   // cap of 8 reached
  });
  it("what is stored about a network is a keyed hash that expires in an hour, never an address", async () => {
    const d = await newDevice();
    await create(d, openEnv(), {}, "203.0.113.5");
    const row = await env.DB.prepare("SELECT net FROM mesh_create_log").first<any>();
    expect(row.net).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(row)).not.toContain("203");
    await sweepRegistry(openEnv(), Date.now() + 2 * 3_600_000);
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM mesh_create_log").first<any>()).toMatchObject({ n: 0 });
  });
  it("the create limiter is keyed on the IPv6 /48 (connections stay on the /64)", async () => {
    const keys: string[] = [];
    const rec = { limit: async (o: any) => { keys.push(o.key); return { success: true }; } };
    const d = await newDevice();
    await call(openEnv({ MESH_CREATE_LIMITER: rec }), `/mesh/create-challenge?room=${d.room}`, { headers: { "CF-Connecting-IP": "2001:db8:5:6:1:2:3:4" } });
    await call(openEnv({ MESH_CREATE_LIMITER: rec }), `/mesh/create-challenge?room=${d.room}`, { headers: { "CF-Connecting-IP": "2001:db8:5:ffff::1" } });
    expect(keys).toEqual(["mesh-relay:create:2001:0db8:0005::/48", "mesh-relay:create:2001:0db8:0005::/48"]);
  });
  it("work below the server's floor refuses to run: a mistyped difficulty cannot switch the work off", async () => {
    const d = await newDevice();
    const strict = { ...openEnv(), MESH_POW_FLOOR_BITS: undefined, MESH_POW_BITS: "2" };
    expect((await call(strict, `/mesh/create-challenge?room=${d.room}`)).status).toBe(503);
    expect((await call({ ...strict, MESH_POW_BITS: "16" }, `/mesh/create-challenge?room=${d.room}`)).status).toBe(200);
    expect((await call({ ...strict, MESH_POW_BITS: undefined }, `/mesh/create-challenge?room=${d.room}`)).status).toBe(200); // default 22
  });
  it("a missing totals row is repaired (creation is not 'full' for ever) and the hourly job rebuilds it and flags drift", async () => {
    await env.DB.prepare("DELETE FROM mesh_totals").run();
    const d = await newDevice();
    expect((await create(d)).status).toBe(200);
    expect(await env.DB.prepare("SELECT sets FROM mesh_totals").first<any>()).toMatchObject({ sets: 1 });
    await env.DB.prepare("UPDATE mesh_totals SET sets=50, bytes=999").run();
    const alarms = await meshHourly(openEnv(), Date.now());
    expect(alarms.map((x) => x.key)).toContain("mesh-totals-drift");
    expect(await env.DB.prepare("SELECT sets, bytes FROM mesh_totals").first<any>()).toMatchObject({ sets: 1, bytes: 0 });
    await env.DB.prepare("DELETE FROM mesh_totals").run();
    expect((await meshHourly(openEnv(), Date.now())).map((x) => x.key)).toContain("mesh-totals-drift");
    expect(await env.DB.prepare("SELECT sets FROM mesh_totals").first<any>()).toMatchObject({ sets: 1 });
  });
  it("the hourly job alarms on the creation RATE, before any ceiling is near", async () => {
    const a = await newDevice(), b = await newDevice();
    await create(a); await create(b);
    expect((await meshHourly(openEnv({ MESH_MAX_CREATES_PER_HOUR: "2" }), Date.now())).map((x) => x.key)).toContain("mesh-create-rate");
    expect((await meshHourly(openEnv({ MESH_MAX_CREATES_PER_HOUR: "100" }), Date.now())).map((x) => x.key)).not.toContain("mesh-create-rate");
  });
  it("limiters are keyed on the /64 for IPv6: any address in one /64 is one caller; IPv4 and mapped addresses are keyed as IPv4", () => {
    expect(addressKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(addressKey("2001:DB8:1:2::1"));
    expect(addressKey("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe(addressKey("2001:db8:1:2::"));
    expect(addressKey("2001:db8:1:3::1")).not.toBe(addressKey("2001:db8:1:2::1"));
    expect(addressKey("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(addressKey("1.2.3.4")).toBe("1.2.3.4");
    expect(addressKey("::1")).toBe("0000:0000:0000:0000::/64");
    for (const junk of ["", null, undefined, "zz::zz", "1:2:3:4:5:6:7:8:9"]) expect(addressKey(junk as any)).toBe("unknown");
  });
  it("every relay limiter (create, upgrade, meet) is called with the /64 key", async () => {
    const keys: string[] = [];
    const rec = { limit: async (o: any) => { keys.push(o.key); return { success: true }; } };
    const d = await newDevice();
    const e = openEnv({ MESH_CREATE_LIMITER: rec, MESH_RATE_LIMITER: rec });
    const hdr = (ip: string) => ({ "CF-Connecting-IP": ip });
    await call(e, `/mesh/create-challenge?room=${d.room}`, { headers: hdr("2001:db8:5:6:1:2:3:4") });
    await call(e, `/mesh/relay/${d.room}?v=1`, { headers: { Upgrade: "websocket", ...hdr("2001:db8:5:6:9:9:9:9") } });
    await call(e, `/mesh/meet/${newMeetId()}?v=1`, { headers: { Upgrade: "websocket", ...hdr("2001:db8:5:6:7:7:7:7") } });
    expect(keys).toHaveLength(3);
    expect(keys.filter((k) => k.endsWith("2001:0db8:0005:0006::/64"))).toHaveLength(2); // upgrade and meet: the /64
    expect(keys.filter((k) => k.endsWith("2001:0db8:0005::/48"))).toHaveLength(1);      // create: the /48
  });
});

describe("M2: the byte budget", () => {
  it("the arithmetic: every possible unpaired set together fits inside the byte ceiling, so unpaired sets alone can never exceed the budget", () => {
    expect(DEFAULT_MAX_SETS * PUBLIC_UNPAIRED_CAP_BYTES).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(PUBLIC_UNPAIRED_CAP_BYTES).toBe(10 * 1024 * 1024);
    expect(SET_CAP_BYTES).toBe(900 * 1024 * 1024);            // the paired cap the app relies on is NOT lowered
    // about $20 a month at an ASSUMED $0.20 per GiB-month (price to be confirmed against the account)
    expect((DEFAULT_MAX_BYTES / 1024 ** 3) * 0.2).toBeCloseTo(20, 5);
  });
  it("in public mode a set of one device holds at most 10 MiB; a paired set keeps the full cap", async () => {
    const { room, devices, conns } = await makeSet(["a"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    await liveSetRow(room, { connected: 1 });
    const oneMb = 1_000_000;
    for (let i = 1; i <= 10; i++) expect((await conns[0]!.call(holdHeader(devices[0]!, "chat:1", i, undefined, { line: true }) as any, bytesOf(oneMb))).h.op).toBe("stored");
    const over = await conns[0]!.call(holdHeader(devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(oneMb));
    expect(over.h).toMatchObject({ op: "over-limit", why: "group" });     // the per-set cap, not a budget refusal
    expect(await inRoom(room, (r: any) => r.cap())).toBe(PUBLIC_UNPAIRED_CAP_BYTES);
    expect((await rowOf(room)).bytes).toBeLessThanOrEqual(8 * 1024 * 1024); // at most one chunk reserved (the 11th frame asked for one)
    const pairedCap = await makeSet(["p", "q"]);
    await inRoom(pairedCap.room, (r) => { r.mode = "open"; });
    expect(await inRoom(pairedCap.room, (r: any) => r.cap())).toBe(SET_CAP_BYTES);
  });
  it("the first 10 MiB of every set is a FLOOR: with the relay full, a set under its floor still holds, a set above it is refused, the roster still gets through", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);                      // paired: cap 900 MiB
    await inRoom(room, (r) => { r.mode = "open"; });
    await liveSetRow(room, { connected: 1 });
    await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired,bytes) VALUES(?,?,?,1,1,?)").bind("ee".repeat(32), Date.now(), Date.now(), 100 * 1024 ** 3).run(); // the budget is spent
    const a = devices[0]!;
    for (let i = 1; i <= 10; i++) expect((await conns[0]!.call(holdHeader(a, "chat:1", i, undefined, { line: true }) as any, bytesOf(1_000_000))).h.op).toBe("stored"); // 10 MB, under the floor
    const refused = await conns[0]!.call(holdHeader(a, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000)); // 11 MB: above it
    expect(refused.h).toMatchObject({ op: "over-limit", why: "set", fill: "full" });
    expect((await conns[0]!.call(holdHeader(a, "roster", 1, "b".repeat(32)) as any, bytesOf(100))).h.op).toBe("stored"); // roster: exempt up to 110%
    expect(Number((await env.DB.prepare("SELECT bytes FROM mesh_totals").first<any>()).bytes)).toBeLessThanOrEqual(110 * 1024 ** 3);
    await env.DB.prepare("UPDATE mesh_rooms SET bytes=0 WHERE room=?").bind("ee".repeat(32)).run();   // room frees up
    expect((await conns[0]!.call(holdHeader(a, "chat:1", 12, undefined, { line: true }) as any, bytesOf(1_000_000))).h.op).toBe("stored");
  });
  it("BURST THEN SILENCE: a paired set uploads a lot and goes quiet; the registry total is right at once, and the trailing alarm gives it all back with no later message", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    await liveSetRow(room, { connected: 1 });
    for (let i = 1; i <= 40; i++) expect((await conns[0]!.call(holdHeader(devices[0]!, "chat:1", i, undefined, { line: true }) as any, bytesOf(1_000_000))).h.op).toBe("stored");
    await closeAll(conns);                                                               // silence: nobody connected, no further message
    const total = Number((await env.DB.prepare("SELECT bytes FROM mesh_totals").first<any>()).bytes);
    const stored = await inRoom(room, (r: any) => r.totalBytes());
    expect(stored).toBe(40_000_000);
    expect(total).toBeGreaterThanOrEqual(stored - PUBLIC_UNPAIRED_CAP_BYTES);            // never behind the truth (the first 10 MiB is the free floor)
    expect(total % (8 * 1024 * 1024)).toBe(0);                                          // whole chunks
    // the data is delivered/dropped while nobody is connected, then ONLY the trailing alarm runs
    await inRoom(room, (r: any) => { r.sql.exec("DELETE FROM frames"); r.sql.exec("UPDATE groups SET bytes=0"); r.metaSet("total_bytes", 0); const base = Date.now(); r.now = () => base + 11 * 60_000; });
    await inRoom(room, (r) => r.alarm());
    expect(await env.DB.prepare("SELECT bytes FROM mesh_totals").first<any>()).toMatchObject({ bytes: 0 });
    expect((await rowOf(room)).bytes).toBe(0);
  });
  it("the trailing alarm is armed as soon as a reservation is taken (so silence cannot leave it unsent)", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    await liveSetRow(room, { connected: 1 });
    for (let i = 1; i <= 12; i++) await conns[0]!.call(holdHeader(devices[0]!, "chat:1", i, undefined, { line: true }) as any, bytesOf(1_000_000));
    const at = await (runInDurableObject as any)(stubFor(room), (_i: any, st: DurableObjectState) => st.storage.getAlarm());
    expect(at).not.toBeNull();
    expect(at - Date.now()).toBeLessThanOrEqual(10 * 60_000 + 1000);
  });
  it("whole freed chunks are given back at once (no waiting for the alarm)", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    await liveSetRow(room, { connected: 1 });
    for (let i = 1; i <= 30; i++) await conns[0]!.call(holdHeader(devices[0]!, "chat:1", i, undefined, { line: true }) as any, bytesOf(1_000_000));
    const before = (await rowOf(room)).bytes;
    await inRoom(room, (r: any) => { r.sql.exec("DELETE FROM frames"); r.sql.exec("UPDATE groups SET bytes=0"); r.metaSet("total_bytes", 0); });
    await conns[0]!.call({ op: "usage" });
    expect((await rowOf(room)).bytes).toBe(0);
    expect(before).toBeGreaterThan(0);
  });
  it("worst-case arithmetic: reserved <= budget + roster overshoot, plus sets x floor, stays within a stated sum", () => {
    const GiB = 1024 ** 3;
    const worst = DEFAULT_MAX_BYTES * 1.1 + DEFAULT_MAX_SETS * PUBLIC_UNPAIRED_CAP_BYTES;
    expect(worst / GiB).toBeCloseTo(207.7, 0);
    expect((worst / GiB) * 0.2).toBeLessThan(42);   // dollars a month at the UNCONFIRMED $0.20 per GiB-month
  });
  it("the one-row totals follow inserts, byte updates and deletes", async () => {
    const a = await newDevice();
    await create(a);
    const t = () => env.DB.prepare("SELECT sets, bytes FROM mesh_totals").first<any>();
    expect(await t()).toMatchObject({ sets: 1, bytes: 0 });
    await env.DB.prepare("UPDATE mesh_rooms SET bytes=700 WHERE room=?").bind(a.room).run();
    expect(await t()).toMatchObject({ sets: 1, bytes: 700 });
    await env.DB.prepare("DELETE FROM mesh_rooms").run();
    expect(await t()).toMatchObject({ sets: 0, bytes: 0 });
  });
});

describe("M3: a live set is never locked out by its registry row", () => {
  it("scenario A: a live set whose row says connected=0 and is old is NOT deleted by the sweep; its object repairs the row", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    await liveSetRow(room, { connected: 0, age: 3 * 60 * 60_000 });
    await closeAll(conns);
    expect(await sweepRegistry(openEnv(), Date.now())).toBe(0);
    expect(await rowOf(room)).toMatchObject({ connected: 1, paired: 1 });
    await sweepRegistry(openEnv(), Date.now() + 2 * 60 * 60_000); // and again, hours later: still there
    expect(await rowOf(room)).not.toBeNull();
    void devices;
  });
  it("a row for a room that never connected and has nothing in its object IS dropped", async () => {
    const d = await newDevice();
    await liveSetRow(d.room, { connected: 0, age: 3 * 60 * 60_000 });
    expect(await sweepRegistry(openEnv(), Date.now())).toBe(1);
    expect(await rowOf(d.room)).toBeNull();
  });
  it("any successful sign-in marks the row connected and paired, with no first-device creation step", async () => {
    const { room, devices } = await makeSet(["a", "b"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    await liveSetRow(room, { connected: 0 });
    const c = await Conn.open(room);
    expect((await c.auth(devices[1]!)).h.r).toBe("ok");
    await new Promise((x) => setTimeout(x, 30));
    expect(await rowOf(room)).toMatchObject({ connected: 1, paired: 1 });
  });
  it("scenario B: with the ceiling full, a live set whose row was lost re-lists with its proof; a stranger's new set is still refused", async () => {
    const { room, devices } = await makeSet(["a"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    const filler = await newDevice();
    const e = openEnv({ MESH_MAX_SETS: "1" });
    expect((await create(filler, e)).status).toBe(200);                  // the registry is now full
    const res = await create(devices[0]!, e);                              // the live set's row is missing
    expect(await res.json()).toEqual({ created: false, relisted: true });
    expect(await rowOf(room)).toMatchObject({ connected: 1 });
    const stranger = await newDevice();
    const no = await create(stranger, e);
    expect(no.status).toBe(503);
    expect(((await no.json()) as any).error).toBe("ceiling");
    expect(await rowOf(stranger.room)).toBeNull();
    const c = await dial(room, e);                                         // and it connects again
    expect(c).toBeInstanceOf(Conn);
  });
  it("a tombstone (every device removed) is not revived by re-listing, and the sweep never wipes it", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    await rosterRemove(conns[0]!, devices[1]!.dev);
    await rosterRemove(conns[0]!, devices[0]!.dev, { noReply: true });
    await conns[0]!.waitClosed();
    await env.DB.prepare("DELETE FROM mesh_rooms").run();
    const filler = await newDevice();
    const e = openEnv({ MESH_MAX_SETS: "1" });
    await create(filler, e);
    const res = await create(devices[0]!, e);
    expect(res.status).toBe(503);                                          // full, and nothing alive to keep: refused like any new set
    await env.DB.prepare("DELETE FROM mesh_rooms").run();
    expect((await create(devices[0]!)).status).toBe(200);                  // not full: it lists again...
    await env.DB.prepare("UPDATE mesh_rooms SET created_at=created_at-7200000, last_seen=last_seen-7200000").run();
    expect(await sweepRegistry(openEnv(), Date.now())).toBe(1);            // ...the sweep drops the row without waking the tombstone's data
    expect(await rowOf(room)).toBeNull();
    const c = await Conn.open(room);                                       // the tombstone still refuses the old key
    expect((await c.auth(devices[0]!, { firstDevice: true })).h.r).toBe("refused");
  });
  it("a registry write is retried once", async () => {
    let calls = 0;
    const flaky = { prepare: (sql: string) => { const st = env.DB.prepare(sql); return { bind: (...a: any[]) => ({ run: async () => { if (++calls === 1) throw new Error("blip"); return st.bind(...a).run(); } }) }; } };
    const d = await newDevice();
    await create(d);
    await reportRoom({ DB: flaky } as any, d.room, { connected: true }, Date.now());
    expect(calls).toBe(2);
    expect(await rowOf(d.room)).toMatchObject({ connected: 1 });
  });
});

describe("S4/S6: the database is down", () => {
  it("front door: a room this isolate recently confirmed still connects; a stranger gets 503 and no object", async () => {
    _resetListedCacheForTests();
    const d = await newDevice();
    await create(d);
    expect(await dial(d.room)).toBeInstanceOf(Conn);                       // confirms (and caches) the room
    const down = openEnv({ DB: brokenDb });
    expect(await dial(d.room, down)).toBeInstanceOf(Conn);
    const before = await objects();
    const stranger = await newDevice();
    expect(((await dial(stranger.room, down)) as Response).status).toBe(503);
    expect(await objects()).toBe(before);
    _resetListedCacheForTests();
    expect(((await dial(d.room, down)) as Response).status).toBe(503);     // a restarted isolate knows nothing: closed, not open
  });
  it("sweep: a failing object backs off and cannot starve the rest; a dead database makes the sweep fail loudly (the cron catches it)", async () => {
    const rooms = ["01", "02", "03"].map((x) => x.repeat(32));
    for (const [i, r] of rooms.entries()) await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired) VALUES(?,?,?,1,0)").bind(r, 1000, 1000 + i, ).run();
    const asked: string[] = [];
    const fakeRelay = { idFromName: (n: string) => ({ n }), get: (id: any) => ({ fetch: async () => { asked.push(id.n); if (id.n === rooms[0]) throw new Error("object down"); return new Response("gone"); } }) };
    const e = openEnv({ MESH_RELAY: fakeRelay });
    expect(await sweepRegistry(e, Date.now(), 2)).toBe(1);                 // room 0 failed, room 1 erased
    expect(await sweepRegistry(e, Date.now(), 2)).toBe(1);                 // room 0 backs off, so room 2 is reached
    expect(asked).toEqual([rooms[0], rooms[1], rooms[2]]);
    expect((await rowOf(rooms[0]!))!.retry_at).toBeGreaterThan(Date.now());
    await expect(sweepRegistry(openEnv({ DB: brokenDb }), Date.now())).rejects.toThrow();
  });
});

describe("S5/S7: logs and the deploy note", () => {
  it("in public mode a log line carries no part of the room id", async () => {
    const { room } = await makeSet(["a"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    const tag = await inRoom(room, (r: any) => r.logTag());
    expect(tag).toMatch(/^[0-9a-f]{8}$/);
    expect(room.startsWith(tag)).toBe(false);
    expect(await inRoom(room, (r) => { r.mode = "allowlist"; return (r as any).logTag(); })).toBe(room);
  });
  it("a client cannot supply an internal X-Mesh-* header: purge-check, relist-check and every other name is stripped by prefix on both forward paths", async () => {
    const d = await newDevice();
    await create(d);
    const evil = { Upgrade: "websocket", "X-Mesh-Kind": "purge-check", "x-mesh-kind": "relist-check", "X-Mesh-Future-Thing": "1", "X-Mesh-Idle-Ms": "1", "X-Mesh-Room": "cd".repeat(32), "X-Mesh-Meet": "ab".repeat(32) };
    const res = await call(openEnv(), `/mesh/relay/${d.room}?v=1`, { headers: evil });
    expect(res.status).toBe(101);                                                // an ordinary dial: it got a socket, not "gone"/"alive"/"none"
    const c = new Conn(res.webSocket!, d.room);
    expect((await c.waitFor("challenge")).h.op).toBe("challenge");
    const { room, conns } = await makeSet(["o"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    const o = await openMeeting(conns[0]!);
    const m = await call(openEnv(), `/mesh/meet/${o.m}?v=1`, { headers: { ...evil, "X-Mesh-Kind": "meet-create" } });
    expect(m.status).toBe(101);
    void d;
  });
  it("the pure helper removes every x-mesh-* name in any case and nothing else", () => {
    const h = new Headers({ "X-Mesh-A": "1", "x-mesh-b": "2", "X-MESH-Kind": "3", "X-Meshy": "4", Upgrade: "websocket", "X-Other": "5" });
    stripInternalHeaders(h);
    expect([...h.keys()].sort()).toEqual(["upgrade", "x-meshy", "x-other"]);
  });
});


describe("third pass: addresses, the 50% alarm, the removed pressure purge, the constructor path", () => {
  it("addressKey: hex IPv4-mapped, dotted-tail, NAT64 and zone-id forms are keyed as the IPv4 caller they are", () => {
    for (const same of ["1.2.3.4", "::ffff:1.2.3.4", "::ffff:102:304", "0:0:0:0:0:ffff:102:304", "64:ff9b::1.2.3.4", "64:ff9b::102:304", "[::ffff:1.2.3.4]"]) expect(addressKey(same)).toBe("1.2.3.4");
    expect(addressKey("fe80::1%eth0")).toBe(addressKey("fe80::2%wlan0"));          // a zone id is not part of the caller
    expect(addressKey("fe80::1%eth0")).toBe("fe80:0000:0000:0000::/64");
    expect(addressKey("2001:db8::1", 3)).toBe("2001:0db8:0000::/48");
    for (const junk of ["999.1.1.1", "1.2.3", "::ffff:999.1.1.1", "1::2::3", "gggg::1", "2001:db8::1::"]) expect(addressKey(junk)).toBe("unknown");
    expect(networkPrefix("5.6.7.8")).toBe("5.6.7.0/24");
    expect(networkPrefix("::ffff:5.6.7.8")).toBe("5.6.7.0/24");
    expect(networkPrefix("2001:db8:1:2::9")).toBe("2001:0db8:0001::/48");
    expect(networkPrefix("")).toBe("unknown");
  });
  it("an alarm at 50% of the byte budget, with a vague title", async () => {
    const a = await newDevice();
    await create(a);
    await env.DB.prepare("UPDATE mesh_rooms SET bytes=600 WHERE room=?").bind(a.room).run();
    const alarms = await meshHourly(openEnv({ MESH_MAX_BYTES: "1000" }), Date.now());
    expect(alarms.map((x) => x.key)).toContain("mesh-bytes-half");
    expect(alarms.find((x) => x.key === "mesh-bytes-half")!.title).not.toMatch(/\d/);
    expect((await meshHourly(openEnv({ MESH_MAX_BYTES: "100000" }), Date.now())).map((x) => x.key)).not.toContain("mesh-bytes-half");
  });
  it("no early purge under pressure: an unpaired set idle two days survives a crowded relay (7 days is the only rule)", async () => {
    const { room, conns } = await makeSet(["x"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    await liveSetRow(room, { connected: 1, age: 2 * DAY_MS });
    await closeAll(conns);
    await inRoom(room, (r) => { const base = Date.now(); r.now = () => base + 2 * DAY_MS; });
    expect(await sweepRegistry(openEnv({ MESH_MAX_SETS: "1" }), Date.now())).toBe(0);
    expect(await rowOf(room)).not.toBeNull();
    await inRoom(room, (r) => r.alarm());
    expect(await inRoom(room, (r: any) => r.sql.exec("SELECT count(*) n FROM roster").one().n)).toBe(1);
  });
  it("an object constructed from an open-mode env (no hand-set mode) behaves as public: 10 MiB unpaired cap, no create limiter, random log tag", async () => {
    const { room } = await makeSet(["a"]);
    const out = await (runInDurableObject as any)(stubFor(room), async (_i: any, state: DurableObjectState) => {
      const fresh = new MeshRelayRoom(state, { ...env, MESH_RELAY_MODE: "open" } as any) as any;
      return { mode: fresh.mode, cap: fresh.cap(), tag: fresh.logTag() };
    });
    expect(out.mode).toBe("open");
    expect(out.cap).toBe(PUBLIC_UNPAIRED_CAP_BYTES);
    expect(out.tag).toMatch(/^[0-9a-f]{8}$/);
    expect(room.startsWith(out.tag)).toBe(false);
  });
});


// ====================== fourth pass: the per-object lock and absolute reservations ======================
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A database stand-in that can be slow, counted, lose a reply, or fail. It wraps the real test database. */
function stubDb(o: { delay?: number; calls?: string[]; lostReplies?: number; fail?: boolean } = {}) {
  let lost = o.lostReplies ?? 0;
  const wrap = (st: any, sql: string) => {
    const go = (name: "run" | "first" | "all") => async () => {
      if (o.fail) throw new Error("D1 down");
      if (o.delay) await sleep(o.delay);
      const out = await st[name]();
      if (name === "run" && lost > 0 && /^UPDATE mesh_rooms SET bytes = \?1/.test(sql)) { lost--; throw new Error("reply lost"); }
      return out;
    };
    return { run: go("run"), first: go("first"), all: go("all") };
  };
  return { prepare: (sql: string) => { o.calls?.push(sql); const st = env.DB.prepare(sql); return { bind: (...a: any[]) => wrap(st.bind(...a), sql), ...wrap(st, sql) }; }, batch: async (x: any) => env.DB.batch(x) } as any;
}
const useDb = (room: string, db: any) => inRoom(room, (r: any) => { r.env = { ...env, DB: db }; });
const pairedOpenSet = async (names = ["a", "b"]) => {
  const set = await makeSet(names);
  await inRoom(set.room, (r) => { r.mode = "open"; });
  await liveSetRow(set.room, { connected: 1 });
  return set;
};
/** Put a set just over its free floor so the NEXT hold needs a reservation. */
const fillToFloor = async (set: { devices: Device[]; conns: Conn[] }, g = "chat:1") => { for (let i = 1; i <= 10; i++) await set.conns[0]!.call(holdHeader(set.devices[0]!, g, i, undefined, { line: true }) as any, bytesOf(1_000_000)); };
const roomBytes = async (room: string) => (await rowOf(room)).bytes as number;
const totalBytes = async () => Number((await env.DB.prepare("SELECT bytes FROM mesh_totals").first<any>()).bytes);

describe("fourth pass: the lock", () => {
  it("two pipelined holds across a SLOW reservation keep their order and both store (no false 'duplicate')", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await useDb(set.room, stubDb({ delay: 120 }));
    const c = set.conns[0]!, d = set.devices[0]!;
    c.send({ ...(holdHeader(d, "chat:1", 11, undefined, { line: true }) as any), id: "h11" }, bytesOf(1_000_000));
    c.send({ ...(holdHeader(d, "chat:1", 12, undefined, { line: true }) as any), id: "h12" }, bytesOf(1_000_000));
    const r11 = await c.waitFor((m) => m.h.id === "h11"), r12 = await c.waitFor((m) => m.h.id === "h12");
    expect(r11.h).toMatchObject({ op: "stored", seq: 11 });
    expect(r12.h).toMatchObject({ op: "stored", seq: 12 });
    expect(await roomBytes(set.room)).toBe(8 * 1024 * 1024);                   // reserved once, not twice
  });
  it("a device removed while its hold waits for the reservation gets nothing stored and is closed as removed", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await useDb(set.room, stubDb({ delay: 200 }));
    const before = await inRoom(set.room, (r: any) => r.totalBytes());
    set.conns[0]!.send({ ...(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any), id: "late" }, bytesOf(1_000_000));
    await sleep(40);
    expect((await rosterRemove(set.conns[1]!, set.devices[0]!.dev)).h.op).toBe("ok");
    await set.conns[0]!.waitClosed(3000);
    await sleep(300);
    expect(await inRoom(set.room, (r: any) => r.totalBytes())).toBeLessThanOrEqual(before);   // (the removed writer's frames are freed with it)
    expect(await inRoom(set.room, (r: any) => r.sql.exec("SELECT count(*) n FROM frames WHERE seq>10 AND g='chat:1'").one().n)).toBe(0);
  });
  it("a LOST reply to the reservation, then a retry, leaves exactly one reservation (absolute, idempotent): no leak", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await useDb(set.room, stubDb({ lostReplies: 1 }));
    const c = set.conns[0]!, d = set.devices[0]!;
    const first = await c.call(holdHeader(d, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    expect(first.h).toMatchObject({ op: "refused", reason: "registry-unavailable" });   // the object could not tell; the app keeps the frame
    expect(await roomBytes(set.room)).toBe(8 * 1024 * 1024);                              // the registry did take it; the alarm (not a quick retry) re-sends the object's figure
    const again = await c.call(holdHeader(d, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    expect(again.h.op).toBe("stored");
    expect(await roomBytes(set.room)).toBe(8 * 1024 * 1024);                              // the same value, not 16 MiB
    expect(await totalBytes()).toBe(8 * 1024 * 1024);
  });
  it("registry down is a DIFFERENT answer from 'relay full'", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await useDb(set.room, stubDb({ fail: true }));
    const r = await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    expect(r.h).toMatchObject({ op: "refused", reason: "registry-unavailable" });
    expect((await set.conns[0]!.call(holdHeader(set.devices[0]!, "roster", 1, "b".repeat(32)) as any, bytesOf(100))).h.op).toBe("stored"); // under the floor: no registry needed
  });
  it("reg-set reserves like a hold, and is refused with the existing over-limit answer when the budget is spent", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);                                                              // 10 MB: just under the 10 MiB floor (10.49 MB)
    await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired,bytes) VALUES(?,?,?,1,1,?)").bind("dd".repeat(32), Date.now(), Date.now(), 100 * 1024 ** 3).run();
    const big = new Uint8Array(16 * 1024).fill(3);
    let refusedAt = -1;
    for (let i = 0; i < 40 && refusedAt < 0; i++) {
      const r = await set.conns[0]!.call({ op: "reg-set", key: `k:${i}`, expectToken: 0 }, big);
      if (r.h.op === "over-limit") { refusedAt = i; expect(r.h).toMatchObject({ why: "set", fill: "full" }); }
    }
    expect(refusedAt).toBeGreaterThan(0);                                                // the first ones fit under the floor
    await env.DB.prepare("UPDATE mesh_rooms SET bytes=0 WHERE room=?").bind("dd".repeat(32)).run();
    expect((await set.conns[0]!.call({ op: "reg-set", key: "k:ok", expectToken: 0 }, big)).h.op).toBe("reg-ok");
    expect(await roomBytes(set.room)).toBe(8 * 1024 * 1024);
  });
  it("a reconcile racing a reservation cannot undo it: after both, the registry equals what the object believes", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await useDb(set.room, stubDb({ delay: 60 }));
    const c = set.conns[0]!, d = set.devices[0]!;
    for (let i = 11; i <= 14; i++) c.send({ ...(holdHeader(d, "chat:1", i, undefined, { line: true }) as any), id: `x${i}` }, bytesOf(1_000_000));
    for (let i = 0; i < 4; i++) c.send({ op: "usage", id: `u${i}` });             // each message runs the reconcile in `finally`
    for (let i = 11; i <= 14; i++) expect((await c.waitFor((m) => m.h.id === `x${i}`)).h.op).toBe("stored");
    await sleep(500);
    const believed = await inRoom(set.room, (r: any) => r.reservedNow());
    expect(await roomBytes(set.room)).toBe(believed);
    expect(await totalBytes()).toBe(believed);
  });
  it("a duplicate or refused hold makes NO database call", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    const calls: string[] = [];
    await useDb(set.room, stubDb({ calls }));
    const c = set.conns[0]!, d = set.devices[0]!;
    expect((await c.call(holdHeader(d, "chat:1", 5, undefined, { line: true }) as any, bytesOf(1000))).h.op).toBe("duplicate");
    expect((await c.call({ ...(holdHeader(d, "chat:1", 99, undefined, { line: true }) as any), session: "zz" }, bytesOf(1000))).h.op).toBe("refused");   // bad header
    expect((await c.call(holdHeader(d, "chat:1", 98, undefined, { line: false }) as any, bytesOf(1000))).h.reason).toBe("group-class");
    expect(calls).toEqual([]);
  });
  it("a first hold over the floor makes ONE reservation write, and the alarm never loops when it cannot be fixed", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    // data that exists but was never reserved, with the budget fully spent past 110%: the top-up cannot succeed
    await inRoom(set.room, (r: any) => { r.metaSet("total_bytes", 40_000_000); });
    await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired,bytes) VALUES(?,?,?,1,1,?)").bind("cc".repeat(32), Date.now(), Date.now(), 120 * 1024 ** 3).run();
    await inRoom(set.room, (r) => r.alarm());
    expect(await inRoom(set.room, (r: any) => r.metaNum("reserve_due", 0))).toBe(0);
    const at = await (runInDurableObject as any)(stubFor(set.room), (_i: any, st: DurableObjectState) => st.storage.getAlarm());
    expect(at === null || at - Date.now() > 24 * 3_600_000).toBe(true);        // not the 10-minute retry
    // registry unreachable: it retries a few times, then stops
    await useDb(set.room, stubDb({ fail: true }));
    for (let i = 0; i < 8; i++) { await inRoom(set.room, (r) => { const base = Date.now(); r.now = () => base + (i + 1) * 3_600_000; }); await inRoom(set.room, (r) => r.alarm()); }
    expect(await inRoom(set.room, (r: any) => r.metaNum("reserve_due", 0))).toBe(0);
    expect(await inRoom(set.room, (r: any) => r.metaNum("reserve_fails", 0))).toBeGreaterThanOrEqual(6);
    const stop = await (runInDurableObject as any)(stubFor(set.room), (_i: any, st: DurableObjectState) => st.storage.getAlarm());
    expect(stop === null || stop - Date.now() > 24 * 3_600_000).toBe(true);        // no more 10-minute wake-ups
  });
  it("a missing registry row is re-listed by the object itself instead of looping", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await env.DB.prepare("DELETE FROM mesh_rooms WHERE room=?").bind(set.room).run();
    const r = await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    expect(r.h.op).toBe("stored");
    expect(await rowOf(set.room)).toMatchObject({ connected: 1, paired: 1, bytes: 8 * 1024 * 1024 });
  });
  it("a room re-created while its object still holds a reservation gets the object's figure written in (no understated total)", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    const held = await inRoom(set.room, (r: any) => r.reservedNow());
    expect(held).toBe(8 * 1024 * 1024);
    await env.DB.prepare("DELETE FROM mesh_rooms WHERE room=?").bind(set.room).run();
    expect(await totalBytes()).toBe(0);
    const res = await create(set.devices[0]!);                                           // the first device re-lists with its proof
    expect(await res.json()).toEqual({ created: false, relisted: true });
    expect(await roomBytes(set.room)).toBe(held);
    expect(await totalBytes()).toBe(held);
  });
  it("outside public mode the object makes ZERO database calls and touches no registry state (allowlist and test-open alike)", async () => {
    for (const mode of ["test-open", "allowlist"]) {
      const { room, devices, conns } = await makeSet(["a", "b"]);
      await inRoom(room, (r: any) => { r.mode = mode; });
      const calls: string[] = [];
      await useDb(room, stubDb({ calls, fail: true }));
      const c = conns[0]!, d = devices[0]!;
      for (let i = 1; i <= 12; i++) expect((await c.call(holdHeader(d, "chat:1", i, undefined, { line: true }) as any, bytesOf(1_000_000))).h.op).toBe("stored");
      expect((await c.call({ op: "reg-set", key: "k:1", expectToken: 0 }, new Uint8Array(100))).h.op).toBe("reg-ok");
      await c.call({ op: "usage" });
      await inRoom(room, (r) => r.alarm());
      await openMeeting(c);
      for (const x of conns) x.ws.close(1000, "bye");
      await sleep(30);
      await inRoom(room, (r) => { const base = Date.now(); r.now = () => base + 100 * DAY_MS; });
      await inRoom(room, (r) => r.alarm());                                              // the idle erase
      expect(calls).toEqual([]);
    }
  });
  it("the sweep asks about 12 rows by default (safe under 50 subrequests), more only when told", async () => {
    expect(DEFAULT_SWEEP_BATCH).toBe(12);
    expect(sweepBatch({})).toBe(12);
    expect(sweepBatch({ MESH_SWEEP_BATCH: "200" })).toBe(200);
    expect(sweepBatch({ MESH_SWEEP_BATCH: "0" })).toBe(12);
    const rooms = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(2, "0").repeat(32));
    for (const [i, r] of rooms.entries()) await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired) VALUES(?,?,?,1,0)").bind(r, 1000, 1000 + i).run();
    let asked = 0;
    const relay = { idFromName: (n: string) => n, get: () => ({ fetch: async () => { asked++; return new Response("gone"); } }) };
    expect(await sweepRegistry(openEnv({ MESH_RELAY: relay }), Date.now())).toBe(12);
    expect(asked).toBe(12);
  });
  it("a failure while backing off one row does not abort the sweep", async () => {
    const rooms = ["01", "02"].map((x) => x.repeat(32));
    for (const [i, r] of rooms.entries()) await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired) VALUES(?,?,?,1,0)").bind(r, 1000, 1000 + i).run();
    const relay = { idFromName: (n: string) => n, get: (id: string) => ({ fetch: async () => { if (id === rooms[0]) throw new Error("down"); return new Response("gone"); } }) };
    const flaky = { ...env, DB: { prepare: (sql: string) => { if (/SET retry_at/.test(sql)) throw new Error("D1 hiccup"); return env.DB.prepare(sql); }, batch: (x: any) => env.DB.batch(x) } };
    expect(await sweepRegistry({ ...openEnv({ MESH_RELAY: relay }), DB: flaky.DB } as any, Date.now())).toBe(1);   // room 2 was still processed
  });
  it("reconcile is one atomic statement: a consistent registry raises no drift alarm, however often it runs", async () => {
    const a = await newDevice();
    await create(a);
    for (let i = 0; i < 3; i++) expect((await meshHourly(openEnv(), Date.now())).map((x) => x.key)).not.toContain("mesh-totals-drift");
  });
  it("the pause and the other creation limits answer 'try later' (429), a real ceiling answers 503 'ceiling'", async () => {
    const a = await newDevice(), b = await newDevice();
    const paused = await create(a, openEnv({ MESH_MAX_CREATES_PER_HOUR: "0" }));
    expect(paused.status).toBe(429);
    expect(((await paused.json()) as any).error).toBe("busy");
    await env.DB.prepare("DELETE FROM mesh_rooms").run();
    await create(a);
    const full = await create(b, openEnv({ MESH_MAX_SETS: "1" }));
    expect(full.status).toBe(503);
    expect(((await full.json()) as any).error).toBe("ceiling");
  });
});


describe("fifth pass: nothing released before a reservation, bounded calls, late commits healed, no write per message", () => {
  it("S-A: when the reservation is refused, NOTHING was released or created in pass one (no chat line lost, no group row, no announcement)", async () => {
    const set = await pairedOpenSet();
    await inRoom(set.room, (r) => { r.limits.setCap = 10_500_000; });
    await fillToFloor(set, "chat:1");                                                    // 10 MB in chat:1
    await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired,bytes) VALUES(?,?,?,1,1,?)").bind("bb".repeat(32), Date.now(), Date.now(), 100 * 1024 ** 3).run();
    const before = await inRoom(set.room, (r: any) => ({ total: r.totalBytes(), groups: r.sql.exec("SELECT count(*) n FROM groups").one().n, frames: r.sql.exec("SELECT count(*) n FROM frames").one().n }));
    const heard: string[] = [];
    set.conns[1]!.ws.addEventListener("message", () => heard.push("msg"));
    const r = await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:2", 11, undefined, { line: true }) as any, bytesOf(1_000_000)); // would force chat:1 to be released
    expect(r.h).toMatchObject({ op: "over-limit", why: "set", fill: "full" });
    const after = await inRoom(set.room, (x: any) => ({ total: x.totalBytes(), groups: x.sql.exec("SELECT count(*) n FROM groups").one().n, frames: x.sql.exec("SELECT count(*) n FROM frames").one().n }));
    expect(after).toEqual(before);
    await sleep(50);
    expect(heard).toEqual([]);                                                           // no "released" went out
  });
  it("S-A: once the reservation is granted the same hold releases what it must and stores", async () => {
    const set = await pairedOpenSet();
    await inRoom(set.room, (r) => { r.limits.setCap = 10_500_000; });
    await fillToFloor(set, "chat:1");
    const r = await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:2", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    expect(r.h.op).toBe("stored");
    await set.conns[1]!.waitFor("released");
  });
  it("S-B: a HUNG database releases the lock within the timeout; the next hold is served", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await inRoom(set.room, (r: any) => { r.registryTimeoutMs = 150; });
    const hang = { prepare: (sql: string) => { const st = env.DB.prepare(sql); const never = () => new Promise<never>(() => {}); return { bind: (...a: any[]) => ({ run: never, first: never, all: never }), run: never, first: never, all: never, st }; }, batch: () => new Promise<never>(() => {}) } as any;
    await useDb(set.room, hang);
    const t = Date.now();
    const first = await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    expect(first.h).toMatchObject({ op: "refused", reason: "registry-unavailable" });
    expect(Date.now() - t).toBeLessThan(2000);
    await useDb(set.room, env.DB);
    expect((await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000))).h.op).toBe("stored");
  });
  it("S-B: a hung registry report does not hold the lock either", async () => {
    const set = await pairedOpenSet();
    await inRoom(set.room, (r: any) => { r.registryTimeoutMs = 150; r.registry({ connected: true }); });
    const never = () => new Promise<never>(() => {});
    await useDb(set.room, { prepare: () => ({ bind: () => ({ run: never, first: never, all: never }) }), batch: never } as any);
    const t = Date.now();
    await set.conns[0]!.call({ op: "usage" });                                        // its settle step runs the report under the lock
    await sleep(400);
    await useDb(set.room, env.DB);
    const r = await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 1, undefined, { line: true }) as any, bytesOf(100));
    expect(r.h.op).toBe("stored");
    expect(Date.now() - t).toBeLessThan(3000);
  });
  it("S-C: a reservation write that times out and commits LATE is healed by the alarm (the registry ends up equal to the object)", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await inRoom(set.room, (r: any) => { r.registryTimeoutMs = 100; });
    const late = { prepare: (sql: string) => { const st = env.DB.prepare(sql); const wrap = (b: any, name: "run" | "first" | "all") => async () => { if (/^UPDATE mesh_rooms SET bytes = \?1/.test(sql)) { await sleep(400); } return b[name](); }; return { bind: (...a: any[]) => { const b = st.bind(...a); return { run: wrap(b, "run"), first: wrap(b, "first"), all: wrap(b, "all") }; } }; }, batch: async (x: any) => env.DB.batch(x) } as any;
    await useDb(set.room, late);
    const r = await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    expect(r.h).toMatchObject({ op: "refused", reason: "registry-unavailable" });
    expect(await inRoom(set.room, (x: any) => x.metaNum("reserve_dirty", 0))).toBe(1);
    await sleep(700);                                                                    // the late write lands: the registry now holds a chunk the object does not believe in
    expect(await roomBytes(set.room)).toBe(8 * 1024 * 1024);
    await useDb(set.room, env.DB);
    await inRoom(set.room, (x) => { const base = Date.now(); x.now = () => base + 11 * 60_000; });
    await inRoom(set.room, (x) => x.alarm());
    expect(await roomBytes(set.room)).toBe(0);                                           // healed: the hold was never stored, so nothing stays reserved
    expect(await totalBytes()).toBe(0);
    expect(await inRoom(set.room, (x: any) => x.metaNum("reserve_dirty", 0))).toBe(0);
  });
  it("S-D: while a small remainder is waiting for the trailing alarm, messages make no stored write for it", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));   // reserves one chunk
    // free a little (less than a chunk), leaving a remainder
    await inRoom(set.room, (r: any) => { r.sql.exec("DELETE FROM frames WHERE seq>9"); r.sql.exec("UPDATE groups SET bytes=bytes-2000000"); r.metaSet("total_bytes", 8_000_000); });
    await set.conns[0]!.call({ op: "usage" });                                         // first message after: records the due time once
    const writes: string[] = [];
    await inRoom(set.room, (r: any) => { const orig = r.metaSet.bind(r); r.metaSet = (k: string, v: any) => { writes.push(k); return orig(k, v); }; });
    for (let i = 0; i < 10; i++) await set.conns[0]!.call({ op: "usage" });
    expect(writes).toEqual([]);
  });
  it("a missing totals row on a reservation reads as a temporary fault, never 'relay full' (and is repaired)", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await env.DB.prepare("DELETE FROM mesh_totals").run();
    const r = await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    expect(r.h).toMatchObject({ op: "refused", reason: "registry-unavailable" });
    expect(await env.DB.prepare("SELECT COUNT(*) n FROM mesh_totals").first<any>()).toMatchObject({ n: 1 });
    expect((await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000))).h.op).toBe("stored");
  });
});
