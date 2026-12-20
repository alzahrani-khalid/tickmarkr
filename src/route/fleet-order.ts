import { type BillingChannel, channelKey } from "../adapters/types.js";
import type { TickmarkrConfig } from "../config/config.js";
import type { Task } from "../graph/schema.js";

// A per-admission restriction, never a config field or a way to add a seat.
// Keep the pure router free of filesystem and CLI dependencies. Clones of cfg
// that share routing (e.g. gate settings) retain the same frozen task lines.
const teams = new WeakMap<TickmarkrConfig["routing"], ReadonlyMap<string, readonly string[]>>();
export function bindTeam(cfg: TickmarkrConfig, lines: { id: string; order: string[] }[]): void {
  teams.set(cfg.routing, new Map(lines.map(l => [l.id, l.order])));
}
export function fleetOrder(cfg: TickmarkrConfig, task: Task): readonly string[] | undefined {
  const team = teams.get(cfg.routing);
  return team && (team.get(task.id) ?? []);
}
export function inTeam(cfg: TickmarkrConfig, task: Task, key: string): boolean {
  return fleetOrder(cfg, task)?.includes(key) ?? true;
}
export function orderTeam(pool: BillingChannel[], order: readonly string[]): BillingChannel[] {
  const seats = new Map(pool.map(c => [channelKey(c), c]));
  return order.flatMap(k => seats.get(k) ?? []);
}
