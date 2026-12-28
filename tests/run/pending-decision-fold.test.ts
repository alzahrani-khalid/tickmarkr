import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { outstandingApprovals, pendingDaemonApprovalActions, runDaemon } from "../../src/run/daemon.js";
import {
  ATTEMPT_CAP_RELEASE, foldDecisions, GATE_SATISFIED_RELEASE, Journal, journaledFailureBrief,
  outstandingReviewFindings, pendingApprovalActions,
  pendingRechecks, pendingRepairFunding, pendingRepairFindings, pendingReviewUphold, physicalLine,
  RECHECK_RELEASE, REVIEW_UPHELD_RELEASE, reviewRoundsSinceApproval, staleApprovals, withPhysicalLine, type JournalEvent,
  type PendingApprovalAction,
} from "../../src/run/journal.js";

import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const taskId = "T1";

function fixture() {
  const rows: JournalEvent[] = [];
  const add = (event: string, data: Record<string, unknown> = {}) => {
    const row = { event, taskId, data, ts: new Date(rows.length * 1000).toISOString() };
    // Simulate blank lines between records so tests exercise the physical identities.
    rows.push(withPhysicalLine(row, rows.length * 2 + 3));
    return row;
  };
  const approve = (release?: string, data: Record<string, unknown> = {}) => {
    const index = rows.findLastIndex((row) => row.event === "task-human");
    return add("task-approved", { release, park: { line: physicalLine(rows, index), ts: rows[index]!.ts }, ...data });
  };
  const resume = () => {
    rows.push({ event: "run-resume", ts: "", data: {} });
    add("resume-restore");
  };
  return { rows, add, approve, resume };
}

test("a started uphold or recheck closed by a park or a finished task is not pending for any reader after resume, also when its only launch was refunded before the park", () => {
  for (const release of [REVIEW_UPHELD_RELEASE, RECHECK_RELEASE]) {
    for (const close of ["task-human", "task-done"]) {
      for (const refund of ["none", "before", "after"]) {
        const f = fixture();
        f.add("task-human");
        f.approve(release);
        f.add("task-dispatch");
        if (refund !== "none") f.add("worker-launch");
        if (refund === "before") f.add("capacity-requeue");
        f.add(close);
        if (refund === "after") f.add("capacity-requeue");
        f.resume();

        const label = [release, close, refund].join(" / ");
        expect.soft(pendingApprovalActions(f.rows).has(taskId), label).toBe(false);
        expect.soft(pendingReviewUphold(f.rows, taskId), label).toBeUndefined();
        expect.soft(pendingRechecks(f.rows).has(taskId), label).toBe(false);
        expect.soft(outstandingApprovals(f.rows), label).toEqual([]);
      }
    }
  }
});

test("a cancelled repair funded or not stays cancelled after a refunded launch and after a resume and the next dispatch carries none of its findings", async () => {
  for (const kind of ["ordinary", "cap", "uphold"]) {
    const f = fixture();
    if (kind === "uphold") {
      f.add("gate-result", { gate: "review", pass: false, details: "work.txt: standing review finding" });
      f.add("task-human", { kind: "gate-fail" });
      f.approve(REVIEW_UPHELD_RELEASE);
    } else {
      f.add("repair-attempt", { findings: "repair finding", ...(kind === "cap" ? { capRepair: {} } : {}) });
      expect(pendingRepairFindings(f.rows, taskId)).toBe("repair finding");
    }
    f.add("gate-result", { gate: "lint", pass: false, details: "separate gate feedback" });
    f.add("task-dispatch");
    f.add("repair-cancelled");
    f.add("worker-launch");
    f.add("capacity-requeue");
    expect.soft(pendingRepairFunding(f.rows, taskId), kind).toBeUndefined();
    f.resume();
    expect.soft(pendingRepairFindings(f.rows, taskId), kind).toBeUndefined();
    f.add("task-dispatch");
    expect.soft(pendingRepairFunding(f.rows, taskId), kind).toBeUndefined();
    expect.soft(foldDecisions(f.rows).upholdBriefs.has(taskId), kind).toBe(false);
    expect.soft(journaledFailureBrief(f.rows, taskId), kind).toContain("lint: separate gate feedback");
    if (kind === "uphold") expect.soft(outstandingReviewFindings(f.rows, taskId), kind).not.toHaveLength(0);
  }

  for (const upheld of [false, true]) {
    const { repo, fake, journal } = await parkedRepo(upheld ? "run-cancelled-uphold" : "run-cancelled-repair");
    const findings = "cancelled repair must never reach the worker";
    if (upheld) {
      journal.append("task-approved", taskId, { park: journal.newestBinding(taskId) }); // its human gate, before it worked
      journal.append("task-dispatch", taskId, { attempt: 0 });
      journal.append("gate-result", taskId, { gate: "review", pass: false, details: "work.txt: standing review finding" });
      journal.append("task-human", taskId, { kind: "gate-fail", reason: "review round cap" });
      journal.append("task-approved", taskId, { release: REVIEW_UPHELD_RELEASE, park: journal.newestBinding(taskId) });
    } else {
      journal.append("repair-attempt", taskId, { gates: ["lint"], findings });
    }
    journal.append("task-dispatch", taskId, { attempt: 0 });
    journal.append("repair-cancelled", taskId, { reason: "carry incomplete" });
    journal.append("worker-launch", taskId, { attempt: 0 });
    journal.append("capacity-requeue", taskId, { attempt: 0 });
    if (!upheld) journal.append("task-approved", taskId, { park: journal.newestBinding(taskId) });
    const before = journal.read().length;
    await runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true, approvalWindowMs: 1 });
    const after = journal.read().slice(before);
    const dispatches = after.filter((row) => row.event === "task-dispatch" && row.taskId === taskId);
    expect(dispatches).toHaveLength(1);
    expect(after.some((row) => row.event === "repair-dispatch" || row.data.upheldFeedbackRestoredFor === taskId)).toBe(false);
    const prompt = readFileSync(join(journal.dir, "prompts", `${taskId}-a${dispatches[0]!.data.attempt}.md`), "utf8");
    expect(prompt).not.toContain(findings);
    if (upheld) {
      expect(prompt).not.toContain("The operator UPHELD");
      expect(prompt).toContain("standing review finding");
    }
  }
}, 120_000);

async function parkedRepo(runId: string) {
  const { repo, fake } = setupRepo([T(taskId, {
    humanGate: true, files: ["work.txt"], acceptance: [{ oracle: "command", command: "true" }],
  })], {
    tasks: { [taskId]: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
  }, 'routing: { allow: { adapters: [fake] }, map: { implement: { pool: { mode: ordered, channels: ["fake:fake-1"] } } } }');
  const summary = await runDaemon(repo, { adapters: [fake], runId, approvalWindowMs: 1 });
  expect(summary.human).toEqual([taskId]);
  return { repo, fake, journal: Journal.open(repo, runId) };
}

type Expected = {
  authority?: PendingApprovalAction["authority"];
  stale?: true;
  uphold?: JournalEvent;
  repair?: JournalEvent;
  findings?: string;
  brief?: string;
};

function prefixes(name: string) {
  const f = fixture();
  const expected: Expected[] = [{}];
  const step = (row: JournalEvent, state: Expected = {}) => {
    expect(f.rows.at(-1)).toBe(row);
    expected.push(state);
    return row;
  };
  const check = () => {
    expect(expected).toHaveLength(f.rows.length + 1);
    for (const [len, state] of expected.entries()) {
      const rows = f.rows.slice(0, len);
      const label = `${name} / prefix ${len} / ${rows.at(-1)?.event ?? "empty"}`;
      const fold = foldDecisions(rows);
      const action = fold.pending.get(taskId)?.action;
      const funding = fold.repairs.get(taskId);
      expect.soft(action?.authority, label).toBe(state.authority);
      expect.soft(funding?.row, label).toBe(state.repair);
      expect.soft(funding?.findings, label).toBe(state.findings);
      expect.soft(fold.upholdBriefs.get(taskId)?.details, label).toBe(state.brief);
      expect.soft(fold.outstanding.has(taskId), label).toBe(state.authority !== undefined || !!state.stale);
      expect.soft(staleApprovals(rows).has(taskId), label).toBe(!!state.stale);
      expect.soft(pendingApprovalActions(rows).get(taskId), label).toEqual(action);
      expect.soft(pendingDaemonApprovalActions(rows).get(taskId), label).toEqual(action);
      expect.soft(pendingRechecks(rows).has(taskId), label).toBe(action?.authority === "battery");
      expect.soft(pendingReviewUphold(rows, taskId), label).toBe(state.uphold);
      expect.soft(pendingRepairFunding(rows, taskId), label).toEqual(funding);
      expect.soft(outstandingApprovals(rows), label).toEqual([...fold.outstanding]);
    }
  };
  return { ...f, step, check };
}

test("every pending reader agrees with the shared fold and that fold agrees with the rows each fixture expects on every prefix of the fixture journals", () => {
  for (const prep of ["task-dispatch", "repair-dispatch", "resume-restore", "worktree-recreation"]) {
    for (const release of [REVIEW_UPHELD_RELEASE, RECHECK_RELEASE]) {
      const f = prefixes(`${release} starts at ${prep}`);
      f.step(f.add("task-human"));
      const row = f.approve(release);
      const owed: Expected = release === REVIEW_UPHELD_RELEASE ? { authority: "worker", uphold: row } : { authority: "battery" };
      f.step(row, owed);
      f.step(f.add(prep), owed);
      f.step(f.add("task-failed", { kind: "dispatch" }), owed);
      f.step(f.add("task-human"));
      f.step(f.add("resume-restore"));
      expect(foldDecisions(f.rows).lines.get(physicalLine(f.rows, 1))?.state).toBe("closed");
      f.check();
    }
  }

  for (const release of [REVIEW_UPHELD_RELEASE, RECHECK_RELEASE]) {
    const f = prefixes(`${release} refund, park, then resume`);
    f.step(f.add("task-human"));
    const row = f.approve(release);
    const owed: Expected = release === REVIEW_UPHELD_RELEASE ? { authority: "worker", uphold: row } : { authority: "battery" };
    f.step(row, owed);
    f.step(f.add("task-dispatch"), owed);
    f.step(f.add("worker-launch"));
    f.step(f.add("capacity-requeue"), owed);
    f.step(f.add("task-human"));
    f.step(f.add("resume-restore"));
    f.check();
  }

  for (const release of [undefined, ATTEMPT_CAP_RELEASE, "scope-request"]) {
    for (const close of ["task-dispatch", "repair-dispatch", "resume-restore", "worktree-recreation", "worker-launch", "recheck-battery", "task-done"]) {
      const f = prefixes(`${release ?? "plain"} closes at ${close}`);
      f.step(f.add("task-human"));
      f.step(f.approve(release), { authority: "worker" });
      f.step(f.add(close));
      f.step(f.add("resume-restore"));
      f.check();
    }
  }

  {
    const f = prefixes("battery, refusal and physical repair ownership");
    f.step(f.add("task-human"));
    const approval = f.step(f.approve(RECHECK_RELEASE), { authority: "battery" });
    const line = physicalLine(f.rows, f.rows.indexOf(approval));
    f.step(f.add("task-dispatch"), { authority: "battery" });
    f.step(f.add("recheck-battery", { pass: false }));
    const findings = "test: battery red";
    const repair = f.add("repair-attempt", { findings, recheckApprovalLine: line });
    f.step(repair, { repair, findings });
    f.step(f.add("approval-refused", { lines: [line], rollbackBattery: true }));
    f.step(f.add("resume-restore"));
    const fold = foldDecisions(f.rows);
    expect(fold.lines.get(line)?.state).toBe("refused");
    expect(fold.effective.has(line)).toBe(false);
    f.check();
  }

  {
    const f = prefixes("inert release supersedes a worker release and survives enactment rows");
    f.step(f.add("task-human"));
    const worker = f.step(f.approve(), { authority: "worker" });
    const inert: Expected = { authority: "inert" };
    f.step(f.approve("future-release"), inert);
    f.step(f.add("task-dispatch"), inert);
    f.step(f.add("worker-launch"), inert);
    f.step(f.add("task-human"), inert);
    f.step(f.add("task-done"));
    const line = physicalLine(f.rows, f.rows.indexOf(worker));
    expect(foldDecisions(f.rows).lines.get(line)?.state).toBe("superseded");
    f.check();
  }

  {
    const f = prefixes("waiver binding and removal");
    f.step(f.add("gate-result", { gate: "lint", pass: false }));
    f.step(f.add("task-human", { kind: "gate-fail" }));
    const stale = f.step(f.approve(GATE_SATISFIED_RELEASE, { gate: "review" }), { stale: true });
    f.step(f.add("approval-refused", { lines: [physicalLine(f.rows, f.rows.indexOf(stale))] }));
    f.step(f.approve(GATE_SATISFIED_RELEASE, { gate: "lint" }), { authority: "waiver" });
    f.step(f.add("task-dispatch"), { authority: "waiver" });
    f.step(f.add("worktree-recreation"));
    f.step(f.add("task-human"));
    const live = f.step(f.approve(), { authority: "worker" });
    f.step(f.add("task-removed"));
    f.step(f.approve());
    expect(foldDecisions(f.rows).lines.get(physicalLine(f.rows, f.rows.indexOf(live)))?.state).toBe("removed");
    f.check();
  }

  {
    const f = prefixes("an uphold takes over an identical review repair; cancellation leaves the worker turn owed");
    const details = "review issue";
    const findings = `review: ${details}`;
    f.step(f.add("gate-result", { gate: "review", pass: false, details }));
    const repair = f.add("repair-attempt", { gates: ["review"], findings });
    f.step(repair, { repair, findings });
    f.step(f.add("task-human", { kind: "gate-fail" }), { repair, findings });
    const uphold = f.approve(REVIEW_UPHELD_RELEASE);
    f.step(uphold, { authority: "worker", uphold, repair: uphold, findings });
    f.step(f.add("repair-cancelled"), { authority: "worker", uphold });
    f.step(f.add("task-done"));
    f.check();
  }

  {
    const f = prefixes("an unfunded uphold loses its brief permanently on cancellation");
    const brief = "unfunded review issue";
    f.step(f.add("gate-result", { gate: "review", pass: false, details: brief }));
    f.step(f.add("task-human", { kind: "gate-fail" }));
    const uphold = f.approve(REVIEW_UPHELD_RELEASE);
    const owed: Expected = { authority: "worker", uphold };
    f.step(uphold, { ...owed, brief });
    f.step(f.add("repair-dispatch"), { ...owed, brief });
    f.step(f.add("repair-cancelled"), owed);
    f.step(f.add("worker-launch"));
    f.step(f.add("capacity-requeue"), owed);
    f.step(f.add("resume-restore"), owed);
    f.check();
  }

  {
    const f = prefixes("a named refusal retires the repair after a battery already ran");
    f.step(f.add("task-human"));
    const approval = f.step(f.approve(RECHECK_RELEASE), { authority: "battery" });
    const line = physicalLine(f.rows, f.rows.indexOf(approval));
    f.step(f.add("recheck-battery", { pass: false }));
    const findings = "scope: battery red";
    const repair = f.add("repair-attempt", { findings, capRepair: { approvalLine: line } });
    f.step(repair, { repair, findings });
    f.step(f.add("approval-refused", { lines: [line] }));
    f.check();
  }

  {
    const f = prefixes("cap funding waits for the matching result");
    const findings = "reduce the diff";
    const repair = f.add("repair-attempt", { capRepair: {}, findings });
    f.step(repair, { repair, findings });
    f.step(f.add("worker-launch", { attempt: 1 }), { repair, findings });
    f.step(f.add("task-dispatch", { attempt: 2 }), { repair, findings });
    f.step(f.add("worker-result", { attempt: 0 }), { repair, findings });
    f.step(f.add("worker-result", { attempt: 1 }));
    f.check();
  }
});

test("refusing an unbound racing uphold preserves the bound uphold and its review budget", () => {
  const f = fixture();
  for (const details of ["first review", "second review"]) {
    f.add("gate-result", { gate: "review", pass: false, details });
  }
  f.add("task-human", { kind: "gate-fail" });
  const uphold = f.approve(REVIEW_UPHELD_RELEASE);
  f.add("gate-result", { gate: "review", pass: false, details: "new review" });
  f.add("task-approved", { release: REVIEW_UPHELD_RELEASE });
  const racingLine = physicalLine(f.rows, f.rows.length - 1);
  expect(staleApprovals(f.rows).get(taskId)?.lines).toEqual([racingLine]);
  expect(pendingReviewUphold(f.rows, taskId)).toBe(uphold);
  f.add("approval-refused", { lines: [racingLine] });

  expect.soft(reviewRoundsSinceApproval(f.rows, taskId)).toBe(1);
  expect.soft(pendingApprovalActions(f.rows).get(taskId)?.release).toBe(REVIEW_UPHELD_RELEASE);
  expect.soft(pendingReviewUphold(f.rows, taskId)).toBe(uphold);
  expect.soft(outstandingApprovals(f.rows)).toEqual([taskId]);
  expect.soft(foldDecisions(f.rows).upholdBriefs.get(taskId)?.details).toBe("second review");
  f.add("repair-cancelled");
  expect.soft(foldDecisions(f.rows).cancelledUpholds.has(taskId)).toBe(true);
});

test("named refusals expose only the newest surviving decision on the same task", () => {
  for (const started of [false, true]) {
    for (let refusedMask = 0; refusedMask < 8; refusedMask++) {
      const f = fixture();
      f.add("task-human");
      const first = f.approve(REVIEW_UPHELD_RELEASE);
      if (started) f.add("task-dispatch");
      const approvals = [first, f.approve(RECHECK_RELEASE), f.approve()];
      const lineOf = (row: JournalEvent) => physicalLine(f.rows, f.rows.indexOf(row));
      const refused = approvals.filter((_, index) => (refusedMask & (1 << index)) !== 0);
      f.add("approval-refused", { lines: refused.map(lineOf) });
      const survivor = approvals.findLast((row) => !refused.includes(row));
      const label = `started=${started}, refused=${refusedMask}`;
      expect.soft(foldDecisions(f.rows).pending.get(taskId)?.row, label).toBe(survivor);
      expect.soft(pendingReviewUphold(f.rows, taskId), label).toBe(survivor === first ? first : undefined);
      expect.soft(pendingRechecks(f.rows).has(taskId), label).toBe(survivor === approvals[1]);
      expect.soft(outstandingApprovals(f.rows), label).toEqual(survivor ? [taskId] : []);
      for (const row of refused) expect.soft(foldDecisions(f.rows).effective.has(lineOf(row)), label).toBe(false);
    }
  }
});

test("a decision that lost its launch to a refund or a failed dispatch stays owed to its task", () => {
  for (const release of [REVIEW_UPHELD_RELEASE, RECHECK_RELEASE]) {
    const f = fixture();
    f.add("task-human");
    f.approve(release);
    f.add("task-dispatch");
    f.add("task-failed", { kind: "dispatch" });
    const owed = release === REVIEW_UPHELD_RELEASE ? "worker" : "battery";
    expect(pendingApprovalActions(f.rows).get(taskId)?.authority).toBe(owed);
    f.add("task-dispatch");
    f.add("worker-launch");
    expect(outstandingApprovals(f.rows)).toEqual([]);
    f.add("capacity-requeue");
    f.resume();
    expect(outstandingApprovals(f.rows)).toEqual([taskId]);
    expect(pendingApprovalActions(f.rows).get(taskId)?.authority).toBe(owed);
  }
});

test("a plain approval keeps the findings of an ordinary repair but closes a diff cap repair", () => {
  for (const cap of [false, true]) {
    const f = fixture();
    const findings = "lint: keep or close";
    const row = f.add("repair-attempt", { findings, ...(cap ? { capRepair: { gate: "lint" } } : {}) });
    f.add("task-human");
    expect(pendingRepairFunding(f.rows, taskId)).toEqual({ row, findings });
    f.approve();
    expect(pendingRepairFunding(f.rows, taskId)).toEqual(cap ? undefined : { row, findings });
  }
});

test("a daemon resumed over a parked task with a closed uphold funds no worker", async () => {
  const { repo, fake, journal } = await parkedRepo("run-closed-uphold");
  journal.append("gate-result", taskId, { gate: "review", pass: false, details: "work.txt: review red" });
  journal.append("task-human", taskId, { kind: "gate-fail", reason: "review round cap" });
  journal.append("task-approved", taskId, { release: REVIEW_UPHELD_RELEASE, park: journal.newestBinding(taskId) });
  journal.append("resume-restore", taskId, {});
  journal.append("task-human", taskId, { kind: "human-gate", reason: "operator parked the engagement" });
  const before = journal.read().length;
  const summary = await runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true, approvalWindowMs: 1 });
  const after = journal.read().slice(before);
  expect(after.some((row) => row.event === "run-resume")).toBe(true);
  expect(after.filter((row) => row.taskId === taskId &&
    ["task-dispatch", "repair-attempt", "repair-dispatch", "worker-launch"].includes(row.event))).toEqual([]);
  expect(summary.human).toEqual([taskId]);
  expect(summary.outstandingApprovals).toBeUndefined();
}, 120_000);
