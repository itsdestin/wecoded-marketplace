/// <reference types="vite/client" />
// What one set may cost: the disk each stored message is charged, how fast and how often a set may write, how many
// connections a device and an address may hold, and what the platform is told to log.
import { describe, expect, it } from "vitest";
import wranglerToml from "../wrangler.toml?raw";
import { ceilings, sweepBatch } from "../src/mesh/registry";
import {
  FRAME_OVERHEAD_BYTES, MAX_SOCKETS_PER_DEVICE, MAX_UNAUTH_PER_ADDRESS, MAX_UNAUTH_SOCKETS, SET_HOLDS_PER_DAY, SET_HOLD_BURST,
} from "../src/mesh/protocol";
import { Conn, bytesOf, holdHeader, inRoom, makeSet, newDevice, usageOf, type Device } from "./mesh-helpers";

const g = "chat:1";
const line = { line: true };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const from = (ip: string) => ({ headers: { "CF-Connecting-IP": ip } });
const hold = async (c: Conn, d: Device, n: number, group = g, extra: object = line, size = 1) =>
  (await c.call(holdHeader(d, group, n, undefined, extra) as any, bytesOf(size))).h;
const clock = (room: string, at: number) => inRoom(room, (r) => { r.now = () => at; });
/** Forget what setting the set up was charged (its device list is paid for like anything else). */
const unused = (room: string) => inRoom(room, (r: any) => { r.metaSet("day_paid", 0); r.metaSet("history_bytes", 0); r.unpaid = 0; });

/** Rows the room wrote while `fn` ran. */
async function rowsWritten(room: string, fn: () => Promise<unknown>): Promise<number> {
  let n = 0;
  await inRoom(room, (r: any) => {
    const exec = r.sql.exec.bind(r.sql);
    r.sql = { exec: (text: string, ...bind: unknown[]) => { const c = exec(text, ...bind); const all = c.toArray(); n += c.rowsWritten; return { rowsRead: c.rowsRead, toArray: () => all, [Symbol.iterator]: () => all[Symbol.iterator]() }; } };
  });
  await fn();
  return n;
}

describe("every stored message is charged what it takes on disk", () => {
  it("a one-byte message of any kind counts its overhead against the set", async () => {
    const { conns: [c], devices: [d] } = await makeSet(["a", "b"]);
    expect((await hold(c!, d!, 1)).op).toBe("stored");
    expect((await usageOf(c!)).bytes).toBe(1 + FRAME_OVERHEAD_BYTES);
    expect((await hold(c!, d!, 2, "roster", {})).op).toBe("stored");
    expect((await hold(c!, d!, 3, "other", {})).op).toBe("stored");
    expect((await usageOf(c!)).bytes).toBe(3 * (1 + FRAME_OVERHEAD_BYTES));
  });
  it("delivery and release give the whole charge back", async () => {
    const { conns: [a, b], devices: [d] } = await makeSet(["a", "b"]);
    const stored = await hold(a!, d!, 1);
    expect((await b!.call({ op: "received", g, through: stored.seq })).h.op).toBe("ok");
    expect((await usageOf(a!)).bytes).toBe(0);
  });
  it("the set's cap is reached by tiny messages", async () => {
    const { room, conns: [c], devices: [d] } = await makeSet(["a", "b"]);
    await unused(room);
    await inRoom(room, (r) => { r.limits.setCap = 10 * (1 + FRAME_OVERHEAD_BYTES); });
    // (a tenth of the ceiling stays reserved for the device list; nothing here may be released to make room)
    for (let n = 1; n <= 9; n++) expect((await hold(c!, d!, n, `other:${n}`, {})).op).toBe("stored");
    expect((await hold(c!, d!, 10, "other:10", {})).why).toBe("set");
  });
  // The charge is only honest while the disk used stays near it, whatever size a writer picks.
  for (const size of [1, 700, 1003, 1500, 3000, 9000]) {
    it(`a ${size}-byte message takes at most 1.7 times its charge on disk`, async () => {
      const { room } = await makeSet(["a"]);
      const per = await inRoom(room, (r: any) => {
        const sql = r.state.storage.sql;
        const before = sql.databaseSize;
        for (let i = 0; i < 500; i++) sql.exec("INSERT INTO frames(g,seq,sz,b,w,t) VALUES(?,?,?,?,?,?)", "g".repeat(100), i + 1, size, new Uint8Array(size), "a".repeat(32), Date.now());
        return (sql.databaseSize - before) / 500;
      });
      expect(per).toBeLessThan(1.7 * (size + FRAME_OVERHEAD_BYTES));
    });
  }
});

describe("one write allowance for the whole set", () => {
  it("is shared by its connections", async () => {
    const { room, conns: [a, b], devices: [da, db] } = await makeSet(["a", "b"]);
    await clock(room, Date.now());
    await unused(room);
    await inRoom(room, (r) => { r.limits.holdBurst = 10; });
    for (let n = 1; n <= 6; n++) expect((await hold(a!, da!, n)).op).toBe("stored");
    for (let n = 1; n <= 4; n++) expect((await hold(b!, db!, n)).op).toBe("stored");
    expect(await hold(b!, db!, 5)).toMatchObject({ op: "over-limit", why: "rate" });
  });
  // the daily amount is the only limit: many devices copying at once are not held to a speed
  it("has no speed limit of its own", async () => {
    const { room, conns, devices } = await makeSet(["a", "b", "c", "d"]);
    await clock(room, Date.now());
    for (let i = 0; i < 4; i++) for (let n = 1; n <= 90; n++) expect((await hold(conns[i]!, devices[i]!, n, `chat:${i}`)).op).toBe("stored");
  }, 30_000);
  it("a day's worth used up slows the set to the refill rate, and nothing is refused for good", async () => {
    const { room, conns: [c], devices: [d] } = await makeSet(["a", "b"]);
    const t = Date.now();
    await clock(room, t);
    await unused(room);
    await inRoom(room, (r) => { r.limits.holdBurst = 5; r.limits.holdsPerDay = 86_400; });
    for (let n = 1; n <= 5; n++) expect((await hold(c!, d!, n)).op).toBe("stored");
    expect((await hold(c!, d!, 6)).why).toBe("rate");
    // kept in storage: a room that naps does not start the day again
    await inRoom(room, (r: any) => { r.readRows = 0; });
    expect((await hold(c!, d!, 6)).why).toBe("rate");
    await clock(room, t + 1001);
    expect((await hold(c!, d!, 6)).op).toBe("stored");
  });
  it("a repeat or a refused hold uses none of it", async () => {
    const { room, conns: [c], devices: [d] } = await makeSet(["a", "b"]);
    await clock(room, Date.now());
    await unused(room);
    await inRoom(room, (r) => { r.limits.holdBurst = 2; });
    expect((await hold(c!, d!, 1)).op).toBe("stored");
    for (let i = 0; i < 5; i++) expect((await hold(c!, d!, 1)).op).toBe("duplicate");
    for (let i = 0; i < 5; i++) expect((await hold(c!, d!, 2, "roster", line)).op).toBe("refused");
    expect((await hold(c!, d!, 2)).op).toBe("stored");
  });
  it("an acknowledgement that says nothing new writes nothing", async () => {
    const { room, conns: [a, b], devices: [d] } = await makeSet(["a", "b", "c"]);
    const stored = await hold(a!, d!, 1);
    await b!.call({ op: "received", g, through: stored.seq });
    const rows = await rowsWritten(room, async () => { for (let i = 0; i < 5; i++) expect((await b!.call({ op: "received", g, through: stored.seq })).h.op).toBe("ok"); });
    expect(rows).toBe(0);
  });
  it("flipping the holding switch draws on it too", async () => {
    const { room, conns: [c] } = await makeSet(["a", "b"]);
    await clock(room, Date.now());
    await unused(room);
    await inRoom(room, (r) => { r.limits.holdBurst = 2; });
    expect((await c!.call({ op: "holding", on: false })).h.op).toBe("ok");
    expect((await c!.call({ op: "holding", on: true })).h.op).toBe("ok");
    expect((await c!.call({ op: "holding", on: false })).h).toMatchObject({ op: "over-limit", why: "rate" });
    expect((await c!.call({ op: "holding", on: true })).h.op).toBe("ok"); // already on: nothing to write
  });
  it("leaves room for a first copy: the day's allowance is far above one", () => {
    expect(SET_HOLD_BURST).toBeGreaterThanOrEqual(200_000);
    expect(SET_HOLDS_PER_DAY).toBeGreaterThanOrEqual(100_000);
  });
});

/** `n` stored messages from `w` in `g`, put straight into the database. */
const fill = (room: string, group: string, w: string, n: number, isLine: number) => inRoom(room, (r: any) => {
  const sql = r.state.storage.sql;
  for (let i = 1; i <= n; i++) sql.exec("INSERT INTO frames(g,seq,sz,b,w,t,line) VALUES(?,?,1,x'00',?,?,?)", group, i, w, Date.now(), isLine);
  sql.exec("INSERT INTO groups VALUES(?,?,?,0,0,0,?)", group, n + 1, n, isLine);
  sql.exec("INSERT INTO meta(k,v) VALUES('total_bytes',?) ON CONFLICT(k) DO UPDATE SET v=v+excluded.v", n);
});
/** Rows the room read while `fn` ran. */
async function rowsRead(room: string, fn: () => Promise<unknown>): Promise<number> {
  const cursors: any[] = [];
  await inRoom(room, (r: any) => {
    const exec = r.sql.__real ?? r.sql.exec.bind(r.sql);
    r.sql = { __real: exec, exec: (t: string, ...b: unknown[]) => { const c = exec(t, ...b); cursors.push(c); return c; } };
  });
  await fn();
  return inRoom(room, () => cursors.reduce((n, c) => n + c.rowsRead, 0));
}

describe("honest requests do not read everything that is stored", () => {
  const N = 3000;
  it("a fetch with nothing from anyone else", async () => {
    const { room, conns: [a], devices: [d] } = await makeSet(["a", "b", "c"]);
    await fill(room, g, d!.dev, N, 1);
    const rows = await rowsRead(room, async () => expect((await a!.call({ op: "fetch-after", g, seq: 0 })).h).toMatchObject({ op: "frames-end", more: false }));
    expect(rows).toBeLessThan(50);
  });
  it("an acknowledgement moving on by one", async () => {
    const { room, conns: [, b], devices: [d] } = await makeSet(["a", "b", "c"]);
    await fill(room, g, d!.dev, N, 1);
    await b!.call({ op: "received", g, through: 1 });
    const rows = await rowsRead(room, () => b!.call({ op: "received", g, through: 2 }));
    expect(rows).toBeLessThan(50);
  });
  it("a new chat, and a message refused because its writer is at its quota: the writer's chat lines are not read", async () => {
    const { room, conns: [a], devices: [d] } = await makeSet(["a", "b"]);
    await fill(room, g, d!.dev, N, 1);
    await fill(room, "other:x", d!.dev, 100, 0);
    await inRoom(room, (r) => { r.limits.otherWriterFrames = 100; });
    expect(await rowsRead(room, async () => expect((await hold(a!, d!, 1, "chat:new")).op).toBe("stored"))).toBeLessThan(50);
    expect(await rowsRead(room, async () => expect((await hold(a!, d!, 2, "other:y", {})).why).toBe("writer"))).toBeLessThan(500);
  });
  it("taking back one's own files reads only those, whatever else the group holds", async () => {
    const { room, conns: [a], devices: [, other] } = await makeSet(["a", "b"]);
    await fill(room, "f:1", other!.dev, N, 2);
    expect(await rowsRead(room, async () => expect((await a!.call({ op: "drop", g: "f:1", before: N + 1 })).h.op).toBe("ok"))).toBeLessThan(50);
  });
  it("frames from other writers are still found among the asker's own", async () => {
    const { conns: [a, b], devices: [da, db] } = await makeSet(["a", "b"]);
    await hold(a!, da!, 1); await hold(b!, db!, 1); await hold(a!, da!, 2); await hold(b!, db!, 2); await hold(a!, da!, 3);
    const got = await a!.frames((a!.send({ op: "fetch-after", g, seq: 2, id: "f" }), "f"));
    expect(got.filter((m) => m.h.op === "frame").map((m) => m.h.seq)).toEqual([4]);
    expect(got.at(-1)!.h).toMatchObject({ op: "frames-end", last: 4, more: false });
  });
});

describe("reading is charged to the same allowance", () => {
  const N = 3000;
  const set = async () => {
    const made = await makeSet(["a", "b"]);
    await clock(made.room, Date.now());
    await fill(made.room, g, made.devices[0]!.dev, N, 0);
    await unused(made.room);
    await inRoom(made.room, (r) => { r.limits.holdBurst = 3; r.limits.rowsPerUnit = 1000; });
    return made;
  };
  // (a refused store reads the writer's own quota rows)
  it("refused stores use it up, and then a fetch is refused too; an acknowledgement is still taken and still frees space", async () => {
    const { room, conns: [a, b], devices: [d] } = await set();
    await inRoom(room, (r) => { r.limits.otherWriterFrames = 10; });
    for (let n = 1; n <= 3; n++) await hold(a!, d!, n, "other:y", {});
    expect(await hold(a!, d!, 9, "chat:new")).toMatchObject({ op: "over-limit", why: "rate" });
    expect((await b!.call({ op: "fetch-after", g, seq: 0 })).h).toMatchObject({ op: "over-limit", why: "rate" });
    expect((await b!.call({ op: "received", g, through: N })).h.op).toBe("ok");
    expect((await usageOf(b!)).bytes).toBe(0);
  });
  // clean-ups and acknowledgements are charged after the fact, so the total owed needs a ceiling of its own
  it("what a set owes has a ceiling: the full allowance and one large request", async () => {
    const { room, conns: [c], devices: [d] } = await makeSet(["a", "b"]);
    const t = Date.now();
    await clock(room, t);
    await unused(room);
    await inRoom(room, (r: any) => { r.limits.holdBurst = 3; r.limits.holdsPerDay = 86_400; r.spend(1000); });
    expect((await hold(c!, d!, 1)).why).toBe("rate");
    await clock(room, t + 8001);
    expect((await hold(c!, d!, 1)).why).toBe("rate");
    await clock(room, t + 9001);
    expect((await hold(c!, d!, 1)).op).toBe("stored");
  });
  it("a request that costs more than what was left is still paid for in full", async () => {
    const { room, conns: [c], devices: [d] } = await makeSet(["a", "b"]);
    const t = Date.now();
    await clock(room, t);
    await unused(room);
    await inRoom(room, (r: any) => { r.limits.holdBurst = 3; r.limits.holdsPerDay = 86_400; r.spend(2); r.spend(8); });
    await clock(room, t + 7001);
    expect((await hold(c!, d!, 1)).why).toBe("rate");
    await clock(room, t + 8001);
    expect((await hold(c!, d!, 1)).op).toBe("stored");
  });
  it("a device signing in with nothing left is not rung", async () => {
    const { room, devices: [, db], conns: [, b] } = await set();
    await b!.call({ op: "received", g, through: 1 });
    await inRoom(room, (r: any) => { r.spend(10); });
    const rows = await rowsRead(room, async () => { const again = await Conn.open(room); expect((await again.auth(db!)).h.r).toBe("ok"); });
    expect(rows).toBeLessThan(100);
  });
});

describe("the clean-up's expiry checks", () => {
  // the clean-up also runs for every connection that opens and never signs in
  it("run at most once an hour, and still on the hour after", async () => {
    const { room, devices: [d] } = await makeSet(["a", "b"]);
    const t = Date.now();
    await clock(room, t);
    await fill(room, "other:x", d!.dev, 3000, 0);
    const run = () => inRoom(room, (r: any) => r.alarm());
    await run();
    expect(await rowsRead(room, async () => { await run(); await run(); })).toBeLessThan(500);
    await clock(room, t + 3_600_001);
    expect(await rowsRead(room, run)).toBeGreaterThan(3000);
  });
});

describe("connections per device", () => {
  it("a device's newest connections are kept and its oldest closed", async () => {
    const { room, devices: [, b], conns: [first, second] } = await makeSet(["a", "b"]);
    const t = Date.now();
    const more: Conn[] = [second!];
    for (let i = 1; i <= MAX_SOCKETS_PER_DEVICE; i++) {
      await clock(room, t + i * 1000);
      const c = await Conn.open(room);
      expect((await c.auth(b!)).h.r).toBe("ok");
      more.push(c);
    }
    expect((await second!.waitClosed()).code).toBe(4009);
    for (const c of more.slice(1)) expect((await c.call({ op: "presence" })).h.op).toBe("presence-result");
    expect((await first!.call({ op: "presence" })).h.devices).toContain(b!.dev);
  });
});

describe("connections that have not signed in", () => {
  it("one address holds only a couple; another is still admitted", async () => {
    const d = await newDevice();
    await clock(d.room, Date.now());
    for (let i = 0; i < MAX_UNAUTH_PER_ADDRESS; i++) await Conn.open(d.room, from("203.0.113.7"));
    await expect(Conn.open(d.room, from("203.0.113.7"))).rejects.toThrow(/503/);
    const other = await Conn.open(d.room, from("198.51.100.4"));
    expect((await other.auth(d, { firstDevice: true })).h.r).toBe("ok");
  });
  it("an address at its limit gets in by dropping its own oldest, once that one has had its chance", async () => {
    const d = await newDevice();
    const t = Date.now();
    await clock(d.room, t);
    const elsewhere = await Conn.open(d.room, from("198.51.100.4"));
    await clock(d.room, t + 1);
    const mine: Conn[] = [];
    for (let i = 0; i < MAX_UNAUTH_PER_ADDRESS; i++) mine.push(await Conn.open(d.room, from("203.0.113.7")));
    await clock(d.room, t + 5000);
    await Conn.open(d.room, from("203.0.113.7"));
    expect((await Promise.race(mine.map((c) => c.closed))).code).toBe(4009);
    expect(elsewhere.closeInfo).toBeNull();
  });
  it("an IPv6 /64 counts as one address", async () => {
    const d = await newDevice();
    await clock(d.room, Date.now());
    for (let i = 1; i <= MAX_UNAUTH_PER_ADDRESS; i++) await Conn.open(d.room, from(`2001:db8:1:2::${i}`));
    await expect(Conn.open(d.room, from("2001:db8:1:2::ff"))).rejects.toThrow(/503/);
  });
  it("all together stay under one ceiling", async () => {
    const d = await newDevice();
    await clock(d.room, Date.now());
    for (let i = 0; i < MAX_UNAUTH_SOCKETS; i++) await Conn.open(d.room, from(`10.1.${i}.1`));
    await expect(Conn.open(d.room, from("10.2.0.1"))).rejects.toThrow(/503/);
  });
  // A power cut: every device of a household redials at once, from one address, and each backs off as the app does.
  it("sixteen devices behind one address all get back in", async () => {
    const names = Array.from({ length: 16 }, (_, i) => `d${i}`);
    const { room, devices, conns } = await makeSet(names);
    for (const c of conns) c.ws.close(1000, "power cut");
    await sleep(50);
    let refused = 0;
    const back = await Promise.all(devices.map(async (d) => {
      for (let attempt = 0; attempt < 12; attempt++) {
        try {
          const c = await Conn.open(room, from("203.0.113.7"));
          await sleep(20); // a slow home link: the answer to the challenge takes a moment
          return (await c.auth(d)).h.r;
        } catch (e) {
          if (!/503/.test(String(e))) throw e;
          refused++;
          const half = Math.min(1000, 20 * 2 ** attempt) / 2;
          await sleep(half + Math.random() * half);
        }
      }
      return "gave up";
    }));
    expect(back).toEqual(names.map(() => "ok"));
    expect(refused).toBeGreaterThan(0); // the limit did act, or this proves nothing
  }, 30_000);
});

describe("cleaning up keeps pace with creation", () => {
  it("the sweep asks about at least as many rooms an hour as can be created", () => {
    expect(sweepBatch({})).toBeGreaterThanOrEqual(ceilings({}).perHour);
    expect(sweepBatch({ MESH_MAX_CREATES_PER_HOUR: "500" })).toBeGreaterThanOrEqual(500);
    expect(sweepBatch({ MESH_MAX_CREATES_PER_HOUR: "0" })).toBeGreaterThanOrEqual(120);
  });
});

describe("what the platform logs", () => {
  it("keeps no per-request record (it would hold a caller's address beside a room id)", () => {
    expect(wranglerToml).toMatch(/\[observability\.logs\]\s*\ninvocation_logs = false/);
  });
});
