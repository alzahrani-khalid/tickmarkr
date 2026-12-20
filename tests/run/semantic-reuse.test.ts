import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { shq } from "../../src/adapters/types.js";
import { approve } from "../../src/cli/commands/approve.js";
import { graphDefinitionHash, loadGraph, saveGraph } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import * as gitModule from "../../src/run/git.js";
import { createWorktree } from "../../src/run/git.js";
import { Journal, reviewRoundsSinceApproval, type JournalEvent } from "../../src/run/journal.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const semantics = ["acceptance", "review"] as const;
type Gate = typeof semantics[number];
const results = (events: JournalEvent[], gate: string) => events.filter(e => e.taskId === "T1" && e.event === "gate-result" && e.data.gate === gate);
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function fixture(runId: string, options: {
  work?: string[];
  lint?: string;
  config?: object;
  task?: object;
  review?: (prompt: string, call: number) => object;
} = {}) {
  const dir = makeTestTempDir("semantic-reuse-");
  const tests = join(dir, "tests");
  const green = join(dir, "green");
  const commands = { build: "true", lint: options.lint ?? "true", test:
    `if [[ "$PWD" == *--T1 ]]; then echo test >> ${shq(tests)}; [ -f ${shq(green)} ] || { echo 'FAIL work.test.ts > slow'; echo 'Error: Test timed out in 5000ms.'; exit 1; }; fi` };
  const work = options.work ?? [`echo one > work.txt && ${COMMIT} work`];
  const { repo, fake } = setupRepo([T("T1", { files: ["work.txt", "work.test.ts"], ...options.task })], { tasks: { T1: [
    ...work.map(shell => ({ shell, result: { ok: true, summary: "landed" } })),
    { shell: `touch ${shq(green)}`, result: { ok: true, summary: "unchanged" } },
  ] } }, stringify({ gates: commands, visibility: { llm: "pane" }, ...options.config }));
  const calls = { acceptance: 0, review: 0 };
  const headless = fake.headlessCommand.bind(fake);
  fake.headlessCommand = (path, model) => {
    const prompt = readFileSync(path, "utf8");
    if (prompt.startsWith("TICKMARKR-JUDGE")) calls.acceptance++;
    if (prompt.startsWith("TICKMARKR-REVIEW")) {
      calls.review++;
      if (options.review) {
        const nonce = prompt.match(/^VERDICT_NONCE:\s*(\S+)$/m)?.[1];
        return `printf '%s\\n' ${shq(JSON.stringify({ nonce, ...options.review(prompt, calls.review) }))}`;
      }
    }
    return headless(path, model);
  };
  const journal = () => Journal.open(repo, runId);
  const run = (resume = true) => runDaemon(repo, { runId, resume, adapters: [fake], approvalWindowMs: 1 });
  return { runId, repo, fake, calls, run, journal, green, commands,
    countTests: () => existsSync(tests) ? readFileSync(tests, "utf8").trim().split("\n").length : 0 };
}

// Start a real battery from landed work. Its test red parks immediately under --on-red park,
// leaving both semantic verdicts measured by production on the exact subject of the next decision.
async function testPark(runId: string) {
  const f = fixture(runId);
  const baseRef = git(f.repo, "rev-parse", "HEAD");
  const branch = `tickmarkr/${runId}`;
  git(f.repo, "branch", branch, baseRef);
  const wt = await createWorktree(f.repo, `${branch}--T1`, baseRef);
  writeFileSync(join(wt, "work.txt"), "one\n");
  git(wt, "add", "work.txt");
  // A later cherry-pick without --ff must have a different HEAD even on a fast host.
  execFileSync("git", ["commit", "--no-gpg-sign", "-m", "work"], {
    cwd: wt, env: { ...process.env, GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" },
  });
  const journal = Journal.create(f.repo, runId);
  journal.append("run-start", undefined, { baseRef, branch, commands: f.commands, graphDefinitionHash: graphDefinitionHash(loadGraph(f.repo)) });
  journal.append("task-dispatch", "T1", { attempt: 0, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } });
  journal.append("worker-result", "T1", { ok: true, summary: "landed", deviations: [] });
  journal.append("gate-result", "T1", { gate: "test", pass: false, commit: git(wt, "rev-parse", "HEAD"), attempt: 0 });
  journal.append("task-human", "T1", { kind: "gate-fail" });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({
    commands: Object.fromEntries(Object.keys(f.commands).map(g => [g, { exitCode: 0, fingerprints: [] }])),
  }));
  await approve([runId, "T1", "--recheck", "--gate", "test"], f.repo);
  expect((await f.run()).human).toEqual(["T1"]);
  expect(f.calls).toEqual({ acceptance: 1, review: 1 });
  const events = journal.read();
  const testRow = results(events, "test").at(-1)!;
  expect(testRow.data.tree).toBe(git(f.repo, "rev-parse", `${branch}--T1^{tree}`));
  const source = { acceptance: results(events, "acceptance").at(-1)!, review: results(events, "review").at(-1)! };
  for (const gate of semantics) expect(source[gate].data).toMatchObject({
    pass: true, commit: testRow.data.commit, subjectHead: git(f.repo, "rev-parse", `${branch}--T1`), tree: testRow.data.tree,
  });
  return { ...f, branch, source, journal };
}

function expectReuse(events: JournalEvent[], gate: Gate, source: JournalEvent, head = source.data.subjectHead) {
  const notes = events.filter(e => e.taskId === "T1" && e.event === "gate-reused-verdict" && e.data.gate === gate);
  expect(notes.map(e => e.data)).toMatchObject([{ pass: true, subject: source.data.commit, sourceTs: source.ts, sourceAttempt: source.data.attempt }]);
  const rows = results(events, gate);
  expect(rows.map(e => e.data)).toMatchObject([{ reused: true, pass: true, commit: source.data.commit,
    tree: source.data.tree, subjectHead: head, details: source.data.details,
    sourceHead: source.data.subjectHead, sourceAttempt: source.data.attempt, sourceTs: source.ts }]);
  expect(rows[0]!.data.durationMs).toBeUndefined();
  expect(rows[0]!.data.invocations).toBeUndefined();
  expect(rows[0]!.data.seatDurationMs).toBeUndefined();
  expect(events.filter(e => e.taskId === "T1" && e.event === "phase-start" && e.data.gate === gate)).toEqual([]);
}

test("test: after approve waives the test gate the resumed round reuses the green acceptance and review of the same tree and draws no review round", async () => {
  const f = await testPark("run-semantic-waiver");
  const before = f.journal.read().length, tests = f.countTests();
  await approve([f.runId, "T1", "--waive", "--gate", "test"], f.repo);
  expect((await f.run()).done).toEqual(["T1"]);
  const all = f.journal.read(), round = all.slice(before);
  for (const gate of semantics) expectReuse(round, gate, f.source[gate]);
  expect(f.calls).toEqual({ acceptance: 1, review: 1 });
  expect(results(round, "test")).toEqual([]);
  expect(f.countTests()).toBe(tests);
  expect(reviewRoundsSinceApproval(all, "T1")).toBe(0);
}, 60_000);

test("test: a forced fresh test round of an unchanged subject reuses both semantic verdicts and journals each reuse", async ({ onTestFinished }) => {
  const f = fixture("run-semantic-live");
  // A timeout taking twice its baseline earns a separate host-starvation retry.
  // Run the real commands, but give this fixture's baseline and tests equal durations
  // so the only extra launch under test is the forced fresh round.
  const sh = gitModule.sh;
  const timing = vi.spyOn(gitModule, "sh").mockImplementation(async (...args) => {
    const result = await sh(...args);
    return args[0].includes(f.commands.test) ? { ...result, durationMs: 10 } : result;
  });
  onTestFinished(() => { timing.mockRestore(); });
  expect((await f.run(false)).done).toEqual(["T1"]);
  const events = f.journal().read();
  const forced = events.findIndex(e => e.taskId === "T1" && e.event === "gate-fresh-forced");
  expect(forced).toBeGreaterThan(0);
  expect(events[forced]!.data.reason).toBe("no-commit-timeout-red");
  const round = events.slice(forced);
  for (const gate of semantics) expectReuse(round, gate, results(events.slice(0, forced), gate).at(-1)!);
  expect(f.calls).toEqual({ acceptance: 1, review: 1 });
  expect(results(events, "test")[0]!.data.hostStarvedRerun).toBeUndefined();
  expect(f.countTests()).toBe(2);
  expect(results(round, "test").map(e => e.data)).toMatchObject([{ pass: true, testExecution: "executed" }]);

  // Restart just before the forced round published acceptance. The gate prefix stops at
  // test. Neither a cached test green nor that short prefix answers this outstanding force.
  const cut = events.findIndex((e, i) => i > forced && e.event === "gate-reused-verdict" && e.data.gate === "acceptance");
  const start = events.find(e => e.event === "run-start")!.data;
  const green = results(events.slice(0, forced), "acceptance").at(-1)!;
  for (const mode of ["timeout", "outside", "pending"]) {
    const history = events.slice(0, cut);
    if (mode === "outside") history[forced] = { ...events[forced]!, data: {
      ...events[forced]!.data, reason: "no-commit-out-of-scope-red", tree: green.data.tree,
    } };
    if (mode === "pending") {
      const [force] = history.splice(forced, 1);
      const phase = history.map(e => e.taskId === "T1" && e.event === "phase-start" && e.data.phase === "gates").lastIndexOf(true);
      history.splice(phase, 0, force!);
    }
    writeFileSync(join(f.journal().dir, "journal.jsonl"), history.map(e => JSON.stringify(e)).join("\n") + "\n");
    git(f.repo, "update-ref", `refs/heads/${start.branch}`, String(start.baseRef));
    await createWorktree(f.repo, `${start.branch}--T1`, String(green.data.subjectHead));
    const before = f.countTests();
    expect((await f.run()).done, mode).toEqual(["T1"]);
    const resumed = f.journal().read().slice(history.length);
    for (const gate of semantics) expectReuse(resumed, gate, results(history, gate).at(-1)!);
    expect(f.calls, mode).toEqual({ acceptance: 1, review: 1 });
    expect(f.countTests(), mode).toBe(before + 1);
    expect(results(resumed, "test").map(e => e.data)).toMatchObject([{ pass: true, testExecution: "executed" }]);
  }
}, 60_000);

test("test: after approve rechecks a test park the round reuses an acceptance green recorded before that approval and runs a missing review normally", async () => {
  const f = await testPark("run-semantic-recheck");
  const file = join(f.journal.dir, "journal.jsonl");
  const withoutReview = f.journal.read().filter(e => !(e.event === "gate-result" && e.data.gate === "review"));
  writeFileSync(file, withoutReview.map(e => JSON.stringify(e)).join("\n") + "\n");
  f.journal.append("gate-result", "T2", f.source.review.data);
  Journal.create(f.repo, "run-other-task-history").append("gate-result", "T1", f.source.review.data);
  const before = f.journal.read().length;
  await approve([f.runId, "T1", "--recheck", "--gate", "test"], f.repo);
  writeFileSync(f.green, "");
  expect((await f.run()).done).toEqual(["T1"]);
  const round = f.journal.read().slice(before);
  expectReuse(round, "acceptance", f.source.acceptance);
  expect(f.calls).toEqual({ acceptance: 1, review: 2 });
  expect(results(round, "review").map(e => [e.data.pass, e.data.reused])).toEqual([[true, undefined]]);
  expect(results(round, "test").map(e => e.data)).toMatchObject([{ pass: true, testExecution: "executed" }]);
}, 60_000);

test.each([
  { name: "above-floor seat", higherSeat: true, repair: false, defer: false },
  { name: "resolved material", higherSeat: false, repair: true, defer: false },
  { name: "deferred minor", higherSeat: false, repair: false, defer: true },
  { name: "all three", higherSeat: true, repair: true, defer: true },
])("a forced test round reuses a green review after its own $name", async ({ higherSeat, repair, defer }) => {
  const f = fixture("run-review-effects", {
    task: { complexity: 2, routingHints: { pin: { via: "fake", model: "fake-1" } } },
    config: { review: { floor: "worker" }, routing: { floors: { implement: "mid" } } },
    work: [`echo one > work.txt && ${COMMIT} work`, ...(repair ? [`echo repaired > work.txt && ${COMMIT} repair`] : [])],
    review: (prompt, call) => {
      if (repair && call === 1) return { approve: false, resolved: [], reraised: [],
        findings: [{ note: "work.txt:1 bad", severity: "material" }] };
      const resolved = [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map(match => match[1]);
      const findings = defer ? [{ note: "work.txt: nit", severity: "minor", defer: true, rationale: "non-blocking" }] : [];
      return { approve: true, resolved, reraised: [], findings };
    },
  });
  if (higherSeat) f.fake.channels = () => [
    { adapter: "fake", model: "fake-1", vendor: "fake-a", channel: "sub", tier: "mid" },
    { adapter: "fake", model: "fake-2", vendor: "fake-b", channel: "sub", tier: "frontier" },
  ];
  expect((await f.run(false)).done).toEqual(["T1"]);
  const events = f.journal().read();
  const forced = events.findIndex(e => e.taskId === "T1" && e.event === "gate-fresh-forced");
  expect(forced).toBeGreaterThan(0);
  const before = events.slice(0, forced);
  const review = results(before, "review").at(-1)!;
  expect(review.data.pass).toBe(true);
  if (higherSeat && !repair) expect(review.data).toMatchObject({ reviewerFloor: "mid", reviewerTier: "frontier" });
  if (repair) expect(review.data.resolved).toEqual([expect.any(String)]);
  if (defer) expect(review.data.findings).toMatchObject([{ class: "review:deferred/minor" }]);
  expect(f.calls.review).toBe(repair ? 2 : 1);
  for (const gate of semantics) expectReuse(events.slice(forced), gate, results(before, gate).at(-1)!);
}, 60_000);

test("a forced test round after a lint recheck funds a repair keeps the repaired HEAD and reuses both greens", async () => {
  const lintGreen = shq(join(makeTestTempDir("lint-repair-"), "green"));
  // Pin the committer dates so an ordinary cherry-pick would change even a just-created commit.
  const commit = (n: number) => `echo ${n} > work.txt && git add work.txt && GIT_COMMITTER_DATE=2001-01-01T00:00:0${n}Z git commit --no-gpg-sign -m work${n}`;
  const f = fixture("run-recheck-then-force", {
    task: { routingHints: { pin: { via: "fake", model: "fake-1" } } },
    lint: `if [[ "$PWD" == *--T1 ]]; then [ -f ${lintGreen} ] || { echo "lint err"; exit 1; }; fi`,
    work: [commit(1), commit(2), `touch ${lintGreen} && ${commit(3)}`],
  });
  expect((await f.run(false)).human).toEqual(["T1"]);
  expect(results(f.journal().read(), "lint").at(-1)!.data.pass).toBe(false);
  await approve([f.runId, "T1", "--recheck", "--on-red", "repair"], f.repo);
  expect((await f.run()).done).toEqual(["T1"]);
  const events = f.journal().read();
  const forced = events.findIndex(e => e.taskId === "T1" && e.event === "gate-fresh-forced");
  expect(forced).toBeGreaterThan(0);
  const before = events.slice(0, forced), round = events.slice(forced);
  expect(results(round, "test").at(-1)!.data.subjectHead).toBe(results(before, "test").at(-1)!.data.subjectHead);
  expect(f.calls).toEqual({ acceptance: 1, review: 1 });
  for (const gate of semantics) expectReuse(round, gate, results(before, gate).at(-1)!);
}, 90_000);

test("test: the semantic reuse closed table reuses a new head with the same identity and runs again for a changed tree subject base author or input", async () => {
  const f = await testPark("run-semantic-table");
  const file = join(f.journal.dir, "journal.jsonl");
  const history = readFileSync(file, "utf8");
  const graph = loadGraph(f.repo);
  const config = join(f.repo, ".tickmarkr", "config.yaml");
  const policy = readFileSync(config, "utf8");
  const head = String(f.source.review.data.subjectHead);

  type Cell = { label: string; hits: Gate[]; acceptance?: Record<string, unknown>; review?: Record<string, unknown> };
  const cells: Cell[] = [
    { label: "both delivered after approval", hits: [...semantics] },
    { label: "newer red acceptance", acceptance: { pass: false }, hits: ["review"] },
    { label: "newer seatless review", review: { reviewer: undefined }, hits: ["acceptance"] },
    { label: "different measured floor", review: { reviewerFloor: "cheap" }, hits: ["acceptance"] },
    { label: "different trees", acceptance: { tree: "other" }, review: { tree: "other" }, hits: [] },
    { label: "different head on same tree", review: { subjectHead: "other" }, hits: [...semantics] },
    { label: "different base", acceptance: { subjectBase: "other" }, hits: ["review"] },
    { label: "missing base", review: { subjectBase: undefined }, hits: ["acceptance"] },
    { label: "partial and missing verdict", acceptance: { partial: true }, review: { pass: undefined }, hits: [] },
    { label: "changed judge rules", hits: ["review"] },
    { label: "different subject on same tree", acceptance: { commit: "other" }, hits: ["review"] },
    { label: "legacy unstamped greens", acceptance: { semanticInputs: undefined }, review: { tree: undefined }, hits: [] },
    { label: "infra and no verdict", acceptance: { infra: true }, review: { noVerdict: true }, hits: [] },
    { label: "skipped and declined", acceptance: { skipped: true }, review: { verdict: "skipped" }, hits: [] },
    { label: "edited criterion", hits: [] },
    { label: "changed policy", hits: ["acceptance"] },
    { label: "new carried finding", review: { findings: [{ class: "review:deferred", path: "work.txt", symbol: "work",
      note: "work.txt: follow up on work", fingerprint: "review:deferred|work.txt|work" }] }, hits: ["acceptance"] },
    { label: "rerouted author", hits: [] },
    { label: "repair commit", hits: [] },
    { label: "empty commit", hits: [] },
    { label: "review park with pending force", hits: [] },
  ];
  for (const cell of cells) {
    // Replay each independent cell from the same measured park; no prior cell lends a verdict.
    writeFileSync(file, history);
    writeFileSync(config, policy);
    saveGraph(f.repo, graph);
    const wt = await createWorktree(f.repo, `${f.branch}--T1`, head);
    if (cell.label === "repair commit" || cell.label === "empty commit") {
      if (cell.label === "repair commit") {
        writeFileSync(join(wt, "work.txt"), "repaired\n");
        git(wt, "add", "work.txt");
      }
      git(wt, "commit", "--allow-empty", "--no-gpg-sign", "-m", cell.label);
    }
    if (cell.label === "edited criterion") {
      const changed = structuredClone(graph);
      changed.tasks[0]!.acceptance = ["the edited criterion"];
      saveGraph(f.repo, changed);
      f.journal.append("graph-rehash", undefined, { from: graphDefinitionHash(graph), to: graphDefinitionHash(changed) });
    }
    if (cell.label === "changed judge rules") writeFileSync(config, policy + "\nrouting: { deny: { judge: { models: [never-present] } } }\n");
    if (cell.label === "changed policy") writeFileSync(config, policy + "\nreview: { policy: full }\n");
    if (cell.label === "rerouted author") {
      // A second seat attests the same patch. The author fold now excludes both vendors.
      f.journal.append("task-dispatch", "T1", { attempt: 2, assignment: { adapter: "fake", model: "fake-2", channel: "api", tier: "frontier" } });
      f.journal.append("worker-result", "T1", { ok: true, summary: "rerouted" });
      f.journal.append("gate-result", "T1", { gate: "test", pass: false, commit: f.source.review.data.commit, attempt: 2 });
      f.journal.append("task-human", "T1", { kind: "gate-fail", firstRedGate: "test" });
    }
    const otherPark = cell.label === "review park with pending force";
    if (otherPark) {
      f.journal.append("gate-result", "T1", { ...f.source.review.data, pass: false });
      f.journal.append("task-human", "T1", { kind: "gate-fail", firstRedGate: "review" });
      f.journal.append("gate-fresh-forced", "T1", { gate: "test", commit: f.source.review.data.commit, attempt: 1 });
    }
    await approve([f.runId, "T1", "--recheck", "--gate", otherPark ? "review" : "test"], f.repo);
    for (const gate of semantics) {
      f.journal.append("gate-result", "T1", { ...f.source[gate].data, ...cell[gate] });
    }
    const prior = f.journal.read();
    const calls = { ...f.calls };
    expect((await f.run()).human, cell.label).toEqual(["T1"]);
    const round = f.journal.read().slice(prior.length);
    const hits = round.filter(e => e.event === "gate-reused-verdict" && semantics.some(g => e.data.gate === g));
    expect(hits.map(e => e.data.gate), cell.label).toEqual(cell.hits);
    for (const gate of semantics) {
      if (cell.hits.includes(gate)) {
        expectReuse(round, gate, results(prior, gate).at(-1)!, git(f.repo, "rev-parse", `${f.branch}--T1`));
        expect(f.calls[gate], cell.label).toBe(calls[gate]);
      } else {
        expect(results(round, gate).map(e => e.data.reused), cell.label).toEqual([undefined]);
        expect(round.filter(e => e.event === "phase-start" && e.data.gate === gate), cell.label).toHaveLength(1);
        // In this two-vendor pool the mixed-author review runs its pick and finds neither seat independent.
        if (cell.label === "rerouted author" && gate === "review") {
          expect(results(round, gate)[0]!.data.noEligibleReviewer).toBe(true);
        } else expect(f.calls[gate], cell.label).toBe(calls[gate] + 1);
      }
    }
  }
}, 300_000);
