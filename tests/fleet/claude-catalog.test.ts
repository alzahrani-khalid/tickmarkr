import { chmodSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { claudeCatalog } from "../../src/fleet/claude-catalog.js";
import { derive, initialScreen, press } from "../../src/fleet/screen.js";
import { start } from "../../src/fleet/simple.js";
import { indexInventory } from "../../src/fleet/workspace-inventory.js";
import { keysFrom, text } from "./drive.js";
import { fixture, key, now, opus, prior, sonnet } from "./claude-world.js";

test("current cc account only: primary, secondary, disabled, unknown and alias are different from verified access", () => {
  const f = fixture(), other = structuredClone(f.data);
  other.catalog.config.models[0].id = "claude-opus-5-10";
  f.put(f.filename(2), other);
  const { row, get, inventory } = f.inspect();
  expect(row.source).toBe("claude-catalog");
  expect(get(opus)).toMatchObject({ available: "listed", auth: "unprobed", tier: null, routableFor: [], score: null,
    picker: { section: "main", effort: "medium", maxInput: 100000 } });
  expect(get(prior)).toMatchObject({ available: "listed", picker: { section: "overflow" } });
  expect(get("claude-sonnet-4-6")).toMatchObject({ available: "hidden", blocked: true, retirement: "unknown" });
  expect(get("opus")).toMatchObject({ advertised: opus, available: "unknown" });
  expect(get(sonnet)?.picker?.restriction).toMatch(/Excluded.*sonnet/);
  expect(inventory.probes).not.toContain(key);
  expect(inventory.succession).toContainEqual(expect.objectContaining({ from: `claude-code:${prior}`, to: key, affected: expect.arrayContaining(["implement"]), protectedPins: expect.arrayContaining(["judge"]) }));
  expect(JSON.stringify(inventory)).not.toMatch(/do-not-render|00000000-0000|claude-opus-5-10/);
  f.account(2);
  expect(f.inspect().inventory.succession.some(e => e.to.endsWith("5-10"))).toBe(true);
  f.account(3);
  expect(claudeCatalog(now).status).toBe("unavailable");
  expect(f.calls()).toHaveLength(0);
});

test("stale, future, wrong surface, duplicate, unsafe and unreadable sources make no claims and never borrow another catalog", () => {
  const f = fixture();
  expect(claudeCatalog(f.data.staleAt)).toMatchObject({ status: "stale", reason: expect.stringContaining("/model") });
  expect(claudeCatalog(now - 3000).models.size).toBe(0);
  f.put(f.file, { ...f.data, version: 10 }); expect(claudeCatalog(now).models.size).toBe(0);
  f.put(f.file, { ...f.data, catalog: { ...f.data.catalog, surface: "other" } }); expect(claudeCatalog(now).models.size).toBe(0);
  const rows = f.data.catalog.config.models;
  rows.push(rows[0]); f.put(f.file, f.data); expect(claudeCatalog(now).models.size).toBe(0);
  rows.pop(); rows[1].id = "--help"; f.put(f.file, f.data); expect(claudeCatalog(now).models.size).toBe(0);
  rows[1].id = prior; f.put(f.file, f.data); chmodSync(f.file, 0o666); expect(claudeCatalog(now).models.size).toBe(0);
  chmodSync(f.file, 0o600); renameSync(f.file, f.file + ".copy"); symlinkSync(f.file + ".copy", f.file);
  expect(claudeCatalog(now).models.size).toBe(0);
});

test("provider-specific targets cannot stand in for a directly advertised version", () => {
  const f = fixture();
  vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
  expect(claudeCatalog(now).aliases.get("opus")).toBe(prior);
  expect(claudeCatalog(now).models.size).toBe(0);
  vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", undefined);
  writeFileSync(`${f.home}/settings.json`, JSON.stringify({ env: { ANTHROPIC_API_KEY: "fake-only" } }));
  expect(claudeCatalog(now).status).toBe("unavailable");
});

test("saved team survives context changes; two old checks collapse to one notice; a fresh alias listing cannot inherit a probe", () => {
  const f = fixture();
  const ok = { authed: true, probedAt: new Date(now - 1000).toISOString(), identity: prior };
  const h = { installed: true, authed: true, models: [], modelAuth: { opus: ok, [prior]: ok } };
  f.put(f.doctor, { "claude-code": h });
  expect(f.inspect().get("opus")).toMatchObject({ blocked: true, advertised: opus, aliasMoved: true });
  f.put(f.doctor, { "claude-code": { ...h, observation: { context: "earlier", at: ok.probedAt } } });
  const { src, inventory, get } = f.inspect(), st = { ...initialScreen(), simple: start() };
  expect(get(opus)).toMatchObject({ auth: "unprobed", available: "listed" });
  expect(indexInventory(derive(src, st).base!, inventory).Updates.filter(u => u.status === "Context changed")).toHaveLength(1);
  const view = text(src, st, 80, 20).join("\n");
  expect(view).toMatch(/Coding.*Opus 5.5.*Recheck/);
  expect(view).toMatch(/See new models.*Opus 5.6.*Sonnet 5.6/);
  const open = keysFrom(src, st, "enter", "enter");
  expect(text(src, open, 80, 20).join("\n")).toContain("Check access");
  expect(press(src, open, "enter").action).toMatchObject({ kind: "preview", request: { kind: "access", key } });
  const denied = keysFrom(src, st, "enter", "down", "enter");
  expect(text(src, denied, 80, 20).join("\n")).not.toContain("Check access");
  expect(f.calls()).toEqual([]);
});

test("a first generation is visible without claiming an upgrade, or retirement of an omitted prior version", () => {
  const f = fixture();
  f.data.catalog.config.models = f.data.catalog.config.models.filter(m => m.id !== prior);
  f.data.catalog.config.models.push({ id: "claude-haiku-9-1", section: "main" });
  f.put(f.file, f.data);
  const { src, get } = f.inspect();
  expect(get(prior)).toMatchObject({ available: "unknown", retirement: "unknown" });
  const st = { ...initialScreen(), simple: start("updates") };
  const list = text(src, st).join("\n");
  expect(list).toMatch(/Haiku 9.1.*Listed by Claude/);
  const firstGeneration = keysFrom(src, st, "down", "enter");
  expect(text(src, firstGeneration).join("\n")).toContain("claude-haiku-9-1");
  expect(press(src, firstGeneration, "enter").action).toMatchObject({ kind: "preview", request: { kind: "access", key: "claude-code:claude-haiku-9-1" } });
});

test("a worker-only exclusion is not a ban on the whole alias for all other roles", () => {
  const f = fixture();
  writeFileSync(f.config, f.overlay.replace("models: [claude-code:sonnet]", "workers: { models: [claude-code:sonnet] }"));
  expect(f.inspect().get(sonnet)?.picker?.restriction).toContain("Excluded");
  expect(f.inspect().get("sonnet")?.blocked).toBe(false);
});

test("preflight explains a listed, unconfigured version, but does not authorize a doctor call", async () => {
  const { doctorProbePreflight, probeScope } = await import("../../src/cli/commands/doctor.js");
  const f = fixture(), {src} = f.inspect();
  const cfg = derive(src, initialScreen()).base!.cfg;
  const data = { ...f.data, fetchedAt: Date.now() - 1000, staleAt: Date.now() + 300_000 };
  f.put(f.file, data);
  const show = (k: string) => doctorProbePreflight(f.repo, cfg, f.adapters, { model: [k] });
  expect(show(key)).toMatch(/0 models[\s\S]*press c/);
  expect(show(`claude-code:${sonnet}`)).toMatch(/Excluded by claude-code:sonnet/);
  expect(() => probeScope(cfg, { model: [key] })).toThrow(/unknown configured model/);
  expect(f.calls()).toEqual([]);
});
