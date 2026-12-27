import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadGraph } from "../graph/graph.js";
import { parkDefinition } from "./split-release.js";
import { effectiveEvents, physicalLine, removedTasks, type Journal, type JournalEvent } from "./journal.js";
import { readCandidateHistory } from "./recovery.js";
import { unresolvedStackPublication } from "./stack-publish.js";
import { reconcileStackScratch, type StackScratchContext } from "./stack-scratch.js";
import { StackEventSchema, type StackEvent } from "./stack.js";
import { ownedScratchMove, readRawStackCommit, readStackRef, stackScratchRef } from "./stack-verify.js";
import { settleStackRefPreparation, StackRefParked, withStackRefRecoveryBarrier, withStackScratchRecoveryBarrier } from "./stack-ref-transaction.js";

/** A verification of an already gated round binds its attempt and base in its own row, never as a worker dispatch. */
const isDispatch = (row: JournalEvent) => row.event === "task-dispatch" || row.event === "candidate-dispatch";

type Leave = Extract<StackEvent, { event: "stack-leave" }>["data"];
type Join = Extract<StackEvent, { event: "stack-join" }>;
type Binding = Pick<Leave, "runId" | "engagementKey" | "attempt" | "joinKey">;

export function leaveCandidate(journal: Journal, taskId: string, binding: Binding, disposition: Leave["disposition"]): Leave {
  if (journal.hasPendingPublication()) throw new Error("candidate leave is blocked by pending journal publication");
  const cut = journal.read().reverse().find(row => row.event === "stack-publication-incomplete" && row.taskId === taskId
    && row.data.publication === "stack-leave" && row.data.joinKey === binding.joinKey);
  const dispositionKey = cut?.data.dispositionKey ?? randomUUID();
  const data = StackEventSchema.parse({ event: "stack-leave", taskId, data: {
    ...binding, dispositionKey, disposition: cut?.data.disposition ?? disposition,
  } }).data as Leave;
  journal.append("stack-leave", taskId, data);
  return data;
}

const exhausted = "the candidate's verification spend is consumed — approve a new attempt under matching run-start provenance";

function completePark({ journal, repo }: StackScratchContext, taskId: string, binding: JournalEvent["data"]): void {
  const events = journal.read();
  if (events.some(row => row.taskId === taskId && row.event === "task-human"
    && row.data.dispositionKey === binding.dispositionKey)) return;
  const at = events.findIndex(row => row.event === "stack-leave" && row.data.dispositionKey === binding.dispositionKey);
  if (events.slice(at + 1).some(row => row.taskId === taskId && ["task-human", "task-done", "task-failed"].includes(row.event))) return;
  const approval = effectiveEvents(events.slice(0, at)).reverse().find(row => row.taskId === taskId && row.event === "task-approved");
  const approvalAt = approval && events.indexOf(approval);
  // A task the graph change removed, tombstoned yet or not, owes no park: nothing can run or approve it.
  const task = loadGraph(repo).tasks.find(task => task.id === taskId);
  if (!task || removedTasks(events).has(taskId)) return;
  journal.append("task-human", taskId, {
    runId: binding.runId, engagementKey: binding.engagementKey, attempt: binding.attempt,
    joinKey: binding.joinKey, dispositionKey: binding.dispositionKey, kind: "infra",
    reason: exhausted,
    definition: parkDefinition(task), enabledGates: [...task.gates],
    ...(approval && approvalAt !== undefined && approvalAt >= 0
      ? { approval: { ts: approval.ts, line: physicalLine(events, approvalAt) } } : {}),
  });
}

/** A fenced join cut can precede the scratch lock, including when an approval frames the cut. */
async function retireCutJoin(context: StackScratchContext, E: string, rows: readonly JournalEvent[],
  subjectOf: (base: string, head: string) => Promise<string>): Promise<boolean> {
  const { journal, repo, qualification } = context;
  // T16 has already parsed this binding, settled its preparation and verified the ref at recoveryAt.
  const fd = openSync(join(journal.dir, "scratch-setup.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let binding: { repository: string; taskId: string; join: Join["data"]; recoveryAt: string;
    rawS: string; tree: string; expected: string | null; transactionKey: string };
  try {
    if (!fstatSync(fd).isFile()) return false;
    binding = JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
  const member = StackEventSchema.parse({ event: "stack-join", taskId: binding.taskId, data: binding.join }) as Join;
  const { taskId, data } = member;
  if (binding.repository !== qualification.repository || binding.recoveryAt !== "expected"
    || data.runId !== journal.runId || data.E !== E) return false;
  const related = rows.filter(row => row.data.joinKey === data.joinKey);
  if (!related.length || related.some(row => row.event !== "stack-publication-incomplete" || row.taskId !== taskId
    || row.data.publication !== "stack-join" || row.data.runId !== data.runId
    || row.data.engagementKey !== data.engagementKey || row.data.attempt !== data.attempt)) return false;
  const prefix = rows.slice(0, rows.indexOf(related[0]!));
  const dispatch = prefix.reverse().find(row => row.taskId === taskId && isDispatch(row));
  const raw = readRawStackCommit(repo, binding.rawS);
  if (typeof dispatch?.data.base !== "string" || dispatch.data.attempt !== data.attempt
    || await subjectOf(dispatch.data.base, data.H) !== data.subject
    || readRawStackCommit(repo, data.H).tree !== data.taskTree || raw.tree !== binding.tree
    || raw.parents.length !== 2 || raw.parents[0] !== E || raw.parents[1] !== data.H) return false;

  const expected = binding.expected === null ? { kind: "missing" as const } :
    { kind: "regular" as const, commit: binding.expected as string };
  const key = { runId: data.runId, attemptKey: `${data.joinKey}@${data.attempt}`,
    transactionKey: `${binding.transactionKey}.recover-scratch` };
  const move = ownedScratchMove(data.runId, expected, binding.rawS);
  await settleStackRefPreparation(repo, qualification, key, { ...move, kind: "scratch-verify", at: "expected" });
  return withStackScratchRecoveryBarrier(repo, qualification, key, move, at => {
    if (at !== "expected") return false;
    // Restore only the exact binding T16 needs to retire setup. A later admission creates fresh keys.
    journal.append("stack-join", taskId, data);
    return true;
  });
}

/** Retire the last interrupted membership at a verified scratch state and a locked integration E. */
export async function reconcileCandidateResume(context: StackScratchContext, branch: string, E: string,
  subjectOf: (base: string, head: string) => Promise<string>): Promise<void> {
  const { repo, qualification, journal } = context;
  if (journal.hasPendingPublication() || unresolvedStackPublication(repo, journal)) {
    throw new Error("candidate resume requires settled journal and ref preparations");
  }
  const events = journal.read();
  const active = new Map<string, Join>();
  for (const row of events) {
    if (row.event === "stack-join") {
      const parsed = StackEventSchema.parse(row) as Join;
      if (active.has(parsed.taskId)) throw new Error("candidate resume found overlapping joins");
      active.set(parsed.taskId, parsed);
    }
    if (row.taskId && ["stack-leave", "merge"].includes(row.event) && row.data.joinKey === active.get(row.taskId)?.data.joinKey) {
      active.delete(row.taskId);
    }
  }
  if (active.size > 1) throw new Error("candidate resume found multiple owners of scratch");
  let parked: StackRefParked | undefined;
  try {
    await reconcileStackScratch(context);
  } catch (error) {
    if (!(error instanceof StackRefParked)) throw error;
    parked = error;
  }
  if (parked?.message.startsWith("scratch setup has no exact durable join (")) {
    if (active.size || !await retireCutJoin(context, E, events, subjectOf)) throw parked;
    await reconcileStackScratch(context);
  } else if (parked) {
    // T16 has verified the binding and scratch ref before delegating open jobs.
    if (!parked.message.startsWith("scratch setup has unresolved stack work (")) throw parked;
    const member = [...active.values()][0];
    if (!member) throw parked;
    const { taskId, data } = member;
    const own = events.filter(row => row.taskId === taskId && row.data.joinKey === data.joinKey);
    const joinedAt = events.indexOf(own[0]!);
    const prefix = events.slice(0, joinedAt);
    const lifecycle = prefix.map(row => row.event === "run-start" || row.event === "run-resume").lastIndexOf(true);
    const dispatch = prefix.slice(lifecycle + 1).reverse().find(row => row.taskId === taskId && isDispatch(row));
    if (typeof dispatch?.data.base !== "string" || dispatch.data.attempt !== data.attempt
      || await subjectOf(dispatch.data.base, data.H) !== data.subject) {
      throw new Error("candidate resume cannot prove the joined task subject");
    }
    const close = [...own].reverse().find(row => row.event === "stack-close");
    const S = close?.data.S;
    const scratch = readStackRef(repo, stackScratchRef(journal.runId));
    if (data.E !== E || typeof S !== "string" || scratch.kind !== "regular" || scratch.commit !== S) {
      throw new Error("candidate resume cannot attribute scratch S at the recorded integration E");
    }
    const head = readStackRef(repo, `refs/heads/${data.branch}`, true);
    if (head.kind !== "regular" && head.kind !== "missing") throw new Error("candidate resume found a contradictory member ref");
    const key = { runId: journal.runId, attemptKey: `${data.joinKey}@${data.attempt}`, transactionKey: randomUUID() };
    await withStackRefRecoveryBarrier(repo, qualification, key, {
      integration: `refs/heads/${branch}`, expected: E, proposed: S,
    }, at => {
      if (at !== "expected") throw new Error("candidate resume lost its locked integration E");
      const fold = readCandidateHistory(join(journal.dir, "journal.jsonl"), events);
      const red = [...(fold?.executions.values() ?? [])].some(execution =>
        execution.job.joinKey === data.joinKey && execution.outcome === "failed");
      const spent = own.some(row => row.event === "stack-reservation");
      const disposition = head.kind !== "regular" || head.commit !== data.H ? "regate" : red || !spent ? "retry" : "park";
      const leave = leaveCandidate(journal, taskId, {
        runId: data.runId, engagementKey: data.engagementKey, attempt: data.attempt, joinKey: data.joinKey,
      }, disposition);
      if (leave.disposition === "park") completePark(context, taskId, leave);
    });
    await reconcileStackScratch(context);
  }
  // F5 can cut after the leave is durable and before its park is fully written.
  for (const row of journal.read()) {
    if (row.event === "stack-leave" && row.taskId && row.data.disposition === "park") completePark(context, row.taskId, row.data);
  }
}
