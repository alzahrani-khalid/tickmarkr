import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import { allAdapters, writeDoctor } from "../../src/adapters/registry.js";
import type { AuthHealth } from "../../src/adapters/types.js";
import { routeCommand } from "../../src/cli/commands/route.js";
import { loadConfigWithMode } from "../../src/config/config.js";
import { stampDoctor } from "../../src/fleet/inventory.js";
import { disposeBuiltCli, prepareBuiltCli } from "../helpers/built-cli.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

afterAll(disposeBuiltCli);
afterEach(() => vi.unstubAllEnvs());
const edit = "Fix rounding for negative values";
function fixture() {
  const home = makeTestTempDir("route-home-"), repo = makeTestTempDir("route-repo-");
  const dir = join(repo, ".tickmarkr"), config = join(dir, "config.yaml");
  mkdirSync(dir);
  for (const name of ["HOME", "CODEX_HOME", "XDG_CONFIG_HOME", "PATH"]) vi.stubEnv(name, home);
  for (const name of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"]) vi.stubEnv(name, undefined);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "offline");
  writeFileSync(join(home, "codex"), '#!/bin/sh\necho ran > "$HOME/launched"\nexit 1\n', { mode: 0o700 });
  const script = join(home, "fake.json");
  vi.stubEnv("TICKMARKR_FAKE_SCRIPT", script);
  writeFileSync(script, "{}");
  const configure = (map = "", deny = 'workers: { models: ["fake:fake-1", "fake:fake-2"] }') => writeFileSync(config, `tiers:
  fake: { vendor: fake-a, channel: sub, models: { fake-1: frontier, fake-2: frontier } }
  codex: { vendor: openai, channel: sub, models: { local-a: mid, local-b: frontier, local-c: cheap } }
judge: { adapter: fake, model: fake-1 }
consult: { adapter: fake, model: fake-1 }
routing:
  deny: { ${deny} }
  map: { ${map} }
`);
  configure();
  const adapters = allAdapters();
  const cache = (age = 0, checks = true) => {
    const probedAt = new Date(Date.now() - age).toISOString();
    const row = (models: string[]): AuthHealth => ({ installed: true, authed: true, models,
      modelAuth: Object.fromEntries(models.map(model => [model, { authed: true, probedAt }])) });
    const raw = { codex: row(["local-a", "local-b", "local-c"]), fake: row(checks ? ["fake-1", "fake-2"] : []) };
    stampDoctor(loadConfigWithMode(repo).cfg, adapters, raw, null, raw.codex.models!.map(model => ({ adapter: "codex", model })));
    writeDoctor(repo, raw);
  };
  const run = async (...args: string[]) => {
    const { out, code } = await routeCommand([...args, "--json"], repo, adapters);
    return { code, ...JSON.parse(out) };
  };
  return { home, repo, dir, cache, configure, run };
}

test("fresh evidence, stale clock, changed account and missing doctor data keep the workflow", async () => {
  const f = fixture();
  expect(await f.run(edit)).toMatchObject({ workflow: "edit-verify", code: 2, next: expect.stringContaining("fleet sync") });
  f.cache();
  expect(await f.run(edit)).toMatchObject({ code: 0, worker: { adapter: "codex", model: "local-a", tier: "mid", channel: "sub" },
    checks: { judge: "fake:fake-1", reviewer: "fake:fake-1" }, next: expect.stringContaining("--author") });
  expect(await f.run("Change one permission check")).toMatchObject({ workflow: "orchestrate", worker: { model: "local-b" } });
  f.cache(4 * 86_400_000);
  expect(await f.run(edit)).toMatchObject({ workflow: "edit-verify", status: "blocked" });
  f.cache();
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "different");
  expect(await f.run(edit)).toMatchObject({ workflow: "edit-verify", code: 2 });
});

test("direct requests need no invented reviewer; edits never downgrade", async () => {
  const f = fixture(); f.cache(0, false);
  expect(await f.run("Where is the parser?")).toMatchObject({ code: 0, worker: { model: "local-c" } });
  expect(await f.run("Explain distributed consistency")).toMatchObject({ code: 0, worker: { model: "local-b" } });
  expect(await f.run(edit)).toMatchObject({ code: 2, workflow: "edit-verify", blocker: expect.stringContaining("independent") });
});

test("exact pins, denied seats, closed pools and floors survive the preview", async () => {
  const f = fixture(); f.cache();
  const pin = (model: string) => `implement: { pin: { via: codex, model: ${model} } }`;
  f.configure(pin("local-b"));
  expect((await f.run(edit)).worker?.model).toBe("local-b");
  f.configure(pin("local-c"));
  expect((await f.run(edit)).code).toBe(2);
  f.configure(pin("local-b"), 'workers: { models: ["codex:local-b"] }');
  expect((await f.run(edit)).code).toBe(2);
  f.configure('implement: { pool: { mode: ordered, channels: ["codex:local-c"] } }');
  expect((await f.run(edit)).code).toBe(2);
  f.configure('implement: { pool: { mode: ordered, channels: ["codex:local-b"] } }');
  expect((await f.run(edit)).worker?.model).toBe("local-b");
});

test("API preview is explicit, not an implicit fallback", async () => {
  const f = fixture(); f.cache();
  f.configure('chore: { pin: { via: fake, model: fake-2 } }', "");
  expect((await f.run("Why is it red?")).code).toBe(2);
  expect(await f.run("Why is it red?", "--allow-paid")).toMatchObject({ code: 0, worker: { model: "fake-2", channel: "api" } });
});

test("built CLI: literal argv, repeated files, stdout JSON, no launches or writes even on refusal", () => {
  const entry = prepareBuiltCli();
  const f = fixture(); f.cache();
  const snapshot = () => [f.home, f.repo].flatMap(d => readdirSync(d, { recursive: true, withFileTypes: true }).map(e =>
    [e.name, e.isFile() && readFileSync(join(e.parentPath, e.name), "utf8")]));
  const before = snapshot();
  const run = (code: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, [entry, "route", "--json", ...args], { cwd: f.repo, encoding: "utf8", timeout: 15_000 });
    expect(result.stderr).toBe("");
    expect(result.status, result.stdout).toBe(code);
    return JSON.parse(result.stdout);
  };
  const request = 'Explain $(echo oops > ./bad) `codex` "$HOME"';
  expect(run(0, "--files", "foo bar", "--files", "x;codex", "--", request)).toMatchObject({ request, files: ["foo bar", "x;codex"], workflow: "direct" });
  expect(run(2, "Help").status).toBe("clarify");
  expect(run(0, "--committed")).not.toHaveProperty("worker");
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "another");
  expect(run(2, edit).status).toBe("blocked");
  expect(snapshot()).toEqual(before);
  expect(existsSync(join(f.home, "launched"))).toBe(false);
}, 300_000);

test("the Verify First recipe carries fixed scope as literal options, never proposed authorship", async () => {
  const f = fixture(); f.cache();
  const files = ["lib/price.ts", "--no-review", "b $(echo x).ts"];
  for (const request of [edit, "--committed"]) {
    const result = await f.run(request, ...files.flatMap(file => [`--files=${file}`]));
    expect(result.verification).toMatchObject({ command: "verify", required: ["--base", "--criteria", "--author"],
      scopeArgs: files.map(file => `--files=${file}`), author: expect.stringContaining("actual writer") });
    expect(JSON.stringify(result.verification)).not.toContain("codex:");
  }
  expect((await f.run(edit)).verification.required).toContain("--files");
  expect((await f.run(edit, "--files= ")).code).toBe(2);
  expect(await f.run("Explain the syntax")).not.toHaveProperty("verification");
  expect(await f.run("Fix the admin check")).not.toHaveProperty("verification");
  const text = (await routeCommand([edit, "--files", "a b.ts"], f.repo)).out;
  expect(text).toContain('Verify scope: ["a b.ts"]');
  expect(text).toContain("Use tkr verify on clean committed HEAD");
  expect(text).toContain("actual writer");
  expect(text).not.toContain("function verification");
});

test("recovery identifies stale or changed evidence without telling the user to use an unavailable seat", async () => {
  const f = fixture();
  expect((await f.run("Where is the entry point?")).next).not.toContain("selected model");
  f.cache(5 * 86_400_000);
  expect((await f.run(edit)).blocker).toMatch(/stale/i);
  f.cache(); vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "different");
  expect((await f.run(edit)).blocker).toMatch(/context changed/i);
});

test("standalone verification uses the implement floor even for a cheap tests worker", async () => {
  const f = fixture(); f.cache();
  const adapters = allAdapters();
  const fake = adapters.find(a => a.id === "fake")!;
  const channels = fake.channels.bind(fake);
  fake.channels = cfg => channels(cfg).map(c => ({ ...c, tier: "cheap" }));
  const decision = await routeCommand(["Add a test for rounding", "--json"], f.repo, adapters);
  expect(JSON.parse(decision.out)).toMatchObject({ workflow: "edit-verify", status: "blocked", blocker: expect.stringContaining("independent") });
});

test("built do: a fresh repo previews without writes, then checks the precise commit across processes", () => {
  const entry = prepareBuiltCli(), home = makeTestTempDir("route-do-home-");
  for (const k of ["HOME", "XDG_CONFIG_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "TMPDIR"]) vi.stubEnv(k, home);
  vi.stubEnv("TICKMARKR_FAKE_SCRIPT", undefined);
  vi.stubEnv("npm_config_offline", "true");
  const cwd = execFileSync("sh", [join(import.meta.dirname, "../../fixtures/verify-first/setup.sh")], { encoding: "utf8" }).trim();
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const check = (code: number, ...args: string[]) => {
    const p = spawnSync(process.execPath, [entry, "do", "--json", "--committed", "--author", "human", "--base", "main",
      "--files", "shipping.cjs", "--criteria", "criteria.txt", "--no-review", ...args], { cwd, encoding: "utf8", timeout: 90_000 });
    expect(p.status, p.stderr + p.stdout.slice(0, 400)).toBe(code);
    expect(p.stderr).not.toMatch(/capturing baseline|review-closure-pick/);
    return JSON.parse(p.stdout);
  };
  const bad = check(0);
  expect(bad).toMatchObject({ status: "preview", plan: { action: "verify", usesModelQuota: false } });
  expect(existsSync(join(cwd, ".tickmarkr"))).toBe(false);
  expect(check(2, "--confirm", bad.confirm)).toMatchObject({ status: "failed", verification: { green: false } });
  const stale = check(0);
  writeFileSync(join(cwd, "shipping.cjs"), "module.exports = total => total >= 50 ? 0 : 5\n");
  git("commit", "-qam", "Include the boundary");
  expect(check(2, "--confirm", stale.confirm).status).toBe("blocked");
  const good = check(0);
  const result = check(0, "--confirm", good.confirm);
  expect(result).toMatchObject({ status: "local-passed", verification: { green: true, head: git("rev-parse", "HEAD") } });
  expect(existsSync(result.verification.artifactPath)).toBe(true);
  expect(check(2, "--confirm", good.confirm).status).toBe("blocked");
  expect(git("status", "--porcelain")).toBe("");
  expect(git("branch", "--show-current")).toBe("feature");
  expect(existsSync(join(cwd, ".tickmarkr/doctor.json"))).toBe(false);
}, 300_000);
