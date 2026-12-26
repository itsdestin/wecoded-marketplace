/// <reference types="vite/client" />
import { env, createExecutionContext, waitOnExecutionContext, listDurableObjectIds } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import wranglerToml from "../wrangler.toml?raw";
import { runInDurableObject } from "cloudflare:test";
import { Conn, bytesOf, holdHeader, stubFor, inRoom, joinMeeting, makeSet, newDevice, newMeetId, openMeeting, rosterRemove, sign, type Device } from "./mesh-helpers";
import { bytesToHex, randomHex } from "../src/mesh/auth";
import { DAY_MS } from "../src/mesh/protocol";
import { createMessage } from "../src/mesh/create";
import { MeshRelayRoom } from "../src/mesh/relay-room";
import { DEFAULT_SWEEP_BATCH, sweepBatch } from "../src/mesh/registry";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_SETS, PUBLIC_UNPAIRED_CAP_BYTES, RESERVE_CHUNK_BYTES, reportRoom, sweepRegistry } from "../src/mesh/registry";
import { _resetListedCacheForTests, addressKey, networkPrefix, stripInternalHeaders } from "../src/mesh/routes";
import { SET_CAP_BYTES } from "../src/mesh/protocol";
import { meshHourly } from "../src/mesh/hourly";

// PUBLIC relay mode ("open"): a set exists only after its first device proved its key in the headers of its own first connection, and every
// ceiling and purge rule. The front door runs here in "open" mode while the test environment's own relay stays "test-open", so the
// tests drive `worker.fetch` directly with the environment overridden (the same way mesh-relay-gate.test.ts does).

const SECRET = "test-only-mesh-challenge-secret";
const ok = { limit: async () => ({ success: true }) };
const openEnv = (extra: Record<string, unknown> = {}) =>
  ({ ...env, MESH_RELAY_MODE: "open", MESH_CHALLENGE_SECRET: SECRET, MESH_RATE_LIMITER: ok, MESH_CREATE_LIMITER: ok, ...extra }) as any;

async function call(e: any, path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://test.local${path}`, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const objects = async () => (await listDurableObjectIds(env.MESH_RELAY)).length;
const rows = async () => Number((await env.DB.prepare("SELECT COUNT(*) n FROM mesh_rooms").first<{ n: number }>())!.n);
const rowOf = (room: string) => env.DB.prepare("SELECT * FROM mesh_rooms WHERE room=?").bind(room).first<any>();

/** The header the app's first connection carries. `tweak` lets a test break exactly one part. */
const meshCreate = async (d: Device, tweak: { room?: string; signer?: Device; aud?: string } = {}) =>
  `${d.signKey}.${await sign(tweak.signer ?? d, createMessage(tweak.aud ?? "test.local", tweak.room ?? d.room))}`;
/** A first device's own first connection; the socket is closed again at once. 101 = listed. */
async function create(d: Device, e = openEnv(), tweak: Parameters<typeof meshCreate>[1] & { header?: string } = {}, ip?: string) {
  const headers: Record<string, string> = { Upgrade: "websocket", "Mesh-Create": tweak.header ?? await meshCreate(d, tweak), ...(ip ? { "CF-Connecting-IP": ip } : {}) };
  const res = await call(e, `/mesh/relay/${tweak.room ?? d.room}?v=1`, { headers });
  if (res.webSocket) { res.webSocket.accept(); res.webSocket.close(1000, "listed"); }
  return res;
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
  it("a creation header opens nothing in off, allowlist and test-open mode, or when the flag is off", async () => {
    for (const e of [{ MESH_RELAY_MODE: "off" }, { MESH_RELAY_MODE: "allowlist" }, { MESH_RELAY_ENABLED: "0" }]) {
      const d = await newDevice();
      expect((await create(d, openEnv(e))).status).not.toBe(101);
      expect(await rows()).toBe(0);
    }
    await create(await newDevice(), openEnv({ MESH_RELAY_MODE: "test-open" }));
    expect(await rows()).toBe(0);
  });
  it("fails closed: no secret, a short secret, no creation limiter or no database all refuse with 503", async () => {
    for (const e of [{ MESH_CHALLENGE_SECRET: undefined }, { MESH_CHALLENGE_SECRET: "short" }, { MESH_CREATE_LIMITER: undefined }, { MESH_CREATE_LIMITER: { limit: async () => { throw new Error("down"); } } }, { DB: undefined }]) {
      expect((await create(await newDevice(), openEnv(e))).status).toBe(503);
    }
  });
  it("production config: no secret, no open mode, NO relay limiter binding yet (they are in the commented switch-on checklist) and none of the test-only knobs", () => {
    const prod = wranglerToml.slice(0, wranglerToml.search(/^\[env\.test\]\s*$/m));
    const test = wranglerToml.slice(wranglerToml.search(/^\[env\.test\]\s*$/m));
    expect(prod).not.toMatch(/^MESH_CHALLENGE_SECRET/m);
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
    expect((await create(await newDevice(), noLim)).status).toBe(503);
    expect(((await dial(d.room, noLim)) as Response).status).toBe(503);
    expect((await call(noLim, `/mesh/meet/${newMeetId()}?v=1`, { headers: { Upgrade: "websocket" } })).status).toBe(503);
  });
});

describe("a set is created only with proof", () => {
  it("an unlisted room without a proof is a plain 404 and creates NO object", async () => {
    const d = await newDevice();
    const before = await objects();
    expect(((await dial(d.room)) as Response).status).toBe(404);
    const nonWs = await call(openEnv(), `/mesh/relay/${d.room}?v=1`);
    expect(nonWs.status).toBe(404);                         // no oracle: not 426 either
    expect(await (await call(openEnv(), "/mesh/not-a-route")).text()).toBe(await nonWs.text());
    expect(await objects()).toBe(before);
    expect(await rows()).toBe(0);
  });

  it("another key for this room, someone else's signature, another relay name, or junk: 404, no row and no object", async () => {
    const a = await newDevice(), b = await newDevice();
    const before = await objects();
    for (const tweak of [{ room: b.room }, { signer: b }, { aud: "evil.example" }, { header: "x" }, { header: "a.b" }, { header: "x".repeat(5000) }]) {
      expect((await create(a, openEnv(), tweak)).status).toBe(404);
    }
    expect(await rows()).toBe(0);
    expect(await objects()).toBe(before);
  });

  it("a replayed proof only re-lists the same room", async () => {
    const d = await newDevice();
    const header = await meshCreate(d);
    expect((await create(d, openEnv(), { header })).status).toBe(101);
    expect((await create(d, openEnv(), { header })).status).toBe(101);
    expect(await rows()).toBe(1);
    expect(await rowOf(d.room)).toMatchObject({ connected: 0, paired: 0, bytes: 0 });
  });
});

describe("limits", () => {
  it("per-address creation limit: refused with 429 before any proof is looked at; the key names the address", async () => {
    const keys: string[] = [];
    const e = openEnv({ MESH_CREATE_LIMITER: { limit: async (o: any) => { keys.push(o.key); return { success: false }; } } });
    expect((await create(await newDevice(), e, { header: "junk" }, "9.9.9.9")).status).toBe(429);
    expect(keys).toEqual(["mesh-relay:create:9.9.9.9"]);
    expect(await rows()).toBe(0);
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
    expect((await create(a, e)).status).toBe(101);
    expect((await create(b, e)).status).toBe(101);
    const refused = await create(c, e);
    expect(refused.status).toBe(503);
    expect(await refused.text()).toBe("ceiling");
    expect(await rowOf(c.room)).toBeNull();
    expect((await create(a, e)).status).toBe(101);                       // an already listed set is not a new one
    const conn = await dial(a.room, e);                                   // and still connects
    expect(conn).toBeInstanceOf(Conn);
    expect((await (conn as Conn).auth(a, { firstDevice: true })).h.r).toBe("ok");
  });
  it("the ceiling on bytes held refuses NEW sets only", async () => {
    const a = await newDevice(), b = await newDevice();
    expect((await create(a)).status).toBe(101);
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

  it("a PAIRED set keeps the 90-day rule (not erased at 8 days), then everything goes and its place is freed", async () => {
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
    await create(d, e, { header: "junk" });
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
    expect(written.some((p) => p.blobs[0] === "mesh_refusal" && p.blobs[1] === "bad-proof")).toBe(true);
  });
});


// ====================== second review (M1-M4, S1-S7) ======================
const brokenDb = { prepare: () => { throw new Error("D1 down"); }, batch: () => { throw new Error("D1 down"); } };
const closeAll = async (cs: Conn[]) => { for (const c of cs) c.ws.close(1000, "bye"); await new Promise((x) => setTimeout(x, 30)); };
const liveSetRow = (room: string, extra: { connected?: number; age?: number } = {}) =>
  env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired) VALUES(?,?,?,?,0)").bind(room, Date.now() - (extra.age ?? 0), Date.now() - (extra.age ?? 0), extra.connected ?? 0).run();

describe("M1: lockout levers", () => {
  it("the relay-wide new-sets-per-hour cap refuses new sets, existing sets still connect, and the window SLIDES", async () => {
    const a = await newDevice(), b = await newDevice(), c = await newDevice();
    const e = openEnv({ MESH_MAX_CREATES_PER_HOUR: "100" });
    // three separate networks so the per-network share (10%) is not what stops us
    const as = (ip: string, d: Device, ev: any) => create(d, ev, {}, ip);
    const tiny = openEnv({ MESH_MAX_CREATES_PER_HOUR: "2" });
    expect((await as("1.1.1.1", a, tiny)).status).toBe(101);
    expect((await as("2.2.2.2", b, tiny)).status).toBe(101);
    const refused = await as("3.3.3.3", c, tiny);
    expect(refused.status).toBe(429);
    expect(await refused.text()).toBe("busy");
    expect((await as("1.1.1.1", a, tiny)).status).toBe(101);              // already listed: no new slot needed
    await env.DB.prepare("UPDATE mesh_create_log SET at = at - 1800000 WHERE rowid = (SELECT MIN(rowid) FROM mesh_create_log)").run();
    expect((await as("3.3.3.3", c, tiny)).status).toBe(429);              // half an hour on: the oldest has not slid out yet (still within the hour)
    await env.DB.prepare("UPDATE mesh_create_log SET at = at - 3000000 WHERE rowid = (SELECT MIN(rowid) FROM mesh_create_log)").run();
    expect((await as("3.3.3.3", c, tiny)).status).toBe(101);              // the oldest slid out: ONE slot opens, not a whole new hour
    void e;
  });
  it("MESH_MAX_CREATES_PER_HOUR=0 means PAUSE: no new set at all, a listed set still connects", async () => {
    const { room, devices } = await makeSet(["a"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    const paused = openEnv({ MESH_MAX_CREATES_PER_HOUR: "0" });
    const fresh = await newDevice();
    expect((await create(fresh, paused)).status).toBe(429);
    expect(await rowOf(fresh.room)).toBeNull();
    await liveSetRow(room, { connected: 1 });
    expect((await create(devices[0]!, paused)).status).toBe(101);
  });
  it("one network cannot take more than 10% of the hourly cap; another network is unaffected", async () => {
    const e = openEnv({ MESH_MAX_CREATES_PER_HOUR: "20" });               // 10% = 2 per network
    const ds = await Promise.all([1, 2, 3, 4].map(() => newDevice()));
    expect((await create(ds[0]!, e, {}, "9.9.9.1")).status).toBe(101);
    expect((await create(ds[1]!, e, {}, "9.9.9.200")).status).toBe(101);  // same /24
    expect((await create(ds[2]!, e, {}, "9.9.9.77")).status).toBe(429);   // same /24: third
    expect((await create(ds[3]!, e, {}, "8.8.8.8")).status).toBe(101);    // another network
    // IPv6: the whole /48 is one network
    const six = await Promise.all([1, 2, 3].map(() => newDevice()));
    expect((await create(six[0]!, e, {}, "2001:db8:aaaa:1::1")).status).toBe(101);
    expect((await create(six[1]!, e, {}, "2001:db8:aaaa:2::1")).status).toBe(101);
    expect((await create(six[2]!, e, {}, "2001:db8:aaaa:ffff::9")).status).toBe(429);
  });
  it("a quarter of the cap is a lane only for networks with no creation this hour", async () => {
    const e = openEnv({ MESH_MAX_CREATES_PER_HOUR: "8" });                // general lane 6, per network 1 (10% of 8, min 1)
    const ds = await Promise.all(Array.from({ length: 9 }, () => newDevice()));
    for (let i = 0; i < 6; i++) expect((await create(ds[i]!, e, {}, `10.0.${i}.1`)).status).toBe(101);
    expect((await create(ds[6]!, e, {}, "10.0.0.2")).status).toBe(429);   // a network already used: general lane is full
    expect((await create(ds[6]!, e, {}, "10.0.6.1")).status).toBe(101);   // a NEW network: the reserved lane
    expect((await create(ds[7]!, e, {}, "10.0.7.1")).status).toBe(101);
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
    await call(openEnv({ MESH_CREATE_LIMITER: rec }), `/mesh/relay/${d.room}?v=1`, { headers: { Upgrade: "websocket", "Mesh-Create": "junk", "CF-Connecting-IP": "2001:db8:5:6:1:2:3:4" } });
    await call(openEnv({ MESH_CREATE_LIMITER: rec }), `/mesh/relay/${d.room}?v=1`, { headers: { Upgrade: "websocket", "Mesh-Create": "junk", "CF-Connecting-IP": "2001:db8:5:ffff::1" } });
    expect(keys).toEqual(["mesh-relay:create:2001:0db8:0005::/48", "mesh-relay:create:2001:0db8:0005::/48"]);
  });
  it("a missing totals row is repaired (creation is not 'full' for ever) and the hourly job rebuilds it and flags drift", async () => {
    await env.DB.prepare("DELETE FROM mesh_totals").run();
    const d = await newDevice();
    expect((await create(d)).status).toBe(101);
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
    await create(d, e, { header: "junk" }, "2001:db8:5:6:1:2:3:4");
    await call(e, `/mesh/relay/${d.room}?v=1`, { headers: { Upgrade: "websocket", ...hdr("2001:db8:5:6:9:9:9:9") } });
    await call(e, `/mesh/meet/${newMeetId()}?v=1`, { headers: { Upgrade: "websocket", ...hdr("2001:db8:5:6:7:7:7:7") } });
    expect(keys).toHaveLength(4);
    expect(keys.filter((k) => k.endsWith("2001:0db8:0005:0006::/64"))).toHaveLength(3); // upgrades and meet: the /64
    expect(keys.filter((k) => k.endsWith("2001:0db8:0005::/48"))).toHaveLength(1);      // create: the /48
  });
});

describe("M2: the byte budget", () => {
  it("the arithmetic: every possible unpaired set together fits inside the byte ceiling, so unpaired sets alone can never exceed the budget", () => {
    expect(DEFAULT_MAX_SETS * PUBLIC_UNPAIRED_CAP_BYTES).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(PUBLIC_UNPAIRED_CAP_BYTES).toBe(1024 * 1024);
    expect(DEFAULT_MAX_SETS).toBe(100_000);
    expect(SET_CAP_BYTES).toBe(1024 * 1024 * 1024);            // the paired cap the app relies on is NOT lowered
    // about $20 a month at an ASSUMED $0.20 per GiB-month (price to be confirmed against the account)
    expect((DEFAULT_MAX_BYTES / 1024 ** 3) * 0.2).toBeCloseTo(20, 5);
  });
  it("in public mode a set of one device holds at most 1 MiB; a paired set keeps the full cap", async () => {
    const { room, devices, conns } = await makeSet(["a"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    await liveSetRow(room, { connected: 1 });
    const oneMb = 100_000;                                              // ten make the floor
    for (let i = 1; i <= 10; i++) expect((await conns[0]!.call(holdHeader(devices[0]!, "chat:1", i, undefined, { line: true }) as any, bytesOf(oneMb))).h.op).toBe("stored");
    const over = await conns[0]!.call(holdHeader(devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(oneMb));
    expect(over.h).toMatchObject({ op: "over-limit", why: "group" });     // the per-set cap, not a budget refusal
    expect(await inRoom(room, (r: any) => r.cap())).toBe(PUBLIC_UNPAIRED_CAP_BYTES);
    expect((await rowOf(room)).bytes).toBe(0);                               // the floor needs no reservation
    const pairedCap = await makeSet(["p", "q"]);
    await inRoom(pairedCap.room, (r) => { r.mode = "open"; });
    expect(await inRoom(pairedCap.room, (r: any) => r.cap())).toBe(SET_CAP_BYTES);
  });
  it("the first 1 MiB of every set is a FLOOR: with the relay full, a set under its floor still holds, a set above it is refused, the roster still gets through", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);                      // paired: cap 1 GiB
    await inRoom(room, (r) => { r.mode = "open"; });
    await liveSetRow(room, { connected: 1 });
    await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired,bytes) VALUES(?,?,?,1,1,?)").bind("ee".repeat(32), Date.now(), Date.now(), 100 * 1024 ** 3).run(); // the budget is spent
    const a = devices[0]!;
    for (let i = 1; i <= 10; i++) expect((await conns[0]!.call(holdHeader(a, "chat:1", i, undefined, { line: true }) as any, bytesOf(100_000))).h.op).toBe("stored"); // 1 MB, under the floor
    const refused = await conns[0]!.call(holdHeader(a, "chat:1", 11, undefined, { line: true }) as any, bytesOf(100_000)); // 1.1 MB: above it
    expect(refused.h).toMatchObject({ op: "over-limit", why: "set", fill: "full" });
    expect((await conns[0]!.call(holdHeader(a, "roster", 1, "b".repeat(32)) as any, bytesOf(100))).h.op).toBe("stored"); // roster: exempt up to 110%
    expect(Number((await env.DB.prepare("SELECT bytes FROM mesh_totals").first<any>()).bytes)).toBeLessThanOrEqual(110 * 1024 ** 3);
    await env.DB.prepare("UPDATE mesh_rooms SET bytes=0 WHERE room=?").bind("ee".repeat(32)).run();   // room frees up
    expect((await conns[0]!.call(holdHeader(a, "chat:1", 12, undefined, { line: true }) as any, bytesOf(100_000))).h.op).toBe("stored");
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
    expect(total).toBeGreaterThanOrEqual(stored - PUBLIC_UNPAIRED_CAP_BYTES);            // never behind the truth (the free floor)
    expect(total % (RESERVE_CHUNK_BYTES)).toBe(0);                                          // whole chunks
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
  it("a tombstone (every device removed) refuses its old first key, and the sweep drops its row without waking the data", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await inRoom(room, (r) => { r.mode = "open"; });
    await rosterRemove(conns[0]!, devices[1]!.dev);
    await rosterRemove(conns[0]!, devices[0]!.dev, { noReply: true });
    await conns[0]!.waitClosed();
    await env.DB.prepare("DELETE FROM mesh_rooms").run();
    expect((await create(devices[0]!)).status).toBe(101);                  // it can list again...
    await env.DB.prepare("UPDATE mesh_rooms SET created_at=created_at-7200000, last_seen=last_seen-7200000").run();
    expect(await sweepRegistry(openEnv(), Date.now())).toBe(1);            // ...and the sweep drops the row
    expect(await rowOf(room)).toBeNull();
    const c = await Conn.open(room);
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
  it("a client cannot supply an internal X-Mesh-* header: purge-check and every other name is stripped by prefix on both forward paths", async () => {
    const d = await newDevice();
    await create(d);
    const evil = { Upgrade: "websocket", "X-Mesh-Kind": "purge-check", "x-mesh-kind": "meet-gone", "X-Mesh-Future-Thing": "1", "X-Mesh-Idle-Ms": "1", "X-Mesh-Room": "cd".repeat(32), "X-Mesh-Meet": "ab".repeat(32) };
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
const fillToFloor = async (set: { devices: Device[]; conns: Conn[] }, g = "chat:1") => { for (let i = 1; i <= 10; i++) await set.conns[0]!.call(holdHeader(set.devices[0]!, g, i, undefined, { line: true }) as any, bytesOf(100_000)); };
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
    expect(await roomBytes(set.room)).toBe(2 * RESERVE_CHUNK_BYTES);                   // reserved once, not twice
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
    expect(await roomBytes(set.room)).toBe(RESERVE_CHUNK_BYTES);                              // the registry did take it; the alarm (not a quick retry) re-sends the object's figure
    const again = await c.call(holdHeader(d, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    expect(again.h.op).toBe("stored");
    expect(await roomBytes(set.room)).toBe(RESERVE_CHUNK_BYTES);                              // the same value, not twice that
    expect(await totalBytes()).toBe(RESERVE_CHUNK_BYTES);
  });
  it("registry down is a DIFFERENT answer from 'relay full'", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await useDb(set.room, stubDb({ fail: true }));
    const r = await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    expect(r.h).toMatchObject({ op: "refused", reason: "registry-unavailable" });
    expect((await set.conns[0]!.call(holdHeader(set.devices[0]!, "roster", 1, "b".repeat(32)) as any, bytesOf(100))).h.op).toBe("stored"); // under the floor: no registry needed
  });
  it("a reconcile racing a reservation cannot undo it: after both, the registry equals what the object believes", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await useDb(set.room, stubDb({ delay: 60 }));
    const c = set.conns[0]!, d = set.devices[0]!;
    for (let i = 11; i <= 14; i++) c.send({ ...(holdHeader(d, "chat:1", i, undefined, { line: true }) as any), id: `x${i}` }, bytesOf(1_000_000));
    for (let i = 0; i < 4; i++) c.send({ op: "presence", id: `u${i}` });             // each message runs the reconcile in `finally`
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
    expect(await rowOf(set.room)).toMatchObject({ connected: 1, paired: 1, bytes: RESERVE_CHUNK_BYTES });
  });
  it("a room re-created while its object still holds a reservation gets the object's figure written in (no understated total)", async () => {
    const set = await pairedOpenSet();
    await fillToFloor(set);
    await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 11, undefined, { line: true }) as any, bytesOf(1_000_000));
    const held = await inRoom(set.room, (r: any) => r.reservedNow());
    expect(held).toBe(RESERVE_CHUNK_BYTES);
    await env.DB.prepare("DELETE FROM mesh_rooms WHERE room=?").bind(set.room).run();
    expect(await totalBytes()).toBe(0);
    expect((await create(set.devices[0]!)).status).toBe(101);                            // the first device re-lists with its proof
    await inRoom(set.room, (r) => { r.mode = "open"; });
    expect((await (await Conn.open(set.room)).auth(set.devices[0]!)).h.r).toBe("ok");     // and its sign-in writes the object's figure in
    await sleep(100);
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
      await c.call({ op: "presence" });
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
    expect(await paused.text()).toBe("busy");
    await env.DB.prepare("DELETE FROM mesh_rooms").run();
    await create(a);
    const full = await create(b, openEnv({ MESH_MAX_SETS: "1" }));
    expect(full.status).toBe(503);
    expect(await full.text()).toBe("ceiling");
  });
});


describe("fifth pass: nothing released before a reservation, bounded calls, late commits healed, no write per message", () => {
  it("S-A: when the reservation is refused, NOTHING was released or created in pass one (no chat line lost, no group row, no announcement)", async () => {
    const set = await pairedOpenSet();
    await inRoom(set.room, (r) => { r.limits.setCap = 1_050_000; });
    await fillToFloor(set, "chat:1");                                                    // 1 MB in chat:1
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
    await inRoom(set.room, (r) => { r.limits.setCap = 1_050_000; });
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
    await set.conns[0]!.call({ op: "presence" });                                        // its settle step runs the report under the lock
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
    expect(await roomBytes(set.room)).toBe(RESERVE_CHUNK_BYTES);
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
    await inRoom(set.room, (r: any) => { r.sql.exec("DELETE FROM frames WHERE seq>9"); r.sql.exec("UPDATE groups SET bytes=bytes-1200000"); r.metaSet("total_bytes", 800_000); });
    await set.conns[0]!.call({ op: "presence" });                                         // first message after: records the due time once
    const writes: string[] = [];
    await inRoom(set.room, (r: any) => { const orig = r.metaSet.bind(r); r.metaSet = (k: string, v: any) => { writes.push(k); return orig(k, v); }; });
    for (let i = 0; i < 10; i++) await set.conns[0]!.call({ op: "presence" });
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
