import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { setStartupBannersForTests } from "../../src/adapters/startup-banners.js";
import { channelKey, shq, type BillingChannel } from "../../src/adapters/types.js";
import { approve, newestPark } from "../../src/cli/commands/approve.js";
import { DEFAULT_CONFIG, type TickmarkrConfig } from "../../src/config/config.js";
import type { Task } from "../../src/graph/schema.js";
import { route, routeRepair } from "../../src/route/router.js";
import * as router from "../../src/route/router.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { DeliveryReadinessError } from "../../src/drivers/herdr.js";
import { OrcaError } from "../../src/drivers/orca.js";
import { ExecutionBudgetExceeded } from "../../src/run/execution-budget.js";
import * as taskGit from "../../src/run/git.js";
import { HostDegradedError } from "../../src/run/host-health.js";
import { WorktreeInfraError } from "../../src/run/worktree-quarantine.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import { graphDefinitionHash, loadGraph, saveGraph } from "../../src/graph/graph.js";
import { knownProducer, outstandingApprovals, resetBootstrapBackoffMsForTests, resetCapacityBackoffMsForTests, runDaemon, setBootstrapBackoffMsForTests, setCapacityBackoffMsForTests } from "../../src/run/daemon.js";
import { permittedDecisionVerbs } from "../../src/run/decision-verbs.js";
import { preserveWorktree, worktreePath } from "../../src/run/git.js";
import { admitScopeGrant, pendingScopeGrants, activeRetryBan, classifyTaskFailure, failedGateBeforePark, foldDecisions, Journal, journaledFailureBrief, lastRoutedDispatch, owedAuthors, pendingApprovalActions, pendingRechecks, pendingRepairFindings, pendingReviewUphold, planResumeGraph, recordedGraphDefinitionHash, replayScopeAmendments, type JournalEvent } from "../../src/run/journal.js";
import { authedModels, COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const AUTHOR = "fake:fake-1";
const SUCCESSOR = "fake:fake-2";
const ALTERNATIVE = "fake:fake-3";
const LINT_COMMAND = "test ! -f first.txt || test -f fixed.txt || { echo 'first.txt(1,1): error: missing fixed.txt'; exit 1; }";
const quota = (path: string) => ({
  shell: `echo work > ${path} && ${COMMIT} work && echo 'usage limit reached for this model'; exit 1`,
});
const carry = { shell: "test -f first.txt", result: { ok: true, summary: "carried" } };
const fix = { shell: `echo fixed > fixed.txt && ${COMMIT} fix`, result: { ok: true, summary: "fixed" } };
const rowsOf = (rows: JournalEvent[], event: string) => rows.filter((row) => row.event === event && row.taskId === "T1");
const workerModel = (row: JournalEvent) => (row.data.assignment as BillingChannel).model;

/** Reproduce the adjacent rows and immediate projection written by 2.34.0. */
async function legacyScopeApproval(repo: string, journal: Journal, taskId: string, args: string[]) {
  await approve([journal.runId, taskId, ...args], repo);
  const path = join(journal.dir, "journal.jsonl");
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  const row = JSON.parse(lines.pop()!) as JournalEvent;
  expect(row).toMatchObject({ taskId, event: "task-approved", data: { deferred: true } });
  delete row.data.deferred;
  writeFileSync(path, lines.join("\n") + "\n");
  journal.append("task-approved", taskId, row.data);
  saveGraph(repo, replayScopeAmendments(loadGraph(repo), journal.read()));
}
function admitPendingGrant(repo: string, journal: Journal, taskId: string) {
  const grant = pendingScopeGrants(journal.read()).find((row) => row.taskId === taskId)!;
  saveGraph(repo, admitScopeGrant(loadGraph(repo), journal, grant)!);
}

function fixture(vendors: string[], tasks: object[], options: {
  lintGate?: boolean;
  tiers?: BillingChannel["tier"][];
  denyWorker?: string[];
} = {}) {
  const { lintGate = true, tiers, denyWorker = [] } = options;
  const made = setupRepo([T("T1", {
    files: ["first.txt", "second.txt", "fixed.txt"],
    gates: ["build", "test", "lint", "evidence", "scope", "review"],
  })], {
    tasks: { T1: tasks },
  }, `approvalWindowMs: 1
visibility: { llm: pane }
routing: { floors: { implement: cheap }, map: { implement: { prefer: [fake:fake-1] } }, escalateTier: off, deny: { workers: { models: ${JSON.stringify(denyWorker)} } } }
${lintGate ? `gates: { lint: "${LINT_COMMAND}" }` : ""}`);
  const fleet: BillingChannel[] = vendors.map((vendor, i) => ({
    adapter: "fake", model: `fake-${i + 1}`, channel: i < 2 ? "sub" : "api", tier: tiers?.[i] ?? "frontier", vendor,
  }));
  let live = fleet.map((c) => c.model);
  const command = made.fake.headlessCommand.bind(made.fake);
  made.fake.headlessCommand = (file, model) => {
    const prompt = readFileSync(file, "utf8");
    if (!prompt.startsWith("TICKMARKR-REVIEW")) return command(file, model);
    return `printf '%s\n' ${shq(JSON.stringify({ nonce: extractPromptNonce(prompt), approve: true, findings: [],
      resolved: [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map((match) => match[1]), reraised: [] }))}`;
  };
  made.fake.channels = () => fleet;
  made.fake.probe = async () => ({ installed: true, authed: true, version: "fake", models: live, modelAuth: authedModels(live) });
  return { ...made, withdraw: (model: string) => { live = live.filter((name) => name !== model); } };
}

test("an ordinary repair after failover prefers its current author and otherwise chooses only a channel that preserves independent review", async () => {
  for (const fallback of [false, true]) {
    const f = fixture(["openai", "anthropic", "openai", ...(fallback ? [] : ["google"])], [quota("first.txt"), carry, fix],
      { denyWorker: fallback ? [] : ["fake-4"] });
    const runId = `run-repair-after-failover-${fallback}`;
    const result = await runDaemon(f.repo, { adapters: [f.fake], runId, approvalWindowMs: 1 });
    const rows = Journal.open(f.repo, runId).read();
    expect(result.done).toEqual(["T1"]);
    expect(rowsOf(rows, "quota-failover")[0]?.data).toMatchObject({ from: AUTHOR, to: SUCCESSOR });
    const chosen = fallback ? ALTERNATIVE : SUCCESSOR;
    const reviewer = fallback ? SUCCESSOR : "fake:fake-4";
    const [fund, dispatch] = rowsOf(rows, "repair-route");
    expect(fund?.data).toMatchObject({ phase: "fund", source: SUCCESSOR, channel: chosen, reviewer, carriedAuthors: [AUTHOR] });
    expect(dispatch?.data).toMatchObject({ phase: "dispatch", channel: chosen, reviewer });
    expect(rows.indexOf(fund!)).toBeLessThan(rows.indexOf(rowsOf(rows, "repair-attempt")[0]!));
    expect(rowsOf(rows, "task-dispatch").map(workerModel)).toEqual(["fake-1", "fake-2", chosen.split(":")[1]]);
    expect(rowsOf(rows, "gate-result").find((e) => e.data.gate === "review")?.data.reviewer).toBe(reviewer);
  }
}, 120_000);

test("uphold does not advance the ladder and refuses a missing or review-stranding author route without spending an attempt", async () => {
  for (const mode of ["available", "missing", "denied", "stranded"] as const) {
    const f = fixture(["openai", "openai", "anthropic"], [fix], {
      lintGate: false, denyWorker: mode === "denied" ? ["fake-1", "fake-3"] : ["fake-3"],
    });
    const runId = `run-uphold-route-${mode}`;
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const baseRef = git(f.repo, "rev-parse", "HEAD");
    const branch = `tickmarkr/${runId}`;
    const wt = await new SubprocessDriver().worktree(f.repo, `${branch}--T1`, baseRef);
    writeFileSync(join(wt, "first.txt"), "work");
    git(wt, "add", "first.txt");
    git(wt, "commit", "--no-gpg-sign", "-m", "landed");
    const journal = Journal.create(f.repo, runId);
    journal.append("run-start", undefined, { baseRef, branch, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(f.repo)) });
    journal.append("task-dispatch", "T1", { attempt: 0, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } });
    journal.append("worker-result", "T1", { ok: true, summary: "landed", deviations: [] });
    journal.phaseStart("T1", "gates");
    journal.append("gate-result", "T1", { gate: "review", pass: false, details: "first.txt needs correction" });
    journal.append("task-human", "T1", { kind: "gate-fail", reason: "review requires correction" });
    writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(f.repo, {})));
    const before = journal.read().length;
    await approve([runId, "T1", "--uphold"], f.repo);
    if (mode === "missing") f.withdraw("fake-1");
    if (mode === "stranded") f.withdraw("fake-3");
    await runDaemon(f.repo, { adapters: [f.fake], runId, resume: true, approvalWindowMs: 1 });
    const rows = journal.read().slice(before);
    expect(rowsOf(rows, "tier-escalated")).toEqual([]);
    const route = rowsOf(rows, "repair-route")[0]?.data;
    if (mode === "available") {
      expect(route).toMatchObject({ uphold: true, source: AUTHOR, channel: AUTHOR, reviewer: ALTERNATIVE });
      expect(rowsOf(rows, "task-dispatch").map(workerModel)).toEqual(["fake-1"]);
      expect(rowsOf(rows, "worker-launch")).toHaveLength(1);
    } else {
      expect(route).toMatchObject({ uphold: true, source: AUTHOR, channel: null });
      const reason = String(rowsOf(rows, "task-human").at(-1)?.data.reason);
      expect(reason).toContain(AUTHOR);
      expect(reason).toMatch(/reviewer pool|independent reviewer/);
      expect(rowsOf(rows, "approval-refused")).toHaveLength(1);
      const approvals = foldDecisions(journal.read());
      expect(approvals.refused.size).toBe(1);
      expect(approvals.effective.size).toBe(0);
      expect(rows.filter((row) => ["task-dispatch", "worker-launch", "repair-attempt", "resume-restore"].includes(row.event))).toEqual([]);
    }
  }

  const live = fixture(["openai", "anthropic", "google"], [
    quota("first.txt"),
    { shell: `echo second > second.txt && ${COMMIT} second`, result: { ok: true, summary: "landed" } },
    { shell: `echo revised >> second.txt && ${COMMIT} revised`, result: { ok: true, summary: "revised" } },
    fix,
  ], { lintGate: false, denyWorker: ["fake-3"] });
  const greenReview = live.fake.headlessCommand.bind(live.fake);
  live.fake.headlessCommand = (file, model) => {
    const prompt = readFileSync(file, "utf8");
    if (!prompt.startsWith("TICKMARKR-REVIEW") || prompt.includes("+fixed")) return greenReview(file, model);
    const prior = [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map((match) => match[1]);
    return `printf '%s\n' ${shq(JSON.stringify({
      nonce: extractPromptNonce(prompt), approve: false, resolved: [], reraised: prior,
      findings: [{ note: "second.txt needs correction", severity: "material", ...(prior[0] ? { reraised: prior[0] } : {}) }],
    }))}`;
  };
  const runId = "run-uphold-live";
  let approval: Promise<string> | undefined;
  const result = await runDaemon(live.repo, {
    adapters: [live.fake], runId, approvalWindowMs: 1000,
    narrate: (row) => {
      if (row.event === "approval-window-start" && !approval) approval = approve([runId, "T1", "--uphold"], live.repo);
    },
  });
  await approval;
  expect(result.done).toEqual(["T1"]);
  const rows = Journal.open(live.repo, runId).read();
  const post = rows.slice(rows.findIndex((row) => row.event === "task-approved") + 1);
  expect(rowsOf(post, "task-dispatch").map(workerModel)).toEqual(["fake-2"]);
  expect(rowsOf(post, "repair-route")[0]?.data).toMatchObject({
    uphold: true, source: SUCCESSOR, channel: SUCCESSOR, reviewer: ALTERNATIVE,
  });
}, 180_000);

test("live and replayed repairs honor existing bans and every carried author when deciding reviewer independence", async () => {
  // Exclude both earlier workers explicitly. A quota failover alone leaves them
  // eligible at the configured floor when the current author cannot be reviewed.
  const excluded = (path: string) => ({ shell: `echo work > ${path} && ${COMMIT} work && echo ETIMEDOUT; exit 1` });
  const f = fixture(["openai", "anthropic", "google", "openai", "anthropic"],
    [excluded("first.txt"), excluded("second.txt"), carry, fix],
    { tiers: ["cheap", "mid", "frontier", "frontier", "frontier"], denyWorker: ["fake-4", "fake-5"] });
  const runId = "run-carried-author-ban";
  expect((await runDaemon(f.repo, { adapters: [f.fake], runId, approvalWindowMs: 1 })).human).toEqual(["T1"]);
  const journal = Journal.open(f.repo, runId);
  const live = journal.read();
  expect(rowsOf(live, "task-dispatch").map(workerModel)).toEqual(["fake-1", "fake-2", "fake-3"]);
  const refused = rowsOf(live, "repair-route")[0]!;
  expect(refused.data).toMatchObject({ phase: "fund", channel: null, source: ALTERNATIVE, carriedAuthors: [AUTHOR, SUCCESSOR] });
  expect(rowsOf(live, "repair-attempt")).toEqual([]);

  // Simulate a stop at the same boundary with a repair funded by a daemon that predates the check.
  const path = join(journal.dir, "journal.jsonl");
  const prefix = readFileSync(path, "utf8").split("\n").slice(0, live.indexOf(refused));
  writeFileSync(path, `${prefix.join("\n")}\n`);
  const config = join(f.repo, ".tickmarkr", "config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace('["fake-4","fake-5"]', '["fake-5"]'));
  journal.append("gate-fingerprint-cap", "T1", { gate: "lint", channel: "fake:fake-4", occurrences: 2 });
  journal.append("repair-attempt", "T1", { repair: 1, gates: ["lint"], findings: "lint: fixed.txt must exist" });
  const before = journal.read().length;
  expect((await runDaemon(f.repo, { adapters: [f.fake], runId, resume: true, approvalWindowMs: 1 })).human).toEqual(["T1"]);
  const replay = journal.read().slice(before);
  expect(rowsOf(replay, "repair-route").at(-1)?.data).toMatchObject({
    phase: "dispatch", channel: null, source: ALTERNATIVE, carriedAuthors: [AUTHOR, SUCCESSOR],
  });
  expect(replay.filter((row) => ["repair-attempt", "task-dispatch", "worker-launch"].includes(row.event))).toEqual([]);
}, 120_000);

describe("routeRepair honors the worker routing rules route() enforces", () => {
  const seat = (adapter: string, model: string, vendor: string, extra: Partial<BillingChannel> = {}): BillingChannel =>
    ({ adapter, model, vendor, channel: "sub", tier: "frontier", ...extra });
  const withRouting = (routing: Partial<TickmarkrConfig["routing"]>): TickmarkrConfig =>
    ({ ...DEFAULT_CONFIG, routing: { ...DEFAULT_CONFIG.routing, ...routing } });
  const repair = (task: Task, cfg: TickmarkrConfig, channels: BillingChannel[], source: BillingChannel, fixed = false,
    exclude: ReadonlySet<string> = new Set()) => routeRepair({
    source, fixed, task, cfg, channels, exclude, tried: [`${source.adapter}:${source.model}`],
    banned: () => undefined, reviewer: () => "rev:independent",
  });

  test.each([true, false])("R8 live task pin overrides the map pin even when denied (%s)", (denied) => {
    const fleet = [seat("a", "m1", "openai"), seat("b", "m2", "anthropic")];
    const task = T("T1", { routingHints: { pin: { via: "b", model: "m2" } } }) as Task;
    const cfg = withRouting({ map: { implement: { pin: { via: "a", model: "m1" } } },
      ...(denied ? { deny: { workers: { models: ["m1"] } } } : {}) } as Partial<TickmarkrConfig["routing"]>);
    const { assignment } = route(task, cfg, fleet);
    expect(channelKey(assignment)).toBe("b:m2");
    for (const fixed of [false, true]) expect.soft(repair(task, cfg, fleet, fleet[1]!, fixed)).toMatchObject({ assignment });
  });

  test.each([true, false])("R8 complexity stand-in remains eligible for its repair (primary readmitted: %s)", (readmit) => {
    const primary = seat("codex", "gpt-6", "openai", { score: 95 });
    const alias = seat("openrouter", "openai/gpt-6", "openai");
    const fleet = [primary, alias, seat("a", "weak", "anthropic", { score: 40 })];
    const task = T("T1", { complexity: 9 }) as Task;
    const cfg = withRouting({ map: { implement: { pool: { mode: "complexity", channels: fleet.map(channelKey) } } } } as Partial<TickmarkrConfig["routing"]>);
    const excluded = new Set([channelKey(primary)]);
    const { assignment } = route(task, cfg, fleet, undefined, undefined, excluded);
    expect(channelKey(assignment)).toBe(channelKey(alias));
    if (readmit) excluded.clear();
    for (const fixed of [false, true]) expect.soft(repair(task, cfg, fleet, alias, fixed, excluded)).toMatchObject({ assignment });
  });

  test.each(["ordered", "lower tier", "denied prefer", "map author"] as const)(
    "R8 repair uses the ordinary candidate policy (%s)", (mode) => {
      const a = seat("a", "m1", "openai");
      const b = seat("b", "m2", "anthropic", { tier: mode === "lower tier" ? "mid" : "frontier" });
      const author = mode === "map author" ? a : seat("c", "gone", "google");
      const fleet = mode === "lower tier" ? [b] : [a, b];
      const task = T("T1", mode === "map author" ? { routingHints: { pin: { via: "b", model: "m2" } } } : {}) as Task;
      const entry = mode === "ordered" ? { pool: { mode: "ordered", channels: ["b:m2", "a:m1"] } }
        : mode === "map author" ? { pin: { via: "a", model: "m1" } } : { prefer: ["a:m1"] };
      const cfg = withRouting({ floors: { implement: "cheap" }, map: { implement: entry },
        ...(mode === "denied prefer" ? { deny: { workers: { models: ["m1"] } } } : {}) } as Partial<TickmarkrConfig["routing"]>);
      if (mode === "denied prefer") {
        expect(() => route(task, cfg, fleet)).toThrow(/disallowed/);
        expect(repair(task, cfg, fleet, b)).not.toHaveProperty("assignment");
      } else {
        const { assignment } = route(task, cfg, fleet);
        expect(channelKey(assignment)).toBe("b:m2");
        expect(repair(task, cfg, fleet, author)).toMatchObject({ assignment });
        expect(repair(task, cfg, fleet, author, true)).not.toHaveProperty("assignment");
      }
    });

  test.each(["allow", "deny", "below floor"] as const)("R8 the same worker survives admission and repair (%s)", (rule) => {
    const low = seat("a", "m1", "openai", { tier: "cheap" });
    const high = seat("b", "m2", "anthropic");
    const fleet = [low, high];
    const task = T("T1", rule === "below floor" ? { routingHints: { floor: "mid", pin: { via: "a", model: "m1" } } } : {}) as Task;
    const policy = rule === "below floor" ? { map: { implement: { pin: { via: "b", model: "m2" } } } }
      : { map: {}, [rule]: { models: [rule === "allow" ? "b:m2" : "a:m1"] } };
    const cfg = withRouting({ floors: { implement: "cheap" }, ...policy } as Partial<TickmarkrConfig["routing"]>);
    const { assignment } = route(task, cfg, fleet);
    expect(channelKey(assignment)).toBe("b:m2");
    expect(repair(task, cfg, fleet, low)).toMatchObject({ assignment });
    expect(repair(task, cfg, fleet, low, true)).not.toHaveProperty("assignment");
    expect(repair(task, cfg, fleet, high, true)).toMatchObject({ assignment });
  });

  test("a disallowed task or map pin refuses the repair like route() and never degrades onto another worker channel", () => {
    const [one, two, three] = [seat("fake", "fake-1", "openai"), seat("fake", "fake-2", "anthropic"), seat("fake", "fake-3", "google")];
    // The whole input class: either pin kind, a model or an adapter deny entry, an ordinary repair or an uphold.
    for (const kind of ["task", "map"] as const) {
      for (const deny of [{ models: ["fake-1"] }, { adapters: ["fake"] }]) {
        for (const fixed of [false, true]) {
          const task = T("T1", kind === "task" ? { routingHints: { pin: { via: "fake", model: "fake-1" } } } : {}) as Task;
          const cfg = withRouting({ deny: { workers: deny },
            ...(kind === "map" ? { map: { implement: { pin: { via: "fake", model: "fake-1" } } } } : {}) } as Partial<TickmarkrConfig["routing"]>);
          expect(() => route(task, cfg, [two, three])).toThrow(/disallowed/);
          const routed = repair(task, cfg, [one, two, three], two, fixed);
          expect(routed).not.toHaveProperty("assignment");
          expect(routed.reason).toMatch(/pin.*fake:fake-1 is disallowed by routing\.deny/);
        }
      }
    }
  });

  test("a complexity line refuses a current author outside its allowed groups and repairs on the stronger group", () => {
    const weak = seat("a", "weak", "openai", { score: 40 });
    const strong = seat("b", "strong", "anthropic", { score: 90 });
    const task = T("T1", { complexity: 8 }) as Task;
    const cfg = withRouting({ map: { implement: { pool: { mode: "complexity", channels: ["a:weak", "b:strong"] } } } } as Partial<TickmarkrConfig["routing"]>);
    const routed = repair(task, cfg, [weak, strong], weak);
    expect(routed).toMatchObject({ assignment: { adapter: "b", model: "strong" } });
    expect(routed.reason).toMatch(/fallback because a:weak/);
    // An uphold funds the current author only, so it refuses rather than leave the line.
    expect(repair(task, cfg, [weak, strong], weak, true)).not.toHaveProperty("assignment");
    // The current author inside its allowed group stays on its own work.
    expect(repair(task, cfg, [weak, strong], strong)).toMatchObject({ assignment: { model: "strong" }, reason: "current author is routable" });
  });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const BOOTSTRAP_DEATH = { shell: "echo 'Error: account/read failed during TUI bootstrap (code -32603)'; exit 1" };
const dispatchedChannel = (row: JournalEvent) => channelKey(row.data.assignment as BillingChannel);

async function fundedReviewRepair(runId: string, tasks: object[], capped: boolean, vendors = ["openai", "openai", "anthropic"], denyWorker: string[] = []) {
  const f = fixture(vendors, tasks, { lintGate: false, denyWorker });
  const source = f.fake.channels(DEFAULT_CONFIG)[0]!;
  const baseRef = git(f.repo, "rev-parse", "HEAD");
  const branch = `tickmarkr/${runId}`;
  const wt = await new SubprocessDriver().worktree(f.repo, `${branch}--T1`, baseRef);
  writeFileSync(join(wt, "first.txt"), "work\n");
  git(wt, "add", "first.txt");
  git(wt, "commit", "--no-gpg-sign", "-m", "reviewed work");
  const journal = Journal.create(f.repo, runId);
  journal.append("run-start", undefined, { baseRef, branch, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(f.repo)) });
  for (let attempt = 0; attempt < (capped ? 2 : 1); attempt++) {
    journal.append("task-dispatch", "T1", { attempt, routingHints: {}, assignment: source });
    journal.append("worker-launch", "T1", { attempt });
    journal.append("worker-result", "T1", { ok: true, summary: "landed", deviations: [] });
    journal.phaseStart("T1", "gates");
    journal.append("gate-result", "T1", { gate: "review", pass: false, details: "first.txt needs correction" });
    journal.append("repair-attempt", "T1", { repair: attempt + 1, gates: ["review"], findings: "review: first.txt needs correction", sourceAuthor: source });
  }
  if (capped) journal.append("task-human", "T1", { kind: "gate-fail", reason: "review round cap (2) reached this engagement" });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(f.repo, {})));
  return { ...f, journal, runId, source };
}

const refundDispositions = [
  ["bootstrap-retry", {}],
  ["bootstrap-failover", {}],
  ["channel-suspect", {}],
  ["capacity-requeue", {}],
  ["provider-death-requeue", {}],
  ["capacity-failover", { repairContinues: true }],
  ["channel-exclusion", { repairContinues: true }],
] as const;

test.each([
  ...refundDispositions,
  ["dispatch reserved", {}],
  ["legacy dispatch", {}],
  ["unrelated channel-suspect", {}],
  ["unrelated capacity-requeue", {}],
  ["charged failure", {}],
  ["settled success", {}],
] as const)("only a matching refund rewinds dispatch accounting and routing (%s)", async (disposition, data) => {
  const { journal, source } = await fundedReviewRepair("run-refund-journal", [], false);
  const fallback = { adapter: "other", model: "o-1", channel: source.channel, tier: source.tier };
  journal.append("gate-fingerprint-cap", "T1", { gate: "review", channel: AUTHOR, occurrences: 2 });
  journal.append("consult-verdict", "T1", { action: "reroute", bannedChannel: AUTHOR });
  const launch = { attempt: 1, workerDispatchOrdinal: 1, nonce: "refund-test" };
  const dispatchOnly = disposition === "dispatch reserved" || disposition === "legacy dispatch";
  const refunded = refundDispositions.some(([event]) => event === disposition);
  const dispatch = disposition === "legacy dispatch" ? { attempt: launch.attempt } : launch;
  journal.append("task-dispatch", "T1", { ...dispatch, assignment: fallback, routingHints: { pin: { via: "other", model: "o-1" } } });
  if (!dispatchOnly) {
    journal.append("worker-launch", "T1", launch);
    // A startup banner is published before worker-result. Other retry dispositions follow it.
    if (disposition === "channel-suspect" || disposition === "unrelated channel-suspect") {
      journal.append("channel-suspect", "T1", { ...launch, nonce: disposition === "channel-suspect" ? launch.nonce : "wrong-launch", channel: channelKey(fallback) });
    }
    journal.append("worker-result", "T1", { ok: disposition === "settled success", summary: disposition });
    if (refunded && disposition !== "channel-suspect") {
      journal.append(disposition, "T1", { ...launch, ...data, channel: channelKey(fallback) });
    }
    if (disposition === "unrelated capacity-requeue") {
      journal.append("capacity-requeue", "T1", { ...launch, workerDispatchOrdinal: 0, channel: channelKey(fallback) });
    }
  }

  const events = journal.read();
  const state = journal.replayResumeState().get("T1");
  expect(state?.attempts).toBe(refunded ? 1 : 2);
  expect(state?.tried).toEqual(refunded ? [AUTHOR] : [AUTHOR, channelKey(fallback)]);
  expect(lastRoutedDispatch(events, "T1")?.data.assignment).toEqual(refunded ? source : fallback);
  expect(state?.rerouteBan).toBe(refunded ? AUTHOR : undefined);
  if (!refunded) expect(state?.lastAssignment).toEqual(fallback);
  expect({
    retryBan: activeRetryBan(events, "T1", AUTHOR),
    repair: pendingRepairFindings(events, "T1"),
    brief: journaledFailureBrief(events, "T1"),
  }).toEqual(!refunded && !dispatchOnly ? { retryBan: undefined, repair: undefined, brief: [] } : {
    retryBan: "review",
    repair: "review: first.txt needs correction",
    brief: ["review: first.txt needs correction"],
  });
}, 120_000);

test.each([...refundDispositions, ["channel-exclusion", { uncharged: true }], ["scope-request", {}], ["scope-authoring", {}]] as const)(
  "R8 only a proved empty launch can rewind the attempt for %s %j", (event, data) => {
    const j = Journal.create(makeTestTempDir("turn-evidence-"), "run-turn-evidence");
    const assignment = { adapter: "fake", model: "fake-2", channel: "sub", tier: "mid" };
    for (const commitsAhead of [0, 1, undefined]) {
      const task = "T" + (commitsAhead ?? 2);
      const id = { attempt: 1, workerDispatchOrdinal: 3, nonce: "current" };
      const observation = { ...id, commitsAhead };
      j.append("repair-attempt", task, { gates: ["lint"], findings: "lint: repair" });
      j.append("task-dispatch", task, { ...id, assignment });
      j.append("worktree-recreation", task, { carried: ["old"] });
      j.append("worker-launch", task, { ...id, launchHead: "old" });
      if (event !== "channel-suspect") j.append("worker-result", task, observation);
      j.append(event, task, { ...data, ...id, channel: SUCCESSOR, ...(event === "channel-suspect" && observation) });
      const state = j.replayResumeState().get(task)!;
      expect.soft(state.attempts).toBe(commitsAhead === 0 ? 0 : 1);
      if (event === "channel-suspect") expect.soft(state.suspectChannels).toEqual([SUCCESSOR]);
      if (commitsAhead !== 0) {
        expect.soft(state.tried).toEqual([SUCCESSOR]);
        expect.soft(pendingRepairFindings(j.read(), task)).toBeUndefined();
        expect.soft(lastRoutedDispatch(j.read(), task)?.data.assignment).toEqual(assignment);
      }
    }
  });

test("R8 mismatched launch evidence cannot refund a spent turn or mark another seat suspect", () => {
  const j = Journal.create(makeTestTempDir("turn-stale-"), "run-turn-stale");
  const assignment = { adapter: "fake", model: "fake-2", channel: "sub", tier: "mid" };
  const id = { attempt: 1, workerDispatchOrdinal: 4, nonce: "live" };
  j.append("task-dispatch", "T1", { ...id, assignment });
  j.append("worker-launch", "T1", { ...id, launchHead: "old" });
  j.append("worker-result", "T1", { ...id, commitsAhead: 1 });
  j.append("channel-suspect", "T1", { ...id, channel: AUTHOR, commitsAhead: 0 });
  j.append("worker-result", "T1", { ...id, nonce: "stale", commitsAhead: 0 });
  j.append("capacity-requeue", "T1", id);
  const state = j.replayResumeState().get("T1")!;
  expect(state.attempts).toBe(1);
  expect(state.suspectChannels).toBeUndefined();
});

test.each(["scope-authoring", "scope-request"] as const)("R9 a committed %s spends the launch without charging the worker", async (event) => {
  const predicted = event === "scope-authoring";
  const path = "tests/a.test.ts";
  const { repo, fake } = setupRepo([T("T1", { files: ["src/a.ts"], gates: ["build", "test", "lint", "evidence", "scope"] })], {
    tasks: { T1: [{
      shell: `echo work >> src/a.ts && ${predicted ? `echo edit >> ${path} && ` : ""}${COMMIT} work`,
      result: { ok: predicted, summary: predicted ? "worked" : `Cannot edit ${path} outside files[] allowlist` },
      usage: { input: 10, output: 2 },
    }] },
  });
  mkdirSync(join(repo, "tests"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, path), 'import "../src/a.js";\n');
  git(repo, "add", "src", "tests");
  git(repo, "commit", "--no-gpg-sign", "-m", "collateral");
  const runId = "run-spent-scope";
  await runDaemon(repo, { adapters: [fake], runId, approvalWindowMs: 1 });
  const journal = Journal.open(repo, runId);
  const rows = journal.read();
  expect(rowsOf(rows, "worker-result")[0]?.data.commitsAhead).toBe(1);
  const classification = rowsOf(rows, event)[0]!;
  expect(classification.data).toMatchObject(predicted ? { predicted: [path], meteredDispatches: 1 } : { source: "diagnostic" });
  expect.soft(classification.data.chargeable).toBe(false);
  const parked = journal.readTelemetry().find((r) => r.taskId === "T1");
  expect.soft(parked).toMatchObject({ attempts: 0, gateFails: 0, tokens: { input: 10, output: 2 } });
  expect.soft(parked?.meteredAttempts).toBeUndefined();
  expect.soft(journal.replayResumeState().get("T1")).toMatchObject({ attempts: 0, tried: [] });
  expect.soft(journal.classifiedDispatch("T1")?.assignment).toEqual(rowsOf(rows, "task-dispatch")[0]?.data.assignment);
  expect(lastRoutedDispatch(rows, "T1")).toBe(rowsOf(rows, "task-dispatch")[0]);
}, 120_000);

test.each(["current", "legacy", "unrelated"] as const)("R9 a recheck repair counts only its launch's preserved edits (%s)", (mode) => {
  const j = Journal.create(makeTestTempDir("preserved-turn-"), "run-preserved-turn");
  const assignment = { adapter: "fake", model: "fake-2", channel: "sub", tier: "mid" };
  const id = { attempt: 0, workerDispatchOrdinal: 2, nonce: "current" };
  const ref = "refs/tickmarkr/preserved/" + "b".repeat(40);
  const snapshot = { ref, producer: SUCCESSOR, producerAttempt: 0 };
  j.append("task-human", "T1", { kind: "infra" });
  j.append("task-approved", "T1", { release: "recheck", park: j.newestBinding("T1") });
  j.append("recheck-battery", "T1", { pass: false });
  j.append("repair-attempt", "T1", { gates: ["lint"], findings: "lint: fix", recheckApprovalLine: 2 });
  j.append("task-dispatch", "T1", { ...id, assignment });
  j.append("worktree-preserved", "T1", snapshot); // previous checkout, before launch
  const launchHead = "a".repeat(40);
  j.append("worker-launch", "T1", mode === "legacy" ? { ...id, launchHead } : { ...id, measuresCommitsAhead: true });
  if (mode === "unrelated") {
    j.append("worktree-preserved", "T2", snapshot);
    j.append("worktree-preserved", "T1", { ...snapshot, nonce: "stale" });
    j.append("worktree-preserved", "T1", { ...snapshot, workerDispatchOrdinal: 1 });
    j.append("worktree-preserved", "T1", { ...snapshot, producerAttempt: 1 });
    j.append("worktree-preserved", "T1", { ...snapshot, producer: AUTHOR });
    j.append("worktree-preserved", "T1", { ...snapshot, launchHead, ref: "refs/tickmarkr/preserved/" + launchHead });
  } else {
    j.append("worktree-preserved", "T1", mode === "legacy" ? snapshot : { ...id, ...snapshot, launchHead });
  }
  j.append("worker-result", "T1", { ...id, commitsAhead: 0 });
  j.append("capacity-requeue", "T1", { ...id, assignment });
  const spent = mode !== "unrelated";
  expect.soft(j.replayResumeState().get("T1")?.attempts).toBe(Number(spent));
  expect.soft(pendingRepairFindings(j.read(), "T1")).toBe(spent ? undefined : "lint: fix");
  expect.soft(lastRoutedDispatch(j.read(), "T1")?.data.assignment).toEqual(spent ? assignment : undefined);
});

const capacityExit = { shell: "echo 'Selected model is at capacity'; exit 1" };

test.each(
  (["retry ban", "consult ban", "new pin"] as const).flatMap((rule) => [
    { rule, disposition: null, restart: false },
    ...(["bootstrap-retry", "capacity-requeue"] as const).flatMap((disposition) => [
      { rule, disposition, restart: false }, { rule, disposition, restart: true },
    ]),
  ]),
)("a repair keeps its $rule through $disposition (restart: $restart)", async ({ rule, disposition, restart }) => {
  const { repo, fake, journal, runId } = await fundedReviewRepair(
    "run-refunded-repair-route", [fix], false, ["openai", "anthropic"], ["fake-2"],
  );
  const fallback = "other:o-1";
  const steps = disposition ? [disposition === "bootstrap-retry" ? BOOTSTRAP_DEATH : capacityExit, fix] : [fix];
  const script = join(makeTestTempDir("refund-fallback-"), "script.json");
  writeFileSync(script, JSON.stringify({ tasks: { T1: steps } }));
  const other = new FakeAdapter(script);
  other.id = "other";
  other.vendor = "openai";
  other.channels = () => [{ adapter: "other", model: "o-1", channel: "sub", tier: "frontier", vendor: "openai" }];
  other.probe = async () => ({ installed: true, authed: true, version: "fake", models: ["o-1"], modelAuth: authedModels(["o-1"]) });

  if (rule === "retry ban") journal.append("gate-fingerprint-cap", "T1", { gate: "review", channel: AUTHOR, occurrences: 2 });
  if (rule === "consult ban") journal.append("consult-verdict", "T1", { action: "reroute", bannedChannel: AUTHOR });
  if (rule === "new pin") {
    const graph = loadGraph(repo);
    graph.tasks[0]!.routingHints = { pin: { via: "other", model: "o-1" } };
    saveGraph(repo, graph);
  }

  const before = journal.read().length;
  const resume = () => runDaemon(repo, { adapters: [fake, other], runId, resume: true, graphChanged: rule === "new pin", approvalWindowMs: 1 });
  setBootstrapBackoffMsForTests(20);
  setCapacityBackoffMsForTests(20);
  try {
    if (restart) {
      const append = Journal.prototype.append;
      const crash = new Error("simulated stop after the refund");
      let stopped = false;
      const spy = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
        if (stopped) throw crash;
        const row = append.apply(this, args);
        if (args[0] === disposition && args[1] === "T1") stopped = true;
        return row;
      });
      try {
        await expect(resume()).rejects.toThrow(crash.message);
      } finally {
        spy.mockRestore();
      }
      expect(journal.read().at(-1)?.event).toBe(disposition);
    }
    const result = await resume();
    const rows = journal.read().slice(before);
    if (disposition) expect(rowsOf(rows, disposition)).toHaveLength(1);
    expect(rowsOf(rows, "task-dispatch").map(dispatchedChannel)).toEqual(disposition ? [fallback, fallback] : [fallback]);
    expect(rowsOf(rows, "worker-launch").map((row) => row.data.retryMode)).toEqual(disposition ? ["repair", "repair"] : ["repair"]);
    expect(result.done).toEqual(["T1"]);
  } finally {
    resetBootstrapBackoffMsForTests();
    resetCapacityBackoffMsForTests();
  }
}, 120_000);

test.each(["unchanged base", "sibling merge"])("a judge-only leaf repair ignores sibling files (%s)", async (mode) => {
  const guide = "docs/guide.md";
  const lint = `test ! -f ${guide} || grep -q fixed ${guide}`;
  const { repo, fake } = setupRepo([T("T1", { files: [guide], gates: ["build", "test", "lint", "evidence", "scope", "review"] })],
    { tasks: { T1: [{ shell: `echo fixed > ${guide} && ${COMMIT} fix`, result: { ok: true, summary: "fixed" } }] } },
    `approvalWindowMs: 1\nvisibility: { llm: pane }\nreview: { required: false }\ngates: { lint: "${lint}" }\n`);
  const [source] = fake.channels(DEFAULT_CONFIG);
  fake.channels = () => [source!];
  fake.probe = async () => ({ installed: true, authed: true, version: "fake", models: [source!.model], modelAuth: authedModels([source!.model]) });
  const runId = "run-leaf-repair";
  const branch = `tickmarkr/${runId}`;
  const baseRef = git(repo, "rev-parse", "HEAD");
  git(repo, "branch", branch, baseRef);
  const driver = new SubprocessDriver();
  const wt = await driver.worktree(repo, `${branch}--T1`, baseRef);
  mkdirSync(join(wt, "docs"));
  writeFileSync(join(wt, guide), "draft\n");
  git(wt, "add", guide);
  git(wt, "commit", "--no-gpg-sign", "-m", "draft");
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, { baseRef, branch, commands: { lint }, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
  journal.append("task-dispatch", "T1", { attempt: 0, base: baseRef, assignment: source });
  journal.append("worker-launch", "T1", { attempt: 0 });
  journal.append("worker-result", "T1", { ok: true, summary: "draft", deviations: [] });
  journal.phaseStart("T1", "gates");
  journal.append("gate-result", "T1", { gate: "lint", pass: false, details: "draft" });
  journal.append("repair-attempt", "T1", { repair: 1, charge: 1, gates: ["lint"], commits: 1, sourceAuthor: source, findings: "lint: draft" });
  if (mode === "sibling merge") {
    const sibling = await driver.worktree(repo, `${branch}--T2`, baseRef);
    mkdirSync(join(sibling, "src"));
    writeFileSync(join(sibling, "src/app.ts"), "export const x = 1;\n");
    git(sibling, "add", "src/app.ts");
    git(sibling, "commit", "--no-gpg-sign", "-m", "sibling");
    const tip = git(sibling, "rev-parse", "HEAD");
    git(repo, "update-ref", `refs/heads/${branch}`, tip);
    git(repo, "worktree", "remove", "--force", sibling);
    journal.append("merge", "T2", { commit: tip, tip, branch: `${branch}--T2` });
  }
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(repo, { lint })));
  const result = await runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
  expect(rowsOf(journal.read(), "repair-route")[0]?.data).toMatchObject({ phase: "dispatch", reviewOwed: false, channel: channelKey(source!) });
  expect(result.done).toEqual(["T1"]);
}, 120_000);

test.each(["no snapshot", "preserved snapshot"])("a removed worktree's uphold routes against the subject it would carry (%s)", async (mode) => {
  const { repo, fake } = fixture(["openai", "anthropic"], [fix], { lintGate: false });
  const [author, source] = fake.channels(DEFAULT_CONFIG);
  const runId = "run-uphold-removed-worktree";
  const branch = `tickmarkr/${runId}`;
  const baseRef = git(repo, "rev-parse", "HEAD");
  const wt = await new SubprocessDriver().worktree(repo, `${branch}--T1`, baseRef);
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, { baseRef, branch, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
  journal.append("task-dispatch", "T1", { attempt: 0, base: baseRef, assignment: author });
  journal.append("worker-launch", "T1", { attempt: 0 });
  let ref: string | undefined;
  if (mode === "preserved snapshot") {
    writeFileSync(join(wt, "first.txt"), "openai\n");
    ref = await preserveWorktree(wt, { channel: AUTHOR, attempt: 0 }, repo);
    expect(ref).toBeDefined();
    journal.append("worktree-preserved", "T1", { ref, producer: AUTHOR, producerAttempt: 0 });
  }
  git(repo, "worktree", "remove", "--force", wt);
  journal.append("worktree-removed", undefined, { task: "T1", dir: wt, head: baseRef, ref, by: "cleanup" });
  journal.append("task-dispatch", "T1", { attempt: 1, base: baseRef, assignment: source });
  journal.append("worker-result", "T1", { ok: true, summary: "work", deviations: [] });
  journal.phaseStart("T1", "gates");
  journal.append("gate-result", "T1", { gate: "review", pass: false, details: "fix" });
  journal.append("task-human", "T1", { kind: "gate-fail", reason: "review requires correction" });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(repo, {})));
  await approve([runId, "T1", "--uphold"], repo);
  const before = journal.read().length;
  const result = await runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
  const rows = journal.read().slice(before);
  const routed = rowsOf(rows, "repair-route")[0]?.data;
  if (ref) {
    expect(routed).toMatchObject({ uphold: true, source: SUCCESSOR, carriedAuthors: [AUTHOR], channel: null });
    expect(rowsOf(rows, "approval-refused")).toHaveLength(1);
    expect(rows.filter((row) => ["repair-attempt", "task-dispatch", "worker-launch", "worktree-recreation"].includes(row.event))).toEqual([]);
    expect(result.human).toEqual(["T1"]);
  } else {
    expect(routed).toMatchObject({ uphold: true, source: SUCCESSOR, carriedAuthors: [], channel: SUCCESSOR, reviewer: AUTHOR });
    expect(result.done).toEqual(["T1"]);
  }
}, 120_000);

test.each([
  { mode: "healthy startup" },
  { mode: "startup banner", disposition: "channel-suspect" },
  { mode: "adapter startup failure", disposition: "channel-exclusion" },
  { mode: "auth required", disposition: "channel-exclusion" },
  { mode: "startup banner", disposition: "channel-suspect", interrupt: true },
  { mode: "adapter startup failure", disposition: "channel-exclusion", interrupt: true },
] as const)(
  "an uphold stays on its author through $mode (restart: $interrupt)", async (scenario) => {
    const { mode } = scenario;
    const failure = mode === "startup banner" ? { shell: "echo 'Error: model_not_found'; exit 1" }
      : mode === "adapter startup failure" ? { shell: "echo 'API err'; exit 0" }
      : { shell: "echo 'authentication required'; exit 1" };
    const { repo, fake, journal, runId } = await fundedReviewRepair("run-uphold-startup",
      mode === "healthy startup" ? [fix] : [failure, fix], true, ["openai", "anthropic"]);
    if (mode === "startup banner") setStartupBannersForTests(fake, [/^Error: model_not_found$/]);
    if (mode === "adapter startup failure") {
      const parse = fake.parse.bind(fake);
      fake.parse = (out, nonce) => {
        const parsed = parse(out, nonce);
        return parsed.ok ? parsed : { ...parsed, cause: "startup-failure" };
      };
    }
    await approve([runId, "T1", "--uphold"], repo);
    const before = journal.read().length;
    const resume = () => runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
    if ("interrupt" in scenario) {
      const append = Journal.prototype.append;
      let stopped = false;
      const crash = new Error(`simulated stop after ${scenario.disposition}`);
      const spy = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
        if (stopped) throw crash;
        const row = append.apply(this, args);
        if (args[0] === scenario.disposition && args[1] === "T1") stopped = true;
        return row;
      });
      try {
        await expect(resume()).rejects.toThrow(crash.message);
      } finally {
        spy.mockRestore();
      }
      expect(journal.read().at(-1)?.event).toBe(scenario.disposition);
    }
    const result = await resume();
    const rows = journal.read().slice(before);
    if ("disposition" in scenario) expect(rowsOf(rows, scenario.disposition)).toHaveLength(1);
    expect(rowsOf(rows, "task-dispatch").map(dispatchedChannel), "only the author can receive the uphold").toEqual([AUTHOR]);
    if (mode === "healthy startup") {
      expect(result.done).toEqual(["T1"]);
    } else {
      expect(rowsOf(rows, "repair-route").at(-1)?.data).toMatchObject({ uphold: true, source: AUTHOR, channel: null });
      expect(result.human).toEqual(["T1"]);
      expect(permittedDecisionVerbs(newestPark(journal.read(), "T1"))).toEqual(["waive", "uphold", "recheck"]);
      expect(journal.replayResumeState().get("T1")?.attempts).toBe(2);
    }
  }, 120_000,
);

test.each(["fallback starts", "fallback exhausts bootstrap"])("an ordinary repair routes after bootstrap (%s)", async (mode) => {
  const { repo, fake } = fixture(["openai", "anthropic"], [fix]);
  const fleet = fake.channels(DEFAULT_CONFIG).map((seat): BillingChannel => ({ ...seat, channel: "api" }));
  fake.channels = () => fleet;
  const [author, source] = fleet;
  const runId = "run-repair-bootstrap-failover";
  const branch = `tickmarkr/${runId}`;
  const baseRef = git(repo, "rev-parse", "HEAD");
  const wt = await new SubprocessDriver().worktree(repo, `${branch}--T1`, baseRef);
  writeFileSync(join(wt, "first.txt"), "work\n");
  git(wt, "add", "first.txt");
  git(wt, "commit", "--no-gpg-sign", "-m", "work");
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, { baseRef, branch, commands: { lint: LINT_COMMAND }, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
  journal.append("task-dispatch", "T1", { attempt: 0, base: baseRef, assignment: author });
  journal.append("worker-launch", "T1", { attempt: 0 });
  journal.append("quota-failover", "T1", { from: AUTHOR, to: SUCCESSOR });
  journal.append("task-dispatch", "T1", { attempt: 1, base: baseRef, assignment: source });
  journal.append("worktree-recreation", "T1", { carried: [git(wt, "rev-parse", "HEAD")] });
  journal.append("worker-launch", "T1", { attempt: 1 });
  journal.append("worker-result", "T1", { ok: true, summary: "carried", deviations: [] });
  journal.phaseStart("T1", "gates");
  journal.append("gate-result", "T1", { gate: "lint", pass: false, details: "fix" });
  journal.append("repair-attempt", "T1", { repair: 1, charge: 1, gates: ["lint"], commits: 1, sourceAuthor: source, findings: "lint: fix" });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(repo, { lint: LINT_COMMAND })));

  const fallbackKey = "other:o-1";
  const script = join(makeTestTempDir("repair-fallback-"), "script.json");
  writeFileSync(script, JSON.stringify({ tasks: { T1: mode === "fallback starts" ? [fix] : [BOOTSTRAP_DEATH, BOOTSTRAP_DEATH] } }));
  const fallback = new FakeAdapter(script);
  fallback.id = "other";
  fallback.vendor = "openai";
  fallback.channels = () => [{ adapter: "other", model: "o-1", channel: "sub", tier: "frontier", vendor: "openai" }];
  fallback.probe = async () => ({ installed: true, authed: true, version: "fake", models: ["o-1"], modelAuth: authedModels(["o-1"]) });

  const before = journal.read().length;
  setBootstrapBackoffMsForTests(20);
  try {
    const result = await runDaemon(repo, { adapters: [fake, fallback], runId, resume: true, approvalWindowMs: 1 });
    const rows = journal.read().slice(before);
    expect(rowsOf(rows, "repair-route")[0]?.data).toMatchObject({ source: SUCCESSOR, channel: fallbackKey, reviewer: SUCCESSOR });
    if (mode === "fallback exhausts bootstrap") {
      expect(rowsOf(rows, "bootstrap-retry")).toHaveLength(1);
      expect(rowsOf(rows, "bootstrap-failover")).toHaveLength(1);
      expect(rowsOf(rows, "task-dispatch").map(dispatchedChannel)).toEqual([fallbackKey, fallbackKey, AUTHOR]);
      expect(rowsOf(rows, "repair-route").filter((row) => row.data.phase === "dispatch").map((row) => row.data.channel))
        .toEqual([fallbackKey, fallbackKey, AUTHOR]);
      expect(rowsOf(rows, "repair-attempt")).toEqual([]);
    }
    expect(result.done).toEqual(["T1"]);
  } finally {
    resetBootstrapBackoffMsForTests();
  }
}, 120_000);

test.each(["exhausts bootstrap retries", "resumes after a bootstrap refund", "recovers on the same channel"] as const)(
  "a review-round-cap uphold %s without advancing the author ladder", async (mode) => {
    const exhausted = mode === "exhausts bootstrap retries";
    const interrupted = mode === "resumes after a bootstrap refund";
    const f = await fundedReviewRepair(`run-uphold-bootstrap-${exhausted ? "exhausted" : interrupted ? "resumed" : "recovered"}`,
      [BOOTSTRAP_DEATH, exhausted ? BOOTSTRAP_DEATH : fix], true);
    const { journal, repo, runId } = f;
    const fallbackPath = join(makeTestTempDir("uphold-fallback-"), "script.json");
    writeFileSync(fallbackPath, JSON.stringify({ tasks: { T1: [fix] } }));
    const fallback = new FakeAdapter(fallbackPath);
    fallback.id = "other";
    fallback.vendor = "google";
    fallback.channels = () => [{ adapter: "other", model: "o-1", channel: "api", tier: "frontier", vendor: "google" }];
    fallback.probe = async () => ({ installed: true, authed: true, version: "fake", models: ["o-1"], modelAuth: authedModels(["o-1"]) });
    fallback.headlessCommand = f.fake.headlessCommand;
    const resume = () => runDaemon(repo, { adapters: [f.fake, fallback], runId, resume: true, approvalWindowMs: 1 });
    await approve([runId, "T1", "--uphold"], repo);
    expect(pendingRepairFindings(journal.read(), "T1")).toBe("review: first.txt needs correction");
    const before = journal.read().length;
    let result: Awaited<ReturnType<typeof resume>>;
    let resumedAt = before;
    setBootstrapBackoffMsForTests(50);
    try {
      if (interrupted) {
        const append = Journal.prototype.append;
        let dead = false;
        const crash = new Error("simulated stop after the bootstrap refund");
        const spy = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
          if (dead) throw crash;
          const row = append.apply(this, args);
          if (args[0] === "bootstrap-retry" && args[1] === "T1") dead = true;
          return row;
        });
        try {
          await expect(resume()).rejects.toThrow(crash.message);
        } finally {
          spy.mockRestore();
        }
        expect(journal.read().at(-1)?.event).toBe("bootstrap-retry");
        journal.append("gate-fingerprint-cap", "T1", { gate: "review", channel: AUTHOR, occurrences: 2 });
        resumedAt = journal.read().length;
      }
      result = await resume();
    } finally {
      resetBootstrapBackoffMsForTests();
    }
    const rows = journal.read().slice(before);
    expect(rowsOf(rows, "bootstrap-retry").map((row) => row.data.channel)).toEqual([AUTHOR]);
    if (exhausted) {
      expect(rowsOf(rows, "bootstrap-failover").map((row) => row.data.to), "uphold must never select a bootstrap fallback").toEqual([null]);
    }
    if (interrupted) {
      const replay = journal.read().slice(resumedAt);
      expect(rowsOf(replay, "repair-route").at(-1)?.data, `the resumed uphold must refuse a banned author (${replay.map((row) => row.event).join(", ")})`).toMatchObject({
        uphold: true, source: AUTHOR, channel: null,
      });
    }
    expect(rowsOf(rows, "task-dispatch").map(dispatchedChannel), "every uphold dispatch must stay on its author").toEqual(
      interrupted ? [AUTHOR] : [AUTHOR, AUTHOR],
    );
    expect(rowsOf(rows, "repair-attempt")).toEqual([]);
    if (exhausted || interrupted) {
      expect(result.human).toEqual(["T1"]);
      expect(journal.replayResumeState().get("T1")?.attempts).toBe(2);
      const park = newestPark(journal.read(), "T1");
      expect(park?.reason).toContain(AUTHOR);
      expect(park?.reason).toMatch(/reviewer pool|independent review/);
      expect(permittedDecisionVerbs(park)).toEqual(["waive", "uphold", "recheck"]);
    } else {
      expect(result.done).toEqual(["T1"]);
    }
  }, 120_000,
);

test.each(["none", "interrupted", "refunded"])("a refused review repair keeps its decision verbs (%s dispatch)", async (dispatch) => {
  const f = await fundedReviewRepair(`run-review-refused-${dispatch}`, [], false);
  const { journal, repo, runId, source } = f;
  if (dispatch !== "none") journal.append("task-dispatch", "T1", { attempt: 1, assignment: source, retryMode: "repair" });
  if (dispatch === "refunded") journal.append("capacity-requeue", "T1", { attempt: 1, assignment: source });
  f.withdraw("fake-3"); // Only the author's vendor remains, so a funded repair cannot be routed.
  const before = journal.read().length;
  const result = await runDaemon(repo, { adapters: [f.fake], runId, resume: true, approvalWindowMs: 1 });
  const rows = journal.read().slice(before);
  expect(result.human).toEqual(["T1"]);
  expect(rowsOf(rows, "repair-route").at(-1)?.data).toMatchObject({ phase: "dispatch", source: AUTHOR, channel: null });
  expect(rowsOf(rows, "task-dispatch")).toEqual([]);
  expect(rowsOf(rows, "worker-launch")).toEqual([]);
  const park = newestPark(journal.read(), "T1");
  expect(permittedDecisionVerbs(park), "a route refusal must still offer the review decisions").toEqual(["waive", "uphold", "recheck"]);
  await approve([runId, "T1", "--waive"], repo);
  const { events, lines } = journal.readSourced();
  const decision = rowsOf(events, "task-approved").at(-1)!;
  expect(decision.data).toMatchObject({ release: "gate-satisfied", gate: "review" });
  expect(foldDecisions(events).effective.has(lines[events.indexOf(decision)]!)).toBe(true);
}, 120_000);

test("a consult's adapter exclusion bars repair routing without turning a recheck into a bootstrap park", async () => {
  const made = setupRepo([T("T1", { files: ["work.txt"], gates: ["build", "test", "lint", "evidence", "scope"] })],
    { tasks: { T1: [] } }, "approvalWindowMs: 1\ngates: { test: 'test -f work.txt' }\n");
  const runId = "run-consult-recheck";
  const baseRef = git(made.repo, "rev-parse", "HEAD");
  const branch = `tickmarkr/${runId}`;
  const wt = await new SubprocessDriver().worktree(made.repo, `${branch}--T1`, baseRef);
  writeFileSync(join(wt, "work.txt"), "work");
  git(wt, "add", "work.txt");
  git(wt, "commit", "--no-gpg-sign", "-m", "work");
  const journal = Journal.create(made.repo, runId);
  const seat = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
  journal.append("run-start", undefined, { baseRef, branch, commands: { test: "test -f work.txt" }, graphDefinitionHash: graphDefinitionHash(loadGraph(made.repo)) });
  journal.append("task-dispatch", "T1", { attempt: 0, assignment: seat });
  journal.append("worker-launch", "T1", { attempt: 0 });
  journal.append("consult-verdict", "T1", { action: "reroute", excludeAdapter: "fake", bannedChannel: "fake:fake-1" });
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: seat });
  journal.append("worker-launch", "T1", { attempt: 1 });
  journal.append("worker-result", "T1", { ok: true, summary: "work", deviations: [] });
  journal.phaseStart("T1", "gates");
  journal.append("gate-result", "T1", { gate: "test", pass: false, details: "work.txt missing" });
  journal.append("task-human", "T1", { kind: "gate-fail", reason: "test failed" });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(made.repo, {})));
  // The exclusion is the consult's, recorded apart from any bootstrap failover.
  expect(journal.replayResumeState().get("T1")).toMatchObject({ consultAdapters: ["fake"] });
  expect(journal.replayResumeState().get("T1")?.escalatedAdapters).toBeUndefined();
  await approve([runId, "T1", "--recheck", "--by", "op"], made.repo);
  const before = journal.read().length;
  await runDaemon(made.repo, { adapters: [made.fake], runId, resume: true, approvalWindowMs: 1 });
  const rows = journal.read().slice(before);
  expect(rowsOf(rows, "recheck-battery")).toHaveLength(1);
  expect(rowsOf(rows, "task-human").filter((row) => row.data.cause === "bootstrap")).toEqual([]);
}, 120_000);

test("a pin a resumed dispatch has enacted no longer locks later repairs onto it, so a lawful fallback still preserves review", async () => {
  const f = fixture(["openai", "anthropic", "openai"], [carry, fix]);
  const graph = loadGraph(f.repo);
  graph.tasks[0]!.routingHints = { pin: { via: "fake", model: "fake-2" } };
  saveGraph(f.repo, graph);
  const runId = "run-enacted-pin";
  const baseRef = git(f.repo, "rev-parse", "HEAD");
  const branch = `tickmarkr/${runId}`;
  const wt = await new SubprocessDriver().worktree(f.repo, `${branch}--T1`, baseRef);
  writeFileSync(join(wt, "first.txt"), "work");
  git(wt, "add", "first.txt");
  git(wt, "commit", "--no-gpg-sign", "-m", "first");
  const journal = Journal.create(f.repo, runId);
  journal.append("run-start", undefined, { baseRef, branch, commands: { lint: LINT_COMMAND }, graphDefinitionHash: graphDefinitionHash(loadGraph(f.repo)) });
  // Attempt 0 ran before the pin was added and authored first.txt.
  journal.append("task-dispatch", "T1", { attempt: 0, routingHints: {}, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } });
  journal.append("worker-launch", "T1", { attempt: 0 });
  journal.append("worker-result", "T1", { ok: false, summary: "stopped", deviations: [] });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(f.repo, {})));
  const result = await runDaemon(f.repo, { adapters: [f.fake], runId, resume: true, approvalWindowMs: 1 });
  const rows = journal.read();
  expect(rowsOf(rows, "restore-rerouted")[0]?.data).toMatchObject({ reason: "pin changed", to: SUCCESSOR });
  expect(rowsOf(rows, "repair-route")[0]?.data).toMatchObject({
    phase: "fund", source: SUCCESSOR, carriedAuthors: [AUTHOR], channel: ALTERNATIVE, reviewer: SUCCESSOR,
  });
  expect(rowsOf(rows, "task-dispatch").map(workerModel)).toEqual(["fake-1", "fake-2", "fake-3"]);
  expect(result.done).toEqual(["T1"]);
}, 120_000);

test("a refused uphold is decided on the parked subject before any recreation, so a conflicting carry cannot drop a carried author or the work", async () => {
  const f = fixture(["openai", "anthropic"], [fix], { lintGate: false });
  const runId = "run-uphold-conflicting-carry";
  const baseRef = git(f.repo, "rev-parse", "HEAD");
  const branch = `tickmarkr/${runId}`;
  const inner = new SubprocessDriver();
  const wt = await inner.worktree(f.repo, `${branch}--T1`, baseRef);
  writeFileSync(join(wt, "first.txt"), "work");
  git(wt, "add", "first.txt");
  git(wt, "commit", "--no-gpg-sign", "-m", "first");
  const authored = git(wt, "rev-parse", "HEAD");
  const journal = Journal.create(f.repo, runId);
  journal.append("run-start", undefined, { baseRef, branch, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(f.repo)) });
  journal.append("task-dispatch", "T1", { attempt: 0, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } });
  journal.append("worker-result", "T1", { ok: true, summary: "first", deviations: [] });
  // The anthropic seat carried the openai commit into the reviewed subject.
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: { adapter: "fake", model: "fake-2", channel: "sub", tier: "frontier" } });
  journal.append("worktree-recreation", "T1", { carried: [authored] });
  journal.append("worker-result", "T1", { ok: true, summary: "carried", deviations: [] });
  journal.phaseStart("T1", "gates");
  journal.append("gate-result", "T1", { gate: "review", pass: false, details: "first.txt needs correction" });
  journal.append("task-human", "T1", { kind: "gate-fail", reason: "review requires correction" });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(f.repo, {})));
  // Any recreation lands a conflicting commit first, so carrying the openai commit would drop it.
  let recreations = 0;
  const driver = Object.assign(Object.create(Object.getPrototypeOf(inner)) as SubprocessDriver, inner, {
    async worktree(root: string, name: string, base: string) {
      const made = await inner.worktree(root, name, base);
      if (name.endsWith("--T1")) {
        recreations++;
        execFileSync("sh", ["-c", "printf 'clobber\\n' > first.txt && git add -A && git commit -q --no-gpg-sign -m clobber"], { cwd: made });
      }
      return made;
    },
  });
  const before = journal.read().length;
  await approve([runId, "T1", "--uphold"], f.repo);
  await runDaemon(f.repo, { adapters: [f.fake], runId, resume: true, approvalWindowMs: 1, driver });
  const rows = journal.read().slice(before);
  expect(rowsOf(rows, "repair-route")[0]?.data).toMatchObject({ uphold: true, source: SUCCESSOR, carriedAuthors: [AUTHOR], channel: null });
  expect(rowsOf(rows, "approval-refused")).toHaveLength(1);
  expect(rows.filter((row) => ["worktree-recreation", "work-loss", "repair-cancelled", "task-dispatch", "worker-launch"].includes(row.event))).toEqual([]);
  expect(recreations).toBe(0);
  expect(git(f.repo, "rev-parse", `${branch}--T1`)).toBe(authored);
}, 120_000);

test.each(["available", "unavailable", "interrupted", "refunded", "no seed", "stale"] as const)(
  "an %s uphold scope grant leaves only the admitted projection",
  async (mode) => {
    const f = await fundedReviewRepair(`run-uphold-grant-${mode.replaceAll(" ", "-")}`, [fix], true);
    const { repo, fake, journal, runId, source } = f;
    const graphPath = join(repo, ".tickmarkr", "graph.json");
    const existing = loadGraph(repo);
    existing.tasks[0]!.status = "human";
    saveGraph(repo, existing);
    const before = readFileSync(graphPath);
    const hint = "tests/pin.test.ts";
    journal.append("gate-result", "T1", { gate: "review", pass: false, details: "review requires correction" });
    journal.append("task-human", "T1", { kind: "gate-fail", repairHint: [hint] });
    if (mode === "no seed") {
      const path = join(journal.dir, "journal.jsonl");
      writeFileSync(path, readFileSync(path, "utf8").trimEnd().split("\n")
        .map((line) => {
          const row = JSON.parse(line) as JournalEvent;
          if (row.event === "task-dispatch") delete row.data.assignment;
          return JSON.stringify(row);
        }).join("\n") + "\n");
    }
    await approve([runId, "T1", "--uphold", "--files", hint], repo);
    const approval = journal.read().find((row) => row.event === "task-approved")!;
    if (mode === "stale") {
      journal.append("gate-result", "T1", { gate: "review", pass: false, details: "newer review red" });
      journal.append("task-human", "T1", { kind: "gate-fail" });
    }
    if (mode === "interrupted" || mode === "refunded") {
      journal.append("task-dispatch", "T1", { assignment: source, attempt: 0 });
    }
    if (mode === "refunded") {
      journal.append("worker-launch", "T1", { attempt: 0 });
      journal.append("capacity-requeue", "T1", { attempt: 0, assignment: source });
    }
    if (mode === "unavailable" || mode === "interrupted" || mode === "refunded") f.withdraw("fake-3");
    if (mode === "no seed") {
      f.withdraw("fake-1");
      f.withdraw("fake-2");
      f.withdraw("fake-3");
    }
    const resume = () => runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
    const outcome = await resume();
    if (mode === "available") {
      expect(outcome.done).toEqual(["T1"]);
      expect(loadGraph(repo).tasks[0]!.files).toContain(hint);
      return;
    }
    expect(outcome.human).toEqual(["T1"]);
    const rows = journal.read();
    const decisions = foldDecisions(rows);
    expect(decisions.effective.size).toBe(0);
    expect(decisions.refused.size).toBe(1);
    expect(loadGraph(repo).tasks[0]!.files).toEqual(existing.tasks[0]!.files);
    expect(readFileSync(graphPath)).toEqual(before);
    expect(recordedGraphDefinitionHash(rows)).toBe(graphDefinitionHash(loadGraph(repo)));
    expect(permittedDecisionVerbs(newestPark(rows, "T1"))).toEqual(["waive", "uphold", "recheck"]);
    expect(rowsOf(rows.slice(rows.findIndex((row) => row.ts === approval.ts && row.event === "task-approved") + 1), "repair-attempt")).toEqual([]);
    if (mode === "unavailable") {
      await approve([runId, "T1", "--waive"], repo);
      expect((await resume()).done).toEqual(["T1"]);
    }
  }, 120_000,
);

test.each(["capacity-requeue", "channel-suspect", "frontier suspect", "after battery", "spent"] as const)(
  "recheck repair uses the producing dispatch (%s)", async (mode) => {
    const f = mode === "frontier suspect"
      ? fixture(["openai", "anthropic"], [fix], { tiers: ["mid", "frontier"] })
      : fixture(["openai", "anthropic", "google"], [fix]);
    const { repo, fake } = f;
    const [author, replacement] = fake.channels(DEFAULT_CONFIG);
    const runId = `run-recheck-author-${mode.replaceAll(" ", "-")}`;
    const branch = `tickmarkr/${runId}`;
    const baseRef = git(repo, "rev-parse", "HEAD");
    const wt = await new SubprocessDriver().worktree(repo, `${branch}--T1`, baseRef);
    writeFileSync(join(wt, "first.txt"), "work\n");
    git(wt, "add", "first.txt");
    git(wt, "commit", "--no-gpg-sign", "-m", "landed");
    const head = git(wt, "rev-parse", "HEAD");
    const journal = Journal.create(repo, runId);
    const commands = { lint: LINT_COMMAND };
    journal.append("run-start", undefined, { baseRef, branch, commands, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
    journal.append("task-dispatch", "T1", { attempt: 0, assignment: author, base: baseRef });
    journal.append("worker-launch", "T1", { attempt: 0 });
    journal.append("worker-result", "T1", { ok: true, summary: "landed", deviations: [] });
    journal.phaseStart("T1", "gates");
    journal.append("gate-result", "T1", { gate: "lint", pass: false, commit: head, details: "missing fixed.txt" });
    if (mode !== "after battery") {
      const identity = { attempt: 1, workerDispatchOrdinal: 1, nonce: "recheck-refund" };
      journal.append("task-dispatch", "T1", { ...identity, assignment: replacement, base: baseRef });
      journal.append("worktree-recreation", "T1", { attempted: [head], carried: [head] });
      journal.append("worker-launch", "T1", identity);
      if (mode !== "spent") journal.append(mode === "frontier suspect" ? "channel-suspect" : mode,
        "T1", { ...identity, channel: SUCCESSOR, assignment: replacement });
    }
    journal.append("task-human", "T1", { kind: "infra" });
    writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(repo, commands)));
    await approve([runId, "T1", "--recheck", "--on-red", "repair"], repo);
    const resume = () => runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
    if (mode === "after battery") {
      const append = Journal.prototype.append;
      let stopped = false;
      const spy = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
        if (stopped) throw new Error("stopped after recheck battery");
        const row = append.apply(this, args);
        if (args[0] === "recheck-battery") stopped = true;
        return row;
      });
      try {
        await expect(resume()).rejects.toThrow("stopped after recheck battery");
      } finally {
        spy.mockRestore();
      }
    }
    await resume();
    const events = journal.read();
    expect(rowsOf(events, "repair-route").find((row) => row.data.phase === "fund")?.data).toMatchObject({
      source: mode === "spent" ? SUCCESSOR : AUTHOR,
      channel: mode === "spent" ? SUCCESSOR : AUTHOR,
      carriedAuthors: [AUTHOR],
    });
  }, 120_000,
);

test.each([true, false])("worktree preservation ignores a refunded producer (%s)", (refund) => {
  const { journal } = (() => {
    const repo = makeTestTempDir("refund-producer-");
    return { journal: Journal.create(repo, "run-refund-producer") };
  })();
  const assignment = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
  journal.append("task-dispatch", "T1", { attempt: 0, assignment });
  journal.append("worker-launch", "T1", { attempt: 0 });
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: { ...assignment, model: "fake-2" } });
  journal.append("worker-launch", "T1", { attempt: 1 });
  if (refund) journal.append("bootstrap-retry", "T1", { attempt: 1 });
  expect(knownProducer(journal.read(), "T1")).toEqual({ channel: refund ? AUTHOR : SUCCESSOR, attempt: refund ? 0 : 1 });
});

test.each(["interrupted", "refunded", "launched"])("a repair-route refusal inherits the gate while the repair is owed (%s)", (turn) => {
  const repo = makeTestTempDir("refund-park-verbs-");
  const journal = Journal.create(repo, "run-refund-park-verbs");
  journal.append("gate-result", "T1", { gate: "review", pass: false, details: "review red" });
  journal.append("task-human", "T1", { kind: "gate-fail" });
  journal.append("task-dispatch", "T1", { attempt: 0 });
  if (turn !== "interrupted") journal.append("worker-launch", "T1", { attempt: 0 });
  if (turn === "refunded") journal.append("capacity-requeue", "T1", { attempt: 0 });
  journal.append("repair-route", "T1", { phase: "dispatch", channel: null });
  journal.append("task-human", "T1", { kind: "gate-fail" });
  const rows = journal.read();
  expect(failedGateBeforePark(rows, "T1", rows.length - 1)).toBe(turn === "launched" ? undefined : "review");
});

test.each([
  { refund: true, launch: true },
  { refund: false, launch: true },
  { refund: true, launch: false },
  { refund: false, launch: false },
])("an unrefunded launch enacts an approved uphold (refund: $refund, launch: $launch)", async ({ refund, launch }) => {
  const { journal, repo, runId, source } = await fundedReviewRepair("run-uphold-spend", [], true);
  await approve([runId, "T1", "--uphold"], repo);
  journal.append("task-dispatch", "T1", { attempt: 0, assignment: source });
  journal.append("repair-dispatch", "T1", { attempt: 0 });
  if (launch) journal.append("worker-launch", "T1", { attempt: 0 });
  if (refund) journal.append("bootstrap-retry", "T1", { attempt: 0, assignment: source });
  const events = journal.read();
  const owed = refund || !launch;
  expect.soft(foldDecisions(events).open).toHaveLength(owed ? 1 : 0);
  expect.soft(pendingApprovalActions(events).get("T1")?.authority).toBe(owed ? "worker" : undefined);
  expect.soft(pendingReviewUphold(events, "T1")?.data.release).toBe(owed ? "review-upheld" : undefined);
  expect.soft(outstandingApprovals(events)).toEqual(owed ? ["T1"] : []);
});

test("restoring a legacy uphold recovers its brief but leaves the worker turn owed and revocable", () => {
  const journal = Journal.create(makeTestTempDir("legacy-uphold-"), "run-legacy-uphold");
  journal.append("task-dispatch", "T1", { attempt: 0 });
  journal.append("gate-result", "T1", { gate: "review", pass: false, details: "fix the review finding" });
  journal.append("task-approved", "T1", { release: "review-upheld" });
  journal.append("run-resume", undefined, {});
  expect(pendingReviewUphold(journal.read(), "T1")).toBeUndefined();

  journal.append("resume-restore", "T1", {});
  const restored = journal.read();
  expect(journal.replayResumeState(restored).get("T1")?.upheldFeedback).toBe("fix the review finding");
  expect(pendingReviewUphold(restored, "T1")).toBe(restored[2]);

  journal.append("approval-refused", "T1", { lines: [3] });
  expect(pendingReviewUphold(journal.read(), "T1")).toBeUndefined();
  expect(journal.replayResumeState().get("T1")?.upheldFeedback).toBeUndefined();
});

test.each(["interrupted", "refunded", "launched", "battery"])("a recheck stays owed until its battery or legacy launch (%s)", (turn) => {
  const journal = Journal.create(makeTestTempDir("recheck-dispatch-"), "run-recheck-dispatch");
  journal.append("task-human", "T1", { kind: "infra" });
  journal.append("task-approved", "T1", { release: "recheck", park: journal.newestBinding("T1") });
  journal.append("task-dispatch", "T1", { attempt: 0 });
  if (turn === "launched" || turn === "refunded") journal.append("worker-launch", "T1", { attempt: 0 });
  if (turn === "refunded") journal.append("bootstrap-retry", "T1", { attempt: 0 });
  if (turn === "battery") journal.append("recheck-battery", "T1", {});
  const events = journal.read();
  const owed = turn === "interrupted" || turn === "refunded";
  expect.soft(foldDecisions(events).open).toHaveLength(owed ? 1 : 0);
  expect.soft(pendingRechecks(events).has("T1")).toBe(owed);
  expect.soft(outstandingApprovals(events)).toEqual(owed ? ["T1"] : []);
});

test.each([true, false])("a refunded legacy worker keeps its battery owed (%s)", (refund) => {
  const journal = Journal.create(makeTestTempDir("refund-recheck-"), "run-refund-recheck");
  journal.append("task-human", "T1", { kind: "infra" });
  journal.append("task-approved", "T1", { release: "recheck", park: journal.newestBinding("T1") });
  journal.append("worker-launch", "T1", { attempt: 0 });
  if (refund) journal.append("bootstrap-retry", "T1", { attempt: 0 });
  expect(pendingRechecks(journal.read()).has("T1")).toBe(refund);
});

test.each([true, false])("a refunded dispatch keeps the previous subject and waiver (%s)", (refund) => {
  const journal = Journal.create(makeTestTempDir("refund-gate-replay-"), "run-refund-gate-replay");
  journal.append("task-dispatch", "T1", { attempt: 0 });
  journal.append("gate-result", "T1", { attempt: 0, gate: "review", pass: false, commit: "a".repeat(40) });
  journal.append("task-human", "T1", { kind: "gate-fail" });
  journal.append("task-approved", "T1", {
    release: "gate-satisfied", gate: "review", park: journal.newestBinding("T1"),
  });
  journal.append("task-dispatch", "T1", { attempt: 1 });
  if (refund) journal.append("capacity-requeue", "T1", { attempt: 1 });
  expect.soft(classifyTaskFailure(journal.read())).toBe(refund ? "gate-fail" : "dispatch");
  expect.soft(journal.replayCurrentAttemptGateResults().get("T1")?.commit).toBe(refund ? "a".repeat(40) : undefined);
  expect.soft(journal.replaySatisfiedGates().get("T1")).toBe(refund ? "review" : undefined);
});

test("recovering a refused legacy projection preserves a sibling admitted scope grant", async () => {
  const { repo } = setupRepo([T("T1", { files: ["first.txt"] }), T("T2", { files: ["second.txt"] })], { tasks: {} });
  const runId = "run-refused-with-sibling-grant";
  const journal = Journal.create(repo, runId);
  const original = loadGraph(repo);
  const hints = ["tests/first.test.ts", "tests/second.test.ts"];
  journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(original) });
  for (const [index, id] of ["T1", "T2"].entries()) {
    journal.append("gate-result", id, { gate: "review", pass: false, details: "review red" });
    journal.append("task-human", id, { kind: "gate-fail", repairHint: [hints[index]] });
    if (id === "T1") {
      await legacyScopeApproval(repo, journal, id, ["--uphold", "--files", hints[index]!]);
    } else {
      await approve([runId, id, "--uphold", "--files", hints[index]!], repo);
      admitPendingGrant(repo, journal, id);
    }
  }
  const { events, lines } = journal.readSourced();
  journal.append("approval-refused", "T1", { reason: "author withdrawn",
    lines: [lines[events.findIndex((row) => row.taskId === "T1" && row.event === "task-approved")]] });
  const projected = planResumeGraph(loadGraph(repo), journal, journal.read(), false);
  expect(projected.graph.tasks.map((task) => task.files)).toEqual([["first.txt"], ["second.txt", hints[1]]]);
  expect(projected.comparison.comparable).toBe(true);
  expect(planResumeGraph(projected.graph, journal, [...journal.read(), ...projected.rows], false).comparison.comparable).toBe(true);
});

test("a live scope grant is reverted when its uphold route is refused", async () => {
  const f = fixture(["openai", "anthropic"], [
    { shell: `echo work > first.txt && ${COMMIT} work`, result: { ok: true, summary: "landed" } },
    { shell: `echo second >> first.txt && ${COMMIT} second`, result: { ok: true, summary: "revised" } },
  ], { lintGate: false });
  const runId = "run-live-refused-grant";
  const hint = "tests/pin.test.ts";
  const headless = f.fake.headlessCommand.bind(f.fake);
  f.fake.headlessCommand = (file, model) => {
    const prompt = readFileSync(file, "utf8");
    if (!prompt.startsWith("TICKMARKR-REVIEW")) return headless(file, model);
    const prior = [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map((m) => m[1]);
    return `printf '%s\n' ${shq(JSON.stringify({ nonce: extractPromptNonce(prompt), approve: false, resolved: [], reraised: prior,
      findings: [{ note: "first.txt needs correction", severity: "material", ...(prior[0] ? { reraised: prior[0] } : {}) }] }))}`;
  };
  const path = join(f.repo, ".tickmarkr", "graph.json");
  let before: Buffer | undefined;
  let granted: Promise<string> | undefined;
  const run = await runDaemon(f.repo, {
    adapters: [f.fake], runId, approvalWindowMs: 600,
    narrate: (row) => {
      if (row.event !== "approval-window-start" || granted) return;
      const journal = Journal.open(f.repo, runId);
      before = readFileSync(path);
      journal.append("task-human", "T1", { kind: "gate-fail", repairHint: [hint] });
      journal.append("consult-verdict", "T1", { action: "reroute", bannedChannel: AUTHOR });
      granted = approve([runId, "T1", "--uphold", "--files", hint], f.repo);
    },
  });
  await granted;
  expect(run.human).toEqual(["T1"]);
  const journal = Journal.open(f.repo, runId);
  const events = journal.read();
  expect(rowsOf(events, "approval-refused")).toHaveLength(1);
  expect(readFileSync(path)).toEqual(before);
  expect(recordedGraphDefinitionHash(events)).toBe(graphDefinitionHash(loadGraph(f.repo)));
  expect(permittedDecisionVerbs(newestPark(events, "T1"))).toEqual(["waive", "uphold", "recheck"]);
  await approve([runId, "T1", "--waive"], f.repo);
  expect((await runDaemon(f.repo, { adapters: [f.fake], runId, resume: true, approvalWindowMs: 1 })).done).toEqual(["T1"]);
}, 120_000);

test.each(["unreadable census", "refused repair", "interrupted funding", "settled recheck"] as const)(
  "recheck scope survives only a settled decision (%s)", async (mode) => {
    const f = fixture(["openai", "anthropic"], [fix]);
    const runId = `run-recheck-scope-${mode.replaceAll(" ", "-")}`;
    const { repo, fake } = f;
    const branch = `tickmarkr/${runId}`;
    const baseRef = git(repo, "rev-parse", "HEAD");
    const wt = await new SubprocessDriver().worktree(repo, `${branch}--T1`, baseRef);
    writeFileSync(join(wt, "first.txt"), "work");
    git(wt, "add", ".");
    git(wt, "commit", "--no-gpg-sign", "-m", "landed");
    const graph = loadGraph(repo);
    graph.tasks[0]!.status = "human";
    saveGraph(repo, graph);
    const path = join(repo, ".tickmarkr", "graph.json");
    const before = readFileSync(path);
    const hint = "tests/pin.test.ts";
    const journal = Journal.create(repo, runId);
    const commands = { lint: LINT_COMMAND };
    journal.append("run-start", undefined, { baseRef, branch, commands, graphDefinitionHash: graphDefinitionHash(graph) });
    journal.append("task-dispatch", "T1", { attempt: 0, base: baseRef, assignment: fake.channels(DEFAULT_CONFIG)[0] });
    journal.append("worker-launch", "T1", { attempt: 0 });
    journal.append("worker-result", "T1", { ok: true, summary: "landed", deviations: [] });
    journal.phaseStart("T1", "gates");
    journal.append("gate-result", "T1", { gate: "lint", pass: false, details: "missing fixed.txt" });
    journal.append("task-human", "T1", {
      ...(mode === "unreadable census" ? { kind: "stall", reapFailure: "no launch ownership evidence" } : { kind: "gate-fail" }),
      repairHint: [hint],
    });
    const priorVerbs = permittedDecisionVerbs(newestPark(journal.read(), "T1"));
    writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(repo, commands)));
    await approve([runId, "T1", "--recheck", "--files", hint, "--on-red", "repair"], repo);
    const resume = () => runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
    if (mode === "refused repair") f.withdraw("fake-2");
    if (mode === "interrupted funding") {
      const append = Journal.prototype.append;
      let stopped = false;
      const spy = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
        if (stopped) throw new Error("stopped after recheck funded a repair");
        const row = append.apply(this, args);
        if (args[0] === "repair-attempt") stopped = true;
        return row;
      });
      try {
        await expect(resume()).rejects.toThrow("stopped after recheck funded a repair");
      } finally {
        spy.mockRestore();
      }
      f.withdraw("fake-2");
    }
    const result = await resume();
    const events = journal.read();
    if (mode === "settled recheck") {
      expect(result.done).toEqual(["T1"]);
      expect(loadGraph(repo).tasks[0]!.files).toContain(hint);
      return;
    }
    expect(result.human).toEqual(["T1"]);
    expect(foldDecisions(events).refused.size).toBe(1);
    expect(foldDecisions(events).effective.size).toBe(0);
    expect(readFileSync(path)).toEqual(before);
    expect(journal.replayResumeState().get("T1")).toMatchObject({ attempts: 1, tried: [AUTHOR] });
    expect(pendingRepairFindings(events, "T1")).toBeUndefined();
    expect(permittedDecisionVerbs(newestPark(events, "T1"))).toEqual(priorVerbs);
    expect(rowsOf(events, "worker-launch")).toHaveLength(1);
  }, 120_000,
);

// Keep the reviewed commit on its branch. A lost cleanup ref makes the rebuild
// fail before the recheck can run a battery or change the review evidence.
function removeWithMissingSnapshot(repo: string, journal: Journal) {
  const dir = worktreePath(repo, `tickmarkr/${journal.runId}--T1`);
  const head = git(dir, "rev-parse", "HEAD");
  git(repo, "worktree", "remove", dir);
  journal.append("worktree-removed", undefined, { task: "T1", dir, head, ref: `refs/tickmarkr/preserved/${head}`, by: "cleanup" });
}

describe("repair admission across refunds and refusals", () => {
  test.each([false, true])("a legacy harvest spends a worker turn only for a new patch (new patch: %s)", async (added) => {
    const f = await fundedReviewRepair("run-harvested-author", [fix], false, ["openai", "anthropic"]);
    const { repo, journal, runId, fake } = f;
    const wt = worktreePath(repo, `tickmarkr/${runId}--T1`);
    const base = git(repo, "rev-parse", "HEAD");
    const carried = git(wt, "rev-parse", "HEAD");
    const assignment = fake.channels(DEFAULT_CONFIG)[1]!;
    journal.append("task-dispatch", "T1", { assignment, attempt: 1, base });
    journal.append("worktree-recreation", "T1", { attempted: [carried], carried: [carried] });
    journal.append("worker-launch", "T1", { attempt: 1 });
    if (added) {
      writeFileSync(join(wt, "second.txt"), "partial repair\n");
      git(wt, "add", "second.txt");
      git(wt, "commit", "--no-gpg-sign", "-m", "partial repair");
    }
    const head = git(wt, "rev-parse", "HEAD");
    journal.append("worker-result", "T1", { ok: false, finished: false, cause: "provider-death" });
    journal.append("worker-result-harvested", "T1", { attempt: 1, commits: added ? [carried, head] : [carried], source: "harvest" });
    journal.append("provider-death-requeue", "T1", { attempt: 1, assignment, channel: SUCCESSOR });
    const authors = added ? [AUTHOR, SUCCESSOR] : [AUTHOR];
    expect.soft(owedAuthors(journal.read(), "T1", repo, base, head)).toEqual(authors);
    expect(lastRoutedDispatch(journal.read(), "T1")?.data.assignment).toEqual(added ? assignment : f.source);
    expect(journal.replayResumeState().get("T1")?.attempts).toBe(added ? 2 : 1);
    expect(pendingRepairFindings(journal.read(), "T1")).toBe(added ? undefined : "review: first.txt needs correction");
    const before = journal.read().length;
    await runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
    const rows = journal.read().slice(before);
    if (added) expect(rowsOf(rows, "repair-route")).toEqual([]);
    else expect(rowsOf(rows, "repair-route")[0]?.data).toMatchObject({
      source: AUTHOR, channel: AUTHOR, carriedAuthors: authors,
    });
    expect(rowsOf(rows, "worker-launch")).toHaveLength(added ? 0 : 1);
  }, 120_000);

  test.each(["uphold", "recheck"])("a refused %s preserves the original repair hints for a retry", async (verb) => {
    const { repo, fake, journal, runId, withdraw } = await fundedReviewRepair("run-retry-hint", [], true);
    const hints = ["tests/one.test.ts", "tests/two.test.ts"];
    journal.append("task-human", "T1", { kind: "gate-fail", repairHint: hints });
    const decide = () => approve([runId, "T1", `--${verb}`, "--files", hints[0]!], repo);
    await decide();
    if (verb === "uphold") withdraw("fake-3");
    else removeWithMissingSnapshot(repo, journal);
    await runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
    const rows = journal.read();
    expect.soft(rowsOf(rows, "approval-refused")).toHaveLength(1);
    expect.soft(permittedDecisionVerbs(newestPark(rows, "T1"))).toEqual(["waive", "uphold", "recheck"]);
    expect.soft(rowsOf(rows, "task-human").at(-1)?.data.repairHint).toEqual(hints);
    await expect(decide()).resolves.toBeDefined();
  }, 120_000);

  test.each([false, true])("a branch-only repair pins the tip only on admission (refused: %s)", async (refused) => {
    const { repo, fake, journal, runId, withdraw } = await fundedReviewRepair("run-branch-only-route", [fix], true);
    const name = `tickmarkr/${runId}--T1`;
    const tip = git(repo, "rev-parse", name);
    git(repo, "worktree", "remove", worktreePath(repo, name));
    await approve([runId, "T1", "--uphold"], repo);
    if (refused) withdraw("fake-3");
    const refs = () => git(repo, "for-each-ref", "--format=%(objectname)", `refs/tickmarkr/preserved/${tip}`);
    expect(refs()).toBe("");
    await runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
    const rows = journal.read();
    expect(rowsOf(rows, "repair-route").at(-1)?.data.channel).toBe(refused ? null : AUTHOR);
    expect.soft(refs()).toBe(refused ? "" : tip);
    expect(rowsOf(rows, "worktree-preserved").filter((row) => row.data.ref === `refs/tickmarkr/preserved/${tip}`)).toHaveLength(refused ? 0 : 1);
  }, 120_000);

  test.each([false, true])("refusing a refunded uphold withdraws only its own funding (previous funding: %s)", async (prior) => {
    const { repo, fake, journal, runId, withdraw } = await fundedReviewRepair("run-refunded-uphold-funding", [BOOTSTRAP_DEATH], true);
    if (!prior) {
      const rows = journal.read().filter((e) => e.event !== "repair-attempt");
      writeFileSync(journal.journalPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    }
    const original = pendingRepairFindings(journal.read(), "T1");
    await approve([runId, "T1", "--uphold"], repo);
    const resume = () => runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
    const append = Journal.prototype.append;
    let stopped = false;
    const spy = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
      if (stopped) throw new Error("stop after uphold refund");
      const row = append.apply(this, args);
      if (args[0] === "bootstrap-retry") stopped = true;
      return row;
    });
    setBootstrapBackoffMsForTests(5);
    try {
      await expect(resume()).rejects.toThrow("stop after uphold refund");
    } finally {
      spy.mockRestore();
      resetBootstrapBackoffMsForTests();
    }
    expect(pendingRepairFindings(journal.read(), "T1")).toBeDefined();
    withdraw("fake-3");
    await resume();
    expect(foldDecisions(journal.read()).refused.size).toBe(1);
    expect(pendingReviewUphold(journal.read(), "T1")).toBeUndefined();
    expect(pendingRepairFindings(journal.read(), "T1")).toBe(original);
  }, 120_000);

  test.each([["T2", "T1"], ["T1", "T2"]])("two refusals restore the graph in either order (%s then %s)", async (first, second) => {
    const { repo } = setupRepo([T("T1", { files: ["one.txt"] }), T("T2", { files: ["two.txt"] })], { tasks: {} });
    const journal = Journal.create(repo, "run-two-refusals");
    const initial = loadGraph(repo);
    journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(initial) });
    for (const id of ["T1", "T2"]) {
      const path = `tests/${id}.test.ts`;
      journal.append("gate-result", id, { gate: "review", pass: false, details: "review red" });
      journal.append("task-human", id, { kind: "gate-fail", repairHint: [path] });
      await approve([journal.runId, id, "--uphold", "--files", path], repo);
      admitPendingGrant(repo, journal, id);
    }
    for (const id of [first, second]) {
      const { events, lines } = journal.readSourced();
      const at = events.findIndex((e) => e.taskId === id && e.event === "task-approved");
      journal.append("approval-refused", id, { lines: [lines[at]] });
      const plan = planResumeGraph(loadGraph(repo), journal, journal.read(), false);
      expect(plan.comparison.comparable).toBe(true);
      for (const row of plan.rows) journal.append(row.event, row.taskId, row.data);
      saveGraph(repo, plan.graph);
    }
    expect.soft(loadGraph(repo).tasks.map((task) => task.files)).toEqual([["one.txt"], ["two.txt"]]);
    expect(recordedGraphDefinitionHash(journal.read())).toBe(graphDefinitionHash(initial));
  });
});

test.each(["interrupted", "refunded"] as const)("a crash at the refusal cannot release the prior park (%s reservation)", async (turn) => {
  const { repo, fake, journal, runId, source, withdraw } = await fundedReviewRepair("run-refusal-crash", [fix], true);
  await approve([runId, "T1", "--uphold"], repo);
  journal.append("task-dispatch", "T1", { attempt: 0, assignment: source });
  if (turn === "refunded") {
    journal.append("worker-launch", "T1", { attempt: 0 });
    journal.append("capacity-requeue", "T1", { attempt: 0, assignment: source });
  }
  withdraw("fake-3");
  const resume = () => runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
  await resume();
  const rows = journal.read();
  const at = rows.findIndex((row) => row.event === "approval-refused");
  expect(at).toBeGreaterThan(0);
  writeFileSync(journal.journalPath, rows.slice(0, at + 1).map((e) => JSON.stringify(e)).join("\n") + "\n");
  expect.soft(journal.replayStatuses().get("T1")).toBe("human");
  const before = journal.read().length;
  await resume();
  expect(rowsOf(journal.read().slice(before), "repair-route")).toEqual([]);
}, 120_000);

test.each(["proved", "missing receipt", "new red"] as const)("a refused recheck keeps the no-verdict review waiver only for an unchanged proof (%s)", async (mode) => {
  const { repo, fake, journal, runId } = await fundedReviewRepair("run-refused-review-proof", [], false);
  const name = `tickmarkr/${runId}--T1`;
  const subject = { attempt: 0, commit: git(repo, "rev-parse", name) };
  const enabledGates = loadGraph(repo).tasks[0]!.gates;
  const evidenceReceipt = { invocationId: "full", subject: { gate: "test" }, termination: { kind: "exit", code: 0 } };
  for (const gate of enabledGates.filter((gate) => gate !== "review")) {
    journal.append("gate-result", "T1", { ...subject, gate, pass: true,
      ...(gate === "test" && mode !== "missing receipt" && { evidenceReceipt }) });
  }
  journal.append("gate-result", "T1", { ...subject, gate: "review", skipped: true, infra: true, noVerdict: true });
  journal.append("task-human", "T1", { kind: "infra", enabledGates });
  const original = newestPark(journal.read(), "T1")!;
  expect(permittedDecisionVerbs(original).includes("waive")).toBe(mode !== "missing receipt");
  await approve([runId, "T1", "--recheck"], repo);
  if (mode === "new red") {
    const { events, lines } = journal.readSourced();
    journal.append("recheck-battery", "T1", {});
    journal.append("gate-result", "T1", { ...subject, gate: "test", pass: false });
    journal.append("approval-refused", "T1", { lines: [lines[events.length - 1]], rollbackBattery: true });
    journal.append("task-human", "T1", { kind: "infra", enabledGates, decisionRefusal: { line: original.line, ts: original.ts } });
  } else {
    removeWithMissingSnapshot(repo, journal);
    await runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 1 });
  }
  const rows = journal.read();
  expect.soft(rowsOf(rows, "approval-refused")).toHaveLength(1);
  const current = newestPark(rows, "T1")!;
  expect(current.line).toBeGreaterThan(original.line);
  if (mode !== "new red") expect.soft(current.reviewWaiveProof).toEqual(original.reviewWaiveProof);
  expect.soft(permittedDecisionVerbs(current)).toEqual(mode === "proved" ? ["approve", "waive", "recheck"] : ["approve", "recheck"]);
  const before = readFileSync(journal.journalPath);
  const waive = approve([runId, "T1", "--waive", "--gate", "review", "--park", `${current.line}@${current.ts}`], repo);
  if (mode === "proved") await expect(waive).resolves.toBeDefined();
  else {
    await expect(waive).rejects.toThrow(/--waive applies/);
    expect(readFileSync(journal.journalPath)).toEqual(before);
  }
}, 120_000);

describe("decision windows", () => {
  const hints = ["tests/one.test.ts", "tests/two.test.ts"];
  async function scoped(verb: "uphold" | "recheck" | "funded", prior: boolean | "obsolete" | "matching" = false, tasks: object[] = [fix], lint = false) {
    const f = await fundedReviewRepair("run-decision-window", tasks, true);
    const { journal, repo, runId, fake, source } = f;
    const graph = loadGraph(repo);
    graph.tasks[0]!.status = "human";
    saveGraph(repo, graph);
    const config = join(repo, ".tickmarkr", "config.yaml");
    const rows = journal.read().filter((e) => prior || e.event !== "repair-attempt");
    if (prior === "obsolete" || prior === "matching") {
      const old = rowsOf(rows, "repair-attempt").at(-1)!;
      if (prior === "obsolete") old.data.findings = "review: stale funding";
      old.data.reviewClosure = { reason: "stale reviewer provenance" };
      old.data.contract = "instance";
    }
    if (lint) {
      const commands = { lint: LINT_COMMAND };
      rows[0]!.data.commands = commands;
      writeFileSync(config, readFileSync(config, "utf8") + "\ngates: " + JSON.stringify(commands) + "\n");
      writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(await captureBaseline(repo, commands)));
    }
    rows.at(-1)!.data.repairHint = hints;
    writeFileSync(journal.journalPath, rows.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const binding = journal.newestBinding("T1");
    const before = pendingRepairFindings(journal.read(), "T1");
    await approve([runId, "T1", ...(verb === "uphold" ? ["--uphold"] : ["--recheck", "--on-red", "repair"]),
      "--files", hints[0]!], repo);
    const { events, lines } = journal.readSourced();
    const line = lines[events.findIndex((e) => e.event === "task-approved")]!;
    expect(loadGraph(repo).tasks[0]!.files).toEqual(graph.tasks[0]!.files);
    const branch = "tickmarkr/" + runId + "--T1";
    const wt = worktreePath(repo, branch);
    const head = git(wt, "rev-parse", "HEAD");
    if (verb === "funded") {
      admitPendingGrant(repo, journal, "T1");
      journal.append("recheck-battery", "T1", { commit: head, pass: false });
      journal.append("repair-attempt", "T1", { repair: 1, gates: ["lint"], findings: "lint: fresh red",
        sourceAuthor: source, recheckApprovalLine: line });
    }
    const driver = new SubprocessDriver();
    const resume = () => runDaemon(repo, { adapters: [fake], runId, resume: true, driver, approvalWindowMs: 1 });
    const since = () => journal.read().slice(events.length);
    const checkRefusal = (reason: RegExp) => {
      const all = journal.read();
      const parked = rowsOf(since(), "task-human").at(-1);
      expect(parked?.data.reason).toMatch(reason);
      const refusals = rowsOf(all, "approval-refused");
      expect.soft(refusals.map((e) => e.data.lines)).toEqual([[line]]);
      expect.soft(all.indexOf(refusals[0]!)).toBeLessThan(all.lastIndexOf(rowsOf(all, "task-human").at(-1)!));
      expect.soft(foldDecisions(all)).toMatchObject({ refused: new Set([line]), open: [], effective: new Set() });
      expect.soft(outstandingApprovals(all)).toEqual([]);
      expect.soft(loadGraph(repo).tasks[0]!.files).toEqual(graph.tasks[0]!.files);
      expect.soft(recordedGraphDefinitionHash(all)).toBe(graphDefinitionHash(loadGraph(repo)));
      expect.soft(parked?.data).toMatchObject({ kind: "gate-fail", decisionRefusal: binding, repairHint: hints, failedGate: "review" });
      expect.soft(permittedDecisionVerbs(newestPark(all, "T1"))).toEqual(["waive", "uphold", "recheck"]);
      expect.soft(pendingRepairFindings(all, "T1")).toBe(before);
    };
    return { ...f, head, wt, config, driver, resume, since, checkRefusal, line };
  }

  test.each([true, false])("R9 scoped uphold after startup reap (edits: %s)", async (edits) => {
    const write = edits ? `mkdir -p tests && echo covered > ${hints[0]} && ` : "";
    const f = await scoped("uphold", false, [{ shell: `${write}echo 'Error: model_not_found'; sleep 30` }]);
    setStartupBannersForTests(f.fake, [/^Error: model_not_found$/]);
    // Sample the banner while the writer is still alive so the real reap snapshots its edits.
    const wait = f.driver.waitOutput.bind(f.driver);
    f.driver.waitOutput = (slot, pattern, ms, opts) => wait(slot, pattern, Math.min(ms, 250), opts);
    f.withdraw("fake-2");
    writeFileSync(f.config, readFileSync(f.config, "utf8").replace("models: []", 'models: ["fake-3"]'));
    await f.resume();
    const rows = f.since();
    const suspect = rowsOf(rows, "channel-suspect")[0]!;
    expect(suspect.data).toMatchObject({ channel: AUTHOR, commitsAhead: 0 });
    const snapshots = rowsOf(rows.slice(0, rows.indexOf(suspect)), "worktree-preserved");
    expect(snapshots).toHaveLength(Number(edits));
    if (edits) {
      const { nonce, workerDispatchOrdinal, launchHead } = suspect.data;
      expect(git(f.repo, "show", `${snapshots[0]!.data.ref}:${hints[0]}`)).toBe("covered");
      expect.soft(snapshots[0]!.data).toMatchObject({ nonce, workerDispatchOrdinal, launchHead, producer: AUTHOR });
    }
    const all = f.journal.read();
    const prefix = all.slice(0, all.findIndex((e) => e.event === "channel-suspect") + 1);
    expect.soft(pendingReviewUphold(prefix, "T1") === undefined).toBe(edits);
    expect.soft(f.journal.replayResumeState(prefix).get("T1")?.attempts).toBe(Number(edits));
    expect.soft(rowsOf(rows, "approval-refused")).toHaveLength(edits ? 0 : 1);
    expect.soft(f.journal.replayResumeState().get("T1")?.attempts).toBe(edits ? 1 : 2);
    expect.soft(loadGraph(f.repo).tasks[0]!.files.includes(hints[0]!)).toBe(edits);
    expect.soft(foldDecisions(f.journal.read()).effective.has(f.line)).toBe(edits);
  }, 120_000);

  test.each([
    { capacity: false, committed: true }, { capacity: false, committed: false },
    { capacity: true, committed: true }, { capacity: true, committed: false },
  ])("R8 scoped uphold at failover (capacity: $capacity, committed: $committed)", async ({ capacity, committed }) => {
    const work = `mkdir -p tests && echo revised >> first.txt && echo covered > ${hints[0]} && ${COMMIT} revised && `;
    const wall = capacity ? capacityExit.shell : "echo ETIMEDOUT; exit 1";
    const f = await scoped("uphold", false, [
      ...(capacity ? [capacityExit, capacityExit] : []), { shell: (committed ? work : "") + wall },
    ]);
    f.withdraw("fake-2");
    writeFileSync(f.config, readFileSync(f.config, "utf8").replace("models: []", 'models: ["fake-3"]'));
    setCapacityBackoffMsForTests(20);
    try { await f.resume(); }
    finally { resetCapacityBackoffMsForTests(); }
    const rows = f.since();
    if (capacity) expect(rowsOf(rows, "capacity-failover")[0]?.data).toMatchObject({ from: AUTHOR, requeues: 2 });
    else expect(rowsOf(rows, "channel-exclusion")[0]?.data).toMatchObject({ channel: AUTHOR, reason: "timeout" });
    if (committed) expect(git(f.repo, "show", `tickmarkr/${f.runId}--T1:${hints[0]}`)).toBe("covered");
    expect.soft(rowsOf(rows, "approval-refused")).toHaveLength(committed ? 0 : 1);
    expect.soft(f.journal.replayResumeState().get("T1")?.attempts).toBe(committed ? 1 : 2);
    expect.soft(loadGraph(f.repo).tasks[0]!.files.includes(hints[0]!)).toBe(committed);
    expect.soft(foldDecisions(f.journal.read()).effective.has(f.line)).toBe(committed);
    expect(recordedGraphDefinitionHash(f.journal.read())).toBe(graphDefinitionHash(loadGraph(f.repo)));
    expect(rowsOf(rows, "worker-result").map((r) => r.data.commitsAhead)).toEqual([
      ...(capacity ? [0, 0] : []), Number(committed),
    ]);
  }, 120_000);

  test.each(["capacity-requeue", "provider-death-requeue"] as const)(
    "R8 a funded recheck stays spent across a crash at %s", async (event) => {
      const banner = event === "capacity-requeue" ? "Selected model is at capacity" : "unable to reach the model provider";
      const f = await scoped("funded", false, [{
        shell: `mkdir -p tests && echo fixed > ${hints[0]} && ${COMMIT} fixed && echo '${banner}'; exit 1`,
      }]);
      const append = Journal.prototype.append;
      let stopped = false;
      const spy = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
        if (stopped) throw new Error("stop after requeue");
        const row = append.apply(this, args);
        if (args[0] === event) stopped = true;
        return row;
      });
      setCapacityBackoffMsForTests(20);
      try { await expect(f.resume()).rejects.toThrow("stop after requeue"); }
      finally { spy.mockRestore(); resetCapacityBackoffMsForTests(); }
      expect(f.since().at(-1)?.event).toBe(event);
      expect.soft(f.journal.replayResumeState().get("T1")?.attempts).toBe(3);
      expect.soft(pendingRepairFindings(f.journal.read(), "T1")).toBeUndefined();
      f.withdraw("fake-3");
      await f.resume();
      expect(rowsOf(f.since(), "approval-refused")).toEqual([]);
      expect(loadGraph(f.repo).tasks[0]!.files).toContain(hints[0]);
      expect(foldDecisions(f.journal.read()).effective.has(f.line)).toBe(true);
    }, 120_000);

  test.each(["uphold", "funded"] as const)("%s refuses at every stage of work preparation", async (verb) => {
    const f = await scoped(verb);
    removeWithMissingSnapshot(f.repo, f.journal);
    await f.resume();
    f.checkRefusal(/cannot rebuild task branch/);
  }, 120_000);

  test.each(["uphold", "funded"] as const)("%s refuses a failed deferred pin", async (verb) => {
    const f = await scoped(verb);
    git(f.repo, "worktree", "remove", f.wt);
    git(f.repo, "update-ref", "refs/tickmarkr/preserved/" + f.head + "/occupied", f.head);
    await f.resume();
    f.checkRefusal(/cannot preserve task branch/);
  }, 120_000);

  test.each(["uphold", "funded", "recheck"] as const)("%s refuses unprovable interruption accounting", async (verb) => {
    const f = await scoped(verb);
    f.journal.append("test-interrupted-retry-reserved", "T1", { commit: f.head });
    await f.resume();
    f.checkRefusal(/malformed interruption retry reservation/);
    expect(rowsOf(f.since(), "worker-launch")).toEqual([]);
  }, 120_000);

  test.each(["uphold", "funded"] as const)("%s setup failure after reservation still refuses", async (verb) => {
    const f = await scoped(verb);
    writeFileSync(f.config, readFileSync(f.config, "utf8") + "\nsetup: 'exit 17'\n");
    await f.resume();
    expect(rowsOf(f.since(), "task-dispatch")).toHaveLength(1);
    expect(rowsOf(f.since(), "worker-launch")).toHaveLength(0);
    f.checkRefusal(/worktree setup failed/);
  }, 120_000);

  test.each(["attempt", "review"] as const)("a funded recheck refuses at the %s cap", async (cap) => {
    const f = await scoped("funded");
    if (cap === "attempt") {
      for (let attempt = 2; attempt < 10; attempt++) f.journal.append("task-dispatch", "T1", { attempt, assignment: f.source });
    } else {
      for (let i = 0; i < 2; i++) {
        f.journal.phaseStart("T1", "gates");
        f.journal.append("gate-result", "T1", { gate: "review", pass: false, details: "new review" });
      }
    }
    await f.resume();
    f.checkRefusal(cap === "attempt" ? /attempt cap/ : /review round cap/);
  }, 120_000);

  test.each(["uphold", "recheck", "refused", "waive", "plain"] as const)(
    "only effective releases retire the old funding and failure brief (%s)", (kind) => {
      const journal = Journal.create(makeTestTempDir("release-window-"), "run-funding-window");
      journal.append("gate-result", "T1", { gate: "lint", pass: false, details: "old lint" });
      journal.append("repair-attempt", "T1", { findings: "lint: old lint", gates: ["lint"] });
      journal.append("gate-result", "T1", { gate: "review", pass: false, details: "bound verdict" });
      journal.append("task-human", "T1", { kind: "gate-fail" });
      const release = kind === "uphold" ? "review-upheld" : kind === "waive" ? "gate-satisfied" : kind === "plain" ? undefined : "recheck";
      journal.append("task-approved", "T1", { release, gate: "review", park: journal.newestBinding("T1") });
      if (kind === "refused") journal.append("approval-refused", "T1", { lines: [5] });
      journal.append("gate-result", "T1", { gate: "build", pass: false, details: "new red" });
      const keep = kind === "refused" || kind === "plain";
      expect.soft(pendingRepairFindings(journal.read(), "T1")).toBe(keep ? "lint: old lint" : undefined);
      expect.soft(journaledFailureBrief(journal.read(), "T1")).toEqual(keep
        ? ["lint: old lint", "review: bound verdict", "build: new red"] : ["build: new red"]);
    },
  );

  test.each(["refuse", "launch", "no prior funding"] as const)(
    "a review-cap recheck funds only its current lint red (%s)", async (mode) => {
      const f = await scoped("recheck", mode !== "no prior funding", [fix], true);
      if (mode === "refuse") f.withdraw("fake-3");
      await f.resume();
      const rows = f.since();
      expect(rowsOf(rows, "recheck-battery")[0]?.data.pass).toBe(false);
      if (mode === "refuse") {
        expect(rowsOf(rows, "worker-launch")).toHaveLength(0);
        f.checkRefusal(/independent review|reviewer pool/);
        return;
      }
      expect.soft(rowsOf(rows, "repair-attempt").map((e) => e.data)).toMatchObject([
        { gates: ["lint"], recheckApprovalLine: f.line, findings: expect.stringContaining("missing fixed.txt") },
      ]);
      expect(rowsOf(rows, "worker-launch")).toHaveLength(1);
      const prompt = readFileSync(join(f.journal.dir, "prompts", "T1-a2.md"), "utf8");
      expect(prompt).toContain("missing fixed.txt");
      // Outstanding task findings have their own lifetime. Only the current red belongs in the repair.
      const block = prompt.split("### Failing gate findings (verbatim)")[1]!.split("### The work under review")[0]!;
      expect(block).toContain("missing fixed.txt");
      expect(block).not.toContain("first.txt needs correction");
      if (mode === "launch") expect(prompt).not.toContain("review: first.txt needs correction");
      expect(loadGraph(f.repo).tasks[0]!.files).toContain(hints[0]);
    }, 120_000,
  );

  test.each(["pool", "bootstrap", "carry", "link", "force", "persisted"] as const)(
    "recheck refuses before the battery at %s", async (site) => {
      const f = await scoped("recheck");
      const { journal, driver } = f;
      if (site === "pool") {
        for (const channel of [AUTHOR, SUCCESSOR, ALTERNATIVE]) journal.append("channel-demotion", "T1", { channel });
      }
      if (site === "bootstrap") {
        journal.append("task-dispatch", "T1", { assignment: f.source, attempt: 2 });
        journal.append("worker-launch", "T1", { attempt: 2 });
        journal.append("bootstrap-failover", "T1", { from: AUTHOR, to: null });
      }
      if (site === "carry") {
        const create = driver.worktree.bind(driver);
        driver.worktree = async (...args) => {
          const dir = await create(...args);
          writeFileSync(join(dir, "first.txt"), "conflict\n");
          git(dir, "add", "first.txt");
          git(dir, "commit", "--no-gpg-sign", "-m", "conflicting edit");
          return dir;
        };
      }
      if (site === "force") journal.append("gate-fresh-forced", "T1", { gate: "test", attempt: 2 });
      if (site === "persisted") {
        const history = execFileSync("git", ["log", "--reverse", "--format=%T%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x1e",
          git(f.repo, "rev-parse", "HEAD") + "..HEAD"], { cwd: f.wt });
        const commit = (await import("node:crypto")).createHash("sha256").update(history).digest("hex");
        journal.append("test-interrupted-recheck-claimed", "T1", { commit });
        journal.append("gate-fresh-forced", "T1", { gate: "test", attempt: 2, priorAttempt: 1, commit, reason: "no-commit-out-of-scope-red" });
      }
      const link = site === "link" ? vi.spyOn(taskGit, "linkNodeModules").mockReturnValue(false) : undefined;
      try { await f.resume(); } finally { link?.mockRestore(); }
      expect(rowsOf(f.since(), "recheck-battery")).toHaveLength(0);
      f.checkRefusal({
        pool: /pool-excluded/, bootstrap: /failed at bootstrap/, carry: /carry lost/, link: /node_modules link/,
        force: /no readable task, gate or subject/, persisted: /persisted test result/,
      }[site]);
    }, 120_000,
  );

  test.each(["admin", "infra", "degraded", "runtime", "budget", "cleanup"] as const)(
    "scheduler parking refuses a scoped uphold (%s)", async (site) => {
      const f = await scoped("uphold");
      const infra = new WorktreeInfraError("checkout unreadable", { disposition: "unknown", path: f.wt, recovery: "inspect" });
      const errors = {
        admin: new taskGit.WorktreeAdminRaceError("admin race"),
        infra, degraded: new HostDegradedError("host degraded"),
        runtime: new OrcaError("start", "unavailable", "", { code: "runtime_unavailable" }),
        budget: new ExecutionBudgetExceeded("T1"),
        cleanup: new OrcaError("start", "unavailable", "", { code: "runtime_unavailable" }),
      };
      if (site === "budget") {
        const rows = f.journal.read();
        rows[0]!.data.effectivePolicy = { config: { executionPolicy: { taskExecutionLimitMs: 120000 } } };
        writeFileSync(f.journal.journalPath, rows.map((e) => JSON.stringify(e)).join("\n") + "\n");
      }
      const preserve = site === "cleanup" ? vi.spyOn(taskGit, "preserveWorktree") : undefined;
      f.driver.worktree = async () => {
        preserve?.mockRejectedValueOnce(infra);
        throw errors[site];
      };
      try { await f.resume(); } finally { preserve?.mockRestore(); }
      f.checkRefusal({
        admin: /admin race/, infra: /checkout unreadable/, degraded: /host degraded/,
        runtime: /runtime_unavailable/, budget: /ceiling exhausted/, cleanup: /checkout unreadable/,
      }[site]);
    }, 120_000,
  );

  test("a superseded pane that cannot close after refund refuses the repair", async () => {
    const f = await scoped("funded", false, [BOOTSTRAP_DEATH]);
    const close = f.driver.close.bind(f.driver);
    let failed = false;
    f.driver.close = async (slot) => {
      if (!failed && rowsOf(f.since(), "bootstrap-retry").length) {
        failed = true;
        throw new Error("pane still open");
      }
      return close(slot);
    };
    setBootstrapBackoffMsForTests(5);
    try { await f.resume(); } finally { resetBootstrapBackoffMsForTests(); }
    f.checkRefusal(/superseded worker/);
  }, 120_000);

  test.each(["human", "retry", "reroute"] as const)("a readiness failure still owes the uphold through consult %s", async (action) => {
    const f = await scoped("uphold");
    const run = f.driver.run.bind(f.driver);
    f.driver.run = async (slot, cmd) => {
      if (slot.cwd === f.wt) throw new DeliveryReadinessError(100, "worker never started");
      return run(slot, cmd);
    };
    const command = f.fake.headlessCommand.bind(f.fake);
    f.fake.headlessCommand = (file, model) => {
      const prompt = readFileSync(file, "utf8");
      if (!prompt.includes("TICKMARKR-CONSULT")) return command(file, model);
      return "echo " + shq(JSON.stringify({ nonce: extractPromptNonce(prompt), action, notes: "delivery" }));
    };
    // During delivery another task can demote the entire fleet. Apply that change to the
    // shared exclusion set at the first escalation, before the consult decides to reroute.
    const next = router.nextChannel;
    const demote = action === "reroute" ? vi.spyOn(router, "nextChannel").mockImplementation((...args) => {
      const excluded = args[6];
      if (excluded instanceof Set) for (const channel of args[3]) excluded.add(channelKey(channel));
      return next(...args);
    }) : undefined;
    try { await f.resume(); } finally { demote?.mockRestore(); }
    expect(rowsOf(f.since(), "worker-launch")).toHaveLength(0);
    f.checkRefusal({ human: /consult verdict/, retry: /ladder exhausted/, reroute: /every channel is demoted/ }[action]);
  }, 120_000);

  test.each(["obsolete", "matching", false] as const)("uphold derives its contract and closure from the bound review (%s)", async (prior) => {
    const f = await scoped("uphold", prior);
    await f.resume();
    const prompt = readFileSync(join(f.journal.dir, "prompts", "T1-a0.md"), "utf8");
    expect.soft(prompt).toContain("### Repair contract — the whole input class");
    expect.soft(prompt).not.toContain("stale funding");
    expect.soft(prompt).toContain("first.txt needs correction");
    const funding = rowsOf(f.since(), "repair-attempt");
    if (prior === "matching") expect(funding).toHaveLength(0);
    else expect.soft(funding.map((e) => e.data.upholdApprovalLine)).toEqual([f.line]);
    expect(rowsOf(f.since(), "review-closure-pick")[0]?.data.reason).toBe("missing closure provenance for the funded repair");
  }, 120_000);

  test("an already launched cap repair keeps its grant even if its interrupted worker cannot be reseated", async () => {
    const f = await scoped("recheck");
    const { journal, source } = f;
    const approval = rowsOf(journal.read(), "task-approved")[0]!;
    admitPendingGrant(f.repo, journal, "T1");
    journal.append("recheck-battery", "T1", { commit: f.head, pass: false });
    journal.append("repair-attempt", "T1", { repair: 1, gates: ["review"], findings: "reduce the diff", sourceAuthor: source,
      capRepair: { approval: approval.ts, approvalLine: f.line, gate: "review" } });
    journal.append("task-dispatch", "T1", { attempt: 2, assignment: source });
    journal.append("worker-launch", "T1", { attempt: 2 });
    f.withdraw("fake-3");
    await f.resume();
    expect(rowsOf(f.since(), "repair-route").at(-1)?.data.channel).toBeNull();
    expect.soft(rowsOf(f.since(), "approval-refused")).toHaveLength(0);
    expect(loadGraph(f.repo).tasks[0]!.files).toContain(hints[0]);
    expect(foldDecisions(journal.read()).effective.has(f.line)).toBe(true);
  }, 120_000);

  test.each([false, true])("a later uphold quotes the review its park names (intervening red: %s)", async (red) => {
    const f = await scoped("recheck");
    const { journal, repo, runId } = f;
    const original = rowsOf(journal.read(), "task-approved")[0]!.data.park;
    if (red) journal.append("gate-result", "T1", { gate: "review", pass: false, details: "withdrawn recheck red" });
    journal.append("recheck-battery", "T1", { pass: false });
    journal.append("approval-refused", "T1", { lines: [f.line], rollbackBattery: true });
    journal.append("task-human", "T1", { kind: "gate-fail", decisionRefusal: original });
    await approve([runId, "T1", "--uphold"], repo);
    expect(journal.replayResumeState().get("T1")?.upheldFeedback).toBe("first.txt needs correction");
  });

  test("a measured battery without a funded repair keeps its grant on an infra park", async () => {
    const f = await scoped("recheck");
    admitPendingGrant(f.repo, f.journal, "T1");
    f.journal.append("recheck-battery", "T1", { pass: false });
    f.journal.append("test-interrupted-retry-reserved", "T1", { commit: f.head });
    await f.resume();
    expect(rowsOf(f.since(), "task-human").at(-1)?.data.reason).toMatch(/malformed interruption retry/);
    expect(rowsOf(f.since(), "approval-refused")).toHaveLength(0);
    expect(loadGraph(f.repo).tasks[0]!.files).toContain(hints[0]);
  }, 120_000);

  test("readmitting the pool cannot release a refused recheck's original park", async () => {
    const f = await scoped("recheck");
    for (const channel of [AUTHOR, SUCCESSOR, ALTERNATIVE]) f.journal.append("channel-demotion", "T1", { channel });
    await f.resume();
    expect(rowsOf(f.since(), "task-human").at(-1)?.data.reason).toContain("pool-excluded");
    const cut = f.journal.read().length;
    const result = await runDaemon(f.repo, { adapters: [f.fake], runId: f.runId, resume: true, approvalWindowMs: 1,
      readmit: [AUTHOR, SUCCESSOR, ALTERNATIVE] });
    const after = f.journal.read().slice(cut);
    expect.soft(rowsOf(after, "task-human")).toHaveLength(0);
    expect.soft(rowsOf(after, "resume-restore")).toHaveLength(0);
    expect.soft(rowsOf(after, "task-dispatch")).toHaveLength(0);
    expect.soft(rowsOf(after, "recheck-battery")).toHaveLength(0);
    expect(result.human).toEqual(["T1"]);
  }, 120_000);

  test.each(["unlinked", "linked"] as const)("a red battery's first repair is still revocable (%s funding)", async (mode) => {
    const f = await scoped("recheck");
    const { journal } = f;
    journal.append("gate-result", "T1", { gate: "lint", pass: false, details: "new lint" });
    journal.append("recheck-battery", "T1", { pass: false, commit: f.head });
    journal.append("repair-attempt", "T1", { repair: 1, gates: ["lint"], findings: "lint: new lint", sourceAuthor: f.source,
      ...(mode === "linked" ? { recheckApprovalLine: f.line } : {}) });
    f.withdraw("fake-3");
    await f.resume();
    f.checkRefusal(/independent review|reviewer pool/);
  }, 120_000);

  test("an unmeasured legacy recheck can explain the park but its repair sees only the new failure", () => {
    const journal = Journal.create(makeTestTempDir("legacy-recheck-"), "run-legacy-brief");
    journal.append("gate-result", "T1", { gate: "test", pass: false, details: "original diagnostic" });
    journal.append("task-human", "T1", { kind: "gate-fail" });
    journal.append("task-approved", "T1", { release: "recheck", park: journal.newestBinding("T1"), reason: "measure again" });
    expect.soft(journaledFailureBrief(journal.read(), "T1")).toEqual(["test: original diagnostic", "approval: measure again"]);
    journal.append("gate-result", "T1", { gate: "lint", pass: false, details: "current red" });
    journal.append("recheck-battery", "T1", { pass: false });
    expect(journaledFailureBrief(journal.read(), "T1")).toEqual(["lint: current red", "approval: measure again"]);
  });

  test("an ancestry-only replay can refuse the recheck before a battery", async () => {
    const f = await scoped("recheck");
    const branch = "tickmarkr/" + f.runId;
    // The current task tip is an ancestor of the recorded merge, but no longer
    // its second parent. The merge serializer must park without running gates.
    const tree = git(f.wt, "rev-parse", "HEAD^{tree}");
    const later = git(f.repo, "commit-tree", tree, "-p", f.head, "-m", "later task tip");
    const from = git(f.repo, "rev-parse", "HEAD");
    const commit = git(f.repo, "commit-tree", tree, "-p", from, "-p", later, "-m", "prior merge");
    git(f.repo, "branch", branch, commit);
    f.journal.append("merge", "T1", { branch: branch + "--T1", commit, from });
    await f.resume();
    expect(rowsOf(f.since(), "recheck-battery")).toHaveLength(0);
    f.checkRefusal(/already in the integration history/);
  }, 120_000);

  test.each([false, true])("no seed for the battery's first repair still refuses (linked: %s)", async (linked) => {
    const f = await scoped("recheck");
    const { journal } = f;
    const rows = journal.read();
    for (const row of rowsOf(rows, "task-dispatch")) delete row.data.assignment;
    writeFileSync(journal.journalPath, rows.map((e) => JSON.stringify(e)).join("\n") + "\n");
    journal.append("recheck-battery", "T1", { pass: false, commit: f.head });
    journal.append("repair-attempt", "T1", { repair: 1, gates: ["lint"], findings: "lint: new lint",
      ...(linked ? { recheckApprovalLine: f.line } : {}) });
    f.fake.channels = () => [];
    await f.resume();
    f.checkRefusal(/no worker channel is available/);
  }, 120_000);
});

describe("refused scope identity", () => {
  const hint = "tests/one.test.ts";
  async function granted(verb: "uphold" | "recheck" = "uphold", fresh = false) {
    const { repo, fake } = setupRepo([
      T("T1", { ...(fresh ? { humanGate: true } : { status: "human" }), files: ["one.txt"] }),
      T("T2", { status: "human", files: ["two.txt"] }),
    ], { tasks: {} });
    const runId = "run-scope-identity";
    const baseRef = git(repo, "rev-parse", "HEAD");
    if (fresh) await runDaemon(repo, { adapters: [fake], runId, approvalWindowMs: 1 });
    const original = loadGraph(repo);
    const journal = fresh ? Journal.open(repo, runId) : Journal.create(repo, runId);
    if (!fresh) {
      journal.append("run-start", undefined, { baseRef, commands: {}, graphDefinitionHash: graphDefinitionHash(original) });
      writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(original));
      writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
    }
    journal.append("task-human", "T2", { kind: "infra" });
    journal.append("gate-result", "T1", { gate: "review", pass: false, details: "review red" });
    journal.append("task-human", "T1", { kind: "gate-fail", repairHint: [hint] });
    await legacyScopeApproval(repo, journal, "T1", [...(verb === "uphold" ? ["--uphold"] : ["--recheck", "--on-red", "repair"]),
      "--files", hint]);
    const materialized = loadGraph(repo);
    expect(materialized.tasks[0]!.files).toEqual(["one.txt", hint]);
    const { events, lines } = journal.readSourced();
    const line = lines[events.findIndex((row) => row.event === "task-approved")]!;
    if (verb === "recheck") {
      journal.append("recheck-battery", "T1", { pass: false, commit: baseRef });
      journal.append("repair-attempt", "T1", { repair: 1, gates: ["lint"], findings: "lint: red", recheckApprovalLine: line });
    }
    // Refuse before a launch without depending on worker timing.
    fake.channels = () => [];
    const resume = (graphChanged = false) => runDaemon(repo, {
      adapters: [fake], runId: journal.runId, resume: true, graphChanged, approvalWindowMs: 1,
    });
    const plan = (graphChanged = false) => planResumeGraph(loadGraph(repo), journal, journal.read(), graphChanged);
    return { repo, journal, original, materialized, line, plan, resume };
  }

  test.each(["intact", "legacy", "wrong predecessor", "missing audit", "wrong task hashes"] as const)(
    "only the grant's own audited transition recovers a crash at refusal (%s)", async (proof) => {
      const { journal, original, materialized, line } = await granted();
      journal.append("approval-refused", "T1", { lines: [line] });
      const rows = journal.read();
      const grant = rowsOf(rows, "task-approved")[0]!.data.amendment as { taskHashes?: { from: string; to: string } };
      if (proof === "legacy") delete grant.taskHashes;
      if (proof === "wrong task hashes") grant.taskHashes = { from: "0".repeat(16), to: "1".repeat(16) };
      if (proof === "wrong predecessor") rows[0]!.data.graphDefinitionHash = "deadbeefdeadbeef";
      const events = rows.filter((row) => proof !== "missing audit" || row.event !== "graph-rehash");
      const plan = planResumeGraph(materialized, journal, events, false);
      const proved = proof === "intact" || proof === "legacy";
      expect.soft(plan.graph).toEqual(proved ? original : materialized);
      expect(plan.comparison.comparable).toBe(proved);
      expect(plan.rows).toEqual([]);
    });

  test.each(["plain", "released", "unrelated"] as const)(
    "after a completed refusal a later edit belongs to the operator (%s)", async (mode) => {
      const { repo, journal, original, materialized, line, resume, plan } = await granted();
      await resume();
      expect(foldDecisions(journal.read()).refused).toEqual(new Set([line]));
      expect(loadGraph(repo)).toEqual(original);
      const edited = structuredClone(materialized);
      if (mode === "unrelated") edited.tasks[0]!.goal = "operator revision";
      saveGraph(repo, edited);
      const before = readFileSync(journal.journalPath);
      const path = join(repo, ".tickmarkr", "graph.json");
      const bytes = readFileSync(path);
      const preview = plan(mode === "released");
      expect.soft(replayScopeAmendments(edited, journal.read(), mode === "released")).toEqual(edited);
      expect.soft(preview.graph).toEqual(edited);
      expect.soft(preview.comparison.comparable).toBe(false);
      if (mode === "released") {
        await resume(true);
        expect.soft(recordedGraphDefinitionHash(journal.read())).toBe(graphDefinitionHash(edited));
        expect.soft(plan().comparison.comparable).toBe(true);
        await resume();
        expect(graphDefinitionHash(loadGraph(repo))).toBe(graphDefinitionHash(edited));
      } else {
        await expect(resume()).rejects.toThrow(/graph changed since this run/);
        expect(readFileSync(journal.journalPath)).toEqual(before);
        expect(readFileSync(path)).toEqual(bytes);
      }
    }, 120_000);

  test.each(["uphold", "recheck"] as const)(
    "a refused %s carried across a sibling recompile restores just the granted task", async (verb) => {
      const { repo, journal, original, materialized, line, resume, plan } = await granted(verb);
      const edited = structuredClone(materialized);
      edited.tasks[1]!.goal = "operator revision";
      saveGraph(repo, edited);
      await resume(true);
      expect(foldDecisions(journal.read()).refused).toEqual(new Set([line]));
      const expected = { ...edited, tasks: [original.tasks[0]!, edited.tasks[1]!] };
      expect.soft(loadGraph(repo)).toEqual(expected);
      expect.soft(recordedGraphDefinitionHash(journal.read())).toBe(graphDefinitionHash(expected));
      expect(plan().comparison.comparable).toBe(true);
      await resume();
      expect(loadGraph(repo)).toEqual(expected);
    }, 120_000);

  test.each(["carried", "replayed"] as const)(
    "a fresh run can resume again after the sibling release and rollback (%s)", async (revision) => {
      const { repo, journal, original, materialized, line, resume } = await granted("uphold", true);
      const edited = structuredClone(revision === "carried" ? materialized : original);
      edited.tasks[1]!.goal = "operator revision";
      edited.spec.hash = "new-spec";
      saveGraph(repo, edited);
      await resume(true);
      const events = journal.read();
      expect(foldDecisions(events).refused).toEqual(new Set([line]));
      const expected = { ...edited, tasks: [original.tasks[0]!, edited.tasks[1]!] };
      expect.soft(loadGraph(repo)).toEqual(expected);
      expect.soft(recordedGraphDefinitionHash(events)).toBe(graphDefinitionHash(expected));
      await resume();
      expect(loadGraph(repo)).toEqual(expected);
    }, 120_000);

  test.each(["new release", "historical release", "unapproved edit"] as const)(
    "an interrupted refusal cannot claim a subsequent revision (%s)", async (revision) => {
      const { journal, original, materialized, line, plan } = await granted();
      journal.append("approval-refused", "T1", { lines: [line] });
      if (revision !== "new release") journal.append("graph-rehash", undefined, {
        from: graphDefinitionHash(original),
        to: revision === "historical release" ? graphDefinitionHash(materialized) : "deadbeefdeadbeef",
      });
      const preview = plan(revision === "new release");
      expect.soft(preview.graph).toEqual(materialized);
      expect(preview.comparison.comparable).toBe(revision === "historical release");
      expect(preview.rows).toEqual([]);
    });

  async function siblings() {
    const first = await granted();
    const { journal, repo } = first;
    const sibling = "tests/two.test.ts";
    journal.append("gate-result", "T2", { gate: "review", pass: false, details: "review red" });
    journal.append("task-human", "T2", { kind: "gate-fail", repairHint: [sibling] });
    await legacyScopeApproval(repo, journal, "T2", ["--uphold", "--files", sibling]);
    const both = loadGraph(repo);
    expect(both.tasks[1]!.files).toContain(sibling);
    return { ...first, both };
  }

  test("the earlier approval cannot legitimize reintroducing a sibling's completed refusal", async () => {
    const { journal, line, plan, both } = await siblings();
    journal.append("approval-refused", "T2", {});
    journal.append("task-human", "T2", { kind: "gate-fail" });
    journal.append("approval-refused", "T1", { lines: [line] });
    // The graph holds both grants again even though T2 has already re-parked.
    const preview = plan();
    expect.soft(preview.graph).toEqual(both);
    expect.soft(preview.rows).toEqual([]);
    expect(preview.comparison.comparable).toBe(false);
  });

  test("a sibling grant synced before its graph write survives refusal of the preceding edit", async () => {
    const { journal, repo, materialized, original, line, plan, both } = await siblings();
    saveGraph(repo, materialized);
    journal.append("approval-refused", "T1", { lines: [line] });
    const preview = plan();
    expect(preview.graph.tasks).toEqual([original.tasks[0], both.tasks[1]]);
    expect(preview.comparison.comparable).toBe(true);
    // An interrupted graph write after the compensation must not publish it twice.
    for (const row of preview.rows) journal.append(row.event, row.taskId, row.data);
    expect(plan()).toMatchObject({ graph: preview.graph, rows: [], comparison: { comparable: true } });
  });

  test("a later grant can use the very same files as the refused one", async () => {
    const { journal, repo, materialized, resume, plan } = await granted();
    await resume();
    await legacyScopeApproval(repo, journal, "T1", ["--uphold", "--files", hint]);
    expect(loadGraph(repo)).toEqual(materialized);
    expect(plan()).toMatchObject({ graph: materialized, comparison: { comparable: true } });
    await resume();
    expect(loadGraph(repo).tasks[0]!.files).toEqual(["one.txt"]);
    expect(foldDecisions(journal.read()).refused.size).toBe(2);
  }, 120_000);

  test.each([true, false])("stale at launch respects the incoming spec (released: %s)", async (release) => {
    const { repo, journal, original, materialized, resume, line, plan } = await granted();
    journal.append("task-human", "T1", { kind: "gate-fail" });
    const expected = release ? materialized : original;
    expect.soft(plan(release).graph).toEqual(expected);
    await resume(release);
    expect(foldDecisions(journal.read()).refused).toEqual(new Set([line]));
    expect.soft(loadGraph(repo)).toEqual(expected);
    expect(recordedGraphDefinitionHash(journal.read())).toBe(graphDefinitionHash(expected));
    expect(plan()).toMatchObject({ graph: expected, comparison: { comparable: true } });
    // If the daemon stopped between the stale refusal and the release audit,
    // plain resume must not erase the operator's recompile.
    const rows = journal.read();
    const cut = rows.slice(0, rows.findIndex((row) => row.event === "approval-refused") + 1);
    const recovery = planResumeGraph(materialized, journal, cut, false);
    expect(recovery.graph).toEqual(expected);
    expect(recovery.comparison.comparable).toBe(!release);
  }, 120_000);

  test("a stale sibling rollback interrupted before its audit remains recoverable", async () => {
    const { repo, journal, materialized, original, plan, resume } = await granted();
    const edited = structuredClone(materialized);
    edited.tasks[1]!.goal = "operator revision";
    saveGraph(repo, edited);
    await resume(true);
    // Retain the actual graph release but interrupt before the route refuses.
    const rows = journal.read();
    const at = rows.findIndex((row) => row.event === "approval-refused");
    expect(at).toBeGreaterThan(0);
    writeFileSync(journal.journalPath, rows.slice(0, at).map((row) => JSON.stringify(row)).join("\n") + "\n");
    saveGraph(repo, edited);
    journal.append("task-human", "T1", { kind: "gate-fail" });
    const append = Journal.prototype.append;
    let refused = false;
    const cut = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
      if (refused) throw new Error("cut after stale refusal");
      const result = append.apply(this, args);
      if (args[0] === "approval-refused") refused = true;
      return result;
    });
    try { await expect(resume()).rejects.toThrow("cut after stale refusal"); }
    finally { cut.mockRestore(); }
    expect(plan().comparison.comparable).toBe(true);
    await resume();
    expect(loadGraph(repo).tasks).toEqual([original.tasks[0], edited.tasks[1]]);
    expect(recordedGraphDefinitionHash(journal.read())).toBe(graphDefinitionHash(loadGraph(repo)));
  }, 120_000);

  test("a release changing the granted task itself owns its files after refusal", async () => {
    const { repo, journal, materialized, line, resume, plan } = await granted();
    const edited = structuredClone(materialized);
    edited.tasks[0]!.goal = "operator revision";
    saveGraph(repo, edited);
    await resume(true);
    expect(foldDecisions(journal.read()).refused).toEqual(new Set([line]));
    expect(loadGraph(repo)).toEqual(edited);
    expect(recordedGraphDefinitionHash(journal.read())).toBe(graphDefinitionHash(edited));
    expect(plan().comparison.comparable).toBe(true);
  }, 120_000);
});
