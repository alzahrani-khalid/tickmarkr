import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { approve } from "../../../src/cli/commands/approve.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { loadGraph, saveGraph } from "../../../src/graph/graph.js";
import { runDaemon } from "../../../src/run/daemon.js";
import * as scratch from "../../../src/run/stack-scratch.js";
import { stackScratchRef } from "../../../src/run/stack-verify.js";
import { Journal, physicalLine } from "../../../src/run/journal.js";
import { releaseOn, workerBarrier } from "../../helpers/worker-barrier.js";
import { COMMIT, setupRepo, T } from "../../helpers/tmprepo.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const fault = vi.hoisted(() => ({
  path: "", event: "", taskId: "T1",
  position: 0, ts: "", kind: "" as "" | "empty" | "prefix" | "unterminated", cut: false,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const appendFileSync: typeof fs.appendFileSync = (path, contents, options) => {
    if (path !== fault.path) return fs.appendFileSync(path, contents, options);
    if (fault.cut) throw new Error("daemon stopped at a candidate journal cut");
    const bytes = Buffer.from(contents as string);
    if (!fault.kind || !bytes.toString().includes(`"event":"${fault.event}"`)
      || !bytes.toString().includes(`"taskId":"${fault.taskId}"`)
      || !fs.existsSync(`${fault.path}.append.stage`)) return fs.appendFileSync(path, contents, options);
    const keep = fault.kind === "empty" ? 0 : fault.kind === "prefix" ? Math.floor(bytes.length / 2) : bytes.length - 1;
    fault.cut = true;
    fault.position = (JSON.parse(fs.readFileSync(`${fault.path}.append.stage`, "utf8")) as { line: number }).line;
    fault.ts = (JSON.parse(bytes.toString()) as { ts: string }).ts;
    fs.appendFileSync(path, bytes.subarray(0, keep), options);
    throw new Error("daemon stopped at a candidate journal cut");
  };
  return { ...fs, appendFileSync, default: { ...fs, appendFileSync } };
});

test("the production cut matrix retains spend across two resumes. Scratch recovery admits no premature batch and permits at most one integration CAS after a fresh completed test", async () => {
  const gates = ["build", "test", "lint", "evidence", "scope"];
  for (const [event, spent] of [
    ["stack-join", false], ["stack-close", false], ["stack-job-start", false], ["stack-invocation", false],
    ["gate-result", true], ["stack-job-complete", true], ["stack-intent", true],
    ["stack-leave", true], ["task-human", true],
  ] as const) for (const kind of ["stack-join", "gate-result", "stack-intent", "stack-leave"].includes(event)
    ? ["empty", "prefix", "unterminated"] as const : ["prefix"] as const) {
    // The result cut matches keyed gate results only, since task-level cheap gate rows are unstaged.
    const runId = `run-cut-${event}-${kind}`;
    const sameOid = event === "stack-invocation";
    if (sameOid) {
      vi.stubEnv("GIT_AUTHOR_DATE", "2026-09-01T00:00:00Z");
      vi.stubEnv("GIT_COMMITTER_DATE", "2026-09-01T00:00:00Z");
    }
    const hold = workerBarrier(runId);
    const { repo, fake } = setupRepo([T("T0", { gates, humanGate: true }), T("T1", { gates })], {
      tasks: { T1: [{ shell: `${hold.hold} && echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
    }, "concurrency: 2\ngates: { test: 'test -f base.txt', stack: { candidateProof: true } }\n");
    const driver = new SubprocessDriver();
    driver.notify = async () => {};
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const base = git("rev-parse", "HEAD"), ref = `refs/heads/tickmarkr/${runId}`;
    const run = (resume = false) => runDaemon(repo, { adapters: [fake], driver, runId, resume, approvalWindowMs: 0,
      narrate: releaseOn(hold, "task-human", "T0") });
    const path = join(repo, ".tickmarkr", "runs", runId, "journal.jsonl");
    const cut = async (target: string, action: () => Promise<unknown>, taskId = "T1") => {
      Object.assign(fault, { path, event: target, taskId, kind, cut: false });
      try {
        await action().catch(error => { if (!fault.cut) throw error; });
        expect(fault.cut, `${target} ${kind}`).toBe(true);
        return { position: fault.position, ts: fault.ts };
      } finally { Object.assign(fault, { kind: "", cut: false }); }
    };
    const exhaustion = event === "stack-leave" || event === "task-human";
    await cut(exhaustion ? "gate-result" : event, run).finally(() => hold.release());
    expect(hold.releasedOn?.taskId).toBe("T0");
    const journal = Journal.open(repo, runId);
    expect(git("rev-parse", ref)).toBe(base);
    const member = () => journal.read().filter(row => row.taskId === "T1");
    expect(member().filter(row => row.event === "stack-reservation")).toHaveLength(spent ? 1 : 0);
    const approveSibling = () => approve([runId, "T0", "--by", "operator"], repo);
    if (exhaustion) await cut("task-approved", approveSibling, "T0");
    if (!exhaustion || kind !== "unterminated") await approveSibling();
    const exhaustedCut = exhaustion ? await cut(event, () => run(true)) : undefined;
    expect(git("rev-parse", ref)).toBe(base);
    expect(member().filter(row => row.event === "stack-reservation")).toHaveLength(spent ? 1 : 0);
    await run(true);
    const first = journal.read();
    const park = first.findLast(row => row.taskId === "T1" && row.event === "task-human");
    await run(true);
    const last = journal.read();
    expect(last.filter(row => row.event === "task-approved" && row.taskId === "T0")).toHaveLength(1);
    const result = member().find(row => row.event === "merge");
    const leaves = member().filter(row => row.event === "stack-leave");
    for (const cut of member().filter(row => row.event === "stack-publication-incomplete" && row.data.publication === "stack-leave")) {
      expect(leaves.filter(row => row.data.dispositionKey === cut.data.dispositionKey)).toHaveLength(1);
    }
    expect(git("reflog", "show", "--format=%H", ref).split("\n")).toHaveLength(spent ? 1 : 2);
    expect(member().filter(row => row.event === "merge")).toHaveLength(spent ? 0 : 1);
    expect(member().filter(row => row.event === "stack-reservation")).toHaveLength(1);
    if (spent) {
      expect(park).toBeDefined();
      expect(member().filter(row => row.event === "stack-job-start")).toHaveLength(1);
      if (exhaustedCut && kind === "unterminated") {
        const recovered = member().find(row => row.event === event && row.ts === exhaustedCut.ts);
        expect(recovered).toBeDefined();
        expect(physicalLine(last, last.findIndex(row => row.ts === exhaustedCut.ts
          && row.taskId === "T1" && row.event === event))).toBe(exhaustedCut.position);
      }
      expect(last.filter(row => row.taskId === "T1" && row.event === "task-human")).toEqual([park]);
      expect(physicalLine(last, last.findIndex(row => row.taskId === "T1" && row.event === "task-human")))
        .toBe(physicalLine(first, first.indexOf(park!)));
    } else {
      const proof = member().find(row => row.event === "gate-result" && row.data.executionKey === result?.data.executionKey);
      expect(proof?.data).toMatchObject({ pass: true, S: result?.data.commit });
      const priorJoin = member().find(row => row.event === "stack-join");
      expect(result?.data.joinKey).not.toBe(priorJoin?.data.joinKey);
      expect(member().filter(row => row.event === "stack-job-start")
        .filter(row => row.data.joinKey === result?.data.joinKey)).toHaveLength(1);
      if (sameOid) {
        const closes = member().filter(row => row.event === "stack-close");
        const jobs = member().filter(row => row.event === "stack-job-start");
        expect(closes.map(row => row.data.S)).toEqual([result?.data.S, result?.data.S]);
        expect(new Set(closes.map(row => row.data.closeKey)).size).toBe(2);
        expect(new Set(jobs.map(row => row.data.jobKey)).size).toBe(2);
        vi.unstubAllEnvs();
      }
    }
    expect(git("rev-parse", ref)).toBe(spent ? base : result?.data.commit);
  }
}, 600_000);

test("an interruption after the integration ref moved settles the one publication across two resumes", async () => {
  const gates = ["build", "test", "lint", "evidence", "scope"];
  for (const event of ["stack-publish", "task-done", "merge"]) {
    const runId = `run-after-${event}`;
    const { repo, fake } = setupRepo([T("T1", { gates })], {
      tasks: { T1: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
    }, "gates: { test: 'test -f base.txt', stack: { candidateProof: true } }\n");
    const driver = new SubprocessDriver();
    driver.notify = async () => {};
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const run = (resume = false) => runDaemon(repo, { adapters: [fake], driver, runId, resume, approvalWindowMs: 0 });
    Object.assign(fault, { path: join(repo, ".tickmarkr", "runs", runId, "journal.jsonl"), event, taskId: "T1", kind: "prefix", cut: false });
    try {
      await run().catch(error => { if (!fault.cut) throw error; });
      expect(fault.cut, event).toBe(true);
    } finally { Object.assign(fault, { kind: "", cut: false }); }
    const own = (name: string) => Journal.open(repo, runId).read().filter(row => row.event === name && row.taskId === "T1");
    const S = own("stack-close")[0]!.data.S;
    expect(git("rev-parse", `refs/heads/tickmarkr/${runId}`)).toBe(S);
    expect((await run(true)).done).toEqual(["T1"]);
    expect((await run(true)).done).toEqual(["T1"]);
    expect(own("merge").map(row => row.data.commit)).toEqual([S]);
    expect(own("task-done")).toHaveLength(1);
    expect(own("stack-reservation")).toHaveLength(1);
    expect(git("rev-parse", `refs/heads/tickmarkr/${runId}`)).toBe(S);
  }
}, 180_000);

test("a join cut before it was recorded is retired by a resume that also accepts a changed graph", async () => {
  const gates = ["build", "test", "lint", "evidence", "scope"];
  const runId = "run-cut-graph-changed";
  const { repo, fake } = setupRepo([T("T0", { gates, humanGate: true }), T("T1", { gates })], {
    tasks: { T1: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
  }, "gates: { test: 'test -f base.txt', stack: { candidateProof: true } }\n");
  const driver = new SubprocessDriver();
  driver.notify = async () => {};
  const run = (over = {}) => runDaemon(repo, { adapters: [fake], driver, runId, approvalWindowMs: 0, ...over });
  Object.assign(fault, { path: join(repo, ".tickmarkr", "runs", runId, "journal.jsonl"), event: "stack-join", taskId: "T1", kind: "prefix", cut: false });
  try {
    await run().catch(error => { if (!fault.cut) throw error; });
    expect(fault.cut).toBe(true);
  } finally { Object.assign(fault, { kind: "", cut: false }); }
  const graph = loadGraph(repo);
  saveGraph(repo, { ...graph, tasks: graph.tasks.map(task => task.id === "T0" ? { ...task, goal: `${task.goal} (edited)` } : task) });
  expect((await run({ resume: true, graphChanged: true })).done).toEqual(["T1"]);
  expect((await run({ resume: true })).done).toEqual(["T1"]);
  expect(Journal.open(repo, runId).read().filter(row => row.event === "merge")).toHaveLength(1);
}, 180_000);

test("production scratch recovers a killed prepared child and a committed move without its acknowledgement", async () => {
  const prepare = scratch.prepareStackScratch;
  for (const crash of ["prepared-child", "commit-acknowledgement"] as const) {
    const gates = ["build", "test", "lint", "evidence", "scope"];
    const runId = `run-scratch-${crash}`;
    const { repo, fake } = setupRepo([T("T1", { gates })], {
      tasks: { T1: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
    }, "gates: { test: 'test -f work.txt || test -f base.txt', stack: { candidateProof: true } }\n");
    const driver = new SubprocessDriver();
    driver.notify = async () => {};
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const E = git("rev-parse", "HEAD"), integration = `refs/heads/tickmarkr/${runId}`;
    const run = (resume = false) => runDaemon(repo, { adapters: [fake], driver, runId, resume, approvalWindowMs: 0 });
    const stub = vi.spyOn(scratch, "prepareStackScratch").mockImplementationOnce((context, candidate, hooks) =>
      prepare(context, candidate, {
        ...hooks,
        ...(crash === "prepared-child" ? {
          prepared({ pid }) {
            process.kill(pid, "SIGKILL");
            throw new Error("scratch child killed before commit");
          },
        } : {
          async afterCommit() {
            const deadline = Date.now() + 10_000;
            while (true) {
              try { if (git("rev-parse", "--verify", stackScratchRef(runId)) === candidate.rawS) break; }
              catch { /* The update has not landed yet. */ }
              if (Date.now() >= deadline) throw new Error("scratch update did not land");
              await new Promise(resolve => setTimeout(resolve, 10));
            }
            throw new Error("scratch commit acknowledgement lost");
          },
        }),
      }));
    const first = await run();
    expect(first.human).toEqual(["T1"]);
    stub.mockRestore();
    const journal = Journal.open(repo, runId);
    const own = (event: string) => journal.read().filter(row => row.taskId === "T1" && row.event === event);
    const firstJoin = own("stack-join")[0]!;
    expect(git("rev-parse", integration)).toBe(E);
    expect(own("stack-job-start")).toEqual([]);
    await approve([runId, "T1", "--recheck", "--by", "operator"], repo);
    expect((await run(true)).done).toEqual(["T1"]);
    expect((await run(true)).done).toEqual(["T1"]);
    expect(own("stack-join")).toHaveLength(2);
    expect(own("stack-join")[1]?.data.joinKey).not.toBe(firstJoin.data.joinKey);
    expect(own("stack-reservation")).toHaveLength(1);
    expect(own("merge")).toHaveLength(1);
    expect(git("rev-parse", integration)).toBe(own("merge")[0]?.data.S);
  }
}, 120_000);
