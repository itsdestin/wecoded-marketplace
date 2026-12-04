import { describe, expect, it } from "vitest";
import { runDurableObjectAlarm } from "cloudflare:test";
import { Conn, bytesOf, holdHeader, inRoom, makeSet, rosterRemove, stubFor } from "./mesh-helpers";

// Fixes for the white-hat review of the relay (2026-12-04). Each test is the reviewer's attack; it succeeded on the relay before the fix.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const active = (room: string) => inRoom(room, (r) => (r as any).activeDevices().sort() as string[]);

describe("S1: a removed device cannot remove the device that removed it", () => {
  it("R4: B's forged 'remove A' (understated ancestry), carried over another member's connection, is refused", async () => {
    const { room, devices, conns } = await makeSet(["A", "B", "C"]);
    expect((await rosterRemove(conns[0]!, devices[1]!.dev)).h.op).toBe("ok");
    const forged = await rosterRemove(conns[2]!, devices[0]!.dev, { signer: devices[1]! });
    expect(forged.h).toMatchObject({ op: "refused", reason: "signer-removed" });
    expect(await active(room)).toEqual([devices[0]!.dev, devices[2]!.dev].sort());
  });
  it("R5: in a two-device set the removed device cannot empty the roster or retire the room", async () => {
    const { room, devices, conns } = await makeSet(["A", "B"]);
    expect((await rosterRemove(conns[0]!, devices[1]!.dev)).h.op).toBe("ok");
    const r = await rosterRemove(conns[0]!, devices[0]!.dev, { signer: devices[1]! });
    expect(r.h.reason).toBe("signer-removed");
    await sleep(100);
    expect(await active(room)).toEqual([devices[0]!.dev]);
    expect(await inRoom(room, (x: any) => x.metaNum("retired", 0))).toBe(0);
  });
  it("a statement is accepted only when its signer is the connection's own authenticated device", async () => {
    const { room, devices, conns } = await makeSet(["A", "B", "C"]);
    // B is a current member and signs correctly, but C's connection carries it
    const r = await rosterRemove(conns[2]!, devices[0]!.dev, { signer: devices[1]! });
    expect(r.h).toMatchObject({ op: "refused", reason: "signer-not-connection" });
    expect(await active(room)).toEqual(devices.map((d) => d.dev).sort());
    // the same statement over B's own connection is fine
    expect((await rosterRemove(conns[1]!, devices[2]!.dev)).h.op).toBe("ok");
  });
});

describe("S5: no member can empty the roster group", () => {
  it("M4: drop-group on `roster` is refused and the frames stay; a chat group can still be dropped (announced)", async () => {
    const { devices, conns } = await makeSet(["A", "B", "C"]);
    await conns[0]!.call({ op: "hold", ...(holdHeader(devices[0]!, "roster", 1) as object) } as any, bytesOf(200));
    await conns[0]!.call({ op: "hold", ...(holdHeader(devices[0]!, "chat1", 2, "a".repeat(32), { line: true }) as object) } as any, bytesOf(200));
    expect((await conns[1]!.call({ op: "drop-group", g: "roster" })).h).toMatchObject({ op: "refused", reason: "control-group" });
    const f = await conns[2]!.call({ op: "fetch-after", g: "roster", seq: 0 });
    expect(f.h.op).toBe("frame");
    expect((await conns[1]!.call({ op: "drop-group", g: "chat1" })).h.op).toBe("ok");
  });
});


describe("F-2: an idle erase does not let a REMOVED first device re-create the room", () => {
  const idleErase = async (room: string, conns: Conn[]) => {
    for (const c of conns) c.ws.close(1000, "bye"); // a live socket counts as activity and keeps the set
    await Promise.all(conns.map((c) => c.closed));
    await sleep(50);
    await inRoom(room, (r) => { const base = Date.now(); r.now = () => base + 91 * 86_400_000; });
    await runDurableObjectAlarm(stubFor(room));
  };
  it("the first device, removed by B, is refused after the 90-day erase (threat model R-6)", async () => {
    const { room, devices, conns } = await makeSet(["A", "B"]);
    expect((await rosterRemove(conns[1]!, devices[0]!.dev)).h.op).toBe("ok");
    await idleErase(room, conns);
    const back = await Conn.open(room);
    expect((await back.auth(devices[0]!, { firstDevice: true })).h.r).toBe("refused");
  });
  it("a first device that was never removed can still start the set again after the idle erase", async () => {
    const { room, devices, conns } = await makeSet(["A"]);
    await idleErase(room, conns);
    await inRoom(room, (r) => { r.now = () => Date.now(); });
    const back = await Conn.open(room);
    expect((await back.auth(devices[0]!, { firstDevice: true })).h.r).toBe("ok");
  });
});
