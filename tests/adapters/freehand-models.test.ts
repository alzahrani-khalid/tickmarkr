import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { stringify } from "yaml";
import type { CatalogReadResult } from "../../src/adapters/catalog-remote.js";
import { freehand } from "../../src/adapters/freehand.js";
import { discoverChannels, readDoctor } from "../../src/adapters/registry.js";
import { channelKey, shq, type AuthHealth, type BillingChannel } from "../../src/adapters/types.js";
import { doctor } from "../../src/cli/commands/doctor.js";
import { plan } from "../../src/cli/commands/plan.js";
import { DEFAULT_CONFIG, loadConfig, repoOverlayPath, TickmarkrConfigSchema } from "../../src/config/config.js";
import { pickReviewer } from "../../src/gates/review.js";
import { saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { resolveSeats } from "../../src/route/seat-resolver.js";
import { authedModels, makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const responses = "openai-responses/gpt-6.1-sol";
const anthropic = "anthropic/claude-sonnet-4-6";
const copilot = ["copilot/gpt-5.5", "copilot/claude-opus-4-6", "copilot/gemini-3-pro"];
const chat = ["openai-chat/gpt-5.5", "openai-chat/claude-sonnet-4-6", "openai-chat/google/gemini-3-pro"];

function tier(models: string[], modelOverrides: Record<string, { vendor?: string; channel?: "api" | "sub" }> = {}) {
  return { vendor: "mixed", channel: "sub", models: Object.fromEntries(models.map((model) => [model, "mid"])), modelOverrides };
}

function config(models: string[], overrides?: Parameters<typeof tier>[1]) {
  return TickmarkrConfigSchema.parse({
    ...DEFAULT_CONFIG,
    routing: { ...DEFAULT_CONFIG.routing, allowUnverifiedModels: true },
    tiers: { ...DEFAULT_CONFIG.tiers, freehand: tier(models, overrides) },
  });
}

function fixture() {
  const dir = makeTestTempDir("freehand-models-");
  const home = join(dir, "home");
  const lists = join(dir, "lists");
  const log = join(dir, "commands");
  const bin = join(dir, "freehand");
  const startup = join(dir, "bash-env");
  mkdirSync(home);
  mkdirSync(lists);
  copyFileSync(join(import.meta.dirname, "../fixtures/freehand/cli.sh"), bin);
  chmodSync(bin, 0o755);
  writeFileSync(startup, `export PATH=${shq(dir)}:"$PATH"\n`);
  vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
  vi.stubEnv("BASH_ENV", startup);
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  vi.stubEnv("FREEHAND_HOME", home);
  vi.stubEnv("FREEHAND_LISTS", lists);
  vi.stubEnv("FREEHAND_PROBE_LOG", log);
  vi.stubEnv("FREEHAND_PROVIDERS", undefined);
  vi.stubEnv("FREEHAND_STATUS", "0");
  vi.stubEnv("FREEHAND_CHATGPT", "0");
  const offer = (provider: string, ...rows: string[]) => writeFileSync(join(lists, provider), rows.join("\n") + "\n");
  const settings = (value: object) => writeFileSync(join(home, "config.json"), JSON.stringify(value));
  return { home, lists, log, offer, settings };
}

const roster = (channels: BillingChannel[]) =>
  Object.fromEntries(channels.map(({ model, vendor, channel }) => [model, [vendor, channel]]));

afterEach(() => vi.unstubAllEnvs());

test("test: the closed account table gives each FreeHand model its vendor and its billing", async () => {
  const f = fixture();
  const cfg = config([responses, anthropic, ...copilot, ...chat]);
  const expectRoster = async (expected: Record<string, [string, "sub" | "api"]>) => {
    const health = await freehand.probe();
    expect(health.models).toEqual(Object.keys(expected));
    expect(health.modelBilling).toEqual(Object.fromEntries(Object.entries(expected).map(([id, [, billing]]) => [id, billing])));
    expect(roster(discoverChannels(cfg, [freehand], { freehand: health }))).toEqual(expected);
  };

  f.offer("openai-responses", "gpt-6.1-sol  (GPT 6.1 Sol)");
  await expectRoster({ [responses]: ["openai", "sub"] });
  f.offer("anthropic", "claude-sonnet-4-6  (Claude Sonnet 4.6)");
  await expectRoster({ [responses]: ["openai", "sub"], [anthropic]: ["anthropic", "api"] });

  f.offer("copilot", "gpt-5.5", "claude-opus-4-6", "gemini-3-pro");
  const withCopilot: Record<string, [string, "sub" | "api"]> = {
    [responses]: ["openai", "sub"], [anthropic]: ["anthropic", "api"],
    [copilot[0]]: ["openai", "sub"], [copilot[1]]: ["anthropic", "sub"], [copilot[2]]: ["google", "sub"],
  };
  await expectRoster(withCopilot);

  f.offer("openai-chat", "gpt-5.5", "claude-sonnet-4-6", "google/gemini-3-pro");
  await expectRoster(withCopilot);
  f.settings({ provider: "openai-chat", api_base: "https://gateway.example.invalid/v1", api_key_env: "GATEWAY_KEY" });
  // Discovery follows help order, including Chat Completions before messages.
  const all = {
    [responses]: withCopilot[responses],
    [chat[0]]: ["openai", "api"], [chat[1]]: ["anthropic", "api"], [chat[2]]: ["google", "api"],
    ...Object.fromEntries(Object.entries(withCopilot).filter(([model]) => model !== responses)),
  } satisfies Record<string, [string, "sub" | "api"]>;
  await expectRoster(all);

  f.settings({ provider: "openai-responses", api_base: "https://azure.example.invalid/openai/v1", api_key_env: "AZURE_KEY" });
  const auth = JSON.stringify({ active: "sample", accounts: { sample: { access_token: "fixture-plan-token" } },
    api_keys: { AZURE_KEY: "fixture-azure-key" } });
  writeFileSync(join(f.home, "auth.json"), auth);
  vi.stubEnv("FREEHAND_EXPECT_ISOLATED_RESPONSES", "1");
  await expectRoster({ ...withCopilot, [responses]: ["openai", "api"] });
  expect(readFileSync(join(f.home, "auth.json"), "utf8")).toBe(auth);
  vi.stubEnv("FREEHAND_EXPECT_ISOLATED_RESPONSES", undefined);
  f.settings({ provider: "openai-responses", api_base: "https://api.openai.com/v1/" });
  await expectRoster(withCopilot);
  vi.stubEnv("FREEHAND_CHATGPT", "1"); // An API key still makes status succeed.
  await expectRoster({ ...withCopilot, [responses]: ["openai", "api"] });
});

test("test: an unknown provider or model family gets no channel until its vendor is declared and doctor and plan name it", async () => {
  const f = fixture();
  vi.stubEnv("FREEHAND_PROVIDERS", "openai-responses,copilot,other,bedrock");
  f.offer("openai-responses", "gpt-6.1-sol");
  f.offer("copilot", "unknown-family");
  f.offer("other", "gpt-x");
  f.offer("bedrock", "claude-opus-4-6");
  const unknown = ["other/gpt-x", "copilot/unknown-family", "gpt-bare", "bedrock/claude-opus-4-6"];
  const models = [responses, ...unknown];
  const repo = makeRepo({ "work.txt": "fixture\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1")],
  }));
  const configure = (overrides?: Parameters<typeof tier>[1]) =>
    writeFileSync(repoOverlayPath(repo), stringify({
      tiers: { freehand: tier(models, overrides) },
      routing: { allowUnverifiedModels: true },
    }));
  configure();
  const catalog: CatalogReadResult = {
    source: "cache", stale: false, catalog: {
      schemaVersion: 1, fetchedAt: new Date().toISOString(), modelsDev: {},
      artificialAnalysis: { data: [{
        slug: "gpt-6-1-sol", name: "GPT 6.1 Sol (fixture)", pricing: { price_1m_input_tokens: 2 },
        evaluations: { artificial_analysis_intelligence_index: 72 },
      }] },
    },
  };
  const options = { catalog, askedKey: { prompted: false, error: "fixture" } };
  const report = await doctor([], repo, [freehand], options);
  const health = readDoctor(repo)!;
  const preview = await plan([], repo, [freehand]);
  expect(health.freehand).toMatchObject({
    models: [responses, "copilot/unknown-family", "other/gpt-x", "bedrock/claude-opus-4-6"],
    modelBilling: { [responses]: "sub", "copilot/unknown-family": "sub" },
    modelFacts: { [responses]: { as: responses, priceIn: 2, score: 72, name: "GPT 6.1 Sol" } },
  });
  for (const model of unknown) {
    const lint = `freehand: ${model} has no declared vendor — set tiers.freehand.modelOverrides.${model}.vendor to open a channel`;
    expect(report).toContain(lint);
    expect(preview).toContain(lint);
  }
  const configured = loadConfig(repo);
  expect(discoverChannels(configured, [freehand], health)).toMatchObject([{ model: responses, vendor: "openai", score: 72 }]);
  expect(freehand.headlessCommand("prompt.txt", "gpt-bare")).toContain("freehand --provider 'openai-responses' --model 'gpt-bare'");

  configure({
    "other/gpt-x": { vendor: "custom", channel: "api" },
    "copilot/unknown-family": { vendor: "custom-family" },
    "gpt-bare": { vendor: "declared-bare" },
    "bedrock/claude-opus-4-6": { vendor: "anthropic" },
  });
  expect(roster(discoverChannels(loadConfig(repo), [freehand], health))).toEqual({
    [responses]: ["openai", "sub"], "other/gpt-x": ["custom", "api"], "copilot/unknown-family": ["custom-family", "sub"],
    "gpt-bare": ["declared-bare", "sub"], "bedrock/claude-opus-4-6": ["anthropic", "sub"],
  });
  const declaredPreview = await plan([], repo, [freehand]);
  expect(declaredPreview).not.toContain("has no declared vendor");
});

test("test: an openai model on FreeHand never gets an openai reviewer and a codex author never gets one on FreeHand", async () => {
  const f = fixture();
  f.offer("openai-responses", "gpt-6.1-sol");
  f.offer("copilot", "claude-opus-4-6", "gpt-5.5");
  const cfg = config([responses, copilot[1], copilot[0]]);
  const health = { freehand: await freehand.probe() };
  const seats = discoverChannels(cfg, [freehand], health, "worker");
  const author = seats.find(({ model }) => model === responses)!;
  const independent: BillingChannel = { adapter: "claude-code", model: "sonnet", vendor: "anthropic", channel: "sub", tier: "mid" };
  const anotherOpenai = seats.find(({ model }) => model === copilot[0])!;
  const codex: BillingChannel = { adapter: "codex", model: "gpt-6-astra", vendor: "openai", channel: "sub", tier: "mid" };
  const pool = [codex, ...seats, independent];
  for (const [worker, refused] of [[author, codex], [codex, anotherOpenai]]) {
    expect(pickReviewer(worker, pool, [], [channelKey(refused)])).toEqual(independent);
    const resolution = resolveSeats({
      role: "review", author: worker, pool, prefer: [channelKey(refused)],
      cfg, health, adapters: [freehand], authorChannels: pool,
    });
    expect(resolution.pick).toEqual(independent);
    expect(resolution.ranked).not.toContain(refused);
    expect(worker.vendor).toBe("openai");
    expect(refused.vendor).toBe("openai");
  }
});

test("test: a newly signed in provider and a new provider name are listed without a change and one failed listing hides only itself", async () => {
  const f = fixture();
  f.offer("openai-responses", "gpt-6.1-sol");
  expect((await freehand.probe()).models).toEqual([responses]);
  f.offer("anthropic", "claude-sonnet-4-6");
  f.offer("future-service", "google/gemini-3-pro");
  vi.stubEnv("FREEHAND_PROVIDERS", "openai-responses,openai-chat,anthropic,copilot,\n                 future-service");
  const second = await freehand.probe();
  expect(second.models).toEqual([responses, anthropic, "future-service/google/gemini-3-pro"]);

  rmSync(join(f.lists, "openai-responses"));
  const third = await freehand.probe();
  expect(third.models).toEqual([anthropic, "future-service/google/gemini-3-pro"]);
  expect(third.modelBilling).toEqual({ [anthropic]: "api" });
  expect(third.modelListing?.status).toBe("succeeded");
  expect(readFileSync(f.log, "utf8").match(/^models --provider future-service$/gm)).toHaveLength(2);
  expect(discoverChannels(config([responses]), [freehand], { freehand: third })).toEqual([]);
});

test("test: observed billing replaces the tier channel and a declared channel replaces both", () => {
  const old: AuthHealth = { installed: true, authed: true, models: [anthropic], modelAuth: authedModels([anthropic]) };
  const channels = (cfg: ReturnType<typeof config>, health: AuthHealth) => discoverChannels(cfg, [freehand], { freehand: health });
  const observed = { ...old, modelBilling: { [anthropic]: "api" as const } };
  expect(channels(config([anthropic]), old)).toMatchObject([{ model: anthropic, channel: "sub" }]);
  expect(channels(config([anthropic]), observed)).toMatchObject([{ model: anthropic, channel: "api" }]);
  expect(channels(config([anthropic], { [anthropic]: { channel: "sub", vendor: "declared" } }), observed))
    .toMatchObject([{ model: anthropic, channel: "sub", vendor: "declared" }]);
});

test("test: the tokens of a FreeHand run are read for its own worktree only and are absent when the store is unreadable", () => {
  const { home } = fixture();
  const worktree = makeTestTempDir("worktree-");
  const sibling = worktree + "-sibling";
  const since = 1_800_000_000_500;
  const call = (at: number, input: number, output: number, cached = 1, written = 1) =>
    ({ kind: "model_call", ts: at / 1000, input_tokens: input, output_tokens: output,
      cached_tokens: cached, cache_write_tokens: written, reasoning_tokens: 1, cost_usd: 20 });
  const session = (id: string, cwd: string, ...rows: object[]) => {
    const path = join(home, "sessions", id);
    mkdirSync(join(path, "log"), { recursive: true });
    writeFileSync(join(path, "session.json"), JSON.stringify({ id, cwd, project: realpathSync(worktree) }));
    writeFileSync(join(path, "log", "journal.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  };
  session("early", realpathSync(worktree), call(since - 1, 900, 800));
  session("own", realpathSync(worktree), call(since, 50, 10, 20, 5), call(since + 5, 40, 9, 10, 2),
    { ...call(since + 6, 900, 800), kind: "tool_call" });
  session("foreign", sibling, call(since + 20, 900, 800));
  expect(freehand.collectUsage!(worktree, since)).toEqual({ input: 53, output: 19, cacheRead: 30, cacheWrite: 7 });
  expect(freehand.collectUsage!(worktree, since + 1)).toEqual({ input: 28, output: 9, cacheRead: 10, cacheWrite: 2 });

  const sessions = join(home, "sessions");
  renameSync(sessions, join(home, "moved-sessions"));
  writeFileSync(sessions, "an unreadable session store");
  expect(freehand.collectUsage!(worktree, since)).toBeUndefined();
});
