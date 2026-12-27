import { mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { allAdapters, writeDoctor } from "../../src/adapters/registry.js";
import { channelsFromConfig, type WorkerAdapter } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { doctor } from "../../src/cli/commands/doctor.js";
import { plan } from "../../src/cli/commands/plan.js";
import { codexCommitHeadline } from "../../src/adapters/codex-commit-check.js";
import { harnessLine, resolveHarness } from "../../src/cli/harness.js";
import { run } from "../../src/cli/commands/run.js";
import { graphDefinitionHash, loadGraph, saveGraph, tickmarkrDir } from "../../src/graph/graph.js";
import * as diskSpace from "../../src/run/disk-space.js";
import { Journal } from "../../src/run/journal.js";
import { validateGraph } from "../../src/graph/schema.js";
import { authedModels, makeRepo, NO_TESTS_DECLARATION } from "../helpers/tmprepo.js";
import { collateralHits } from "../../src/compile/collateral.js";

const verifiedDefaultModels = (id: string) => authedModels(Object.keys(DEFAULT_CONFIG.tiers[id]?.models ?? {}));

const DOCTOR5 = Object.fromEntries(
  ["claude-code", "codex", "cursor-agent", "opencode", "pi"].map((id) => [id, { installed: true, authed: true, models: [], modelAuth: verifiedDefaultModels(id) }]),
);

// a chore task ties claude-code:haiku vs codex:gpt-5.6-luna (both cheap subs) ⇒ discovery picks haiku statically
function mkRepo(): string {
  const repo = makeRepo({ "keep.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
  }));
  writeDoctor(repo, DOCTOR5);
  return repo;
}
// warm codex:gpt-5.6-luna for shape chore ⇒ learned would pick it over haiku
const seedWarm = (repo: string) => {
  const dir = join(tickmarkrDir(repo), "runs", "run-20200101-000000");
  mkdirSync(dir, { recursive: true });
  const row = JSON.stringify({
    taskId: "T0", shape: "chore", adapter: "codex", model: "gpt-5.6-luna", channel: "sub",
    attempts: 1, outcome: "done", durationMs: 1000, gateFails: 0, consults: 0,
  });
  writeFileSync(join(dir, "telemetry.jsonl"), Array(6).fill(row).join("\n") + "\n");
};
const withOverlay = (repo: string, yaml: string) => {
  writeFileSync(join(tickmarkrDir(repo), "config.yaml"), yaml);
};

describe("VIS-04 plan-diff preview", () => {
  test("warm + explicit learned:off: preview column still renders (VALIDATION 13-01-11)", async () => {
    // ROUTE-14 flipped the DEFAULT to on (2026-07-11); the off-path preview marker is now pinned via an explicit overlay.
    // T10: the off-case headline names the static dispatch pick; the preview line names what learned WOULD pick.
    const repo = mkRepo();
    seedWarm(repo);
    withOverlay(repo, "routing: { learned: off }\n");
    const out = await plan([], repo);
    expect(out).toContain("learned would pick codex:gpt-5.6-luna");
    expect(out).toMatch(/learned routing \(preview/);
  });

  test("warm + learned on: deviation line + summary without the preview marker", async () => {
    const repo = mkRepo();
    seedWarm(repo);
    withOverlay(repo, "routing: { learned: on }\n");
    const out = await plan([], repo);
    expect(out).toContain("static would pick claude-code:haiku");
    expect(out).toMatch(/learned routing: \d+\/\d+ tasks deviate/);
    expect(out).not.toMatch(/preview/);
  });

  test("cold (no telemetry): output has no learned markers and equals a sibling no-runs repo", async () => {
    const a = mkRepo();
    const b = mkRepo();
    const outA = await plan([], a);
    const outB = await plan([], b);
    expect(outA).toBe(outB);
    expect(outA).not.toContain("static would pick");
    expect(outA).not.toMatch(/learned routing/);
  });
});

describe("T10 plan headline names the dispatched channel", () => {
  test("test: plan prints for every task the judge seat it will spend on or none when the task has no judge criterion and the review seat with the participation reason that admits it and the footer counts those LLM seats whereas a plan that prints the worker channel alone fails", async () => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    saveGraph(repo, validateGraph({
      version: 1,
      spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [
        { id: "T1", title: "judged", goal: "g", shape: "implement", complexity: 3, files: ["src/a.ts"], acceptance: ["judge me"] },
        { id: "T2", title: "commanded", goal: "g", shape: "implement", complexity: 3, files: ["src/b.ts"], acceptance: [{ oracle: "command", command: "true" }] },
      ],
    }));
    writeDoctor(repo, { fake: await fake.probe() });
    withOverlay(repo, "judge: { adapter: fake, model: fake-1 }\nreview: { required: true }\n");

    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const noColor = process.env.NO_COLOR;
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    process.env.NO_COLOR = "1";
    let out = "";
    try {
      out = await plan([], repo, [fake]);
    } finally {
      if (noColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = noColor;
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }

    expect(out).toContain("T1     implement");
    // Rows 362 and 367 R5 (D-2187): the configured judge fake:fake-1 is T1's routed author, so the run
    // judges with the seat resolver's independent pick fake:fake-2 (metered) — plan names and counts it.
    expect(out).toContain("    judge: fake:fake-2 ~$2.50");
    expect(out).toContain("T2     implement");
    expect(out).toContain("    judge: none — no judge oracle");
    expect(out).toContain("    review: fake:fake-2 — reviewPolicy full ~$2.50");
    expect(out).toContain("est. cost (API LLM seats, rough): ~$7.50 + consult calls");
  });

  const taskRow = (out: string) => out.split("\n").find((l) => /^\s+T1\s+chore/.test(l) && l.includes("→"))!;

  test("with learned routing off the headline names the statically routed channel and credits the reason the static router gave", async () => {
    const repo = mkRepo();
    seedWarm(repo);
    withOverlay(repo, "routing: { learned: off }\n");
    const out = await plan([], repo);
    const row = taskRow(out);
    // the run (no preview profile) would dispatch the static pick — the headline must name it, with the static reason
    expect(row).toContain("claude-code:haiku");
    expect(row).toContain("cheapest sufficient tier");
    expect(row).not.toContain("gpt-5.6-luna");
  });

  test("with learned routing off the preview line states what learned routing would have picked instead", async () => {
    const repo = mkRepo();
    seedWarm(repo);
    withOverlay(repo, "routing: { learned: off }\n");
    const out = await plan([], repo);
    expect(out).toContain("⇄ learned would pick codex:gpt-5.6-luna");
    expect(out).toContain("routing.learned: off keeps the static pick");
    expect(out).toMatch(/learned routing \(preview — currently OFF\): 1\/1 tasks would deviate from static/);
  });

  test("with learned routing on the headline names the learned pick, so the fix is scoped to the switch rather than to the surface", async () => {
    const repo = mkRepo();
    seedWarm(repo);
    withOverlay(repo, "routing: { learned: on }\n");
    const out = await plan([], repo);
    const row = taskRow(out);
    expect(row).toContain("codex:gpt-5.6-luna");
    expect(row).toContain("via learned score");
    expect(out).toContain("⇄ static would pick claude-code:haiku — learned picked codex:gpt-5.6-luna");
  });

  test("with learned routing off and no profile present the headline is unchanged from what it draws today", async () => {
    const off = mkRepo();
    withOverlay(off, "routing: { learned: off }\n");
    const dflt = mkRepo(); // cold profile, default config (learned: on) — what plan draws today
    const outOff = await plan([], off);
    const outDflt = await plan([], dflt);
    expect(outOff).toBe(outDflt);
    expect(taskRow(outOff)).toContain("claude-code:haiku");
    expect(outOff).not.toContain("⇄");
  });
});

describe("V-10 fleet preference visibility", () => {
  test("V-10a: active deny names excluded channel and reason; header reflects filtered count", async () => {
    const repo = mkRepo();
    withOverlay(repo, "routing:\n  deny:\n    adapters: [pi]\n");
    const out = await plan([], repo);
    expect(out).toContain("tickmarkr doctor --models lists each excluded channel");
    expect(out).toMatch(/routing preference active: 3 channel\(s\) excluded/);
    expect(out).toContain("denied adapter pi: 3");
    expect(out).toMatch(/dry run \(\d+ channels available\)/);
    expect(out).not.toMatch(/dry run \(0 channels available\)/);
  });

  test("V-10b: no preference — exclusion line absent; output unchanged vs baseline prefix", async () => {
    const repo = mkRepo();
    const out = await plan([], repo);
    expect(out).not.toMatch(/routing preference active:/);
  });

  test("V-10d: empty allowlist groups all channels under the allowlist-miss reason", async () => {
    const repo = mkRepo();
    withOverlay(repo, "routing:\n  allow:\n    adapters: []\n");
    const out = await plan([], repo);
    expect(out).toMatch(/routing preference active:/);
    // The exclusion block groups by the allowlist-miss reason. Rows 362 and 367 R5 (D-2187): the seat pools
    // block's judge line names the configured judge's refusal with its routing entry, as run-gates does.
    const exclusion = out.slice(out.indexOf("routing preference active:")).split("\n\n")[0]!;
    expect(exclusion).toContain("not in routing.allow:");
    expect(exclusion).not.toContain("(empty allowlist)");
    expect(out).toMatch(/dry run \(0 channels available\)/);
  });

  test("test: plan prints for every routing deny and allow entry the seats it reaches naming all four for a flat entry and worker alone for a deny.workers entry prints one line per prefer entry that resolves to no live channel of its role pool naming the pool and prints a review-pool concentration line naming channel and provider counts when the pool spans fewer than two providers while a config with no deny or allow entries every prefer live and a pool of two providers prints none of these lines whereas a plan that prints the exclusion line alone or prints the pool line unconditionally fails", async () => {
    const scoped = mkRepo();
    withOverlay(scoped, `routing:
  allow:
    adapters: [claude-code]
    models: [codex:gpt-5.5]
  deny:
    adapters: [pi]
    models: [cursor-agent:composer-2.5]
    workers:
      adapters: [opencode]
      models: [codex:gpt-5.5]
`);
    const scopedOut = await plan([], scoped);
    expect(scopedOut).toContain("routing.allow.adapters 'claude-code' reaches seats: worker, judge, review, consult");
    expect(scopedOut).toContain("routing.allow.models 'codex:gpt-5.5' reaches seats: worker, judge, review, consult");
    expect(scopedOut).toContain("routing.deny.adapters 'pi' reaches seats: worker, judge, review, consult");
    expect(scopedOut).toContain("routing.deny.models 'cursor-agent:composer-2.5' reaches seats: worker, judge, review, consult");
    expect(scopedOut).toContain("routing.deny.workers.adapters 'opencode' reaches seats: worker");
    expect(scopedOut).toContain("routing.deny.workers.models 'codex:gpt-5.5' reaches seats: worker");
    expect(scopedOut).toContain("routing preference active:");

    const inert = mkRepo();
    withOverlay(inert, `routing:
  map:
    chore: { prefer: [grok] }
review: { prefer: [grok:grok-4.5] }
consult: { prefer: [grok:grok-4.5] }
`);
    const inertOut = await plan([], inert);
    expect(inertOut).toContain("routing.map.chore.prefer 'grok' resolves to no live channel of worker pool");
    expect(inertOut).toContain("review.prefer 'grok:grok-4.5' resolves to no live channel of review pool");
    expect(inertOut).toContain("consult.prefer 'grok:grok-4.5' resolves to no live channel of consult pool");

    const concentrated = mkRepo();
    withOverlay(concentrated, "routing:\n  allow:\n    adapters: [codex]\n");
    const concentratedOut = await plan([], concentrated);
    expect(concentratedOut).toMatch(/review pool concentration: \d+ channel\(s\), 1 provider\(s\)/);

    const clean = mkRepo();
    withOverlay(clean, `routing:
  map:
    implement: { prefer: [codex] }
    tests: { prefer: [claude-code] }
`);
    const twoProviderFleet = allAdapters().filter((adapter) => ["claude-code", "codex"].includes(adapter.id));
    const cleanOut = await plan([], clean, twoProviderFleet);
    expect(cleanOut).not.toContain("reaches seats:");
    expect(cleanOut).not.toContain("resolves to no live channel of");
    expect(cleanOut).not.toContain("review pool concentration:");
  });

  test("test: plan on a config whose flat routing.deny names the judge's adapter model or channel prints a refusal line naming OBS-576 the judge seat and the deny.workers remedy before any routing row while the same entry under deny.workers prints no refusal and benches workers only whereas a plan that routes over a judge-less config silently fails", async () => {
    for (const deny of ["adapters: [claude-code]", "models: [fable]", "models: [claude-code:fable]"]) {
      const denied = mkRepo();
      withOverlay(denied, `routing:\n  deny:\n    ${deny}\n`);
      const deniedOut = await plan([], denied);
      const refusal = deniedOut.indexOf("REFUSAL OBS-576: judge seat claude-code:fable");
      const routingRow = deniedOut.search(/^  T1\s/m);
      expect(refusal, deny).toBeGreaterThanOrEqual(0);
      expect(refusal, deny).toBeLessThan(routingRow);
      expect(deniedOut, deny).toContain("routing.deny.workers");
    }

    const workerOnly = mkRepo();
    withOverlay(workerOnly, "routing:\n  deny:\n    workers:\n      models: [claude-code:fable]\n");
    const workerOut = await plan([], workerOnly);
    expect(workerOut).not.toContain("REFUSAL OBS-576");
    expect(workerOut).toContain("denied model: 1");
    expect(workerOut).toContain("routing.deny.workers.models 'claude-code:fable' reaches seats: worker");
  });
});

// HYG-07(a): servable-filtered channels must be NAMED, not silently dropped. pi advertises two models but
// doctor.json says only one is servable; the other vanishes from discoverChannels — plan must attribute it.
const DOCTOR_PI_SERVABLE = Object.fromEntries(
  ["claude-code", "codex", "cursor-agent", "opencode", "pi", "grok"].map((id) => [
    id,
    id === "pi"
      ? { installed: true, authed: true, models: [], servable: ["zai/glm-5.2"], modelAuth: authedModels(["zai/glm-5.2", "anthropic/claude-opus-4-5"]) }
      : { installed: true, authed: true, models: [], modelAuth: verifiedDefaultModels(id) },
  ]),
);
const PI_TWO_MODELS = `tiers:
  pi:
    vendor: zhipu
    channel: sub
    models:
      zai/glm-5.2: mid
      anthropic/claude-opus-4-5: frontier
`;

function mkServableRepo(): string {
  const repo = mkRepo({ "keep.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
  }));
  writeDoctor(repo, DOCTOR_PI_SERVABLE);
  withOverlay(repo, PI_TWO_MODELS);
  return repo;
}

describe("HYG-07(a) servable attribution in plan", () => {
  test("servable-dropped channel is a named truth in plan output", async () => {
    const repo = mkServableRepo();
    const out = await plan([], repo);
    expect(out).toMatch(/servability: 3 channel\(s\) unservable/);
    expect(out).toContain("pi:anthropic/claude-opus-4-5");
    expect(out).toContain("not in pi's served model list");
  });

  test("installed-but-unauthed adapters are named in plan", async () => {
    const repo = mkRepo({ "keep.txt": "x\n" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
    }));
    // grok installed but NOT authed — excluded from routing entirely by discoverChannels' first filter
    const health = Object.fromEntries(
      ["claude-code", "codex", "cursor-agent", "opencode", "pi", "grok"].map((id) => [
        id, id === "grok" ? { installed: true, authed: false, models: [] } : { installed: true, authed: true, models: [], modelAuth: verifiedDefaultModels(id) },
      ]),
    );
    writeDoctor(repo, health);
    const out = await plan([], repo);
    expect(out).toContain("installed but unauthed: grok");
    expect(out).toContain("channels excluded from routing");
  });

  test("pin to a servable-filtered channel names the servability reason (map pin)", async () => {
    const repo = mkRepo({ "keep.txt": "x\n" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
    }));
    writeDoctor(repo, DOCTOR_PI_SERVABLE);
    withOverlay(repo, `routing:
  map:
    chore:
      pin: { via: pi, model: anthropic/claude-opus-4-5 }
${PI_TWO_MODELS}`);
    const out = await plan([], repo);
    // the unroutable line names WHY (unservable), not merely THAT (not available)
    expect(out).toContain("pinned pi:anthropic/claude-opus-4-5 not available");
    expect(out).toContain("unservable");
    expect(out).toContain("not in pi's served model list");
  });

  test("pin to a servable-filtered channel names the reason (task routingHints.pin degradation)", async () => {
    const repo = mkRepo({ "keep.txt": "x\n" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"], routingHints: { pin: { via: "pi", model: "anthropic/claude-opus-4-5" } } }],
    }));
    writeDoctor(repo, DOCTOR_PI_SERVABLE);
    withOverlay(repo, PI_TWO_MODELS);
    const out = await plan([], repo);
    // task pin degrades (lint), not throws — the lint carries the servability reason
    expect(out).toContain("unservable");
    expect(out).toContain("not in pi's served model list");
  });

  test("no servable field anywhere → no servability line (compat, byte-identical to pre-HYG-07)", async () => {
    const repo = mkRepo();
    const out = await plan([], repo);
    expect(out).not.toMatch(/servability:/);
    expect(out).not.toMatch(/installed but unauthed:/);
  });
});

describe("HYG-07(b) doctor.json staleness in plan", () => {
  test("stale doctor.json (>24h) prints its age and the refresh command", async () => {
    const repo = mkServableRepo();
    // backdate doctor.json 26h — deterministic, no sleeps (utimesSync seconds-resolution epoch)
    const target = (Date.now() / 1000) - 26 * 3600;
    utimesSync(join(tickmarkrDir(repo), "doctor.json"), target, target);
    const out = await plan([], repo);
    expect(out).toMatch(/doctor\.json is \d+h old/);
    expect(out).toContain("run 'tickmarkr doctor' to refresh");
    expect(out).toContain("servability/auth may have changed");
  });

  test("fresh doctor.json prints no staleness line", async () => {
    const repo = mkServableRepo();
    const out = await plan([], repo);
    expect(out).not.toMatch(/doctor\.json is \d+h old/);
    expect(out).not.toMatch(/run 'tickmarkr doctor' to refresh/);
  });

  test("no doctor.json (probeAll fallback) prints no staleness line — fresh by construction", async () => {
    // inject a fake-only adapter list so probeAll stays zero-token; plan() takes adapters like doctor() does.
    const repo = mkRepo({ "keep.txt": "x\n" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 2, acceptance: ["a"] }],
    }));
    const sdir = join(tickmarkrDir(repo), "script");
    mkdirSync(sdir, { recursive: true });
    const scriptPath = join(sdir, "s.json");
    writeFileSync(scriptPath, "{}");
    const fake = [new FakeAdapter(scriptPath)] as unknown as WorkerAdapter[];
    // no doctor.json written → readDoctor returns null → probeAll(fake) → cached is null → no staleness line
    const out = await plan([], repo, fake);
    expect(out).not.toMatch(/doctor\.json is/);
  });
});

// T2 (2026-07-13): a tiers entry for a model doctor marked unauthed (modelAuth[model].authed===false) must
// advertise no BillingChannel, plan must print one lint per exclusion naming the probe reason and date, and a
// floor satisfiable only by such models must fail plan fail-closed. Only claude-code is installed, so the
// whole fleet's channels come from its seed (fable/opus=frontier, sonnet=mid, haiku=cheap).
const DOCTOR_FABLE_UNAUTHED = {
  "claude-code": {
    installed: true, authed: true, models: ["fable", "opus", "sonnet", "haiku"],
    modelAuth: {
      fable: { authed: false, reason: "HTTP 403: forbidden", probedAt: "2026-07-13T09:12:00Z" },
      opus: { authed: false, reason: "insufficient credit", probedAt: "2026-07-13T09:12:00Z" },
      sonnet: { authed: true, probedAt: "2026-07-13T09:12:00Z" },
      haiku: { authed: true, probedAt: "2026-07-13T09:12:00Z" },
    },
  },
};

function mkT2Repo(shape: string): string {
  const repo = makeRepo({ "keep.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape, complexity: 2, acceptance: ["a"] }],
  }));
  writeDoctor(repo, DOCTOR_FABLE_UNAUTHED);
  return repo;
}

describe("T2 unauthed-model exclusion in plan (2026-07-13)", () => {
  test("one lint per exclusion, each naming the probe reason and date; unauthed models never routed", async () => {
    // chore floor cheap ⇒ still routable to haiku; the two unauthed frontier models are excluded, not dispatched
    const out = await plan([], mkT2Repo("chore"));
    expect(out).toMatch(/model auth: 2 channel\(s\) unauthed/);
    expect(out).toContain("claude-code:fable (HTTP 403: forbidden — probed 2026-07-13)");
    expect(out).toContain("claude-code:opus (insufficient credit — probed 2026-07-13)");
    // the routed task line names the surviving authed cheap model, never the unauthed frontier ones
    expect(out).toMatch(/T1.*claude-code:haiku/);
    expect(out).not.toMatch(/T1.*fable/);
    expect(out).not.toMatch(/T1.*opus/);
  });

  test("a floor satisfiable only by unauthed models fails plan fail-closed (no dispatch)", async () => {
    // migration floor frontier; BOTH frontier models (fable, opus) are unauthed ⇒ no authed channel meets the floor
    const out = await plan([], mkT2Repo("migration"));
    expect(out).toMatch(/T1.*!!.*no channel at tier>=frontier/);
    expect(out).toContain("unroutable");
    expect(out).toContain("model auth: 2 channel(s) unauthed");
    // never assigned an unauthed model
    expect(out).not.toMatch(/T1.*→.*fable/);
    expect(out).not.toMatch(/T1.*→.*opus/);
  });

  test("byte-identical to pre-T2 when every model is authed (no exclusion line, unchanged routing)", async () => {
    const repo = mkRepo({ "keep.txt": "x\n" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
    }));
    // same doctor as DOCTOR5 but with an all-authed modelAuth recorded — T2 must not alter the output
    const health = Object.fromEntries(
      ["claude-code", "codex", "cursor-agent", "opencode", "pi"].map((id) => [
        id, { installed: true, authed: true, models: [], modelAuth: verifiedDefaultModels(id) },
      ]),
    );
    writeDoctor(repo, health);
    const out = await plan([], repo);
    expect(out).not.toMatch(/model auth:/);
  });

  test("map pin to an unauthed model names the auth reason in the failure (fail-loud, config pin)", async () => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
    }));
    writeDoctor(repo, DOCTOR_FABLE_UNAUTHED);
    writeFileSync(join(tickmarkrDir(repo), "config.yaml"), `routing:
  map:
    chore:
      pin: { via: claude-code, model: fable }
`);
    const out = await plan([], repo);
    // config map pin to an unauthed model throws RoutingError; plan enriches it with the auth reason + date
    expect(out).toContain("pinned claude-code:fable not available");
    expect(out).toContain("claude-code:fable is unauthed (HTTP 403: forbidden, probed 2026-07-13)");
  });
});

describe("T6 TTY auth-line truncation (2026-07-15)", () => {
  test("TTY: long probe reasons truncate to 60 chars and name .tickmarkr/doctor.json", async () => {
    const longReason = "HTTP 403: forbidden because the subscription does not include throttling access to this model endpoint";
    const health = {
      "claude-code": {
        installed: true, authed: true, models: ["fable", "haiku"],
        modelAuth: {
          ...verifiedDefaultModels("claude-code"),
          fable: { authed: false, reason: longReason, probedAt: "2026-07-13T09:12:00Z" },
          haiku: { authed: true, probedAt: "2026-07-13T09:12:00Z" },
        },
      },
    };
    const repo = makeRepo({ "keep.txt": "x\n" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
    }));
    writeDoctor(repo, health);
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const noColor = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    try {
      const out = await plan([], repo);
      expect(out).toMatch(/model auth: 1 channel\(s\) unauthed/);
      expect(out).toContain("claude-code:fable (HTTP 403: forbidden because the subscription does not inclu… — probed 2026-07-13)");
      expect(out).toContain(" — see .tickmarkr/doctor.json");
      expect(out).not.toContain(longReason);
    } finally {
      if (noColor !== undefined) process.env.NO_COLOR = noColor;
      else delete process.env.NO_COLOR;
      if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  });

  test("non-TTY: model auth line byte-identical to pre-T6 (golden T2 pins hold)", async () => {
    const out = await plan([], mkT2Repo("chore"));
    expect(out).toMatch(/model auth: 2 channel\(s\) unauthed/);
    expect(out).toContain("claude-code:fable (HTTP 403: forbidden — probed 2026-07-13)");
    expect(out).toContain("claude-code:opus (insufficient credit — probed 2026-07-13)");
    expect(out).not.toContain(" — see .tickmarkr/doctor.json");
  });
});

// v1.26 T1: plan-time collateral-test lint (OBS-12/21) — advisory under its own heading; never routing.
describe("v1.26 scope lints (collateral tests)", () => {
  const OBS21 = {
    "src/adapters/codex.ts": "export const codex = {};\n",
    "tests/adapters/real-adapters.test.ts":
      'import { codex } from "../../src/adapters/codex.js";\nconst cx = codex;\n',
    "docs/only.md": "docs\n",
  };

  test("OBS-21: codex.ts in files[] without real-adapters.test.ts → scope lint names both", async () => {
    const repo = makeRepo(OBS21);
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{
        id: "T2", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"],
        files: ["src/adapters/codex.ts"],
      }],
    }));
    writeDoctor(repo, DOCTOR5);
    const out = await plan([], repo);
    expect(out).toContain("scope lints:");
    expect(out).toMatch(/!\s*T2:/);
    expect(out).toContain("tests/adapters/real-adapters.test.ts");
    // routing lints section is independent — empty graphs with clean doctor should not invent one
    // from scope; if routing lints appear for other reasons, scope still has its own heading.
    const scopeIdx = out.indexOf("scope lints:");
    expect(scopeIdx).toBeGreaterThan(-1);
    expect(out.slice(scopeIdx)).toContain("real-adapters.test.ts");
  });

  test("referencing test already in files[] → no scope lints heading", async () => {
    const repo = makeRepo(OBS21);
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{
        id: "T2", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"],
        files: ["src/adapters/codex.ts", "tests/adapters/real-adapters.test.ts"],
      }],
    }));
    writeDoctor(repo, DOCTOR5);
    const out = await plan([], repo);
    expect(out).not.toContain("scope lints:");
  });

  test("docs-only task → no scope lints", async () => {
    const repo = makeRepo(OBS21);
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{
        id: "T1", title: "t", goal: "g", shape: "docs", complexity: 1, acceptance: ["a"],
        files: ["docs/only.md"],
      }],
    }));
    writeDoctor(repo, DOCTOR5);
    const out = await plan([], repo);
    expect(out).not.toContain("scope lints:");
  });
});

// v1.53 T4: source scope sweep (OBS-76) — advisory, same heading as the collateral-test lints.
describe("v1.53 source scope lints (OBS-76)", () => {
  test("source lints render in plan output under the scope lints heading", async () => {
    const repo = makeRepo({
      "src/config/config.ts": "export function modeFloor(s: string): string { return s; }\n",
      "src/route/router.ts":
        'import { modeFloor } from "../config/config.js";\nexport const floor = modeFloor("implement");\n',
    });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{
        id: "T5", title: "t", goal: "g", shape: "chore", complexity: 2,
        acceptance: ["drop every remaining modeFloor read"],
        files: ["src/config/config.ts"],
      }],
    }));
    writeDoctor(repo, DOCTOR5);
    const out = await plan([], repo);
    const scopeIdx = out.indexOf("scope lints:");
    expect(scopeIdx).toBeGreaterThan(-1);
    expect(out.slice(scopeIdx)).toMatch(/!\s*T5:/);
    expect(out.slice(scopeIdx)).toContain("src/route/router.ts");
  });
});

// v1.54 T3: dead-steering sweep — operator prefer entries that can never match render as routing lints;
// the sweep is advisory plan output only and never alters routing.
describe("v1.54 prefer-entry lints in plan", () => {
  test("prefer lints render under the routing lints heading", async () => {
    const repo = mkRepo();
    withOverlay(repo, `routing:
  map:
    chore: { prefer: [grok] }
review: { prefer: ["grok:grok-4.5"] }
consult: { prefer: ["grok:grok-4.5"] }
`);
    const out = await plan([], repo);
    const idx = out.indexOf("routing lints:");
    expect(idx).toBeGreaterThan(-1);
    const tail = out.slice(idx);
    expect(tail).toContain("routing.map.chore.prefer 'grok' names uninstalled adapter 'grok'");
    expect(tail).toContain("review.prefer 'grok:grok-4.5' matches no installed configured channel");
    expect(tail).toContain("consult.prefer 'grok:grok-4.5' names uninstalled adapter 'grok'");
    // advisory: dead entries are named but never steer — T1 still routes to the static pick, nothing unroutable
    expect(out).toMatch(/T1.*claude-code:haiku/);
    expect(out).not.toContain("!!");
  });

  test("no operator prefer entries → no dead-steering lints (seeds stay seedPreferLints' turf)", async () => {
    const out = await plan([], mkRepo());
    expect(out).not.toContain("dead steering");
  });
});

// v1.47 T3: context-window tiers — advisory plan lint when payload estimate exceeds routed model window.
describe("v1.47 context window lints", () => {
  const FAKE_TIERS_WINDOWS = `tiers:
  fake:
    vendor: fake
    channel: sub
    models:
      fake-1: mid
    windows:
      fake-1: 500
routing:
  map:
    chore: { pin: { via: fake, model: fake-1 } }
judge: { adapter: fake, model: fake-1 }
consult: { adapter: fake, model: fake-1 }
`;

  function mkWindowRepo(largeContext: string): { repo: string; fake: FakeAdapter } {
    const repo = makeRepo({ "keep.txt": "x\n", "big-context.txt": largeContext });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{
        id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"],
        context: ["big-context.txt"],
      }],
    }));
    withOverlay(repo, FAKE_TIERS_WINDOWS + `gates: ${JSON.stringify(NO_TESTS_DECLARATION)}\n`);
    const scriptPath = join(tickmarkrDir(repo), "fake.json");
    writeFileSync(scriptPath, JSON.stringify({ tasks: { T1: [{ shell: "true", result: { ok: true, summary: "ok" } }] } }));
    const fake = new FakeAdapter(scriptPath);
    writeDoctor(repo, {
      fake: { installed: true, authed: true, models: ["fake-1", "fake-2"], modelAuth: authedModels(["fake-1", "fake-2"]) },
    });
    return { repo, fake };
  }

  test("plan warns when a task payload estimate exceeds the routed model window", async () => {
    const { repo, fake } = mkWindowRepo("x".repeat(10_000));
    const out = await plan([], repo, [fake] as unknown as WorkerAdapter[]);
    expect(out).toContain("context window lints:");
    expect(out).toMatch(/T1: payload ~\d+ tokens exceeds fake:fake-1 window 500/);
  });

  test("absent windows config renders no column and produces no lint", async () => {
    const repo = makeRepo({ "keep.txt": "x" });
    const scriptPath = join(tickmarkrDir(repo), "fake.json");
    writeFileSync(scriptPath, JSON.stringify({ tasks: {} }));
    withOverlay(repo, `tiers:
  fake:
    vendor: fake
    channel: sub
    models:
      fake-1: mid
routing:
  map:
    chore: { pin: { via: fake, model: fake-1 } }
judge: { adapter: fake, model: fake-1 }
consult: { adapter: fake, model: fake-1 }
`);
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
    }));
    writeDoctor(repo, {
      fake: { installed: true, authed: true, models: ["fake-1"], modelAuth: authedModels(["fake-1"]) },
    });
    const fake = new FakeAdapter(scriptPath);
    const adapters = [fake] as unknown as WorkerAdapter[];
    const docOut = await doctor(["--"], repo, adapters);
    expect(docOut).toMatch(/fake-1\s+mid\s+authed/);
    expect(docOut).not.toMatch(/fake-1\s+mid\s+\d+\s+authed/);
    const planOut = await plan([], repo, adapters);
    expect(planOut).not.toContain("context window lints:");
  });

  test("context window lint is advisory — --route-strict does not refuse dispatch", async () => {
    const { repo, fake } = mkWindowRepo("x".repeat(10_000));
    process.env.TICKMARKR_FAKE_SCRIPT = join(tickmarkrDir(repo), "fake.json");
    try {
      const out = await plan([], repo, [fake] as unknown as WorkerAdapter[]);
      expect(out).toContain("context window lints:");
      const result = await run(["--route-strict"], repo);
      expect(result.out).toMatch(/run run-/);
    } finally {
      delete process.env.TICKMARKR_FAKE_SCRIPT;
    }
  });
});

const DOCTOR_STUB = (id: string) =>
  ({ id, vendor: "x", probe: async () => ({ installed: true, authed: true, models: [] }) }) as unknown as WorkerAdapter;
const ADAPTERS5_STUB = ["claude-code", "codex", "cursor-agent", "opencode", "pi"].map(DOCTOR_STUB);

describe("v1.86 T3 autoPrefer deleted — plan and doctor surfaces", () => {
  test("a plan lint that formerly reported an auto-preferred channel now reports the absence of a declared preference instead, and reports nothing when a preference is declared", async () => {
    // formerly: any fresh doctor.json carrying the fabricated blob made the surface report
    // auto-preferred channels ("prefer <shape> (auto): …"). Seed a legacy blob — it is ignored.
    const docRepo = mkRepo();
    writeDoctor(docRepo, {
      ...DOCTOR5,
      autoPrefer: { derivedAt: "2026-07-15T12:00:00.000Z", chore: ["codex", "pi"], implement: ["grok"] },
    } as unknown as Parameters<typeof writeDoctor>[1]);
    const docOut = await doctor(["--"], docRepo, ADAPTERS5_STUB);
    expect(docOut).not.toMatch(/prefer \S+ \(auto\):/);
    expect(docOut).not.toContain("seed was");
    // and the rewrite persists no fabricated preference
    const written = JSON.parse(readFileSync(join(tickmarkrDir(docRepo), "doctor.json"), "utf8"));
    expect(written.autoPrefer).toBeUndefined();

    // no declared preference (chore declares none): the row reports the cost/tier decision —
    // the absence of a declared preference — and names only a channel doctor discovered
    const repo = mkRepo();
    const out = await plan([], repo);
    expect(out).toContain("cheapest sufficient tier");
    expect(out).not.toContain("via prefer");
    expect(out).toMatch(/T1.*claude-code:haiku/);
    expect(out).not.toMatch(/\(auto\)/);

    // a declared preference (operator overlay): routing reports the declared prefer, and no lint
    // reports any preference problem for the shape
    withOverlay(repo, "routing:\n  map:\n    chore: { prefer: [codex] }\n");
    const out2 = await plan([], repo);
    expect(out2).toContain("via prefer");
    expect(out2).toMatch(/T1.*codex:gpt-6-luna/); // v2.6.4 T3: the first cheap codex seed
    expect(out2).not.toContain("dead steering");
    expect(out2).not.toMatch(/\(auto\)/);
  });

  test("non-TTY doctor stdout stays deterministic across repos with no auto-prefer lines (golden pins hold)", async () => {
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    // Creating the second repo can change free space between otherwise identical reports.
    const freeSpace = vi.spyOn(diskSpace, "availableMiB").mockReturnValue(4096);
    try {
      const out = await doctor(["--"], makeRepo({ "keep.txt": "x" }), ADAPTERS5_STUB);
      expect(out).toContain("4096 MiB free");
      expect(out).not.toMatch(/prefer \S+ \(auto\):/);
      expect(out).not.toContain("auto-modernized");
      const out2 = await doctor(["--"], makeRepo({ "keep.txt": "x" }), ADAPTERS5_STUB);
      expect(out2).toBe(out);
    } finally {
      freeSpace.mockRestore();
      if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  });
});

// v1.89 T4: every other harness assertion supplies the location, which leaves the PRODUCTION default
// untested. These pin it: with nothing supplied, plan resolves the INVOKED entrypoint (argv[1]) through
// the shared resolver — never its own module — and the banner sits above the routing table it vouches for.
describe("v1.89 T4 harness banner — production default", () => {
  test("plan with no supplied location names the invoked entrypoint, not the command module it happens to live in", async () => {
    const out = await plan([], mkRepo());
    expect(out.split("\n")[3]).toBe(harnessLine(resolveHarness(process.argv[1]!)));
    // the regression this guards: import.meta.url here names src/cli/commands/plan.ts (dist/…/plan.js
    // once built), an internal module — never the harness a user actually invoked.
    expect(out.split("\n")[3]).not.toContain(realpathSync(join(import.meta.dirname, "../../src/cli/commands/plan.ts")));
  });

  test("the harness banner precedes the routing table and leaves the mode line where it was", async () => {
    const lines = (await plan([], mkRepo())).split("\n");
    expect(lines[1].startsWith("mode: ")).toBe(true); // other suites index this line
    expect(lines[2].startsWith("driver: ")).toBe(true);
    expect(lines[3].startsWith("harness: ")).toBe(true);
    expect(lines.findIndex((l) => l.trimStart().startsWith("T1"))).toBeGreaterThan(3);
  });
});

test("test: plan prints exactly one driver line naming the resolved driver alongside its evidence for a config driver or an auto pick under HERDR_ENV or an auto pick without it whereas a plan that prints no driver line or two fails", async () => {
  const prior = process.env.HERDR_ENV;
  const line = async (repo: string) => (await plan([], repo)).split("\n").filter((value) => value.startsWith("driver: "));
  try {
    const configured = mkRepo();
    withOverlay(configured, "driver: orca\n");
    expect(await line(configured)).toEqual(["driver: orca (config)"]);

    process.env.HERDR_ENV = "1";
    expect(await line(mkRepo())).toEqual(["driver: auto → herdr (HERDR_ENV=1)"]);

    delete process.env.HERDR_ENV;
    expect(await line(mkRepo())).toEqual(["driver: auto → subprocess (HERDR_ENV unset)"]);
  } finally {
    if (prior === undefined) delete process.env.HERDR_ENV;
    else process.env.HERDR_ENV = prior;
  }
});

test("test: plan on a graph whose recorded run journal holds two review rows prints the review seat the run's least-recently-used rotation draws next with the count of eligible seats, and plan with no such run prints seat 1 of that count with a notice that rotation applies at run time, so a plan naming the ranked first seat while the journal shows it was the most recently used fails", async () => {
  const repo = makeRepo({ "keep.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
  }));

  withOverlay(repo, "routing:\n  map:\n    chore: { prefer: [fake:fake-1] }\n");

  const adapter: WorkerAdapter = {
    id: "fake",
    channels: () => [
      { adapter: "fake", model: "fake-1", vendor: "fake-a", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-2", vendor: "fake-b", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-3", vendor: "fake-c", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-4", vendor: "fake-d", channel: "sub", tier: "frontier" },
    ],
    async probe() {
      return {
        installed: true, authed: true, version: "fake",
        models: ["fake-1", "fake-2", "fake-3", "fake-4"],
        modelAuth: authedModels(["fake-1", "fake-2", "fake-3", "fake-4"]),
      };
    },
    async runWorker() { return { ok: true, summary: "ok" }; },
  };

  writeDoctor(repo, { fake: await adapter.probe() });

  // 1. Plan with NO such run: prints seat 1 of that count with a notice that rotation applies at run time
  const outNoRun = await plan([], repo, [adapter]);
  expect(outNoRun).toContain("review: fake:fake-2 (seat 1 of 3 — rotation applies at run time) — reviewPolicy full");

  // 2. Record a run journal holding two review rows:
  // Ranked order is fake:fake-2 (seat 1), fake:fake-3 (seat 2), fake:fake-4 (seat 3).
  // fake:fake-2 was used, then fake:fake-3 was used.
  // The least-recently-used rotation draws fake:fake-4 next (seat 3 of 3).
  const runId = "run-20260908-120000-0000000000000001";
  const j = Journal.create(repo, runId);
  const gHash = graphDefinitionHash(loadGraph(repo));
  j.append("run-start", undefined, { graphDefinitionHash: gHash });
  j.append("gate-result", "T1", { gate: "review", reviewer: "fake:fake-2" });
  j.append("gate-result", "T1", { gate: "review", reviewer: "fake:fake-3" });

  const outWithRun = await plan([], repo, [adapter]);

  // Prints the review seat the run's least-recently-used rotation draws next with the count of eligible seats:
  expect(outWithRun).toContain("review: fake:fake-4 (seat 3 of 3) — reviewPolicy full");

  // so a plan naming the ranked first seat while the journal shows it was the most recently used fails:
  expect(outWithRun).not.toContain("review: fake:fake-2");
});

test("test: plan does not advance the simulated review rotation for a task the journal already recorded as done, so a pending task after it still draws the journal's actual next reviewer", async () => {
  const repo = makeRepo({ "keep.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [
      { id: "T1", title: "t1", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] },
      { id: "T2", title: "t2", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] },
    ],
  }));

  withOverlay(repo, "routing:\n  map:\n    chore: { prefer: [fake:fake-1] }\n");

  const adapter: WorkerAdapter = {
    id: "fake",
    channels: () => [
      { adapter: "fake", model: "fake-1", vendor: "fake-a", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-2", vendor: "fake-b", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-3", vendor: "fake-c", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-4", vendor: "fake-d", channel: "sub", tier: "frontier" },
    ],
    async probe() {
      return {
        installed: true, authed: true, version: "fake",
        models: ["fake-1", "fake-2", "fake-3", "fake-4"],
        modelAuth: authedModels(["fake-1", "fake-2", "fake-3", "fake-4"]),
      };
    },
    async runWorker() { return { ok: true, summary: "ok" }; },
  };

  writeDoctor(repo, { fake: await adapter.probe() });

  // T1 is DONE, having gone through two review rounds (fake-2 then fake-3) before its task-done.
  // T2 is still pending. Eligible reviewers for both are identical: fake-2, fake-3, fake-4.
  // The real journal history is [fake-2, fake-3] — the LRU rotation's actual next draw is fake-4.
  const runId = "run-20260908-130000-0000000000000001";
  const j = Journal.create(repo, runId);
  const gHash = graphDefinitionHash(loadGraph(repo));
  j.append("run-start", undefined, { graphDefinitionHash: gHash });
  j.append("task-dispatch", "T1", {});
  j.append("gate-result", "T1", { gate: "review", reviewer: "fake:fake-2" });
  j.append("gate-result", "T1", { gate: "review", reviewer: "fake:fake-3" });
  j.append("task-done", "T1", {});

  const out = await plan([], repo, [adapter]);

  // T2 (pending) must draw the journal's ACTUAL next rotation seat (fake-4), never a seat consumed
  // only by simulating T1's already-decided, already-completed review pick.
  const t2Line = out.split("\n").findIndex((line) => line.trimStart().startsWith("T2 "));
  expect(t2Line).toBeGreaterThan(-1);
  expect(out.split("\n")[t2Line + 2]).toContain("review: fake:fake-4 (seat 3 of 3) — reviewPolicy full");
  expect(out).not.toContain("review: fake:fake-2 (seat 1 of 3)");
});

test("test: plan does not advance the simulated review rotation for tasks the journal recorded as human or failed, so a later pending task still draws the journal's actual next reviewer", async () => {
  const repo = makeRepo({ "keep.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [
      { id: "T1", title: "t1", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] },
      { id: "T2", title: "t2", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] },
      { id: "T3", title: "t3", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] },
    ],
  }));

  withOverlay(repo, "routing:\n  map:\n    chore: { prefer: [fake:fake-1] }\n");

  const adapter: WorkerAdapter = {
    id: "fake",
    channels: () => [
      { adapter: "fake", model: "fake-1", vendor: "fake-a", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-2", vendor: "fake-b", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-3", vendor: "fake-c", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-4", vendor: "fake-d", channel: "sub", tier: "frontier" },
    ],
    async probe() {
      return {
        installed: true, authed: true, version: "fake",
        models: ["fake-1", "fake-2", "fake-3", "fake-4"],
        modelAuth: authedModels(["fake-1", "fake-2", "fake-3", "fake-4"]),
      };
    },
    async runWorker() { return { ok: true, summary: "ok" }; },
  };

  writeDoctor(repo, { fake: await adapter.probe() });

  // T1 is parked at a human gate, T2 failed — a default resume re-dispatches neither, exactly as it
  // skips a done task. Only T3 is pending. Recorded history is [fake-2], so the LRU rotation's actual
  // next draw for T3 is fake-3 (seat 2 of 3); advancing on T1 and T2 would wrap it back to fake-2.
  const runId = "run-20260908-140000-0000000000000001";
  const j = Journal.create(repo, runId);
  const gHash = graphDefinitionHash(loadGraph(repo));
  j.append("run-start", undefined, { graphDefinitionHash: gHash });
  j.append("task-dispatch", "T1", {});
  j.append("gate-result", "T1", { gate: "review", reviewer: "fake:fake-2" });
  j.append("task-human", "T1", {});
  j.append("task-dispatch", "T2", {});
  j.append("task-failed", "T2", {});

  const out = await plan([], repo, [adapter]);

  const t3Line = out.split("\n").findIndex((line) => line.trimStart().startsWith("T3 "));
  expect(t3Line).toBeGreaterThan(-1);
  expect(out.split("\n")[t3Line + 2]).toContain("review: fake:fake-3 (seat 2 of 3) — reviewPolicy full");
  expect(out).not.toContain("review: fake:fake-2 (seat 1 of 3)");
});

test("test: plan does not advance the simulated review rotation for a pending task whose dependency the journal recorded as human, so a later ready task still draws the journal's actual next reviewer", async () => {
  const repo = makeRepo({ "keep.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [
      { id: "T1", title: "t1", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] },
      { id: "T2", title: "t2", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"], deps: ["T1"] },
      { id: "T3", title: "t3", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] },
    ],
  }));

  withOverlay(repo, "routing:\n  map:\n    chore: { prefer: [fake:fake-1] }\n");

  const adapter: WorkerAdapter = {
    id: "fake",
    channels: () => [
      { adapter: "fake", model: "fake-1", vendor: "fake-a", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-2", vendor: "fake-b", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-3", vendor: "fake-c", channel: "sub", tier: "frontier" },
      { adapter: "fake", model: "fake-4", vendor: "fake-d", channel: "sub", tier: "frontier" },
    ],
    async probe() {
      return {
        installed: true, authed: true, version: "fake",
        models: ["fake-1", "fake-2", "fake-3", "fake-4"],
        modelAuth: authedModels(["fake-1", "fake-2", "fake-3", "fake-4"]),
      };
    },
    async runWorker() { return { ok: true, summary: "ok" }; },
  };

  writeDoctor(repo, { fake: await adapter.probe() });

  // T1 is parked at a human gate; T2 is pending but depends on T1, so readyTasks would not dispatch
  // it; T3 is pending with no deps and is the ONLY task the run dispatches next. Recorded history is
  // [fake-2, fake-3], so the LRU rotation's actual next draw for T3 is fake-4 (seat 3 of 3). Letting
  // blocked T2 consume fake-4 would wrap T3 back to fake-2 (RULING-229-14).
  const runId = "run-20260909-073000-0000000000000001";
  const j = Journal.create(repo, runId);
  const gHash = graphDefinitionHash(loadGraph(repo));
  j.append("run-start", undefined, { graphDefinitionHash: gHash });
  j.append("task-dispatch", "T1", {});
  j.append("gate-result", "T1", { gate: "review", reviewer: "fake:fake-2" });
  j.append("gate-result", "T1", { gate: "review", reviewer: "fake:fake-3" });
  j.append("task-human", "T1", {});

  const out = await plan([], repo, [adapter]);

  const t3Line = out.split("\n").findIndex((line) => line.trimStart().startsWith("T3 "));
  expect(t3Line).toBeGreaterThan(-1);
  expect(out.split("\n")[t3Line + 2]).toContain("review: fake:fake-4 (seat 3 of 3) — reviewPolicy full");
  expect(out).not.toContain("review: fake:fake-2 (seat 1 of 3)");
});

describe("LN-1 climb telemetry and uncapped collateral lints (RULING-231-09, OBS-971)", () => {
  test("test: plan over a state directory whose recent journals carry tier-escalated rows for shape implement from mid to frontier in two of three runs prints one advisory naming the shape both tiers the counts and the routing.floors.implement key while the config file's bytes are unchanged, and a state directory with no such row prints no advisory, so an advisory that omits a climbed shape or writes a floor fails", async () => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 2, acceptance: ["a"] }],
    }));
    writeDoctor(repo, DOCTOR5);

    const configPath = join(tickmarkrDir(repo), "config.yaml");
    writeFileSync(configPath, "version: 1\n");
    const beforeBytes = readFileSync(configPath);

    // Seed 3 runs: 2 carry tier-escalated rows for shape implement from mid to frontier, 1 does not
    const runsDir = join(tickmarkrDir(repo), "runs");
    const runIds = [
      "run-20260901-000000-0000000000000001",
      "run-20260902-000000-0000000000000001",
      "run-20260903-000000-0000000000000001",
    ];

    // run 1: climbed
    const r1Dir = join(runsDir, runIds[0]);
    mkdirSync(r1Dir, { recursive: true });
    writeFileSync(
      join(r1Dir, "journal.jsonl"),
      JSON.stringify({ ts: "2026-09-01T00:00:00.000Z", event: "run-start", data: {} }) + "\n"
      + JSON.stringify({
        ts: "2026-09-01T00:01:00.000Z", event: "tier-escalated", taskId: "T1",
        data: { shape: "implement", fromTier: "mid", toTier: "frontier" },
      }) + "\n",
    );

    // run 2: clean run, no tier-escalated
    const r2Dir = join(runsDir, runIds[1]);
    mkdirSync(r2Dir, { recursive: true });
    writeFileSync(
      join(r2Dir, "journal.jsonl"),
      JSON.stringify({ ts: "2026-09-02T00:00:00.000Z", event: "run-start", data: {} }) + "\n",
    );

    // run 3: climbed
    const r3Dir = join(runsDir, runIds[2]);
    mkdirSync(r3Dir, { recursive: true });
    writeFileSync(
      join(r3Dir, "journal.jsonl"),
      JSON.stringify({ ts: "2026-09-03T00:00:00.000Z", event: "run-start", data: {} }) + "\n"
      + JSON.stringify({
        ts: "2026-09-03T00:01:00.000Z", event: "tier-escalated", taskId: "T1",
        data: { shape: "implement", fromTier: "mid", toTier: "frontier" },
      }) + "\n",
    );

    const out = await plan([], repo);

    // The advisory is printed under routing lints
    expect(out).toContain("routing lints:");
    // Naming the shape, both tiers, the counts (2 of 3 runs, weighted), and the routing.floors.implement key
    expect(out).toContain("implement");
    expect(out).toContain("mid");
    expect(out).toContain("frontier");
    expect(out).toContain("2 of 3");
    expect(out).toContain("weighted");
    expect(out).toContain("routing.floors.implement");
    expect(out).toContain("consider routing.floors.implement: frontier");

    // Config file bytes are unchanged (writes nothing, raises no floor)
    const afterBytes = readFileSync(configPath);
    expect(afterBytes).toEqual(beforeBytes);

    // A state directory with no such row prints no advisory
    const cleanRepo = makeRepo({ "keep.txt": "x\n" });
    saveGraph(cleanRepo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 2, acceptance: ["a"] }],
    }));
    writeDoctor(cleanRepo, DOCTOR5);
    const cleanRunsDir = join(tickmarkrDir(cleanRepo), "runs");
    const cleanR1Dir = join(cleanRunsDir, "run-20260901-000000-0000000000000001");
    mkdirSync(cleanR1Dir, { recursive: true });
    writeFileSync(
      join(cleanR1Dir, "journal.jsonl"),
      JSON.stringify({ ts: "2026-09-01T00:00:00.000Z", event: "run-start", data: {} }) + "\n",
    );

    const cleanOut = await plan([], cleanRepo);
    expect(cleanOut).not.toContain("consider routing.floors.implement");
    expect(cleanOut).not.toContain("climbed from mid to frontier");
  });

  test("test: plan over a prior run whose own graph.json gives T1 the shape test and whose journal carries the daemon's real tier-escalated row for T1 (taskId on the envelope, no shape) while the current graph gives T1 the shape implement prints a test advisory naming routing.floors.test and no implement advisory, so an advisory that attributes a prior run's climb to the current spec's shape fails (Leg-2 T5)", async () => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 2, acceptance: ["a"] }],
    }));
    writeDoctor(repo, DOCTOR5);

    const runsDir = join(tickmarkrDir(repo), "runs");
    // prior run: its own snapshot says T1 was a test task, and it climbed
    const r1Dir = join(runsDir, "run-20260901-000000-0000000000000001");
    mkdirSync(r1Dir, { recursive: true });
    writeFileSync(join(r1Dir, "graph.json"), JSON.stringify({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h0" },
      tasks: [{ id: "T1", title: "old", goal: "g", shape: "test", complexity: 2, acceptance: ["a"] }],
    }));
    writeFileSync(
      join(r1Dir, "journal.jsonl"),
      JSON.stringify({ ts: "2026-09-01T00:00:00.000Z", event: "run-start", data: {} }) + "\n"
      + JSON.stringify({
        ts: "2026-09-01T00:01:00.000Z", event: "tier-escalated", taskId: "T1",
        data: { attempt: 1, cause: "gate", gate: "test", fingerprint: "f", from: "fake:m", to: "fake:f", fromTier: "mid", toTier: "frontier", poolBefore: [], costDelta: 1 },
      }) + "\n",
    );
    // current run: clean, no snapshot needed
    const r2Dir = join(runsDir, "run-20260902-000000-0000000000000001");
    mkdirSync(r2Dir, { recursive: true });
    writeFileSync(
      join(r2Dir, "journal.jsonl"),
      JSON.stringify({ ts: "2026-09-02T00:00:00.000Z", event: "run-start", data: {} }) + "\n",
    );

    const out = await plan([], repo);
    expect(out).toContain("test: climbed from mid to frontier in 1 of 2 runs");
    expect(out).toContain("consider routing.floors.test: frontier");
    expect(out).not.toContain("implement: climbed");
    expect(out).not.toContain("routing.floors.implement");
  });

  test("test: plan for a task with more predicted collateral paths than twenty prints every path with the direct importers of an owned source first and the total count, while the scope gate's own map for that task is unchanged, so a list that hides the twenty-first path fails", async () => {
    // 10 direct importers (named with z- prefix so alphabetical sort would put them last)
    const directFiles = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        `tests/adapters/z-direct-${String(i).padStart(2, "0")}.test.ts`,
        'import "../../src/adapters/codex.js";\n',
      ]),
    );
    // 15 indirect mention files (named with a- prefix so alphabetical sort puts them first)
    const indirectFiles = Object.fromEntries(
      Array.from({ length: 15 }, (_, i) => [
        `tests/adapters/a-mention-${String(i).padStart(2, "0")}.test.ts`,
        '// mentions src/adapters/codex in a comment without importing it\n',
      ]),
    );
    const repo = makeRepo({
      "src/adapters/codex.ts": "export const codex = {};\n",
      ...directFiles,
      ...indirectFiles,
      "tests/adapters/unrelated.test.ts": 'import "../../src/adapters/other.js";\n',
    });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T2", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"], files: ["src/adapters/codex.ts"] }],
    }));
    writeDoctor(repo, DOCTOR5);

    const gateMap = collateralHits([{ id: "T2", files: ["src/adapters/codex.ts"] }], repo).get("T2") ?? [];
    // Scope gate's own map is unchanged: 25 total, sorted alphabetically (a-mention-00 is first)
    expect(gateMap).toHaveLength(25);
    expect(gateMap[0]).toBe("tests/adapters/a-mention-00.test.ts");

    const out = await plan([], repo);
    expect(out).toContain("scope lints:");
    expect(out).toContain("25 total");

    // All 25 paths are printed in plan output (including the 21st, 22nd, 23rd, 24th, 25th path)
    for (const p of Object.keys(directFiles)) expect(out).toContain(p);
    for (const p of Object.keys(indirectFiles)) expect(out).toContain(p);

    // Direct importers of an owned source are printed FIRST, before indirect mention paths
    const firstDirectIdx = out.indexOf("tests/adapters/z-direct-00.test.ts");
    const firstIndirectIdx = out.indexOf("tests/adapters/a-mention-00.test.ts");
    expect(firstDirectIdx).toBeGreaterThan(-1);
    expect(firstIndirectIdx).toBeGreaterThan(-1);
    expect(firstDirectIdx).toBeLessThan(firstIndirectIdx);
  });
});

// OBS-1185: the floor line names the floor route() resolved for that task, never the shape's mode floor alone.
describe("OBS-1185 plan floor follows routing", () => {
  test("plan displays frontier from a task hint over a mid mode floor and otherwise names the configured or mode floor used by routing, so printing mid for the frontier-routed task fails", async () => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [
        { id: "T1", title: "t", goal: "hinted", shape: "implement", complexity: 3, acceptance: ["a"], routingHints: { floor: "frontier" } },
        { id: "T2", title: "t", goal: "mode floor", shape: "implement", complexity: 3, acceptance: ["a"] },
        { id: "T3", title: "t", goal: "configured floor", shape: "chore", complexity: 2, acceptance: ["a"], routingHints: { floor: "cheap" } },
      ],
    }));
    writeDoctor(repo, DOCTOR5);
    withOverlay(repo, "routing: { floors: { chore: mid } }\n");
    const out = await plan([], repo);
    const block = (id: string) => {
      const lines = out.split("\n");
      const at = lines.findIndex((l) => l.startsWith(`  ${id} `));
      const end = lines.findIndex((l, i) => i > at && /^ {2}T\d/.test(l));
      return lines.slice(at, end === -1 ? undefined : end);
    };
    const tier = (id: string) => /\[(?:sub|api)\/(\w+)\]/.exec(block(id)[0]!)?.[1];
    // T1 routed frontier on its task hint, and the plan says so with the hint as its source
    expect(tier("T1")).toBe("frontier");
    expect(block("T1")[0]).toContain("floor frontier (task hint");
    expect(block("T1")).toContain("    floor frontier ← task hint");
    expect(block("T1").some((l) => /^ {4}floor mid\b/.test(l))).toBe(false);
    // without a hint the mode-compiled floor routes and is named with its mode provenance
    expect(tier("T2")).toBe("mid");
    expect(block("T2")).toContain("    floor mid ← mode risk-based");
    // a hint below the configured floor loses: the configured floor routes and is named
    expect(tier("T3")).toBe("mid");
    expect(block("T3")[0]).toContain("floor mid (config floors)");
    expect(block("T3")).toContain("    floor mid ← config floors");
  });
});

describe("v2.6.5 T3 — Codex linked-worktree commit restriction", () => {
  test("plan headlines the persisted protected-metadata worker restriction on its own headline line for the Codex worker assignment while an eligible non-Codex worker and an unknown probe remain differently labelled", async () => {
    const graph = (repo: string) => saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
    }));
    const planWith = async (codexCommit: string | undefined, overlay: string) => {
      const repo = makeRepo({ "keep.txt": "x\n" });
      graph(repo);
      writeDoctor(repo, { ...DOCTOR5, codex: { ...DOCTOR5.codex, ...(codexCommit ? { codexCommit } : {}) } } as typeof DOCTOR5);
      withOverlay(repo, overlay);
      const out = (await plan([], repo)).split("\n");
      const row = out.findIndex((l) => l.startsWith("  T1 "));
      return { row: out[row]!, below: out[row + 1]! };
    };
    const toCodex = "routing: { learned: off, map: { chore: { prefer: [codex] } } }\n";
    const clean = await planWith("allowed", toCodex);
    const restricted = await planWith("protected", toCodex);
    const unknown = await planWith("unknown", toCodex);
    const absent = await planWith(undefined, toCodex);
    const other = await planWith("protected", "routing: { learned: off }\n");

    expect(clean.row).toContain("→ codex:");
    expect(clean.below).toMatch(/^    judge: /);
    // the restriction is its own line; the worker row keeps its bytes
    expect(restricted.row).toBe(clean.row);
    expect(restricted.below).toBe("    worker restriction: codex linked-worktree git metadata is protected (doctor probe) — this worker cannot commit its own work; routing consequence: steer this task to an eligible non-Codex worker");
    expect(restricted.below).not.toMatch(/--add-dir|writable_roots/);
    for (const u of [unknown, absent]) {
      expect(u.row).toBe(clean.row);
      expect(u.below).toBe("    worker restriction: unknown — the codex linked-worktree commit probe has no verdict; run tickmarkr doctor");
    }
    // the eligible non-Codex worker carries no restriction label even beside a protected Codex record
    expect(other.row).toContain("→ claude-code:");
    expect(other.below).toMatch(/^    judge: /);
    // a codex-id stub earns no headline, whatever a cached record says
    const stubbed = [{ id: "codex" } as WorkerAdapter];
    for (const codexCommit of ["protected", "unknown"] as const) {
      expect(codexCommitHeadline("codex", stubbed, { codex: { ...DOCTOR5.codex, codexCommit } }), codexCommit).toBeNull();
    }
  });
});

describe("v2.6.5 T9 (H) plan alias identity and review-seat headlines", () => {
  const claudeInstalled = (identities: Record<string, string | undefined>) => ({
    "claude-code": {
      installed: true, authed: true, models: [],
      modelAuth: Object.fromEntries(Object.entries(authedModels(Object.keys(DEFAULT_CONFIG.tiers["claude-code"]!.models)))
        .map(([alias, auth]) => [alias, identities[alias] ? { ...auth, identity: identities[alias] } : auth])),
    },
  });
  const claudeAdapter = allAdapters().filter((a) => a.id === "claude-code");

  test("test: plan headlines drift using the persisted resolved alias identity while an alias with matching persisted identity stays clean and an unprobed legacy identity stays unknown", async () => {
    const drifted = mkRepo();
    // doctor persisted sonnet on the stale five-date identity and opus on its own stamp; fable/haiku were never probed
    writeDoctor(drifted, claudeInstalled({ sonnet: "claude-sonnet-5", opus: "claude-opus-4-8" }));
    const out = await plan([], drifted, claudeAdapter);
    const lines = out.split("\n");
    const drift = lines.findIndex((l) => l.startsWith("alias drift: claude-code:sonnet serves claude-sonnet-5 (persisted by doctor), stamped identity claude-sonnet-5-5"));
    expect(drift).toBeGreaterThan(0);
    expect(drift).toBeLessThan(lines.findIndex((l) => l.startsWith("  T1 ")));
    expect(out).not.toContain("alias drift: claude-code:opus");
    expect(out).toContain("alias identity unknown: claude-code:fable, haiku — doctor persisted no resolved identity");

    const clean = mkRepo();
    writeDoctor(clean, claudeInstalled({ fable: "claude-fable-5-1", opus: "claude-opus-4-8", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-4-5-20251001" }));
    const cleanOut = await plan([], clean, claudeAdapter);
    expect(cleanOut).not.toContain("alias drift:");
    expect(cleanOut).not.toContain("alias identity unknown:");

    const legacy = mkRepo();
    writeDoctor(legacy, claudeInstalled({}));
    const legacyOut = await plan([], legacy, claudeAdapter);
    expect(legacyOut).not.toContain("alias drift:");
    expect(legacyOut).toContain("alias identity unknown: claude-code:fable, opus, sonnet, haiku");
  });

  test("test: plan warns when exactly one eligible cross-vendor review seat remains after the production eligibility filters while two distinct eligible seats and two aliases of one identity remain distinguishable", async () => {
    const adapter = (id: string, vendor: string) => ({
      id, vendor, probe: async () => ({ installed: true, authed: true, models: [] }),
      channels: (cfg: Parameters<typeof channelsFromConfig>[1]) => channelsFromConfig(id, cfg),
      headlessCommand: () => "true",
    }) as unknown as WorkerAdapter;
    const fleet = [adapter("aw", "va"), adapter("rv", "vb"), adapter("rc", "vc")];
    // rows default to T1; a third element names another task of the same run.
    type Row = Record<string, unknown> | ((prior: ReturnType<Journal["read"]>) => Record<string, unknown>);
    const scenario = async (reviewers: Record<string, string>, identities: Record<string, string> = {}, rows: [string, Row, string?][] = [], third: Record<string, string> = {},
      opts: { prefer?: string[]; authorPeers?: Record<string, string>; deniedWorkers?: string[] } = {}) => {
      const authorModels = { "author-1": "mid", ...opts.authorPeers };
      const repo = mkRepo();
      // rv is worker-denied so the author is always aw:author-1 (mid); rv-low (cheap) sits under the
      // RF-1 author-tier floor, so the production filter removes it from review eligibility.
      withOverlay(repo, `tiers:
  aw: { vendor: va, channel: sub, models: { ${Object.entries(authorModels).map(([m, t]) => `${m}: ${t}`).join(", ")} } }
  rv: { vendor: vb, channel: sub, models: { ${Object.entries(reviewers).map(([m, t]) => `${m}: ${t}`).join(", ")} } }
  rc: { vendor: vc, channel: sub, models: { ${Object.entries(third).map(([m, t]) => `${m}: ${t}`).join(", ")} } }
review: { required: true${opts.prefer ? `, prefer: [${opts.prefer.join(", ")}]` : ""} }
routing: { deny: { workers: { adapters: [${(opts.deniedWorkers ?? ["rv", "rc"]).join(", ")}] } } }
`);
      writeDoctor(repo, {
        aw: { installed: true, authed: true, models: [], modelAuth: authedModels(Object.keys(authorModels)) },
        rv: {
          installed: true, authed: true, models: [],
          modelAuth: Object.fromEntries(Object.entries(authedModels(Object.keys(reviewers)))
            .map(([m, auth]) => [m, identities[m] ? { ...auth, identity: identities[m] } : auth])),
        },
        rc: { installed: true, authed: true, models: [], modelAuth: authedModels(Object.keys(third)) },
      });
      if (rows.length) {
        const j = Journal.create(repo, "run-20260930-120000-0000000000000009");
        j.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
        for (const [event, data, taskId] of rows) j.append(event, taskId ?? "T1", typeof data === "function" ? data(j.read()) : data);
      }
      return plan([], repo, fleet);
    };

    const single = await scenario({ "rev-a": "frontier", "rev-low": "cheap" });
    expect(single).toContain("→ aw:author-1");
    expect(single).toContain("  ! T1: exactly one eligible cross-vendor review seat remains — identity rev-a via rv:rev-a; one flake or demotion leaves no reviewer");

    const two = await scenario({ "rev-a": "frontier", "rev-b": "frontier", "rev-low": "cheap" });
    expect(two).toContain("→ aw:author-1");
    expect(two).not.toContain("exactly one eligible cross-vendor review seat");

    const aliases = await scenario({ "rev-a": "frontier", "rev-a2": "frontier" }, { "rev-a": "rev-x", "rev-a2": "rev-x" });
    expect(aliases).toContain("  ! T1: exactly one eligible cross-vendor review seat remains — identity rev-x via rv:rev-a, rv:rev-a2; one flake or demotion leaves no reviewer");
    expect(aliases).not.toBe(single);

    // D-858 (1): T1's own journaled reviewers lift the gate floor (RF-1 prior-reviewer) over the mid author
    // (rows with no T1 dispatch, so the count stays exact), so of one frontier and one mid seat exactly one
    // stays eligible — gate-result or no-verdict alike
    const fresh = await scenario({ "rev-a": "frontier", "rev-mid": "mid" });
    expect(fresh).not.toContain("exactly one eligible cross-vendor review seat");
    for (const event of ["gate-result", "review-no-verdict"]) {
      const resumed = await scenario({ "rev-a": "frontier", "rev-mid": "mid" }, {}, [[event, { gate: "review", reviewer: "rv:rev-a", reviewerTier: "frontier" }]]);
      expect(resumed).toContain("  ! T1: exactly one eligible cross-vendor review seat remains — identity rev-a via rv:rev-a; one flake or demotion leaves no reviewer");
    }
    // v2.6.8 T1: a review-pool-demotion journaled by T0's review is only a SOFT preference in the resumed run
    // (daemon demotedReviewers, never an exclusion), so for never-dispatched T1 of two frontier identities both
    // stay eligible and the listed seat ranks first, even when demoted.
    const dispatchedT0: [string, Record<string, unknown>, string] = ["task-dispatch", { attempt: 0, assignment: { adapter: "aw", model: "author-1" } }, "T0"];
    const demoted = await scenario({ "rev-a": "frontier", "rev-b": "frontier" }, {}, [dispatchedT0, ["review-pool-demotion", { gate: "review", reviewer: "rv:rev-b", reviewerTier: "frontier" }, "T0"]], {}, { prefer: ["rv:rev-b"] });
    expect(demoted).not.toContain("exactly one eligible cross-vendor review seat");
    expect(demoted).toContain("    review: rv:rev-b");
    // D-858 parity, one regression per production input (run-gates floor and pick, daemon.ts excludeReviewers):
    // (1) floor = this task's reviewers ∪ excludeReviewers — excludeReviewers starts empty at resume, so a replayed
    // demoted frontier seat never lifts the mid author's floor: the mid seat stays eligible beside both frontier ones
    const mixed = await scenario({ "rev-a": "frontier", "rev-b": "frontier", "rev-mid": "mid" }, {}, [dispatchedT0, ["review-pool-demotion", { gate: "review", reviewer: "rv:rev-b" }, "T0"]]);
    expect(mixed).not.toContain("exactly one eligible cross-vendor review seat");
    expect(mixed).not.toContain("review: rv:rev-b");
    // (2) retired: a seat with two real no-verdicts anywhere in this run leaves every pick; a launch failure never strikes
    const strike = (cause: Record<string, unknown>): [string, Record<string, unknown>, string] => ["review-no-verdict", { reviewer: "rv:rev-b", noVerdict: true, ...cause }, "T0"];
    const retired = await scenario({ "rev-a": "frontier", "rev-b": "frontier" }, {}, [strike({ cause: "silent" }), strike({ cause: "truncated" })]);
    expect(retired).toContain("  ! T1: exactly one eligible cross-vendor review seat remains — identity rev-a via rv:rev-a; one flake or demotion leaves no reviewer");
    expect(retired).not.toContain("review: rv:rev-b");
    const timedOut = await scenario({ "rev-a": "frontier", "rev-b": "frontier" }, {}, [strike({ cause: "silent" }), strike({ cause: "seat-launch-failed", launchCause: "checkout-proof-timeout" })]);
    expect(timedOut).not.toContain("exactly one eligible cross-vendor review seat");
    // v2.6.8 T1: exactly the daemon's tally — a launch failure with no launchCause or any other detail never strikes either
    for (const launch of [{}, { launchCause: "runtime-busy" }]) {
      const launched = await scenario({ "rev-a": "frontier", "rev-b": "frontier" }, {}, [strike({ cause: "silent" }), strike({ cause: "seat-launch-failed", ...launch })]);
      expect(launched).not.toContain("exactly one eligible cross-vendor review seat");
    }
    // v2.6.8 T1: the base engine's launch-caused demotion — its trigger a launch failure, or its pair counting one
    // beside a single non-silent real no-verdict — is never replayed, so prefer seats it in the matching run's
    // preview. A real one-strike no-verdict demotion ranks behind the other listed seat.
    const demotion = (data: Record<string, unknown>): [string, Record<string, unknown>, string] => ["review-pool-demotion", { reviewer: "rv:rev-b", seatAuthoredBytes: 0, ...data }, "T0"];
    const launch = strike({ cause: "seat-launch-failed" });
    for (const journal of [
      [launch, launch, demotion({ cause: "seat-launch-failed", causes: ["seat-launch-failed", "seat-launch-failed"] })],
      [strike({ cause: "truncated" }), launch, demotion({ cause: "seat-launch-failed", causes: ["truncated", "seat-launch-failed"] })],
      [launch, strike({ cause: "truncated" }), demotion({ cause: "truncated", seatAuthoredBytes: 12, causes: ["seat-launch-failed", "truncated"] })],
    ]) {
      const kept = await scenario({ "rev-a": "frontier", "rev-b": "frontier" }, {}, [dispatchedT0, ...journal], {}, { prefer: ["rv:rev-b", "rv:rev-a"] });
      expect(kept).toContain("    review: rv:rev-b");
      expect(kept).not.toContain("exactly one eligible cross-vendor review seat");
    }
    for (const journal of [
      [strike({ cause: "silent" }), demotion({ cause: "silent" })],
      [launch, strike({ cause: "truncated" }), demotion({ cause: "truncated", causes: ["seat-launch-failed", "truncated"] })],
    ]) {
      const soft = await scenario({ "rev-a": "frontier", "rev-b": "frontier" }, {}, [dispatchedT0, ...journal], {}, { prefer: ["rv:rev-b", "rv:rev-a"] });
      expect(soft).not.toContain("exactly one eligible cross-vendor review seat");
      expect(soft).toContain("    review: rv:rev-a");
      expect(soft).not.toContain("    review: rv:rev-b");
    }
    // (5) prefer only reorders: it moves the previewed seat, never the count
    const preferred = await scenario({ "rev-a": "frontier", "rev-b": "frontier" }, {}, [], {}, { prefer: ["rv:rev-b"] });
    expect(preferred).toContain("    review: rv:rev-b");
    expect(preferred).not.toContain("exactly one eligible cross-vendor review seat");
    const preferredOut = await scenario({ "rev-a": "frontier", "rev-low": "cheap" }, {}, [], {}, { prefer: ["rv:rev-low"] });
    expect(preferredOut).toContain("  ! T1: exactly one eligible cross-vendor review seat remains — identity rev-a via rv:rev-a; one flake or demotion leaves no reviewer");
    // (6) the author's own vendor: a frontier sibling of the author's adapter is never a review seat
    const sibling = await scenario({ "rev-a": "frontier" }, {}, [], {}, { authorPeers: { "author-peer": "frontier" } });
    expect(sibling).toContain("→ aw:author-1");
    expect(sibling).toContain("  ! T1: exactly one eligible cross-vendor review seat remains — identity rev-a via rv:rev-a; one flake or demotion leaves no reviewer");
    // D-862: once T1 is dispatched its author is resume state only the daemon decides (a restored or
    // failed-over seat, a climb, carried commits, a parked recheck), so the count is unknown — no single-seat
    // claim and no previewed reviewer, never a guess. Every case below has one frontier seat on each of vb and
    // vc; the never-dispatched control counts both exactly.
    const crossVendor = await scenario({ "rev-a": "frontier" }, {}, [], { "rev-c": "frontier" });
    expect(crossVendor).toContain("    review: r");
    expect(crossVendor).not.toContain("exactly one eligible cross-vendor review seat");
    expect(crossVendor).not.toContain("count unknown");
    const unknown = (out: string) => {
      expect(out).toContain("  ! T1: eligible cross-vendor review seat count unknown — resume state decides the author");
      expect(out).toContain("    review: unknown — resume state decides the author");
      expect(out).not.toContain("exactly one eligible cross-vendor review seat");
      expect(out).not.toMatch(/review: r[vc]:/);
    };
    const workers = { deniedWorkers: ["rc"] };
    const dispatched = (adapter: string, model: string, tier: string): [string, Record<string, unknown>] =>
      ["task-dispatch", { attempt: 0, assignment: { adapter, model, channel: "sub", tier } }];
    // (b) astra's case: the journaled author rv:rev-b (frontier, vb) differs from the fresh route aw:author-1
    const restored = await scenario({ "rev-b": "frontier" }, {}, [dispatched("rv", "rev-b", "frontier")], { "rev-c": "frontier" }, workers);
    expect(restored).toContain("→ aw:author-1");
    unknown(restored);
    // (c) dispatched under the fresh route's own author, no carry
    unknown(await scenario({ "rev-a": "frontier" }, {}, [dispatched("aw", "author-1", "mid")], { "rev-c": "frontier" }));
    // the two-attempt carry: vb authors, aw carries
    unknown(await scenario({ "rev-a": "frontier" }, {}, [
      ["task-dispatch", { attempt: 0, assignment: { adapter: "rv", model: "rev-a" } }],
      ["worker-result", { ok: false }],
      ["task-dispatch", { attempt: 1, assignment: { adapter: "aw", model: "author-1" } }],
      ["worktree-recreation", { attempted: ["c0ffee"], carried: ["c0ffee"] }],
    ], { "rev-c": "frontier" }));
    // the three-attempt chain: vb authors; vc carries and commits nothing; aw carries and adds
    unknown(await scenario({ "rev-a": "frontier" }, {}, [
      ["task-dispatch", { attempt: 0, assignment: { adapter: "rv", model: "rev-a" } }],
      ["worker-result", { ok: false }],
      ["task-dispatch", { attempt: 1, assignment: { adapter: "rc", model: "rev-c" } }],
      ["worktree-recreation", { attempted: ["c0ffee"], carried: ["c0ffee"] }],
      ["worker-result", { ok: false }],
      ["task-dispatch", { attempt: 2, assignment: { adapter: "aw", model: "author-1" } }],
      ["worktree-recreation", { attempted: ["c0ffee"], carried: ["c0ffee"] }],
    ], { "rev-c": "frontier" }));
    // a recreation that carried nothing, a replayed worker exclusion of the journaled author, a tier climb and a
    // pending recheck are resume state too
    unknown(await scenario({ "rev-a": "frontier" }, {}, [
      ["task-dispatch", { attempt: 0, assignment: { adapter: "rv", model: "rev-a" } }],
      ["task-dispatch", { attempt: 1, assignment: { adapter: "aw", model: "author-1" } }],
      ["worktree-recreation", { attempted: [], carried: [] }],
    ], { "rev-c": "frontier" }));
    unknown(await scenario({ "rev-b": "frontier" }, {}, [dispatched("rv", "rev-b", "frontier"),
      ["channel-exclusion", { channel: "rv:rev-b", reason: "no output twice", kind: "dead-channel" }]], { "rev-c": "frontier" }, workers));
    unknown(await scenario({ "rev-b": "frontier" }, {}, [dispatched("aw", "author-1", "mid"), ["tier-escalated", { from: "aw:author-1", to: "rv:rev-b" }]],
      { "rev-c": "frontier" }, workers));
    const recheck = (prior: ReturnType<Journal["read"]>) => ({ release: "recheck", park: { line: prior.length, ts: prior.at(-1)!.ts } });
    unknown(await scenario({ "rev-b": "frontier" }, {}, [dispatched("rv", "rev-b", "frontier"), ["task-human", { reason: "review" }], ["task-approved", recheck]],
      { "rev-c": "frontier" }, workers));
    // a dispatch of ANOTHER task leaves never-dispatched T1 exact
    expect(await scenario({ "rev-b": "frontier" }, {}, [[...dispatched("rv", "rev-b", "frontier"), "T0"]], { "rev-c": "frontier" }, workers))
      .not.toContain("count unknown");
  });
});
