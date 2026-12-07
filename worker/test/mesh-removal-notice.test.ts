// A removed device can learn it was removed (design 2.4: "Removing a device locks it out of everything new"). The relay hands the removed device, and only it, the signed
// statement that removed it, so the device can check the signer's signature with keys it already trusts. It never discloses anything newer than the removal.
import { describe, expect, it } from "vitest";
import { Conn, inRoom, makeSet, newDevice, rosterAdd, rosterRemove, rosterRename } from "./mesh-helpers";
import { rosterStatementMessage, verifyEd25519 } from "../src/mesh/auth";

describe("a removed device is told the signed removal and nothing newer", () => {
  it("signing in again after its removal answers 'removed' with the signer's statement, which verifies under the signer's key for exactly this device", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c"]);
    const [a, b] = conns as [Conn, Conn, Conn];
    void a;
    expect((await rosterRemove(b, devices[2]!.dev)).h.op).toBe("ok");
    const back = await Conn.open(room);
    const r = await back.auth(devices[2]!);
    expect(r.h.r).toBe("removed");
    const rm = r.h.removal as { entry: string; signer: string; seen: string[]; at: number; sig: string };
    expect(rm.signer).toBe(devices[1]!.dev);
    const msg = rosterStatementMessage({ kind: "remove", room, signer: rm.signer, target: devices[2]!.dev, targetKey: null, entry: rm.entry, seen: rm.seen, at: rm.at });
    expect(await verifyEd25519(devices[1]!.signKey, msg, rm.sig)).toBe(true);
    // the same bytes under any other key, or for any other device, do not verify
    expect(await verifyEd25519(devices[0]!.signKey, msg, rm.sig)).toBe(false);
    const other = rosterStatementMessage({ kind: "remove", room, signer: rm.signer, target: devices[0]!.dev, targetKey: null, entry: rm.entry, seen: rm.seen, at: rm.at });
    expect(await verifyEd25519(devices[1]!.signKey, other, rm.sig)).toBe(false);
  });

  it("nothing newer than the removal is disclosed: later renames, additions and removals leave the answer exactly the same five fields, with no device list and no usage", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c"]);
    const [a, b] = conns as [Conn, Conn, Conn];
    expect((await rosterRemove(b, devices[2]!.dev)).h.op).toBe("ok");
    const first = await (await Conn.open(room)).auth(devices[2]!);
    // the set moves on
    expect((await rosterRename(a)).h.op).toBe("ok");
    expect((await rosterAdd(a, await newDevice("d"))).h.op).toBe("ok");
    const later = await (await Conn.open(room)).auth(devices[2]!);
    expect(later.h.removal).toEqual(first.h.removal);
    expect(Object.keys(later.h.removal as object).sort()).toEqual(["at", "entry", "seen", "sig", "signer"]);
    expect(later.h.devices).toBeUndefined();
    expect(later.h.usage).toBeUndefined();
    // a second removal of the same device (idempotent) does not replace the first statement
    expect((await rosterRemove(a, devices[2]!.dev)).h.op).toBe("ok");
    expect((await (await Conn.open(room)).auth(devices[2]!)).h.removal).toEqual(first.h.removal);
  });

  it("only a device that proves its key learns anything: a stranger, or a wrong signature, gets the one generic answer with no statement", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c"]);
    expect((await rosterRemove(conns[1] as Conn, devices[2]!.dev)).h.op).toBe("ok");
    const wrong = await Conn.open(room);
    const r1 = await wrong.auth(devices[2]!, { corruptSig: true });
    expect(r1.h.r).toBe("refused");
    expect(r1.h.removal).toBeUndefined();
    const stranger = await Conn.open(room);
    const r2 = await stranger.auth(await newDevice("x"));
    expect(r2.h.removal).toBeUndefined();
  });

  it("a device removed before the relay kept statements simply gets no statement (the app then relies on its other signals)", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c"]);
    expect((await rosterRemove(conns[1] as Conn, devices[2]!.dev)).h.op).toBe("ok");
    await inRoom(room, (r) => { (r as any).q(`DELETE FROM rremovals`); });
    const r = await (await Conn.open(room)).auth(devices[2]!);
    expect(r.h.r).toBe("removed");
    expect(r.h.removal).toBeUndefined();
  });
});
