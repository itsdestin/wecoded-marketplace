// Delivery, registration and the 90-day erase, as the owner decided them (DECISIONS "Server and privacy"):
// "All content is deleted immediately upon confirmation of delivery to all devices", 1 GB per paired set, oldest chat first.
import { env, createExecutionContext, waitOnExecutionContext, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { Conn, bytesOf, holdHeader, inRoom, makeSet, newDevice, sign, stubFor, type Device, charged } from "./mesh-helpers";
import { CLOSE_SET_ERASED, DAY_MS, SET_CAP_BYTES } from "../src/mesh/protocol";

const bytes = async (c: Conn) => ((await c.call({ op: "presence" })), await inRoom(c.room, (r: any) => r.totalBytes()));
const fetch = async (c: Conn, g: string, seq: number) => { const id = `f${Math.random()}`; c.send({ op: "fetch-after", g, seq, id }); return c.frames(id); };
const leave = async (room: string, conns: Conn[]) => {
  for (const c of conns) c.ws.close(1000, "bye");
  await vi.waitFor(async () => expect(await inRoom(room, (r: any) => r.state.getWebSockets().length)).toBe(0), { timeout: 5_000 });
  await new Promise((r) => setTimeout(r, 100));   // a close still being handled would count as activity
};

describe("delivery", () => {
  it("a message is deleted as soon as every OTHER device has it: its writer never has to say so", async () => {
    const { devices, conns } = await makeSet(["a", "b", "c"]);
    const [a, b, c] = conns as [Conn, Conn, Conn];
    await a.call(holdHeader(devices[0]!, "chat", 1, undefined, { line: true }) as any, bytesOf(500));
    await b.call({ op: "received", g: "chat", through: 1 });
    expect(await bytes(a)).toBe(charged(500));                   // c does not have it yet
    await c.call({ op: "received", g: "chat", through: 1 });
    expect(await bytes(a)).toBe(0);
  });

  it("frames of two writers in one group each wait only for the other devices", async () => {
    const { devices, conns } = await makeSet(["a", "b"]);
    const [a, b] = conns as [Conn, Conn];
    await a.call(holdHeader(devices[0]!, "chat", 1, undefined, { line: true }) as any, bytesOf(100));
    await b.call(holdHeader(devices[1]!, "chat", 1, "b".repeat(32), { line: true }) as any, bytesOf(200));
    await a.call({ op: "received", g: "chat", through: 2 });
    expect(await bytes(a)).toBe(charged(100));                   // b's went; a's waits for b
    await b.call({ op: "received", g: "chat", through: 1 });
    expect(await bytes(a)).toBe(0);
  });

  it("a read says how far the relay has heard this device received, so a lost acknowledgement can be sent again", async () => {
    const { devices, conns } = await makeSet(["a", "b"]);
    const [a, b] = conns as [Conn, Conn];
    await a.call(holdHeader(devices[0]!, "chat", 1, undefined, { line: true }) as any, bytesOf(100));
    expect((await fetch(b, "chat", 1)).at(-1)!.h.had).toBe(0);
    await b.call({ op: "received", g: "chat", through: 1 });
    expect((await fetch(b, "chat", 1)).at(-1)!.h.had).toBe(1);
  });

  it("a device is never sent, or rung for, its own messages", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    const [a, b] = conns as [Conn, Conn];
    await b.call(holdHeader(devices[1]!, "chat", 1, undefined, { line: true }) as any, bytesOf(100));
    await a.call({ op: "received", g: "chat", through: 1 });
    await a.call(holdHeader(devices[0]!, "chat", 1, "b".repeat(32), { line: true }) as any, bytesOf(100));
    expect((await fetch(a, "chat", 0)).map((m) => m.h.op)).toEqual(["frames-end"]);
    a.ws.close(1000, "bye");
    const again = await Conn.open(room);
    await again.auth(devices[0]!);
    await again.call({ op: "presence" });
    expect(again.inbox.filter((m) => m.h.op === "doorbell")).toEqual([]);
  });
});

describe("the 90-day erase of a paired set", () => {
  const idle = async (room: string, conns: Conn[]) => {
    await leave(room, conns);
    await inRoom(room, (r) => { r.now = () => Date.now() + 91 * DAY_MS; });
    expect(await runDurableObjectAlarm(stubFor(room))).toBe(true);
    await inRoom(room, (r) => { r.now = () => Date.now(); });
  };

  it("deletes everything, and every device that comes back is told the set is gone", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await conns[0]!.call(holdHeader(devices[0]!, "chat", 1, undefined, { line: true }) as any, bytesOf(400));
    await idle(room, conns);
    expect(await inRoom(room, (r: any) => [r.rosterRowCount(), r.totalBytes(), r.q("SELECT * FROM groups").length])).toEqual([0, 0, 0]);
    for (const _ of devices) expect((await (await Conn.open(room)).waitClosed()).code).toBe(CLOSE_SET_ERASED);
  });

  it("a set of one leaves no marker: its device may simply start it again", async () => {
    const { room, devices, conns } = await makeSet(["a"]);
    await idle(room, conns);
    const back = await Conn.open(room);
    expect((await back.auth(devices[0]!, { firstDevice: true })).h.r).toBe("ok");
  });

  it("in public mode the set slot is freed, only the room hash is kept, and neither a device nor a new registration gets in", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await env.DB.prepare("INSERT INTO mesh_rooms(room,created_at,last_seen,connected,paired) VALUES(?,?,?,1,1)").bind(room, Date.now(), Date.now()).run();
    await inRoom(room, (r) => { r.mode = "open"; });
    await idle(room, conns);
    expect(await env.DB.prepare("SELECT * FROM mesh_rooms WHERE room=?").bind(room).first()).toBeNull();
    expect(await env.DB.prepare("SELECT * FROM mesh_erased WHERE room=?").bind(room).first()).toEqual({ room });
    const ok = { limit: async () => ({ success: true }) };
    const e = { ...env, MESH_RELAY_MODE: "open", MESH_CHALLENGE_SECRET: "test-only-mesh-challenge-secret", MESH_RATE_LIMITER: ok, MESH_CREATE_LIMITER: ok } as any;
    const proof = `${devices[0]!.signKey}.${await sign(devices[0]!, new TextEncoder().encode(`youcoded-mesh/v1/relay-create\0test.local\0${room}`))}`;
    for (const extra of [{}, { "Mesh-Create": proof }]) {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`https://test.local/mesh/relay/${room}?v=1`, { headers: { Upgrade: "websocket", ...extra } }), e, ctx);
      await waitOnExecutionContext(ctx);
      expect((await new Conn(res.webSocket!, room).waitClosed()).code).toBe(CLOSE_SET_ERASED);
    }
    expect(await env.DB.prepare("SELECT * FROM mesh_rooms WHERE room=?").bind(room).first()).toBeNull();
  });
});

describe("1 GB per paired set", () => {
  it("is the ceiling", () => { expect(SET_CAP_BYTES).toBe(1024 * 1024 * 1024); });

  it("makes room by letting go of the chat whose last message is oldest, whoever wrote it", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    const [a, b] = conns as [Conn, Conn];
    await inRoom(room, (r) => { r.limits.setCap = 10_000; });
    await b.call(holdHeader(devices[1]!, "older", 1, undefined, { line: true }) as any, bytesOf(3_000));
    await new Promise((r) => setTimeout(r, 5));
    await a.call(holdHeader(devices[0]!, "newer", 1, undefined, { line: true }) as any, bytesOf(3_000));
    await a.call(holdHeader(devices[0]!, "newest", 2, undefined, { line: true }) as any, bytesOf(6_000));
    expect((await b.waitFor("released")).h.g).toBe("older");
  });
});

describe("a new set is listed by its first device's own first connection", () => {
  const ok = { limit: async () => ({ success: true }) };
  const openEnv = (extra: Record<string, unknown> = {}) =>
    ({ ...env, MESH_RELAY_MODE: "open", MESH_CHALLENGE_SECRET: "test-only-mesh-challenge-secret", MESH_RATE_LIMITER: ok, MESH_CREATE_LIMITER: ok, ...extra }) as any;
  const proof = async (d: Device, host = "test.local") => `${d.signKey}.${await sign(d, new TextEncoder().encode(`youcoded-mesh/v1/relay-create\0${host}\0${d.room}`))}`;
  const dial = async (d: Device, mesh: string | null, e = openEnv()) => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`https://test.local/mesh/relay/${d.room}?v=1`, { headers: { Upgrade: "websocket", ...(mesh ? { "Mesh-Create": mesh } : {}) } }), e, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  };
  const listed = async (room: string) => !!(await env.DB.prepare("SELECT 1 x FROM mesh_rooms WHERE room=?").bind(room).first());

  it("with its proof: listed and connected in one request, and signing in creates the set", async () => {
    const d = await newDevice();
    const res = await dial(d, await proof(d));
    expect(res.status).toBe(101);
    expect(await listed(d.room)).toBe(true);
    expect((await new Conn(res.webSocket!, d.room).auth(d, { firstDevice: true })).h).toMatchObject({ r: "ok", created: true });
  });

  it("without a proof, with another key's, or signed for another server: 404 and nothing listed", async () => {
    const d = await newDevice(), other = await newDevice();
    for (const mesh of [null, "x", await proof(other), await proof(d, "evil.example")]) expect((await dial(d, mesh)).status).toBe(404);
    expect(await listed(d.room)).toBe(false);
  });

  it("keeps the per-address creation limit, and fails closed without it", async () => {
    const d = await newDevice();
    expect((await dial(d, await proof(d), openEnv({ MESH_CREATE_LIMITER: { limit: async () => ({ success: false }) } }))).status).toBe(429);
    expect((await dial(d, await proof(d), openEnv({ MESH_CREATE_LIMITER: undefined }))).status).toBe(503);
    expect((await dial(d, await proof(d), openEnv({ MESH_MAX_CREATES_PER_HOUR: "0" }))).status).toBe(429);
    expect(await listed(d.room)).toBe(false);
  });
});
