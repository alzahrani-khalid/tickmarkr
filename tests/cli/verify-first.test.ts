import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import * as catalog from "../../src/adapters/catalog-remote.js";
import * as registry from "../../src/adapters/registry.js";
import { verify } from "../../src/cli/commands/verify.js";
import * as llm from "../../src/gates/llm.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

// Like verify-latch-witness: run the real CLI without coupling this suite to dist currency.
const ROOT = join(import.meta.dirname, "../..");
const entry = ["--import", pathToFileURL(join(ROOT, "node_modules/tsx/dist/loader.mjs")).href, join(ROOT, "src/cli/index.ts")];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function shipping() {
  const home = makeTestTempDir("shipping-home-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", home);
  vi.stubEnv("TICKMARKR_FAKE_SCRIPT", undefined);
  vi.stubEnv("npm_config_offline", "true");
  const cwd = execFileSync("sh", [join(ROOT, "fixtures/verify-first/setup.sh")], { encoding: "utf8" }).trim();
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const fix = () => writeFileSync(join(cwd, "shipping.cjs"), "module.exports = total => total >= 50 ? 0 : 5\n");
  const args = ["--base", "main", "--criteria", join(cwd, "criteria.txt"), "--files", "shipping.cjs", "--no-review"];
  const cli = (...extra: string[]) => spawnSync(process.execPath, [...entry, "verify", ...args, ...extra], { cwd, encoding: "utf8", timeout: 60_000 });
  return { cwd, home, args, git, fix, cli };
}

test("no health, remote catalog or model calls for command-only verification; mixed criteria and default review still seek seats", async () => {
  const { cwd, args } = shipping();
  const probe = vi.spyOn(registry, "probeAll").mockRejectedValue(new Error("probe sentinel"));
  const refresh = vi.spyOn(catalog, "refreshCatalogCommand").mockRejectedValue(new Error("catalog sentinel"));
  const model = vi.spyOn(llm, "runLlmDetailed").mockRejectedValue(new Error("model sentinel"));
  expect(existsSync(join(cwd, ".tickmarkr/doctor.json"))).toBe(false);
  const red = await verify(args, cwd);
  expect(red.code).toBe(2);
  expect(red.out).toContain("FAIL acceptance");
  expect(red.out).toContain("No result: test");
  expect(red.out).toContain("Next:");
  expect(probe).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  expect(model).not.toHaveBeenCalled();
  await expect(verify(args.slice(0, -1), cwd)).rejects.toThrow("probe sentinel");
  const mixed = join(makeTestTempDir("mixed-"), "criteria");
  writeFileSync(mixed, "command: true\njudge: is it correct?\n");
  await expect(verify(["--criteria", mixed, "--no-review"], cwd)).rejects.toThrow("probe sentinel");
  expect(probe).toHaveBeenCalledTimes(2);
}, 60_000);

test("CLI: passing 49/100 tests miss 50, then scope catches README, then the same in-scope fix passes", () => {
  const { cwd, git, fix, cli } = shipping();
  const check = (green: boolean) => {
    expect(git("status", "--porcelain")).toBe("");
    const r = cli("--json");
    expect(r.status, r.stderr).toBe(green ? 0 : 2);
    const doc = JSON.parse(r.stdout);
    const recipe = readFileSync(join(ROOT, "README.md"), "utf8").split("# CI: standalone\n")[1]!.split("```")[0];
    const ci = (input: string, code: number) => spawnSync("sh", ["-c", `
      tickmarkr() {
        [ "$*" = "verify --base main --criteria criteria.txt --files shipping.cjs --no-review --json" ] || return 3
        echo diagnostic >&2
        cat
        return ${code}
      }
      ${recipe}`], { cwd, input, encoding: "utf8" }).status;
    expect(ci(r.stdout, r.status!)).toBe(green ? 0 : 1);
    expect(ci(r.stdout, 0)).toBe(green ? 0 : 1);
    if (green) {
      expect(ci(r.stdout, 2)).toBe(1);
      for (const invalid of ["", "{", "{}", r.stdout + r.stdout]) expect(ci(invalid, 0)).toBe(1);
      for (const patch of [{ evidenceReceipt: undefined }, { meta: { skipped: true } }, { pass: "true" }]) {
        const corrupt = JSON.parse(r.stdout);
        Object.assign(corrupt.results.find((row: { gate: string }) => row.gate === "test"), patch);
        expect(ci(JSON.stringify(corrupt), 0)).toBe(1);
      }
    }
    expect(doc).toMatchObject({ green, mergeBase: git("rev-parse", "main"), head: git("rev-parse", "HEAD") });
    expect(JSON.parse(readFileSync(doc.artifactPath, "utf8")).gateRows).toEqual(doc.results);
    return doc.results;
  };
  expect(git("branch", "--show-current")).toBe("feature");
  expect(git("diff", "--name-only", "main")).toBe("shipping.cjs");
  expect(spawnSync("npm", ["test"], { cwd }).status).toBe(0);
  expect(check(false)).toContainEqual(expect.objectContaining({ gate: "acceptance", pass: false, details: expect.stringContaining("50 must ship free") }));
  fix();
  appendFileSync(join(cwd, "README.md"), "Extra note\n");
  git("commit", "-qam", "Fix plus unrelated note");
  expect(check(false)).toContainEqual(expect.objectContaining({ gate: "scope", pass: false, details: expect.stringContaining("README.md") }));
  git("restore", "--source=main", "README.md");
  git("commit", "-qam", "Remove note");
  expect(check(true)).toEqual(expect.arrayContaining(["evidence", "scope", "acceptance", "test"].map(gate => expect.objectContaining({ gate, pass: true }))));
}, 120_000);

test("human cold and warm verdicts fit one screen across both streams; verbose retains receipts and dirt refuses", () => {
  const { cwd, git, fix, cli } = shipping();
  fix();
  git("commit", "-qam", "Fix threshold");
  for (const source of ["ran", "reused"]) {
    const r = cli();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`verify GREEN — ${git("rev-parse", "main").slice(0, 12)}..${git("rev-parse", "HEAD").slice(0, 12)}`);
    expect(r.stdout).toContain(`PASS test (${source})`);
    expect(r.stdout).toContain("PASS acceptance (ran)");
    expect(r.stdout).toContain("SKIP build");
    expect(r.stdout).toContain("SKIP lint");
    expect(r.stdout).toContain("review (disabled)");
    expect(r.stdout).toContain("verify-results.json");
    const both = r.stdout + r.stderr;
    expect(both).not.toMatch(/receipt|identity:/);
    expect(Buffer.byteLength(both)).toBeLessThanOrEqual(1536);
    expect(both.trim().split("\n").length).toBeLessThanOrEqual(12);
  }
  const verbose = cli("--verbose");
  expect(verbose.status).toBe(0);
  expect(verbose.stderr).toContain("gate-reused-verdict");
  expect(verbose.stdout).toContain("reused verdict (identity:");
  appendFileSync(join(cwd, "README.md"), "dirty\n");
  const dirty = cli();
  expect(dirty.status).toBe(1);
  expect(dirty.stdout).toBe("");
  expect(dirty.stderr).toMatch(/dirty worktree[\s\S]*README.md[\s\S]*Commit or stash/);
}, 120_000);

test("a missing test command and absent criteria and scope receive no pass credit", async () => {
  const { cwd, git } = shipping();
  git("rm", "package.json");
  git("commit", "-qm", "Remove test command");
  const r = await verify(["--no-review"], cwd);
  expect(r.code).toBe(0);
  expect(r.out).toContain("SKIP test — no test command detected");
  expect(r.out).toContain("scope (no allowlist), acceptance (no criteria), review (disabled)");
  expect(r.out).not.toMatch(/PASS (test|scope|review|acceptance)/);
});

test("compact green keeps operator scope exceptions and an explicit no-test declaration visible", async () => {
  const { cwd, home, git, args } = shipping();
  mkdirSync(join(home, "tickmarkr"), { recursive: true });
  writeFileSync(join(home, "tickmarkr/config.yaml"), "scope:\n  allowDeviations: [package.json]\ngates:\n  noTests: true\n");
  git("rm", "package.json");
  git("commit", "-qm", "Remove test command");
  const r = await verify([...args, "--no-acceptance"], cwd);
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain("out-of-scope but operator-allowlisted:\npackage.json");
  expect(r.out).toContain("SKIP test — unconfigured proof");
  expect(r.out).toContain("acceptance (disabled)");
  expect(r.out).not.toContain("PASS test");
});
