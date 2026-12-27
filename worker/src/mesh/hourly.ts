// The relay's part of the hourly cron: sweep, publish counters, and raise the "ceiling reached" alarm.
import type { Env } from "../types";
import type { Alarm } from "../security/alarms";
import { meshMode, meshRelayEnabled } from "./routes";
import { ceilings, reconcileTotals, registryTotals, sweepRegistry, writesOn } from "./registry";
import { DAY_MS } from "./protocol";
import { meshCount } from "./metrics";

export async function meshHourly(env: Env, now: number): Promise<Alarm[]> {
  if (!meshRelayEnabled(env) || meshMode(env) !== "open" || !env.MESH_RELAY) return [];
  // S2: repair a missing totals row and recompute sets/bytes from the rooms; drift means a code path moved a row without the triggers (alarm).
  const fix = await reconcileTotals(env);
  await sweepRegistry(env, now);
  const t = await registryTotals(env, now);
  meshCount(env, "sets_held", "", t.sets);
  meshCount(env, "bytes_held", "", t.bytes);
  const c = ceilings(env);
  const alarms: Alarm[] = [];
  if (fix.repaired || fix.drifted) {
    alarms.push({ key: "mesh-totals-drift", priority: "default", title: "The device-sync relay's counters needed repair",
      detail: `totals row ${fix.repaired ? "was missing and was rebuilt" : "present"}; drift sets ${fix.setsDrift}, bytes ${fix.bytesDrift}` });
  }
  const written = await writesOn(env, Math.floor(now / DAY_MS));
  if (written >= c.writes * 0.5) {
    alarms.push({ key: "mesh-writes-half", priority: "high", title: "The device-sync relay has used half of today's writes",
      detail: `${written} rows drawn today (ceiling ${c.writes})` });
  }
  // M4: an early warning well before the budget is spent.
  if (t.bytes >= c.bytes * 0.5) {
    alarms.push({ key: "mesh-bytes-half", priority: "default", title: "The device-sync relay is at half its storage budget",
      detail: `${t.bytes} bytes reserved (budget ${c.bytes})` });
  }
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
