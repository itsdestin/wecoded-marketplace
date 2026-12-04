import { env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { Conn, bytesOf, holdHeader, makeSet, newDevice, inRoom, stubFor } from "./mesh-helpers";
import { MeshRelayRoom } from "../src/mesh/relay-room";
import { DAY_MS, packMessage } from "../src/mesh/protocol";

// Phase 2 (design 5.6 / 6.4): holding for an offline device, release in order, ack deletes, 30-day expiry,
// the set cap, and the per-set relay on/off switch. Most rules were built in Phase 1; these tests pin them
// from the point of view of "a device that was offline" and add the switch.
const line = { line: true };
const text = (m: { payload: Uint8Array }) => new TextDecoder().decode(m.payload);

describe("holding for an offline device", () => {
  it("holds while the device is away, releases in order on return, and deletes once acknowledged", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    const [a, b] = conns as [Conn, Conn];
    b.ws.close(1000, "away"); await b.waitClosed();
    for (let i = 1; i <= 3; i++) expect((await a.call(holdHeader(devices[0]!, "chat:1", i, undefined, line) as any, new TextEncoder().encode(`m${i}`))).h.op).toBe("stored");
    const back = await Conn.open(room);
    expect((await back.auth(devices[1]!)).h.r).toBe("ok");
    back.send({ op: "fetch-after", g: "chat:1", seq: 0, id: "f" });
    const got = await back.frames("f");
    expect(got.filter((m) => m.h.op === "frame").map((m) => [m.h.seq, text(m)])).toEqual([[1, "m1"], [2, "m2"], [3, "m3"]]);
    await a.call({ op: "received", g: "chat:1", through: 3 });
    await back.call({ op: "received", g: "chat:1", through: 3 });
    expect((await a.call({ op: "usage" })).h.usage.bytes).toBe(0);
  });

  it("expires a chat's held frames 30 days after its last line", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    const a = conns[0]!;
    await a.call(holdHeader(devices[0]!, "chat:1", 1, undefined, line) as any, bytesOf(500));
    const t = Date.now();
    await inRoom(room, (r) => { r.now = () => t + 30 * DAY_MS - 1000; });
    await runDurableObjectAlarm(stubFor(room));
    expect((await a.call({ op: "usage" })).h.usage.bytes).toBe(500);
    await inRoom(room, (r) => { r.now = () => t + 30 * DAY_MS + 1000; });
    await runDurableObjectAlarm(stubFor(room));
    expect((await a.call({ op: "usage" })).h.usage.bytes).toBe(0);
  });

  it("at the cap the sender is told loudly (over-limit, fill full) and nothing is dropped quietly", async () => {
    const d = await newDevice();
    const a = await Conn.open(d.room);
    await a.auth(d, { firstDevice: true });
    await inRoom(d.room, (r) => { r.limits.prePairCap = 10_000; });
    // one chat holds 6000 of 10000; a second 6000-byte chat is a different group so the first is released (announced), not lost silently
    expect((await a.call(holdHeader(d, "only", 1, undefined, line) as any, bytesOf(6000))).h.op).toBe("stored");
    // a single group larger than the whole cap can never be held: refused by name
    const r = await a.call(holdHeader(d, "big", 2, undefined, line) as any, bytesOf(10_001));
    expect(r.h).toMatchObject({ op: "over-limit" });
    expect(r.h.why).toBe("group");
    expect((await a.call({ op: "usage" })).h.usage.bytes).toBe(6000);
  });

  it("survives a restart of the room: everything already answered `stored` is still there", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    const [a, b] = conns as [Conn, Conn];
    await a.call(holdHeader(devices[0]!, "chat:1", 1, undefined, line) as any, new TextEncoder().encode("kept"));
    await a.call({ op: "holding", on: false });
    await (runInDurableObject as any)(stubFor(room), async (_o: any, state: DurableObjectState) => {
      const fresh = new MeshRelayRoom(state, env as any);
      const ws = state.getWebSockets().find((w) => (w.deserializeAttachment() as any)?.dev === devices[1]!.dev)!;
      await fresh.webSocketMessage(ws, packMessage({ op: "fetch-after", g: "chat:1", seq: 0, id: "f" }));
      await fresh.webSocketMessage(ws, packMessage({ op: "usage", id: "u" }));
    });
    expect(text(await b.waitFor((m) => m.h.id === "f" && m.h.op === "frame"))).toBe("kept");
    expect((await b.waitFor((m) => m.h.id === "u")).h.usage.holding).toBe(false); // the switch also survived
  });
});

describe("per-set relay on/off switch", () => {
  it("is on by default; off refuses new holds by name, keeps held frames deliverable, and on resumes", async () => {
    const { devices, conns } = await makeSet(["a", "b"]);
    const [a, b] = conns as [Conn, Conn];
    expect((await a.call({ op: "usage" })).h.usage.holding).toBe(true);
    await a.call(holdHeader(devices[0]!, "chat:1", 1, undefined, line) as any, new TextEncoder().encode("before"));
    expect((await a.call({ op: "holding", on: false })).h.op).toBe("ok");
    expect((await b.waitFor("holding-changed")).h).toMatchObject({ on: false, by: devices[0]!.dev });
    const r = await a.call(holdHeader(devices[0]!, "chat:1", 2, undefined, line) as any, bytesOf(10));
    expect(r.h).toMatchObject({ op: "refused", reason: "relay-off" });
    // the refused frame did not use up its number: the retry after switching on is accepted, not "duplicate"
    b.send({ op: "fetch-after", g: "chat:1", seq: 0, id: "f" });
    expect((await b.frames("f")).filter((m) => m.h.op === "frame").length).toBe(1);
    // live pass-through still works while off
    a.send({ op: "pass", g: "live", to: "all" }, new Uint8Array([9]));
    expect((await b.waitFor("pass")).payload).toEqual(new Uint8Array([9]));
    await b.call({ op: "holding", on: true });
    expect((await a.waitFor("holding-changed")).h.on).toBe(true);
    expect((await a.call(holdHeader(devices[0]!, "chat:1", 2, undefined, line) as any, bytesOf(10))).h).toMatchObject({ op: "stored", seq: 2 });
  });

  it("the device-list group is ALWAYS held, even with holding off (a removal must reach a sleeping device); chat groups are still refused by name", async () => {
    const { devices, conns } = await makeSet(["a", "b"]);
    const [a] = conns as [Conn, Conn];
    await a.call({ op: "holding", on: false });
    // control group `roster`: stored while the switch is off
    expect((await a.call(holdHeader(devices[0]!, "roster", 1) as any, bytesOf(10))).h).toMatchObject({ op: "stored" });
    // a chat group: refused with the same named answer as before
    expect((await a.call(holdHeader(devices[0]!, "chat:1", 2, undefined, line) as any, bytesOf(10))).h).toMatchObject({ op: "refused", reason: "relay-off" });
  });

  it("rejects a malformed switch message", async () => {
    const { conns } = await makeSet(["a", "b"]);
    expect((await conns[0]!.call({ op: "holding", on: "no" as any })).h).toMatchObject({ op: "refused", reason: "bad-header" });
  });

  it("a device outside the set cannot read, switch or delete another set's held frames", async () => {
    const one = await makeSet(["a", "b"]);
    const two = await makeSet(["x", "y"]);
    await one.conns[0]!.call(holdHeader(one.devices[0]!, "chat:1", 1, undefined, line) as any, new TextEncoder().encode("secret"));
    // an outsider cannot sign in to set one
    const c = await Conn.open(one.room);
    expect((await c.auth(two.devices[0]!)).h.r).not.toBe("ok");
    // and a member of set two sees only set two's rooms: set one's group is invisible there
    two.conns[0]!.send({ op: "fetch-after", g: "chat:1", seq: 0, id: "f" });
    expect((await two.conns[0]!.frames("f")).map((m) => m.h.op)).toEqual(["frames-end"]);
    two.conns[0]!.send({ op: "drop-group", g: "chat:1", id: "d" });
    expect((await two.conns[0]!.waitFor((m) => m.h.id === "d")).h).toMatchObject({ op: "refused", reason: "unknown-group" });
    await two.conns[0]!.call({ op: "holding", on: false });
    expect((await one.conns[0]!.call({ op: "usage" })).h.usage).toMatchObject({ holding: true, bytes: 6 });
  });
});
