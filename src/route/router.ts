import { type Assignment, type BillingChannel, channelKey, channelsFromConfig } from "../adapters/types.js";
import { type TickmarkrConfig, TIER_RANK, type Tier } from "../config/config.js";
import type { Task } from "../graph/schema.js";
import { HARD_FROM_DEFAULT, pickByComplexity, retryGroups, SIMILAR_WITHIN_DEFAULT } from "./complexity.js";
import { fleetOrder, inTeam, orderTeam } from "./fleet-order.js";
import { disallowedBy, routingModelProvider } from "./preference.js";
import { cellOf, EXPLORE_CAP, explorationBonus, learnedScore, MIN_SAMPLES, type RoutingProfile } from "./profile.js";

export type LadderStep = "retry" | "escalate" | "consult" | "human";
export interface RouteDeviation { static: string; chosen: string; score: number; staticScore: number; n: number; explore?: true }
export interface Route { assignment: Assignment; ladder: LadderStep[]; lints: string[]; provenance: string; deviation?: RouteDeviation }

export interface RoutingPreferContext {
  overlayPreferShapes: ReadonlySet<string>;
}

export interface ExploreContext { noExplore?: boolean }
export const NO_EXPLORE_ENV = "TICKMARKR_NO_EXPLORE";
// OBS-89 (v1.60): the TICKMARKR_QUALITY variable is RETIRED — nothing in src reads it anymore and
// route() ignores it entirely (the v1.47 one-band floor raise, its exploration suppression, and the
// env fallback were deleted, not moved). The name survives solely as a scrub target: the spawn seam
// keeps erasing a stale operator shell's legacy export from child environments, and the retired-seam
// tests (tests/run/git.test.ts, tests/setup.ts, tests/gates/baseline.test.ts) pin that contract.
export const QUALITY_ENV = "TICKMARKR_QUALITY";
// OBS-74: every routing env seam, in one list — the spawn seam (src/run/git.ts) scrubs exactly
// these from child env so gate/baseline/tip-verify children are hermetic by construction.
export const ROUTING_ENV_SEAMS = [QUALITY_ENV, NO_EXPLORE_ENV] as const;

const exploreCap = (cfg: TickmarkrConfig) => cfg.routing.explore?.cap ?? EXPLORE_CAP;

const exploreOff = (task: Task, cfg: TickmarkrConfig, exploreCtx?: ExploreContext): boolean => {
  if (exploreCtx?.noExplore || process.env[NO_EXPLORE_ENV] === "1") return true;
  const e = cfg.routing.explore;
  if (!e) return false;
  if (e.mode === "off") return true;
  if (e.excludeShapes?.includes(task.shape)) return true;
  const thr = e.excludeComplexityAtOrAbove;
  if (thr != null && task.complexity >= thr) return true;
  return false;
};

// v1.86 T3: autoPrefer is deleted — prefer is operator-declared only. Nothing is ever derived
// from probe health, tier data, or a machine-built shape table.
const effectivePrefer = (entry: { prefer?: string[] } | undefined): string[] | undefined => entry?.prefer;

export class RoutingError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "RoutingError";
  }
}

export function marginalCostRank(c: BillingChannel): number {
  if (c.channel === "sub") return 0; // flat-rate: ~zero marginal cost until quota
  return TIER_RANK[c.tier] + 1;      // metered API: cheap 1, mid 2, frontier 3
}

const toAssignment = (c: BillingChannel): Assignment => ({
  adapter: c.adapter, model: c.model, channel: c.channel, tier: c.tier,
  ...(c.effort ? { effort: c.effort } : {}),
});

function resolvePin(pin: { via: string; model: string }, channels: BillingChannel[]): BillingChannel {
  const c = channels.find((c) => c.adapter === pin.via && c.model === pin.model);
  if (!c) {
    throw new RoutingError(
      `pinned ${pin.via}:${pin.model} not available — doctor found: ${channels.map(channelKey).join(", ") || "(nothing)"}`,
    );
  }
  return c;
}

// Keep pure preference ranking below discovery in the dependency graph: router is also
// loaded by environment setup, which must not initialize adapter probes or shell helpers.
type ChannelSeat = { adapter: string; model: string };

/** Shared adapter | adapter:model grammar; unmatched channels follow every declared entry. */
export function preferIndex(c: ChannelSeat, prefer: readonly string[] = []): number {
  const i = prefer.findIndex((p) => p === c.adapter || p === channelKey(c));
  return i === -1 ? prefer.length : i;
}

/** Rank an already eligible pool. Review alone retains its legacy unpreferred tail. */
export function rankPreferredChannels<C extends ChannelSeat>(
  channels: readonly C[],
  prefer: readonly string[] = [],
  opts: { includeUnpreferred?: boolean; tieBreak?: (a: C, b: C) => number } = {},
): C[] {
  return channels.filter((c) => opts.includeUnpreferred || preferIndex(c, prefer) < prefer.length)
    .sort((a, b) => preferIndex(a, prefer) - preferIndex(b, prefer) || opts.tieBreak?.(a, b) || 0);
}

/** Review preserves its established tier-then-cost order inside a preference band. */
export const reviewPreferenceTieBreak = (a: BillingChannel, b: BillingChannel): number =>
  TIER_RANK[b.tier] - TIER_RANK[a.tier] || Number(a.channel === "api") - Number(b.channel === "api");

// OBS-1185: the floor route() resolves, shared with plan's display — a task hint at or above the
// configured (or mode-compiled) floor wins; otherwise the configured floor stands.
export function resolvedFloor(task: Task, cfg: TickmarkrConfig): { tier: Tier; source: "task" | "config" } | undefined {
  const taskFloor = task.routingHints?.floor;
  const configFloor = cfg.routing.floors[task.shape];
  if (taskFloor && (!configFloor || TIER_RANK[taskFloor] >= TIER_RANK[configFloor])) return { tier: taskFloor, source: "task" };
  return configFloor ? { tier: configFloor, source: "config" } : undefined;
}

// OBS-1187: a declared map pool is the shape's closed candidate set for EVERY dispatch — demotion,
// retry-ban failover, tier climb, recycling and resume draw inside it, never from the open fleet.
export const taskPool = (task: Task, cfg: TickmarkrConfig) => cfg.routing.map[task.shape]?.pool;

/** Park-reason suffix naming the pool an exhausted re-dispatch stayed inside; empty when unpooled. */
export const poolExhaustion = (task: Task, cfg: TickmarkrConfig): string => {
  const pool = taskPool(task, cfg);
  return pool ? ` — routing.map.${task.shape}.pool (${pool.mode}: ${pool.channels.join(", ")}) is exhausted` : "";
};

export const inTaskPool = (task: Task, cfg: TickmarkrConfig, key: string): boolean =>
  inTeam(cfg, task, key) && (taskPool(task, cfg)?.channels.includes(key) ?? true);

export function ladderFor(task: Task, entry?: { escalate?: boolean }): LadderStep[] {
  const escalate = task.routingHints?.escalate ?? entry?.escalate ?? true;
  return escalate ? ["retry", "escalate", "consult", "human"] : ["retry", "consult", "human"];
}

// v1.58 frontier spread (operator ruling .planning/rulings/2026-07-18-frontier-spread-credits.md):
// every sub channel marginal-cost-ranks 0, so tier-equal frontier ties fell through all sort keys
// to discovery order — the first sub channel (claude-code:fable) served every frontier auto pick,
// and same-day quota exhaustion on that one channel interrupted two live pipeline agents. A
// deterministic task-keyed rotation now spreads each residual frontier tie across its whole tie
// group, so sol/k3-class channels serve frontier work as first-class candidates. Strictly the LAST
// tiebreak: it permutes only maximal runs already tied on every key above it (prefer band,
// marginal cost, tier — plus exploration bonus and learned score on the learned path), and only
// runs of zero-marginal-cost frontier SUB channels outside any prefer entry. Pins return upstream,
// denies filter upstream, prefer order is operator-explicit — none are touched.
// ponytail: frontier runs only — the ruled scope (ruling §1); spreading mid/cheap ties too = drop
// the tier guard. Rotation, not utilization: profile-driven spread would be inert exactly where
// the concentration bites (cold profiles, plan-time static routing, learned:off).
export const spreadOffset = (task: Task): number => {
  let h = 0;
  for (const ch of `${task.id}\n${task.goal}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
};

function spreadFrontierTies(
  sorted: readonly BillingChannel[],
  task: Task,
  prefer: string[] | undefined,
  tied: (a: BillingChannel, b: BillingChannel) => boolean,
): BillingChannel[] {
  const out = [...sorted];
  const preferLen = prefer?.length ?? 0;
  let i = 0;
  while (i < out.length) {
    let j = i + 1;
    while (j < out.length && tied(out[i], out[j])) j++;
    const len = j - i;
    if (len > 1 && out[i].tier === "frontier" && marginalCostRank(out[i]) === 0 && preferIndex(out[i], prefer) === preferLen) {
      const run = out.slice(i, j);
      const k = spreadOffset(task) % len;
      out.splice(i, len, ...run.slice(k), ...run.slice(0, k));
    }
    i = j;
  }
  return out;
}

/**
 * F (D-718): the one exclusion meaning route(), nextChannel() and climbChannel() share — explicit
 * exclusions, demotions, tried and escalation history, and climb skips — exported so resume can test a
 * restored assignment the same way. An excluded raw channel key always excludes itself (the fallback).
 * The exclusion extends to another offered channel only when BOTH offered channels carry a probed
 * identity and the two are equal. A missing identity is neutral: it never matches and never blocks.
 * Residual, by ruling: an unprobed alias of an excluded model stays eligible by its raw key — this is
 * not complete alias exclusion; reopen on an executed re-dispatch of a tried model through an alias
 * with no probed identity. The daemon's nextChannel-null exhaustion fallback is not this policy's.
 */
export function channelExclusion(offered: readonly BillingChannel[], excluded: Iterable<string>): (seat: ChannelSeat) => boolean {
  const keys = new Set(excluded);
  const identityOf = new Map(offered.flatMap((c) => (c.identity ? [[channelKey(c), c.identity] as const] : [])));
  const identities = new Set([...keys].flatMap((k) => identityOf.get(k) ?? []));
  return (seat) => {
    const key = channelKey(seat);
    const identity = identityOf.get(key);
    return keys.has(key) || (identity !== undefined && identities.has(identity));
  };
}

function withoutExcluded(channels: BillingChannel[], exclude?: ReadonlySet<string>): BillingChannel[] {
  if (!exclude?.size) return channels;
  // OBS-57: in-run demotion after consecutive no-trailer windows — route around poisoned channels for the rest of the run.
  // D-718: a demoted channel's probed-identical alias is routed around too; an unprobed one is not.
  const excluded = channelExclusion(channels, exclude);
  return channels.filter((c) => !excluded(c));
}

// Pools spread providers before tier, independently within each marginal-cost run. Stable
// cost sorting preserves declaration order when forming groups; gateways share the served
// model's provider, so adding a second transport does not buy that provider another turn.
function rankAnyPool(live: BillingChannel[], task: Task): BillingChannel[] {
  const sorted = [...live].sort((a, b) => marginalCostRank(a) - marginalCostRank(b));
  const out: BillingChannel[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i + 1;
    while (j < sorted.length && marginalCostRank(sorted[j]) === marginalCostRank(sorted[i])) j++;
    const groups = new Map<string, BillingChannel[]>();
    for (const c of sorted.slice(i, j)) {
      const provider = routingModelProvider(c.model, c.vendor);
      const group = groups.get(provider) ?? [];
      group.push(c);
      groups.set(provider, group);
    }
    const ordered = [...groups.values()];
    const k = spreadOffset(task) % ordered.length;
    for (const group of [...ordered.slice(k), ...ordered.slice(0, k)]) {
      out.push(...group.sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]));
    }
    i = j;
  }
  return out;
}

const maybeSlaLint = (
  lints: string[], task: Task, profile: RoutingProfile | undefined, slaMinutes: number | undefined, c: BillingChannel,
): void => {
  if (slaMinutes === undefined || !profile) return;
  const cell = cellOf(profile, task.shape, channelKey(c), c.channel);
  if (!cell?.doneMedianMs || cell.doneCount < MIN_SAMPLES) return;
  const slaMs = slaMinutes * 60_000;
  if (cell.doneMedianMs <= slaMs) return;
  const medianMin = Math.round(cell.doneMedianMs / 60_000);
  lints.push(
    `${task.id} (${task.shape}): median ${medianMin}m exceeds sla ${slaMinutes}m — learned perf term references sla ${slaMinutes}m ref`,
  );
};

export function route(task: Task, cfg: TickmarkrConfig, channels: BillingChannel[], profile?: RoutingProfile, preferCtx?: RoutingPreferContext, exclude?: ReadonlySet<string>, exploreCtx?: ExploreContext, graph?: readonly Task[]): Route {
  return selectWorkers(task, cfg, channels, profile, exclude, exploreCtx, graph).route;
}

function selectWorkers(task: Task, cfg: TickmarkrConfig, channels: BillingChannel[], profile?: RoutingProfile,
  exclude?: ReadonlySet<string>, exploreCtx?: ExploreContext, graph?: readonly Task[]) {
  // OBS-1143: deny checks below read the probed identity the offered channels carry — the identity
  // discovery admitted them under. A seat no channel vouches for stays unknown (conservative).
  const observed = new Map(channels.flatMap((c) => (c.identity ? [[channelKey(c), c.identity] as const] : [])));
  const seat = (adapter: string, model: string) => {
    const identity = observed.get(channelKey({ adapter, model }));
    return identity ? { adapter, model, identity } : { adapter, model };
  };
  const team = fleetOrder(cfg, task);
  if (team) channels = orderTeam(channels, team);
  const offered = channels; // rows 501, 502: a line by complexity reads its members before the in-run exclusion
  channels = withoutExcluded(channels, exclude);
  const lints: string[] = [];
  const advisoryFloor = cfg.routing.floors[task.shape];
  const floor = advisoryFloor;
  const slaMinutes = cfg.routing.sla?.[task.shape];
  // ponytail: sla is plan-time advisory only — never thread into learnedScore (would reroute warm rivals).
  const scoreOpts = { availWeight: cfg.routing.learnedTuning?.availWeight };
  const entry = cfg.routing.map[task.shape];
  const prefer = effectivePrefer(entry);
  const prefActive = !!(cfg.routing.allow || cfg.routing.deny);
  const selection = (candidates: BillingChannel[], provenance: string, deviation?: RouteDeviation, tryFirst = false) => {
    const chosen = candidates[0]!;
    maybeSlaLint(lints, task, profile, slaMinutes, chosen);
    const route = { assignment: toAssignment(chosen), ladder: ladderFor(task, entry), lints, provenance, ...(deviation && { deviation }) };
    return { route, candidates, tryFirst };
  };
  const disallowedPin = (via: string, model: string, kind: string) => {
    const d = disallowedBy(seat(via, model), cfg.routing);
    if (d) {
      throw new RoutingError(
        `${task.id}: ${kind} ${via}:${model} is disallowed by routing.${d.by} (${d.entry}) — remove the ${d.by} entry or re-pin to an allowed channel`,
      );
    }
  };
  const preflightPrefer = (p: string) => {
    if (p.includes(":")) {
      const i = p.indexOf(":");
      disallowedPin(p.slice(0, i), p.slice(i + 1), `prefer entry ${p}`);
      return;
    }
    if (cfg.tiers[p]) {
      const expanded = channelsFromConfig(p, cfg);
      if (expanded.length && expanded.every((c) => disallowedBy(seat(c.adapter, c.model), cfg.routing) !== null)) {
        const d = disallowedBy(seat(expanded[0].adapter, expanded[0].model), cfg.routing)!;
        throw new RoutingError(
          `${task.id}: prefer entry ${p} is disallowed by routing.${d.by} (${d.entry}) — remove the ${d.by} entry or re-pin to an allowed channel`,
        );
      }
      return;
    }
    const d = disallowedBy({ adapter: "", model: p }, cfg.routing);
    if (d) {
      throw new RoutingError(
        `${task.id}: prefer entry ${p} is disallowed by routing.${d.by} (${d.entry}) — remove the ${d.by} entry or re-pin to an allowed channel`,
      );
    }
  };
  const lintFloor = (tier: Tier, what: string) => {
    if (advisoryFloor && TIER_RANK[tier] < TIER_RANK[advisoryFloor]) {
      lints.push(`${task.id} (${task.shape}): ${what} routes ${tier}, below advisory floor ${advisoryFloor}`);
    }
  };

  const taskFloor = task.routingHints?.floor;
  const mapPinFloor = resolvedFloor(task, cfg);
  const lintMapPinFloor = (tier: Tier, what: "pin" | "pool" = "pin") => {
    if (mapPinFloor && TIER_RANK[tier] < TIER_RANK[mapPinFloor.tier]) {
      lints.push(`${task.id} (${task.shape}): map ${what} routes ${tier}, below ${mapPinFloor.source} floor ${mapPinFloor.tier} — map ${what}s are supreme`);
    }
  };
  const source = task.routingHints?.source;
  const src = source ? `, ${source}` : ""; // never interpolate a possibly-undefined source

  // task pin: planner-authored, try-first — degrades on miss or below-floor (D-05, research A3), never throws
  let degraded = "";
  const taskPin = task.routingHints?.pin;
  if (taskPin) {
    disallowedPin(taskPin.via, taskPin.model, "task pin");
    const c = channels.find((c) => c.adapter === taskPin.via && c.model === taskPin.model);
    if (c && (!taskFloor || TIER_RANK[c.tier] >= TIER_RANK[taskFloor])) {
      lintFloor(c.tier, "task pin");
      return selection([c], `pin ${taskPin.via}:${taskPin.model} (task hint${src})`, undefined, true);
    }
    const why = c ? `below task floor ${taskFloor}` : "unavailable";
    lints.push(`${task.id}: pinned ${taskPin.via}:${taskPin.model} ${why} — degrading to floor/auto (task hint${src})`);
    degraded = `pin ${taskPin.via}:${taskPin.model} ${why} → `;
  }

  // map pin: operator-authored config — a miss stays fail-loud (D-05)
  if (entry?.pin) {
    disallowedPin(entry.pin.via, entry.pin.model, "map pin (config routing.map)");
    const c = resolvePin(entry.pin, channels);
    lintMapPinFloor(c.tier);
    return selection([c], `${degraded}pin ${entry.pin.via}:${entry.pin.model} (config routing.map)`);
  }

  // map pool: operator-authored closed candidate set (v1.92) — sits between the pin (a
  // single-channel pool) and the open floor/auto path. Exhaustion stays fail-loud (pin precedent).
  if (entry?.pool) {
    const pool = entry.pool;
    // OBS-1144: a disallowed entry is skipped, named in provenance, never fatal for the pool; only an
    // empty admitted remainder refuses. Filtering keeps declaration order, so ordered stays ordered.
    const skipped: string[] = [];
    const admitted = pool.channels.filter((p) => {
      if (!prefActive) return true;
      const i = p.indexOf(":");
      const d = disallowedBy(seat(p.slice(0, i), p.slice(i + 1)), cfg.routing);
      if (d) skipped.push(`${p} (disallowed by routing.${d.by} (${d.entry}))`);
      return d === null;
    });
    const skippedNote = skipped.length ? `; skipped ${skipped.join(", ")}` : "";
    if (!admitted.length) {
      throw new RoutingError(
        `${task.id}: routing.map.${task.shape}.pool is exhausted — no admitted entry remains: ${skipped.join(", ")} — remove the deny/allow entry or add an admitted channel to the pool`,
      );
    }
    // live preserves pool declaration order — ordered mode and any-mode stable-sort ties depend on it
    const live = admitted
      .map((id) => channels.find((c) => channelKey(c) === id))
      .filter((c): c is BillingChannel => c !== undefined && (!taskFloor || TIER_RANK[c.tier] >= TIER_RANK[taskFloor]));
    if (!live.length) {
      throw new RoutingError(
        `${task.id}: routing.map.${task.shape}.pool has no live channel${taskFloor ? ` at task floor ${taskFloor}` : ""} — declared: ${pool.channels.join(", ")}${skippedNote}; doctor found: ${channels.map(channelKey).join(", ") || "(nothing)"}`,
      );
    }
    // No learned/explore inside pools: any spreads deterministically; ordered keeps declaration order;
    // complexity (rows 501, 502; D-2187 add.363) gives the task's own group its stable turns.
    let candidates = live;
    let said: string;
    if (pool.mode === "ordered") {
      said = `pool ordered ${channelKey(live[0])}`;
    } else if (pool.mode === "any") {
      candidates = rankAnyPool(live, task);
      said = `pool any ${channelKey(candidates[0])}`;
    } else {
      const members = admitted
        .map((id) => offered.find((c) => channelKey(c) === id))
        .filter((c): c is BillingChannel => c !== undefined && (!taskFloor || TIER_RANK[c.tier] >= TIER_RANK[taskFloor]));
      const pick = pickByComplexity({
        task, members, excluded: exclude?.size ? channelExclusion(offered, exclude) : () => false,
        hardFrom: cfg.routing.hardFrom ?? HARD_FROM_DEFAULT, similarWithin: cfg.routing.similarWithin ?? SIMILAR_WITHIN_DEFAULT,
        graph, hash: spreadOffset(task),
      })!; // live is non-empty, so a member can take the task
      candidates = [pick.chosen, ...pick.candidates.filter((c) => c !== pick.chosen)];
      said = pick.phrase;
    }
    // Membership and the complexity ceiling are still authoritative. An
    // approved order may rank only the surviving members, not insert a seat.
    if (team) {
      candidates = orderTeam(candidates, team);
      said = `adaptive fleet ${channelKey(candidates[0])} in ${pool.mode} pool`;
    }
    lintMapPinFloor(candidates[0].tier, "pool");
    return selection(candidates, `${degraded}${said} (config routing.map${skippedNote})`);
  }

  const baseTier: Tier = floor ?? "cheap";
  // A task floor is hard on pool and floor/auto paths; the map-pin branch above stays supreme.
  const minTier: Tier = taskFloor && TIER_RANK[taskFloor] > TIER_RANK[baseTier] ? taskFloor : baseTier;
  if (prefActive) for (const p of prefer ?? []) preflightPrefer(p);
  // key order is a contract: prefer > marginal cost > tier (cheapest sufficient) > learned score (v1.6 ROUTE-06)
  // > frontier spread (v1.58) > discovery order (same-tier fairness, D2). The learned score decides only the
  // discovery-order tail, never a pin/floor/prefer/cost/tier boundary (they all sort above it, ROUTE-08);
  // the spread rotates only what would otherwise fall to discovery order.
  const staticCmp = (a: BillingChannel, b: BillingChannel) =>
    preferIndex(a, prefer) - preferIndex(b, prefer) || marginalCostRank(a) - marginalCostRank(b) || TIER_RANK[a.tier] - TIER_RANK[b.tier];
  const eligibleRaw = channels.filter((c) => TIER_RANK[c.tier] >= TIER_RANK[minTier] && (!prefActive || !disallowedBy(c, cfg.routing)));
  if (!eligibleRaw.length) {
    let msg = `${task.id}: no channel at tier>=${minTier}; available: ${channels.map(channelKey).join(", ") || "(none)"}`;
    if (prefActive) {
      const excluded = Object.keys(cfg.tiers).flatMap((id) => channelsFromConfig(id, cfg))
        .filter((c) => disallowedBy(seat(c.adapter, c.model), cfg.routing) !== null && TIER_RANK[c.tier] >= TIER_RANK[minTier])
        .map(channelKey);
      if (excluded.length) msg += `; ${excluded.length} channel(s) excluded by routing.allow/deny: ${excluded.join(", ")}`;
    }
    throw new RoutingError(msg);
  }

  // A frozen line has already been ranked. Apply it only *after* live policy,
  // pin, closed-pool and floor checks. No exploration beyond the approved order.
  if (team) return selection(eligibleRaw, `${degraded}adaptive fleet ${channelKey(eligibleRaw[0])}`);

  let eligible: BillingChannel[];
  let deviation: RouteDeviation | undefined;
  let learnedChosen = "";
  let spreadDecided = false;
  // v1.58: the spread is applied identically on both sort paths (and to the deviation baseline), so
  // an empty/cold profile stays byte-identical to the 3-arg call (ROUTE-07) and a deviation always
  // means learned evidence moved the pick — never the spread mislabeled as learning.
  const spreadStatic = (sorted: BillingChannel[]) => spreadFrontierTies(sorted, task, prefer, (a, b) => staticCmp(a, b) === 0);
  if (profile) {
    // scores precomputed ONCE over the eligible set — never inside the comparator (Pitfall 1).
    // ponytail: no epsilon — two finite scores subtract to a finite number (Phase 12 totality); an
    // epsilon would be intransitive. Upgrade path if warm cells ever tie near-exactly: quantize the score.
    // PROF-04: cells are split by channel class, so pass c.channel explicitly (tsc-required). This map
    // is keyed by channelKey alone, which would collide only if a fleet exposed the same adapter:model on
    // both classes at once — impossible under today's scalar TierEntrySchema.channel.
    // ROUTE-15: availWeight threads from config as a pure param; undefined ⇒ module default (byte-identical).
    const scores = new Map(eligibleRaw.map((c) => [channelKey(c), learnedScore(profile, task.shape, channelKey(c), c.channel, scoreOpts)]));
    const scoreOf = (c: BillingChannel) => scores.get(channelKey(c))!;
    // v1.6 Phase 14: exploration bonus precomputed ONCE (Pitfall 5), a new key ABOVE the score. EXP-01 needs
    // it above the score (a warm-good incumbent can't permanently outrank an under-cap rival in a static tie);
    // magnitude-free as its own lexicographic key. EXP-02 holds structurally: pins returned at :67/:78 and the
    // floor filtered eligibleRaw at :89, all upstream of this block, so the bonus decides only within a static tie.
    const cap = exploreCap(cfg);
    const off = exploreOff(task, cfg, exploreCtx);
    const bonuses = new Map(eligibleRaw.map((c) => [channelKey(c), off ? 0 : explorationBonus(cellOf(profile, task.shape, channelKey(c), c.channel), cap)]));
    const bonusOf = (c: BillingChannel) => bonuses.get(channelKey(c))!;
    const staticWinner = spreadStatic([...eligibleRaw].sort(staticCmp))[0];
    // Phase 34 ROUTE-17: prefer becomes a BAND + group-rep keys so exploration fires ACROSS prefer
    // entries, while intra-entry order (cost > tier > bonus > score) and every cold path stay byte-identical.
    // Cold reduces to preferIndex || cost || tier ≡ staticCmp (proof P1); rep keys use the group HEAD so
    // the probed group's budget self-extinguishes at EXPLORE_CAP (P4); flat lexicographic K is total (P5).
    const preferBands = prefer ?? [];
    const groupCmp = (a: BillingChannel, b: BillingChannel) =>
      marginalCostRank(a) - marginalCostRank(b) || TIER_RANK[a.tier] - TIER_RANK[b.tier] ||
      bonusOf(b) - bonusOf(a) || scoreOf(b) - scoreOf(a);
    const heads = new Map<number, BillingChannel>();
    for (const c of [...eligibleRaw].sort(groupCmp)) {
      const g = preferIndex(c, preferBands);
      if (!heads.has(g)) heads.set(g, c);
    }
    const keyOf = new Map(eligibleRaw.map((c) => {
      const g = preferIndex(c, preferBands);
      const rep = heads.get(g)!;
      return [channelKey(c), [g < preferBands.length ? 0 : 1, -bonusOf(rep), -scoreOf(rep), g,
        marginalCostRank(c), TIER_RANK[c.tier], -bonusOf(c), -scoreOf(c)]] as const;
    }));
    const kOf = (c: BillingChannel) => keyOf.get(channelKey(c))!;
    const firstDiff = (a: BillingChannel, b: BillingChannel) => kOf(a).findIndex((v, i) => v !== kOf(b)[i]);
    const sortedByKey = [...eligibleRaw].sort((a, b) => { const i = firstDiff(a, b); return i === -1 ? 0 : kOf(a)[i] - kOf(b)[i]; });
    // spread runs tied on the FULL learned key (bonus/score included) — a warm score or live probe
    // bonus still decides its tie exactly as before; the spread rotates only the residual all-equal runs.
    eligible = spreadFrontierTies(sortedByKey, task, prefer, (a, b) => firstDiff(a, b) === -1);
    spreadDecided = channelKey(eligible[0]) !== channelKey(sortedByKey[0]);
    const w = eligible[0];
    const ru = channelKey(staticWinner) !== channelKey(w) ? staticWinner : eligible[1];
    // Phase 34 ROUTE-17: first-differing-key markers — probe when a rep or intra bonus key decided.
    const diffKey = ru ? firstDiff(w, ru) : -1;
    const probe = diffKey === 1 || diffKey === 6;
    if (probe) {
      learnedChosen = `via exploration probe (dispatches=${cellOf(profile, task.shape, channelKey(w), w.channel)?.dispatches ?? 0} < ${cap})`;
    } else if (diffKey === 2 || diffKey === 7) {
      const n = cellOf(profile, task.shape, channelKey(w), w.channel)?.n ?? 0;
      learnedChosen = `via learned score ${scoreOf(w).toFixed(3)} (n=${n}) over ${channelKey(ru)} ${scoreOf(ru).toFixed(3)}`;
    }
    if (channelKey(staticWinner) !== channelKey(w)) {
      deviation = { static: channelKey(staticWinner), chosen: channelKey(w), score: scoreOf(w), staticScore: scoreOf(staticWinner), n: cellOf(profile, task.shape, channelKey(w), w.channel)?.n ?? 0, ...(probe ? { explore: true as const } : {}) };
    }
  } else {
    const sortedStatic = eligibleRaw.sort(staticCmp); // ROUTE-07/09: the v1.5 key order, spread applied as the last key
    eligible = spreadStatic(sortedStatic);
    spreadDecided = channelKey(eligible[0]) !== channelKey(sortedStatic[0]);
  }
  const resolved = resolvedFloor(task, cfg);
  const bound =
    resolved?.source === "task" ? `floor ${resolved.tier} (task hint${src})` :
    resolved ? `floor ${resolved.tier} (config floors)` :
    "tier cheap (default)";
  // name the key that actually broke the tie: prefer outranks the marginal-cost/tier keys, so if the
  // winner matched a prefer entry, prefer decided it — not "cheapest sufficient tier" (ROUTE-03, WR-01)
  // a spread-decided winner is never inside a prefer band (the spread skips those runs), so the
  // three arms below are mutually exclusive by construction
  const chosenBy = learnedChosen || (spreadDecided ? "via frontier spread"
    : prefer && preferIndex(eligible[0], prefer) < prefer.length ? "via prefer" : "cheapest sufficient tier");
  return selection(eligible, `${degraded}${bound}, marginal-cost auto (${chosenBy})`, deviation);
}

/**
 * Rule 8 (row 502; D-2187 add.363): on a line by complexity, the groups a later choice may draw from, in
 * order (own group, then stronger nearest first; else the nearest weaker one). Read from the task and the
 * line alone — the offered channels before the in-run exclusion, as route() reads its members — never from
 * the attempt before. Undefined for any other pool and for open routing, which keep their code path.
 */
function lineGroups(task: Task, cfg: TickmarkrConfig, channels: BillingChannel[], exclude?: ReadonlySet<string>): BillingChannel[][] | undefined {
  const pool = taskPool(task, cfg);
  if (pool?.mode !== "complexity") return undefined;
  const team = fleetOrder(cfg, task);
  if (team) channels = orderTeam(channels, team);
  const taskFloor = task.routingHints?.floor;
  const prefActive = !!(cfg.routing.allow || cfg.routing.deny);
  const members = pool.channels
    .map((id) => channels.find((c) => channelKey(c) === id))
    .filter((c): c is BillingChannel => c !== undefined && (!taskFloor || TIER_RANK[c.tier] >= TIER_RANK[taskFloor])
      && (!prefActive || disallowedBy(c.identity ? { adapter: c.adapter, model: c.model, identity: c.identity } : { adapter: c.adapter, model: c.model }, cfg.routing) === null));
  return retryGroups({
    task, members, excluded: exclude?.size ? channelExclusion(channels, exclude) : () => false,
    hardFrom: cfg.routing.hardFrom ?? HARD_FROM_DEFAULT, similarWithin: cfg.routing.similarWithin ?? SIMILAR_WITHIN_DEFAULT,
  });
}

function candidatePool(
  current: Assignment,
  task: Task,
  cfg: TickmarkrConfig,
  channels: BillingChannel[],
  tried: string[],
  tierPredicate: (tier: Tier) => boolean,
  exclude?: ReadonlySet<string>,
  groups?: BillingChannel[][],
): BillingChannel[] {
  // D-718: tried/escalated/demoted keys share channelExclusion's meaning, resolved against every offered
  // channel; the provider-outage rule below still reads the raw-key remainder exactly as before.
  const excluded = channelExclusion(channels, [...(exclude ?? []), ...tried]);
  channels = channels.filter((c) => !exclude?.has(channelKey(c)) && inTaskPool(task, cfg, channelKey(c)));
  const triedKeys = new Set(tried);
  // excludeAdapter is expanded by the daemon into every channel key of the failed adapter. Once that
  // complete set is present, the outage follows the current served provider across gateway aliases.
  const currentAdapterExcluded = channels.some((c) => c.adapter === current.adapter)
    && channels.filter((c) => c.adapter === current.adapter).every((c) => triedKeys.has(channelKey(c)));
  const currentChannel = channels.find((c) => c.adapter === current.adapter && c.model === current.model);
  const excludedProvider = currentAdapterExcluded ? routingModelProvider(current.model, currentChannel?.vendor) : undefined;
  // Rule 8 (row 502; D-2187 add.363): on a line by complexity only the allowed groups' models are candidates —
  // the task's own group or a stronger one while either can take it. A tried model still counts as able, so an
  // own group all tried leaves nothing here rather than opening a weaker group. Applied to the RESULT only: the
  // provider-outage read above keeps the whole pool, so a filtered-out sibling neither fakes nor hides an outage.
  const allowed = groups && new Set(groups.flat().map(channelKey));
  return channels.filter((c) => !excluded(c)
    && (!excludedProvider || routingModelProvider(c.model, c.vendor) !== excludedProvider)
    && tierPredicate(c.tier)
    && (!allowed || allowed.has(channelKey(c))));
}

function rankFailoverCandidates(
  pool: BillingChannel[],
  task: Task,
  cfg: TickmarkrConfig,
  profile?: RoutingProfile,
  groups?: BillingChannel[][],
): BillingChannel[] {
  if (groups) {
    // Rule 8 (row 502; D-2187 add.363): the own group first, then the stronger groups nearest first, each
    // group's models rotated by the task's hash (before the tried are removed), with no learned key.
    const k = spreadOffset(task);
    const order = groups.flatMap((g) => [...g.slice(k % g.length), ...g.slice(0, k % g.length)]).map(channelKey);
    return order.flatMap((key) => pool.filter((c) => channelKey(c) === key));
  }
  const team = fleetOrder(cfg, task);
  if (team) return orderTeam(pool, team);
  const scores = new Map(pool.map((c) => [channelKey(c), profile ? learnedScore(profile, task.shape, channelKey(c), c.channel, { availWeight: cfg.routing.learnedTuning?.availWeight }) : 0]));
  const scoreOf = (c: BillingChannel) => scores.get(channelKey(c))!;
  return pool.sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || marginalCostRank(a) - marginalCostRank(b) || scoreOf(b) - scoreOf(a));
}

export function nextChannel(
  current: Assignment,
  task: Task,
  cfg: TickmarkrConfig,
  channels: BillingChannel[],
  tried: string[],
  profile?: RoutingProfile,
  exclude?: ReadonlySet<string>,
): Assignment | null {
  // already cheapest-sufficient: TIER_RANK asc is the PRIMARY key so escalation climbs one band at a time.
  // Do NOT "unify" this onto route()'s key order (marginal-cost first) — that reverses climb-one-band on mixed fleets (ROUTE-02, D2).
  // ROUTE-13: learnedScore is the STRICTLY-LAST key — within-band tiebreak only. Precomputed
  // outside the comparator (Pitfall 1), never arithmetic-combined with the band keys, no
  // profile-dependent filter. NO exploration bonus here (route():110 has one; a probe on the
  // failure path would spend a real retry). Absent profile ⇒ every score is 0 ⇒ third key
  // all-ties ⇒ the stable sort preserves the exact v1.7 candidate ORDER.
  const groups = lineGroups(task, cfg, channels, exclude);
  const pool = candidatePool(current, task, cfg, channels, tried, (tier) => TIER_RANK[tier] >= TIER_RANK[current.tier], exclude, groups);
  const candidates = rankFailoverCandidates(pool, task, cfg, profile, groups);
  return candidates.length ? toAssignment(candidates[0]) : null;
}

/** Route a repair of existing work. The worker pool has already passed live role admission. */
export function routeRepair(input: {
  source?: Assignment;
  fixed: boolean;
  pinChanged?: boolean;
  graph?: readonly Task[];
  task: Task;
  cfg: TickmarkrConfig;
  channels: BillingChannel[];
  exclude: ReadonlySet<string>;
  tried: string[];
  banned: (channel: string) => string | undefined;
  reviewer: (author: Assignment) => string | null | undefined;
  profile?: RoutingProfile;
}): { assignment: Assignment; reviewer?: string; reason: string } | { reason: string } {
  const { source, fixed, task, cfg, channels, exclude, tried, banned, reviewer, profile } = input;
  const key = source && channelKey(source);
  const sourceName = key ?? "unknown author channel";
  const seen = channelExclusion(channels, tried);
  let current = false;
  const ban = key && banned(key);
  const blocker = () => current ? "would leave no independent reviewer"
    : ban ? `is banned after identical ${ban} failures` : "is unavailable or excluded from worker routing";
  const excluded = new Set(exclude);
  try {
    for (;;) {
      const { candidates, tryFirst } = selectWorkers(task, cfg, channels, profile, excluded, { noExplore: true }, input.graph);
      const rank = (c: BillingChannel) => channelKey(c) === key ? -1 : Number(seen(c));
      for (const c of candidates.sort((a, b) => rank(a) - rank(b))) {
        const author = channelKey(c) === key;
        if ((!author && fixed) || banned(channelKey(c))) continue;
        if (author) current = true;
        const assignment = toAssignment(c);
        const pick = reviewer(assignment);
        if (pick !== null) return { assignment, reviewer: pick,
          reason: author ? "current author is routable" : `fallback because ${sourceName} ${blocker()}` };
      }
      // An enacted try-first hint can lose its reviewer. Re-enter the same
      // selector with that seat excluded, just like an unavailable hint.
      if (fixed || !tryFirst || input.pinChanged) break;
      excluded.add(channelKey(candidates[0]));
    }
  } catch (error) {
    if (!(error instanceof RoutingError)) throw error;
    return { reason: `${fixed ? "uphold" : "repair"} route refused for ${sourceName}: ${error.message}. No worker route preserves an independent reviewer.` };
  }
  const consequence = current ? "" : ". The reviewer pool cannot be preserved through that route";
  return { reason: `${fixed ? "uphold" : "repair"} route refused because ${sourceName} ${blocker()}${consequence}`
    + (fixed ? ". Refusing the ladder." : ". No lawful replacement preserves independent review.") };
}

export type ClimbPick = Assignment & {
  climbed: boolean;
  reason?: string;
};
export type ClimbResult = ClimbPick;

function makeClimbPick(assignment: Assignment, climbed: boolean, reason?: string): ClimbPick {
  const pick: ClimbPick = {
    adapter: assignment.adapter,
    model: assignment.model,
    channel: assignment.channel,
    tier: assignment.tier,
    climbed,
    ...(climbed ? {} : { reason }),
  };
  Object.defineProperty(pick, "assignment", {
    get() {
      return {
        adapter: this.adapter,
        model: this.model,
        channel: this.channel,
        tier: this.tier,
      };
    },
    enumerable: false,
  });
  return pick;
}

/**
 * v2.5.4 OBS-986 (ES-1): climb one tier on request when untried channels exist in higher tiers.
 * With routing.escalateTier on, returns the cheapest untried live channel strictly above current.tier,
 * ordered as nextChannel orders (tier, then marginal cost, learned score strictly last), flagged climbed: true.
 * When the knob is off, when current is frontier, or when no higher tier has an untried channel,
 * returns nextChannel's same-or-higher pick flagged climbed: false naming the reason.
 */
export function climbChannel(
  current: Assignment,
  task: Task,
  cfg: TickmarkrConfig,
  channels: BillingChannel[],
  tried: string[],
  profile?: RoutingProfile,
  exclude?: ReadonlySet<string>,
): ClimbPick | null {
  const escalateOn = cfg.routing.escalateTier !== "off";
  if (!escalateOn) {
    const pick = nextChannel(current, task, cfg, channels, tried, profile, exclude);
    return pick ? makeClimbPick(pick, false, "routing.escalateTier knob is off") : null;
  }

  if (current.tier === "frontier") {
    const pick = nextChannel(current, task, cfg, channels, tried, profile, exclude);
    return pick ? makeClimbPick(pick, false, "no higher tier") : null;
  }

  const groups = lineGroups(task, cfg, channels, exclude);
  const higherPool = candidatePool(current, task, cfg, channels, tried, (tier) => TIER_RANK[tier] > TIER_RANK[current.tier], exclude, groups);
  if (higherPool.length > 0) {
    const candidates = rankFailoverCandidates(higherPool, task, cfg, profile, groups);
    return makeClimbPick(toAssignment(candidates[0]), true);
  }

  const pick = nextChannel(current, task, cfg, channels, tried, profile, exclude);
  return pick ? makeClimbPick(pick, false, "no higher tier has an untried channel") : null;
}
