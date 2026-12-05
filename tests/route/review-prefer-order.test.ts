import { expect, test } from "vitest";
import { channelKey, type BillingChannel, type WorkerAdapter } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { pickReviewer } from "../../src/gates/review.js";
import { pickRole } from "../../src/route/role-pick.js";
import { effectiveReviewPool, resolveSeats, reviewPreferenceFallback } from "../../src/route/seat-resolver.js";
import { authedModels } from "../helpers/tmprepo.js";

const seat = (adapter: string, model = adapter + "-model"): BillingChannel =>
  ({ adapter, model, vendor: adapter, tier: "frontier", channel: "sub" });

const author = seat("author");
const alpha = seat("alpha", "shared");
const beta = seat("beta", "shared");
const gamma = seat("gamma");
const delta = seat("delta");
const a = channelKey(alpha);
const b = channelKey(beta);
const g = channelKey(gamma);
const d = channelKey(delta);
const base = { role: "review", pool: [author, alpha, beta, gamma, delta], author } as const;

test("listed review seats rank in list order ahead of shorter medians and a demoted listed seat ranks after healthy listed seats yet before every unlisted seat", () => {
  const { ranked } = effectiveReviewPool({
    ...base, prefer: [g, a, b], demoted: new Set([g]),
    medians: new Map([[a, 400], [b, 10], [g, 1]]), history: [a],
  });
  expect(ranked.map(channelKey)).toEqual([a, b, g, d]);
});

test("a review prefer entry naming a known adapter absent from the live pool and another adapter's model id matches no model while an observed alias matches nothing", () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.tiers.offline = { vendor: "offline", channel: "sub", models: {} };
  const collision = seat("other", "codex");
  const customCollision = seat("custom", "offline");
  const aliased = { ...alpha, identity: "observed-alias" };
  const pool = [author, collision, customCollision, aliased, gamma];
  const prefer = ["codex", "offline", "observed-alias", "alpha:observed-alias", gamma.model];
  expect(effectiveReviewPool({ ...base, cfg, pool, prefer }).pick).toBe(gamma);
  expect(resolveSeats({ role: "review", cfg, pool, prefer }).ranked).toEqual([gamma]);
  for (const c of [collision, customCollision, aliased]) {
    expect(reviewPreferenceFallback(c, prefer, cfg)).toBe("eligible outside review.prefer");
  }
});

test("a closure seat sharing the winner's list entry with a longer median yields and names the prefer order while one tied on all five keys is kept", () => {
  const pick = (median: number) => {
    const onPick = (decision: { kept: boolean; reason: string }) => decisions.push(decision);
    const decisions: { kept: boolean; reason: string }[] = [];
    const reviewer = pickReviewer(author, [...base.pool], [], ["shared"], undefined, [], undefined,
      undefined, undefined, undefined, new Map([[a, 5], [b, median]]), {
        closure: { reviewer: b, reviewedCommit: "prior", subject: "prior", verdictLine: 1, findings: [] },
        retired: [], onPick,
      });
    return { reviewer, decision: decisions[0] };
  };
  expect(pick(10)).toMatchObject({
    reviewer: alpha, decision: { kept: false, reason: "review.prefer orders another eligible reviewer first" },
  });
  expect(pick(5)).toMatchObject({ reviewer: beta, decision: { kept: true, reason: "kept lawful closure seat" } });
});

test("a review pool with no eligible listed seat keeps the base order and base closure retention", () => {
  const req = { ...base, exclude: [g], medians: new Map([[a, 10], [b, 20], [d, 0]]), history: [d] };
  const prefer = [g, channelKey(author), "missing"];
  expect(effectiveReviewPool({ ...req, prefer }).ranked.map(channelKey)).toEqual([d, a, b]);
  expect(effectiveReviewPool({ ...req, prefer }, b).ranked.map(channelKey)).toEqual([b, d, a]);
  for (const retain of [undefined, b]) {
    expect(effectiveReviewPool({ ...req, prefer }, retain)).toEqual(effectiveReviewPool({ ...req, prefer: [] }, retain));
  }
});

test("configured adapter names stay adapter preferences as their seats leave the live review pool", () => {
  for (const adapter of ["mycli", "private-gateway"]) {
    const custom = seat(adapter);
    const collision = seat("other", adapter);
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers[adapter] = { vendor: custom.vendor, channel: "sub", models: { [custom.model]: "frontier" } };
    cfg.review.prefer = [adapter, g];
    const adapters = [author, collision, gamma, custom].map((c) => ({
      id: c.adapter, channels: () => [c],
    })) as WorkerAdapter[];
    const health = Object.fromEntries([author, collision, gamma, custom].map((c) => [
      c.adapter, { installed: true, authed: true, modelAuth: authedModels([c.model]) },
    ]));
    expect(pickRole("review", cfg, adapters, health)).toEqual({ ok: true, channel: custom });

    expect(pickRole("review", cfg, adapters, health, { eligible: (c) => c.adapter !== adapter }))
      .toEqual({ ok: true, channel: gamma });

    expect(pickRole("review", cfg, adapters, { ...health, [adapter]: { installed: false, authed: false } }))
      .toEqual({ ok: true, channel: gamma });

    const cases = [
      { exclude: [], expected: custom, fallback: undefined },
      { exclude: [channelKey(custom)], expected: gamma, fallback: undefined },
      { exclude: [channelKey(custom), g], expected: collision, fallback: "eligible outside review.prefer" },
    ];
    for (const pool of [[author, collision, gamma, custom], [author, custom, gamma, collision], [author, collision, gamma]]) {
      for (const { exclude, expected, fallback } of cases) {
        const winner = expected === custom && !pool.includes(custom) ? gamma : expected;
        expect(effectiveReviewPool({ ...base, cfg, pool, prefer: cfg.review.prefer, exclude }).pick).toBe(winner);
        const decisions: (string | undefined)[] = [];
        const pick = pickReviewer(author, pool, exclude, cfg.review.prefer, undefined, undefined,
          undefined, undefined, undefined, undefined, undefined, {
            retired: [], onPick: (_decision, receipt) => decisions.push(receipt?.fallbackReason),
          }, cfg);
        expect(pick).toBe(winner);
        expect(decisions).toEqual([fallback]);
      }
    }
  }
});

test("a pool-only adapter name does not shadow an exact model preference", () => {
  const adapter = seat("pool-only");
  const model = seat("other", adapter.adapter);
  const pool = [author, adapter, model];
  expect(effectiveReviewPool({ ...base, pool, prefer: [adapter.adapter] }).pick).toBe(model);
});
