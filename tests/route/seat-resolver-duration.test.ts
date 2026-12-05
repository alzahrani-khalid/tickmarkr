import { expect, test } from "vitest";
import { channelKey, type BillingChannel } from "../../src/adapters/types.js";
import { resolveSeats, type ReviewSeatRequest } from "../../src/route/seat-resolver.js";

const seat = (adapter: string, tier: BillingChannel["tier"] = "frontier"): BillingChannel =>
  ({ adapter, vendor: adapter, model: `${adapter}-model`, channel: "sub", tier });

const author = seat("author");
const alpha = seat("alpha");
const beta = seat("beta");
const a = channelKey(alpha);
const b = channelKey(beta);
const request = { role: "review", author, pool: [author, alpha, beta], prefer: [] } as const;

test("the review ranking closed order table holds for demotion, medians and rotation without a preference list", () => {
  const cases: { name: string; input: Partial<ReviewSeatRequest>; ranked: string[] }[] = [
    { name: "demotion beats an unmeasured seat", input: { demoted: new Set([a]), medians: new Map([[b, 900]]) }, ranked: [b, a] },
    { name: "demotion beats the shorter median", input: { demoted: new Set([a]), medians: new Map([[a, 0], [b, 900]]) }, ranked: [b, a] },
    { name: "unmeasured beats even zero", input: { medians: new Map([[a, 0]]), history: [b] }, ranked: [b, a] },
    { name: "shortest among demoted seats", input: { demoted: new Set([a, b]), medians: new Map([[a, 101], [b, 100]]) }, ranked: [b, a] },
    { name: "equal medians rotate by last pick", input: { medians: new Map([[a, 100], [b, 100]]), history: [a, b, a] }, ranked: [b, a] },
    { name: "equal medians and equal rotation preserve base order", input: { medians: new Map([[a, 100], [b, 100]]) }, ranked: [a, b] },
    { name: "neither measured, rotate by last pick", input: { medians: new Map(), history: [a] }, ranked: [b, a] },
    { name: "no input preserves base order", input: {}, ranked: [a, b] },
  ];
  for (const { name, input, ranked } of cases) {
    const result = resolveSeats({ ...request, ...input });
    expect(result.ranked.map(channelKey), name).toEqual(ranked);
    expect(result.pick && channelKey(result.pick), name).toBe(ranked[0]);
  }
});

test("a lawful seat with a shorter recorded median is picked over the seat the rotation reaches first", () => {
  const sameVendor = { ...seat("sibling"), vendor: author.vendor };
  const belowFloor = seat("below-floor", "mid");
  const excluded = seat("excluded");
  const fastest = [author, sameVendor, belowFloor, excluded].map((c) => [channelKey(c), 0] as const);
  const result = resolveSeats({
    ...request,
    pool: [...request.pool, sameVendor, belowFloor, excluded],
    exclude: [channelKey(excluded)],
    history: [b],
    medians: new Map([...fastest, [a, 1001], [b, 1000]]),
  });
  expect(result.pick).toBe(beta);
  expect(result.ranked).toEqual([beta, alpha]);
});
