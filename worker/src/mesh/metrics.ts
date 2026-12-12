// Mesh relay counters with no ids. WHY Analytics Engine: it is what this Worker already uses for metrics (src/lib/analytics.ts); it is
// not a new paid product. WHY a separate blob1 prefix: every existing dashboard query selects `blob1 = 'heartbeat'`, so these rows can never
// be counted as app check-ins. A row is: blob1 "mesh_<event>", blob2 a FIXED reason word (never a room, device or address), double1 a number.
// The optional chaining is load-bearing: the binding is absent in tests.
import type { Env } from "../types";

export type MeshEvent = "set_created" | "connection" | "refusal" | "erase" | "bytes_held" | "sets_held";
export function meshCount(env: Pick<Env, "APP_ANALYTICS">, event: MeshEvent, reason = "", value = 1): void {
  try { env.APP_ANALYTICS?.writeDataPoint({ blobs: [`mesh_${event}`, reason], doubles: [value], indexes: ["mesh"] }); } catch { /* counting must never break the relay */ }
}
