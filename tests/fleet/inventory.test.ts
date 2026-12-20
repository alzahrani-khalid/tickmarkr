import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { recordReadmitVerdict } from "../../src/run/seat-readmit.js";
import { fleetCommand } from "../../src/cli/commands/fleet-screen.js";
import { discoverChannels, writeDoctor } from "../../src/adapters/registry.js";
import { channelsFromConfig, type AuthHealth, type WorkerAdapter } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { inspectFleet, routingEvidence, stampDoctor } from "../../src/fleet/inventory.js";
import { cliObservation, codexObservation, executable } from "../../src/fleet/observations.js";

const machine = vi.hoisted(() => ({ name: "host-a" }));
vi.mock("node:os", async importOriginal => ({ ...await importOriginal<typeof import("node:os")>(), hostname: () => machine.name }));
const now = Date.parse("2026-12-17T12:00:00Z");
const old = "gpt-6.2-astra", next = "gpt-6.3-astra", terra = "gpt-5.6-terra";
let home: string;
function fixture() {
  home = mkdtempSync(join(tmpdir(), "fleet-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", home);
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "fixture-account");
  vi.stubEnv("OPENAI_API_KEY", "fixture-secret");
  vi.stubEnv("OPENAI_BASE_URL", "https://fixture-endpoint.invalid");
  const repo = join(home, "one"), other = join(home, "two");
  mkdirSync(repo); mkdirSync(other);
  const bin = join(home, "codex"), file = join(home, "models_cache.json");
  writeFileSync(bin, `#!/bin/sh\ntouch ${home}/ran\n`, { mode: 0o700 });
  const list = (ids: string[], at = now, version = "1.2.3") => writeFileSync(file, JSON.stringify({ client_version: version, fetched_at: new Date(at).toISOString(),
    models: ids.map(slug => ({ slug, visibility: "list", upgrade: null, description: "fixture-secret" })) }));
  const observe = (root = repo, scan = true) => codexObservation(root, executable("codex"), scan, now);
  return { repo, other, bin, file, list, observe, dir: join(home, ".tickmarkr-fleet-v1") };
}
afterEach(() => { machine.name = "host-a"; vi.unstubAllEnvs(); if (home) rmSync(home, { recursive: true, force: true }); });

test("open is read-only; compatible fresh worktrees share dated inventory but never raw provider data", () => {
  const f = fixture();
  f.list([old, terra], now - 60000);
  expect(f.observe(f.repo, false).good?.models).toEqual([old, terra]);
  expect(existsSync(f.dir)).toBe(false);
  f.observe();
  f.list([old, next]);
  expect(f.observe().seen).toEqual({ [old]: "", [terra]: "", [next]: new Date(now).toISOString() });
  writeFileSync(f.file, "{");
  const offline = f.observe(f.other);
  expect(offline.current).toBeUndefined();
  expect(offline.good?.models).toEqual([old, next]);
  expect(offline.good?.at).toBe(new Date(now).toISOString());
  expect(statSync(f.dir).mode & 0o777).toBe(0o700);
  for (const name of readdirSync(f.dir)) {
    const path = join(f.dir, name);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).not.toMatch(/fixture-|auth|config|tier|allow|deny|description/);
  }
  expect(readdirSync(f.other)).toEqual([]);
});

test("account, endpoint, host context and executable changes cannot relabel the last listing", () => {
  const f = fixture(); f.list([old]); f.observe();
  for (const key of ["TICKMARKR_FLEET_ACCOUNT", "OPENAI_BASE_URL", "OPENAI_API_KEY"]) {
    const before = process.env[key]; vi.stubEnv(key, "other");
    expect(f.observe(f.other).good).toBeUndefined(); vi.stubEnv(key, before);
  }
  const bytes = readFileSync(f.file); rmSync(f.file); machine.name = "host-b";
  expect(f.observe(f.other, false).good).toBeUndefined();
  machine.name = "host-a"; writeFileSync(f.file, bytes);
  expect(cliObservation("codex", true, now).state).toBe("found");
  expect(cliObservation("codex", true, now).state).toBe("unchanged");
  writeFileSync(f.bin, "not the same executable");
  expect(cliObservation("codex", true, now).state).toBe("changed");
  expect(f.observe().good).toBeUndefined();
  expect(existsSync(join(home, "ran"))).toBe(false);
});

const never = vi.fn(() => { throw new Error("must not execute"); });
function fake(id: string): WorkerAdapter {
  return { id, vendor: "openai", channels: cfg => channelsFromConfig(id, cfg), hardcodedFlags: { binary: id, flags: [] },
    probe: never, headlessCommand: never, invoke: never, parse: never, interactiveCommand: never,
    trustDialog: { kind: "none", reason: "fixture" } } as WorkerAdapter;
}
const stamp = (days = 0) => new Date(now - days * 86400000).toISOString();
const verdict = (days = 0) => ({ authed: true, probedAt: stamp(days) });
function setup() {
  const f = fixture();
  const state = join(f.repo, ".tickmarkr"); mkdirSync(state);
  const config = join(state, "config.yaml");
  const overlay = `tiers:\n  codex:\n    models:\n      ${old}: frontier\nrouting:\n  map:\n    implement:\n      pin: { via: codex, model: ${old} }\n`;
  writeFileSync(config, overlay);
  const h: AuthHealth = { installed: true, authed: true, models: [terra], modelsDetectedAt: stamp(7), modelListing: { status: "succeeded" }, modelAuth: { [terra]: verdict(7) } };
  writeDoctor(f.repo, { codex: h });
  const adapters = [fake("codex"), fake("freehand"), fake("other")];
  const run = async (...args: string[]) => {
    const result = await fleetCommand([...args, "--global-dir", home], f.repo, adapters, { now, doctor: never });
    if (typeof result !== "string") throw new Error(result.out);
    return result;
  };
  return { ...f, run, state, h, config, overlay, adapters };
}

test("scan, sync and ordinary Fleet show unscored Astra siblings, protect the 6.2 pin and do not renew Terra", async () => {
  const f = setup(); f.list([old, next, "gpt-6.9-sol", "gpt-6.4-astra-high"]);
  writeFileSync(join(home, "aider"), "#!/bin/sh\nexit 99", { mode: 0o700 });
  const doctor = join(f.state, "doctor.json"), bytes = readFileSync(doctor, "utf8");
  const plain = await f.run("--plain");
  expect(plain).toContain(`Verify codex:${next}`);
  expect(plain).toContain("pins unchanged: implement");
  expect(existsSync(f.dir)).toBe(false);
  const view = JSON.parse(await f.run("scan", "--json")).inventory;
  expect(view.unsupported).toContain("aider");
  expect(view.adapters[1].roles).toEqual(["worker"]);
  expect(view.adapters[2].status).toBe("unsupported");
  const models = view.adapters[0].models;
  expect(models).toContainEqual(expect.objectContaining({ model: old, available: "listed", auth: "unprobed", routableFor: [] }));
  expect(models).toContainEqual(expect.objectContaining({ model: next, newlyListed: true, available: "listed", score: null, tier: null, qualification: "unknown", routableFor: [] }));
  expect(models).toContainEqual(expect.objectContaining({ model: terra, available: "missing", retirement: "unknown", auth: "passed", probeAge: "stale", blocked: true, routableFor: [] }));
  expect(view.succession).toEqual([expect.objectContaining({ from: `codex:${old}`, to: `codex:${next}`, basis: "newer same-family candidate", protectedPins: ["implement"], preferred: [], usage: "unknown" })]);
  expect(view.probes).toEqual([`codex:${old}`]);
  expect(await f.run("sync")).toContain(`tkr doctor --model 'codex:${old}'`);
  expect(await f.run("scan")).toContain("only if eligible");
  expect(readFileSync(doctor, "utf8")).toBe(bytes);
  expect(readFileSync(f.config, "utf8")).toBe(f.overlay);
  expect(never).not.toHaveBeenCalled();
  writeFileSync(f.file, "{bad");
  const offline = JSON.parse(await f.run("scan", "--json")).inventory;
  expect(offline.adapters[0]).toMatchObject({ status: "failed", at: stamp() });
  expect(offline.adapters[0].models.every((m: { available: string }) => m.available === "unknown")).toBe(true);
  expect(offline.succession[0].action).not.toContain("make it primary");
  const freshTree = JSON.parse(await fleetCommand(["--json", "--global-dir", home], f.other, f.adapters, { now, doctor: never }) as string);
  expect(freshTree.probed).toBe(false);
  expect(freshTree.inventory.adapters[0].models).toContainEqual(expect.objectContaining({ model: next, auth: "unprobed", lastListed: true, routableFor: [] }));
  expect(readdirSync(f.other)).toEqual([]);
});

test("a provider successor wins even if unavailable and only its dated notice establishes retirement", async () => {
  const f = setup();
  writeFileSync(f.file, JSON.stringify({ fetched_at: stamp(), models: [
    { slug: old, visibility: "list", upgrade: { model: "gpt-7-astra", retirement_at: stamp(1) } },
    { slug: next, visibility: "list", upgrade: null }] }));
  const view = JSON.parse(await f.run("--json")).inventory;
  expect(view.succession[0]).toMatchObject({ basis: "provider successor", available: "unavailable", to: "codex:gpt-7-astra", protectedPins: ["implement"] });
  expect(view.succession[0].action).toContain("do not switch");
  expect(view.adapters[0].models[0].retirement).toBe("provider-retired");
});

test("refreshing one model does not renew its sibling or carry positive proofs across account and endpoint changes", () => {
  const f = setup(); f.list([old, terra]);
  const cfg = structuredClone(DEFAULT_CONFIG); cfg.tiers.codex.models[old] = "frontier";
  f.h.modelAuth![old] = verdict();
  stampDoctor(cfg, f.adapters, { codex: f.h }, null, [old, terra].map(model => ({ adapter: "codex", model })), now);
  const inspect = () => inspectFleet(f.repo, cfg, f.adapters, { codex: f.h }, now);
  expect(inspect().inventory.probes).toEqual([`codex:${terra}`]);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "account-two");
  expect(inspect().health.codex.modelAuth?.[old]?.authed).toBe(false);
  stampDoctor(cfg, f.adapters, { codex: f.h }, null, [{ adapter: "codex", model: old }], now);
  expect(inspect().health.codex.modelAuth?.[terra]?.authed).toBe(false);
  vi.stubEnv("OPENAI_BASE_URL", "https://other.invalid");
  expect(inspect().health.codex.modelAuth?.[old]?.authed).toBe(false);
});

test("a partial listing failure keeps previous IDs and date, not a new absence; alias drift is a scoped probe target", () => {
  const f = fixture();
  const a = fake("claude-code"), cfg = structuredClone(DEFAULT_CONFIG);
  const before: AuthHealth = { installed: true, authed: true, models: ["fable"], modelListing: { status: "succeeded" }, modelsDetectedAt: stamp(1),
    modelAuth: { fable: { ...verdict(), identity: "fixture-one" } } };
  const scope = [{ adapter: a.id, model: "fable" }];
  stampDoctor(cfg, [a], { [a.id]: before }, null, scope, now);
  const after: AuthHealth = { installed: true, authed: true, models: [], modelListing: { status: "unavailable" },
    modelAuth: { fable: { ...verdict(), identity: "fixture-two" } } };
  stampDoctor(cfg, [a], { [a.id]: after }, { [a.id]: before }, scope, now);
  const { inventory } = inspectFleet(f.repo, cfg, [a], { [a.id]: after }, now);
  expect(inventory.adapters[0]).toMatchObject({ status: "failed", at: stamp(1) });
  expect(inventory.adapters[0].models[0]).toMatchObject({ model: "fable", available: "unknown", lastListed: true, drift: { from: "fixture-one", to: "fixture-two" } });
  expect(inventory.probes).toContain("claude-code:fable");
});

test("numeric generations stay on the same provider path; observed checkout launches alone support scoped usage", async () => {
  const f = setup();
  const path = `openai-responses/${old}`;
  const models = [path, "openai-responses/gpt-6.10-astra", "copilot/gpt-6.12-astra", "openai-responses/gpt-6.13-astra-high", "openai-responses/gpt-6.14-sol"];
  writeDoctor(f.repo, { freehand: { installed: true, authed: true, models, modelListing: { status: "succeeded" }, modelsDetectedAt: stamp() } });
  const run = join(f.state, "runs", "run-fixture"); mkdirSync(run, { recursive: true });
  const events = ["run-start", "task-dispatch", "worker-launch", "run-end"].map(event => JSON.stringify({ event, ts: stamp(1), taskId: "T1", data: { workerDispatchOrdinal: 1, assignment: { adapter: "codex", model: old } } }));
  const journal = join(run, "journal.jsonl"); writeFileSync(journal, events.join("\n"));
  const advice = async () => JSON.parse(await f.run("--json")).inventory.succession;
  expect(await advice()).toEqual([expect.objectContaining({ from: `freehand:${path}`, to: "freehand:openai-responses/gpt-6.10-astra", usage: expect.stringContaining("no worker use in run-fixture") })]);
  writeFileSync(journal, events.slice(0, -1).join("\n"));
  expect((await advice())[0].usage).toBe("unknown");
});

test("plan/run evidence excludes absent Terra without changing the old positive or writing the doctor cache", async () => {
  const f = setup(); f.list([old, next], now - 86400000);
  const raw = readFileSync(join(f.state, "doctor.json"), "utf8");
  const cfg = structuredClone(DEFAULT_CONFIG);
  const { health, inventory } = await routingEvidence(f.repo, cfg, f.adapters);
  expect(health.codex.modelAuth?.[terra]).toEqual(verdict(7));
  expect(discoverChannels(cfg, f.adapters, health)).toEqual([]);
  expect(inventory.adapters[0].models.find(m => m.model === terra)?.blocked).toBe(true);
  expect(readFileSync(join(f.state, "doctor.json"), "utf8")).toBe(raw);
  expect(existsSync(f.dir)).toBe(false);
});

test("a repeated scan changes no file or probe age and reports cache-client versions separately from CLI versions", async () => {
  const f = setup(); f.list([old], now - 10000);
  await f.run("scan");
  const stats = () => readdirSync(f.dir).map(name => [name, statSync(join(f.dir, name)).ino]);
  const before = stats();
  await f.run("scan"); expect(stats()).toEqual(before);
  f.list([old, next], now, "1.2.4");
  f.h.version = "codex 1.1.0";
  stampDoctor(DEFAULT_CONFIG, f.adapters, { codex: f.h }, { codex: { ...f.h, version: "codex 1.0.0" } }, [], now);
  writeDoctor(f.repo, { codex: f.h });
  const plain = await f.run("scan");
  expect(plain).toContain("doctor 1.0.0 → 1.1.0 · cache client 1.2.3 → 1.2.4");
  expect(plain).toContain(`passed stale (${stamp(7)})`);
  expect(never).not.toHaveBeenCalled();
});

test("a scoped review recheck cannot readmit a missing sibling from the persisted positive", () => {
  const f = setup(); f.list([old, next]);
  const cfg = structuredClone(DEFAULT_CONFIG); cfg.tiers.codex.models[old] = "frontier";
  const { health } = inspectFleet(f.repo, cfg, f.adapters, { codex: f.h }, now);
  health.codex = recordReadmitVerdict(f.repo, health, `codex:${old}`, verdict());
  expect(discoverChannels(cfg, f.adapters, health, "review").map(c => c.model)).not.toContain(terra);
  expect(health.codex.modelAuth?.[terra]).toEqual(verdict(7));
});

test("Fleet attributes actual Astra launches between the daemon prelude and cleanup, not the last folder name", async () => {
  const f = setup(); f.list([old, next]);
  const write = (run: string, days: number, model: string) => {
    const dir = join(f.state, "runs", run); mkdirSync(dir, { recursive: true });
    const rows = [
      { event: "baseline-start", data: { baseRef: "fixture" } },
      { event: "driver-capability-absent", data: { capability: "fixture" } },
      { event: "run-start", data: { channels: [`codex:${old}`, `codex:${next}`] } },
      { event: "task-dispatch", taskId: "T1", data: { workerDispatchOrdinal: 0, attempt: 0, assignment: { adapter: "codex", model, channel: "sub", tier: "frontier" } } },
      { event: "worker-launch", taskId: "T1", data: { workerDispatchOrdinal: 0, attempt: 0, driver: "subprocess" } },
      { event: "run-end", data: { runId: run, done: ["T1"] } },
      { event: "worktree-removed", data: { task: "T1" } },
      { event: "worktree-removal-failed", data: { task: "T2" } },
    ];
    writeFileSync(join(dir, "journal.jsonl"), rows.map(r => JSON.stringify({ ts: stamp(days), ...r })).join("\n") + "\n");
  };
  const usage = async () => JSON.parse(await f.run("--json")).inventory.succession[0].usage;
  write("run-z", 3, next);
  write("run-history", 2, old);
  expect(await usage()).toBe("used in run-history (latest engagement, this checkout only)");
  write("run-a", 1, next);
  expect(await usage()).toBe("no worker use in run-a (latest engagement, this checkout only)");
  expect(await f.run("--plain")).toContain("no worker use in run-a (latest engagement, this checkout only)");
});

function precedence() {
  const f = setup();
  const cfg = structuredClone(DEFAULT_CONFIG); cfg.tiers.codex.models[old] = "frontier";
  const positive = new Date(now - 14 * 60_000).toISOString();
  const h: AuthHealth = { installed: true, authed: true, models: [], modelAuth: { [old]: { authed: true, probedAt: positive } } };
  const scope = [{ adapter: "codex", model: old }];
  stampDoctor(cfg, f.adapters, { codex: h }, null, scope, now);
  const inspect = (scan = false) => {
    const { health, inventory } = inspectFleet(f.repo, cfg, f.adapters, { codex: h }, now, scan);
    const row = inventory.adapters[0].models.find(m => m.model === old)!;
    const routed = discoverChannels(cfg, f.adapters, health).some(c => c.adapter === "codex" && c.model === old);
    return { row, routed, inventory };
  };
  return { ...f, h, cfg, inspect, positive };
}

test("a stale Codex omission cannot veto a newer fresh direct positive; Fleet names the actual listing refresh", async () => {
  const f = precedence();
  expect(f.inspect().routed).toBe(true);
  f.list([next], Date.parse(stamp(21)));
  writeDoctor(f.repo, { codex: f.h });
  const before = readFileSync(join(f.state, "doctor.json"), "utf8");
  expect(f.inspect()).toMatchObject({ routed: true, row: { available: "conflicting", blocked: false, auth: "passed", probeAge: "fresh", probedAt: f.positive } });
  const view = JSON.parse(await f.run("scan", "--json")).inventory;
  expect(view.adapters[0].models.find((m: { model: string }) => m.model === old).routableFor).toContain("worker");
  expect(view.next).toContain("/model");
  expect(view.probes).not.toContain(`codex:${old}`);
  expect(await f.run("sync")).toContain("tkr fleet scan");
  expect(await f.run("--plain")).toContain("stale listing");
  expect(readFileSync(join(f.state, "doctor.json"), "utf8")).toBe(before);
  expect(never).not.toHaveBeenCalled();
  f.list([next], now - 60_000); // a later successful omission wins
  expect(f.inspect(true)).toMatchObject({ routed: false, row: { available: "missing", blocked: true } });
  writeFileSync(f.file, "{");
  expect(f.inspect()).toMatchObject({ routed: false, row: { available: "unknown", blocked: true } });
});

test("equal, older, missing, malformed, future and inconclusive probes cannot override a Codex omission", () => {
  const f = precedence();
  const v = f.h.modelAuth![old];
  f.list([next], Date.parse(stamp(21)));
  for (const ts of [stamp(21), stamp(22), stamp(4), "", "bad", new Date(now + 1).toISOString()]) {
    v.probedAt = ts;
    expect(f.inspect(), ts).toMatchObject({ routed: false, row: { blocked: true } });
  }
  v.probedAt = f.positive;
  v.probeError = "EMFILE";
  expect(f.inspect().routed).toBe(false);
  delete v.probeError;
  f.list([next], Date.parse(f.positive));
  expect(f.inspect().routed).toBe(false);
  f.list([next], Date.parse(stamp(21)));
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "different");
  expect(f.inspect()).toMatchObject({ routed: false, row: { auth: "context-changed" } });
});

test("stale omission resolves no other exclusion and never admits an unconfigured path", () => {
  const f = precedence(); f.list([next], Date.parse(stamp(21)));
  expect(f.inspect().routed).toBe(true);
  const original = structuredClone(f.h);
  for (const patch of [
    { installed: false }, { authed: false }, { servable: [next] }, { modelsHidden: [old] },
    { modelRetirements: { [old]: { retiresAt: stamp(1) } } },
    { models: [terra], modelsDetectedAt: stamp(22) }, { modelAuth: {} },
  ]) {
    Object.assign(f.h, patch);
    expect(f.inspect().routed, JSON.stringify(patch)).toBe(false);
    for (const k of Object.keys(patch)) delete f.h[k as keyof AuthHealth];
    Object.assign(f.h, original);
  }
  f.cfg.routing.deny = { models: [`codex:${old}`] };
  expect(f.inspect().routed).toBe(false);
  f.cfg.routing.deny = {};
  delete f.cfg.tiers.codex.models[old];
  expect(f.inspect()).toMatchObject({ routed: false, row: { tier: null, blocked: true } });
});

test("only a reliable cache fetch time can lose precedence; explicit hidden evidence is not an omission", () => {
  const f = precedence();
  const listed = { slug: next, visibility: "list", upgrade: null };
  for (const fetched_at of [undefined, "invalid", new Date(now + 60_000).toISOString()]) {
    writeFileSync(f.file, JSON.stringify({ fetched_at, models: [listed] }));
    expect(f.inspect()).toMatchObject({ routed: false, row: { blocked: true } });
  }
  writeFileSync(f.file, JSON.stringify({ fetched_at: stamp(21), models: [listed, { slug: old, visibility: "hide" }] }));
  expect(f.inspect()).toMatchObject({ routed: false, row: { available: "hidden", blocked: true } });
  f.list([next], Date.parse(stamp(21)));
  expect(f.inspect().routed).toBe(true);
  vi.stubEnv("OPENAI_BASE_URL", "https://other.invalid");
  expect(f.inspect()).toMatchObject({ routed: false, row: { auth: "context-changed", blocked: true } });
});
