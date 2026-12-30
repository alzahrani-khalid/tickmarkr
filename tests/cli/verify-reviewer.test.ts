import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { writeDoctor } from "../../src/adapters/registry.js";
import type { AuthHealth } from "../../src/adapters/types.js";
import { approve } from "../../src/cli/commands/approve.js";
import { verify } from "../../src/cli/commands/verify.js";
import { saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { foldOwedChecks, integrationMapped, Journal, owedSubject, type OwedCheck } from "../../src/run/journal.js";
import { authedModels, makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const fakeHeadless = FakeAdapter.prototype.headlessCommand;
const fakeChannels = FakeAdapter.prototype.channels;
const runId = "run-reviewer";
const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
const journalBytes = (journal: Journal) => readFileSync(join(journal.dir, "journal.jsonl"));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function oweReview(config = "gates: { noTests: true }\n", carried = false) {
  const repo = makeRepo({ "src.txt": "base\n" });
  const configPath = join(repo, ".tickmarkr", "config.yaml");
  const xdg = makeTestTempDir("reviewer-xdg-");
  vi.stubEnv("XDG_CONFIG_HOME", xdg);
  mkdirSync(join(xdg, "tickmarkr"));
  mkdirSync(join(repo, ".tickmarkr"), { recursive: true });
  writeFileSync(configPath, config);
  const health = (models: string[], status: Partial<AuthHealth> = {}) =>
    writeDoctor(repo, { fake: { installed: true, authed: true, models: [], modelAuth: authedModels(models), ...status } });
  health(["fake-1", "fake-2"]);
  const script = join(makeTestTempDir("reviewer-script-"), "script.json");
  const verdict = (review: unknown) => writeFileSync(script, JSON.stringify({ tasks: {}, review }));
  verdict({ approve: true, issues: [] });
  vi.stubEnv("TICKMARKR_FAKE_SCRIPT", script);
  const launches = vi.spyOn(FakeAdapter.prototype, "headlessCommand");
  vi.spyOn(console, "error").mockImplementation(() => {});

  saveGraph(repo, validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1", { files: ["src.txt"] })] }));
  git(repo, "branch", `tickmarkr/${runId}`, "main");
  git(repo, "checkout", "-b", `tickmarkr/${runId}--T1`);
  writeFileSync(join(repo, "src.txt"), "base\nfeature\n");
  git(repo, "commit", "--no-gpg-sign", "-am", "feature");
  const firstHead = git(repo, "rev-parse", "HEAD");
  if (carried) {
    writeFileSync(join(repo, "src.txt"), "base\nfeature\nfollow-up\n");
    git(repo, "commit", "--no-gpg-sign", "-am", "follow-up");
  }
  const head = git(repo, "rev-parse", "HEAD");
  const base = git(repo, "rev-parse", "main");
  git(repo, "checkout", "main");
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, { baseRef: "main" });
  const dispatch = (attempt: number, model: string) =>
    journal.append("task-dispatch", "T1", { attempt, assignment: { adapter: "fake", model, channel: "sub", tier: "frontier" } });
  if (carried) {
    dispatch(0, "fake-2");
    dispatch(1, "fake-1");
    journal.append("worktree-recreation", "T1", { carried: [firstHead] });
  } else dispatch(0, "fake-1");
  journal.append("gate-result", "T1", { gate: "review", pass: false, commit: owedSubject(repo, base, head) });
  journal.append("task-human", "T1", { kind: "gate-fail", reason: "operator decision" });
  await approve([runId, "T1", "--waive", "--by", "operator", "--reason", "review unavailable"], repo);
  const obligation = foldOwedChecks(journal.read(), repo).outstanding[0] as OwedCheck;
  expect(obligation).toMatchObject({ base, head, gate: "review", authors: carried ? ["fake:fake-1", "fake:fake-2"] : ["fake:fake-1"] });
  git(repo, "checkout", "--detach", head);
  journal.append("run-end", undefined, { done: ["T1"], failed: [], human: [], blocked: [], pending: [] });
  const args = ["--record", runId, "--task", "T1", "--base", base, "--no-acceptance", "--json"];
  const reseat = (reviewer = "fake:fake-2") => verify([...args, "--reviewer", reviewer], repo);
  return { repo, journal, obligation, configPath, xdg, health, verdict, launches, args, reseat };
}

async function fixOwedReview(config = "") {
  const fixture = await oweReview(config);
  writeFileSync(join(fixture.repo, "src.txt"), "base\nfixed feature\n");
  git(fixture.repo, "commit", "--no-gpg-sign", "-am", "fix");
  const fixHead = git(fixture.repo, "rev-parse", "HEAD");
  const supersedeArgs = (author = "fake:fake-1") => [...fixture.args, "--supersede", fixture.obligation.id, "--author", author];
  return { ...fixture, fixHead, supersedeArgs };
}

test("an explicit reviewer the owed checkout's routing excluded is accepted and one the global review deny names is refused", async () => {
  const local = "routing:\n  allow: { models: ['fake:fake-1'] }\n  deny:\n    review: { models: ['fake:some-other-seat'] }\nreview: { prefer: ['fake:fake-1'] }\ngates: { noTests: true }\n";
  const { journal, repo, launches, configPath, xdg, reseat } = await oweReview(local);
  const global = join(xdg, "tickmarkr", "config.yaml");
  writeFileSync(global, "routing:\n  deny:\n    review: { models: ['fake:fake-2'] }\n");
  const denied = await reseat();
  expect(denied.code).toBe(2);
  expect(denied.out).toContain("denied by global routing.deny.review.models (fake:fake-2)");
  expect(launches).not.toHaveBeenCalled();
  expect(foldOwedChecks(journal.read(), repo).debt).toBe(1);

  writeFileSync(global, "routing:\n  allow: { models: ['fake:fake-1'] }\n");
  const repositoryDeny = local.replace("fake:some-other-seat", "fake:fake-2");
  writeFileSync(configPath, repositoryDeny);
  const allowed = await reseat();
  expect(allowed.code, allowed.out).toBe(0);
  expect(readFileSync(configPath, "utf8")).toBe(repositoryDeny);
  expect(foldOwedChecks(journal.read(), repo).debt).toBe(0);
}, 60_000);

test("verify records a lawful explicit reviewer against the exact clean owed subject without a routing change", async () => {
  const config = "review: { prefer: ['fake:fake-1'] }\ngates: { noTests: true }\n";
  const { repo, journal, obligation, configPath, reseat, launches, health } = await oweReview(config);
  health(["fake-2"]);
  const status = git(repo, "status", "--porcelain");
  const doctor = readFileSync(join(repo, ".tickmarkr", "doctor.json"));
  const result = await reseat();
  expect(result.code, result.out).toBe(0);
  expect(launches.mock.calls.map(([, model]) => model)).toEqual(["fake-2"]);
  const rows = () => journal.read().filter((row) => row.event === "owed-check-discharged");
  expect(rows()).toMatchObject([{ taskId: "T1", data: {
    ids: [obligation.id], gates: ["review"], mapping: "exact", mergeBase: obligation.base, head: obligation.head,
    reviewer: { key: "fake:fake-2", vendor: "fake-b" }, authorChannels: [{ key: "fake:fake-1", vendor: "fake-a" }],
  } }]);
  expect(foldOwedChecks(journal.read(), repo)).toMatchObject({ known: true, debt: 0, discharged: [obligation.id] });
  expect(readFileSync(configPath, "utf8")).toBe(config);
  expect(readFileSync(join(repo, ".tickmarkr", "doctor.json"))).toEqual(doctor);
  expect(git(repo, "rev-parse", "HEAD")).toBe(obligation.head);
  expect(git(repo, "status", "--porcelain")).toBe(status);
  await reseat();
  expect(rows()).toHaveLength(1);
  expect(launches).toHaveBeenCalledTimes(1);
}, 60_000);

test("unknown unavailable overlapping or nonapproving explicit reviewers leave the owed check intact", async () => {
  const { repo, journal, obligation, args, configPath, health, verdict, launches, reseat } = await oweReview();
  let before = journal.read();
  const refused = async (result: Promise<{ code: number; out: string }>, reason?: string) => {
    const answer = await result;
    expect(answer.code, answer.out).not.toBe(0);
    if (reason) expect(answer.out).toContain(reason);
    expect(journal.read()).toEqual(before);
    expect(foldOwedChecks(journal.read(), repo)).toMatchObject({ known: true, debt: 1, outstanding: [obligation] });
  };

  await refused(reseat("missing:unknown"), "unknown reviewer");
  await refused(reseat("fake:fake-1"), "shares vendor");
  health(["fake-1"]);
  await refused(reseat(), "model unavailable");
  health(["fake-1", "fake-2"]);
  await refused(verify([...args, "--reviewer=fake:fake-2", "--supersede", obligation.id], repo), "requires --author");
  git(repo, "checkout", `tickmarkr/${runId}`);
  git(repo, "merge", "--no-ff", obligation.head, "-m", "integration");
  const integrated = git(repo, "rev-parse", "HEAD");
  journal.append("merge", "T1", { commit: integrated });
  before = journal.read();
  expect(integrationMapped(repo, before, obligation, obligation.base, integrated)).toBe(true);
  await refused(reseat(), "head mismatch");
  git(repo, "checkout", "--detach", obligation.head);
  expect(launches).not.toHaveBeenCalled();

  verdict({ approve: false, issues: ["defect"] });
  await refused(reseat(), "defect");
  verdict(undefined);
  await refused(reseat(), "verdict");

  verdict({ approve: true, issues: [] });
  writeFileSync(configPath, "review: { timeoutMs: 500 }\n");
  launches.mockImplementation(function (this: FakeAdapter, ...commandArgs) {
    return `${fakeHeadless.apply(this, commandArgs)}; sleep 5`;
  });
  await refused(reseat(), "timeout");

  const multi = await oweReview("", true);
  const overlap = await multi.reseat();
  expect(overlap.code).toBe(2);
  expect(overlap.out).toContain("shares vendor fake-b with author fake:fake-2");
  expect(foldOwedChecks(multi.journal.read(), multi.repo).debt).toBe(1);
}, 60_000);

test("supersede records its nominated reviewer outside the repository pool (R362)", async () => {
  const config = "routing:\n  allow: { models: ['fake:fake-1'] }\ngates: { noTests: true }\n";
  const { repo, configPath, journal, obligation, fixHead, launches, health, supersedeArgs } = await fixOwedReview(config);
  health(["fake-1", "fake-2"], { models: ["fake-3"] });
  const args = supersedeArgs("fake:fake-3");
  const before = journalBytes(journal);
  const automatic = await verify(args, repo);
  expect(automatic.code, automatic.out).toBe(2);
  expect(automatic.out).toContain("no cross-vendor reviewer available");
  expect(journalBytes(journal)).toEqual(before);
  expect(launches).not.toHaveBeenCalled();

  const nominated = await verify([...args, "--reviewer=fake:fake-2"], repo);
  expect(nominated.code, nominated.out).toBe(0);
  expect(launches.mock.calls.map(([, model]) => model)).toEqual(["fake-2"]);
  expect(journal.read().filter((row) => row.event === "owed-check-superseded")).toMatchObject([{ data: {
    ids: [obligation.id], head: fixHead, reviewer: { key: "fake:fake-2", vendor: "fake-b" },
    authorChannels: [{ key: "fake:fake-1", vendor: "fake-a" }], fixAuthors: [{ key: "fake:fake-3", vendor: "fake-a" }],
  } }]);
  expect(JSON.parse(nominated.out).owed).toMatchObject({ debt: 0, discharged: [], superseded: [{ id: obligation.id, head: fixHead }] });
  expect(foldOwedChecks(journal.read(), repo)).toMatchObject({ known: true, debt: 0, outstanding: [] });
  expect(readFileSync(configPath, "utf8")).toBe(config);
}, 60_000);

test.each([
  ["fixing author's vendor", "fake:fake-2", "fake:later-seat", {}, false, "shares vendor fake-b with author fake:later-seat"],
  ["owed author's vendor", "fake:fake-1", "human", {}, false, "shares vendor fake-a with author fake:fake-1"],
  ["global review deny", "fake:fake-2", "human", {}, true, "denied by global routing.deny.review.models"],
  ["uninstalled adapter", "fake:fake-2", "human", { installed: false }, false, "doctor does not record it as installed"],
  ["unauthenticated adapter", "fake:fake-2", "human", { authed: false }, false, "doctor records it as unauthenticated"],
  ["unauthenticated model", "fake:fake-2", "human", { modelAuth: authedModels(["fake-1"]) }, false, "model unavailable"],
  ["missing frozen declaration", "fake:later-seat", "human", {}, false, "no matching known vendor in the owed check's declarations"],
] as const)("supersede refuses a nomination for %s before capture or launch (R362)", async (_case, reviewer, author, status, denied, reason) => {
  const { repo, journal, xdg, launches, health, supersedeArgs } = await fixOwedReview("gates:\n  build: 'true'\n  noTests: true\n");
  // Introduce a second fake-b model after the waive. It can identify the fixer but is absent from the frozen declarations.
  vi.spyOn(FakeAdapter.prototype, "channels").mockImplementation(function (this: FakeAdapter, cfg) {
    return [...fakeChannels.call(this, cfg), { adapter: "fake", model: "later-seat", vendor: "fake-b", tier: "frontier", channel: "api" }];
  });
  health(["fake-1", "fake-2", "later-seat"], status);
  if (denied) writeFileSync(join(xdg, "tickmarkr", "config.yaml"), "routing:\n  deny:\n    review: { models: ['fake:fake-2'] }\n");
  const before = journalBytes(journal);
  const result = await verify([...supersedeArgs(author), "--reviewer", reviewer], repo);
  expect(journalBytes(journal)).toEqual(before);
  expect(launches).not.toHaveBeenCalled();
  expect(vi.mocked(console.error).mock.calls.flat().join("\n")).not.toMatch(/verify: (?:capturing baseline|→ )/);
  expect(result.code, result.out).toBe(2);
  expect(JSON.parse(result.out)).toMatchObject({ owed: { debt: 1, superseded: [], discharged: [], refused: expect.stringContaining(reason) } });
}, 60_000);

test("reviewer argv still requires record, task, and review enabled, including on supersede (R362)", async () => {
  const { repo, journal, launches, args, supersedeArgs } = await fixOwedReview();
  const before = journalBytes(journal);
  for (const baseArgs of [args, supersedeArgs()]) {
    const nominated = [...baseArgs, "--reviewer", "fake:fake-2"];
    for (const rejected of [nominated.slice(2), nominated.filter((_, i) => i !== 2 && i !== 3), [...nominated, "--no-review"]]) {
      const result = await verify(rejected, repo);
      expect(result.code, result.out).toBe(1);
      expect(JSON.parse(result.out)).toMatchObject({ owed: {
        superseded: [], discharged: [],
        refused: "--reviewer <adapter:model> requires --record and --task for an exact owed review or a supersede, with review enabled",
      } });
    }
  }
  expect(journalBytes(journal)).toEqual(before);
  expect(launches).not.toHaveBeenCalled();
}, 60_000);
