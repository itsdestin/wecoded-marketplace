// A removed device can learn it was removed (design 2.4: "Removing a device locks it out of everything new"), even when the device that removed it joined after its last visit. The relay hands the removed
// device, and only it, the signed add and remove statements up to and including its own removal, so the device can check with signatures alone that its remover was admitted by a chain of members and then
// signed the removal. It never discloses anything newer than the removal.
import { describe, expect, it } from "vitest";
import { Conn, inRoom, makeSet, newDevice, rosterAdd, rosterRemove, rosterRename } from "./mesh-helpers";
import { rosterStatementMessage, verifyEd25519 } from "../src/mesh/auth";
import { packMessage, unpackMessage } from "../src/mesh/protocol";
import fixture from "./mesh-removal-refusal.fixture.json";

type St = { kind: string; signer: string; target: string; targetKey?: string; entry: string; seen: string[]; at: number; sig: string };
const chainOf = (r: { h: any; payload: Uint8Array }): St[] => (r.h.removal === true ? (JSON.parse(new TextDecoder().decode(r.payload)).chain as St[]) : []);

describe("a removed device is told the signed chain up to its own removal and nothing newer", () => {
  it("signing in again after its removal answers 'removed' with the add and remove statements, the last being its own removal, each verifying under its signer's key", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c"]);
    expect((await rosterRemove(conns[1] as Conn, devices[2]!.dev)).h.op).toBe("ok");
    const r = await (await Conn.open(room)).auth(devices[2]!);
    expect(r.h.r).toBe("removed");
    const chain = chainOf(r);
    expect(chain.map((s) => `${s.kind}:${s.target}`)).toEqual([`add:${devices[1]!.dev}`, `add:${devices[2]!.dev}`, `remove:${devices[2]!.dev}`]);
    const keyOf = new Map(devices.map((d) => [d.dev, d.signKey]));
    for (const s of chain) {
      const msg = rosterStatementMessage({ kind: s.kind as "add" | "remove", room, signer: s.signer, target: s.target, targetKey: s.targetKey ?? null, entry: s.entry, seen: s.seen, at: s.at });
      expect(await verifyEd25519(keyOf.get(s.signer)!, msg, s.sig), `${s.kind} ${s.target}`).toBe(true);
    }
    expect(chain[chain.length - 1]!.signer).toBe(devices[1]!.dev);
  });

  it("nothing newer than the removal is disclosed: later renames, additions and removals leave the answer exactly the same, with no device list and no usage", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c", "d"]);
    const [a, b] = conns as [Conn, Conn, Conn, Conn];
    expect((await rosterRemove(b, devices[2]!.dev)).h.op).toBe("ok");
    const first = await (await Conn.open(room)).auth(devices[2]!);
    expect((await rosterRename(a)).h.op).toBe("ok");
    expect((await rosterAdd(a, await newDevice("e"))).h.op).toBe("ok");
    expect((await rosterRemove(a, devices[3]!.dev)).h.op).toBe("ok");
    const later = await (await Conn.open(room)).auth(devices[2]!);
    expect(chainOf(later)).toEqual(chainOf(first));
    expect(chainOf(later).every((s) => s.kind === "add" || s.kind === "remove")).toBe(true);
    expect(later.h.devices).toBeUndefined();
    expect(later.h.usage).toBeUndefined();
    // a second removal of the same device (idempotent) is not a new statement in its chain
    expect((await rosterRemove(a, devices[2]!.dev)).h.op).toBe("ok");
    expect(chainOf(await (await Conn.open(room)).auth(devices[2]!))).toEqual(chainOf(first));
  });

  it("a rename in between is not part of the chain and does not break it", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c"]);
    expect((await rosterRename(conns[0] as Conn)).h.op).toBe("ok");
    expect((await rosterRename(conns[1] as Conn)).h.op).toBe("ok");
    expect((await rosterRemove(conns[1] as Conn, devices[2]!.dev)).h.op).toBe("ok");
    const chain = chainOf(await (await Conn.open(room)).auth(devices[2]!));
    expect(chain.map((s) => s.kind)).toEqual(["add", "add", "remove"]);
  });

  it("a long history is served whole, not cut to a first few: every add and remove accepted up to the removal, in order", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c", "d", "e"]);
    const [a, b, c] = conns as [Conn, Conn, Conn, Conn, Conn];
    const extra: Awaited<ReturnType<typeof newDevice>>[] = [];
    for (let i = 0; i < 4; i++) { const x = await newDevice(`x${i}`); extra.push(x); expect((await rosterAdd(b, x)).h.op).toBe("ok"); }
    for (let i = 0; i < 4; i++) { const x = await newDevice(`y${i}`); extra.push(x); expect((await rosterAdd(c, x)).h.op).toBe("ok"); }
    for (const x of extra.slice(0, 3)) expect((await rosterRemove(a, x.dev)).h.op).toBe("ok");
    expect((await rosterRemove(b, devices[4]!.dev)).h.op).toBe("ok"); // the device under test is removed LAST
    const chain = chainOf(await (await Conn.open(room)).auth(devices[4]!));
    expect(chain.length).toBe(4 + 8 + 3 + 1); // 4 adds by a, 8 by b and c, 3 removals, its own
    expect(chain[chain.length - 1]).toMatchObject({ kind: "remove", target: devices[4]!.dev, signer: devices[1]!.dev });
    // a device removed EARLY gets only what came before its own removal
    const early = chainOf(await (await Conn.open(room)).auth(extra[0]!));
    expect(early[early.length - 1]).toMatchObject({ kind: "remove", target: extra[0]!.dev });
    expect(early.length).toBe(4 + 8 + 1); // every add accepted before its removal (4 + 8) and its removal; the two removals after it are not served
  });

  it("only a device that proves its key learns anything: a wrong signature, or a stranger, gets the one generic answer with no chain", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c"]);
    expect((await rosterRemove(conns[1] as Conn, devices[2]!.dev)).h.op).toBe("ok");
    const r1 = await (await Conn.open(room)).auth(devices[2]!, { corruptSig: true });
    expect(r1.h.r).toBe("refused");
    expect(r1.h.removal).toBeUndefined();
    const r2 = await (await Conn.open(room)).auth(await newDevice("x"));
    expect(r2.h.removal).toBeUndefined();
  });

  it("a device removed before the relay kept statements simply gets no chain (the app then relies on its other signals)", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c"]);
    expect((await rosterRemove(conns[1] as Conn, devices[2]!.dev)).h.op).toBe("ok");
    await inRoom(room, (r) => { (r as any).q(`DELETE FROM rstmts`); });
    const r = await (await Conn.open(room)).auth(devices[2]!);
    expect(r.h.r).toBe("removed");
    expect(r.h.removal).toBeUndefined();
  });

  it("the refusal the real relay produces has the SAME shape as the shared fixture the app's test decodes (header `removal: true`, the chain as JSON in the payload): a change on one side only fails on both", async () => {
    const { devices, conns, room } = await makeSet(["a", "b", "c"]);
    expect((await rosterRemove(conns[1] as Conn, devices[2]!.dev)).h.op).toBe("ok");
    const r = await (await Conn.open(room)).auth(devices[2]!);
    const live = unpackMessage(packMessage(r.h, r.payload));
    if (typeof process !== "undefined" && process.env?.PRINT_REFUSAL_FIXTURE) console.log("FIXTURE", Array.from(new Uint8Array(packMessage(r.h, r.payload))).map((b) => b.toString(16).padStart(2, "0")).join(""));
    const fx = unpackMessage(new Uint8Array(fixture.messageHex.match(/../g)!.map((x) => parseInt(x, 16))).buffer);
    if (!live.ok || !fx.ok) throw new Error("could not decode");
    const shape = (h: any) => ({ op: h.op, r: h.r, removal: h.removal, keys: Object.keys(h).filter((k) => k !== "id").sort() });
    expect(shape(live.header)).toEqual(shape(fx.header));
    expect(shape(live.header).removal).toBe(true); // never an object in the header (a header is capped at 8 KiB)
    const liveChain = JSON.parse(new TextDecoder().decode(live.payload)).chain as St[];
    const fxChain = JSON.parse(new TextDecoder().decode(fx.payload)).chain as St[];
    const kinds = (c: St[]) => c.map((s) => `${s.kind}:${Object.keys(s).sort().join(",")}`);
    expect(kinds(liveChain)).toEqual(kinds(fxChain));
    // (to renew the fixture after a deliberate protocol change: print the live message and replace messageHex in both repos)
  });
});
