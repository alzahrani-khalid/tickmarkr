import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { type BillingChannel, channelKey } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG, type TickmarkrConfig, type Tier } from "../../src/config/config.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import type { ProfileCell, RoutingProfile } from "../../src/route/profile.js";
import { climbChannel, marginalCostRank, nextChannel, route } from "../../src/route/router.js";
import { runDaemon } from "../../src/run/daemon.js";
import { gitHead, runWithForkBudget } from "../../src/run/git.js";
import { activeRetryBan, Journal, type JournalEvent } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

// ROUTE-13 behavioral oracles for the FAILURE path. These are the successors of the retired ROUTE-10
// learning-blind grep-pin (learned.test.ts): learnedScore is the STRICTLY-LAST nextChannel sort key —
// it reorders only WITHIN an equal-(tier, marginalCostRank) band, never moves which band absorbs a
// failover, and an absent profile reproduces the v1.7 candidate order byte-identically.
// parity.test.ts is NEVER cited here — a symmetric routing inversion is invisible to a differential oracle.

const cfg: TickmarkrConfig = structuredClone(DEFAULT_CONFIG); // nextChannel ignores cfg; any config is fine

const mkTask = (shape: string) =>
  validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape, complexity: 5, acceptance: ["a"] }],
  }).tasks[0];

const cur = (tier: Tier): { adapter: string; model: string; channel: "sub"; tier: Tier } =>
  ({ adapter: "x", model: "x", channel: "sub", tier });

const cellKey = (shape: string, chKey: string, channel: string) => `${shape}|${chKey}|${channel}`;

// ── BAND-INVARIANCE MATRIX fixture ──
// A mixed fleet spanning {cheap, mid, frontier} × {sub, api}. W1 (plan-check): the {cheap-sub, cheap-api}
// and {mid-sub, mid-api} SAME-TIER pairs make the marginalCostRank band key non-vacuous under Drill B.
const FLEET: BillingChannel[] = [
  { adapter: "ca", vendor: "v", model: "cheap-sub", channel: "sub", tier: "cheap" },
  { adapter: "cb", vendor: "v", model: "cheap-api", channel: "api", tier: "cheap" },
  { adapter: "ma", vendor: "v", model: "mid-sub", channel: "sub", tier: "mid" },
  { adapter: "mb", vendor: "v", model: "mid-api", channel: "api", tier: "mid" },
  { adapter: "fa", vendor: "v", model: "front-sub", channel: "sub", tier: "frontier" },
  { adapter: "fb", vendor: "v", model: "front-api", channel: "api", tier: "frontier" },
];

// max achievable score (clean + fast, no throttle): quality (23/26−0.5)=+0.3846, perf +0.025 ⇒ ≈+0.4096
const HOSTILE_HI: ProfileCell = { n: 20, qSum: 20, dispatches: 20, doneCount: 20, quotaHits: 0, doneMedianMs: 1 };
// worst achievable score (all failed + fully throttled): quality (3/26−0.5)=−0.3846, avail −0.05 ⇒ ≈−0.4346
const HOSTILE_LO: ProfileCell = { n: 20, qSum: 0, dispatches: 20, doneCount: 0, quotaHits: 20 };

// A maximally-hostile warm profile: the highest-tier/highest-cost channel (front-api — a DIFFERENT tier
// AND cost class than every static sub winner) gets the best score; every sub (the static winners) the worst.
// If learnedScore leaked above the band keys, the pick would jump to front-api; the band keys forbid it.
const hostileProfile = (shapes: string[]): RoutingProfile => {
  const cells = new Map<string, ProfileCell>();
  for (const shape of shapes) {
    for (const c of FLEET) {
      cells.set(cellKey(shape, channelKey(c), c.channel), channelKey(c) === "fb:front-api" ? HOSTILE_HI : HOSTILE_LO);
    }
  }
  return { cells };
};

describe("ROUTE-13 oracle 1 — band-invariance matrix (a hostile profile never moves the tier/cost band)", () => {
  const shapes = ["implement", "chore"];
  const hostile = hostileProfile(shapes);
  // absolute expected band per current.tier (static winner is always the lowest-tier lowest-cost sub in pool)
  const rows: Array<{ tier: Tier; expTier: Tier; expCost: number }> = [
    { tier: "cheap", expTier: "cheap", expCost: 0 },     // pool: all 6 → cheap-sub
    { tier: "mid", expTier: "mid", expCost: 0 },         // pool: tier≥mid → mid-sub
    { tier: "frontier", expTier: "frontier", expCost: 0 }, // pool: tier≥frontier → front-sub
  ];

  for (const shape of shapes) {
    for (const r of rows) {
      test(`${shape} @ current=${r.tier}: chosen band is (${r.expTier}, cost ${r.expCost}) with AND without the hostile profile`, () => {
        const withP = nextChannel(cur(r.tier), mkTask(shape), cfg, FLEET, [], hostile)!;
        const without = nextChannel(cur(r.tier), mkTask(shape), cfg, FLEET, [])!;
        // absolute band literals (not only a differential equality)
        expect(withP.tier).toBe(r.expTier);
        expect(marginalCostRank(withP)).toBe(r.expCost);
        // and the band is byte-identical to the profile-free pick
        expect(withP.tier).toBe(without.tier);
        expect(marginalCostRank(withP)).toBe(marginalCostRank(without));
      });
    }
  }
});

// ── WITHIN-BAND fixture: two same-tier sub channels (equal tier AND equal marginalCostRank) ──
const A: BillingChannel = { adapter: "fake", vendor: "v", model: "aa", channel: "sub", tier: "mid" };
const B: BillingChannel = { adapter: "fake", vendor: "v", model: "bb", channel: "sub", tier: "mid" };
const PAIR = [A, B]; // discovery order: A first — without a score, A wins the tie
const WARM: ProfileCell = { n: 6, qSum: 6, dispatches: 6, doneCount: 0, quotaHits: 0 }; // quality (9/12−0.5)=+0.25
const warmOne = (shape: string, ch: BillingChannel): RoutingProfile =>
  ({ cells: new Map([[cellKey(shape, channelKey(ch), ch.channel), WARM]]) });

describe("ROUTE-13 oracle 2 — within-band value (higher learnedScore wins an equal-tier equal-cost tie)", () => {
  const shape = "implement";
  test("warm B ⇒ nextChannel picks fake:bb over the discovery-first fake:aa", () => {
    expect(channelKey(nextChannel(cur("mid"), mkTask(shape), cfg, PAIR, [], warmOne(shape, B))!)).toBe("fake:bb");
  });
  test("reflection — warm A ⇒ nextChannel picks fake:aa (kills a hardcoded-winner false green)", () => {
    expect(channelKey(nextChannel(cur("mid"), mkTask(shape), cfg, PAIR, [], warmOne(shape, A))!)).toBe("fake:aa");
  });
});

// Cold-parity fixture: s1/s2 are a SAME-(tier, cost) sub pair, so discovery order is load-bearing —
// a stability break (e.g. pool.reverse pre-sort, Drill D) swaps them and turns the oracle RED.
const CP: BillingChannel[] = [
  { adapter: "s1", vendor: "v", model: "cheap-sub-1", channel: "sub", tier: "cheap" },
  { adapter: "s2", vendor: "v", model: "cheap-sub-2", channel: "sub", tier: "cheap" }, // same band as s1
  { adapter: "cb", vendor: "v", model: "cheap-api", channel: "api", tier: "cheap" },
  { adapter: "ma", vendor: "v", model: "mid-sub", channel: "sub", tier: "mid" },
  { adapter: "mb", vendor: "v", model: "mid-api", channel: "api", tier: "mid" },
  { adapter: "fa", vendor: "v", model: "front-sub", channel: "sub", tier: "frontier" },
];

describe("ROUTE-13 oracle 3 — cold-parity of the FULL candidate order (absent profile ⇒ byte-identical v1.7)", () => {
  // Reconstruct the entire failover sequence by looping nextChannel, pushing each pick into `tried`.
  const seq = (call: (tried: string[]) => ReturnType<typeof nextChannel>, tried0: string[]): string[] => {
    const tried = [...tried0];
    const out: string[] = [];
    for (let pick = call(tried); pick; pick = call(tried)) {
      out.push(channelKey(pick));
      tried.push(channelKey(pick));
    }
    return out;
  };
  const task = mkTask("implement");
  // Hardcoded v1.7 order — derived BY HAND from CP via (tier asc, marginalCostRank asc, discovery order), never computed.
  const scenarios: Array<{ name: string; tier: Tier; tried0: string[]; expected: string[] }> = [
    {
      name: "escalation: current cheap, climb from bottom (exercises the s1/s2 same-band tie)",
      tier: "cheap", tried0: [],
      expected: ["s1:cheap-sub-1", "s2:cheap-sub-2", "cb:cheap-api", "ma:mid-sub", "mb:mid-api", "fa:front-sub"],
    },
    {
      name: "quota-failover: current mid, 2 already tried",
      tier: "mid", tried0: ["ma:mid-sub", "mb:mid-api"],
      expected: ["fa:front-sub"],
    },
    {
      name: "consult-reroute: current cheap, 1 already tried",
      tier: "cheap", tried0: ["s1:cheap-sub-1"],
      expected: ["s2:cheap-sub-2", "cb:cheap-api", "ma:mid-sub", "mb:mid-api", "fa:front-sub"],
    },
  ];
  for (const s of scenarios) {
    test(`${s.name} — full order equals the hardcoded v1.7 sequence (5-arg AND 6-arg-undefined)`, () => {
      const fiveArg = seq((tried) => nextChannel(cur(s.tier), task, cfg, CP, tried), s.tried0);
      const sixArgUndef = seq((tried) => nextChannel(cur(s.tier), task, cfg, CP, tried, undefined), s.tried0);
      expect(fiveArg).toEqual(s.expected);
      expect(sixArgUndef).toEqual(s.expected);
    });
  }
});

test("test: a gate-fingerprint-cap recorded on pi:openai-codex/gpt-5.5 bans codex:gpt-5.5 as the same provider and model identity and nextChannel skips both when either is in tried while a different model on the same adapter stays eligible whereas a ban or tried-list keyed on the channel string that admits the alias fails", () => {
  const events: JournalEvent[] = [{
    ts: "2026-09-03T00:00:00.000Z", event: "gate-fingerprint-cap", taskId: "T1",
    data: { channel: "pi:openai-codex/gpt-5.5", gate: "test" },
  }];
  expect(activeRetryBan(events, "T1", "codex:gpt-5.5")).toBe("test");

  // D-718: a tried alias is skipped through the probed identity both offered channels carry — an
  // unprobed alias is neutral (see the D-718 leaves below), so the alias fleet here is probed.
  const aliasFleet: BillingChannel[] = [
    { adapter: "pi", vendor: "mixed", model: "openai-codex/gpt-5.5", channel: "sub", tier: "mid", identity: "gpt-5.5" },
    { adapter: "pi", vendor: "zhipu", model: "zai/glm-5.3", channel: "sub", tier: "mid", identity: "glm-5.3" },
    { adapter: "codex", vendor: "openai", model: "gpt-5.5", channel: "sub", tier: "mid", identity: "gpt-5.5" },
    { adapter: "omp", vendor: "mixed", model: "openai-codex/gpt-5.5", channel: "sub", tier: "mid", identity: "gpt-5.5" },
    { adapter: "codex", vendor: "openai", model: "gpt-5.6-terra", channel: "sub", tier: "mid", identity: "gpt-5.6-terra" },
  ];
  const current = { adapter: "pi", model: "openai-codex/gpt-5.5", channel: "sub" as const, tier: "mid" as const };
  for (const tried of ["pi:openai-codex/gpt-5.5", "codex:gpt-5.5"]) {
    expect(nextChannel(current, mkTask("implement"), cfg, aliasFleet, [tried])).toMatchObject({
      adapter: "pi", model: "zai/glm-5.3",
    });
  }
});

describe("ROUTE-13 oracle 4 — no exploration bonus on the failure path (score-only within a band)", () => {
  // Candidate A is UNDER EXPLORE_CAP (dispatches 1 < 5): route()'s exploration bonus would be 1−1/5 = 0.8,
  // but its learnedScore is exactly NEUTRAL 0 (n<MIN gates quality, dispatches<MIN gates avail). Candidate B
  // is warm (dispatches ≥ EXPLORE_CAP ⇒ bonus 0) with a POSITIVE score. Under route()'s bonus-above-score
  // key, A (0.8) would win; nextChannel is score-only, so B wins. That flip is the discriminator.
  const shape = "implement";
  const UNDER_CAP: ProfileCell = { n: 0, qSum: 0, dispatches: 1, doneCount: 0, quotaHits: 0 }; // score 0, bonus 0.8
  const profile: RoutingProfile = {
    cells: new Map([
      [cellKey(shape, "fake:aa", "sub"), UNDER_CAP],
      [cellKey(shape, "fake:bb", "sub"), WARM], // score +0.25, bonus 0
    ]),
  };
  test("nextChannel picks the warm B, never the under-cap A a route() probe would prefer", () => {
    expect(channelKey(nextChannel(cur("mid"), mkTask(shape), cfg, PAIR, [], profile)!)).toBe("fake:bb");
  });
});

// ── F (D-718): one exclusion meaning across route, nextChannel and climbChannel ──
// A raw channel key always excludes itself; the exclusion extends to another offered channel only when
// BOTH carry a probed identity and the two are equal; a missing identity is neutral. canonical and alias
// serve one probed identity; independent serves another and ranks BEHIND both (api vs sub), so a
// raw-key-only exclusion lands on the surviving alias and only the identity moves the pick to independent.
// The cheap same-adapter siblings sit below every mid pick; they keep each alias's adapter partly untried,
// so the provider-outage rule (a whole excluded adapter) stays out of play and never decides these rows.
const d718Cfg: TickmarkrConfig = structuredClone(DEFAULT_CONFIG);
d718Cfg.routing.map = {}; // no prefer band: marginal cost and tier alone order the fleet
const canonical: BillingChannel = { adapter: "codex", vendor: "openai", model: "gpt-5.5", channel: "sub", tier: "mid", identity: "gpt-5.5" };
const alias: BillingChannel = { adapter: "pi", vendor: "mixed", model: "openai-codex/gpt-5.5", channel: "sub", tier: "mid", identity: "gpt-5.5" };
const independent: BillingChannel = { adapter: "claude-code", vendor: "anthropic", model: "claude-sonnet-5-5", channel: "api", tier: "mid", identity: "claude-sonnet-5-5" };
const codexSibling: BillingChannel = { adapter: "codex", vendor: "openai", model: "gpt-5.4-mini", channel: "sub", tier: "cheap", identity: "gpt-5.4-mini" };
const piSibling: BillingChannel = { adapter: "pi", vendor: "zhipu", model: "zai/glm-5.3", channel: "sub", tier: "cheap", identity: "glm-5.3" };
const withIdentity = (c: BillingChannel, identity: string | undefined): BillingChannel => {
  const { identity: _, ...rest } = c;
  return identity ? { ...rest, identity } : rest;
};
const d718Fleet = (canonicalIdentity: string | undefined, aliasIdentity: string | undefined): BillingChannel[] =>
  [withIdentity(canonical, canonicalIdentity), withIdentity(alias, aliasIdentity), independent, codexSibling, piSibling];

// Every site the policy covers, for an exclusion that starts on `from`. `toSibling` is the cheap channel on
// the adapter of the channel sharing from's identity — the escalation history's earlier seat and the climb origin.
const d718Picks = (fleet: BillingChannel[], from: BillingChannel, toSibling: BillingChannel, extraTried: string[] = []) => {
  const task = mkTask("implement");
  const f = channelKey(from);
  const s = channelKey(toSibling);
  const key = (p: { adapter: string; model: string } | null) => p && channelKey(p);
  return {
    "route excludes": key(route(task, d718Cfg, fleet, undefined, undefined, new Set([f, ...extraTried])).assignment),
    "nextChannel demotions": key(nextChannel(from, task, d718Cfg, fleet, extraTried, undefined, new Set([f]))),
    "climbChannel demotions": key(climbChannel(toSibling, task, d718Cfg, fleet, [s, ...extraTried], undefined, new Set([f]))),
    "nextChannel tried": key(nextChannel(from, task, d718Cfg, fleet, [f, ...extraTried])),
    "climbChannel escalation history": key(climbChannel(from, task, d718Cfg, fleet, [s, f, ...extraTried])),
    "climbChannel climb skips": key(climbChannel(toSibling, task, d718Cfg, fleet, [s, f, ...extraTried])),
  };
};
const every = (picks: Record<string, string | null>, expected: string) =>
  Object.fromEntries(Object.keys(picks).map((site) => [site, expected]));
const DIRECTIONS = [
  { name: "canonical-to-alias", from: canonical, to: alias, toSibling: piSibling },
  { name: "alias-to-canonical", from: alias, to: canonical, toSibling: codexSibling },
] as const;

describe("F (D-718) probed-identity exclusion across aliases", () => {
  test("route nextChannel and climbChannel select the independent served identity for canonical-to-alias and alias-to-canonical exclusions across excludes demotions tried escalation history and climb skips", () => {
    for (const d of DIRECTIONS) {
      const picks = d718Picks(d718Fleet("gpt-5.5", "gpt-5.5"), d.from, d.toSibling);
      expect({ direction: d.name, picks }).toEqual({ direction: d.name, picks: every(picks, channelKey(independent)) });
      // the climb rows really took their named paths: skips climb a tier, history falls back within it
      const task = mkTask("implement");
      const tried = [channelKey(d.toSibling), channelKey(d.from)];
      expect(climbChannel(d.toSibling, task, d718Cfg, d718Fleet("gpt-5.5", "gpt-5.5"), tried)?.climbed).toBe(true);
      expect(climbChannel(d.from, task, d718Cfg, d718Fleet("gpt-5.5", "gpt-5.5"), tried)?.climbed).toBe(false);
      // raw-key control: without the shared identity every site lands on the surviving alias, so the rows
      // above are decided by the probed identity and not by rank
      const control = d718Picks(d718Fleet("gpt-5.5", "gpt-5.5-other"), d.from, d.toSibling);
      expect({ direction: d.name, control }).toEqual({ direction: d.name, control: every(control, channelKey(d.to)) });
    }
  });

  test("route nextChannel and climbChannel keep an unprobed untried raw key eligible but reject its directly tried key or two equal probed identities; the unchanged trailing-reroute daemon regression selects fake-2 rather than fake-1", async () => {
    for (const d of DIRECTIONS) {
      // missing identity is neutral on either side: the untried raw key stays eligible everywhere
      for (const [label, fromId, toId] of [
        ["unprobed target", "gpt-5.5", undefined],
        ["unprobed excluded", undefined, "gpt-5.5"],
        ["both unprobed", undefined, undefined],
      ] as const) {
        const fleet = d.from === canonical ? d718Fleet(fromId, toId) : d718Fleet(toId, fromId);
        const picks = d718Picks(fleet, d.from, d.toSibling);
        expect({ direction: d.name, label, picks }).toEqual({ direction: d.name, label, picks: every(picks, channelKey(d.to)) });
        // …but its own raw key, tried directly, is still rejected
        const direct = d718Picks(fleet, d.from, d.toSibling, [channelKey(d.to)]);
        expect({ direction: d.name, label, direct }).toEqual({ direction: d.name, label, direct: every(direct, channelKey(independent)) });
      }
      // two equal probed identities reject the untried alias
      const equal = d718Picks(d718Fleet("gpt-5.5", "gpt-5.5"), d.from, d.toSibling);
      expect({ direction: d.name, equal }).toEqual({ direction: d.name, equal: every(equal, channelKey(independent)) });
    }

    // D-718 control: the unprobed fake fleet of the unchanged trailing-reroute leaf in
    // tests/run/resume-replay.test.ts, replayed through the real runDaemon — four burned fake-1
    // dispatches, then a reroute verdict killed before its dispatch. The raw-key exclusion alone must
    // still move the resumed dispatch to fake-2, never back onto fake-1.
    const commands = { test: "test -f base.txt" };
    const { repo, fake } = setupRepo([T("T1")], {
      consult: { action: "retry", notes: "retry" },
      tasks: { T1: [{ shell: `echo done > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1 done" } }] },
    }, `gates: ${JSON.stringify(commands)}\n`);
    const runId = "run-d718-trailing-reroute";
    const j = Journal.create(repo, runId);
    const baseRef = await gitHead(repo);
    j.append("run-start", undefined, { baseRef: baseRef, commands, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
    const fake1 = { adapter: "fake", model: "fake-1", channel: "sub" as const, tier: "frontier" as const };
    for (let attempt = 0; attempt < 4; attempt++) j.append("task-dispatch", "T1", { assignment: fake1, attempt });
    j.append("consult-verdict", "T1", { action: "reroute", notes: "banned last channel" });
    const baseline = { ...await runWithForkBudget(1, () => captureBaseline(repo, commands)), provenance: { baseRef, capturedAt: new Date().toISOString() } };
    expect(baseline.commands.test).toMatchObject({ exitCode: 0, fingerprints: [] });
    writeFileSync(join(j.dir, "baseline.json"), JSON.stringify(baseline));
    const s = await runDaemon(repo, { adapters: [fake], runId, resume: true });
    expect(s.done).toEqual(["T1"]);
    const all = Journal.open(repo, runId).read();
    const dispatches = all.slice(all.findIndex((e) => e.event === "run-resume") + 1)
      .filter((e) => e.event === "task-dispatch" && e.taskId === "T1")
      .map((e) => channelKey((e.data as { assignment: { adapter: string; model: string } }).assignment));
    expect(dispatches[0]).toBe("fake:fake-2");
    expect(dispatches).not.toContain("fake:fake-1");
  }, 240_000);
});
