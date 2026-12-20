import { claudeBaseUrl } from "../adapters/claude-code.js";
import { type BillingChannel, channelKey } from "../adapters/types.js";
import { TIER_RANK } from "../config/config.js";
import { SHAPES, type Task } from "../graph/schema.js";
import { marginalCostRank, route, RoutingError } from "../route/router.js";
import { resolveSeats } from "../route/seat-resolver.js";
import { clean } from "./draw.js";
import type { Inventory } from "./inventory.js";
import { checkers, type FleetModel, sampleTask } from "./model.js";

export const PREFERENCES = ["quality", "balanced", "economy", "throughput"] as const;
export type Preference = typeof PREFERENCES[number];
const basis = {
  quality: "Highest declared tier, then recorded score where comparable",
  balanced: "Production router order",
  economy: "Lowest marginal billing rank, then lowest tier meeting the floor",
  throughput: "Spread work across adapters, then prefer recorded speed where comparable",
};

// A configured subscription does not override evidence of API billing.
// Evaluate once per preview, not on every task or sort comparison.
export function subscriptionFilter(fleet: FleetModel) {
  const codexApi = process.env.OPENAI_BASE_URL || process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY;
  const claudeApi = process.env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN
    || fleet.cfg.cliproxy?.baseUrl || (fleet.inputs.adapters.some(a => a.id === "claude-code") && claudeBaseUrl()?.baseUrl);
  return (c: BillingChannel) => c.channel === "sub" && fleet.health?.[c.adapter]?.modelBilling?.[c.model] !== "api"
    && !(c.adapter === "codex" && codexApi) && !(c.adapter === "claude-code" && claudeApi);
}

// Restrict every pool before asking the production resolver, not just workers.
// A recommendation is a preview among already configured paths, not a qualification.
export type OutcomeRanker = (task: Task, channel: BillingChannel) => number | undefined;
export function recommend(fleet: FleetModel, inventory: Inventory, preference: Preference, paid = false, tasks?: Task[], rank?: OutcomeRanker, purpose: "team" | "direct" = "team") {
  const { cfg, health } = fleet;
  const proven = new Set(inventory.adapters.flatMap(a => a.models.filter(m => m.tier && !m.blocked && m.auth === "passed" && m.probeAge === "fresh"
    && !m.drift && m.available !== "hidden" && m.available !== "missing").map(m => `${a.adapter}:${m.model}`)));
  const subscription = subscriptionFilter(fleet);
  const eligible = (c: BillingChannel) => proven.has(channelKey(c)) && (paid || subscription(c));
  const pools = { worker: fleet.pools.worker.filter(eligible), judge: fleet.pools.judge.filter(eligible),
    review: fleet.pools.review.filter(eligible), consult: fleet.pools.consult.filter(eligible) };
  const restricted = { ...fleet, pools, authorChannels: fleet.authorChannels.filter(eligible) };
  const consultSeat = resolveSeats({ role: "consult", cfg, health, pool: pools.consult, pin: cfg.consult }).pick;
  const consult = consultSeat && pools.consult.some(c => channelKey(c) === channelKey(consultSeat)) ? channelKey(consultSeat) : null;
  const graph = tasks ?? SHAPES.map((shape, i) => sampleTask(shape, i));
  const load = new Map<string, number>();
  const lines = graph.map(task => {
    const entry = cfg.routing.map[task.shape];
    const pin = task.routingHints?.pin ?? entry?.pin;
    const pinned = pin ? `${pin.via}:${pin.model}` : undefined;
    const floor = Math.max(TIER_RANK[cfg.routing.floors[task.shape] ?? "cheap"], TIER_RANK[task.routingHints?.floor ?? "cheap"]);
    const gaps: string[] = [];
    const draw = (pool: BillingChannel[], exclude?: Set<string>) => {
      try { return route(task, cfg, pool, undefined, undefined, exclude, { noExplore: true }, graph); }
      catch (e) { if (e instanceof RoutingError) return undefined; throw e; }
    };
    const current = draw(fleet.pools.worker);
    const before = current ? channelKey(current.assignment) : null;
    const workers = pools.worker.filter(c => TIER_RANK[c.tier] >= floor && (!pinned || pinned === channelKey(c)));
    const exclude = new Set<string>();
    const candidates = [];
    while (exclude.size < workers.length) {
      const pick = draw(workers, exclude);
      if (!pick) break;
      const worker = channelKey(pick.assignment);
      if (exclude.has(worker)) break;
      exclude.add(worker);
      const author = workers.find(c => channelKey(c) === worker)!;
      const { judge, independent, reviewer } = purpose === "direct"
        ? { judge: null, independent: false, reviewer: null } : checkers(restricted, author, task);
      if (purpose === "team" && !reviewer) { gaps.push(`${worker}: no independent reviewer at floor`); continue; }
      const liveJudge = pools.judge.some(c => channelKey(c) === judge) ? judge : null;
      const fact = health?.[author.adapter]?.modelFacts?.[author.model];
      const speed = fact?.as === (author.identity ?? author.model) && Number.isFinite(fact.speed) ? fact.speed : undefined;
      candidates.push({ worker, reviewer, judge: liveJudge, independentJudge: independent && !!liveJudge,
        tier: author.tier, channel: author.channel, score: author.score, speed, why: pick.provenance,
        adapter: author.adapter, cost: marginalCostRank(author), observed: rank?.(task, author) });
    }
    // Preserve router order on ties or incomplete measurements. No fallback
    // below a floor or outside an explicit pool or pin.
    const scored = candidates.every(c => c.score !== undefined), timed = candidates.every(c => c.speed !== undefined);
    // No partial comparison: a cold rival cannot lose to a model just because it has more history.
    const measured = candidates.every(c => Number.isFinite(c.observed));
    candidates.sort((a, b) => {
      const quality = TIER_RANK[b.tier] - TIER_RANK[a.tier];
      const evidence = measured ? b.observed! - a.observed! : 0;
      switch (preference) {
        case "quality": return quality || evidence || (scored ? b.score! - a.score! : 0);
        case "economy": return a.cost - b.cost || -quality || evidence;
        case "throughput": return (load.get(a.adapter) ?? 0) - (load.get(b.adapter) ?? 0) || (timed ? b.speed! - a.speed! : 0);
        default: return measured ? a.cost - b.cost || -quality || evidence : 0;
      }
    });
    const [primary, ...alternatives] = candidates;
    if (primary) {
      load.set(primary.adapter, (load.get(primary.adapter) ?? 0) + 1);
      if (purpose === "team" && !primary.judge) gaps.push("no eligible judge");
      else if (purpose === "team" && !primary.independentJudge) gaps.push("judge is not independent");
    } else gaps.push(pinned ? `protected pin ${pinned} unavailable under policy` : purpose === "direct" ? "no eligible worker" : "no eligible worker with independent review");
    return { task: tasks ? task.id : task.shape, shape: task.shape, pinned, before, primary: primary ?? null, alternatives, gaps };
  });
  return { preference, basis: basis[preference], paid, scope: tasks ? "compiled tasks" : "sample by shape", consult, lines };
}

export function recommendationText(view: ReturnType<typeof recommend>): string {
  return [`Fleet preview · ${view.preference} · ${view.paid ? "paid APIs allowed" : "subscriptions only"} · ${view.scope}`,
    `${view.basis}. No saved changes. Consult: ${view.consult ?? "gap"}.`, ...view.lines.flatMap(l => [
      `${l.task}${l.pinned ? " (pinned)" : ""}: ${l.before ?? "none"} → ${l.primary?.worker ?? "gap"}${l.primary ? ` · ${l.primary.channel} · judge ${l.primary.judge ?? "gap"} · review ${l.primary.reviewer}${l.primary.observed !== undefined ? ` · local evidence ${l.primary.observed.toFixed(3)}` : ""}` : ""}`,
      ...l.alternatives.map(a => `  alternative ${a.worker} (${a.channel}) · review ${a.reviewer}`), ...l.gaps.map(g => `  gap: ${g}`),
    ])].map(clean).join("\n");
}
