// The Mesh answers on the custom domain only; every other route answers on any host as before.
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const room = "ab".repeat(32);
const ask = (host: string, path: string, e: object) => worker.fetch(new Request(`https://${host}${path}`), e as any, createExecutionContext());
const untouched = () => new Proxy({}, { get: () => { throw new Error("touched"); } });

describe("the host the Mesh answers on", () => {
  const set = { ...env, MESH_HOST: "api.youcoded.ai", MESH_RELAY_ENABLED: "1", MESH_RELAY_MODE: "open" };
  it.each([`/mesh/relay/${room}?v=1`, `/mesh/meet/${room}?v=1`])("%s is a 404 on workers.dev, with nothing read or counted", async (path) => {
    const res = await ask("wecoded-marketplace-api.example.workers.dev", path, { ...set, DB: untouched(), MESH_RATE_LIMITER: untouched(), MESH_RELAY: untouched(), MESH_METRICS: untouched() });
    expect(res.status).toBe(404);
  });
  it("answers on that host, and on any host when the setting is unset", async () => {
    const test = { ...env, MESH_RELAY_ENABLED: "1", MESH_RELAY_MODE: "test-open" };
    expect((await ask("api.youcoded.ai", `/mesh/relay/${room}?v=1`, { ...test, MESH_HOST: "api.youcoded.ai" })).status).toBe(426);
    expect((await ask("localhost", `/mesh/relay/${room}?v=1`, test)).status).toBe(426);
  });
  it("leaves other routes as they were on workers.dev", async () => {
    const other = async (host: string) => (await ask(host, "/no-such-route", set)).status;
    expect(await other("wecoded-marketplace-api.example.workers.dev")).toBe(await other("api.youcoded.ai"));
    const real = await ask("wecoded-marketplace-api.example.workers.dev", "/stats", set);
    expect(real.status).toBe(200);
  });
});
