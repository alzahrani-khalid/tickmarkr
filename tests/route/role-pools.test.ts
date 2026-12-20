// v1.87 T2: policy-truth for every seat that reads the code — not just workers.
// `discoverChannels` gains an OPTIONAL role (default "worker"), `rolePools` builds one pool per seat
// role, and the judge / judge-failover / consult seats are checked against the operator's deny before
// a dispatch is spent on them. Every pre-existing two/three-argument call keeps its present behaviour.
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { allAdapters, discoverChannels, rolePools, writeDoctor } from "../../src/adapters/registry.js";
import { plan } from "../../src/cli/commands/plan.js";
import { type Assignment, type AuthHealth, type BillingChannel, channelKey, channelsFromConfig, shq, type WorkerAdapter } from "../../src/adapters/types.js";
import { admitFleet } from "../../src/fleet/admission.js";
import { inspectFleet } from "../../src/fleet/inventory.js";
import { DEFAULT_CONFIG, loadConfig, loadConfigWithMode, type TickmarkrConfig } from "../../src/config/config.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { pickReviewer, reviewGate } from "../../src/gates/review.js";
import { runGates } from "../../src/gates/run-gates.js";
import { saveGraph, tickmarkrDir } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { pickRole } from "../../src/route/role-pick.js";
import { consult, type Dossier } from "../../src/run/consult.js";
import { authedModels, makeRepo } from "../helpers/tmprepo.js";

const SRC = (rel: string) => readFileSync(join(import.meta.dirname, "../../src", rel), "utf8");

function repoWithOverlay(yaml: string) {
  const globalDir = mkdtempSync(join(tmpdir(), "tickmarkr-cfg-g-"));
  const repo = mkdtempSync(join(tmpdir(), "tickmarkr-cfg-r-"));
  mkdirSync(join(repo, ".tickmarkr"), { recursive: true });
  writeFileSync(join(repo, ".tickmarkr", "config.yaml"), yaml);
  return loadConfig(repo, { globalDir });
}

const adapters = allAdapters().filter((a) => a.id !== "fake");
const health = (): Record<string, AuthHealth> =>
  Object.fromEntries(adapters.map((a) => [a.id, { installed: true, authed: true, modelAuth: authedModels(a.channels(DEFAULT_CONFIG).map((c) => c.model)) }]));

// ── judge harness (shape borrowed from tests/gates/judge-retry.test.ts) ───────────────────────────
class CountingFake extends FakeAdapter {
  calls: string[] = [];
  headlessCommand(promptFile: string, model: string): string {
    this.calls.push(model);
    return super.headlessCommand(promptFile, model);
  }
}

function countingFake(verdicts: unknown[]): CountingFake {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-role-judge-"));
  const p = join(dir, "s.json");
  writeFileSync(p, JSON.stringify({ tasks: {}, judge: verdicts }));
  return new CountingFake(p);
}

const PASS_VERDICT = { pass: true, criteria: [{ criterion: "a", met: true, reason: "r", evidence: { path: "a.txt", line: 1 } }] };
const JUDGE_GATES = ["build", "test", "lint", "evidence", "scope", "acceptance"];
const author: Assignment = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
const FAKE_TWO_CHANNELS: BillingChannel[] = [
  { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "sub", tier: "frontier" },
  { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "api", tier: "frontier" },
];

const mkTask = () =>
  validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 8, acceptance: ["a"], gates: JUDGE_GATES, files: [] }],
  }).tasks[0];

function repoWithCommit() {
  const repo = makeRepo({ "a.txt": "x\n" });
  const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  writeFileSync(join(repo, "a.txt"), "y\n");
  execSync("git add -A && git commit -m work --no-gpg-sign", { cwd: repo });
  return { repo, base };
}

async function judgeCtx(repo: string, base: string, fake: CountingFake, judgeModel: string, deny: string[]) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge.adapter = "fake";
  cfg.judge.model = judgeModel;
  cfg.routing.deny = { models: deny };
  return {
    worktree: repo, baseRef: base, author,
    result: { ok: true, summary: "", deviations: [] as string[], raw: "" },
    commands: {} as Record<string, string>,
    baseline: await captureBaseline(repo, {}),
    channels: FAKE_TWO_CHANNELS, judgeChannels: FAKE_TWO_CHANNELS,
    adapters: [fake] as WorkerAdapter[], cfg,
  };
}

// ── consult harness (shape borrowed from tests/run/consult.test.ts) ───────────────────────────────
const dossier: Dossier = {
  taskId: "T1", trigger: "gate-fail", journalTail: "[]", transcript: "t",
  diff: "d", gates: [{ gate: "scope", pass: false, details: "out of scope" }],
};

function seatAdapter(id: string, verdict: unknown): { adapter: WorkerAdapter; calls: string[] } {
  const calls: string[] = [];
  const adapter = {
    id,
    headlessCommand(promptFile: string, model: string): string {
      calls.push(model);
      const js = `const fs=require("fs");const n=/VERDICT_NONCE: ([0-9a-f]+)/.exec(fs.readFileSync(${JSON.stringify(promptFile)},"utf8"))[1];console.log(JSON.stringify({nonce:n,...${JSON.stringify(verdict)}}))`;
      return `node -e ${shq(js)}`;
    },
  } as unknown as WorkerAdapter;
  return { adapter, calls };
}

const consultCfg = (deny: string[]): TickmarkrConfig => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.consult = { adapter: "omega", model: "om-1", stallMinutes: 15, prefer: ["alpha:a-1", "beta:b-1"] };
  cfg.routing.deny = { models: deny };
  return cfg;
};
const runDir = () => mkdtempSync(join(tmpdir(), "tickmarkr-role-consult-"));

describe("v1.87 T2 role-scoped channel pools", () => {
  test("test: a channel denied only under deny.workers fills the review seat while the worker pool excludes it, proven through the daemon's role-scoped pools rather than the bare predicate", () => {
    const cfg = repoWithOverlay("routing:\n  deny:\n    workers:\n      models: [codex:gpt-6-sol]\n");
    // The daemon now enters through fleet admission. With no opt-in, its
    // per-role pools must still be exactly the registry's, not one worker list.
    const repo = makeRepo({ "a.txt": "x" });
    const h = health(), { mode } = loadConfigWithMode(repo);
    const { inventory } = inspectFleet(repo, cfg, [], null);
    const { pools } = admitFleet(repo, { cfg, mode }, adapters, h, inventory, [mkTask()]);
    expect(pools).toEqual(rolePools(cfg, adapters, h));
    const target = { adapter: "codex", model: "gpt-6-sol" };

    // the pools disagree, which is the whole point: dispatch is benched, verification is not
    expect(pools.worker).not.toContainEqual(expect.objectContaining(target));
    expect(pools.review).toContainEqual(expect.objectContaining(target));

    // and the denied channel really does FILL the review seat when picked out of the review pool
    const reviewAuthor: Assignment = { adapter: "claude-code", model: "fable", channel: "sub", tier: "frontier" };
    const seat = pickReviewer(reviewAuthor, pools.review, [], ["codex:gpt-6-sol"]);
    expect(channelKey(seat!)).toBe("codex:gpt-6-sol");
    // the same pick over the WORKER pool can never land there — the channel isn't in it
    const fromWorkerPool = pickReviewer(reviewAuthor, pools.worker, [], ["codex:gpt-6-sol"]);
    expect(fromWorkerPool && channelKey(fromWorkerPool)).not.toBe("codex:gpt-6-sol");

    // proven through the DAEMON's pools: it builds them once and hands each seat its own
    const daemon = SRC("run/daemon.ts");
    expect(daemon).toContain("const admission = admitFleet(repoRoot, rm, adapters, health, inventory, graph.tasks");
    expect(daemon).toContain("const pools = admission.pools");
    expect(daemon).toContain("const channels = pools.worker");
    expect(daemon).toContain("channels: pools.review");
    expect(daemon).toContain("judgeChannels: pools.judge");
    expect(daemon).toContain("channels: pools.consult");
  });

  test("test: a routing.deny entry naming the judge model refuses the judge and its failover before dispatch, and the recorded gate result names the deny entry", async () => {
    // (a) the configured judge is denied — a PASS verdict sits queued and is never asked for
    const { repo, base } = repoWithCommit();
    const denied = countingFake([PASS_VERDICT]);
    const { results } = await runGates(mkTask(), await judgeCtx(repo, base, denied, "fake-1", ["fake-1"]));
    const acc = results.find((r) => r.gate === "acceptance")!;
    expect(acc.pass).toBe(false);
    expect(acc.details).toContain("fake:fake-1");
    expect(acc.details).toMatch(/routing\.deny/);
    expect(acc.details).toContain("fake-1"); // the deny entry itself
    expect(denied.calls).toEqual([]); // refused BEFORE dispatch

    // (b) the failover seat obeys the same rule: fake:fake-1 is denied, so an unparseable verdict
    // from the allowed judge can never fail over onto it.
    const { repo: r2, base: b2 } = repoWithCommit();
    const flaky = countingFake(["not a verdict at all", PASS_VERDICT]);
    const { results: r } = await runGates(mkTask(), await judgeCtx(r2, b2, flaky, "fake-2", ["fake-1"]));
    const acc2 = r.find((x) => x.gate === "acceptance")!;
    expect((acc2.meta!.judgeRetry as { retried: string }).retried).toBe("fake:fake-2");
    expect(flaky.calls).toEqual(["fake-2", "fake-2"]);
    expect(flaky.calls).not.toContain("fake-1");
  });

  test("test: a model-scoped deny skips a consult.prefer seat, and the final pinned consult seat is checked by the same rule", async () => {
    // bare model id — not adapter, not adapter:model — still bans the alpha prefer seat
    const alpha = seatAdapter("alpha", { action: "reroute", notes: "denied seat must not answer" });
    const beta = seatAdapter("beta", { action: "retry", notes: "seat beta" });
    const omega = seatAdapter("omega", { action: "human", notes: "pin must not answer" });
    const v = await consult(
      dossier, consultCfg(["a-1"]), [alpha.adapter, beta.adapter, omega.adapter],
      new SubprocessDriver(), "/tmp", runDir(),
      { channels: [
        { adapter: "alpha", vendor: "alpha-vendor", model: "a-1", channel: "sub", tier: "frontier" },
        { adapter: "beta", vendor: "beta-vendor", model: "b-1", channel: "sub", tier: "frontier" },
      ] },
    );
    expect(v).toEqual({
      action: "retry", notes: "seat beta",
      adapter: "beta", model: "b-1", vendor: "beta-vendor",
    });
    expect(alpha.calls).toEqual([]);
    expect(beta.calls).toEqual(["b-1"]);

    // the FINAL pinned seat is checked by the same rule — a bare model deny on om-1 refuses it too
    const alpha2 = seatAdapter("alpha", { action: "reroute", notes: "not live" });
    const omega2 = seatAdapter("omega", { action: "reroute", notes: "pinned seat must not answer" });
    const pinned = await consult(
      dossier, consultCfg(["om-1"]), [alpha2.adapter, omega2.adapter],
      new SubprocessDriver(), "/tmp", runDir(),
      { channels: [] },
    );
    expect(omega2.calls).toEqual([]);
    expect(pinned.action).toBe("human");
    expect(pinned.notes).toMatch(/routing\.deny/);
    expect(pinned.notes).toContain("om-1");
  });

  test("the diff adds an optional role argument defaulting to worker and a role-scoped pool builder, so the two-argument form keeps its present behaviour, cited from the changed signature and pool-builder hunks", () => {
    const registry = SRC("adapters/registry.ts");
    expect(registry).toContain('role: PreferenceRole = "worker"'); // changed signature hunk
    expect(registry).toContain("export function rolePools("); // pool-builder hunk
    expect(registry).toContain("discoverChannels(cfg, adapters, health, role)");

    // the omitted argument IS the worker role, with or without a deny block in play
    for (const cfg of [
      repoWithOverlay(""),
      repoWithOverlay("routing:\n  deny:\n    workers:\n      models: [codex:gpt-5.5]\n"),
      repoWithOverlay("routing:\n  deny:\n    models: [codex:gpt-5.5]\n"),
    ]) {
      const h = health();
      expect(discoverChannels(cfg, adapters, h)).toEqual(discoverChannels(cfg, adapters, h, "worker"));
      expect(discoverChannels(cfg, adapters, h)).toEqual(rolePools(cfg, adapters, h).worker);
    }
  });
});


// Real discovery inputs shared by the strict picker and the production role callers.
function preferredFleet() {
  const cfg = consultCfg([]);
  cfg.visibility.llm = "headless";
  const alpha = seatAdapter("alpha", { action: "retry", notes: "alpha" });
  const beta = seatAdapter("beta", { action: "retry", notes: "beta" });
  const omega = seatAdapter("omega", { action: "retry", notes: "pin" });
  const seats = [beta, alpha, omega]; // discovery order deliberately opposes prefer order
  cfg.tiers.alpha = { vendor: "a-vendor", channel: "sub", models: { "a-1": "frontier", "a-sibling": "frontier" } };
  cfg.tiers.beta = { vendor: "b-vendor", channel: "sub", models: { "b-1": "frontier" } };
  cfg.tiers.omega = { vendor: "pin-vendor", channel: "sub", models: { "om-1": "frontier" } };
  const health: Record<string, AuthHealth> = {};
  for (const { adapter } of seats) {
    adapter.channels = (c) => channelsFromConfig(adapter.id, c);
    const models = Object.keys(cfg.tiers[adapter.id].models);
    health[adapter.id] = { installed: true, authed: true, models, modelAuth: authedModels(models) };
  }
  return { cfg, health, adapters: seats.map((s) => s.adapter), alpha, beta, omega };
}

test("test: production consult equals the strict role picker when preferred A changes from healthy to denied/unhealthy with B eligible, so duplicated ranking or applying worker-only deny to consult fails", async () => {
  const { cfg, health, adapters, alpha, beta, omega } = preferredFleet();
  const run = async (expected: string) => {
    const strict = pickRole("consult", cfg, adapters, health);
    expect(strict.ok).toBe(true);
    if (!strict.ok) throw new Error(strict.reason);
    expect(channelKey(strict.channel)).toBe(expected);
    const actual = await consult(dossier, cfg, adapters, new SubprocessDriver(), "/tmp", runDir(), {
      channels: discoverChannels(cfg, adapters, health, "consult"),
    });
    expect(`${actual.adapter}:${actual.model}`).toBe(channelKey(strict.channel));
  };
  cfg.routing.deny = { workers: { adapters: ["alpha"] } };
  await run("alpha:a-1");
  cfg.consult.prefer = ["beta:b-1", "alpha:a-1"];
  await run("beta:b-1");
  cfg.consult.prefer.reverse();
  cfg.routing.deny.models = ["a-1"];
  await run("beta:b-1");
  delete cfg.routing.deny.models;
  health.alpha.modelAuth!["a-1"].authed = false;
  // The sibling remains live: adapter-only liveness would incorrectly resurrect a-1.
  expect(discoverChannels(cfg, adapters, health, "consult").some((c) => c.model === "a-sibling")).toBe(true);
  await run("beta:b-1");
  expect(alpha.calls).toEqual(["a-1"]);
  expect(beta.calls).toEqual(["b-1", "b-1", "b-1"]);
  expect(omega.calls).toEqual([]);
});

test("test: the production review gate shares the strict review picker preference order within its author-excluded floor-eligible pool, so prefer resurrecting an excluded author or vendor fails", async () => {
  const { repo, base } = repoWithCommit();
  const fake = countingFake([]);
  // Replace the script with a real, nonce-aware approving review fixture.
  const approving = seatAdapter("fake", { approve: true, issues: [] });
  fake.headlessCommand = approving.adapter.headlessCommand;
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.visibility.llm = "pane";
  const via = { driver: new SubprocessDriver(), nameFor: () => "review-order", labelFor: () => "REVIEW" };
  const pool: BillingChannel[] = [
    ...FAKE_TWO_CHANNELS,
    { adapter: "fake", model: "same-vendor", vendor: "fake-a", channel: "sub", tier: "frontier" },
    { adapter: "fake", model: "too-low", vendor: "low-vendor", channel: "sub", tier: "mid" },
    { adapter: "fake", model: "third", vendor: "third-vendor", channel: "sub", tier: "frontier" },
  ];
  fake.channels = () => pool;
  const health = { fake: { installed: true, authed: true, models: pool.map((c) => c.model), modelAuth: authedModels(pool.map((c) => c.model)) } };
  const excludeVendors = new Set(["fake-a"]);
  const eligible = (c: BillingChannel) => c.tier === "frontier";
  for (const order of [["fake:third", "fake:fake-2"], ["fake:fake-2", "fake:third"]]) {
    cfg.review.prefer = ["fake:fake-1", "fake:same-vendor", "fake:too-low", ...order];
    const strict = pickRole("review", cfg, [fake], health, { excludeVendors, eligible });
    expect(strict.ok).toBe(true);
    if (!strict.ok) throw new Error(strict.reason);
    expect(channelKey(strict.channel)).toBe(order[0]);
    const result = await reviewGate(mkTask(), repo, base, author, discoverChannels(cfg, [fake], health, "review"), [fake], cfg, via);
    expect(result.pass, result.details).toBe(true);
    expect(result.meta?.reviewer).toBe(channelKey(strict.channel));
    expect(approving.calls.at(-1)).toBe(strict.channel.model);
    // Queue row 624 orders the eligible preference list ahead of rotation.
    for (const history of [order, [...order].reverse(), [order[0]!]]) {
      const picked = pickReviewer(author, pool, [], cfg.review.prefer, "frontier", history);
      expect(picked && channelKey(picked)).toBe(order[0]);
    }
  }
  expect(pickRole("review", cfg, [fake], health, {
    excludeVendors: new Set(pool.map((c) => c.vendor)),
  })).toEqual({ ok: false, reason: "no-eligible-preferred-channel" });
});

test("test: the strict role picker refuses absent role-level prefer versus production consult retaining its explicit pin fallback, so a silent strict-picker default or changed existing fallback fails", async () => {
  const { cfg, health, adapters, alpha, beta, omega } = preferredFleet();
  delete cfg.consult.prefer;
  delete cfg.review.prefer;
  for (const role of ["consult", "review", "judge", "worker"] as const) {
    expect(pickRole(role, cfg, adapters, health)).toEqual({ ok: false, reason: "missing-prefer" });
  }
  // Even without a live pin in discovery, consult retains its explicit configured fallback.
  health.omega.authed = false;
  const invoke = () => consult(dossier, cfg, adapters, new SubprocessDriver(), "/tmp", runDir(), {
    channels: discoverChannels(cfg, adapters, health, "consult"),
  });
  expect(await invoke()).toMatchObject({ adapter: "omega", model: "om-1", notes: "pin" });
  cfg.consult.prefer = ["alpha:missing-model"];
  expect(pickRole("consult", cfg, adapters, health)).toEqual({ ok: false, reason: "no-eligible-preferred-channel" });
  expect(await invoke()).toMatchObject({ adapter: "omega", model: "om-1" });
  cfg.routing.deny = { models: ["om-1"] };
  expect(await invoke()).toMatchObject({ action: "human", notes: expect.stringContaining("routing.deny") });
  expect(alpha.calls).toEqual([]);
  expect(beta.calls).toEqual([]);
  expect(omega.calls).toEqual(["om-1", "om-1"]);
});

// OBS-1186: every runtime seat judges its deny under the exact identity doctor cached for that channel.
test("test: production judge consult dispatches plus plan accept observed claude-opus-5-5 for opus under a claude-opus-5 deny versus refusing denied or unknown identity across primary retry preferred fallback seats, so one identity-blind outcome fails", async () => {
  const probedAt = "2026-09-27T00:00:00.000Z";
  const JUDGED_PASS = { pass: true, criteria: [{ criterion: "c1", met: true, reason: "r" }] };
  // "observed" = doctor cached opus → claude-opus-5-5; "unknown" = no identity cached (conservative alias-family deny);
  // "denied" = observed, but the deny names the observed id itself.
  const cases = [
    { name: "observed", identity: "claude-opus-5-5", deny: "claude-opus-5", admitted: true },
    { name: "unknown", identity: undefined, deny: "claude-opus-5", admitted: false },
    { name: "denied", identity: "claude-opus-5-5", deny: "claude-opus-5-5", admitted: false },
  ] as const;
  const authOf = (models: string[], identity?: string) => Object.fromEntries(models.map((m) =>
    [m, { authed: true, probedAt, ...(m === "opus" && identity ? { identity } : {}) }]));

  for (const c of cases) {
    // ── primary judge: the configured seat fake:opus ──
    {
      const { repo, base } = repoWithCommit();
      const judge = countingFake([JUDGED_PASS]);
      const ctx = await judgeCtx(repo, base, judge, "opus", [`fake:${c.deny}`]);
      const health: Record<string, AuthHealth> = { fake: { installed: true, authed: true, modelAuth: authOf(["opus"], c.identity) } };
      const acc = (await runGates(mkTask(), { ...ctx, health })).results.find((r) => r.gate === "acceptance")!;
      expect(acc.pass, `${c.name}: ${acc.details}`).toBe(c.admitted);
      expect(judge.calls, c.name).toEqual(c.admitted ? ["opus"] : []);
      if (!c.admitted) expect(acc.details, c.name).toContain(`routing.deny (fake:${c.deny})`);
    }
    // ── retry judge: fake:fake-2 flakes; the failover seat comes from the production judge pool ──
    {
      const { repo, base } = repoWithCommit();
      const judge = countingFake(["not a verdict at all", JUDGED_PASS]);
      const pool: BillingChannel[] = [
        { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "api", tier: "frontier" },
        { adapter: "fake", vendor: "anthropic", model: "opus", channel: "sub", tier: "frontier" },
      ];
      judge.channels = () => pool;
      const health: Record<string, AuthHealth> = { fake: { installed: true, authed: true, modelAuth: authOf(["fake-2", "opus"], c.identity) } };
      const ctx = await judgeCtx(repo, base, judge, "fake-2", [`fake:${c.deny}`]);
      const judgeChannels = discoverChannels(ctx.cfg, [judge], health, "judge");
      const acc = (await runGates(mkTask(), { ...ctx, judgeChannels, health })).results.find((r) => r.gate === "acceptance")!;
      expect((acc.meta!.judgeRetry as { retried: string }).retried, c.name).toBe(c.admitted ? "fake:opus" : "fake:fake-2");
      expect(judge.calls, c.name).toEqual(["fake-2", c.admitted ? "opus" : "fake-2"]);
    }
    // ── preferred consult: alpha:opus ranks first; the production discovery pool carries its identity ──
    {
      const { cfg, health, adapters, alpha, omega } = preferredFleet();
      cfg.tiers.alpha = { vendor: "a-vendor", channel: "sub", models: { opus: "frontier" } };
      cfg.consult.prefer = ["alpha:opus"];
      cfg.routing.deny = { models: [`alpha:${c.deny}`] };
      health.alpha = { installed: true, authed: true, models: ["opus"], modelAuth: authOf(["opus"], c.identity) };
      const v = await consult(dossier, cfg, adapters, new SubprocessDriver(), "/tmp", runDir(), {
        channels: discoverChannels(cfg, adapters, health, "consult"), health,
      });
      expect(`${v.adapter}:${v.model}`, c.name).toBe(c.admitted ? "alpha:opus" : "omega:om-1");
      expect(alpha.calls, c.name).toEqual(c.admitted ? ["opus"] : []);
      expect(omega.calls, c.name).toEqual(c.admitted ? [] : ["om-1"]);
      // the seat's own runtime rule, not discovery alone: the same channel offered without its identity is refused
      const blind = await consult(dossier, cfg, adapters, new SubprocessDriver(), "/tmp", runDir(), {
        channels: discoverChannels(cfg, adapters, health, "consult").map(({ identity: _, ...rest }) => rest), health,
      });
      expect(`${blind.adapter}:${blind.model}`, c.name).toBe("omega:om-1");
    }
    // ── pinned (fallback) consult: omega:opus, no live prefer seat ──
    {
      const { cfg, health, adapters, omega } = preferredFleet();
      cfg.consult = { ...cfg.consult, adapter: "omega", model: "opus", prefer: ["alpha:missing"] };
      cfg.routing.deny = { models: [`omega:${c.deny}`] };
      health.omega = { installed: true, authed: true, models: ["opus"], modelAuth: authOf(["opus"], c.identity) };
      const v = await consult(dossier, cfg, adapters, new SubprocessDriver(), "/tmp", runDir(), { channels: [], health });
      if (c.admitted) {
        expect(v, c.name).toMatchObject({ adapter: "omega", model: "opus", notes: "pin" });
        expect(omega.calls, c.name).toEqual(["opus"]);
      } else {
        expect(v, c.name).toMatchObject({ action: "human", notes: expect.stringContaining(`routing.deny (omega:${c.deny})`) });
        expect(omega.calls, c.name).toEqual([]);
      }
    }
    // ── plan renders the judge refusal by the same identity rule, from doctor's cache (no probe) ──
    {
      const repo = makeRepo({ "keep.txt": "x\n" });
      saveGraph(repo, validateGraph({
        version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
        tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
      }));
      const doctorHealth = Object.fromEntries(adapters.map((a) => [a.id, {
        installed: true, authed: true,
        modelAuth: { ...authedModels(a.channels(DEFAULT_CONFIG).map((ch) => ch.model)), ...(a.id === "claude-code" ? authOf(["opus"], c.identity) : {}) },
      }]));
      writeDoctor(repo, doctorHealth);
      writeFileSync(join(tickmarkrDir(repo), "config.yaml"),
        `judge: { adapter: claude-code, model: opus }\nrouting: { deny: { models: ["claude-code:${c.deny}"] } }\n`);
      const out = await plan([], repo, adapters);
      const refusal = out.split("\n").find((l) => l.startsWith("REFUSAL OBS-576: judge seat claude-code:opus"));
      if (c.admitted) expect(refusal, c.name).toBeUndefined();
      else expect(refusal, c.name).toContain(`(claude-code:${c.deny})`);
    }
  }
}, 120_000);
