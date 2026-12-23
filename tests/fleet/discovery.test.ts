import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { allAdapters, discoverChannels } from "../../src/adapters/registry.js";
import { channelsFromConfig, INVENTORY_BLOCKS, type AuthHealth, type WorkerAdapter } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { inspectFleet, routingEvidence, stampDoctor } from "../../src/fleet/inventory.js";
import { probePreview } from "../../src/fleet/discovery-report.js";
import { buildFleetModel } from "../../src/fleet/model.js";
import { generation, inventoryText, inventoryView } from "../../src/fleet/succession.js";

const now = Date.parse("2026-12-17T12:00:00Z");
const at = (days = 0) => new Date(now - days * 86_400_000).toISOString();
let home: string;
const never = vi.fn(() => { throw new Error("must not run adapter"); });
function adapter(id: string): WorkerAdapter {
  return { id, vendor: "mixed", channels: cfg => channelsFromConfig(id, cfg), hardcodedFlags: { binary: id, flags: [] },
    probe: never, listModels: never, headlessCommand: never, interactiveCommand: never, invoke: never, parse: never,
    trustDialog: { kind: "none", reason: "synthetic" } } as WorkerAdapter;
}
function put(name: string, data: unknown, days = 1) {
  const path = join(home, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
  utimesSync(path, new Date(at(days)), new Date(at(days)));
  return path;
}
function view(adapters: WorkerAdapter[], health: Record<string, AuthHealth> | null = null, scan = false) {
  const evidence = inspectFleet(home, DEFAULT_CONFIG, adapters, health, now, scan);
  return inventoryView(evidence.inventory, buildFleetModel({ adapters, health: evidence.health, now, userText: "", repoText: "" }));
}
const listed = (models: string[], days = 0): AuthHealth => ({ installed: true, authed: true, modelListing: { status: "succeeded" }, modelsDetectedAt: at(days), models });
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "inventory-hints-"));
  vi.stubEnv("HOME", home); vi.stubEnv("PATH", home);
  for (const env of ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "FREEHAND_HOME", "TICKMARKR_FAKE_SCRIPT"]) vi.stubEnv(env, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true });
  expect(never).not.toHaveBeenCalled();
});

test("local metadata surfaces unscored exact selectors without listing, permission, execution or cross-checkout writes", async () => {
  const model = "gemini-3.10-flash", path = `google/${model}`, secret = "sk-fixture";
  put(".claude/stats-cache.json", { modelUsage: { "claude-sonnet-5-10": {}, [secret]: {} } });
  put(".cursor/cli-config.json", { model: { modelId: model, displayName: secret } });
  put(".cache/opencode/models.json", { google: { models: { [model]: { id: model, cost: secret }, bad: { id: "other" }, [secret]: {} } } });
  put(".local/state/opencode/model.json", { recent: [{ providerID: "google", modelID: model }], favorite: [{ providerID: secret, modelID: model }] });
  put(".pi/agent/settings.json", { defaultProvider: "google", defaultModel: model, enabledModels: ["google/*", "x/../bad", path, "bad\nmodel"] });
  put(".qwen/settings.json", { model: { name: "qwen3.6-coder" } });
  put(".freehand/config.json", { provider: "google", model, api_base: secret });
  const expected = { "claude-code": "claude-sonnet-5-10", "cursor-agent": model, opencode: path, pi: path, qwen: "qwen3.6-coder", freehand: path };
  const adapters = Object.keys(expected).map(adapter);
  const v = view(adapters);
  for (const row of v.adapters) {
    expect(row.models.filter(m => m.hints.length)).toEqual([expect.objectContaining({ model: expected[row.adapter as keyof typeof expected], available: "unknown",
      auth: "unprobed", qualification: "unknown", score: null, tier: null, lastListed: false, retirement: "unknown", routableFor: [] })]);
    expect(row.metadata.every(s => s.count === 1 && s.at === at(1))).toBe(true);
    expect(row.at).toBeUndefined();
  }
  expect(v.adapters[2].models.find(m => m.model === path)?.hints).toEqual(["opencode-catalog", "opencode-selection"]);
  expect(v.adapters.at(-1)?.roles).toEqual(["worker"]);
  expect(inventoryText(v, false)).toContain(path);
  expect(JSON.stringify(v)).not.toContain(secret);
  expect(v.probes).toEqual([]);
  expect((await routingEvidence(home, DEFAULT_CONFIG, adapters)).health).toEqual({});
  const dir = join(home, ".tickmarkr-fleet-v1");
  expect(existsSync(dir)).toBe(false);
  view(adapters, null, true);
  for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name), "utf8")).not.toMatch(/fixture|google|gemini|claude|qwen/);
});

test("shipped capabilities distinguish listing APIs, hints, role limits and the prior doctor fallback", () => {
  const adapters = allAdapters({ operatorPath: false });
  const rows = inspectFleet(home, DEFAULT_CONFIG, adapters, { omp: listed(["vendor/version-9.10"]), agy: listed(["unknown"], -1) }, now).inventory.adapters;
  expect(rows).toHaveLength(12);
  expect(rows.every(r => r.capabilities.doctorFallback && r.capabilities.scopedProbe)).toBe(true);
  expect(rows.filter(r => !r.capabilities.doctorListing).map(r => r.adapter).sort()).toEqual(["claude-code", "qwen"]);
  expect(rows.filter(r => r.capabilities.offlineListing).map(r => r.adapter).sort()).toEqual(["claude-code", "codex"]);
  expect(rows.find(r => r.adapter === "omp")).toMatchObject({ source: "doctor", at: at(), status: "listed", capabilities: { offlineHints: [] } });
  expect(rows.find(r => r.adapter === "agy")?.models.find(m => m.model === "unknown")).toMatchObject({ available: "unknown", lastListed: false });
});

test("a fresh catalog cannot undo an exclusion, renew a path, add a probe or claim a retirement", () => {
  const adapters = [adapter("opencode")], model = "zai-coding-plan/glm-5.2";
  const h: AuthHealth = { ...listed(["other/model"], 5), modelAuth: { [model]: { authed: true, probedAt: at(6) } } };
  const before = view(adapters, { opencode: h });
  put(".cache/opencode/models.json", { "zai-coding-plan": { models: { "glm-5.2": { retirement_at: at(2) }, "glm-5.3": {} } } }, 0);
  const after = view(adapters, { opencode: h });
  expect(after.probes).toEqual(before.probes);
  expect(after.adapters[0]).toMatchObject({ source: "doctor", at: at(5), age: "stale" });
  expect(after.adapters[0].models.find(m => m.model === model)).toMatchObject({ available: "missing", blocked: true, probedAt: at(6), probeAge: "stale", retirement: "unknown", routableFor: [] });
  expect(after.succession).toEqual([]);
  expect(h[INVENTORY_BLOCKS]).toBeUndefined();
  expect(h.models).toEqual(["other/model"]);
});

test("symlinks, malformed JSON, oversize files and relative homes cannot supply model data", () => {
  const adapters = [adapter("pi")], read = () => inspectFleet(home, DEFAULT_CONFIG, adapters, null, now).inventory.adapters[0].metadata[0];
  const path = put(".pi/agent/settings.json", { enabledModels: ["zai/glm-5.4"] }, -1);
  expect(read()).toMatchObject({ count: 1, age: "unknown" });
  writeFileSync(path, "{"); expect(read().count).toBe(0);
  writeFileSync(path, JSON.stringify({ enabledModels: ["zai/glm-5.4"], pad: "x".repeat(1_000_000) })); expect(read().count).toBe(0);
  rmSync(path); symlinkSync(put("other", { enabledModels: ["zai/glm-5.4"] }), path);
  expect(read().count).toBe(0);
  vi.stubEnv("PI_CODING_AGENT_DIR", "."); expect(read().count).toBe(0);
});

test("an infrastructure error carries a positive at its old time only until the account stamp changes", () => {
  const adapters = [adapter("pi")], model = "zai/glm-5.2", scope = [{ adapter: "pi", model }];
  const pi = { ...listed([model]), modelAuth: { [model]: { authed: true, probedAt: at(6) } } };
  stampDoctor(DEFAULT_CONFIG, adapters, { pi }, null, scope, now);
  const retry = () => {
    const h: AuthHealth = { ...listed([model]), modelAuth: { [model]: { authed: true, probedAt: at(), probeError: "EMFILE" } } };
    stampDoctor(DEFAULT_CONFIG, adapters, { pi: h }, { pi }, scope, now);
    return h;
  };
  expect(retry().modelAuth?.[model]).toMatchObject({ authed: true, probedAt: at(6) });
  put(".pi/agent/auth.json", {});
  expect(inspectFleet(home, DEFAULT_CONFIG, adapters, { pi }, now).inventory.adapters[0].status).toBe("context-changed");
  const failed = retry();
  expect(failed.modelAuth?.[model]?.authed).toBe(false);
  expect(discoverChannels(DEFAULT_CONFIG, adapters, { pi: failed })).toEqual([]);
});

test("only specific doctor failures suggest targeted retries and raw diagnostics never enter inventory", () => {
  const [quota, auth, other] = Object.keys(DEFAULT_CONFIG.tiers.pi.models), adapters = [adapter("pi")];
  const failure = (reason: string) => ({ authed: false, probedAt: at(), reason: `${reason} sk-fixture` });
  const pi: AuthHealth = { ...listed([quota, auth, other]), modelAuth: { [quota]: failure("HTTP 429"), [auth]: failure("status 401"), [other]: failure("429 tokens") } };
  const v = view(adapters, { pi });
  expect(v.adapters[0].models.map(m => m.recovery?.kind)).toEqual(["quota", "auth", undefined]);
  expect(inventoryText(v, true)).toContain(`tkr doctor --model 'pi:${quota}'`);
  expect(JSON.stringify(v)).not.toContain("fixture");
  const cfg = structuredClone(DEFAULT_CONFIG); cfg.routing.deny = { models: [`pi:${quota}`] };
  pi.modelAuth![auth].failure = "timeout";
  const models = inspectFleet(home, cfg, adapters, { pi }, now).inventory.adapters[0].models;
  expect(models[0].recovery?.probeCommand).toBeNull();
  expect(models[1].recovery).toBeUndefined();
});

test("only fresh complete provider notices report retirement", () => {
  const adapters = [adapter("codex")], slug = "gpt-6.2-astra";
  const row = { slug, visibility: "list", upgrade: { retirement_at: at(10), model: "gpt-6.3-astra" } };
  for (const data of [{ fetched_at: at(5), models: [row] }, { models: [row] }, { fetched_at: at(), models: [row, { ...row, visibility: "hide" }] }]) {
    put(".codex/models_cache.json", data);
    const v = view(adapters);
    expect(v.adapters[0].models.some(m => m.retirement === "provider-retired" || m.successor)).toBe(false);
  }
});

test.each([
  ["gpt-6.9-astra", "gpt-6.10-astra"], ["google/gemini-3.9-flash-lite", "google/gemini-3.10-flash-lite"],
  ["anthropic/claude-opus-4-9", "anthropic/claude-opus-4.10"], ["claude-4.9-sonnet", "claude-4.10-sonnet"],
  ["claude-fable-5-9", "claude-fable-5-10"], ["prime/z-ai/glm-5.9", "prime/z-ai/glm-5.10"],
  ["grok-4.9-fast", "grok-4.10-fast"], ["kimi-code/k3.9", "kimi-code/k3.10"], ["qwen3.9-coder", "qwen3.10-coder"],
])("%s precedes %s by numeric minor, not lexicographic or floating point order", (a, b) => {
  expect(generation(a)).toEqual({ family: generation(b)?.family, minor: 9 });
  expect(generation(b)?.minor).toBe(10);
});

test("no aliases, dates, efforts, preview, unknown suffixes, cross-provider, cross-variant or ambiguous ties", () => {
  for (const id of ["opus", "claude-opus-5", "claude-sonnet-4-5-20250929", "gpt-6.3-high", "gpt-6.3-sol-high", "gpt-6.3-latest", "gpt-6.03-sol",
    "gemini-3.10-pro-preview", "gemini-3.10-flash-high", "vendor//gpt-6.3", "gpt-6.1.2", "foo-6.9-sol"]) expect(generation(id), id).toBeUndefined();
  const models = ["a/claude-sonnet-5-2", "a/claude-sonnet-5.3", "a/claude-sonnet-5-3", "a/claude-opus-5-4", "b/claude-sonnet-5-4",
    "a/gemini-3.9-flash", "a/gemini-3.10-flash", "a/gemini-3.11-flash-lite", "a/gemini-3.12-pro", "a/gemini-4.1-flash"];
  const check = (days: number) => view([adapter("gateway")], { gateway: listed(models, days) }).succession;
  expect(check(0)).toEqual([expect.objectContaining({ from: "gateway:a/gemini-3.9-flash", to: "gateway:a/gemini-3.10-flash", available: "listed" })]);
  expect(check(6)[0].available).toBe("unknown");
  models.push("a/claude-sonnet-5-10");
  expect(check(0)[0]).toMatchObject({ from: "gateway:a/claude-sonnet-5-2", to: "gateway:a/claude-sonnet-5-10" });
});

test("a partial provider listing does not prove another provider missing; hints do not repair doctor access", () => {
  const id = "google/gemini-3.10-flash", adapters = [adapter("freehand")];
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.tiers.freehand = { vendor: "mixed", channel: "sub", models: { [id]: "mid" } };
  const freehand = { ...listed(["other/model"]), modelAuth: { [id]: { authed: true, probedAt: at() } } };
  put(".freehand/config.json", { provider: "google", model: "gemini-3.10-flash" });
  const { inventory, health } = inspectFleet(home, cfg, adapters, { freehand }, now);
  const row = inventory.adapters[0];
  expect(row.roles).toEqual(["worker"]);
  expect(row.models.find(m => m.model === id)).toMatchObject({ available: "unknown", retirement: "unknown", hints: ["freehand-preference"] });
  expect(discoverChannels(cfg, adapters, health)).toEqual([]);
});

test("a new metadata file cannot overwrite a failed listing's last good date or a preexisting veto", () => {
  const adapters = [adapter("pi")], model = "zai/glm-5.2";
  const pi: AuthHealth = { ...listed([model], 8), modelAuth: { [model]: { authed: true, probedAt: at(7) } } };
  stampDoctor(DEFAULT_CONFIG, adapters, { pi }, null, [{ adapter: "pi", model }], now);
  const failed: AuthHealth = { ...pi, models: [], modelListing: { status: "unavailable" }, [INVENTORY_BLOCKS]: new Set([model]) };
  stampDoctor(DEFAULT_CONFIG, adapters, { pi: failed }, { pi }, [], now);
  put(".pi/agent/settings.json", { enabledModels: [model, "zai/glm-5.4"] }, 0);
  const { inventory, health } = inspectFleet(home, DEFAULT_CONFIG, adapters, { pi: failed }, now, true);
  expect(inventory.adapters[0]).toMatchObject({ status: "failed", source: "doctor", at: at(8), age: "stale" });
  expect(inventory.adapters[0].models.find(m => m.model === model)).toMatchObject({ available: "unknown", lastListed: true, blocked: true, probedAt: at(7) });
  expect(discoverChannels(DEFAULT_CONFIG, adapters, health)).toEqual([]);
});

test("doctor suggestions preserve literal paths; no multiline commands", () => {
  expect(probePreview(["one:reader's", "two:model"]))
    .toBe("tkr doctor --model 'one:reader'\\''s' --model 'two:model'");
  expect(probePreview(["one:\nmodel"])).toBeNull();
});
