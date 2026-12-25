import { describe, it, expect } from "vitest";
import { Conn, makeSet, inRoom } from "./mesh-helpers";
import { SILENT_SOCKET_MS } from "../src/mesh/protocol";

// A frozen or sleeping computer keeps its connection open while the platform answers its pings' side; the room must stop calling it "on".

/** Move the room's clock forward. */
const later = (room: string, ms: number) => inRoom(room, (r) => { const at = Date.now() + ms; r.now = () => at; });
const who = async (c: Conn) => (await c.call({ op: "presence" })).h.devices as string[];
const changes = (c: Conn) => c.inbox.filter((m) => m.h.op === "presence-change").map((m) => `${m.h.device}:${m.h.state}`);
/** The asker sends a real message first, so only the other device is silent when the clock moves. */
const settle = () => new Promise((r) => setTimeout(r, 30));

describe("a silent device", () => {
  it("still counts as on just under the limit", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await later(room, SILENT_SOCKET_MS - 5_000);
    expect((await who(conns[0]!)).sort()).toEqual(devices.map((d) => d.dev).sort());
  });

  it("is left out, announced off and closed once it is past the limit and somebody asks", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await later(room, SILENT_SOCKET_MS + 5_000);
    expect(await who(conns[0]!)).toEqual([devices[0]!.dev]);
    await settle();
    expect(changes(conns[0]!)).toContain(`${devices[1]!.dev}:off`);
    expect((await conns[1]!.waitClosed()).code).toBe(1001);
    expect(changes(conns[0]!).filter((x) => x.endsWith(":off"))).toHaveLength(1);
  });

  it("is never dropped while its pings keep arriving, however long ago it last sent a message", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    // Everyone's last real message is made old; b then pings (answered by the platform, not by the room).
    await inRoom(room, (r: any) => { for (const ws of r.state.getWebSockets()) ws.serializeAttachment({ ...ws.deserializeAttachment(), seen: Date.now() - 10 * SILENT_SOCKET_MS, issuedAt: 0 }); });
    conns[1]!.ws.send("ping");
    await conns[1]!.waitFor("text");
    expect((await who(conns[0]!)).sort()).toEqual(devices.map((d) => d.dev).sort());
  });

  it("signs in again at once and is announced on", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await later(room, SILENT_SOCKET_MS + 5_000);
    await who(conns[0]!);
    const again = await Conn.open(room);
    expect((await again.auth(devices[1]!)).h.r).toBe("ok");
    expect((await who(conns[0]!)).sort()).toEqual(devices.map((d) => d.dev).sort());
    await settle();
    expect(changes(conns[0]!).filter((x) => x.startsWith(devices[1]!.dev)).slice(-1)).toEqual([`${devices[1]!.dev}:on`]);
  });

  it("counts as last here when it was last heard, not when it was dropped", async () => {
    const { room, conns } = await makeSet(["a", "b"]);
    const day = 86_400_000;
    const before = Date.now();
    await inRoom(room, (r: any) => r.metaSet("last_connect", before - 2 * day));
    await later(room, 30 * day);
    await who(conns[0]!);
    const last = await inRoom(room, (r: any) => r.metaNum("last_connect") as number);
    expect(last).toBeGreaterThan(before - day);
    expect(last).toBeLessThan(before + day);
  });

  it("is judged when another device signs in, without anyone asking", async () => {
    const { room, devices, conns } = await makeSet(["a", "b"]);
    await later(room, SILENT_SOCKET_MS + 5_000);
    const third = await Conn.open(room);
    await third.auth(devices[0]!);
    expect((await conns[1]!.waitClosed()).code).toBe(1001);
  });
});
