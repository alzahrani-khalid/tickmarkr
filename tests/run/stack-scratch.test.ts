import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Journal } from "../../src/run/journal.js";
import { acquireApprovalSerialization, acquireRunLock, releaseRunLock } from "../../src/run/lock.js";
import { qualifyStackRefBackend, settleStackRefPreparation } from "../../src/run/stack-ref-transaction.js";
import { prepareStackScratch, reconcileStackScratch, type StackScratchCandidate } from "../../src/run/stack-scratch.js";
import { ownedScratchMove, readStackRef, stackScratchRef } from "../../src/run/stack-verify.js";
import { controlStackScratchChild, lostScratchAcknowledgement } from "../helpers/stack-scratch-child.js";
import { makeRepo } from "../helpers/tmprepo.js";

async function fixture() {
  const repo = makeRepo({ tracked: "base\n" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const E = git("rev-parse", "HEAD");
  git("branch", "integration");
  git("checkout", "-qb", "task");
  writeFileSync(join(repo, "tracked"), "task\n");
  git("commit", "-qam", "task");
  const H = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const proposal = (message: string) => git("commit-tree", tree, "-p", E, "-p", H, "-m", message);
  const runId = "run-20261206-000000-0000000000000016";
  const journal = Journal.create(repo, runId);
  const candidate: StackScratchCandidate = {
    taskId: "T1", rawS: proposal("first"), tree,
    join: { engagementKey: "engagement", attempt: 1, branch: "task", H, E, taskTree: tree, subject: "a".repeat(64) },
  };
  journal.append("run-start", undefined, { branch: "integration", baseRef: E, engagementKey: candidate.join.engagementKey,
    commands: { test: "exit 99" } });
  journal.append("task-dispatch", candidate.taskId, { attempt: candidate.join.attempt });
  const qualification = await qualifyStackRefBackend(repo);
  const ref = stackScratchRef(runId);
  const lock = join(qualification.repository, `${ref}.lock`);
  const state = () => readStackRef(repo, ref);
  const run = async <T>(work: (ctx: { repo: string; qualification: typeof qualification; journal: Journal }) => Promise<T>) => {
    acquireRunLock(repo, runId);
    try {
      const approval = await acquireApprovalSerialization(repo, runId);
      try { return await work({ repo, qualification, journal: Journal.open(repo, runId) }); }
      finally { approval.release(); }
    } finally { releaseRunLock(repo); }
  };
  function assertSetupOnly() {
    expect(journal.read().map(row => row.event)).not.toContain("stack-close");
    const authority = /^(stack-(job-|invocation|reservation|intent|publish)|gate-result|merge|task-done)/;
    expect(journal.read().filter(row => authority.test(row.event))).toEqual([]);
    expect(git("rev-parse", "refs/heads/integration")).toBe(E);
    expect(git("rev-parse", "refs/heads/task")).toBe(H);
  }
  return { repo, git, runId, journal, qualification, candidate, proposal, ref, lock, state, run, assertSetupOnly };
}

test("killing a prepared scratch child before commit permits retry with fresh keys after verified old state and preserves live or unidentified locks and their remedy", async () => {
  const f = await fixture();
  const child = controlStackScratchChild(f.repo, f.qualification, "prepared");
  const first = await f.run(async ctx => {
    const move = prepareStackScratch(ctx, f.candidate, child.hooks);
    try {
      const prep = await Promise.race([child.reached, move.then(outcome => { throw new Error(JSON.stringify(outcome)); })]);
      const joined = ctx.journal.read().find(row => row.event === "stack-join");
      expect(joined?.data.joinKey).toBe(prep.attemptKey.split("@")[0]);
      expect(JSON.parse(readFileSync(prep.record, "utf8"))).toMatchObject({
        key: { runId: f.runId, attemptKey: prep.attemptKey, transactionKey: prep.transactionKey },
        operation: { ref: f.ref, expected: null, proposed: f.candidate.rawS },
        owner: { pid: prep.pid, start: expect.stringMatching(new RegExp(`^${prep.pid}:`)), host: expect.any(String) },
      });
      expect(f.state()).toEqual({ kind: "missing" });
      const live = settleStackRefPreparation(f.repo, f.qualification, {
        runId: f.runId, attemptKey: prep.attemptKey, transactionKey: prep.transactionKey,
      }, ownedScratchMove(f.runId, { kind: "missing" }, f.candidate.rawS), 0);
      await expect(live).rejects.toMatchObject({
        paths: expect.arrayContaining([f.lock]), retry: expect.stringContaining("released"),
        message: expect.stringContaining("live"),
      });
      expect(existsSync(f.lock)).toBe(true);
      await child.killPrepared();
      return await move;
    } finally {
      child.release();
      await move;
    }
  });
  expect(first.result).toMatchObject({ ok: false, details: expect.stringContaining("child killed") });
  expect(f.state()).toEqual({ kind: "missing" });
  expect(existsSync(f.lock)).toBe(true);
  f.assertSetupOnly();

  // A same-content replacement has a different identity and cannot inherit the dead Git child's proof.
  const saved = f.lock + ".saved";
  renameSync(f.lock, saved);
  try {
    const bytes = readFileSync(saved);
    writeFileSync(f.lock, bytes);
    await expect(f.run(ctx => prepareStackScratch(ctx, f.candidate))).rejects.toMatchObject({
      paths: expect.arrayContaining([f.lock]), retry: expect.stringContaining("ownership"),
    });
    expect(readFileSync(f.lock)).toEqual(bytes);
    expect(f.journal.read().filter(row => row.event === "stack-join")).toHaveLength(1);
    unlinkSync(f.lock);
  } finally { renameSync(saved, f.lock); }

  const retried = await f.run(ctx => prepareStackScratch(ctx, f.candidate, {
    beforePrepare() { expect(existsSync(f.lock)).toBe(false); },
  }));
  expect(retried).toMatchObject({ expected: { kind: "missing" }, result: { ok: true, kind: "moved" } });
  expect(retried.joinKey).not.toBe(first.joinKey);
  expect(retried.transactionKey).not.toBe(first.transactionKey);
  expect(f.state()).toEqual({ kind: "regular", commit: f.candidate.rawS });
  expect(f.journal.read().filter(row => row.event === "stack-leave").map(row => row.data.joinKey)).toEqual([first.joinKey]);
  f.assertSetupOnly();
}, 45_000);

test("a committed scratch CAS with a lost acknowledgement validates and retires the original once and a second resume uses verified S as successor expectation without funding a batch", async () => {
  const f = await fixture();
  const child = controlStackScratchChild(f.repo, f.qualification, "committed");
  const first = await f.run(async ctx => {
    const move = prepareStackScratch(ctx, f.candidate, child.hooks);
    try {
      await Promise.race([child.reached, move.then(outcome => { throw new Error(JSON.stringify(outcome)); })]);
      expect(f.state()).toEqual({ kind: "regular", commit: f.candidate.rawS });
      expect(existsSync(f.lock)).toBe(false);
      child.loseAcknowledgement();
      return await move;
    } finally {
      child.release();
      await move;
    }
  });
  expect(first.result).toMatchObject({ ok: false, details: expect.stringContaining(lostScratchAcknowledgement) });
  expect(f.journal.read().filter(row => row.event === "stack-leave")).toHaveLength(0);

  // Even a symbolic ref resolving to S cannot settle this join.
  f.git("update-ref", "refs/heads/same-S", f.candidate.rawS);
  f.git("symbolic-ref", f.ref, "refs/heads/same-S");
  await expect(f.run(reconcileStackScratch)).rejects.toMatchObject({
    paths: expect.arrayContaining([f.lock]), message: expect.stringContaining("symbolic"),
  });
  expect(f.journal.read().filter(row => row.event === "stack-leave")).toHaveLength(0);
  f.git("update-ref", "--no-deref", f.ref, f.candidate.rawS);

  const successor = { ...f.candidate, rawS: f.proposal("successor") };
  const verified = { kind: "regular", commit: f.candidate.rawS };
  await expect(f.run(ctx => prepareStackScratch(ctx, successor, {
    beforeJoin(expected) {
      expect(expected).toEqual(verified);
      expect(ctx.journal.read().filter(row => row.event === "stack-leave").map(row => row.data.joinKey)).toEqual([first.joinKey]);
      throw new Error("cut before successor join");
    },
  }))).rejects.toThrow("cut before successor join");
  expect(f.journal.read().filter(row => row.event === "stack-join")).toHaveLength(1);
  f.assertSetupOnly();

  const next = await f.run(ctx => prepareStackScratch(ctx, successor, {
    beforePrepare(prep) {
      expect(prep.operation.expected).toEqual(verified);
      expect(JSON.parse(readFileSync(prep.record, "utf8")).operation).toMatchObject({
        expected: f.candidate.rawS, proposed: successor.rawS, ref: f.ref,
      });
      expect(f.state()).toEqual(verified);
      expect(existsSync(f.lock)).toBe(false);
    },
  }));
  expect(next).toMatchObject({ expected: verified, result: { ok: true, kind: "moved" } });
  expect(next.joinKey).not.toBe(first.joinKey);
  expect(next.transactionKey).not.toBe(first.transactionKey);
  expect(f.journal.read().filter(row => row.event === "stack-leave").map(row => row.data.joinKey)).toEqual([first.joinKey]);
  expect(f.state()).toEqual({ kind: "regular", commit: successor.rawS });
  f.assertSetupOnly();
}, 45_000);
