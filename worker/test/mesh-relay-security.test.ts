import { describe, expect, it } from "vitest";
import { bytesOf, holdHeader, inRoom, makeSet, rosterRemove } from "./mesh-helpers";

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

