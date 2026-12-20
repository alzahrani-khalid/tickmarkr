import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { allAdapters, discoverChannelIdentities, rolePools, writeDoctor } from "../../src/adapters/registry.js";
import {
  renderSeatPermission, resolveSeatPermission, SEAT_CONFINEMENT_ENV, SeatPermissionLaunchError,
  seatLaunchModes, seatPermissionLine, seatPermissionTable, seatRoles, withSeatPermission,
} from "../../src/adapters/seat-permissions.js";
import { channelKey, type AuthHealth, type BillingChannel, type WorkerAdapter } from "../../src/adapters/types.js";
import { doctor } from "../../src/cli/commands/doctor.js";
import { plan } from "../../src/cli/commands/plan.js";
import { DEFAULT_CONFIG, loadConfig, repoOverlayPath } from "../../src/config/config.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { runLlmDetailed, SeatLaunchError } from "../../src/gates/llm.js";
import { saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { effectiveReviewPool, resolveSeats, type JudgeStage } from "../../src/route/seat-resolver.js";
import { consult } from "../../src/run/consult.js";
import { authedModels, makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const reason = "freehand has no read-only mode, so it can only be a worker";
const workerLine = "freehand worker headless permissions: unconfined (freehand has no sandbox: it runs with this user's rights; codex workers run workspace-write)";
const readRoles = ["review", "judge", "consult"] as const;
const free: BillingChannel = {
  adapter: "freehand", model: "openai-responses/gpt-6.1-sol", vendor: "openai", tier: "mid", channel: "sub",
};
const claude: BillingChannel = {
  adapter: "claude-code", model: "sonnet", vendor: "anthropic", tier: "mid", channel: "sub",
};
const pin = ({ adapter, model }: BillingChannel) => ({ adapter, model });
const freeKey = channelKey(free);
const liveHealth = (model: string): AuthHealth => ({
  installed: true, authed: true, models: [model], modelAuth: authedModels([model]),
});

function stub(seat: BillingChannel, headlessCommand = vi.fn(() => "printf OK")): WorkerAdapter {
  return {
    id: seat.adapter,
    vendor: seat.vendor,
    channels: () => [seat],
    probe: async () => liveHealth(seat.model),
    interactiveCommand: () => null,
    headlessCommand,
    invoke: () => { throw new Error("unexpected worker dispatch"); },
    parse: () => { throw new Error("unexpected worker result"); },
    trustDialog: { kind: "none", reason: "fixture" },
  };
}

function repoWithPlan(overlay: Record<string, unknown> = {}) {
  vi.stubEnv("XDG_CONFIG_HOME", makeTestTempDir("freehand-roles-xdg-"));
  vi.stubEnv("NO_COLOR", "1");
  const repo = makeRepo({ "work.txt": "fixture\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1", { acceptance: ["judge me"] })],
  }));
  writeFileSync(repoOverlayPath(repo), JSON.stringify({
    visibility: { worker: "print", llm: "headless" },
    tiers: { freehand: { vendor: "openai", channel: "sub", models: { [free.model]: "mid" } } },
    routing: { map: { implement: { pin: { via: free.adapter, model: free.model } } } },
    ...overlay,
  }));
  writeDoctor(repo, { freehand: liveHealth(free.model), "claude-code": liveHealth(claude.model) });
  return repo;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test("test: the permission table admits freehand as a worker and refuses review judge and consult with the missing read-only mode as reason", () => {
  expect(seatPermissionTable.freehand).toEqual({ worker: "W", review: reason, judge: reason, consult: reason });
  for (const setting of [undefined, "all"]) {
    vi.stubEnv(SEAT_CONFINEMENT_ENV, setting);
    for (const launchMode of seatLaunchModes) {
      const request = { adapter: "freehand", launchMode };
      expect(resolveSeatPermission({ ...request, role: "worker" })).toMatchObject({ state: "legacy", requirement: "W" });
      for (const role of readRoles) {
        expect(resolveSeatPermission({ ...request, role })).toEqual({ state: "unavailable", requirement: "R", reason });
      }
    }
  }
});

test("test: no review judge or consult draw returns a freehand seat and the worker pool keeps it", async () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.review.prefer = [freeKey, channelKey(claude)];
  cfg.consult = { ...cfg.consult, ...pin(free), prefer: [freeKey, channelKey(claude)] };
  const adapters = [stub(free), stub(claude)];
  const health = { freehand: liveHealth(free.model), "claude-code": liveHealth(claude.model) };
  const pool = [free, claude];
  const view = { cfg, pool, health, adapters };
  for (const setting of [undefined, "all"]) {
    vi.stubEnv(SEAT_CONFINEMENT_ENV, setting);
    const pools = rolePools(cfg, adapters, health);
    expect(pools.worker).toEqual(pool);
    expect(discoverChannelIdentities(cfg, adapters, health)).toEqual(pool);
    for (const role of readRoles) expect(pools[role], role).toEqual([claude]);

    // Direct callers can hand the resolver stale or unfiltered pools.
    const review = { ...view, role: "review", prefer: cfg.review.prefer } as const;
    expect(resolveSeats(review).ranked).toEqual([claude]);
    expect(effectiveReviewPool({ ...review, author: free, authorChannels: pool }).ranked).toEqual([claude]);
    expect(resolveSeats({ ...view, role: "consult", pin: pin(free) })).toMatchObject({
      pick: claude, ranked: [claude], pinRefusal: reason,
    });
    const judge = { ...view, role: "judge", authors: [] } as const;
    cfg.judge = pin(claude);
    expect(resolveSeats(judge).ranked.map(channelKey)).toEqual([channelKey(claude)]);
    cfg.judge = pin(free);
    const stages: JudgeStage[] = [
      { kind: "primary" }, { kind: "failover", avoid: channelKey(claude) },
      { kind: "adjudicate", avoid: channelKey(claude) },
    ];
    for (const stage of stages) {
      expect(resolveSeats({ ...judge, stage })).toMatchObject({ pick: null, ranked: [], pinRefusal: reason });
    }
  }

  cfg.consult.prefer = [freeKey];
  const driver = new SubprocessDriver();
  const slot = vi.spyOn(driver, "slot");
  const onInvocation = vi.fn();
  const dir = makeTestTempDir("freehand-consult-");
  const result = await consult({
    taskId: "T1", trigger: "fixture", journalTail: "", transcript: "", diff: "", gates: [],
  }, cfg, adapters, driver, dir, dir, { channels: pool, health, onInvocation });
  expect(result).toMatchObject({ action: "human", notes: expect.stringContaining(reason) });
  expect(slot).not.toHaveBeenCalled();
  expect(onInvocation).not.toHaveBeenCalled();
  for (const adapter of adapters) expect(adapter.headlessCommand).not.toHaveBeenCalled();
});

test("test: plan names the refused preference or pin with its reason before any dispatch", async () => {
  const adapters = [stub(free), stub(claude)];
  const repo = repoWithPlan({
    judge: pin(free),
    review: { prefer: [channelKey(claude), "freehand", free.model] },
    consult: { ...pin(free), prefer: [channelKey(claude), "freehand:unconfigured"] },
  });
  const cfg = loadConfig(repo);
  expect(cfg.routing.deny).toBeUndefined();
  for (const setting of [undefined, "all"]) {
    vi.stubEnv(SEAT_CONFINEMENT_ENV, setting);
    const out = await plan([], repo, adapters);
    const taskAt = out.search(/^  T1\s+implement\s/m);
    expect(taskAt).toBeGreaterThan(0);
    const seats = out.slice(0, taskAt);
    expect(seats).toContain(`  judge: none — pin ${freeKey}: ${reason}`);
    expect(seats).toContain(`    skipped freehand (${freeKey}) — denied: ${reason}`);
    expect(seats).toContain(`    skipped ${free.model} (${freeKey}) — denied: ${reason}`);
    expect(seats).toContain(`    skipped freehand:unconfigured — denied: ${reason}`);
    expect(seats).toContain(`    skipped pin ${freeKey} — ${reason}`);
    expect(out).toContain(`    judge: none — ${freeKey}: ${reason}`);
  }
  for (const adapter of adapters) expect(adapter.headlessCommand).not.toHaveBeenCalled();
});

test("test: a read-only launch that reaches freehand fails before a process starts with or without the confinement opt-in", async () => {
  const cwd = makeTestTempDir("freehand-launch-roles-");
  const build = vi.fn(() => "printf unexpected");
  const adapter = stub(free, build);
  const driver = new SubprocessDriver();
  const slot = vi.spyOn(driver, "slot");
  for (const setting of [undefined, "all"]) {
    vi.stubEnv(SEAT_CONFINEMENT_ENV, setting);
    for (const role of readRoles) {
      for (const launchMode of ["headless", "pane"] as const) {
        const request = { adapter: free.adapter, role, launchMode };
        const profile = resolveSeatPermission(request);
        expect(() => renderSeatPermission(profile, build)).toThrow(SeatPermissionLaunchError);
        expect(() => withSeatPermission({
          ...request, profile, invocation: { cwd, promptFile: join(cwd, "p") },
        }, build)).toThrow(reason);
        // Gate transports translate permission errors into their typed launch failure.
        const via = launchMode === "pane" ? { driver, name: role } : undefined;
        await expect(runLlmDetailed(adapter, free.model, `TICKMARKR-${role.toUpperCase()}\n`, cwd, via))
          .rejects.toThrow(new SeatLaunchError(freeKey, new SeatPermissionLaunchError(reason)));
      }
    }
  }
  expect(build).not.toHaveBeenCalled();
  expect(slot).not.toHaveBeenCalled();
});

test("test: doctor and plan say that a freehand worker runs without a sandbox and that codex workers run workspace-write", async () => {
  vi.stubEnv(SEAT_CONFINEMENT_ENV, undefined);
  const repo = repoWithPlan();
  const adapters = [stub(free), stub(claude)];
  const preview = await plan([], repo, adapters);
  expect(preview).toContain(workerLine);
  const report = await doctor([], repo, adapters, {
    askedKey: { prompted: false, error: "fixture" },
    catalog: { source: "cache", stale: false, catalog: { schemaVersion: 1, fetchedAt: new Date().toISOString(), modelsDev: {} } },
    gateway: { env: {} },
  });
  expect(report).toContain(workerLine);
  expect(report).toContain("FreeHand omits AGENTS.md in worktrees it was never told to trust");
});

test("test: every other adapter keeps its pools and its permission lines", () => {
  const seats: BillingChannel[] = allAdapters().filter((a) => a.id !== "freehand").map((a) => ({
    adapter: a.id, model: "fixture-model", vendor: a.vendor, channel: "sub", tier: "mid",
  }));
  const roster = [...seats, free];
  const adapters = roster.map((seat) => stub(seat));
  const health = Object.fromEntries(roster.map((seat) => [seat.adapter, liveHealth(seat.model)]));
  for (const confinement of [undefined, "all"]) {
    vi.stubEnv(SEAT_CONFINEMENT_ENV, confinement);
    const pools = rolePools(DEFAULT_CONFIG, adapters, health);
    expect(pools.worker).toEqual(roster);
    for (const role of readRoles) expect(pools[role], role).toEqual(seats);
    for (const { adapter } of seats) {
      for (const role of seatRoles) {
        const output = seatPermissionLine({ adapter, role, launchMode: "headless" });
        const status = adapter === "codex" || adapter === "claude-code" || (adapter === "agy" && role !== "worker")
          ? (confinement ? "confined" : "unconfined (launch confinement not active")
          : (adapter === "agy" ? "unconfined (probe did not demonstrate" : "unconfined (no probe for this launch mode)");
        expect(output.startsWith(`  ${adapter} ${role} headless permissions: ${status}`), output).toBe(true);
      }
    }
  }
});
