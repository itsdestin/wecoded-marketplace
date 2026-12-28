import { env, runInDurableObject } from "cloudflare:test";
import { describe, it, expect, afterEach } from "vitest";
import { Conn, bytesOf, holdHeader, makeSet, stubFor, usageOf } from "./mesh-helpers";
import { MeshRelayRoom } from "../src/mesh/relay-room";
import { SCHEMA_STEPS, upgradeTables, type Step } from "../src/mesh/schema";

// A later server changes a room's tables: rooms that already exist must be brought up to date, not broken.

const shipped = SCHEMA_STEPS.length;
afterEach(() => { SCHEMA_STEPS.length = shipped; });

/** A newer server's start on this room's storage: a fresh object, waited for. */
const start = (room: string, fn: (state: DurableObjectState) => unknown) =>
  (runInDurableObject as any)(stubFor(room), async (_old: unknown, state: DurableObjectState) => {
    new MeshRelayRoom(state, env as any);
    await state.blockConcurrencyWhile(async () => {});
    return fn(state);
  });
/** The same upgrade run by hand: a failure inside a real start resets the object, which a test cannot watch. */
const upgrade = (state: DurableObjectState) => upgradeTables(state.storage, (text, ...bind) => state.storage.sql.exec(text, ...(bind as any[])).toArray());
const version = (state: DurableObjectState) => Number(state.storage.sql.exec(`SELECT v FROM meta WHERE k='schema'`).one().v);
const columns = (state: DurableObjectState) => state.storage.sql.exec(`SELECT name FROM pragma_table_info('frames')`).toArray().map((r) => r.name);
const addColumn: Step = (q) => { q(`ALTER TABLE frames ADD COLUMN extra INTEGER NOT NULL DEFAULT 0`); };

async function roomWithData() {
  const set = await makeSet(["a", "b"]);
  await set.conns[0]!.call(holdHeader(set.devices[0]!, "chat:1", 1, undefined, { line: true }) as any, new TextEncoder().encode("first"));
  return set;
}
async function stillServes(set: Awaited<ReturnType<typeof roomWithData>>) {
  const [a, b] = set.conns as [Conn, Conn];
  const got = await b.call({ op: "fetch-after", g: "chat:1", seq: 0 });
  expect(new TextDecoder().decode(got.payload)).toBe("first");
  expect((await a.call(holdHeader(set.devices[0]!, "chat:1", 2, undefined, { line: true }) as any, bytesOf(5))).h).toMatchObject({ op: "stored", seq: 2 });
  expect(await usageOf(b)).toMatchObject({ paired: true });
}

describe("a room's tables are brought up to date when a newer server meets it", () => {
  it("runs the missing steps once, keeps what the room holds and serves", async () => {
    const set = await roomWithData();
    SCHEMA_STEPS.push(addColumn);
    for (let i = 0; i < 2; i++) { // the second start must not run the step again (adding the column twice throws)
      await start(set.room, (state) => {
        expect(version(state)).toBe(shipped + 1);
        expect(columns(state)).toContain("extra");
        expect(() => upgrade(state)).not.toThrow();
      });
    }
    await stillServes(set);
  });

  it("changes nothing when a step fails part way, and does it on a later start", async () => {
    const set = await roomWithData();
    SCHEMA_STEPS.push(addColumn, () => { throw new Error("broken off"); });
    await (runInDurableObject as any)(stubFor(set.room), (_old: unknown, state: DurableObjectState) => {
      expect(() => upgrade(state)).toThrow("broken off");
      expect(version(state)).toBe(shipped);
      expect(columns(state)).not.toContain("extra");
    });
    SCHEMA_STEPS.length = shipped + 1;
    await start(set.room, (state) => { expect(version(state)).toBe(shipped + 1); });
    await stillServes(set);
  });

  it("leaves a newer room as it is after a rollback, and serves it", async () => {
    const set = await roomWithData();
    SCHEMA_STEPS.push(addColumn);
    await start(set.room, () => {});
    SCHEMA_STEPS.length = shipped;
    await start(set.room, (state) => {
      expect(version(state)).toBe(shipped + 1);
      expect(columns(state)).toContain("extra");
    });
    await stillServes(set);
  });
});
