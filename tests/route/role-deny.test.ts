import { join } from "node:path";
import { expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { rolePools } from "../../src/adapters/registry.js";
import { channelKey } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { exclusionCollector } from "../../src/route/preference.js";
import { resolveSeats } from "../../src/route/seat-resolver.js";
import { makeRepo } from "../helpers/tmprepo.js";

async function fixture() {
  const repo = makeRepo({ "fake.json": '{"tasks":{}}' });
  const adapter = new FakeAdapter(join(repo, "fake.json"));
  return {
    cfg: structuredClone(DEFAULT_CONFIG),
    adapters: [adapter],
    health: { fake: await adapter.probe() },
  };
}

test("test: a review deny list removes its seats from the review pool while those seats still work and judge", async () => {
  const { cfg, adapters, health } = await fixture();
  cfg.judge = { adapter: "fake", model: "fake-1" };
  cfg.routing.deny = { review: { models: ["fake:fake-1"] } };

  const pools = rolePools(cfg, adapters, health);
  expect(pools.review.map(channelKey)).toEqual(["fake:fake-2"]);
  expect(pools.worker.map(channelKey)).toEqual(["fake:fake-1", "fake:fake-2"]);
  expect(pools.judge).toEqual(pools.worker);
  expect(resolveSeats({ role: "judge", cfg, health, pool: pools.judge, authors: [] }).pick)
    .toMatchObject({ adapter: "fake", model: "fake-1" });
});

test("test: a consult deny list skips that consult seat and leaves the worker and review pools unchanged", async () => {
  const { cfg, adapters, health } = await fixture();
  cfg.consult.prefer = ["fake:fake-1", "fake:fake-2"];
  const before = rolePools(cfg, adapters, health);
  cfg.routing.deny = { consult: { models: ["fake-1"] } };

  const pools = rolePools(cfg, adapters, health);
  expect(pools.worker).toEqual(before.worker);
  expect(pools.review).toEqual(before.review);
  const resolved = resolveSeats({ role: "consult", cfg, adapters, health, pool: pools.consult });
  expect(resolved.ranked.map(channelKey)).toEqual(["fake:fake-2"]);
  expect(resolved.skips).toEqual([
    { entry: "fake:fake-1", channel: "fake:fake-1", reason: "denied", detail: "routing.deny (fake-1)" },
  ]);
});

test("test: an exclusion from a role deny list names that role's deny path and entry", () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  const seat = { adapter: "fake", model: "alias", identity: "served-model" };
  cfg.routing.deny = {
    models: ["alias"],
    workers: { adapters: ["fake"] },
    review: { models: ["fake:alias"] },
    judge: { adapters: ["fake"], models: ["fake:served-model"] },
    consult: { models: ["served-model"] },
  };
  const exclusion = (path: string, entry: string) => ({ scope: path, path, configPath: path, entry, by: "deny" });
  const flat = exclusion("routing.deny.models", "alias");
  expect(exclusionCollector(seat, cfg, "worker")).toEqual([flat, exclusion("routing.deny.workers.adapters", "fake")]);
  expect(exclusionCollector(seat, cfg, "review")).toEqual([flat, exclusion("routing.deny.review.models", "fake:alias")]);
  expect(exclusionCollector(seat, cfg, "judge")).toEqual([
    flat,
    exclusion("routing.deny.judge.adapters", "fake"),
    exclusion("routing.deny.judge.models", "fake:served-model"),
  ]);
  expect(exclusionCollector(seat, cfg, "consult")).toEqual([flat, exclusion("routing.deny.consult.models", "served-model")]);
});
