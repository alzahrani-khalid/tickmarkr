import { expect, test } from "vitest";
import { codex } from "../../src/adapters/codex.js";
import { rolePools, writeDoctor } from "../../src/adapters/registry.js";
import { channelKey, channelsFromConfig, type AuthHealth, type WorkerAdapter } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG, type Tier } from "../../src/config/config.js";
import { reviewGate } from "../../src/gates/review.js";
import { TaskSchema } from "../../src/graph/schema.js";
import { authedModels, makeTestTempDir, T } from "../helpers/tmprepo.js";

const resume = "resume after changing the config: a running daemon reads its config once";

function fleet() {
  const repo = makeTestTempDir("seatless-");
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.tiers = {};
  cfg.review.floor = "frontier";
  const health: Record<string, AuthHealth> = {};
  const adapters: WorkerAdapter[] = [];
  function add(id: string, vendor: string, models: Record<string, Tier>, extra: Partial<AuthHealth> = {}) {
    cfg.tiers[id] = { vendor, channel: "sub", models };
    health[id] = { installed: true, authed: true, models: Object.keys(models), modelAuth: authedModels(Object.keys(models)), ...extra };
    adapters.push({ ...codex, id, vendor, channels: (cfg) => channelsFromConfig(id, cfg),
      headlessCommand: () => { throw new Error("a seatless gate cannot dispatch"); } });
  }
  add("writer", "one", { "google/draft": "mid" });
  const writer = "writer:google/draft";
  async function gate(authors = [writer], excluded: string[] = []) {
    writeDoctor(repo, health);
    const { review } = rolePools(cfg, adapters, health);
    const author = review.find((c) => channelKey(c) === writer)!;
    const result = await reviewGate(TaskSchema.parse(T("T1")), repo, "HEAD", author, review, adapters, cfg,
      undefined, excluded, undefined, undefined, undefined, [], [], authors);
    expect(result).toMatchObject({ pass: false, meta: { noEligibleReviewer: true } });
    return result.details;
  }
  return { add, cfg, writer, gate, health };
}

test("a seatless review names its floor and each excluded author vendor", async () => {
  const f = fleet();
  f.add("fixer", "two", { "repair-model": "mid" });
  expect((await f.gate([f.writer, "fixer:repair-model"])).split("\n").slice(0, 3)).toEqual([
    "unreadable — no cross-vendor reviewer available at or above frontier floor (config)",
    "excluded author vendor one (author writer:google/draft)",
    "excluded author vendor two (author fixer:repair-model)",
  ]);
});

test("a seatless review names every blocker of the nearest configured model each with its own remedy", async () => {
  const f = fleet();
  f.add("fixer", "two", { "openai/repair": "mid" });
  f.add("same-provider", "three", { "google/other": "frontier" });
  f.add("same-base", "four", { "other/draft": "frontier", "other/repair": "frontier" });
  f.add("fixer-provider", "eight", { "openai/other": "frontier" });
  f.add("other-mid", "five", { "mid-b": "mid" });
  f.add("preferred-cheap", "six", { "cheap-a": "cheap" });
  f.add("nearest", "seven", { "mid-a": "mid" }, { modelAuth: {} });
  f.cfg.review.prefer = ["preferred-cheap", "nearest"];
  const authors = [f.writer, "fixer:openai/repair"];
  f.cfg.routing.allow = { models: authors };
  f.cfg.routing.deny = { adapters: ["nearest"], models: ["nearest:mid-a"] };
  const details = await f.gate(authors);
  expect(details.split("\n").slice(3)).toEqual([
    "nearest configured review model nearest:mid-a: below the frontier floor — set tiers.nearest.models.mid-a: frontier; "
    + "not in routing.allow — add nearest:mid-a to routing.allow.models; denied by routing.deny entry nearest — remove nearest from routing.deny.adapters; "
    + "denied by routing.deny entry nearest:mid-a — remove nearest:mid-a from routing.deny.models; no model auth verdict — run tickmarkr doctor --probe",
    resume,
  ]);
});

test("probe, installation, listing, servability and run exclusions have their own seatless details", async () => {
  const f = fleet();
  f.add("review", "two", { "top": "frontier", "listed": "cheap" }, {
    installed: false, authed: false, modelsDetectedAt: "2026-07-16", models: ["listed"], modelsHidden: ["top"], servable: ["listed"],
    modelAuth: { top: { authed: false, reason: "quota exhausted", probedAt: "2026-07-16" } },
  });
  const remedy = () => f.gate([f.writer], ["review:top"]).then((s) => s.split("\n")[2]);
  expect(await remedy()).toBe("nearest configured review model review:top: probe failed — quota exhausted; review CLI not installed — install it; "
    + "hidden by its CLI; outside its CLI's servable list; flaked or retired this run — approve --recheck re-probes a retired seat");
  Object.assign(f.health.review, { installed: true, modelsHidden: [], servable: undefined, modelAuth: {} });
  f.cfg.routing.allowUnverifiedModels = true;
  expect(await remedy()).toBe("nearest configured review model review:top: review CLI not signed in — sign in; unlisted by its CLI; "
    + "flaked or retired this run — approve --recheck re-probes a retired seat");
});

test("a seatless review with no configured model of another vendor names the missing vendor and says to resume after changing the config", async () => {
  const f = fleet();
  f.add("absent", "uninstalled", {}, { installed: false });
  f.add("spare", "two", {}, { models: ["alias-for-one", "two-top"] });
  f.cfg.tiers.spare.modelOverrides = { "alias-for-one": { vendor: "one" } };
  expect((await f.gate()).split("\n").slice(2)).toEqual([
    "no configured review model has a vendor outside the author vendors (one). Add a model of another vendor — for two, set tiers.spare.models.two-top: frontier",
    resume,
  ]);
  f.health.spare.installed = false;
  expect((await f.gate()).split("\n").slice(2)).toEqual([
    "no configured review model has a vendor outside the author vendors (one). Add a model of another vendor", resume,
  ]);
});
