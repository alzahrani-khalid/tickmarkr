import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { writeDoctor } from "../../src/adapters/registry.js";
import { channelsFromConfig, type WorkerAdapter } from "../../src/adapters/types.js";
import { fleetCommand } from "../../src/cli/commands/fleet-screen.js";
import { saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";

let home: string;
afterEach(() => { vi.unstubAllEnvs(); if (home) rmSync(home, { recursive: true, force: true }); });
const now = Date.parse("2026-12-17T12:00:00Z");
const fresh = { authed: true, probedAt: new Date(now).toISOString() };
const stale = { authed: true, probedAt: "2025-01-01T00:00:00Z" };
const denied = vi.fn(() => { throw new Error("preview must not probe"); });
function setup(review = true) {
  home = mkdtempSync(join(tmpdir(), "advice-"));
  vi.stubEnv("HOME", home);
  const state = join(home, ".tickmarkr"); mkdirSync(state);
  const adapters = ["freehand", "lab", "paid"].map(id => ({ id, channels: cfg => channelsFromConfig(id, cfg), probe: denied } as WorkerAdapter));
  const worker = "openai-responses/worker";
  writeFileSync(join(state, "config.yaml"), `tiers:
  freehand:
    vendor: openai
    channel: sub
    models: { ${worker}: frontier }
  lab:
    vendor: anthropic
    channel: sub
    models: { small: cheap, big: frontier, banned: frontier, old: frontier, listed: frontier }
  paid:
    vendor: google
    channel: api
    models: { large: frontier }
judge: { adapter: lab, model: big }
consult: { adapter: lab, model: big }
routing:
  floors: { chore: cheap }
  deny: { models: ["lab:banned"] }
`);
  const row = (modelAuth: Record<string, typeof fresh>) => ({ installed: true, authed: true, models: Object.keys(modelAuth), modelAuth });
  writeDoctor(home, {
    freehand: row({ [worker]: fresh }),
    lab: row({ small: fresh, ...(review ? { big: fresh } : {}), banned: fresh, old: stale }),
    paid: row({ large: fresh }),
  });
  const pins = [undefined, { via: "freehand", model: worker }, { via: "paid", model: "large" }, { via: "lab", model: "small" }, { via: "lab", model: "banned" }];
  saveGraph(home, validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: pins.map((pin, i) => ({
    id: `T${i}`, title: "fixture", goal: "fixture", shape: "chore", complexity: 3, files: ["a"], acceptance: ["test"],
    routingHints: { pin, floor: i === 3 ? "frontier" : "cheap" },
  })) }));
  const run = async (...args: string[]) => {
    const result = await fleetCommand(["recommend", ...args, "--global-dir", home], home, adapters, { now, doctor: denied });
    if (typeof result !== "string") throw new Error(result.out);
    return result;
  };
  return { run, json: async (...args: string[]) => JSON.parse(await run(...args, "--json")), state };
}

test("all preferences keep pins, role denies, independent review and floors; paid API needs opt-in", async () => {
  const f = setup();
  const before = readdirSync(f.state);
  for (const preference of ["quality", "economy", "balanced", "throughput"]) {
    const view = await f.json(preference);
    expect(view.consult).toBe("lab:big");
    expect(view.lines[0].primary).toMatchObject({ worker: "freehand:openai-responses/worker", reviewer: "lab:big", judge: "lab:big" });
    expect(view.lines[1].alternatives).toEqual([]);
    for (const i of [2, 3, 4]) expect(view.lines[i].primary).toBeNull();
    expect(view.lines[0].alternatives).toEqual([]); // FreeHand cannot review lab workers
  }
  const paid = await f.json("economy", "--allow-paid");
  expect(paid.lines[2].primary.worker).toBe("paid:large");
  expect(paid.lines[0].primary.worker).toBe("lab:small");
  expect(paid.lines[0].alternatives.length).toBeGreaterThan(0);
  expect((await f.json("quality", "--allow-paid")).lines[0].primary.tier).toBe("frontier");
  expect(await f.run("balanced")).toContain("subscriptions only");
  expect(denied).not.toHaveBeenCalled();
  expect(readdirSync(f.state)).toEqual(before);
});

test("a worker with no independent reviewer at floor is a gap, even when pinned", async () => {
  const { json } = setup(false);
  const view = await json();
  expect(view.lines[1].primary).toBeNull();
  expect(view.lines[1].gaps.join(" ")).toContain("no independent reviewer");
  expect(view.consult).toBeNull();
});
