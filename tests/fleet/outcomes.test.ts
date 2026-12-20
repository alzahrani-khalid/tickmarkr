import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, expect, test } from "vitest";
import type { BillingChannel } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { outcomeCommand, outcomeRanker } from "../../src/fleet/outcomes.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { runGates } from "../../src/gates/run-gates.js";
import { graphDefinitionHash, taskContentDigest } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { commandsHash, runEndTipProof } from "../../src/run/daemon.js";
import { Journal, type JournalEvent, type TelemetryRow } from "../../src/run/journal.js";
import { makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const assignment = { adapter: "fake", model: "fake-1", tier: "frontier", channel: "sub" } as const;
const channel: BillingChannel = { ...assignment, vendor: "fake-a" };
const task = (n: number) => validateGraph({ version: 1, spec: { source: "native", paths: ["fixture.md"], hash: `fixture-${n}` },
  tasks: [T("T1", { goal: `Set the value to ${n}`, files: ["base.txt"], complexity: 8,
    acceptance: [{ oracle: "command", command: `grep -qx value=${n} base.txt` }] })] });
const target = task(10).tasks[0];
const day = 86_400_000;
const report = (repo: string, now: number) => JSON.parse(outcomeCommand(["--json"], repo, now).out);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
interface Capture { id: string; graph: string; events: JournalEvent[]; telemetry: TelemetryRow[] }
const captures: Capture[] = [];
let now: number, source: string;

// A single disposable checkout, no daemon/worktrees. Real committed diffs,
// all seven runGates measurements (including a scripted cross-vendor review),
// command receipts and Journal writers. Simulate only the scheduler and ref
// publication envelope; neither fabricate a test receipt nor run a model.
beforeAll(async () => {
  const { repo, fake } = setupRepo([target], {});
  source = repo;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge = { adapter: "fake", model: "fake-2" };
  cfg.tiers.fake = { vendor: "fake-a", channel: "sub", models: { "fake-1": "frontier", "fake-2": "frontier" }, modelOverrides: { "fake-2": { vendor: "fake-b", channel: "api" } } };
  cfg.cost = { subs: { fake: { planMonthly: 20, windowsPerMonthLow: 10, windowsPerMonthHigh: 20 } } };
  const commands = { build: "test -s base.txt", lint: "! grep -q TODO base.txt", test: "grep -Eq '^(base|value=[0-9]+)$' base.txt" };
  for (let n = 1; n <= 5; n++) {
    const graph = task(n), current = graph.tasks[0], baseRef = git("rev-parse", "HEAD");
    const id = `run-fixture-${n}`, branch = `tickmarkr/${id}`;
    const journal = Journal.create(repo, id);
    writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(graph));
    journal.append("run-start", undefined, { baseRef, branch, commands, testIntent: "configured", integrationAnchor: "journal",
      graphDefinitionHash: graphDefinitionHash(graph), effectivePolicy: { config: cfg, commands },
      channelsByRole: { worker: ["fake:fake-1"], review: ["fake:fake-2"] } });
    const baseline = await captureBaseline(repo, commands);
    const attempt = { attempt: 0, workerDispatchOrdinal: 0, retryMode: "fresh" };
    journal.append("task-dispatch", current.id, { ...attempt, assignment, base: baseRef });
    journal.append("worker-launch", current.id, { ...attempt, nonce: randomUUID() });
    writeFileSync(join(repo, "base.txt"), `value=${n}\n`);
    git("commit", "--no-gpg-sign", "-am", current.goal);
    const head = git("rev-parse", "HEAD"), commit = digest(git("log", "--format=%T:%s", "-1"));
    const result = { ok: true, summary: "done", deviations: [], raw: "" };
    journal.append("worker-result", current.id, { ...attempt, ...result, finished: true, commitsAhead: 1 });
    const { results } = await runGates(current, {
      worktree: repo, baseRef, author: assignment, result, baseline, commands, cfg,
      channels: fake.channels(cfg), adapters: [fake], artifactDir: journal.dir, journalTestTree: true,
      buildReceiptIdentity: { runId: id, taskId: current.id, attempt: 0, gateRound: 1 },
      provenance: { runId: id, taskId: current.id, attempt: 0, subject: commit },
      semanticVerdictKey: r => digest(`${current.goal}:${r.gate}`),
      onGate(e) {
        if (e.phase !== "end") return;
        const { gate, pass, meta, details, evidenceReceipt, evidenceReceipts } = e.result;
        journal.append("gate-result", current.id, { gate, pass, details, ...meta, attempt: 0, commit, evidenceReceipt, evidenceReceipts,
          ...(gate === "test" ? { subjectHead: head, testExecution: "executed" } : {}) });
      },
    });
    expect(results.filter(g => !g.pass || g.meta?.skipped)).toEqual([]);
    expect(results).toHaveLength(7);
    expect(results.find(g => g.gate === "test")?.evidenceReceipt?.subject).toEqual({ runId: id, taskId: "T1", attempt: 0, subjectCommit: head, gate: "test" });
    journal.append("task-done", current.id, { attempts: 1, assignment, taskContentDigest: taskContentDigest(current), authors: ["fake:fake-1"] });
    const tip = digest(`published-${head}`), cmdHash = commandsHash(commands), key = randomUUID();
    journal.append("merge", current.id, { from: baseRef, commit: tip, branch: `${branch}--${current.id}` });
    journal.telemetry({ ...assignment, taskId: current.id, shape: current.shape, attempts: 1, durationMs: 1500, firstAttemptOk: true, outcome: "done", gateFails: 0, consults: 0, retryMode: "fresh" });
    journal.append("tip-verify-start", undefined, { tip, cmdHash, gates: Object.keys(commands), cached: false });
    for (const [gate, cmd] of Object.entries(commands)) journal.append("tip-verify", undefined, { tip, cmdHash, gate, cmd, pass: true, exitCode: 0 });
    // No integration ref in this fixture: insert its close instead of publishing one.
    appendFileSync(join(journal.dir, "journal.jsonl"), JSON.stringify({ ts: new Date().toISOString(), event: "tip-identity-close",
      data: { tip, cmdHash, branch, key, disposition: "passed", commandFree: false } }) + "\n");
    journal.append("run-end", undefined, { runId: id, branch, tipVerify: "passed", tipProof: runEndTipProof(journal.read()), tipCloseKey: key,
      approvalDisposition: "complete", done: [current.id], failed: [], pending: [], blocked: [], human: [] });
    captures.push({ id, graph: JSON.stringify(graph), events: journal.read(), telemetry: journal.readTelemetry() });
  }
  now = Date.now() + 100;
}, 120000);

function fixture(change: (last: Capture, all: Capture[]) => void, size = 5) {
  const repo = makeTestTempDir("fleet-outcomes-");
  const all = structuredClone(captures.slice(0, size));
  change(all.at(-1)!, all);
  for (const run of all) {
    const root = join(repo, ".tickmarkr", "runs", run.id);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "graph.json"), run.graph);
    for (const [file, rows] of [["journal", run.events], ["telemetry", run.telemetry]] as const) {
      writeFileSync(join(root, `${file}.jsonl`), rows.map(r => JSON.stringify(r) + "\n").join(""));
    }
  }
  return repo;
}
const gate = (r: Capture, name: string) => r.events.find(e => e.event === "gate-result" && e.data.gate === name)!.data;
const event = (r: Capture, name: string) => r.events.find(e => e.event === name)!.data;

test("production gates through journal + telemetry produce a task-specific positive holdout signal and separate reviewer latency", () => {
  const view = report(source, now);
  expect(view.excluded).toEqual({});
  expect(view.workers).toMatchObject([{ samples: 5, train: { runs: 3 }, holdout: { runs: 2 }, cost: { meanUsd: [1, 2], priced: 5 } }]);
  expect(view.reviewers).toMatchObject([{ reviewer: "fake:fake-2", medianSeatMs: expect.any(Number) }]);
  const rank = outcomeRanker(source, now);
  expect(rank(target, channel)).toBeGreaterThan(0);
  expect(rank(target, channel)).toBe(view.workers[0].score);
  for (const patch of [{ shape: "docs" as const }, { files: ["other.txt"] }, { files: [] }, { complexity: 7 }]) {
    expect(rank({ ...target, ...patch }, channel)).toBeUndefined();
  }
  for (const patch of [{ model: "fake-2" }, { vendor: "elsewhere" }, { adapter: "elsewhere" }, { identity: "new-model" }, { channel: "api" as const }, { effort: "high" as const }]) {
    expect(rank(target, { ...channel, ...patch })).toBeUndefined();
  }
});

// Remove publication, keep the independently run gates, and change the
// terminal test to a receipt-backed single-dispatch behavioral regression.
function regression(r: Capture) {
  const test = gate(r, "test");
  Object.assign(test, { pass: false, classification: "regression", disposition: "behavioral" });
  for (const receipt of [test.evidenceReceipt, ...test.evidenceReceipts as unknown[]]) {
    (receipt as { termination: { exitCode: number } }).termination.exitCode = 1;
  }
  const end = event(r, "run-end");
  delete end.tipVerify;
  delete end.tipProof;
  delete end.tipCloseKey;
  Object.assign(end, { done: [], human: ["T1"] });
  r.events = r.events.filter(e => !e.event.startsWith("tip-") && !["merge", "task-done"].includes(e.event));
  r.events.splice(-1, 0, { ts: r.events.at(-1)!.ts, event: "task-human", taskId: "T1", data: { kind: "ladder-exhausted" } });
  Object.assign(r.telemetry[0], { outcome: "human", parkKind: "ladder-exhausted", firstAttemptOk: undefined, gateFails: 1 });
}

test("sparse, stale, tied or contradictory holdouts never steer; corroborated regressions rank below green", () => {
  const rank = (repo: string, at = now) => outcomeRanker(repo, at)(target, channel);
  expect(rank(fixture(() => {}, 4))).toBeUndefined();
  const tied = fixture((_, all) => { for (const r of all) for (const e of r.events) e.ts = new Date(now).toISOString(); });
  expect(rank(tied)).toBeUndefined();
  const split = fixture((_, all) => regression(all[3]));
  expect(rank(split)).toBeUndefined();
  const reverse = fixture((_, all) => all.slice(-2).forEach(regression));
  expect(report(reverse, now).workers[0]).toMatchObject({ reason: "holdout disagrees", score: null, holdout: { passRate: 0 } });
  expect(rank(reverse)).toBeUndefined();
  const red = fixture((_, all) => all.forEach(regression));
  expect(rank(red)).toBeLessThan(0);
  expect(rank(source, now + 5 * day)).toBeLessThan(rank(source)!);
  expect(rank(source, now + 30 * day)).toBeUndefined();
  expect(report(source, now + 91 * day).excluded).toEqual({ expired: 5 });
});

const corruptions: [string, (run: Capture, all: Capture[]) => void][] = [
  ["worker claims and telemetry alone", r => { r.events = r.events.filter(e => e.event !== "gate-result"); }],
  ["judge telemetry without worker telemetry", r => { r.telemetry[0].kind = "judge"; }],
  ["quota failover", r => { r.telemetry[0].quotaFailover = true; }],
  ["duplicate terminal telemetry", r => { r.telemetry.push(r.telemetry[0]); }],
  ["different assignment", r => { r.telemetry[0].model = "other"; }],
  ["unlaunched dispatch", r => { r.events = r.events.filter(e => e.event !== "worker-launch"); }],
  ["foreign launch", r => { event(r, "worker-launch").workerDispatchOrdinal = 1; }],
  ["contested authors", r => { event(r, "task-done").authors = ["fake:fake-1", "fake:fake-2"]; }],
  ["rewritten scope", r => { r.graph = r.graph.replace("base.txt", "other.txt"); }],
  ["stale task digest", r => { event(r, "task-done").taskContentDigest = "wrong"; }],
  ["future event", r => { r.events.at(-1)!.ts = new Date(now + day).toISOString(); }],
  ["fatal end", r => { event(r, "run-end").fatal = true; }],
  ["unknown debt", r => { event(r, "run-end").owedChecks = { known: false }; }],
  ["waiver", r => { r.events.splice(2, 0, { ts: r.events[1].ts, event: "task-approved", taskId: "T1", data: { release: "waive" } }); }],
  ["skipped lint", r => { gate(r, "lint").skipped = true; }],
  ["missing scope", r => { r.events = r.events.filter(e => e.data.gate !== "scope"); }],
  ["infra despite pass", r => { gate(r, "test").infra = true; }],
  ["unparseable approval", r => { gate(r, "review").noVerdict = true; }],
  ["self review", r => { gate(r, "review").reviewer = "fake:fake-1"; }],
  ["same vendor", r => { gate(r, "review").vendor = "fake-a"; }],
  ["unseated judge", r => { gate(r, "acceptance").judgeIndependent = false; }],
  ["wrong subject", r => { gate(r, "evidence").commit = "a".repeat(40); }],
  ["wrong verification tree", r => { gate(r, "test").verificationTree = "a".repeat(40); }],
  ["wrong review tree", r => { gate(r, "review").tree = "a".repeat(40); }],
  ["carried gate", r => { gate(r, "test").reused = true; }],
  ["selected screen", r => { gate(r, "test").selectedTests = ["only-one.test.ts"]; }],
  ["missing receipt", r => { delete gate(r, "test").evidenceReceipt; }],
  ["foreign receipt", r => {
    const test = gate(r, "test");
    const receipt = test.evidenceReceipt as { subject: { runId: string } };
    receipt.subject.runId = "run-foreign";
    test.evidenceReceipts = [receipt];
  }],
  ["duplicate subject", (r, all) => { for (const e of r.events) if (e.event === "gate-result") e.data.commit = gate(all[0], "test").commit; }],
  ["missing merge", r => { r.events = r.events.filter(e => e.event !== "merge"); }],
  ["unverified tip", r => { r.events = r.events.filter(e => e.event !== "tip-verify"); }],
  ["inconclusive test red", r => { regression(r); gate(r, "test").disposition = "infrastructure"; }],
  ["repeated gate", r => { const i = r.events.findIndex(e => e.event === "gate-result"); r.events.splice(i, 0, r.events[i]); }],
];
test.each(corruptions)("does not reward %s", (_, corrupt) => {
  const repo = fixture(corrupt);
  const view = report(repo, now);
  expect(view.verified).toBeLessThan(5);
  expect(Object.keys(view.excluded).length).toBeGreaterThan(0);
  expect(outcomeRanker(repo, now)(target, channel)).toBeUndefined();
});

function policy(r: Capture) {
  return (event(r, "run-start").effectivePolicy as { config: typeof DEFAULT_CONFIG }).config;
}
test("price adjustment requires complete comparable worker usage; no judge spend, no counterfactual or free missing inputs", () => {
  function api(metered: boolean) {
    return fixture((_, all) => {
      for (const r of all) {
        policy(r).cost = { models: { "fake-1": { inPerMtok: 2, outPerMtok: 4 } } };
        policy(r).tiers.fake.channel = "api";
        for (const kind of ["task-dispatch", "task-done"]) event(r, kind).assignment = { ...assignment, channel: "api" };
        Object.assign(r.telemetry[0], { channel: "api", tokens: { input: 100_000, output: 50_000 }, meteredAttempts: metered ? 1 : undefined });
        r.telemetry.push({ ...r.telemetry[0], kind: "judge", tokens: { input: 1_000_000, output: 5_000_000 } });
      }
    });
  }
  const priced = api(true), unknown = api(false);
  const pricedReport = report(priced, now).workers[0];
  expect(pricedReport.cost).toEqual({ priced: 5, unknown: 0, meanUsd: [0.4, 0.4] });
  expect(report(unknown, now).workers[0].cost).toEqual({ priced: 0, unknown: 5, meanUsd: null });
  expect(outcomeRanker(priced, now)(target, channel)).toBeUndefined();
  expect(outcomeRanker(priced, now)(target, { ...channel, channel: "api" })).toBeGreaterThan(outcomeRanker(source, now)(target, channel)!);
  expect(pricedReport.score).toBeGreaterThan(report(unknown, now).workers[0].score);
});

test("bounded reads refuse links, torn rows and oversized files without echoing journal content", () => {
  const repo = fixture(() => {}), runs = join(repo, ".tickmarkr", "runs");
  symlinkSync(join(runs, captures[0].id), join(runs, "run-link"));
  truncateSync(join(runs, captures[1].id, "graph.json"), 3 * 1024 * 1024);
  appendFileSync(join(runs, captures[2].id, "journal.jsonl"), "{\"private-note\"");
  appendFileSync(join(runs, captures[3].id, "telemetry.jsonl"), "null\n");
  const view = report(repo, now);
  expect(view).toMatchObject({ verified: 2, excluded: { unsafeRun: 1, unreadableOrIncompleteRun: 3 } });
  expect(outcomeCommand([], repo, now).out).not.toMatch(/private-note|base\.txt/);
  expect(outcomeRanker(repo, now)(target, channel)).toBeUndefined();
});

test("reset is explicit, local and inclusive; a damaged cursor never restores old successes", () => {
  const repo = fixture(() => {}), root = join(repo, ".tickmarkr");
  const file = join(root, "runs", captures[0].id, "journal.jsonl");
  const bytes = readFileSync(file);
  expect(outcomeCommand(["reset", "--typo"], repo, now).code).toBe(2);
  expect(outcomeRanker(repo, now)(target, channel)).toBeGreaterThan(0);
  expect(outcomeCommand(["reset", "--json"], repo, now).code).toBe(0);
  expect(report(repo, now)).toMatchObject({ since: now, verified: 0, excluded: { beforeReset: 5 } });
  expect(outcomeRanker(repo, now)(target, channel)).toBeUndefined();
  expect(outcomeRanker(source, now)(target, channel)).toBeGreaterThan(0);
  expect(readFileSync(file).equals(bytes)).toBe(true);
  writeFileSync(join(root, "fleet-outcomes-since.json"), "{}");
  expect(outcomeCommand([], repo, now).code).toBe(1);
  expect(outcomeRanker(repo, now)(target, channel)).toBeUndefined();
});
