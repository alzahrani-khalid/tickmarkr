import type { RunGraph, Task, TaskStatus } from "../graph/schema.js";
import {
  APPROVAL_REFUSED, RESUME_RELEASED_EVENT, approvalAction, decisionEvents, heldSplitParks, recordedTaskFailureKind, removedTasks, replayStoppedFailures,
  REVIEW_UPHELD_RELEASE, type JournalEvent,
} from "./journal.js";
import { poolExcludedPark } from "./pool-exclusion.js";

export interface ResumedStatus {
  readonly status: TaskStatus;
  /** A dispatch that failed and that `--retry-failed` starts over: its attempts and channels count from the beginning. */
  readonly startsOver?: true;
  /** The journal's last word on it is a park, a failure or that its spec calls it done, and no row after that says that it goes on. */
  readonly released?: true;
  /** The spec calls it done, and the journal does not say so yet. Somebody can have completed what this run had begun or stopped at. */
  readonly bySpec?: true;
}

/** Whether a run worked on the task. A compiler writes no commits or verdicts. */
export const hasRunEvidence = ({ evidence }: Task): boolean => evidence.commits.length + evidence.gateResults.length > 0;

/**
 * What a resume makes of each task the journal names, before it starts any. The daemon resumes by it and plan shows by it, so both
 * tell the same work as left. `graph` is the loaded graph with the run's scope grants, `actions` the decisions still to be enacted.
 * A task without a row in the journal can bear the status that another run of the same graph gave it: this run has not worked on it.
 * A task that the spec calls done is done, whatever the journal says of it, and is open again when the spec no longer says so.
 */
export function resumeStatuses({ graph, events, actions, retryFailed = false }: {
  readonly graph: RunGraph;
  readonly events: JournalEvent[];
  readonly actions: ReadonlyMap<string, ReturnType<typeof approvalAction>>;
  readonly retryFailed?: boolean;
}): Map<string, ResumedStatus> {
  // Row 581: a removed task is in no bucket — the replay never sets its status (its worktree, branch and refs stay).
  const removed = removedTasks(events);
  const held = heldSplitParks(events);
  // Replay dispatch and settlement rows alongside effective approvals. The
  // pending actions below also cover work still owed after a failed dispatch.
  const { pending: stopped, reopened } = replayStoppedFailures(events, retryFailed);
  const statuses = new Map<string, TaskStatus>();
  for (const row of reopened) if (!removed.has(row.taskId!)) statuses.set(row.taskId!, "pending");
  const refusedSincePark = new Set<string>();
  const stands = new Set<string>();
  const doneBySpec = new Set(graph.tasks.filter((task) => task.status === "done" && !hasRunEvidence(task)).map((task) => task.id));
  for (const e of decisionEvents(events, "status")) {
    if (e.taskId && ["task-human", "task-failed"].includes(e.event)) stands.add(e.taskId);
    else if (e.taskId && ["task-dispatch", "task-done", "task-approved", RESUME_RELEASED_EVENT].includes(e.event)) stands.delete(e.taskId);
    if (!e.taskId || removed.has(e.taskId) || reopened.has(e)) continue;
    if (e.event === "task-dispatch" || e.event === RESUME_RELEASED_EVENT) statuses.set(e.taskId, "pending");
    else if (e.event === "task-done" && e.data.source === "spec" && !doneBySpec.has(e.taskId)) {
      statuses.set(e.taskId, "pending");
      stands.add(e.taskId);
    }
    else if (e.event === "task-done") statuses.set(e.taskId, "done");
    else if (e.event === "task-failed") statuses.set(e.taskId, "failed");
    else if (e.event === "task-human") {
      statuses.set(e.taskId, "human");
      if (e.data.decisionRefusal) refusedSincePark.add(e.taskId);
      else refusedSincePark.delete(e.taskId);
    }
    else if (e.event === APPROVAL_REFUSED) refusedSincePark.add(e.taskId);
    else if (e.event === "task-approved" && approvalAction(e.taskId, e).authority !== "inert") statuses.set(e.taskId, "pending");
  }
  for (const [id, action] of actions) {
    if (statuses.get(id) === "failed" && stopped.has(id)) continue;
    // Legacy gate-only approvals can finish and merge without a dispatch consuming funding.
    // An interrupted uphold still owes its brief, but a failed dispatch needs the
    // retry-failed reset below before it can run again at attempt zero.
    if (action.release === REVIEW_UPHELD_RELEASE && statuses.get(id) === "failed") continue;
    if (action.authority !== "inert" && statuses.get(id) !== "done") statuses.set(id, "pending");
  }
  const inGraph = new Map(graph.tasks.map((task) => [task.id, task.status]));
  const decide = (id: string, status: TaskStatus): ResumedStatus => {
    if (held.has(id)) return { status: "human" };
    if (retryFailed && status === "failed" && recordedTaskFailureKind(events, id, reopened) === "dispatch") return { status: "pending", startsOver: true };
    if ((status !== "human" && status !== "failed") || refusedSincePark.has(id)) return { status };
    // Readmitting the fleet can retry a pool park. It cannot replace an operator
    // decision that a pool exclusion refused before enactment.
    if (status === "human" && poolExcludedPark(events, id)) return { status: "pending" };
    // operator release: a graph.json edit back to "pending" beats a replayed human/failed park (locked decision 12)
    return inGraph.get(id) === "pending" && (status !== "failed" || !stopped.has(id)) ? { status: "pending" } : { status };
  };
  for (const task of graph.tasks) if (!statuses.has(task.id) && task.status !== "pending") statuses.set(task.id, "pending");
  return new Map([...statuses].map(([id, status]) => {
    if (status !== "done" && doneBySpec.has(id)) return [id, { status: "done", bySpec: true }];
    const resumed = decide(id, status);
    return [id, resumed.status === "pending" && stands.has(id) ? { ...resumed, released: true } : resumed];
  }));
}
