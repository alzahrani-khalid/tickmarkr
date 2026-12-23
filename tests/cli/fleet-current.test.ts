import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { fleetCommand } from "../../src/cli/commands/fleet-screen.js";
import { loadConfig } from "../../src/config/config.js";
import { stampDoctor } from "../../src/fleet/inventory.js";
import type { AuthHealth } from "../../src/adapters/types.js";
import { fixture, opus, prior, now } from "../fleet/claude-world.js";

afterEach(() => vi.restoreAllMocks());
const guard = ["--require-current", "claude-code:opus"];
function setup(model = "opus", identity = opus, age = 1000) {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const f = fixture();
  const choices = `tiers:\n  claude-code:\n    models: { ${model}: frontier }\nconsult: { prefer: [claude-code:${model}] }\njudge: { adapter: claude-code, model: ${model} }\n`;
  writeFileSync(f.config, choices);
  const cfg = loadConfig(f.repo, { globalDir: f.home });
  const health: Record<string, AuthHealth> = { "claude-code": { installed: true, authed: true,
    modelAuth: { [model]: { authed: true, probedAt: new Date(now - age).toISOString(), identity } } } };
  stampDoctor(cfg, f.adapters, health, null, [{ adapter: "claude-code", model }], now);
  f.put(f.doctor, health);
  const call = (...args: string[]) => fleetCommand([...args, "--global-dir", f.home], f.repo, f.adapters);
  const pick = () => call("--pick", "consult", ...guard);
  return { ...f, health, pick, call };
}

test("a current family follows the account mapping, not a version string or the largest listed number", async () => {
  const f = setup();
  const before = readFileSync(f.config, "utf8");
  expect(JSON.parse(String(await f.pick()))).toMatchObject({ model: "opus", current: { identity: opus, defaultEffort: "medium" } });
  const future = "claude-opus-7-10";
  const cc = f.data.catalog.config;
  cc.models.push({ id: future, section: "main" });
  f.put(f.file, f.data);
  expect(JSON.parse(String(await f.pick())).current.identity).toBe(opus);
  cc.provider_alias_targets.opus.default = future;
  f.put(f.file, f.data);
  expect(await f.pick()).toMatchObject({ code: 1 });
  f.health["claude-code"].modelAuth!.opus.identity = future;
  f.put(f.doctor, f.health);
  expect(JSON.parse(String(await f.pick())).current.identity).toBe(future);
  expect(readFileSync(f.config, "utf8")).toBe(before);
  expect(f.calls()).toEqual([]);
  expect(f.never).not.toHaveBeenCalled();
});

test("an exact pick works, but a previous pin never becomes a current seat, including for a judge", async () => {
  const f = setup(opus);
  expect(JSON.parse(String(await f.pick()))).toMatchObject({ model: opus, current: { identity: opus } });
  expect(await f.call("--pick", "judge", ...guard)).toEqual({ out: "", code: 2 });
  expect(JSON.parse(String(await f.call("--pick", "judge", "--author", `claude-code:${opus}`, ...guard)))).toMatchObject({ role: "judge", current: { identity: opus }, judgeIndependent: false });
  f.data.catalog.config.provider_alias_targets.opus.default = prior;
  f.put(f.file, f.data);
  expect(await f.call("--pick", "judge", "--author", `claude-code:${opus}`, ...guard)).toMatchObject({ code: 1 });
  expect(await f.pick()).toMatchObject({ code: 1, out: expect.stringContaining("nothing changed") });
  expect(JSON.parse(String(await f.call("--pick", "consult")))).not.toHaveProperty("current");
});

test("no refresh or fallback on stale, disabled or missing catalog, changed user or excluded vendor", async () => {
  const f = setup();
  expect(await f.call("--pick", "consult", ...guard, "--exclude-vendor", "anthropic")).toMatchObject({ code: 1 });
  f.put(f.file, { ...f.data, staleAt: now });
  expect(await f.pick()).toMatchObject({ code: 1 });
  f.data.catalog.config.models[0].disabled = true;
  f.put(f.file, f.data);
  expect(await f.pick()).toMatchObject({ code: 1 });
  f.account(2);
  expect(await f.pick()).toMatchObject({ code: 1 });
  f.put(f.filename(2), { ...f.data, catalog: { ...f.data.catalog, config: { ...f.data.catalog.config, models: [{ id: opus, section: "main" }] } } });
  expect(await f.pick()).toMatchObject({ code: 1 });
  expect(f.calls()).toEqual([]);
});

test("a current alias needs its own dated, context-bound identity; flags cannot start a different command", async () => {
  const f = setup("opus", opus, 3_600_000);
  expect(await f.pick()).toMatchObject({ code: 1 });
  const verdict = f.health["claude-code"].modelAuth!.opus;
  verdict.probedAt = new Date(now).toISOString();
  delete verdict.identity;
  f.put(f.doctor, f.health);
  expect(await f.pick()).toMatchObject({ code: 1 });
  verdict.identity = opus;
  delete verdict.context;
  f.put(f.doctor, f.health);
  expect(await f.pick()).toMatchObject({ code: 1 });
  for (const args of [guard, ["--pick", "consult", ...guard, ...guard], ["--pick", "consult", "--require-current", "claude-code:opus-2"], ["sync", ...guard]]) {
    expect(await f.call(...args)).toMatchObject({ code: 1 });
  }
  expect(f.calls()).toEqual([]);
});

test("a future picker family and effort are display evidence, not a launch permission", async () => {
  const f = setup();
  const config = f.data.catalog.config;
  f.put(f.file, { ...f.data, catalog: { ...f.data.catalog, config: {
    ...config,
    models: [...config.models.map(m => m.id === opus ? { ...m, runtime: { default_effort: "adaptive", effort_levels: ["low", "adaptive"] } } : m),
      { id: "claude-exemplar-9-3", section: "main" }],
    provider_alias_targets: { ...config.provider_alias_targets,
      exemplar: { default: "claude-exemplar-9-3" }, impostor: { default: opus } },
  } } });
  expect(f.inspect().get("exemplar")?.advertised).toBe("claude-exemplar-9-3");
  expect(f.inspect().get("impostor")?.advertised).toBeUndefined();
  expect(JSON.parse(String(await f.pick())).current).toMatchObject({ identity: opus, defaultEffort: "adaptive", effortLevels: ["low", "adaptive"] });
  expect(await f.call("--pick", "consult", "--require-current", "claude-code:exemplar")).toMatchObject({ code: 1 });
  expect(f.calls()).toEqual([]);
});

test("conflicting identity or failed evidence cannot certify a current pick even with a positive bit", async () => {
  const f = setup();
  const h = f.health["claude-code"];
  h.modelIdentities = { opus: prior };
  f.put(f.doctor, f.health);
  expect(await f.pick()).toMatchObject({ code: 1 });
  delete h.modelIdentities;
  Object.assign(h.modelAuth!.opus, { failure: "provider unavailable" });
  f.put(f.doctor, f.health);
  expect(await f.pick()).toMatchObject({ code: 1 });
  expect(f.calls()).toEqual([]);
});
