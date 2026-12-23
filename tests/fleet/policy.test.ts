import { fleetAction } from "../../src/cli/commands/fleet-actions.js";
import { loadFleetSource } from "../../src/fleet/load.js";
import { doCommand } from "../../src/cli/commands/do.js";
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { codex } from "../../src/adapters/codex.js";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { readDoctor, writeDoctor } from "../../src/adapters/registry.js";
import { channelsFromConfig, channelKey, shq, type AuthHealth } from "../../src/adapters/types.js";
import { fleetCommand } from "../../src/cli/commands/fleet-screen.js";
import { routeCommand } from "../../src/cli/commands/route.js";
import { plan } from "../../src/cli/commands/plan.js";
import { loadConfigWithMode } from "../../src/config/config.js";
import { admitFleet } from "../../src/fleet/admission.js";
import { inspectFleet, stampDoctor } from "../../src/fleet/inventory.js";
import { buildFleetModel } from "../../src/fleet/model.js";
import { freshFleet, propose, resolveTeam } from "../../src/fleet/policy.js";
import { revisions } from "../../src/fleet/policy-store.js";
import { recommend } from "../../src/fleet/recommend.js";
import { loadGraph } from "../../src/graph/graph.js";
import { nextChannel, route } from "../../src/route/router.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal, type JournalEvent } from "../../src/run/journal.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const old = "gpt-6.2-astra", next = "gpt-6.3-astra", anchor = `codex:${old}`, target = `codex:${next}`;
const strategy = (updates = "assisted") => ["balanced", "--latest", anchor, "--updates", updates];
function fixture(pin = false, map = "") {
  const home = makeTestTempDir("policy-home-"), now = Date.now();
  for (const name of ["HOME", "CODEX_HOME", "XDG_CONFIG_HOME"]) vi.stubEnv(name, home);
  for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"]) vi.stubEnv(name, undefined);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "synthetic");
  const { repo, fake, scriptPath } = setupRepo([T("T1", pin ? { routingHints: { pin: { via: "codex", model: old } } } : {})], {
    tasks: { T1: [{ shell: `echo ok > change.txt && ${COMMIT} changed`, result: { ok: true, summary: "done" } }] },
  }, `tiers:
  fake: { vendor: fake-a, channel: sub, models: { fake-1: frontier } }
  codex: { vendor: openai, channel: sub, models: { ${old}: frontier, ${next}: frontier } }
routing:
  deny: { workers: { models: ["fake:fake-1"] } }
${map}`);
  const worker = new FakeAdapter(scriptPath);
  worker.id = "codex"; worker.vendor = codex.vendor;
  worker.channels = cfg => channelsFromConfig("codex", cfg);
  Object.assign(worker, { hardcodedFlags: codex.hardcodedFlags, headlessCommand: codex.headlessCommand });
  const adapters = [worker, fake];
  vi.stubEnv("PATH", `${home}:${process.env.PATH}`);
  // Even if a regression tried to execute the vendor binary, the executable
  // on this synthetic PATH is a small independent answerer. Worker is fake.
  writeFileSync(join(home, "codex"), `#!/bin/sh\nexec ${shq(process.execPath)} "$HOME/reply.cjs"\n`, { mode: 0o700 });
  writeFileSync(join(home, "reply.cjs"), `const s=require('node:fs').readFileSync(0,'utf8'), long=s.includes('longest nonempty');
console.log(JSON.stringify([/"([a-f0-9]{32})"/.exec(s)[1],[s.includes('strictly greater')?'<=':'<',1,0],['-',-1,long?'first':'last',long?'max':'min']]));`);
  const config = join(repo, ".tickmarkr", "config.yaml");
  const write = (models = [old, next]) => {
    const probedAt = new Date(now).toISOString();
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ fetched_at: probedAt, models: models.map(slug => ({ slug, visibility: "list", upgrade: null })) }));
    const row = (models: string[]): AuthHealth => ({ installed: true, authed: true, models, modelAuth: Object.fromEntries(models.map(id => [id, { authed: true, probedAt }])) });
    const raw = { codex: row(models), fake: row(["fake-1"]) };
    stampDoctor(loadConfigWithMode(repo).cfg, adapters, raw, null, models.map(model => ({ adapter: "codex", model })), now);
    writeDoctor(repo, raw);
  };
  write();
  const run = (...args: string[]) => fleetCommand(args, repo, adapters, { now });
  const json = async (...args: string[]) => {
    const r = await run("policy", ...args, "--json");
    if (typeof r !== "string") throw new Error(r.out);
    return JSON.parse(r);
  };
  const save = async (...args: string[]) => {
    const { token } = await json(...args);
    expect(token).toMatch(/^[a-f0-9]{16}$/);
    return json(...args, "--confirm", token);
  };
  const data = () => {
    const resolved = loadConfigWithMode(repo);
    const { inventory, health } = inspectFleet(repo, resolved.cfg, adapters, readDoctor(repo), now);
    const fleet = buildFleetModel({ userText: "", repoText: "", adapters, health, now }, resolved);
    const tasks = loadGraph(repo).tasks;
    return { resolved, fleet, health, inventory, tasks };
  };
  const start = (resume?: JournalEvent[]) => {
    const { resolved, health, inventory, tasks } = data();
    const view = admitFleet(repo, resolved, adapters, health, inventory, tasks, resume);
    const pick = (exclude: string[] = []) => route(tasks[0], resolved.cfg, view.pools.worker, undefined, undefined, new Set(exclude)).assignment;
    return { ...view, pick, fallback: () => nextChannel(pick(), tasks[0], resolved.cfg, view.pools.worker, [channelKey(pick())]) };
  };
  const qualify = async () => {
    const r = await run("qualify", "--auto", "--budget", "1", "--json");
    const q = JSON.parse(typeof r === "string" ? r : r.out);
    expect(q.launches).toBe(1);
    expect(q.results[0]).toMatchObject({ key: target, status: "passed" });
  };
  return { repo, adapters, config, now, run, json, save, start, write, qualify, data, dir: join(home, ".tickmarkr-policy-v1") };
}
const events = (snapshot?: unknown): JournalEvent[] => [{ ts: new Date().toISOString(), event: "run-start", data: { adaptiveFleet: snapshot } }];

test("a listing is not a promotion: assisted approval, standby, rollback, history, disable and frozen admission", async () => {
  const f = fixture(), args = strategy();
  expect(await f.json()).toEqual({ active: false });
  const first = await f.json(...args);
  expect(first.lines[0].order).toEqual([anchor]);
  expect(existsSync(f.dir)).toBe(false);
  expect((await f.save(...args)).saved).toBe(true);
  const assigned = f.start();
  expect(assigned.pick().model).toBe(old);
  await f.qualify();
  const view = await f.json();
  expect(view.lines[0].order).toEqual([anchor]);
  expect(view.suggested[0]).toContain(target);
  expect(await f.run("policy", ...args, "--confirm", first.token)).toMatchObject({ code: 1 });
  expect((await f.save(...args)).lines[0].order).toEqual([target, anchor]);
  const current = f.start();
  expect(current.pick().model).toBe(next);
  expect(current.pick([target]).model).toBe(old);
  expect(current.fallback()?.model).toBe(old);
  expect(f.start(events(assigned.snapshot)).pick().model).toBe(old);
  expect((await f.json("history"))).toHaveLength(2);
  await f.save("rollback");
  expect(f.start().pick().model).toBe(old);
  await f.save("disable");
  expect(f.start().snapshot).toBeUndefined();
  expect(f.start(events(current.snapshot)).pick().model).toBe(next);
  expect(() => f.start(events({ ...current.snapshot, checksum: "0".repeat(64) }))).toThrow(/malformed/);
});

test("automatic adoption in CLI, production plan and daemon, with no qualification calls at dispatch", async () => {
  const f = fixture();
  await f.save(...strategy("automatic"));
  const before = f.start().snapshot;
  await f.qualify();
  expect(f.start().pick().model).toBe(next);
  expect(f.start(events(before)).pick().model).toBe(old);
  const preview = await plan([], f.repo, f.adapters);
  expect(preview).toContain("Adaptive fleet:");
  expect(preview).toContain(target);
  const runId = "run-fleet-automatic";
  const summary = await runDaemon(f.repo, { runId, adapters: f.adapters });
  const rows = Journal.open(f.repo, runId).read();
  expect(rows.find(e => e.event === "run-start")?.data.adaptiveFleet).toMatchObject({ team: { lines: [{ id: "T1", order: [target, anchor] }] } });
  expect(rows.find(e => e.event === "task-dispatch")?.data.assignment).toMatchObject({ adapter: "codex", model: next });
  expect(summary.done).toEqual(["T1"]);
  // A later policy cannot change a real resumed engagement.
  await f.save("disable");
  const resumed = await runDaemon(f.repo, { runId, adapters: f.adapters, resume: true });
  expect(resumed.done).toEqual(["T1"]);
  const after = Journal.open(f.repo, runId).read();
  expect(after.find(e => e.event === "run-resume")?.data.adaptiveFleet).toEqual(rows.find(e => e.event === "run-start")?.data.adaptiveFleet);
  f.write([old]);
  expect(f.start(rows).pick().model).toBe(old);
}, 60_000);

test("manual stays exact; no silent widening of legacy, denied, context-changed or corrupted admission", async () => {
  const f = fixture();
  await f.save(...strategy("manual"));
  await f.qualify();
  expect((await f.json()).suggested).toEqual([]);
  expect(f.start().pick().model).toBe(old);
  expect(f.start(events()).snapshot).toBeUndefined();
  const saved = f.start().snapshot;
  const text = readFileSync(f.config, "utf8");
  writeFileSync(f.config, text.replace('"fake:fake-1"', `"fake:fake-1", "${anchor}"`));
  expect(() => f.start(events(saved)).pick()).toThrow();
  expect(() => f.start()).toThrow(/eligible/);
  writeFileSync(f.config, text);
  vi.stubEnv("OPENAI_API_KEY", "fake-context-change");
  expect(() => f.start(events(saved)).pick()).toThrow();
  appendFileSync(join(f.dir, readdirSync(f.dir)[0]), "corrupt");
  expect(() => revisions(f.repo)).toThrow(/restore/);
  expect(() => f.start()).toThrow(/restore/);
});

test("automatic promotion never displaces an explicit pin or enables a different provider, role, cost or lower tier", async () => {
  const f = fixture(true);
  await f.qualify();
  await f.save(...strategy("automatic"));
  expect(f.start().pick().model).toBe(old);
  expect(f.start().fallback()).toBeNull();
  const { fleet, inventory, tasks } = f.data();
  const eligible = freshFleet(fleet, inventory, false);
  const p = propose(eligible, { updates: "automatic", preference: "quality", paid: false }, [anchor], new Set());
  const c = eligible.pools.worker.find(c => c.model === next)!;
  for (const change of [{ vendor: "other" }, { channel: "api" as const }, { tier: "mid" as const }]) {
    const changed = { ...eligible, pools: { ...eligible.pools, worker: [{ ...c, ...change }] } };
    const result = resolveTeam(changed, inventory, p, new Set([target]), tasks);
    expect(result.promotions[0].primary).toBe(anchor);
    expect(result.issues.length).toBeGreaterThan(0);
  }
});

test("comparable local evidence breaks ties only between already eligible workers; sparse data stays neutral", () => {
  const { fleet, inventory, tasks } = fixture().data();
  const draw = (partial: boolean) => recommend(fleet, inventory, "balanced", false, tasks,
    (_task, c) => c.model === next ? 1 : partial ? undefined : -1).lines[0];
  const unranked = recommend(fleet, inventory, "balanced", false, tasks).lines[0];
  expect(draw(true).primary?.worker).toBe(unranked.primary?.worker);
  expect(draw(false).primary?.worker).toBe(target);
});

test("approved upgrade ranks only inside the declared pool; an unavailable primary still falls back", async () => {
  const f = fixture(false, `  map: { implement: { pool: { mode: ordered, channels: ["${anchor}", "${target}"] } } }`);
  await f.qualify();
  const view = await f.save(...strategy("automatic"));
  expect(view.lines[0].order).toEqual([target, anchor]);
  const admitted = f.start();
  expect(admitted.pick().model).toBe(next);
  expect(admitted.pick([target]).model).toBe(old);
  writeFileSync(f.config, readFileSync(f.config, "utf8").replace(`, "${target}"`, ""));
  expect(f.start().pick().model).toBe(old);
  expect(f.start(events(admitted.snapshot)).pick().model).toBe(old);
});

test("an unstamped probe or a billing override cannot buy subscription-only approval", async () => {
  const f = fixture();
  const raw = readDoctor(f.repo)!;
  delete raw.codex.modelAuth![old].context;
  writeDoctor(f.repo, raw);
  expect((await f.json("balanced")).lines[0].order).not.toContain(anchor);
  vi.stubEnv("OPENAI_BASE_URL", "https://example.invalid/v1");
  f.write();
  expect(await f.run("policy", "balanced")).toMatchObject({ code: 1 });
  expect((await f.json("balanced", "--allow-paid")).lines[0].order).toContain(anchor);
});

test("Fleet text and JSON show only a current worker receipt, never approval or a sibling pass", async () => {
  const f = fixture();
  const inventory = async () => {
    const result = await f.run("sync", "--json");
    if (typeof result !== "string") throw new Error(result.out);
    return JSON.parse(result).inventory;
  };
  const models = (view: Awaited<ReturnType<typeof inventory>>) => view.adapters.find((a: { adapter: string }) => a.adapter === "codex").models;
  const before = await inventory();
  await f.qualify();
  const after = await inventory();
  expect(models(after)).toEqual(models(before).map((m: { model: string }) => m.model === next ? { ...m, qualification: "worker-passed" } : m));
  expect(after.succession[0].action).toContain("not a routing grant");
  expect(await f.run("scan")).toContain("worker challenge passed (not a grant)");
  expect(await f.json()).toEqual({ active: false });
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "other");
  expect(models(await inventory())).not.toContainEqual(expect.objectContaining({ qualification: "worker-passed" }));
});


test("a fresh doctor and challenge under a different Codex account do not inherit a family approval", async () => {
  const f = fixture();
  await f.save(...strategy("automatic"));
  vi.stubEnv("CODEX_ACCOUNT_ID", "replacement-account");
  f.write();
  await f.qualify();
  expect(() => f.start()).toThrow(/eligible/);
  await f.save(...strategy("automatic"));
  expect(f.start().pick().model).toBe(next);
});


test("route uses the approved Astra successor and standby for direct and verified work without expanding a paid preview", async () => {
  const f = fixture();
  await f.save(...strategy("automatic"));
  const pick = async (request: string) => JSON.parse((await routeCommand([request, "--json", "--allow-paid"], f.repo, f.adapters)).out);
  expect((await pick("Explain the parser")).worker.model).toBe(old);
  await f.qualify();
  expect((await pick("Explain the parser")).worker.model).toBe(next);
  expect((await pick("Fix rounding")).worker.model).toBe(next);
  f.write([old]);
  expect((await pick("Fix rounding")).worker.model).toBe(old);
  const raw = readDoctor(f.repo)!;
  raw.codex.modelBilling = { [old]: "api" };
  writeDoctor(f.repo, raw);
  expect((await pick("Explain the parser")).status).toBe("blocked");
});

test("everyday Astra previews follow approval, not listings or challenge alone, and recover without probes", async () => {
  const f = fixture();
  appendFileSync(join(f.repo, ".git", "info", "exclude"), "\n.tickmarkr/\n");
  const pick = async (...extra: string[]) => JSON.parse((await doCommand(["Explain the parser", "--json", ...extra], f.repo, f.adapters)).out);
  const raw = readDoctor(f.repo)!;
  delete raw.codex.modelAuth![next]; writeDoctor(f.repo, raw);
  await f.save(...strategy());
  expect((await pick()).plan.worker.model).toBe(old);
  f.write();
  expect((await pick()).plan.selection).toContain(`${target}: no current worker qualification`);
  const before = await pick();
  await f.qualify();
  expect((await pick()).plan).toMatchObject({ worker: { model: old }, selection: expect.stringContaining("qualified but not family primary") });
  await f.save(...strategy());
  expect((await pick("--confirm", before.confirm)).status).toBe("blocked");
  const primary = await pick();
  expect(primary.plan).toMatchObject({ worker: { model: next }, selection: expect.stringContaining(`standby ${anchor}`) });
  f.write([old]);
  expect((await pick("--confirm", primary.confirm)).status).toBe("blocked");
  expect((await pick()).plan.worker.model).toBe(old);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "other");
  expect((await pick()).reason).toMatch(/context changed.*fleet sync/);
});

test("terminal setup, single worker upgrade and history use the actual admission order without widening non-worker grants", async () => {
  const f = fixture(), ctx = () => ({ repo: f.repo, adapters: f.adapters, now: f.now, src: loadFleetSource(f.repo, { adapters: f.adapters, now: f.now }) });
  const setup = { kind: "setup", preference: "balanced" } as const;
  const upgrade = { kind: "upgrade", from: anchor, to: target } as const;
  f.write([old]);
  const first = await fleetAction(ctx(), setup);
  expect(first.approval).toBeDefined();
  expect(revisions(f.repo)).toEqual([]);
  expect((await fleetAction(ctx(), setup, first.approval)).title).toBe("Team policy saved");
  const saved = await fleetAction(ctx(), setup);
  expect(saved.title).toBe("Saved team");
  expect(saved.approval).toBeUndefined();
  const prior = revisions(f.repo)[0].policy!, frozen = f.start().snapshot;
  expect(f.start().pick().model).toBe(old);
  expect((await fleetAction(ctx(), upgrade)).approval).toBeUndefined();
  f.write();
  expect((await fleetAction(ctx(), upgrade)).approval).toBeUndefined();
  await f.qualify();
  const approval = (await fleetAction(ctx(), upgrade)).approval;
  expect(approval).toBeDefined();
  expect(f.start().pick().model).toBe(old);
  expect((await fleetAction({ ...ctx(), now: f.now + 300_000 }, upgrade, approval)).blocked).toBe(true);
  expect((await fleetAction(ctx(), { ...upgrade, to: anchor })).blocked).toBe(true);
  const config = readFileSync(f.config, "utf8");
  appendFileSync(f.config, "\n# changed after preview\n");
  expect((await fleetAction(ctx(), upgrade, approval)).blocked).toBe(true);
  writeFileSync(f.config, config);
  expect(revisions(f.repo)).toHaveLength(1);
  expect((await fleetAction(ctx(), upgrade, approval)).title).toBe("Team policy saved");
  expect((await fleetAction(ctx(), upgrade, approval)).blocked).toBe(true);
  expect(revisions(f.repo)).toHaveLength(2);
  const policy = revisions(f.repo)[1].policy!;
  for (const role of ["judge", "review", "consult"] as const) expect(policy.roster[role]).toEqual(prior.roster[role]);
  expect(f.start().pick().model).toBe(next);
  expect(f.start().fallback()?.model).toBe(old);
  expect(f.start(events(frozen)).pick().model).toBe(old);
  await f.save("rollback");
  expect(f.start().pick().model).toBe(old);
});

test("a first terminal worker promotion names every new role and refuses to grant that successor any other role", async () => {
  const f = fixture(), ctx = () => ({ repo: f.repo, adapters: f.adapters, now: f.now, src: loadFleetSource(f.repo, { adapters: f.adapters, now: f.now }) });
  await f.qualify();
  const q = { kind: "upgrade", from: anchor, to: target } as const;
  const r = await fleetAction(ctx(), q);
  expect(r.approval).toBeDefined();
  expect(r.body).toContain(`+ worker ${target} (sub)`);
  expect(r.body.join("\n")).not.toMatch(/\+ (review|judge|consult) codex:gpt-6\.3-astra/);
  expect((await fleetAction(ctx(), q, r.approval)).title).toBe("Team policy saved");
  expect(f.start().pick().model).toBe(next);
  const other = fixture();
  await other.save(...strategy("automatic"));
  const otherCtx = { repo: other.repo, adapters: other.adapters, now: other.now, src: loadFleetSource(other.repo, { adapters: other.adapters, now: other.now }) };
  expect((await fleetAction(otherCtx, q)).blocked).toBe(true);
  await other.save("balanced", "--allow-paid");
  expect((await fleetAction(otherCtx, { kind: "setup", preference: "quality" })).blocked).toBe(true);
});
