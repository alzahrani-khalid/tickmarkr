import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { GateCandidateControl } from "../gates/run-gates.js";
import { calmWindowReady, waitForCalmWindow } from "../gates/baseline.js";
import { persistTestCost, type TestCostRow } from "../gates/test-cost.js";
import { executionSignal } from "./execution-budget.js";
import { effectiveEvents, physicalLine, RECHECK_RELEASE, REVIEW_UPHELD_RELEASE, TASK_REMOVED_EVENT, type Journal, type JournalEvent } from "./journal.js";
import { sameNodeVersions, type NodeVersions } from "./node-runtime.js";
import { candidateReservations, readAccountingJournal, refusedLedger } from "./recovery.js";
import { candidateTimeoutShaped, verifyCandidate, type CandidateVerification, type VerifyCandidateOptions } from "./stack-verify.js";
import { createStackProofReader, type StackProofJob } from "./stack-proof.js";
import type { StackExecution, StackFold } from "./stack.js";

export interface CandidateRoundOptions extends Pick<VerifyCandidateOptions, "repo" | "signal" | "baseline" | "evidence" | "afterAuthorize"> {
  journal: Journal;
  /** T6 join and close must already name the retained candidate before entry. */
  job: Omit<StackProofJob, "jobKey">;
  control: GateCandidateControl;
  subject: string;
  /** An already reserved interruption retry or recheck cannot fund a second job. */
  singleExecution?: true;
  /** The physical slot of the effective release supplying this execution, when operator-funded. */
  approvalLine?: number;
  /** The Node runtimes of the gated checkout: a recorded red is lent only to a round under the same ones. */
  nodeVersions?: NodeVersions;
  /** Enter the test phase before any runner or repository admission wait. */
  enterTestPhase?: () => void;
  /** Runs with independently sealed proofs, before publishing the pair. */
  beforeResult?: () => void;
}

export type CandidateRoundResult =
  | { kind: "green" | "forgiven" | "failed"; execution: StackExecution; gates: CandidateVerification["gates"] }
  | { kind: "failed" | "unproved" | "cancelled"; gates: CandidateVerification["gates"]; details: string;
      proofs?: NonNullable<CandidateVerification["proofs"]> };

export function candidateRetryDisposition(result: CandidateVerification): "runner-infra" | "timeout-shaped" | undefined {
  if (result.kind === "cancelled" || result.kind === "green" || result.kind === "forgiven"
    || ("continued" in result && result.continued)) return;
  const test = result.gates.find(row => row.gate === "test");
  if (!test || test.pass || test.meta?.retryable === false) return;
  if (candidateTimeoutShaped(test)
    && (result.kind === "failed" || "timeoutRecovery" in result && result.timeoutRecovery === true)) return "timeout-shaped";
  if ("retryable" in result && result.retryable) return "runner-infra";
}

/** CANDIDATE-RED-STALE-AFTER-SIBLING: a red says what this work did on the parent it was merged onto. Once a sibling has
 * published, the merged result is another one, so a settled red under an earlier parent answers and spends nothing on this
 * one. Only a red its own round closed, and that the records still establish, counts as settled: a full run that was
 * interrupted, stayed unproved or lost its proof stays spent. */
export function supersededJoins(own: readonly JournalEvent[], E: unknown, proved: Pick<StackFold, "executions" | "commandReds"> | undefined): Set<unknown> {
  const closed = new Set(own.filter(row => row.event === "stack-leave" && row.data.disposition === "retry").map(row => row.data.joinKey));
  const spent = new Set(own.filter(row => row.event === "stack-reservation").map(row => row.data.joinKey));
  // A failed build or lint on the merged commit is the red itself, whatever the full tests beside it said.
  const established = new Set<unknown>([...proved?.commandReds ?? [],
    ...[...proved?.executions.values() ?? []].filter(entry => entry.outcome === "failed").map(entry => entry.job.joinKey)]);
  return new Set(own.filter(row => row.event === "stack-join" && row.data.E !== E && closed.has(row.data.joinKey)
    && (!spent.has(row.data.joinKey) || established.has(row.data.joinKey))).map(row => row.data.joinKey));
}

/** Settle a deferred test control against one retained candidate, before its caller can settle gates. */
export async function settleCandidateRound(options: CandidateRoundOptions): Promise<CandidateRoundResult> {
  const { journal, job, control, subject, approvalLine } = options;
  const path = join(journal.dir, "journal.jsonl");
  const proofDirectory = join(journal.dir, "proof");
  const reader = createStackProofReader(proofDirectory);
  const unproved = (details: string, gates: CandidateVerification["gates"] = []): CandidateRoundResult =>
    ({ kind: "unproved", details, gates });
  let signal = options.signal;
  const inherited = executionSignal();
  if (inherited) signal = signal ? AbortSignal.any([signal, inherited]) : inherited;
  const { taskId, rawS, engineVersion, ...binding } = job;
  const matches = (data: Record<string, unknown>) => Object.entries(binding).every(([key, value]) => data[key] === value);
  const joined = (data: Record<string, unknown>) => Object.entries(binding).every(([key, value]) => key === "closeKey" || data[key] === value);
  const authorization = () => {
    const read = readAccountingJournal(path);
    const refusal = refusedLedger(read, taskId);
    if (!read.ok || refusal) throw new Error(refusal?.state.kind === "unprovable" ? refusal.state.reason : "candidate journal unavailable");
    const own = read.events.filter(row => row.taskId === taskId);
    const member = read.candidate?.active.get(taskId);
    // A first job has no engine record yet. Its join is still checked by T6 when starting the job.
    const joinRow = own.filter(row => row.event === "stack-join").at(-1);
    const closeRow = own.filter(row => row.event === "stack-close").at(-1);
    if (!joinRow || !closeRow || own.some(row => row.event === TASK_REMOVED_EVENT)
      || (member && member.data.joinKey !== binding.joinKey)
      || own.slice(own.indexOf(joinRow) + 1).some(row => row.event === "stack-leave" && row.data.joinKey === binding.joinKey)
      || !joined(joinRow.data) || !matches(closeRow.data) || closeRow.data.S !== rawS
      || joinRow.data.subject !== subject || joinRow.data.H !== control.gatedHead || joinRow.data.taskTree !== control.roundTree) {
      throw new Error("candidate does not match its authorized task, join and close");
    }
    const release = effectiveEvents(read.events).filter(row => row.taskId === taskId && row.event === "task-approved").at(-1);
    const releaseAt = release ? read.events.indexOf(release) : -1;
    if (approvalLine !== undefined) {
      const force = own.filter(row => row.event === "gate-fresh-forced" && row.data.approvalLine === approvalLine).at(-1);
      if (!release || !(release.data.release === REVIEW_UPHELD_RELEASE
        || release.data.release === RECHECK_RELEASE && release.data.onRed === "repair") || physicalLine(read.events, releaseAt) !== approvalLine
        || !force || force.data.reason !== "operator-funded-test-red" || force.data.approval !== release.ts || force.data.commit !== subject
        || force.data.tree !== control.roundTree || force.data.attempt !== job.attempt) {
        throw new Error("candidate funding no longer binds the approved subject and tree");
      }
    }
    const subjectSpend = new Set(candidateReservations(read.events, taskId, subject));
    const superseded = supersededJoins(own, joinRow.data.E, read.candidate);
    // One execution per subject, parent and operator decision: a later approval of this task funds one more, a restart does not.
    const spend = own.filter(row => row.event === "stack-reservation" && (row.data.closeKey === binding.closeKey
      || (read.events.indexOf(row) > releaseAt && subjectSpend.has(row) && !superseded.has(row.data.joinKey))));
    return { read, joinRow, closeRow, spend };
  };

  try {
    signal?.throwIfAborted();
    const { read, spend } = authorization();
    if (spend.length) {
      const lastSpend = spend.at(-1)!;
      const executions = [...(read.candidate?.executions.values() ?? [])].filter(entry => entry.job.taskId === taskId);
      const execution = executions.find(entry => matches(entry.job) && entry.job.rawS === rawS && lastSpend.data.jobKey === entry.job.jobKey)
        // The same work already failed its full tests under this decision: that red stands, it is not an unproved run.
        ?? executions.find(entry => entry.outcome === "failed" && lastSpend.data.jobKey === entry.job.jobKey
          && read.events.some(row => row.event === "stack-join" && row.taskId === taskId
            && row.data.joinKey === entry.job.joinKey && row.data.subject === subject)
          && options.nodeVersions !== undefined && sameNodeVersions((entry.row.data as Record<string, unknown>).nodeVersions, options.nodeVersions));
      if (!execution) return unproved("the full test run already started for this work has no verified result");
      const { data } = execution.row;
      const test = { ...data, details: typeof data.details === "string" ? data.details : "candidate test completed" };
      const gates = execution.proofs.filter(proof => proof.opening.gate !== "test").map(proof => ({
        gate: proof.opening.gate, cmd: proof.opening.configuredCommand,
        exitCode: proof.closing.completion.exitCode,
        pass: proof.decision.verdict.kind !== "failed",
        ...(proof.decision.verdict.kind === "forgiven" ? { forgiven: true, fingerprints: proof.decision.verdict.fingerprints } : { fingerprints: [] }),
        details: "recovered witnessed candidate invocation",
      }));
      return { kind: execution.outcome, execution,
        gates: [...gates.filter(gate => gate.gate === "build"), test, ...gates.filter(gate => gate.gate === "lint")] };
    }

    journal.phaseStart(taskId, "gate:test", { gate: "test", candidate: true, ...binding });
    options.enterTestPhase?.();
    mkdirSync(proofDirectory, { recursive: true, mode: 0o700 });
    let initialJobKey: string | undefined;
    for (let retry = 0; retry <= 1; retry++) {
      const jobKey = randomUUID();
      const keys = { ...binding, jobKey };
      let started = false;
      let reserved = false;
      const result = await verifyCandidate({
        ...options, job: { ...job, jobKey }, runDir: journal.dir, proofDirectory, signal,
        ...(retry === 0 && !options.singleExecution ? { recoverTimeout: true } : {}),
        onStart(commands) {
          const now = authorization();
          if (now.spend.length !== retry || now.spend[0]?.data.jobKey !== initialJobKey) {
            throw new Error("candidate execution allowance exhausted");
          }
          journal.append("stack-job-start", taskId, { ...keys, engineVersion, commands });
          started = true;
        },
        register(opening, admission) {
          signal?.throwIfAborted();
          if (retry > 0 && opening.role.startsWith("continuation")) {
            throw new Error("the candidate recovery allowance has already been spent");
          }
          journal.append("candidate-invocation-admission", taskId, { ...keys, invocationId: opening.invocationId, ...admission });
          journal.append("stack-invocation", taskId, { ...keys, opening });
          if (opening.gate !== "test") return;
          if (opening.role === "scripted" || opening.role === "first-pass") {
            const now = authorization();
            if (reserved || now.spend.length !== retry || now.spend[0]?.data.jobKey !== initialJobKey) {
              throw new Error("candidate execution allowance exhausted");
            }
            const reservationKey = randomUUID();
            journal.append("stack-reservation", taskId, { ...keys, reservationKey, invocationId: opening.invocationId });
            if (!authorization().read.candidate?.reservations.has(reservationKey)) throw new Error("candidate reservation lost its journal binding");
            reserved = true;
          } else if (opening.role.startsWith("continuation") && !reserved) {
            throw new Error("manifest continuation has no reservation");
          }
        },
      });
      if (!started) return "details" in result ? result : unproved("candidate job-start was refused");
      const recovery = retry === 0 && reserved && !options.singleExecution ? candidateRetryDisposition(result) : undefined;
      if (recovery) {
        journal.append("candidate-job-observed", taskId, { ...keys, reason: recovery, gates: result.gates });
        journal.append("stack-job-complete", taskId, { ...keys, outcome: "unproved" });
        await waitForCalmWindow(signal);
        if (!calmWindowReady()) return unproved("candidate retry parked because the calm window was unavailable", result.gates);
        initialJobKey = jobKey;
        continue;
      }

      const test = result.gates.find(row => row.gate === "test");
      const proofs = result.proofs;
      const testProof = proofs?.filter(proof => proof.opening.gate === "test").at(-1);
      const settled = result.kind === "green" || result.kind === "forgiven"
        || (result.kind === "failed" && test?.pass === false);
      if (!settled || !test || !testProof || !proofs?.every(reader.verify) || !reserved) {
        if (result.gates.length) journal.append("candidate-job-observed", taskId, {
          ...keys, reason: result.kind, gates: result.gates,
        });
        journal.append("stack-job-complete", taskId, { ...keys, outcome: result.kind === "cancelled" ? "cancelled" : "unproved" });
        if (result.kind === "failed" && (!proofs?.length || !proofs.every(reader.verify))) {
          return unproved("the candidate failure has no independently verified completion", result.gates);
        }
        return "details" in result && !settled ? result
          : unproved("the candidate has no independently verified completion", result.gates);
      }
      options.beforeResult?.();
      signal?.throwIfAborted();
      const { joinRow, closeRow } = authorization();
      const executionKey = randomUUID();
      const { testCost, ...meta } = test.meta ?? {};
      const data = {
        ...meta, ...test, meta, ...keys, executionKey, branch: joinRow.data.branch, commit: subject,
        subjectHead: control.gatedHead, tree: control.roundTree, E: joinRow.data.E, S: rawS, measuredTree: closeRow.data.tree,
        originRunRoot: journal.dir, testExecution: "executed", fullSuite: true,
        ...(testCost ? { testCost } : {}), ...(options.nodeVersions ? { nodeVersions: options.nodeVersions } : {}),
      };
      journal.append("gate-result", taskId, data);
      journal.append("stack-job-complete", taskId, {
        ...keys, outcome: result.kind, execution: { executionKey, invocationId: testProof.identity.invocationId },
      });
      const settledRead = readAccountingJournal(path);
      const execution = settledRead.ok ? settledRead.candidate?.executions.get(executionKey) : undefined;
      if (!execution) return unproved("the candidate result and completion did not join", result.gates);
      if (testCost) {
        try {
          persistTestCost(journal.dir, taskId, testCost as TestCostRow);
          journal.append("test-cost", taskId, { ...(testCost as TestCostRow), jobKey, testExecutionKey: executionKey });
        } catch { /* Report-only telemetry. */ }
      }
      return { kind: execution.outcome, execution, gates: result.gates };
    }
    return unproved("candidate retry allowance exhausted");
  } catch (error) {
    return signal?.aborted ? { kind: "cancelled", gates: [], details: String(signal.reason) } : unproved(String(error));
  }
}
