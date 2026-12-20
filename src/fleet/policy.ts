import { z } from "zod";
import { type BillingChannel, channelKey } from "../adapters/types.js";
import { TIER_RANK } from "../config/config.js";
import type { Task } from "../graph/schema.js";
import type { Inventory } from "./inventory.js";
import { type FleetModel, ROLES, splitKey } from "./model.js";
import { type FleetPolicy, hash, type Roster, type SeatGrant } from "./policy-store.js";
import { recommend, subscriptionFilter, type OutcomeRanker } from "./recommend.js";
import { generation } from "./succession.js";

// Channels already passed production discovery and role-specific permission.
// Freeze identity and launch terms, not the time of the last successful probe:
// refreshing one in the same context can restore availability, not grant access.
export function grant(fleet: FleetModel, c: BillingChannel): SeatGrant {
  const h = fleet.health?.[c.adapter];
  return { key: channelKey(c), tier: c.tier, vendor: c.vendor, billing: c.channel,
    // An automatic successor changes the exact model, never the account,
    // endpoint or CLI installation for which the family was approved.
    context: hash([c.adapter, h?.modelAuth?.[c.model]?.context]),
    stamp: hash([c.adapter, c.model, c.tier, c.vendor, c.channel, c.identity, c.effort,
      h?.modelAuth?.[c.model]?.context, h?.modelBilling?.[c.model]]) };
}
const rosterOf = (fleet: FleetModel): Roster => {
  const role = (r: typeof ROLES[number]) => fleet.pools[r].map(c => grant(fleet, c));
  return { worker: role("worker"), judge: role("judge"), review: role("review"), consult: role("consult") };
};
const filter = (fleet: FleetModel, accept: (c: BillingChannel, r: typeof ROLES[number]) => boolean): FleetModel => {
  const role = (r: typeof ROLES[number]) => fleet.pools[r].filter(c => accept(c, r));
  return { ...fleet, pools: { worker: role("worker"), judge: role("judge"), review: role("review"), consult: role("consult") } };
};
export function freshFleet(fleet: FleetModel, inventory: Inventory, paid: boolean): FleetModel {
  const fresh = new Set(inventory.adapters.flatMap(row => row.models.filter(m => !m.blocked && !m.drift && m.tier && m.auth === "passed"
    && m.probeAge === "fresh" && m.available !== "hidden" && m.available !== "missing").map(m => `${row.adapter}:${m.model}`)));
  const subscription = subscriptionFilter(fleet);
  const cli = new Map(inventory.adapters.map(a => [a.adapter, a.cli]));
  return filter(fleet, c => {
    const h = fleet.health?.[c.adapter], v = h?.modelAuth?.[c.model];
    if (!fresh.has(channelKey(c)) || !v?.authed || !z.iso.datetime({ offset: true }).safeParse(v.probedAt).success || v.failure || v.cause || v.probeError) return false;
    // Legacy, unstamped doctor rows may inform a preview but must not grant
    // a persisted policy on a different account or binary.
    if (cli.get(c.adapter) && (cli.get(c.adapter) === "absent" || !v.context || v.context !== h?.observation?.context)) return false;
    return !!c.vendor && c.vendor !== "unknown" && (paid || subscription(c));
  });
}
export function intersect(fresh: FleetModel, roster: Roster): FleetModel {
  return filter(fresh, (c, r) => roster[r].some(s => s.key === channelKey(c) && s.stamp === grant(fresh, c).stamp));
}
function version(key: string) {
  const [adapter, id] = splitKey(key), v = generation(id);
  return v && { family: `${adapter}:${v.family}`, minor: v.minor };
}
function successor(anchor: SeatGrant, next: SeatGrant, qualified: Set<string>) {
  const a = version(anchor.key), n = version(next.key);
  return a && n && n.family === a.family && n.minor > a.minor && qualified.has(next.key)
    && anchor.context === next.context && anchor.billing === next.billing && anchor.vendor === next.vendor && TIER_RANK[next.tier] >= TIER_RANK[anchor.tier];
}
function newest(anchor: SeatGrant, seats: SeatGrant[], qualified: Set<string>): SeatGrant {
  const [first, second] = seats.filter(s => successor(anchor, s, qualified)).sort((x, y) => version(y.key)!.minor - version(x.key)!.minor);
  if (second && version(first.key)!.minor === version(second.key)!.minor) return anchor;
  return first ?? anchor;
}

// "Latest" means a named, previously admitted worker family. A new member
// never inherits grant(s) for any of the read-only roles. Explicit declarations
// of membership (e.g. routing.map.*.pool) are still closed at route time.
export function propose(fresh: FleetModel, options: Pick<FleetPolicy, "preference" | "paid" | "updates">, latest: string[],
  qualified: Set<string>, previous?: FleetPolicy): FleetPolicy {
  const roster = rosterOf(fresh), families = new Set<string>();
  const follow = latest.map(key => {
    const anchor = roster.worker.find(s => s.key === key) ?? previous?.follow.find(f => f.anchor.key === key)?.anchor;
    const family = version(key)?.family;
    if (!anchor || !family || families.has(family) || (!options.paid && anchor.billing === "api")) throw new Error(`--latest needs one eligible exact version per family: ${key}`);
    families.add(family);
    return { anchor, primary: newest(anchor, roster.worker, qualified) };
  });
  return { ...options, roster, follow };
}

export function resolveTeam(fresh: FleetModel, inventory: Inventory, policy: FleetPolicy, qualified: Set<string>, tasks?: Task[], rank?: OutcomeRanker, purpose: "team" | "direct" = "team") {
  const { cfg } = fresh;
  const allowed = intersect(fresh, policy.roster);
  const pinned = new Set([...(tasks ?? []).map(t => t.routingHints?.pin), ...Object.values(cfg.routing.map).map(e => e?.pin)]
    .flatMap(pin => pin ? [`${pin.via}:${pin.model}`] : []));
  const available = rosterOf(fresh).worker;
  const promotions = policy.follow.map(({ anchor, primary }) => {
    const automatic = policy.updates === "automatic";
    const candidates = automatic ? available : available.filter(s => s.stamp === primary.stamp);
    const chosen = newest(anchor, candidates, qualified);
    const standby = chosen.key !== anchor.key && available.some(s => s.stamp === anchor.stamp) ? anchor.key : null;
    return { anchor: anchor.key, primary: chosen.key, stamp: chosen.stamp, standby };
  });
  // Only an approved incumbent or the one qualified successor. Keep other
  // approved siblings solely for explicit pins, not in normal rotation.
  const byFamily = (key: string) => promotions.find(p => version(p.anchor)?.family === version(key)?.family);
  const admitted = new Set(allowed.pools.worker.map(channelKey));
  const workers = fresh.pools.worker.filter(c => {
    const key = channelKey(c), family = byFamily(key);
    return family ? grant(fresh, c).stamp === family.stamp || (admitted.has(key) && (key === family.standby || pinned.has(key))) : admitted.has(key);
  });
  const team = { ...allowed, pools: { ...allowed.pools, worker: workers } };
  const preview = recommend(team, inventory, policy.preference, policy.paid, tasks, rank, purpose);
  const issues: string[] = [];
  // These seats may be picked directly as last-resort pins by the gate and
  // consult resolvers, even if their respective preference pools are empty.
  if (purpose === "team") for (const role of ["consult", "judge"] as const) {
    const pin = channelKey(cfg[role]);
    if (!team.pools[role].some(c => channelKey(c) === pin)) issues.push(`${role}: protected pin ${pin} unavailable under policy`);
  }
  // Explain family decisions using the same eligibility and grant tests as
  // selection. A configured sibling or a challenge receipt is not a grant.
  const transitions = promotions.flatMap(({ anchor, primary, stamp, standby }, i) => {
    const grant = policy.follow[i].anchor;
    const primaryLive = workers.some(c => channelKey(c) === primary);
    const notes = [`${primary}: ${primaryLive ? "family primary" : "approved family seat unavailable"}${standby ? `; standby ${standby}` : ""}`];
    for (const candidate of available) {
      if (candidate.stamp === stamp || candidate.key === anchor || byFamily(candidate.key)?.anchor !== anchor) continue;
      if (version(candidate.key)!.minor <= version(anchor)!.minor) continue;
      const state = !qualified.has(candidate.key) ? "no current worker qualification; check tkr fleet sync and tkr fleet qualify --auto --preview"
        : !successor(grant, candidate, qualified) ? "qualified but grant terms differ; review account, tier and billing"
        : "qualified but not family primary; inspect tkr fleet policy";
      notes.push(`${candidate.key}: ${state}`);
    }
    return notes;
  });
  const lines = preview.lines.map((line, index) => {
    const candidates = [...(line.primary ? [line.primary] : []), ...line.alternatives].filter(c => {
      if (purpose === "team" && (!c.independentJudge || !c.judge)) return false;
      const f = byFamily(c.worker);
      return !f || !!line.pinned || f.primary === c.worker || f.standby === c.worker;
    });
    // A predecessor is outside normal rotation. Explicit pins remain exact.
    const priority = (key: string) => {
      const p = byFamily(key);
      return p?.primary === key ? -1 : p?.standby === key ? 1 : 0;
    };
    if (!line.pinned) candidates.sort((a, b) => priority(a.worker) - priority(b.worker));
    const id = tasks?.[index].id ?? line.shape;
    if (!candidates.length) issues.push(`${id}: ${line.gaps.join("; ") || "no eligible worker with independent judge and reviewer"}`);
    return { id, order: candidates.map(c => c.worker), reviewer: candidates[0]?.reviewer, judge: candidates[0]?.judge };
  });
  if (!lines.length) issues.push("no tasks to route");
  return { team, roster: rosterOf(team), promotions, transitions, lines, issues };
}
