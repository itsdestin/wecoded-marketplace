// The relay's part of the hourly cron: sweep, publish counters, and raise the "ceiling reached" alarm.
import type { Env } from "../types";
import type { Alarm } from "../security/alarms";
import { meshMode, meshRelayEnabled } from "./routes";
import { ceilings, reconcileTotals, registryTotals, sweepRegistry, bytesPastHalf, writesPastHalf } from "./registry";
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
  // WHY every counter, not only the total: each part, and each network's share of a part, can cut people off on its own.
  const written = await writesPastHalf(env, Math.floor(now / DAY_MS), c.writes);
  if (written.length) {
    alarms.push({ key: "mesh-writes-half", priority: "high", title: "Device sync has used half of one of today's write limits",
      detail: `${written.map((w) => `${w.k.split(":")[0]}${w.k.includes(":") ? " (one network)" : ""} ${w.rows}`).join(", ")} (ceiling ${c.writes}). To hold back new sets: MESH_MAX_CREATES_PER_HOUR` });
  }
  // M4: an early warning well before the budget, or any part of it, is spent.
  if (t.bytes >= c.bytes * 0.5 || (await bytesPastHalf(env, now, c.bytes))) {
    alarms.push({ key: "mesh-bytes-half", priority: "default", title: "The device-sync relay is at half of one of its storage limits",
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
  if (t.createdThisHour >= c.perHour * 0.5) {
    alarms.push({ key: "mesh-create-rate", priority: "high", title: "Device-sync sets are being created unusually fast",
      detail: `${t.createdThisHour} sets created in the current hour (cap ${c.perHour})` });
  }
  return alarms;
}
