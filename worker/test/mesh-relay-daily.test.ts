// What the public relay lets all sets together write and keep in a day, who is cut off first, and what always gets through.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Conn, HOST, makeSet, newDevice, rosterRemove, rosterRename, sign, type Device } from "./mesh-helpers";
import { relayMemberMessage } from "../src/mesh/auth";
import { meshHourly } from "../src/mesh/hourly";
import { bytesPastHalf, markErased, registerRoom, setReservation, takeWrites, writesPastHalf } from "../src/mesh/registry";
import { DAY_MS, MAX_UNAUTH_SOCKETS, SPARE_HOLDS_PER_REMOVAL, SPARE_ROWS_PER_SET, YOUNG_SET_MS } from "../src/mesh/protocol";

const today = () => Math.floor(Date.now() / DAY_MS);
const stubOf = (room: string) => env.MESH_RELAY!.get(env.MESH_RELAY!.idFromName(room));
const inRoom = <T>(room: string, fn: (r: any) => T | Promise<T>): Promise<T> => runInDurableObject(stubOf(room) as any, fn as any) as Promise<T>;
const written = async (k: string) => (await env.DB.prepare("SELECT rows FROM mesh_writes WHERE day=? AND k=?").bind(today(), k).first<{ rows: number }>())?.rows ?? 0;
const listed = (room: string, bucket: number, createdAt = 0, paired = 1) => env.DB.prepare("INSERT INTO mesh_rooms(room, created_at, last_seen, connected, paired, bytes, bucket) VALUES(?, ?, 0, 1, ?, 0, ?)").bind(room, createdAt, paired, bucket).run();
/** The room as the public relay sees it, with a ceiling of `ceiling` rows a day. */
const publicRoom = (room: string, ceiling: number, old = false) => inRoom(room, (r) => {
  r.mode = "open";
  r.env = { ...r.env, MESH_MAX_WRITES_PER_DAY: String(ceiling), MESH_MAX_BYTES: String(1 << 30) };
  r.metaSet("day_paid", 0);
  if (old) r.metaSet("born", Date.now() - YOUNG_SET_MS - 1000);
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

beforeEach(async () => { await env.DB.batch([env.DB.prepare("DELETE FROM mesh_writes"), env.DB.prepare("DELETE FROM mesh_rooms")]); });

describe("the parts of the day", () => {
  it("do not borrow from each other, and one network bucket takes a quarter of a part at most", async () => {
    const take = (room: string, pot: "main" | "young" | "spare", rows: number) => takeWrites(env, today(), room, pot, rows, 1000);
    for (const [room, bucket] of [["a", 1], ["b", 1], ["c", 2], ["d", 3], ["e", 4], ["f", 5]] as const) await listed(room, bucket);
    expect(await take("a", "main", 175)).toBe(true);           // a quarter of the main part (700)
    expect(await take("b", "main", 1)).toBe(false);            // the same bucket
    for (const room of ["c", "d", "e"]) expect(await take(room, "main", 175)).toBe(true);
    expect(await take("f", "main", 1)).toBe(false);            // the part is used up
    expect(await take("b", "young", 50)).toBe(true);           // the other parts are untouched
    expect(await take("f", "spare", 25)).toBe(true);
    expect([await written("main"), await written("young"), await written("spare")]).toEqual([700, 50, 25]);
  });
  it("storage: young sets have their own part, and one bucket a quarter of a part", async () => {
    const now = Date.now();
    await listed("y1", 1, now); await listed("y2", 1, now); await listed("y3", 2, now); await listed("o1", 3, 0);
    const want = (room: string, n: number) => setReservation(env, room, n, 1000, { now });
    expect(await want("y1", 50)).toBe("ok");                   // a quarter of the young part (200)
    expect(await want("y2", 1)).toBe("full");
    expect(await want("y3", 50)).toBe("ok");
    expect(await want("o1", 200)).toBe("ok");                  // a quarter of the others' 800
    expect(await want("o1", 201)).toBe("full");
  });
  it("storage: what was kept while young still counts when the set grows old", async () => {
    const day = DAY_MS, start = Date.now();
    const later = start + YOUNG_SET_MS + day;
    await listed("y1", 1, start); await listed("y2", 1, later); await listed("o1", 2, 0); await listed("o2", 3, 0); await listed("o3", 4, 0); await listed("o4", 5, 0);
    expect(await setReservation(env, "y1", 50, 1000, { now: start })).toBe("ok");
    expect(await setReservation(env, "y2", 50, 1000, { now: later })).toBe("ok");
    await env.DB.prepare("UPDATE mesh_rooms SET created_at = 0 WHERE room = 'y2'").run(); // both old: one bucket, 100
    await listed("y3", 1, later);
    expect(await setReservation(env, "y3", 101, 1000, { now: later })).toBe("full");      // over its quarter of the main part (200)
    for (const room of ["o1", "o2", "o3", "o4"]) expect(await setReservation(env, room, 200, 1000, { now: later })).toBe(room === "o4" ? "full" : "ok");
    expect(await setReservation(env, "o4", 101, 1000, { now: later })).toBe("full");      // over the main part (800)
    await env.DB.prepare("UPDATE mesh_rooms SET bytes = 300 WHERE room = 'o4'").run();    // the whole budget is used
    expect(await setReservation(env, "y3", 1, 1000, { now: later })).toBe("full");
  });
  it("a new set is stored as young however it got there, and its bucket is a small number", async () => {
    expect(await registerRoom(env, "r".repeat(64), Date.now(), "hash", 4095)).toBe("created");
    expect(await env.DB.prepare("SELECT bucket, paired FROM mesh_rooms").first()).toEqual({ bucket: 4095, paired: 0 });
  });
  it("a new set is cut off before a set people already use", async () => {
    const fresh = await makeSet(["a", "b"]);
    await publicRoom(fresh.room, 3000);
    const stored = await untilRefused(holder(fresh.conns[0]!, fresh.devices[0]!));
    expect(stored).toBeGreaterThan(40);
    expect(await written("young")).toBeLessThanOrEqual(600);
    expect(await written("spare")).toBeGreaterThanOrEqual(SPARE_ROWS_PER_SET); // and still got its small amount

    const old = await makeSet(["a", "b"]);
    await publicRoom(old.room, 3000, true);
    expect(await untilRefused(holder(old.conns[0]!, old.devices[0]!))).toBeGreaterThan(stored);
    expect(await written("main")).toBeGreaterThan(1000);
  }, 60_000);
  it("keeps counting when the room is evicted between messages", async () => {
    const set = await makeSet(["a", "b"]);
    await publicRoom(set.room, 1_000_000);
    const hold = holder(set.conns[0]!, set.devices[0]!);
    for (let i = 0; i < 40; i++) {
      expect((await hold()).op).toBe("stored");
      await evictDurableObject(stubOf(set.room) as any);
      await inRoom(set.room, (r) => { r.mode = "open"; });
    }
    const s = await inRoom(set.room, (r) => r.dayState());
    expect(s.drawn - s.left).toBeGreaterThan(200);
  }, 60_000);
});

describe("removing a device with everything used up", () => {
  it("goes through, and each member left may carry it on, to a limit of its own", async () => {
    const set = await makeSet(["a", "b", "c"]);
    await publicRoom(set.room, 1000, true);
    const [a, b] = [holder(set.conns[0]!, set.devices[0]!), holder(set.conns[1]!, set.devices[1]!)];
    await untilRefused(a);                                                   // the relay's day
    await inRoom(set.room, (r) => { r.limits.holdBurst = 1; r.spend(50); });  // and the set's own allowance
    expect((await rosterRename(set.conns[0]!)).h).toMatchObject({ op: "refused", reason: "roster-rate-limited" });
    expect(await a("roster", false)).toMatchObject({ op: "over-limit", why: "rate" });
    expect((await rosterRemove(set.conns[0]!, set.devices[2]!.dev)).h.op).toBe("ok");
    expect((await b("roster", false)).op).toBe("stored");
    let n = 1000;
    const carry = () => set.conns[0]!.call({ op: "hold", g: "roster", from: set.devices[0]!.dev, session: "cd".repeat(16), n: ++n }, new Uint8Array(10)).then((m) => m.h.op);
    for (let i = 0; i < SPARE_HOLDS_PER_REMOVAL; i++) expect(await carry()).toBe("stored");
    expect(await carry()).toBe("over-limit");
  }, 60_000);
});

describe("a refusal", () => {
  it("is still charged for what it read, a whole unit at a time", async () => {
    const set = await makeSet(["a", "b"]);
    await publicRoom(set.room, 100_000, true);
    await inRoom(set.room, (r) => { r.limits.rowsPerUnit = 20; });
    const paid = () => inRoom(set.room, (r) => r.metaNum("day_paid") as number);
    const hold = () => set.conns[0]!.call({ op: "hold", g: "x", from: set.devices[1]!.dev, session: "ab".repeat(16), n: 1 }, new Uint8Array(1));
    const before = await paid();
    for (let i = 0; i < 40; i++) expect((await hold()).h.op).toBe("refused");
    expect(await paid()).toBeGreaterThan(before);
  });
  it("writes nothing, of whatever kind, with a portion in hand or with nothing left", async () => {
    const set = await makeSet(["a", "b"]);
    await publicRoom(set.room, 100_000, true);
    const [c, d, other] = [set.conns[0]!, set.devices[0]!, set.devices[1]!];
    const hold = (extra: object = {}) => c.call({ op: "hold", g: "chat:1", from: d.dev, session: "ab".repeat(16), n: 5000, ...extra }, new Uint8Array(10));
    expect((await hold()).h.op).toBe("stored");                      // a portion is in hand
    await inRoom(set.room, (r) => { r.__rows = 0; const real = r.wrote.bind(r); r.wrote = (n: number) => { r.__rows += n; real(n); }; });
    const all = async () => {
      const answers = [
        await hold({ from: other.dev }), await hold({ n: "x" }), await hold({ g: "" }),
        await c.call({ op: "fetch-after", g: "x", seq: -1 }), await c.call({ op: "received", g: "x", seq: -1 }), await c.call({ op: "drop", g: "x" }),
        await c.call({ op: "holding", on: "maybe" }), await c.call({ op: "pass", g: "x", to: "zz" }, new Uint8Array(1)), await c.call({ op: "no-such-thing" }),
        await c.call({ op: "meet-open", m: "zz" }),
        await c.call({ op: "roster-put", kind: "rename", signer: d.dev, target: d.dev, entry: "00".repeat(32), seen: [], at: 1, sig: "00".repeat(64) }),
      ];
      for (const x of answers) expect(["refused", "over-limit", "error"]).toContain(x.h.op);
    };
    const rows = () => inRoom(set.room, (r) => r.__rows as number);
    await all();
    expect(await rows()).toBe(0);
    await inRoom(set.room, (r) => { r.limits.holdBurst = 1; r.spend(50); r.unpaid = r.dayWrites = r.__rows = 0; });
    for (let i = 0; i < 30; i++) expect((await hold({ n: 6000 + i })).h).toMatchObject({ op: "over-limit", why: "rate" });
    expect((await rosterRename(c)).h.op).toBe("refused");
    await all();
    expect(await rows()).toBe(0);
  });
  it("writes nothing once the relay's day has nothing more for the set, reads included", async () => {
    const set = await makeSet(["a", "b"]);
    await publicRoom(set.room, 1000, true);
    const hold = holder(set.conns[0]!, set.devices[0]!);
    await untilRefused(hold);
    await hold();
    const state = () => inRoom(set.room, (r) => [r.dayState(), r.metaNum("day_paid")]);
    const [before, all] = [await state(), await written("main")];
    for (let i = 0; i < 40; i++) expect((await hold()).op).toBe("over-limit");
    for (let i = 0; i < 40; i++) await set.conns[0]!.call({ op: "fetch-after", g: "chat:1", seq: 0 });
    expect(await state()).toEqual(before);
    expect(await written("main")).toBe(all);
  }, 60_000);
});

describe("the warnings", () => {
  const open = (extra: object = {}) => ({ ...env, MESH_RELAY_ENABLED: "1", MESH_RELAY_MODE: "open", MESH_MAX_WRITES_PER_DAY: "1000", ...extra }) as any;
  const keys = async (e: any) => (await meshHourly(e, Date.now())).map((a) => a.key);
  it.each([["young", 100], ["main", 350], ["spare", 50]] as const)("half of the %s part", async (pot, half) => {
    await listed("a", -1);
    await takeWrites(env, today(), "a", pot, half - 1, 1000);
    expect(await keys(open())).not.toContain("mesh-writes-half");
    await takeWrites(env, today(), "a", pot, 1, 1000);
    expect(await keys(open())).toContain("mesh-writes-half");
  });
  it("half of one bucket's share, long before any part is half used", async () => {
    await listed("a", 9);
    await takeWrites(env, today(), "a", "main", 90, 1000);
    expect((await writesPastHalf(env, today(), 1000)).map((x) => x.k)).toEqual(["main:9"]);
  });
  it("half of a storage limit", async () => {
    const now = Date.now();
    await listed("a", 9, now);
    expect(await bytesPastHalf(env, now, 1000)).toBe(false);
    await setReservation(env, "a", 25, 1000, { now });
    expect(await bytesPastHalf(env, now, 1000)).toBe(true);
  });
});

describe("what one set is charged", () => {
  it("device-list history is charged to the set, and a rename with no allowance left is refused", async () => {
    const set = await makeSet(["a", "b"]);
    const stored = () => inRoom(set.room, (r) => r.metaNum("history_bytes") as number);
    const before = await stored();
    expect((await rosterRename(set.conns[0]!)).h.op).toBe("ok");
    expect(await stored()).toBeGreaterThan(before);
    await inRoom(set.room, (r) => { r.limits.holdBurst = 1; r.spend(5); });
    expect((await rosterRename(set.conns[0]!)).h).toMatchObject({ op: "refused", reason: "roster-rate-limited" });
  });
  it("an erased set leaves the list and gets its marker in one step", async () => {
    await listed("gone", 1);
    await markErased(env, "gone");
    expect(await env.DB.prepare("SELECT 1 FROM mesh_rooms WHERE room='gone'").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 AS x FROM mesh_erased WHERE room='gone'").first()).toEqual({ x: 1 });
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
