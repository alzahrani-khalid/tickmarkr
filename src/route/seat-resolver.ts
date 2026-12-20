// Queue row 367 Phase 1 R1 (D-2187 condition 1): the ONE seat resolver. The run's acceptance judge
// (primary, failover and adjudicating seat), the review gate's reviewer pick, the escalation consult's
// seat walk and `tickmarkr fleet --pick` (pickRole) all rank through resolveSeats; no other ranking of
// those seats remains at those seams. Pure: it reads the pool, the configuration and the doctor cache it
// is handed and imports nothing from src/gates, src/run or src/cli. Review preserves its base order
// when no preference entry matches an eligible seat.
import { seatRoleRefusal } from "../adapters/seat-permissions.js";
import { SHIPPED_CLI_CATALOG } from "../adapters/catalog.js";
import type { Assignment, AuthHealth, BillingChannel, WorkerAdapter } from "../adapters/types.js";
import { channelKey } from "../adapters/types.js";
import { type TickmarkrConfig, TIER_RANK, type Tier } from "../config/config.js";
import { type Disallowed, disallowedBy, exclusionCollector, modelProvider, observedSeat, type PreferenceRole } from "./preference.js";
import { marginalCostRank, preferIndex, rankPreferredChannels, reviewPreferenceTieBreak } from "./router.js";

/** A seat a role can draw: a pool channel, or a configured pin that may sit outside the pool. */
export interface Seat { adapter: string; model: string; identity?: string; vendor?: string }

// Row 367 R1: the closed skip reasons, in the order they are checked; the first that applies is reported.
export const SKIP_REASONS = [
  "denied", "not-configured", "not-installed", "adapter-unauthed", "model-unavailable",
  "excluded-vendor", "unknown-vendor", "author", "below-floor", "excluded",
] as const;
export type SkipReason = typeof SKIP_REASONS[number];
export interface SeatSkip { entry: string; channel?: string; reason: SkipReason; detail?: string }

export interface SeatResolution<S> {
  pick: S | null;
  /** The role's seats in the order the role draws from them; the pick is first. */
  ranked: S[];
  /** Preference entries the pick passed over (review and consult only; needs `adapters`). */
  skips: SeatSkip[];
  /** Review gate: the pick's 1-based place in the preference ranking and that ranking's size. */
  seat?: { seat: number; count: number };
  /** Judge: the configured judge the operator's routing disallows — the base refusal, no pick. */
  disallowed?: Disallowed;
  /** Judge or consult pin refused by the adapter's role permissions. */
  pinRefusal?: string;
  /** Judge-only exclusion of the configured seat, including the authored list. */
  judgeRoleDeny?: { channel: string; path: string; entry: string };
}

/** The configured view skip rows read: without adapters no skip row is computed. */
interface ConfiguredView { cfg?: TickmarkrConfig; adapters?: readonly WorkerAdapter[]; health?: Record<string, AuthHealth> | null }

export interface WorkerSeatRequest { role: "worker"; pool: readonly BillingChannel[] }

/**
 * Review. With `author` it is the review gate's reviewer (pickReviewer): cross-vendor, cross-provider
 * and cross-base-model against every author, a known vendor, and the author-tier floor. Lawful seats
 * rank by the effective review order. Without an author, preference is strict.
 */
export interface ReviewSeatRequest extends ConfiguredView {
  role: "review";
  pool: readonly BillingChannel[];
  prefer: readonly string[];
  author?: Assignment;
  authors?: readonly string[];
  authorChannels?: readonly BillingChannel[];
  floor?: Tier;
  exclude?: readonly string[];
  history?: readonly string[];
  demoted?: ReadonlySet<string>;
  medians?: ReadonlyMap<string, number>;
  excludeVendors?: ReadonlySet<string>;
  eligible?: (c: BillingChannel) => boolean;
}

/** Consult: strict preference order; the run's configured pin is appended last (Q-b). */
export interface ConsultSeatRequest<C extends Seat> extends ConfiguredView {
  role: "consult";
  cfg: TickmarkrConfig;
  pool: readonly C[];
  pin?: { adapter: string; model: string };
  excludeVendors?: ReadonlySet<string>;
  eligible?: (c: C) => boolean;
}

/** Judge: the configured judge, then an independent automatic pick, then the annotated same-vendor fallback. */
export interface JudgeSeatRequest {
  role: "judge";
  cfg: TickmarkrConfig;
  pool: readonly BillingChannel[];
  health?: Record<string, AuthHealth> | null;
  /** Queue row 624(b): discovered identities, independent of the role candidate pool. */
  authorChannels?: readonly BillingChannel[];
  /** Further channels for callers still using role pools to resolve identity. */
  authorPool?: readonly BillingChannel[];
  authors: readonly string[];
  stage?: JudgeStage;
}

/** The judge's draw: the primary, or the seat a failover (the flaked judge) or an adjudication (the primary) must avoid. */
export type JudgeStage = { kind: "primary" } | { kind: "failover" | "adjudicate"; avoid: string };

// FLEET-05: canonical base-model identity = the segment after the last "/".
export function modelId(model: string): string {
  return model.slice(model.lastIndexOf("/") + 1);
}

export function unresolvedAuthorKeys(channels: readonly BillingChannel[], authors: readonly string[]): string[] {
  return authors.filter((key) => !channels.some((c) => channelKey(c) === key));
}

/** OBS-1033: the vendors of the seats that authored commits inside the accumulated diff. */
export function carriedAuthorVendors(channels: readonly BillingChannel[], carriedAuthors: readonly string[] = []): Set<string> {
  const vendors = new Set<string>();
  for (const key of carriedAuthors) {
    for (const c of channels.filter((c) => channelKey(c) === key)) vendors.add(c.vendor);
  }
  return vendors;
}

export function isIndependentJudge(seat: BillingChannel, authorVendors: ReadonlySet<string>, authors: readonly string[]): boolean {
  return !!seat.vendor && seat.vendor !== "unknown"
    && !authorVendors.has("unknown") && !authorVendors.has("")
    && !authorVendors.has(seat.vendor) && !authors.includes(channelKey(seat));
}

/** Which axis a reviewer shares with an author; null when the two are diverse. */
function sharedAxis(c: BillingChannel, a: BillingChannel): string | null {
  if (c.vendor === a.vendor) return `vendor ${c.vendor}`;
  if (modelProvider(c.model, c.vendor) === modelProvider(a.model, a.vendor)) return `provider ${modelProvider(c.model, c.vendor)}`;
  if (modelId(c.model) === modelId(a.model)) return `base model ${modelId(c.model)}`;
  return null;
}

const dedupe = <S extends Seat>(seats: readonly S[]): S[] => {
  const seen = new Set<string>();
  return seats.filter((s) => {
    if (seen.has(channelKey(s))) return false;
    seen.add(channelKey(s));
    return true;
  });
};

export function resolveSeats(req: WorkerSeatRequest): SeatResolution<BillingChannel>;
export function resolveSeats(req: ReviewSeatRequest): SeatResolution<BillingChannel>;
export function resolveSeats<C extends Seat>(req: ConsultSeatRequest<C>): SeatResolution<C | Seat>;
export function resolveSeats(req: JudgeSeatRequest): SeatResolution<BillingChannel | Seat>;
export function resolveSeats(
  req: WorkerSeatRequest | ReviewSeatRequest | ConsultSeatRequest<Seat> | JudgeSeatRequest,
): SeatResolution<Seat> {
  switch (req.role) {
    // Worker seats are routed per task by route(); the resolver lists the pool and picks none.
    case "worker": return { pick: null, ranked: [...req.pool], skips: [] };
    case "review": return resolveReview(req);
    case "consult": return resolveConsult(req);
    case "judge": return resolveJudge(req);
  }
}

interface Eligibility { reason: SkipReason; detail?: string }

// Queue row 624(a): one review entry matcher for routing and plan. Qualified channels
// come first, then known adapters (shipped catalog and configured tiers), then exact model IDs.
// Doctor identities are outside this grammar.
export function reviewEntryMatcher(
  cfg?: TickmarkrConfig,
): (entry: string, seat: Seat) => boolean {
  const declared = Object.keys(cfg?.tiers ?? {});
  const adapters = new Set([...SHIPPED_CLI_CATALOG.map((entry) => entry.id), ...declared]);
  return (entry, seat) => {
    if (entry === channelKey(seat)) return true;
    if (adapters.has(entry)) return entry === seat.adapter;
    const colon = entry.indexOf(":");
    if (colon >= 0 && adapters.has(entry.slice(0, colon))) return false;
    return entry === seat.model;
  };
}

function reviewPreferRank(
  prefer: readonly string[], cfg?: TickmarkrConfig,
): (seat: Seat) => number {
  const matches = reviewEntryMatcher(cfg);
  return (seat) => {
    const index = prefer.findIndex((entry) => matches(entry, seat));
    return index === -1 ? prefer.length : index;
  };
}

function resolveReview(req: ReviewSeatRequest): SeatResolution<BillingChannel> {
  const { pool, prefer, author } = req;
  const excludeVendors = req.excludeVendors ?? new Set<string>();
  if (!author) {
    // fleet --pick review at the base: strict preference, no author, no floor.
    const rank = reviewPreferRank(prefer, req.cfg);
    const ranked = pool.filter((c) => !seatRoleRefusal(c.adapter, "review") && !excludeVendors.has(c.vendor) && (req.eligible?.(c) ?? true) && rank(c) < prefer.length)
      .sort((a, b) => rank(a) - rank(b) || reviewPreferenceTieBreak(a, b));
    const pick = ranked[0] ?? null;
    return {
      pick, ranked,
      skips: skipRows(req, pool, "review", prefer, pick, pick ? rank(pick) : prefer.length,
        pick ? (c) => reviewPreferenceTieBreak(c, pick) : undefined, (c) => strictIneligible(c, excludeVendors)),
    };
  }
  return effectiveReviewPool(req);
}

/** Both plan and the gate draw from this pool. Preferences rank all eligible seats, including
 * unlisted ones. A closure may retain a member of that same set after the task filters run. */
export function effectiveReviewPool(req: ReviewSeatRequest, retain?: string): SeatResolution<BillingChannel> & { pickReason?: string } {
  const { pool, prefer, author, exclude = [], excludeVendors = new Set<string>() } = req;
  const authors = req.authors ?? (author ? [channelKey(author)] : []);
  const authorChannels = authors.map((key) => (req.authorChannels ?? pool).find((c) => channelKey(c) === key));
  const floor = author && (!req.floor || TIER_RANK[author.tier] > TIER_RANK[req.floor]) ? author.tier : req.floor;
  // The diversity filter runs BEFORE preference ranking, so prefer cannot resurrect an excluded channel.
  const ineligible = (c: BillingChannel): Eligibility | null => {
    if (excludeVendors.has(c.vendor)) return { reason: "excluded-vendor", detail: c.vendor };
    if (c.vendor === "unknown") return { reason: "unknown-vendor" };
    for (const [i, a] of authorChannels.entries()) {
      if (a && req.authorChannels && (!a.vendor || a.vendor === "unknown")) {
        return { reason: "unknown-vendor", detail: `author ${authors[i]} has no known vendor` };
      }
      const axis = a ? sharedAxis(c, a) : null;
      if (axis) return { reason: "author", detail: `shares ${axis} with author ${authors[i]}` };
    }
    if (floor && TIER_RANK[c.tier] < TIER_RANK[floor]) return { reason: "below-floor", detail: `${c.tier} below the ${floor} floor` };
    if (exclude.includes(channelKey(c))) return { reason: "excluded" };
    return null;
  };
  // Queue row 624(b): candidate ranking requires every lifetime author to resolve.
  if (authorChannels.some((c) => !c)) {
    return { pick: null, ranked: [], skips: skipRows(req, pool, "review", prefer, null, prefer.length, undefined, ineligible) };
  }
  const rank = reviewPreferRank(prefer, req.cfg);
  const eligible = pool.filter((c) => !seatRoleRefusal(c.adapter, "review") && ineligible(c) === null);
  const listed = (c: BillingChannel) => rank(c) < prefer.length;
  const hasListed = eligible.some(listed);
  // Keep the preference-band numbering used in review pick receipts.
  const byPreference = [...eligible].sort((a, b) => rank(a) - rank(b) || reviewPreferenceTieBreak(a, b));
  const demoted = req.demoted ?? new Set<string>();
  const history = req.history ?? [];
  const preferenceReason = "review.prefer order";
  const demotion = { rank: (c: BillingChannel) => Number(demoted.has(channelKey(c))), reason: "non-demoted reviewer" };
  // Queue row 624(a): after eligibility, the closed sort key is listed status, demotion,
  // first matching entry, median (unmeasured first), then least recent use. Closure retention
  // requires equality on all five keys. Without an eligible match, use the base sort and retention.
  const priorities = [
    ...(hasListed ? [
      { rank: (c: BillingChannel) => Number(!listed(c)), reason: preferenceReason },
      demotion,
      { rank, reason: preferenceReason },
    ] : [demotion]),
    { rank: (c: BillingChannel) => req.medians?.get(channelKey(c)) ?? -1, reason: "review duration ranking (unmeasured first, then shortest median)" },
    { rank: (c: BillingChannel) => history.lastIndexOf(channelKey(c)), reason: "least recently used reviewer" },
  ];
  const decidingPriority = (a: BillingChannel, b: BillingChannel) => priorities.find((p) => p.rank(a) !== p.rank(b));
  const ranked = [...(hasListed ? eligible : byPreference)].sort((a, b) => {
    const priority = decidingPriority(a, b);
    return priority ? priority.rank(a) - priority.rank(b) : 0;
  });
  const winner = ranked[0];
  const kept = retain === undefined ? -1 : ranked.findIndex((c) => channelKey(c) === retain && c.vendor
    && (!hasListed || !decidingPriority(c, winner)));
  if (kept > 0) {
    const [retained] = ranked.splice(kept, 1);
    ranked.unshift(retained);
  }
  const pick = ranked[0] ?? null;
  // Explain a later seat against the preference leader it displaced. The next-ranked seat
  // may have displaced that leader for the same reason, and would conceal it as a tie.
  const alternative = hasListed || pick === byPreference[0] ? ranked[1] : byPreference[0];
  const pickReason = kept >= 0 ? "kept lawful closure seat" : pick && alternative
    ? decidingPriority(pick, alternative)?.reason ?? (hasListed ? "stable review pool order" : "review preference, tier and cost order") : "only eligible reviewer";
  return {
    pick, ranked, ...(pick ? { pickReason } : {}),
    skips: skipRows(req, pool, "review", prefer, pick, pick ? rank(pick) : prefer.length,
      pick ? (c) => reviewPreferenceTieBreak(c, pick) : undefined, ineligible),
    ...(pick ? { seat: { seat: byPreference.indexOf(pick) + 1, count: byPreference.length } } : {}),
  };
}

export function reviewPreferenceFallback(
  c: BillingChannel, prefer: readonly string[], cfg?: TickmarkrConfig,
): string | undefined {
  return prefer.length > 0 && reviewPreferRank(prefer, cfg)(c) === prefer.length ? "eligible outside review.prefer" : undefined;
}

const strictIneligible = (c: Seat, excludeVendors?: ReadonlySet<string>): Eligibility | null =>
  c.vendor !== undefined && excludeVendors?.has(c.vendor) ? { reason: "excluded-vendor", detail: c.vendor } : null;

function resolveConsult(req: ConsultSeatRequest<Seat>): SeatResolution<Seat> {
  const { cfg } = req;
  const prefer = cfg.consult.prefer ?? [];
  const pinRefusal = req.pin && seatRoleRefusal(req.pin.adapter, "consult");
  const allowed = (s: Seat) => !seatRoleRefusal(s.adapter, "consult") && disallowedBy(s, cfg.routing, "consult") === null;
  // Rank only exact live models from the role-scoped pool, strictly by preference.
  const preferred = rankPreferredChannels(
    req.pool.filter((c) => !strictIneligible(c, req.excludeVendors) && (req.eligible?.(c) ?? true) && allowed(c)), prefer,
  );
  // The pin carries its cached identity and passes the same policy check as every prefer entry.
  const ranked = [...preferred, ...(req.pin ? [observedSeat(req.health, req.pin.adapter, req.pin.model)] : [])].filter(allowed);
  const pick = ranked[0] ?? null;
  // A pin pick means every preference entry was passed over.
  const fromPrefer = preferred.length ? pick : null;
  const at = fromPrefer ? preferIndex(fromPrefer, prefer) : prefer.length;
  return {
    pick, ranked, ...(pinRefusal ? { pinRefusal } : {}),
    skips: skipRows(req, req.pool, "consult", prefer, fromPrefer, at, undefined, (c) => strictIneligible(c, req.excludeVendors)),
  };
}

function resolveJudge(req: JudgeSeatRequest): SeatResolution<BillingChannel | Seat> {
  const { cfg } = req;
  const pinRefusal = seatRoleRefusal(cfg.judge.adapter, "judge");
  if (pinRefusal) return { pick: null, ranked: [], skips: [], pinRefusal };
  const judgeKey = channelKey(cfg.judge);
  const judgeSeat = observedSeat(req.health, cfg.judge.adapter, cfg.judge.model);
  const exclusions = exclusionCollector(judgeSeat, cfg.routing, "judge");
  const isJudgeDeny = (exclusion: { path: string }) => exclusion.path.startsWith("routing.deny.judge.");
  // Queue row 624(b), J1: flat deny and allow misses refuse every draw, including mixed exclusions.
  const refusal = exclusions.find((exclusion) => !isJudgeDeny(exclusion));
  if (refusal) {
    const { by, entry } = refusal;
    return { pick: null, ranked: [], skips: [], disallowed: { by, entry } };
  }
  const roleDeny = exclusions.find(isJudgeDeny);
  const receipt = roleDeny ? { judgeRoleDeny: { channel: judgeKey, path: roleDeny.path, entry: roleDeny.entry } } : {};
  // J2/J3: every stage shares the same eligible pool. J3 has no known-vendor replacement.
  const judgePool = req.pool.filter((c) => !seatRoleRefusal(c.adapter, "judge") && c.vendor && c.vendor !== "unknown"
    && !(roleDeny && channelKey(c) === judgeKey)
    && disallowedBy(c.identity ? c : observedSeat(req.health, c.adapter, c.model), cfg.routing, "judge") === null);
  if (roleDeny && !judgePool.length) return { pick: null, ranked: [], skips: [], ...receipt };
  const authors = req.authors;
  const channels = req.authorChannels ?? [...req.pool, ...(req.authorPool ?? [])];
  // Queue row 624(b): an absent lifetime author blocks the base draw and the judge-only
  // deny replacement before either can rank candidates.
  if (req.authorChannels && unresolvedAuthorKeys(channels, authors).length) {
    return { pick: null, ranked: [], skips: [] };
  }
  const authorVendors = carriedAuthorVendors(channels, authors);
  const independent = (seat: BillingChannel) => isIndependentJudge(seat, authorVendors, authors);
  const rank = (pool: BillingChannel[]) => [...pool]
    .sort((x, y) => TIER_RANK[y.tier] - TIER_RANK[x.tier] || marginalCostRank(x) - marginalCostRank(y));
  // A different adapter first when the pool has one, then the avoided adapter's own channels.
  const draw = (pool: BillingChannel[], adapter: string) =>
    [...rank(pool.filter((c) => c.adapter !== adapter)), ...rank(pool.filter((c) => c.adapter === adapter))];
  const configured = channels.find((c) => channelKey(c) === judgeKey);
  // Pin-then-auto: the configured judge unless it is an author or not independent of one; then an
  // independent seat; then the configured judge again, or (for an unknown-vendor pin) any known-vendor seat.
  // J2 starts with an independent replacement and then permits a stand-in. J4 keeps the base draw.
  const primaryChain: Seat[] = roleDeny
    ? [...draw(judgePool.filter(independent), cfg.judge.adapter), ...draw(judgePool, cfg.judge.adapter)]
    : authors.includes(judgeKey) || (configured && !independent(configured))
    ? [...draw(judgePool.filter(independent), cfg.judge.adapter),
      ...(configured?.vendor === "unknown" ? draw(judgePool, cfg.judge.adapter) : [cfg.judge])]
    : [cfg.judge];
  const primary = primaryChain[0];
  // GATE-09 ranks distinct seats first, favoring independence and a different adapter. For a
  // single-seat retry, J2 reuses the replacement and J4 keeps the base fallback.
  const failoverChain = (avoid: string): Seat[] => {
    const pool = judgePool.filter((c) => channelKey(c) !== avoid);
    const adapter = avoid.slice(0, avoid.indexOf(":"));
    const fallback = roleDeny || configured?.vendor === "unknown" ? primary : judgeSeat;
    return [...draw(pool.filter(independent), adapter), ...draw(pool, adapter), ...(fallback ? [fallback] : [])];
  };
  const stage = req.stage ?? { kind: "primary" };
  let chain: Seat[];
  if (stage.kind === "primary") chain = primary ? [...primaryChain, ...failoverChain(channelKey(primary))] : [];
  else if (stage.kind === "failover") chain = failoverChain(stage.avoid);
  else {
    // J2/J4 (OBS-1151): adjudicate with a distinct eligible seat and leave exhaustion to the gate.
    const pool = judgePool.filter((c) => channelKey(c) !== stage.avoid);
    const adapter = stage.avoid.slice(0, stage.avoid.indexOf(":"));
    chain = [...draw(pool.filter(independent), adapter), ...draw(pool, adapter)];
  }
  const ranked = dedupe(chain);
  return { pick: ranked[0] ?? null, ranked, skips: [], ...receipt };
}

/**
 * Row 367 R1 typed skips: one row per preference entry and configured channel it matches (one row with
 * no channel when it matches none) for every entry ranked before the pick that a closed reason excludes.
 * Adapter role refusals are reported regardless of rank. A channel passed over by rotation alone carries no row.
 */
function skipRows<C extends Seat>(
  view: ConfiguredView,
  pool: readonly C[],
  role: "review" | "consult",
  prefer: readonly string[],
  pick: Seat | null,
  pickAt: number,
  // Review's in-band tie-break against the pick (< 0: the channel ranks first); consult keeps pool order.
  tie: ((c: BillingChannel) => number) | undefined,
  ineligible: (c: C) => Eligibility | null,
): SeatSkip[] {
  const { cfg, adapters, health } = view;
  if (!cfg || !adapters) return [];
  const configured = adapters.flatMap((a) => a.channels(cfg));
  const matches = role === "review" ? reviewEntryMatcher(cfg) : (entry: string, c: Seat) => preferIndex(c, [entry]) === 0;
  const order = (c: Seat) => configured.findIndex((x) => channelKey(x) === channelKey(c));
  const before = (c: BillingChannel, i: number) => {
    if (!pick) return true;
    if (channelKey(c) === channelKey(pick)) return false;
    if (i !== pickAt) return i < pickAt;
    const t = tie?.(c) ?? 0;
    return t !== 0 ? t < 0 : order(c) < order(pick);
  };
  const rows: SeatSkip[] = [];
  for (const [i, entry] of prefer.entries()) {
    const matched = configured.filter((c) => matches(entry, c));
    if (!matched.length) {
      // An explicit adapter or channel can name a refused seat even before it is configured.
      const detail = seatRoleRefusal(entry.split(":", 1)[0]!, role);
      if (detail) {
        rows.push({ entry, reason: "denied", detail });
        continue;
      }
      if (!pick || i < pickAt) rows.push({ entry, reason: "not-configured", detail: `no configured channel matches ${entry}` });
      continue;
    }
    for (const c of matched) {
      const key = channelKey(c);
      const detail = seatRoleRefusal(c.adapter, role);
      if (detail) {
        rows.push({ entry, channel: key, reason: "denied", detail });
        continue;
      }
      if (!before(c, i)) continue;
      const live = pool.find((p) => channelKey(p) === key);
      const why = channelSkip(cfg, health, role, c, live !== undefined) ?? (live ? ineligible(live) : null);
      if (why) rows.push({ entry, channel: key, ...why });
    }
  }
  return rows;
}

function channelSkip(
  cfg: TickmarkrConfig, health: Record<string, AuthHealth> | null | undefined, role: PreferenceRole,
  c: BillingChannel, live: boolean,
): Eligibility | null {
  const d = disallowedBy(observedSeat(health, c.adapter, c.model), cfg.routing, role);
  if (d) return { reason: "denied", detail: `routing.${d.by} (${d.entry})` };
  const h = health?.[c.adapter];
  if (!h?.installed) return { reason: "not-installed", detail: c.adapter };
  if (!h.authed) return { reason: "adapter-unauthed", detail: c.adapter };
  if (!live) {
    const verdict = h.modelAuth?.[c.model];
    return {
      reason: "model-unavailable",
      detail: verdict?.reason ?? (!verdict ? "no model auth verdict" : verdict.authed ? "outside the served or listed models" : "unauthenticated"),
    };
  }
  return null;
}

export interface DeadPreference { role: "review" | "consult"; entry: string; disallowed: Disallowed }

/**
 * Row 367 R2: a review.prefer or consult.prefer entry is DEAD when every configured channel it matches is
 * disallowed for that role by the merged routing, read under the doctor cache's observed identity. Health
 * never makes an entry dead and never revives one; an entry matching no configured channel is not dead.
 */
export function deadPreferences(
  cfg: TickmarkrConfig, adapters: readonly WorkerAdapter[], health?: Record<string, AuthHealth> | null,
): DeadPreference[] {
  const configured = adapters.flatMap((a) => a.channels(cfg));
  const out: DeadPreference[] = [];
  for (const role of ["review", "consult"] as const) {
    const matches = role === "review" ? reviewEntryMatcher(cfg) : (entry: string, c: Seat) => preferIndex(c, [entry]) === 0;
    for (const entry of cfg[role].prefer ?? []) {
      const verdicts = configured.filter((c) => matches(entry, c))
        .map((c) => disallowedBy(observedSeat(health, c.adapter, c.model), cfg.routing, role));
      if (verdicts.length && verdicts.every((d) => d !== null)) out.push({ role, entry, disallowed: verdicts[0]! });
    }
  }
  return out;
}
