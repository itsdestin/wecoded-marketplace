// What the public relay lets one set, and all sets together, write; and who may always get in.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Conn, HOST, makeSet, newDevice, rosterRemove, rosterRename, sign, type Device } from "./mesh-helpers";
import { relayMemberMessage } from "../src/mesh/auth";
import { meshHourly } from "../src/mesh/hourly";
import { takeWrites, writesOn } from "../src/mesh/registry";
import { DAY_MS, ESTABLISHED_MS, MAX_UNAUTH_SOCKETS, SPARE_HOLDS_PER_DAY } from "../src/mesh/protocol";

const today = () => Math.floor(Date.now() / DAY_MS);
const inRoom = <T>(room: string, fn: (r: any) => T | Promise<T>) => runInDurableObject(env.MESH_RELAY!.get(env.MESH_RELAY!.idFromName(room)), fn);
/** The room as the public relay sees it, with a ceiling of `ceiling` rows a day. */
const publicRoom = (room: string, ceiling: number) => inRoom(room, (r) => {
  r.mode = "open";
  r.env = { ...r.env, MESH_MAX_WRITES_PER_DAY: String(ceiling), MESH_MAX_BYTES: String(1 << 30) };
  r.metaSet("day_paid", 0);
});
const holder = (c: Conn, d: Device) => {
  let n = 0;
  return (g = "chat:1", line = true) => c.call({ op: "hold", g, from: d.dev, session: "ab".repeat(16), n: ++n, ...(line ? { line: true } : {}) }, new Uint8Array(10)).then((m) => m.h);
};
/** Holds until one is refused; how many were stored. */
async function untilRefused(hold: ReturnType<typeof holder>, max = 600): Promise<number> {
  for (let i = 0; i < max; i++) {
    const r = await hold();
    if (r.op !== "stored") { expect(r).toMatchObject({ op: "over-limit", why: "rate" }); return i; }
  }
  throw new Error("never refused");
}

beforeEach(async () => { await env.DB.prepare("DELETE FROM mesh_writes").run(); });

describe("the relay's day of writes", () => {
  it("is taken in portions, never past the limit given", async () => {
    expect(await takeWrites(env, 1, 600, 1000)).toBe(true);
    expect(await takeWrites(env, 1, 600, 1000)).toBe(false);
    expect(await takeWrites(env, 1, 400, 1000)).toBe(true);
    expect(await takeWrites(env, 2, 2000, 1000)).toBe(false);
    expect(await writesOn(env, 1)).toBe(1000);
  });
  it("a new set stops at half; a set people already use goes on to the ceiling, and can still remove a device", async () => {
    const fresh = await makeSet(["a", "b"]);
    await publicRoom(fresh.room, 4000);
    const stored = await untilRefused(holder(fresh.conns[0]!, fresh.devices[0]!));
    expect(stored).toBeGreaterThan(50);
    expect(await writesOn(env, today())).toBeLessThanOrEqual(2000);

    const old = await makeSet(["a", "b", "c"]);
    await publicRoom(old.room, 4000);
    await inRoom(old.room, (r) => r.metaSet("born", Date.now() - ESTABLISHED_MS - 1000));
    const more = await untilRefused(holder(old.conns[0]!, old.devices[0]!));
    expect(more).toBeGreaterThan(50);
    expect(await writesOn(env, today())).toBeGreaterThan(2000);
    expect(await writesOn(env, today())).toBeLessThanOrEqual(4000);

    // with nothing left: a removal, and the few device-list messages that carry it
    expect((await rosterRename(old.conns[0]!)).h).toMatchObject({ op: "refused", reason: "roster-rate-limited" });
    expect((await rosterRemove(old.conns[0]!, old.devices[2]!.dev)).h.op).toBe("ok");
    const h = holder(old.conns[1]!, old.devices[1]!);
    for (let i = 0; i < SPARE_HOLDS_PER_DAY; i++) expect((await h("roster", false)).op).toBe("stored");
    expect(await h("roster", false)).toMatchObject({ op: "over-limit", why: "rate" });
  }, 60_000);
  it("raises its alarm at half", async () => {
    const e = { ...env, MESH_RELAY_ENABLED: "1", MESH_RELAY_MODE: "open", MESH_MAX_WRITES_PER_DAY: "1000" } as any;
    await takeWrites(env, today(), 499, 1000);
    expect((await meshHourly(e, Date.now())).map((a) => a.key)).not.toContain("mesh-writes-half");
    await takeWrites(env, today(), 1, 1000);
    expect((await meshHourly(e, Date.now())).map((a) => a.key)).toContain("mesh-writes-half");
  });
});

describe("what one set is charged", () => {
  it("a set of one device has a much smaller allowance than a set of two", async () => {
    const one = await makeSet(["a"]);
    await inRoom(one.room, (r) => { r.mode = "open"; r.limits.soloBurst = 5; r.limits.soloPerDay = 5; r.metaSet("day_paid", 0); r.metaSet("day", `${today()} 100000 0 0`); });
    expect(await untilRefused(holder(one.conns[0]!, one.devices[0]!))).toBeLessThanOrEqual(5);
  });
  it("device-list history is charged to the set, and a rename with no allowance left is refused", async () => {
    const set = await makeSet(["a", "b"]);
    const stored = () => inRoom(set.room, (r) => r.metaNum("history_bytes") as number);
    const before = await stored();
    expect((await rosterRename(set.conns[0]!)).h.op).toBe("ok");
    expect(await stored()).toBeGreaterThan(before);
    await inRoom(set.room, (r) => { r.limits.holdBurst = 1; r.spend(5); });
    expect((await rosterRename(set.conns[0]!)).h).toMatchObject({ op: "refused", reason: "roster-rate-limited" });
  });
  it("refusals are charged", async () => {
    const set = await makeSet(["a", "b"]);
    const owed = () => inRoom(set.room, (r) => r.metaNum("day_paid") as number);
    const before = await owed();
    for (let i = 0; i < 60; i++) await set.conns[0]!.call({ op: "hold", g: "x", from: set.devices[1]!.dev, session: "ab".repeat(16), n: 1 }, new Uint8Array(1));
    expect(await owed()).toBeGreaterThan(before);
  });
});

describe("a member's own way in", () => {
  const proof = async (room: string, d: Device, at = Date.now()) => ({ "Mesh-Member": `${d.dev}.${at}.${await sign(d, relayMemberMessage(HOST, room, d.dev, at))}` });
  it("a current member with its proof gets in when the shared unsigned slots are full; nothing else does", async () => {
    const set = await makeSet(["a", "b", "c"]);
    expect((await rosterRemove(set.conns[0]!, set.devices[2]!.dev)).h.op).toBe("ok");
    for (let i = 0; i < MAX_UNAUTH_SOCKETS; i++) await Conn.open(set.room, { headers: { "CF-Connecting-IP": `10.0.0.${i}` } });
    const from = { "CF-Connecting-IP": "10.1.0.1" };
    await expect(Conn.open(set.room, { headers: from })).rejects.toThrow("503");
    await expect(Conn.open(set.room, { headers: { ...from, ...(await proof(set.room, set.devices[2]!)) } })).rejects.toThrow("503");
    await expect(Conn.open(set.room, { headers: { ...from, ...(await proof(set.room, set.devices[1]!, Date.now() - DAY_MS)) } })).rejects.toThrow("503");
    await expect(Conn.open(set.room, { headers: { ...from, ...(await proof(set.room, await newDevice())) } })).rejects.toThrow("503");
    const back = await Conn.open(set.room, { headers: { ...from, ...(await proof(set.room, set.devices[1]!)) } });
    expect((await back.auth(set.devices[1]!)).h.r).toBe("ok");
  });
});
