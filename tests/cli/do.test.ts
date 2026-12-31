import * as inventory from "../../src/fleet/inventory.js";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { codex } from "../../src/adapters/codex.js";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { writeDoctor } from "../../src/adapters/registry.js";
import { shq, type AuthHealth, type WorkerAdapter } from "../../src/adapters/types.js";
import { routeCommand } from "../../src/cli/commands/route.js";
import { doCommand } from "../../src/cli/commands/do.js";
import { checkPaths, replacements } from "../../src/cli/do-git.js";
import { boundAdapters } from "../../src/cli/do-model.js";
import { loadConfigWithMode } from "../../src/config/config.js";
import { stampDoctor } from "../../src/fleet/inventory.js";
import { SCOPE_EXAMPLE } from "../../src/plan/prompt.js";
import { acquireRunLock, releaseRunLock } from "../../src/run/lock.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const edit = ["Fix rounding for negative values", "--files", "round.cjs", "--criteria", "criteria.txt"];
const direct = ["Where is rounding implemented?"];
const committed = ["--committed", "--base", "main", "--author", "human", "--files", "round.cjs", "--criteria", "criteria.txt"];
const replace = { file: "round.cjs", before: "Math.floor", after: "Math.trunc" };
const answer = { answer: "See round.cjs." };
const acceptance = `command: node -e "require('node:assert/strict').equal(require('./round.cjs')(-1.7),-1)"\n`;

function fixture(withFleet = true, evidence: object = {}) {
  const home = realpathSync(makeTestTempDir("do-offline-")), repo = join(home, "repo ' $example");
  for (const k of ["HOME", "XDG_CONFIG_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) vi.stubEnv(k, home);
  for (const k of ["CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_KEY", "TICKMARKR_FAKE_SCRIPT"]) vi.stubEnv(k, undefined);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "offline");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const write = (file: string, text: string) => writeFileSync(join(repo, file), text);
  git("init", "-q", "-b", "main"); git("config", "user.name", "Offline"); git("config", "user.email", "offline@example.invalid");
  git("config", "commit.gpgsign", "false");
  write(".gitignore", ".tickmarkr/\n"); write("round.cjs", "module.exports = n => Math.floor(n)\n");
  write("README.md", "Roudning\n"); write("criteria.txt", acceptance);
  write("package.json", JSON.stringify({ scripts: { test: "test -s round.cjs" } }));
  git("add", "."); git("commit", "-qm", "base");
  const head = git("rev-parse", "HEAD"), dir = join(repo, ".tickmarkr"), script = join(home, "responses.json");
  writeFileSync(script, JSON.stringify({ tasks: {}, judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "Uses truncation", ...evidence }] }, review: { approve: true, issues: [] } }));
  const worker = new FakeAdapter(script), checker = new FakeAdapter(script);
  Object.assign(worker, { id: "codex", vendor: codex.vendor, channels: codex.channels, hardcodedFlags: codex.hardcodedFlags });
  const adapters: WorkerAdapter[] = [worker, checker];
  const reply = vi.fn((_prompt: string): object => answer);
  const launch = vi.spyOn(worker, "headlessCommand").mockImplementation(path => {
    const prompt = readFileSync(path, "utf8"), nonce = /"nonce":"([a-f0-9]{32})"/.exec(prompt)![1];
    return `printf '%s' ${shq(JSON.stringify({ nonce, ...reply(prompt) }))}`;
  });
  const review = vi.spyOn(checker, "headlessCommand");
  const row = (model: string): AuthHealth => ({ installed: true, authed: true, models: [model],
    modelAuth: { [model]: { authed: true, probedAt: new Date().toISOString() } } });
  if (withFleet) {
    mkdirSync(dir);
    vi.stubEnv("PATH", `${home}:${process.env.PATH}`);
    writeFileSync(join(home, "codex"), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    write(".tickmarkr/config.yaml", `tiers:
  fake: { vendor: fake-a, channel: sub, models: { fake-1: frontier } }
  codex: { vendor: openai, channel: sub, models: { exact: frontier } }
judge: { adapter: fake, model: fake-1 }
consult: { adapter: fake, model: fake-1 }
review: { prefer: ["fake:fake-1"] }
routing:
  map: { spec: { pin: { via: codex, model: exact } } }
  deny: { workers: { models: ["fake:fake-1"] } }
`);
    const raw = { fake: row("fake-1"), codex: row("exact") };
    stampDoctor(loadConfigWithMode(repo).cfg, adapters, raw, null, [{ adapter: "codex", model: "exact" }]);
    writeDoctor(repo, raw);
  }
  const run = async (...args: string[]) => {
    const r = await doCommand([...args, "--json"], repo, withFleet ? adapters : undefined);
    return { code: r.code, ...JSON.parse(r.out) };
  };
  const preview = async (args: string[]) => {
    const result = await run(...args);
    expect(result, result.reason).toMatchObject({ status: "preview", code: 0, confirm: expect.any(String) });
    return result.confirm as string;
  };
  const execute = async (args: string[]) => run(...args, "--confirm", await preview(args));
  const untouched = () => {
    expect(git("rev-parse", "HEAD")).toBe(head); expect(git("status", "--porcelain")).toBe("");
    expect(git("worktree", "list", "--porcelain").split("worktree ")).toHaveLength(2);
    expect(existsSync(join(dir, "graph.json"))).toBe(false);
  };
  return { home, repo, dir, head, git, run, write, launch, reply, checker, review, preview, execute, untouched, adapters, script };
}

test("preview, refusal, stale account and concurrent run never submit a request", async () => {
  const f = fixture();
  const prior = readdirSync(f.dir);
  const token = await f.preview(direct);
  expect((await f.run(...direct, "--preview", "--confirm", token)).code).toBe(2);
  expect((await f.run("Explain pricing", "--confirm", token)).code).toBe(2);
  for (const args of [["Improve it"], [edit[0]], [...edit, "--no-review"], [...direct, "--yes"], ["--committed"], [...edit, "--files", "../other"]]) {
    expect((await f.run(...args)).status).toBe("blocked");
  }
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "another");
  expect((await f.run(...direct, "--confirm", token)).code).toBe(2);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "offline");
  expect(readdirSync(f.dir)).toEqual(prior);
  acquireRunLock(f.repo, "other");
  try { expect((await f.run(...direct, "--confirm", token)).code).toBe(2); }
  finally { releaseRunLock(f.repo); }
  expect(f.launch).not.toHaveBeenCalled(); expect(f.review).not.toHaveBeenCalled(); f.untouched();
});

test("no model is asked for work that a test command that never ends could not check (v3.1.3)", async () => {
  const f = fixture();
  f.write("package.json", JSON.stringify({ scripts: { test: "jest --watch" } })); f.git("commit", "-qam", "watch");
  expect(await f.run(...edit)).toMatchObject({ status: "blocked", reason: expect.stringContaining("the test command waits for changes and never ends by itself (jest --watch)") });
  expect(f.launch).not.toHaveBeenCalled(); expect(f.review).not.toHaveBeenCalled();
});

test("execution narrows an ordered pool, never widens a pin or changes advisory routing", async () => {
  const f = fixture();
  // Keep this fixture's CLI identity and cached health, but no executable read
  // profile. The second member is the only supported test transport.
  f.adapters[0] = { ...codex, headlessCommand: f.launch };
  const config = readFileSync(join(f.dir, "config.yaml"), "utf8").split("routing:")[0];
  const order = (entry: string) => f.write(".tickmarkr/config.yaml", config + `routing:\n  map: { chore: { ${entry} } }\n`);
  order('pool: { mode: ordered, channels: ["codex:exact", "fake:fake-1"] }');
  const advice = await routeCommand([...direct, "--json"], f.repo, f.adapters);
  expect(JSON.parse(advice.out)).toMatchObject({ worker: { adapter: "codex", model: "exact" } });
  const preview = await f.run(...direct);
  expect(preview, preview.reason).toMatchObject({ status: "preview", plan: { worker: { adapter: "fake", model: "fake-1" } } });
  expect(preview.plan.selection).toContain("No restricted read profile for codex:exact");
  order('pin: { via: codex, model: exact }');
  expect(await f.run(...direct, "--confirm", preview.confirm)).toMatchObject({ status: "blocked", reason: expect.stringContaining("restricted read profile") });
  expect((await f.run(...direct)).status).toBe("blocked");
  expect(f.launch).not.toHaveBeenCalled(); expect(f.review).not.toHaveBeenCalled(); f.untouched();
});

test("all missing approval inputs are named up front; a local oracle doesn't need a judge", async () => {
  const f = fixture();
  expect((await f.run(edit[0])).reason).toMatch(/edit-verify.*--files.*--criteria/);
  expect((await f.run("--committed")).reason).toMatch(/--base.*--author.*--files.*--criteria/);
  const config = readFileSync(join(f.dir, "config.yaml"), "utf8");
  f.write(".tickmarkr/config.yaml", config.replace("deny: { workers:", 'deny: { judge: { models: ["fake:fake-1", "codex:exact"] }, workers:'));
  const local = await f.run(...edit);
  expect(local, local.reason).toMatchObject({ status: "preview", plan: { checks: { reviewer: "fake:fake-1" } } });
  expect(local.plan.checks.judge).toBeUndefined();
  const path = join(f.home, "judge.txt");
  writeFileSync(path, "judge: handles negative values\n");
  expect((await f.run(...edit.slice(0, -1), path)).status).toBe("blocked");
  expect(f.launch).not.toHaveBeenCalled(); expect(f.review).not.toHaveBeenCalled(); f.untouched();
});

test("direct answer uses one selected model, passes metacharacters as data and consumes approval once", async () => {
  const f = fixture(), args = ['Explain $(touch "$HOME/unwanted") and `whoami`'];
  const token = await f.preview(args);
  const r = await f.run(...args, "--confirm", token);
  expect(r, r.reason).toMatchObject({ ...answer, status: "answered", plan: { worker: { model: "exact" } } });
  expect((await f.run(...args, "--confirm", token)).code).toBe(2);
  expect(f.launch).toHaveBeenCalledTimes(1); expect(f.launch.mock.calls[0][1]).toBe("exact");
  expect(existsSync(join(f.home, "unwanted"))).toBe(false); f.untouched();
}, 30_000);

test("no real model, unbound gate, wrong nonce, scope expansion or model summary can authorize an edit", async () => {
  const f = fixture();
  const wrapped = boundAdapters([f.checker], { reviewer: "fake:fake-1" }, () => {});
  expect(() => wrapped[0].headlessCommand("no", "fake-1")).toThrow(/outside/);
  for (const reply of [{ ...answer, nonce: "old" }, { ok: true }, { changes: [{ ...replace, file: "README.md" }] }, { changes: [], verified: true }]) {
    f.reply.mockReturnValue(reply);
    expect((await f.execute(edit)).status).toBe("failed");
  }
  expect(f.review).not.toHaveBeenCalled(); expect(f.git("branch", "--list", "tickmarkr/do-*")).toBe(""); f.untouched();
}, 45_000);

test("bounded edit verifies its own commit with the real author and an independent review; red stays reviewable", async () => {
  const f = fixture();
  f.reply.mockReturnValueOnce({ changes: [{ ...replace, after: "Math.round" }] }).mockReturnValue({ changes: [replace] });
  const red = await f.execute(edit);
  expect(red, red.reason).toMatchObject({ code: 2, status: "failed", verification: { green: false }, proposal: { branch: expect.stringMatching(/^tickmarkr\/do-/) } });
  // Acceptance and review start concurrently; a behavioral red is not a review veto.
  expect(red.verification.results).toContainEqual(expect.objectContaining({ gate: "acceptance", pass: false }));
  f.review.mockClear();
  const green = await f.execute(edit);
  expect(green, green.reason).toMatchObject({ code: 0, status: "verified", plan: { author: "codex:exact", checks: { reviewer: "fake:fake-1" } }, verification: { green: true } });
  expect(green.verification.head).toBe(f.git("rev-parse", green.proposal.branch));
  expect(green.verification.base).toBe(f.head); expect(green.proposal.branch).not.toBe(red.proposal.branch);
  expect(f.git("show", `${green.proposal.branch}:round.cjs`)).toContain("Math.trunc");
  expect(f.review).toHaveBeenCalledTimes(1); f.untouched();
  f.git("switch", "-q", green.proposal.branch);
  expect(await f.run(...committed, "--no-review")).toMatchObject({ status: "blocked", reason: expect.stringContaining("producer") });
  const attributed = await f.run(...committed.map(t => t === "human" ? "codex:exact" : t));
  expect(attributed).toMatchObject({ status: "preview", plan: { author: "codex:exact", usesModelQuota: true } });
}, 60_000);

test("worker and reviewer use the approved environment, not a login profile or shell startup overrides", async () => {
  const f = fixture();
  const profile = join(f.home, ".bash_profile");
  writeFileSync(profile, "export DO_CHANGED_CONTEXT=changed\n");
  vi.stubEnv("BASH_ENV", profile);
  vi.stubEnv("DO_CHANGED_CONTEXT", undefined);
  const unchanged = 'test -z "$DO_CHANGED_CONTEXT" || exit 12; ';
  const launch = f.launch.getMockImplementation()!;
  f.launch.mockImplementation(path => unchanged + launch(path));
  const review = FakeAdapter.prototype.headlessCommand.bind(f.checker);
  f.review.mockImplementation((path, model) => unchanged + review(path, model));
  f.reply.mockReturnValue({ changes: [replace] });
  const r = await f.execute(edit);
  expect(r, r.reason).toMatchObject({ status: "verified" });
  expect(f.launch).toHaveBeenCalledTimes(1); expect(f.review).toHaveBeenCalledTimes(1); f.untouched();
}, 30_000);

test("a semantic criterion requires a real judge as well as the review; changed criteria need a new preview", async () => {
  const f = fixture(), path = join(f.home, "outside.txt"), args = [...edit.slice(0, -1), path];
  writeFileSync(path, acceptance); const token = await f.preview(args);
  appendFileSync(path, "judge: Rounding uses Math.trunc\n");
  expect((await f.run(...args, "--confirm", token)).code).toBe(2); expect(f.launch).not.toHaveBeenCalled();
  f.reply.mockReturnValue({ changes: [replace] });
  const r = await f.execute(args);
  expect(r, r.reason ?? JSON.stringify(r.verification?.results?.filter((g: {gate: string}) => g.gate === "acceptance"))).toMatchObject({ status: "verified", plan: { checks: { judge: "fake:fake-1" } } });
  expect(f.review).toHaveBeenCalledTimes(2); f.untouched();
}, 60_000);

test("a passing judge claim without a hunk citation is not evidence", async () => {
  const f = fixture(true, { evidence: [] });
  const path = join(f.home, "outside.txt");
  writeFileSync(path, "judge: Rounding uses Math.trunc\n");
  f.reply.mockReturnValue({ changes: [replace] });
  const r = await f.execute([...edit.slice(0, -1), path]);
  expect(r).toMatchObject({ status: "failed", verification: { green: false } });
  expect(r.verification.results).toContainEqual(expect.objectContaining({ gate: "acceptance", pass: false }));
  f.untouched();
}, 60_000);

test("editorial proposal receives no green; consequential request produces a validated draft but never executes it", async () => {
  const f = fixture();
  f.reply.mockReturnValue({ changes: [{ file: "README.md", before: "Roudning", after: "Rounding" }] });
  const prose = await f.execute(["Fix a typo in README", "--files", "README.md"]);
  expect(prose, prose.reason).toMatchObject({ status: "proposed", proposal: { changed: ["README.md"] } });
  expect(prose.verification).toBeUndefined();
  f.reply.mockReturnValue({ draft: SCOPE_EXAMPLE });
  const draft = await f.execute(["Change the authorization check"]);
  expect(draft, draft.reason).toMatchObject({ status: "drafted", tasks: 2 });
  f.reply.mockReturnValue({ draft: "not a spec" });
  expect((await f.execute(["Migrate the database"])).code).toBe(2);
  expect(f.review).not.toHaveBeenCalled(); f.untouched();
}, 45_000);

test("committed human work can run local criteria with no doctor; an omitted review is not review proof", async () => {
  const f = fixture(false);
  f.git("switch", "-qc", "feature"); f.write("round.cjs", "module.exports = Math.trunc\n"); f.git("commit", "-qam", "fix");
  expect((await f.run(...committed)).code).toBe(2);
  const args = [...committed, "--no-review"];
  expect((await f.run(...args, "--author", "codex:exact")).code).toBe(2);
  expect(existsSync(f.dir)).toBe(false);
  const r = await f.execute(args);
  expect(r, r.reason).toMatchObject({ code: 0, status: "local-passed", verification: { green: true }, plan: { reviewOmitted: true } });
  expect(r.plan.worker).toBeUndefined(); expect(f.launch).not.toHaveBeenCalled(); expect(f.review).not.toHaveBeenCalled();
  expect(existsSync(join(f.dir, "doctor.json"))).toBe(false);
}, 30_000);

test("committed work names the actual agent; its own vendor cannot fill review", async () => {
  const f = fixture(); f.git("switch", "-qc", "feature"); f.write("round.cjs", "module.exports = Math.trunc\n"); f.git("commit", "-qam", "fix");
  const args = committed.map(t => t === "human" ? "codex:exact" : t);
  const r = await f.execute(args);
  expect(r, r.reason).toMatchObject({ status: "verified", plan: { checks: { reviewer: "fake:fake-1" } } });
  expect(r.plan.worker).toBeUndefined(); expect(f.launch).not.toHaveBeenCalled(); expect(f.review).toHaveBeenCalledTimes(1);
}, 30_000);

test("exact text patches cannot address other files, overlap, repeat, use symlinks, rely on dirty state or move HEAD", async () => {
  const f = fixture();
  for (const path of ["../src", "/tmp", ".git/config", "abc/**", "a/./b", "a/../b", "a[b]"]) expect(() => checkPaths([path])).toThrow();
  const src = new Map([[replace.file, "Math.floor(n) + n"]]);
  for (const changes of [[replace, replace], [{ ...replace, before: "n" }], [replace, { ...replace, before: "floor" }]]) expect(() => replacements(src, changes)).toThrow();
  const token = await f.preview(edit);
  symlinkSync("README.md", join(f.repo, "link.txt"));
  expect((await f.run(...edit, "--confirm", token)).code).toBe(2);
  f.git("add", "link.txt"); f.git("commit", "-qm", "link");
  expect((await f.run(...edit, "--confirm", token)).code).toBe(2);
  expect((await f.run("Fix spelling in docs", "--files", "link.txt")).code).toBe(2);
  expect(f.launch).not.toHaveBeenCalled();
});

test("a scope exception cannot silently approve other paths or the old side of a rename", async () => {
  const f = fixture();
  f.git("switch", "-qc", "feature");
  appendFileSync(join(f.dir, "config.yaml"), 'scope: { allowDeviations: ["README.md"] }\n');
  f.write("round.cjs", "module.exports = Math.trunc\n");
  f.git("mv", "README.md", "guide.md");
  f.git("commit", "-qam", "extra move");
  const args = [...committed, "--no-review", "--files", "guide.md"];
  expect(await f.run(...args)).toMatchObject({ status: "blocked", reason: expect.stringContaining("README.md") });
  const preview = await f.run(...args, "--files", "README.md");
  expect(preview).toMatchObject({ status: "preview", plan: { mergeBase: f.head, oracles: [acceptance.trim()], commands: { test: expect.any(String) } } });
  expect((await f.run(...args, "--confirm", preview.confirm)).code).toBe(2);
  expect(f.launch).not.toHaveBeenCalled(); expect(f.review).not.toHaveBeenCalled();
});

test("declaring no suite discloses missing proof; an unconfigured build and lint are not successes", async () => {
  const f = fixture();
  f.git("switch", "-qc", "feature");
  // A script that runs no test: the person is told why the work does not count as checked.
  f.write("package.json", JSON.stringify({ scripts: { test: "node --check round.cjs" } })); f.write("round.cjs", "module.exports = Math.trunc;\n");
  f.git("commit", "-qam", "syntax only");
  const syntax = [...committed, "--files", "package.json", "--no-review"], none = await doCommand([...syntax, "--confirm", await f.preview(syntax)], f.repo, f.adapters);
  expect(none.code).toBe(2);
  expect(none.out).toMatch(/^Incomplete · [\s\S]*\nSKIP test — .*no test/);
  f.write("package.json", "{}"); f.write("round.cjs", "module.exports = Math.trunc\n");
  f.git("commit", "-qam", "no suite");
  const args = [...committed, "--files", "package.json", "--no-review"];
  expect((await f.run(...args)).status).toBe("blocked");
  appendFileSync(join(f.dir, "config.yaml"), 'gates: { noTests: true }\n');
  const r = await f.execute(args);
  expect(r, r.reason).toMatchObject({ code: 0, status: "local-passed", plan: { testIntent: "declared-no-tests" } });
  expect(r.verification.results.find((g: { gate: string }) => g.gate === "test")).not.toHaveProperty("pass");
  expect(existsSync(r.verification.artifactPath)).toBe(true);
}, 30_000);

// Independent built-CLI review: JSON.parse silently kept the second answer,
// and a broken output byte became a committed U+FFFD on the proposal branch.
test("reject ambiguous response members and lossy output before proposing a branch", async () => {
  const f = fixture();
  const prose = ["Correct the typo in README", "--files", "README.md"];
  const respond = (body: string) => f.launch.mockImplementation(path => {
    const nonce = /"nonce":"([a-f0-9]{32})"/.exec(readFileSync(path, "utf8"))![1];
    const parts = body.replace("NONCE", nonce).split("BAD_BYTE");
    return parts.map(s => `printf '%s' ${shq(s)}`).join("; printf '\\377'; ");
  });
  respond('{"nonce":"NONCE","answer":"first","answer":"second"}');
  expect.soft((await f.execute(direct)).status).toBe("failed");
  respond('{"nonce":"NONCE","changes":[{"file":"README.md","before":"Roudning","after":"one","a\\u0066ter":"two"}]}');
  expect.soft((await f.execute(prose)).status).toBe("failed");
  respond('{"nonce":"NONCE","changes":[{"file":"README.md","before":"Roudning","after":"RouBAD_BYTEnding"}]}');
  expect.soft((await f.execute(prose)).status).toBe("failed");
  expect(f.git("branch", "--list", "tickmarkr/do-*")).toBe("");
  const text = 'Valid UTF-8: “�” and "nested": {"key":1}, path C:\\docs';
  respond(JSON.stringify({ answer: text, nonce: "NONCE" }));
  expect(await f.execute(direct)).toMatchObject({ status: "answered", answer: text });
  expect(f.review).not.toHaveBeenCalled(); f.untouched();
}, 45_000);

test("natural bounded request reuses exact reviewed inputs, never a saved decision or a changed plan", async () => {
  const f = fixture(), request = "Fix negative rounding in round.cjs", path = join(f.home, "preview.json");
  const result = await doCommand([request, "--json"], f.repo, f.adapters);
  const data = JSON.parse(result.out);
  expect(data).toMatchObject({ status: "preview", input: { files: [] }, plan: { files: ["round.cjs"], criteria: "criteria.txt",
    acceptance: [{ oracle: "command", command: acceptance.slice(9).trim() }] } });
  expect(data.plan.suggestions).toHaveLength(2);
  const repeat = ["--from-preview", path, "--confirm", data.confirm];
  writeFileSync(path, result.out.replace("round.cjs\"],", "README.md\"],"));
  expect((await f.run(...repeat)).status).toBe("blocked");
  writeFileSync(path, result.out);
  expect((await f.run(...repeat, "--files", "README.md")).status).toBe("blocked");
  expect((await f.run(...repeat.slice(0, 2))).status).toBe("preview");
  expect(f.launch).not.toHaveBeenCalled();
  f.reply.mockReturnValue({ changes: [replace] });
  const verified = await f.run(...repeat);
  expect(verified, verified.reason).toMatchObject({ status: "verified", proposal: { changed: ["round.cjs"] } });
  expect(verified.verification.head).toBe(f.git("rev-parse", verified.proposal.branch));
  expect((await f.run(...repeat)).status).toBe("blocked");
  expect(f.launch).toHaveBeenCalledTimes(1); f.untouched();
}, 60_000);

test("basename resolution never chooses between matches or conceals consequential scope", async () => {
  const f = fixture();
  mkdirSync(join(f.repo, "auth")); f.write("auth/round.cjs", "x\n"); f.write("auth/guard.cjs", "x\n");
  f.git("add", "auth"); f.git("commit", "-qm", "names");
  expect((await f.run("Fix rounding in round.cjs")).reason).toMatch(/ambiguous.*--files/);
  expect((await f.run("Fix logic in guard.cjs")).plan.action).toBe("draft");
  expect((await f.run("Fix rounding in round.cjs", "--files", "round.cjs")).plan.files).toEqual(["round.cjs"]);
  expect((await f.run("Fix a typo in README")).plan.action).toBe("propose");
  expect((await f.run("Fix rounding in missing.js")).reason).toContain("--files");
  expect(f.launch).not.toHaveBeenCalled();
});

test("each executable preview takes exactly one fresh inventory for advice and grant binding", async () => {
  const f = fixture();
  const inspect = vi.spyOn(inventory, "inspectFleet");
  await f.preview(edit);
  expect(inspect).toHaveBeenCalledTimes(1);
  await f.preview(edit);
  expect(inspect).toHaveBeenCalledTimes(2);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "different");
  expect((await f.run(...edit)).status).toBe("blocked");
  expect(inspect).toHaveBeenCalledTimes(3);
  expect(f.launch).not.toHaveBeenCalled();
});

test("spaced suffix collisions, references and exclusions require explicit files", async () => {
  const f = fixture();
  f.write("Quick Start.md", "guide\n"); f.write("Start.md", "intro\n");
  f.git("add", "Quick Start.md", "Start.md"); f.git("commit", "-qm", "two guides");
  for (const request of ["Fix spelling in `Quick Start.md`", "Fix spelling in Quick Start.md", "Fix rounding in round.cjs (see README.md)",
    "Fix rounding in round.cjs without modifying README.md", "Fix round.cjs and Makefile", "Fix rounding in round.cjs and add a regression test"]) {
    expect((await f.run(request)).reason).toContain("--files");
  }
  expect((await f.run("Fix spelling in Quick Start.md", "--files", "Quick Start.md")).plan.files).toEqual(["Quick Start.md"]);
  expect((await f.run("Fix rounding of 3.14 in ./round.cjs")).plan.files).toEqual(["round.cjs"]);
  expect(f.launch).not.toHaveBeenCalled();
});

test.each(["acceptance", "review"])("a disabled implement %s blocks before any worker launch", async gate => {
  const f = fixture();
  appendFileSync(join(f.dir, "config.yaml"), `gates: { byShape: { implement: { ${gate}: false } } }\n`);
  expect(await f.run(...edit)).toMatchObject({ status: "blocked", reason: expect.stringContaining(`requires ${gate}`) });
  expect((await f.run(...direct)).plan.action).toBe("answer");
  expect(f.launch).not.toHaveBeenCalled(); f.untouched();
});
