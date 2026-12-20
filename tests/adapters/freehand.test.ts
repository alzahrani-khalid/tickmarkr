import { copyFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { SHIPPED_CLI_CATALOG } from "../../src/adapters/catalog.js";
import { freehand } from "../../src/adapters/freehand.js";
import { allAdapters } from "../../src/adapters/registry.js";
import { declaredPromptGlyphForAdapter, shq } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG, TickmarkrConfigSchema } from "../../src/config/config.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { validateGraph } from "../../src/graph/schema.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

const nonce = "freehand-fixture";
const trailer = `TICKMARKR_RESULT_${nonce} {"ok":true,"summary":"worker finished","deviations":[]}`;
const session = { type: "session", schema: 1, version: "0.1.5", id: "fixture", resumed: false };
const result = (status: string, summary = trailer) => ({ type: "result", status, summary, extra: true });
const stream = (...rows: unknown[]) => rows.map((row) => typeof row === "string" ? row : JSON.stringify(row)).join("\n") + "\n";

function setup() {
  const dir = makeTestTempDir("freehand-launch-");
  const binary = join(dir, "freehand");
  const argv = join(dir, "argv");
  const stdin = join(dir, "stdin");
  const probeLog = join(dir, "probe");
  const promptFile = join(dir, "prompt 'one'.md");
  const prompt = `Check the files.\n${trailer}\n`;
  copyFileSync(join(import.meta.dirname, "../fixtures/freehand/cli.sh"), binary);
  chmodSync(binary, 0o755);
  writeFileSync(promptFile, prompt);
  vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
  vi.stubEnv("FREEHAND_CAPTURE_ARGV", argv);
  vi.stubEnv("FREEHAND_CAPTURE_STDIN", stdin);
  vi.stubEnv("FREEHAND_PROBE_LOG", probeLog);
  vi.stubEnv("FREEHAND_HOME", dir);
  // The subprocess driver starts bash -lc, whose profile may reset PATH.
  // Reapply the fixture bin from the noninteractive startup file.
  const startup = join(dir, "bash-env");
  writeFileSync(startup, `export PATH=${shq(dir)}:"$PATH"\n`);
  vi.stubEnv("BASH_ENV", startup);
  return { dir, argv, stdin, probeLog, promptFile, prompt };
}

async function launch(cwd: string, command: string): Promise<string> {
  const driver = new SubprocessDriver();
  const slot = await driver.slot(cwd, "freehand-test");
  try {
    await driver.run(slot, `${command}\ncode=$?\nprintf 'fixture exited %s\\n' "$code"\nexit "$code"`);
    expect(await driver.waitOutput(slot, "fixture exited 0", 5000)).toBe(true);
    return driver.read(slot, 100);
  } finally {
    await driver.close(slot);
  }
}

const readArgs = (path: string) => readFileSync(path, "utf8").split("\0").slice(0, -1);

afterEach(() => vi.unstubAllEnvs());

test("test: the freehand launch names its provider and model and reads the prompt from stdin in a login shell", async () => {
  const { dir, argv, stdin, promptFile, prompt } = setup();
  const task = validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "Fixture", goal: "Work", shape: "implement", complexity: 3, acceptance: ["done"] }],
  }).tasks[0];
  const model = "anthropic/team/model' with $(literal)";
  const { command } = freehand.invoke(task, dir,
    { adapter: "freehand", model, channel: "api", tier: "mid", effort: "high" }, { promptFile });
  await launch(dir, command);
  expect(readArgs(argv)).toEqual([
    "--provider", "anthropic", "--model", "team/model' with $(literal)", "--effort", "high", "-p", "-", "--json",
  ]);
  expect(readFileSync(stdin, "utf8")).toBe(prompt);
  expect(freehand.headlessCommand(promptFile, model)).not.toContain("--effort");
  expect(freehand.interactiveCommand(promptFile, model)).toBeNull();
  expect(freehand.trustDialog.kind).toBe("none");
  for (const invalid of ["", "/model", "anthropic/"]) {
    expect(() => freehand.headlessCommand(promptFile, invalid)).toThrow(/<provider>\/<model>/);
  }
});

test("test: an openai-chat launch takes its address and key variable name from the FreeHand config and shows no key", async () => {
  const { dir, argv, promptFile } = setup();
  const freehandHome = join(dir, "FreeHand home");
  mkdirSync(freehandHome);
  vi.stubEnv("FREEHAND_HOME", freehandHome);
  const key = "fixture-key-value";
  const keyEnv = "FIXTURE_GATEWAY_KEY";
  vi.stubEnv(keyEnv, key);
  const configPath = join(freehandHome, "config.json");
  const apiBase = "https://gateway.example.invalid/v1";
  const settings = { provider: "openai-chat", model: "other-model", api_base: apiBase, api_key_env: keyEnv };
  const original = JSON.stringify(settings);
  writeFileSync(configPath, original);
  const model = "openai-chat/team/model";
  const command = freehand.headlessCommand(promptFile, model);
  expect(command).not.toContain(key);
  expect(await launch(dir, command)).not.toContain(key);
  expect(readArgs(argv)).toEqual([
    "--provider", "openai-chat", "--model", "team/model",
    "--api-base", apiBase, "--api-key-env", keyEnv, "-p", "-", "--json",
  ]);
  expect(readFileSync(configPath, "utf8")).toBe(original);

  for (const api_base of [`https://user:${key}@gateway.example.invalid/v1`, `${apiBase}?key=${key}`]) {
    writeFileSync(configPath, JSON.stringify({ ...settings, api_base }));
    expect(() => freehand.headlessCommand(promptFile, model)).toThrow(/^freehand api_base must be an HTTP/);
    expect(() => freehand.headlessCommand(promptFile, model)).not.toThrow(key);
  }
  writeFileSync(configPath, JSON.stringify({ ...settings, api_key_env: key }));
  expect(() => freehand.headlessCommand(promptFile, model)).toThrow(/variable name/);
});

test("test: the closed result table accepts only a finished run and fails every other ending", () => {
  for (const status of ["done", "replied"]) {
    const raw = stream(
      "\x1b[32mworker started\x1b[0m", "This folder is not trusted, so its AGENTS.md and project skills are left out.",
      { ...session, unknown: "field" }, result("error", "earlier result"),
      { type: "future-event", someField: true }, result(status), `TICKMARKR_EXIT_${nonce}:0`,
    );
    expect(freehand.parse(raw, nonce)).toEqual({ ok: true, summary: "worker finished", deviations: [], raw });
  }

  for (const status of ["context_full", "stopped_max_turns", "stopped_max_cost", "stopped_refusal", "error", "unknown"]) {
    const summary = `${status}\n${trailer}`;
    const raw = stream(session, result("done"), result(status, summary), `TICKMARKR_EXIT_${nonce}:0`);
    expect(freehand.parse(raw, nonce)).toMatchObject({ ok: false, summary });
  }

  expect(freehand.parse(stream(result("error", "No configured credentials")), nonce)).toMatchObject({
    ok: false, cause: "startup-failure", summary: "No configured credentials",
  });
  expect(freehand.parse(stream(result("done")), nonce)).toMatchObject({ ok: false, cause: "startup-failure" });
  for (const raw of [stream(session), stream({ ...session, schema: 2 }, result("done")), stream(session, { type: "result", status: "done" })]) {
    expect(freehand.parse(raw, nonce).ok).toBe(false);
  }
  expect(freehand.parse(stream(session, result("done", trailer.replace('"ok":true', '"ok":false'))), nonce))
    .toMatchObject({ ok: false, summary: "worker finished" });
});

test("test: a trailer quoted by a tool row or a torn stream never completes a task", () => {
  const tool = { type: "tool_end", name: "bash", result: stream(result("done"), trailer) };
  const text = { type: "text", delta: trailer };
  const noTrailer = result("done", "Reported without a trailer");
  const torn = JSON.stringify(result("done")).slice(0, -2);
  for (const raw of [
    stream(session, tool, text, trailer),
    stream(session, tool, text, trailer, noTrailer),
    stream(session, tool, torn),
    stream(session, result("done"), torn),
  ]) expect(freehand.parse(raw, nonce).ok).toBe(false);
  expect(freehand.parse(stream(session, tool, text, result("replied")), nonce).ok).toBe(true);
});

test("test: the token free probe reads signed in and signed out and never records the account", async () => {
  const { probeLog } = setup();
  for (const status of [0, 1]) {
    vi.stubEnv("FREEHAND_STATUS", String(status));
    await expect(freehand.probe()).resolves.toEqual({
      installed: true, authed: status === 0, models: [], version: "0.1.5", modelListing: { status: "unavailable" },
    });
  }
  expect(readFileSync(probeLog, "utf8")).toBe([
    "--version", "status", "--help",
    ...["openai-responses", "openai-chat", "anthropic", "copilot"].map((provider) => `models --provider ${provider}`),
    "",
  ].join("\n").repeat(2));
});

test("test: freehand is registered after qwen with an effort setting and no default channel", () => {
  const roster = allAdapters({ operatorPath: false });
  const qwen = roster.findIndex(({ id }) => id === "qwen");
  expect(qwen).toBeGreaterThanOrEqual(0);
  expect(roster[qwen + 1]).toBe(freehand);
  const entry = SHIPPED_CLI_CATALOG.find(({ id }) => id === "freehand");
  expect(entry).toMatchObject({ vendor: "mixed", binary: "freehand" });
  expect(declaredPromptGlyphForAdapter("freehand")).toBeDefined();
  expect(DEFAULT_CONFIG.tiers.freehand).toBeUndefined();
  expect(freehand.channels(DEFAULT_CONFIG)).toEqual([]);

  const model = "openai-responses/gpt-6.1-sol";
  const tier = { vendor: "openai", channel: "sub", models: { [model]: "mid" }, modelOverrides: { [model]: { effort: "high" } } };
  const cfg = TickmarkrConfigSchema.parse({ ...DEFAULT_CONFIG, tiers: { ...DEFAULT_CONFIG.tiers, freehand: tier } });
  expect(cfg.tiers.freehand.modelOverrides?.[model]?.effort).toBe("high");
  expect(freehand.channels(cfg)).toEqual([{ adapter: "freehand", model, vendor: "openai", channel: "sub", tier: "mid", effort: "high" }]);

  const schema = JSON.parse(readFileSync(new URL("../../schema/config.schema.json", import.meta.url), "utf8"));
  expect(schema.properties.tiers.properties.freehand.properties.modelOverrides.additionalProperties.properties.effort.enum)
    .toEqual(["low", "medium", "high"]);
});
