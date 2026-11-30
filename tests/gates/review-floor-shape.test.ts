import { expect, test } from "vitest";
import type { BillingChannel } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { gateReviewerFloor, pickReviewer, reviewGate } from "../../src/gates/review.js";
import { TaskSchema } from "../../src/graph/schema.js";
import { makeRepo, T } from "../helpers/tmprepo.js";

const writer: BillingChannel = { adapter: "writer", model: "writer-mid", vendor: "writer", channel: "sub", tier: "mid" };

test("the reviewer floor table over author tier, shape floor and review floor gives the maximum and names task floor when the shape floor decides", () => {
  const tiers = ["frontier", "mid", "cheap"] as const;
  const cfg = structuredClone(DEFAULT_CONFIG);
  for (const authorTier of tiers) {
    for (const shapeFloor of [undefined, "mid", "frontier"] as const) {
      cfg.routing.floors = shapeFloor ? { implement: shapeFloor } : {};
      for (const reviewFloor of ["worker", "mid"] as const) {
        cfg.review.floor = reviewFloor;
        const floor = tiers.find((t) => t === authorTier || t === shapeFloor || t === reviewFloor)!;
        const cause = floor === authorTier ? "author-tier" : floor === shapeFloor ? "task-floor" : "config";
        const actual = gateReviewerFloor({ shape: "implement" }, cfg, { ...writer, tier: authorTier }, []);
        expect(actual, JSON.stringify({ authorTier, shapeFloor, reviewFloor })).toEqual({ floor, cause });
      }
    }
  }
});

test("a task hint can raise its shape floor and a caller without a shape keeps its own floor", () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.routing.floors = { implement: "frontier", chore: "mid" };
  const floor = (task: Parameters<typeof gateReviewerFloor>[0]) => gateReviewerFloor(task, cfg, writer, []);
  expect(floor({ shape: "implement", routingHints: { floor: "cheap" } })).toEqual({ floor: "frontier", cause: "task-floor" });
  expect(floor({ shape: "chore", routingHints: { floor: "frontier" } })).toEqual({ floor: "frontier", cause: "task-floor" });
  expect(floor({ routingHints: { floor: "frontier" } })).toEqual({ floor: "frontier", cause: "task-floor" });
  expect(floor({})).toEqual({ floor: "mid", cause: "author-tier" });
});

test("a mid writer of a task whose shape the config floors at frontier gets no mid reviewer", async () => {
  const repo = makeRepo({ "a.txt": "x\n" });
  const task = TaskSchema.parse(T("T1", { shape: "implement" }));
  const mid: BillingChannel = { adapter: "other", model: "google/gemini-3.8-flash", vendor: "google", channel: "sub", tier: "mid" };
  const channels = [writer, mid];
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.routing.floors = { implement: "frontier", chore: "mid" };
  const midFloor = gateReviewerFloor({ shape: "chore" }, cfg, writer, channels).floor;
  expect(pickReviewer(writer, channels, [], [], midFloor)).toEqual(mid);
  const refused = await reviewGate(task, repo, "HEAD", writer, channels, [], cfg);
  expect(refused.pass).toBe(false);
  expect(refused.meta).toMatchObject({ noEligibleReviewer: true, reviewerFloor: "frontier", reviewerFloorCause: "task-floor" });
});
