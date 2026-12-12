// The relay's part of the hourly cron: sweep, publish counters, and raise the "ceiling reached" alarm.
import type { Env } from "../types";
import type { Alarm } from "../security/alarms";
import { meshMode, meshRelayEnabled } from "./routes";
import { ceilings, registryTotals, sweepRegistry } from "./registry";
import { meshCount } from "./metrics";

export async function meshHourly(env: Env, now: number): Promise<Alarm[]> {
  if (!meshRelayEnabled(env) || meshMode(env) !== "open" || !env.MESH_RELAY) return [];
  await sweepRegistry(env, now);
  const t = await registryTotals(env, now);
  meshCount(env, "sets_held", "", t.sets);
  meshCount(env, "bytes_held", "", t.bytes);
  const c = ceilings(env);
  const alarms: Alarm[] = [];
  // WHY at 90%: by 100% new users are already being turned away; this gives time to raise the ceiling. Vague title (the channel is public);
  // numbers go to the server log only (same rule as src/security/alarms.ts).
  if (t.sets >= c.sets * 0.9 || t.bytes >= c.bytes * 0.9) {
    alarms.push({ key: "mesh-ceiling", priority: "high", title: "The device-sync relay is nearly full or full",
      detail: `${t.sets} sets (ceiling ${c.sets}), ${t.bytes} bytes held (ceiling ${c.bytes})` });
  }
  // WHY a creation-RATE alarm (review M1d): a flood of new sets shows here hours before any ceiling is near. 80% of the hourly cap is already
  // five times the busiest honest hour we expect.
  if (t.createdThisHour >= c.perHour * 0.8) {
    alarms.push({ key: "mesh-create-rate", priority: "high", title: "Device-sync sets are being created unusually fast",
      detail: `${t.createdThisHour} sets created in the current hour (cap ${c.perHour})` });
  }
  return alarms;
}
