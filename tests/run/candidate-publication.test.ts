// 2.39.0: with gates.stack.candidateProof on, a task is published only after the full test command passes on its exact
// merged commit. Every case drives the production daemon; the test command records the commit it ran on.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { approve } from "../../src/cli/commands/approve.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import * as rounds from "../../src/run/candidate-round.js";
import { runDaemon, type RunSummary } from "../../src/run/daemon.js";
import { Journal, TASK_REMOVED_EVENT, type JournalEvent } from "../../src/run/journal.js";
import { stackFoldFor } from "../../src/run/stack-publish.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

// A busy host would turn a genuine red into a "recorded under heavy load" park; these cases are about the red itself.
vi.mock("node:os", async (original) => ({ ...await original<typeof import("node:os")>(), loadavg: () => [1, 1, 1] }));

afterEach(() => vi.restoreAllMocks());

const gates = ["build", "test", "lint", "evidence", "scope"];
const work = (file: string) => ({ shell: `echo ${file} > ${file}.txt && ${COMMIT} ${file}`, result: { ok: true, summary: file } });

function fixture(runId: string, tasks: Record<string, string>, check: string, extra = "", over: Record<string, unknown> = {}, lint = "") {
  const state = makeTestTempDir("candidate-publication-");
  const trace = join(state, "trace");
  const { repo, scriptPath } = setupRepo(Object.keys(tasks).map((id) => T(id, { gates, ...over })), {
    tasks: Object.fromEntries(Object.entries(tasks).map(([id, file]) => [id, [work(file)]])),
    consult: { action: "human", notes: "parked" },
  }, `concurrency: 2\ngates:\n  test: |-\n    git rev-parse HEAD >> '${trace}'; ${check.replaceAll("@state", state)}\n  stack: { candidateProof: true }\n${lint && `  lint: ${JSON.stringify(lint.replaceAll("@state", state))}\n`}${extra}`);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const driver = new SubprocessDriver();
  driver.notify = async () => {};
  const read = () => Journal.open(repo, runId).read();
  return {
    repo, state, git, read, base: git("rev-parse", "HEAD"), ref: `refs/heads/tickmarkr/${runId}`,
    rows: (event: string, taskId?: string) => read().filter((row) => row.event === event && (!taskId || row.taskId === taskId)),
    ranOn: (commit: unknown) => existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter((line) => line === commit).length : 0,
    run: (resume = false, narrate?: (row: JournalEvent) => void): Promise<RunSummary> =>
      runDaemon(repo, { adapters: [new FakeAdapter(scriptPath)], driver, runId, resume, approvalWindowMs: 0, ...(narrate ? { narrate } : {}) }),
  };
}

test("a live completion publishes the commit its own full test passed on and the final check still runs on its own", async () => {
  const fx = fixture("run-live", { T1: "one" }, "true");
  const summary = await fx.run();
  expect(summary).toMatchObject({ done: ["T1"], tipVerify: "passed" });
  const [merge] = fx.rows("merge");
  const S = fx.git("rev-parse", fx.ref);
  expect(merge!.data).toMatchObject({ commit: S, from: fx.base });
  expect(fx.rows("gate-result", "T1").find((row) => row.data.executionKey === merge!.data.executionKey)?.data).toMatchObject({ gate: "test", pass: true, S });
  expect(fx.ranOn(S)).toBe(2);
  expect(fx.rows("tip-verify").map((row) => row.data.cached === true)).toEqual([false]);
  await fx.run(true);
  expect(fx.rows("merge")).toHaveLength(1);
  expect(fx.git("rev-parse", fx.ref)).toBe(S);
  // A task removed from the graph while its candidate park was half written does not block a later resume.
  const { runId, engagementKey } = fx.rows("stack-leave").at(-1)?.data ?? fx.rows("stack-join").at(-1)!.data;
  const removed = [
    { event: "stack-leave", data: { runId, engagementKey, attempt: 0, joinKey: "gone", dispositionKey: "gone-park", disposition: "park" } },
    { event: TASK_REMOVED_EVENT, data: { cause: "graph-changed", prior: "human", fingerprint: "gone" } },
  ].map((row) => JSON.stringify({ ts: new Date().toISOString(), taskId: "T9", ...row }));
  appendFileSync(join(fx.repo, ".tickmarkr", "runs", "run-live", "journal.jsonl"), removed.join("\n") + "\n");
  await fx.run(true);
  expect(fx.rows("task-human", "T9")).toEqual([]);
  // Another run's reused verdict earlier in the journal does not move this run's proof root.
  const events = fx.read();
  const foreign = { ...events[0]!, event: "gate-result", taskId: "T1", data: { gate: "lint", pass: true, originRunRoot: "/another/run" } } as JournalEvent;
  expect([...stackFoldFor(Journal.open(fx.repo, "run-live"), [events[0]!, foreign, ...events.slice(1)]).executions.keys()]).toEqual([merge!.data.executionKey]);
}, 180_000);

test("two tasks that pass alone but fail together never both reach the integration branch", async () => {
  const fx = fixture("run-combined", { T1: "one", T2: "two" }, "if test -f one.txt && test -f two.txt; then echo 'combined failure'; exit 1; fi");
  const summary = await fx.run();
  const merges = fx.rows("merge");
  expect(merges).toHaveLength(1);
  expect(summary.done).toEqual([merges[0]!.taskId]);
  expect(fx.git("rev-parse", fx.ref)).toBe(merges[0]!.data.commit);
  // The refused candidate was built on its sibling's publication, not on the stale parent.
  const refused = ["T1", "T2"].find((id) => id !== merges[0]!.taskId)!;
  expect(fx.rows("stack-join", refused).at(-1)!.data.E).toBe(merges[0]!.data.commit);
  expect(fx.rows("gate-result", refused).some((row) => row.data.gate === "test" && row.data.pass === false && row.data.E === merges[0]!.data.commit)).toBe(true);
}, 180_000);

test("work that breaks lint only once merged goes back for repair as a lint failure and publishes after the cause is fixed", async () => {
  const fx = fixture("run-lint", { T1: "one", T2: "two" }, "true", "", {}, "test -f '@state/fixed' || ! { test -f one.txt && test -f two.txt; }");
  await fx.run();
  const [first] = fx.rows("merge");
  expect(fx.rows("merge")).toHaveLength(1);
  const refused = ["T1", "T2"].find((id) => id !== first!.taskId)!;
  expect(fx.rows("gate-result", refused).filter((row) => row.data.gate === "lint" && row.data.pass === false)
    .some((row) => String(row.data.details).includes("exact merged commit"))).toBe(true);
  expect(fx.rows("task-dispatch", refused).length).toBeGreaterThan(1);
  expect(fx.rows("stack-reservation", refused)).toHaveLength(1); // unchanged repairs reuse the known failure
  expect(fx.rows("task-human", refused).at(-1)!.data).toMatchObject({ kind: "gate-fail" });
  expect(fx.git("rev-parse", fx.ref)).toBe(first!.data.commit);
  writeFileSync(join(fx.state, "fixed"), "");
  await approve(["run-lint", refused, "--recheck", "--by", "operator"], fx.repo);
  expect((await fx.run(true)).done.toSorted()).toEqual(["T1", "T2"]);
}, 240_000);

test("a failed candidate leaves the branch alone; a recheck publishes once after the cause is fixed", async () => {
  const fx = fixture("run-recheck", { T1: "one" }, "test ! -f one.txt || test -f '@state/fixed'");
  expect((await fx.run()).done).toEqual([]);
  expect(fx.git("rev-parse", fx.ref)).toBe(fx.base);
  expect(fx.rows("merge")).toEqual([]);
  const before = fx.rows("stack-reservation").length;
  const reds = fx.rows("gate-result", "T1").filter((row) => row.data.gate === "test");
  expect(reds.filter((row) => row.data.executionKey !== undefined)).toHaveLength(before);
  expect(String(fx.rows("task-human", "T1").at(-1)!.data.reason)).not.toContain("unproved");
  expect(fx.ranOn(fx.rows("stack-close").at(-1)!.data.S)).toBe(0); // the unchanged retry reused the known failure
  // Turning the switch off cannot let this run publish the failing work through the direct path.
  const config = join(fx.repo, ".tickmarkr", "config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("candidateProof: true", "candidateProof: false"));
  await approve(["run-recheck", "T1", "--recheck", "--by", "operator"], fx.repo);
  expect((await fx.run(true)).done).toEqual([]);
  expect(fx.git("rev-parse", fx.ref)).toBe(fx.base);
  expect(fx.rows("stack-reservation")).toHaveLength(before + 1);
  const dispatches = fx.rows("task-dispatch").length;
  await approve(["run-recheck", "T1", "--recheck", "--by", "operator"], fx.repo);
  writeFileSync(join(fx.state, "fixed"), "");
  expect((await fx.run(true)).done).toEqual(["T1"]);
  await fx.run(true);
  const merges = fx.rows("merge");
  expect(merges).toHaveLength(1);
  expect(fx.git("rev-parse", fx.ref)).toBe(merges[0]!.data.commit);
  expect(fx.rows("stack-reservation")).toHaveLength(before + 2);
  expect(fx.rows("recheck-battery", "T1").map((row) => row.data.pass)).toEqual([false, true]);
  expect(fx.rows("task-dispatch")).toHaveLength(dispatches);
}, 180_000);

test("a task released by an operator approval publishes through its own candidate", async () => {
  const fx = fixture("run-approval", { T1: "one" }, "true", "", { humanGate: true });
  expect((await fx.run()).human).toEqual(["T1"]);
  await approve(["run-approval", "T1", "--by", "operator"], fx.repo);
  expect((await fx.run(true)).done).toEqual(["T1"]);
  await fx.run(true);
  const merges = fx.rows("merge");
  expect(merges).toHaveLength(1);
  expect(fx.git("rev-parse", fx.ref)).toBe(merges[0]!.data.commit);
  expect(fx.rows("gate-result", "T1").filter((row) => row.data.executionKey === merges[0]!.data.executionKey && row.data.pass === true)).toHaveLength(1);
}, 120_000);

test("a waived test gate still needs a passing candidate before anything is published", async () => {
  const fx = fixture("run-waived", { T1: "one" }, "test ! -f one.txt || test -f '@state/fixed'");
  expect((await fx.run()).human).toEqual(["T1"]);
  await approve(["run-waived", "T1", "--waive", "--by", "operator"], fx.repo);
  expect((await fx.run(true)).done).toEqual([]);
  expect(fx.rows("merge")).toEqual([]);
  expect(fx.git("rev-parse", fx.ref)).toBe(fx.base);
  writeFileSync(join(fx.state, "fixed"), "");
  await approve(["run-waived", "T1", "--recheck", "--by", "operator"], fx.repo);
  expect((await fx.run(true)).done).toEqual(["T1"]);
}, 240_000);

test("an integration branch moved during the candidate test is neither overwritten nor published to", async () => {
  const fx = fixture("run-moved", { T1: "one" }, "if test -f one.txt; then git update-ref refs/heads/tickmarkr/run-moved refs/heads/foreign; fi");
  const foreign = fx.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "foreign");
  fx.git("update-ref", "refs/heads/foreign", foreign);
  const summary = await fx.run();
  expect(summary.human).toEqual(["T1"]);
  expect(fx.rows("merge")).toEqual([]);
  expect(fx.git("rev-parse", fx.ref)).toBe(foreign);
}, 120_000);

test("a task branch moved during the candidate test is gated again before anything is published", async () => {
  const fx = fixture("run-subject", { T1: "one" }, "true");
  const settle = rounds.settleCandidateRound;
  let moved = "";
  vi.spyOn(rounds, "settleCandidateRound").mockImplementationOnce(async (options) => {
    const result = await settle(options);
    const branch = String(Journal.open(fx.repo, "run-subject").read().findLast((row) => row.event === "stack-join")!.data.branch);
    moved = fx.git("commit-tree", `${branch}^{tree}`, "-p", branch, "-m", "moved subject");
    fx.git("update-ref", `refs/heads/${branch}`, moved);
    return result;
  });
  await fx.run();
  expect(fx.rows("tip-moved")).toHaveLength(1);
  const first = fx.rows("stack-close")[0]!.data.S;
  for (const merge of fx.rows("merge")) {
    expect(merge.data.commit).not.toBe(first);
    expect(fx.git("rev-parse", `${String(merge.data.commit)}^2`)).toBe(moved);
  }
  expect(fx.git("rev-parse", fx.ref)).toBe(fx.rows("merge")[0]?.data.commit ?? fx.base);
}, 120_000);

test("a candidate whose proof disappears before publication is refused", async () => {
  const fx = fixture("run-proofless", { T1: "one" }, "true");
  const settle = rounds.settleCandidateRound;
  vi.spyOn(rounds, "settleCandidateRound").mockImplementationOnce(async (options) => {
    const result = await settle(options);
    rmSync(join(options.journal.dir, "proof"), { recursive: true });
    return result;
  });
  await fx.run().catch(() => undefined);
  expect(fx.rows("merge")).toEqual([]);
  expect(fx.git("rev-parse", fx.ref)).toBe(fx.base);
}, 120_000);

test("a project without a test command cannot publish and is told how to fix it", async () => {
  const { repo, fake } = setupRepo([T("T1", { gates })], { tasks: { T1: [work("one")] } }, "gates: { stack: { candidateProof: true } }\n");
  const driver = new SubprocessDriver();
  driver.notify = async () => {};
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const summary = await runDaemon(repo, { adapters: [fake], driver, runId: "run-commandless", approvalWindowMs: 0 });
  expect(summary.human).toEqual(["T1"]);
  const rows = Journal.open(repo, "run-commandless").read();
  expect(String(rows.find((row) => row.event === "task-human")!.data.reason)).toContain("configure a runnable test command");
  expect(rows.some((row) => row.event === "merge")).toBe(false);
  expect(execFileSync("git", ["rev-parse", "refs/heads/tickmarkr/run-commandless"], { cwd: repo, encoding: "utf8" }).trim()).toBe(base);
}, 120_000);
