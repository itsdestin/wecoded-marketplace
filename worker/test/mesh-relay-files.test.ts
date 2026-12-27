/// <reference types="vite/client" />
// The files class of the relay: project changes wait for a sleeping device without ever costing a chat, and only their own sender may take them back.
import { describe, expect, it } from "vitest";
import { FRAME_OVERHEAD_BYTES, GROUP_TTL_MS } from "../src/mesh/protocol";
import { Conn, bytesOf, holdHeader, inRoom, makeSet, usageOf, type Device } from "./mesh-helpers";

const files = { files: true };
const one = 1 + FRAME_OVERHEAD_BYTES;
const hold = async (c: Conn, d: Device, n: number, group: string, extra: object = files) =>
  (await c.call(holdHeader(d, group, n, undefined, extra) as any, bytesOf(1))).h;
const drop = async (c: Conn, g: string, before: number) => (await c.call({ op: "drop", g, before })).h;
const seqs = async (c: Conn, g: string) => (await c.frames((c.send({ op: "fetch-after", g, seq: 0, id: "f" }), "f"))).filter((m) => m.h.op === "frame").map((m) => m.h.seq);

describe("project files at the relay", () => {
  it("are kept for the other device and fetched like anything else", async () => {
    const { conns: [a, b], devices: [da] } = await makeSet(["a", "b"]);
    expect((await hold(a!, da!, 1, "f:1")).op).toBe("stored");
    expect((await hold(a!, da!, 2, "f:1")).op).toBe("stored");
    expect(await seqs(b!, "f:1")).toEqual([1, 2]);
  });
  it("keep the class of their first message", async () => {
    const { conns: [a], devices: [da] } = await makeSet(["a", "b"]);
    await hold(a!, da!, 1, "f:1");
    expect((await hold(a!, da!, 2, "f:1", { line: true })).reason).toBe("group-class");
    expect((await hold(a!, da!, 3, "f:1", {})).reason).toBe("group-class");
    expect((await hold(a!, da!, 4, "f:2", { line: true, files: true })).reason).toBe("bad-header");
    expect((await hold(a!, da!, 5, "roster")).reason).toBe("control-group");
  });
  it("are dropped by their sender, and by nobody else", async () => {
    const { conns: [a, b], devices: [da, db] } = await makeSet(["a", "b"]);
    await hold(a!, da!, 1, "f:1"); await hold(b!, db!, 1, "f:1"); await hold(a!, da!, 2, "f:1"); await hold(a!, da!, 3, "f:1");
    expect((await drop(a!, "f:1", 4)).op).toBe("ok");
    // (the other device's message 2 and the sender's newest stay)
    expect((await usageOf(a!)).bytes).toBe(2 * one);
    expect(await seqs(a!, "f:1")).toEqual([2]);
    expect(await seqs(b!, "f:1")).toEqual([4]);
    expect((await drop(a!, "f:none", 4)).op).toBe("ok");
  });
  it("only files can be dropped: not a chat line, not the device list", async () => {
    const { conns: [a], devices: [da] } = await makeSet(["a", "b"]);
    await hold(a!, da!, 1, "chat:1", { line: true }); await hold(a!, da!, 2, "roster", {}); await hold(a!, da!, 3, "other", {});
    for (const g of ["chat:1", "roster", "other"]) expect((await drop(a!, g, 100)).reason).toBe("group-class");
    expect((await usageOf(a!)).bytes).toBe(3 * one);
  });
  it("have a share of their own, and a refusal there does not touch other sending", async () => {
    const { room, conns: [a], devices: [da] } = await makeSet(["a", "b"]);
    await inRoom(room, (r) => { r.limits.filesCap = 2 * one; });
    await hold(a!, da!, 1, "f:1"); await hold(a!, da!, 2, "f:2");
    expect((await hold(a!, da!, 3, "f:3")).why).toBe("files");
    expect((await hold(a!, da!, 4, "chat:1", { line: true })).op).toBe("stored");
  });
  it("never let a chat go to make room, and go first when a chat needs room", async () => {
    const { room, conns: [a, b], devices: [da] } = await makeSet(["a", "b"]);
    await inRoom(room, (r) => { (r as any).metaSet("history_bytes", 0); (r as any).metaSet("day_paid", 0); (r as any).unpaid = 0; r.limits.setCap = 3 * one; });
    await hold(a!, da!, 1, "chat:old", { line: true }); await hold(a!, da!, 2, "f:1"); await hold(a!, da!, 3, "chat:2", { line: true });
    expect((await hold(a!, da!, 4, "f:2")).why).toBe("files");
    expect((await hold(a!, da!, 5, "chat:3", { line: true })).op).toBe("stored");
    expect(await seqs(b!, "chat:old")).toEqual([1]);
    expect((await usageOf(a!)).bytes).toBe(3 * one);
    expect((await b!.call({ op: "fetch-after", g: "f:1", seq: 0 })).h).toMatchObject({ op: "gap", through: 1 });
  });
  it("are let go 30 days after the last write", async () => {
    const { room, conns: [a], devices: [da] } = await makeSet(["a", "b"]);
    await hold(a!, da!, 1, "f:1");
    await inRoom(room, async (r: any) => { const t = Date.now() + GROUP_TTL_MS + 3_600_000; r.now = () => t; await r.alarm(); });
    expect((await usageOf(a!)).bytes).toBe(0);
  });
});
