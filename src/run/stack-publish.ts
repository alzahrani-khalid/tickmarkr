import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { trustedCommonDir } from "./git-trust.js";
import { loadGraph, saveGraph, setStatus } from "../graph/graph.js";
import { pendingApprovalActions, readJournalSnapshot, type Journal, type JournalEvent } from "./journal.js";
import { foldStack, type StackFold, type StackFoldInputs } from "./stack.js";
import { createStackProofReader } from "./stack-proof.js";
import {
  settleStackRefPreparation, StackRefParked, withPreparedStackRefs, withStackRefRecoveryBarrier,
  type StackRefOperation, type StackRefQualification, type StackRefTransactionKey,
} from "./stack-ref-transaction.js";
import { readRawStackCommit } from "./stack-verify.js";

/**
 * Staged serial publication of one stack member (T9). Nothing here is reachable from a run until
 * strict activation; the daemon only calls the closed reconciliation pre-anchor when a qualification
 * is supplied. Callers hold the repository run claim and the approval serialization (T8) for the
 * whole call — this module never acquires or reacquires either. Order: claim, approval, ref locks,
 * journal append.
 */

export interface StackPublicationKeys {
  runId: string;
  engagementKey: string;
  attempt: number;
  joinKey: string;
  closeKey: string;
  jobKey: string;
  transactionKey: string;
  executionKey: string;
  E: string;
  S: string;
}

export interface StackPublishTarget {
  repo: string;
  qualification: StackRefQualification;
  journal: Journal;
  taskId: string;
  taskBranch: string;
  /** The gated member head. The member ref must still be a regular ref at exactly this OID. */
  H: string;
  keys: StackPublicationKeys;
  /** The original completion payload. It is synced inside the intent and appended as task-done after the CAS. */
  done: Record<string, unknown>;
  /** Raised when the run is cancelled; checked before intent and before commit. */
  signal?: AbortSignal;
  /** Byte quota for the diagnostic text of a refusal. The typed outcome and its code never depend on it. */
  diagnosticQuota?: number;
}

export type StackUncertainCode = "exists" | "marker" | "intent-persistence" | "interrupted" | "ack-lost"
  | "abandon-refused" | "completion-persistence";

export type StackPublishOutcome =
  | { kind: "published"; S: string }
  | { kind: "regate"; reason: string }
  | { kind: "parked"; reason: string; paths: readonly string[]; retry: string }
  | { kind: "abandoned"; reason: string }
  | { kind: "uncertain"; code: StackUncertainCode; reason: string };

export type StackReconcileOutcome =
  | { kind: "settled"; transactionKey: string; S: string }
  | { kind: "abandoned"; transactionKey: string; rebuild: "funded" | "parked" }
  | { kind: "released"; transactionKey: string }
  | { kind: "spent-claim-park"; transactionKey: string }
  | { kind: "parked"; transactionKey: string; reason: string; paths: readonly string[]; retry: string }
  | { kind: "refused"; transactionKey: string; reason: string; remedy: string };

/** The caller error path: every outcome but a proved publication becomes a typed error. */
export class StackPublicationError extends Error {
  constructor(readonly outcome: Exclude<StackPublishOutcome, { kind: "published" }>) {
    super(`stack publication ${outcome.kind}${outcome.kind === "uncertain" ? ` (${outcome.code})` : ""}: ${outcome.reason}`);
    this.name = "StackPublicationError";
  }
}

export function requirePublished(outcome: StackPublishOutcome): string {
  if (outcome.kind === "published") return outcome.S;
  throw new StackPublicationError(outcome);
}

export interface StackPublishSeams {
  /** Forwarded to the T7 helper: the durable preparation exists, prepare is not yet sent. */
  beforePrepare?(pid: number): void | Promise<void>;
  /** Observation seam: runs after prepare, before the intent is synced. */
  beforeIntent?(pid: number): void | Promise<void>;
  /** Observation seam: runs after the intent is synced, before commit is sent. */
  afterIntent?(pid: number): void | Promise<void>;
  /** Forwarded to the T7 helper: after commit is written, before its acknowledgement is consumed. */
  afterCommit?(): void | Promise<void>;
}

const KEY_FIELDS = ["runId", "engagementKey", "attempt", "joinKey", "closeKey", "jobKey",
  "transactionKey", "executionKey", "E", "S"] as const;
const REPAIR = "repair E or S by hand, then resume";

export const publicationMarker = (keys: Pick<StackPublicationKeys, "runId" | "transactionKey">): string =>
  `tickmarkr stack-publish ${keys.runId} ${keys.transactionKey}`;

export const refTransactionKey = (keys: StackPublicationKeys): StackRefTransactionKey =>
  ({ runId: keys.runId, attemptKey: `${keys.joinKey}@${keys.attempt}`, transactionKey: keys.transactionKey });

const recoveryKey = (keys: StackPublicationKeys, at: string): StackRefTransactionKey =>
  ({ ...refTransactionKey(keys), transactionKey: `${keys.transactionKey}.recover-${at}` });

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Truncate diagnostic text to a byte quota without splitting a UTF-8 sequence. */
export function clipDiagnostic(text: string, quota?: number): string {
  if (quota === undefined) return text;
  const bytes = Buffer.from(text);
  if (bytes.length <= quota) return text;
  let end = Math.max(0, Math.floor(quota));
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

interface Checkpoint { lines: number; digest: string }
interface Intent { taskId: string; keys: StackPublicationKeys; checkpoint?: Checkpoint; completion?: Record<string, unknown> }

/** Settle a prior verify-only barrier of this exact recovery key (at E or at S) before reacquiring it. */
async function settleRecovery(repo: string, qualification: StackRefQualification, key: StackRefTransactionKey,
  integration: string, keys: StackPublicationKeys): Promise<void> {
  let first: unknown;
  for (const at of ["expected", "proposed"] as const) {
    try {
      await settleStackRefPreparation(repo, qualification, key,
        { kind: "verify", integration, expected: keys.E, proposed: keys.S, at });
      return;
    } catch (error) {
      first ??= error;
    }
  }
  throw first;
}

function bound(row: JournalEvent, keys: StackPublicationKeys, taskId: string): boolean {
  return row.taskId === taskId && KEY_FIELDS.every(key => row.data[key] === keys[key]);
}

function integrationRef(events: readonly JournalEvent[]): string | undefined {
  const branch = events.find(row => row.event === "run-start")?.data.branch;
  return typeof branch === "string" && branch ? `refs/heads/${branch}` : undefined;
}

function git(repo: string, args: string[]) {
  return spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
}

/** No-deref observation of a ref: absent, symbolic (even to the same OID), or regular at an OID. */
export function observeRef(repo: string, ref: string): { kind: "missing" } | { kind: "symbolic"; target: string }
  | { kind: "regular"; oid: string } {
  const symbolic = git(repo, ["symbolic-ref", "--quiet", ref]);
  if (symbolic.status === 0) return { kind: "symbolic", target: symbolic.stdout.trim() };
  const exact = git(repo, ["show-ref", "--verify", "--hash", ref]);
  return exact.status === 0 ? { kind: "regular", oid: exact.stdout.trim() } : { kind: "missing" };
}

export function stackFoldFor(journal: Journal, events: readonly JournalEvent[] = journal.read()): StackFold {
  const repo = join(journal.dir, "..", "..", "..");
  const start = events.find(row => row.event === "stack-job-start");
  // Only a candidate's own row names this run's proof root; a reused verdict may name another run's.
  const result = events.find(row => row.event === "gate-result" && typeof row.data.executionKey === "string"
    && typeof row.data.originRunRoot === "string");
  const recorded = result?.data.originRunRoot;
  const inputs: StackFoldInputs = {
    runId: journal.runId,
    engineVersion: String(start?.data.engineVersion ?? ""),
    commands: (start?.data.commands ?? {}) as StackFoldInputs["commands"],
    originRunRoot: typeof recorded === "string" && isAbsolute(recorded) ? recorded : journal.dir,
    readRawCommit: oid => {
      try { return readRawStackCommit(repo, oid); } catch { return undefined; }
    },
    readCompletion: createStackProofReader(join(journal.dir, "proof")).read,
  };
  return foldStack(events, inputs);
}

/** Does the synced journal still authorize this exact publication (active join/close/job/execution)? */
function authorized(fold: StackFold, target: StackPublishTarget): string | undefined {
  const { keys, taskId } = target;
  const join = fold.active.get(taskId);
  if (!join || join.data.joinKey !== keys.joinKey || join.data.attempt !== keys.attempt
    || join.data.engagementKey !== keys.engagementKey) return "the join is no longer active";
  if (join.data.E !== keys.E || join.data.H !== target.H || join.data.branch !== target.taskBranch) return "the join binds other refs";
  const execution = fold.executions.get(keys.executionKey);
  if (!execution || execution.job.closeKey !== keys.closeKey || execution.job.jobKey !== keys.jobKey
    || execution.job.rawS !== keys.S || execution.job.joinKey !== keys.joinKey) return "no verified execution proves S";
  if (execution.outcome !== "green" && execution.outcome !== "forgiven") return "the execution is not green or forgiven";
  return undefined;
}

function leaveRow(keys: StackPublicationKeys) {
  return {
    runId: keys.runId, engagementKey: keys.engagementKey, attempt: keys.attempt, joinKey: keys.joinKey,
    dispositionKey: `abandon-${keys.transactionKey}`, disposition: "abandon", transactionKey: keys.transactionKey, E: keys.E,
  };
}

const historyLines = (history: string) => history.slice(0, -1).split("\n");

/**
 * Reflog integrity: the intent's locked regular-E checkpoint must still be the exact prefix of the
 * integration history. At E nothing may follow it; at S the unique marked E→S must be the sole update.
 */
function checkpointBreach(history: string, intent: Intent, at: "E" | "S"): string | undefined {
  const { checkpoint, keys } = intent;
  if (!checkpoint) return "the intent records no reflog checkpoint";
  const lines = historyLines(history);
  if (lines.length < checkpoint.lines) return "the integration history is shorter than the intent's checkpoint";
  const prefix = lines.slice(0, checkpoint.lines);
  if (sha256(`${prefix.join("\n")}\n`) !== checkpoint.digest) return "the intent's reflog checkpoint was altered";
  const marker = publicationMarker(keys);
  if (prefix.some(line => line.endsWith(`\t${marker}`))) return "the transaction marker precedes the intent's checkpoint";
  const rest = lines.slice(checkpoint.lines);
  if (at === "E") {
    if (!rest.length) return undefined;
    return rest.some(line => line.endsWith(`\t${marker}`))
      ? "marker-only history at E: the marked update never installed S"
      : "the integration history moved since the intent's checkpoint";
  }
  if (!rest.length || !rest.some(line => line.endsWith(`\t${marker}`))) return "S is unexplained by the transaction marker";
  if (rest.length !== 1 || !rest[0]!.startsWith(`${keys.E} ${keys.S} `) || !rest[0]!.endsWith(`\t${marker}`)) {
    return "the marked E→S is not the sole update since the intent's checkpoint";
  }
  return undefined;
}

function checkpointOf(history: string): Checkpoint {
  return { lines: historyLines(history).length, digest: sha256(history) };
}

const completionRow = (row: JournalEvent, transactionKey: string) =>
  (row.event === "stack-publish" || row.event === "merge" || row.event === "task-done") && row.data.transactionKey === transactionKey;

/**
 * Live serialized commit. Prepare (no-deref member verify + E→S CAS), recheck under both exact locks,
 * sync the intent, commit, then append stack-publish, task-done and merge in order.
 */
export async function publishStack(target: StackPublishTarget, seams: StackPublishSeams = {}): Promise<StackPublishOutcome> {
  const outcome = await publishUnclipped(target, seams);
  return "reason" in outcome ? { ...outcome, reason: clipDiagnostic(outcome.reason, target.diagnosticQuota) } : outcome;
}

async function publishUnclipped(target: StackPublishTarget, seams: StackPublishSeams): Promise<StackPublishOutcome> {
  const { repo, qualification, journal, taskId, keys } = target;
  const events = journal.read();
  const integration = integrationRef(events);
  if (!integration) return { kind: "parked", reason: "the run has no integration branch", paths: [], retry: "the run journal names its branch" };
  const memberRef = `refs/heads/${target.taskBranch}`;
  const operation: Extract<StackRefOperation, { kind: "publication" }> = {
    kind: "publication", integration, expected: keys.E, proposed: keys.S,
    member: { ref: memberRef, oid: target.H }, message: publicationMarker(keys),
  };
  const key = refTransactionKey(keys);

  // Classify ref loss, including same-OID symbolic substitution: member loss regates, integration loss parks.
  const precheck = (): StackPublishOutcome | undefined => {
    const anchor = observeRef(repo, integration);
    if (anchor.kind !== "regular" || anchor.oid !== keys.E) {
      return { kind: "parked", reason: `integration ${integration} is ${anchor.kind === "regular" ? `at ${anchor.oid}` : anchor.kind}, not regular E`,
        paths: [integration], retry: "the integration branch is restored to regular E" };
    }
    const member = observeRef(repo, memberRef);
    if (member.kind !== "regular" || member.oid !== target.H) {
      return { kind: "regate", reason: `member ${memberRef} is ${member.kind === "regular" ? `at ${member.oid}` : member.kind}, not regular H` };
    }
    return undefined;
  };
  const early = precheck();
  if (early) return early;
  if (events.some(row => row.event === "stack-intent" && row.data.transactionKey === keys.transactionKey)) {
    return { kind: "uncertain", code: "exists", reason: "an intent for this transaction already exists; only reconciliation may settle it" };
  }
  // T7 preparation from pre-intent onward: settle any prior binding of this exact key first.
  try {
    await settleStackRefPreparation(repo, qualification, key, operation);
  } catch (error) {
    if (error instanceof StackRefParked) return { kind: "parked", reason: error.message, paths: error.paths, retry: error.retry };
    throw error;
  }

  let stage = "pre-intent" as "pre-intent" | "intent" | "commit";
  let sent = false;
  let refusal: StackPublishOutcome | undefined;
  let intent: Intent | undefined;
  try {
    await withPreparedStackRefs(repo, qualification, key, operation, async prepared => {
      await seams.beforeIntent?.(prepared.pid);
      // Under both exact locks: regular kind and raw H/E, then authority, cancellation and proof.
      const locked = precheck();
      if (locked) { refusal = locked; return "abort"; }
      if (target.signal?.aborted) { refusal = { kind: "abandoned", reason: "the run was cancelled before intent" }; return "abort"; }
      const history = prepared.readHistory();
      if (historyLines(history).some(line => line.endsWith(`\t${operation.message}`))) {
        refusal = { kind: "uncertain", code: "marker", reason: "the transaction marker already appears in integration history" };
        return "abort";
      }
      const unauthorized = authorized(stackFoldFor(journal), target);
      if (unauthorized) { refusal = { kind: "regate", reason: unauthorized }; return "abort"; }
      const checkpoint = checkpointOf(history);
      try {
        journal.append("stack-intent", taskId, { ...keys, checkpoint, completion: target.done });
      } catch (error) {
        // A torn or unsynced intent is uncertain persistence: never commit, never leave.
        refusal = { kind: "uncertain", code: "intent-persistence", reason: `the intent append is uncertain: ${(error as Error).message}` };
        return "abort";
      }
      if (!journal.read().some(row => row.event === "stack-intent" && bound(row, keys, taskId))) {
        refusal = { kind: "uncertain", code: "intent-persistence", reason: "the intent did not persist" };
        return "abort";
      }
      intent = { taskId, keys, checkpoint, completion: target.done };
      stage = "intent";
      await seams.afterIntent?.(prepared.pid);
      if (target.signal?.aborted) { refusal = { kind: "abandoned", reason: "the run was cancelled after intent" }; return "abort"; }
      stage = "commit";
      return "commit";
    }, { afterCommit: async () => { sent = true; await seams.afterCommit?.(); }, beforePrepare: seams.beforePrepare && (pid => seams.beforePrepare!(pid)) });
  } catch (error) {
    const message = (error as Error).message;
    if (stage === "commit") {
      // Only a failure before commit was sent is determinate: with E unchanged it takes the live abandon
      // under the restart checkpoint rule. Once commit is sent, a missing acknowledgement (a refusal or a
      // killed child alike) is uncertain: freeze, no terminal leave; restart reconciliation decides.
      const anchor = observeRef(repo, integration);
      if (!sent && anchor.kind === "regular" && anchor.oid === keys.E) {
        const settled = await abandonAtE(repo, qualification, journal, intent!, integration);
        return settled.kind === "abandoned" ? { kind: "abandoned", reason: `commit refused at unchanged E: ${message}` }
          : { kind: "uncertain", code: "abandon-refused", reason: settled.kind === "refused" || settled.kind === "parked" ? settled.reason : message };
      }
      return { kind: "uncertain", code: "ack-lost", reason: `commit acknowledgement is uncertain: ${message}` };
    }
    if (stage === "intent") return { kind: "uncertain", code: "interrupted", reason: `publication interrupted after intent: ${message}` };
    if (error instanceof StackRefParked) {
      // A prepared race: member loss regates (E unchanged), integration loss parks.
      return precheck() ?? { kind: "parked", reason: error.message, paths: error.paths, retry: error.retry };
    }
    throw error;
  }
  if (stage === "intent") {
    // Determinate unchanged E after a synced intent: the restart checkpoint rule applies to the live abandon.
    const settled = await abandonAtE(repo, qualification, journal, intent!, integration);
    const why = refusal && "reason" in refusal ? refusal.reason : "aborted after intent";
    return settled.kind === "abandoned" ? { kind: "abandoned", reason: why }
      : { kind: "uncertain", code: "abandon-refused", reason: settled.kind === "refused" || settled.kind === "parked" ? settled.reason : why };
  }
  if (refusal) return refusal;
  return finalize(journal, intent!, target.taskBranch, integration, repo);
}

/** Materialized graph projection of a completion. It is reconstructable from the bound task-done on replay. */
function projectDone(repo: string, taskId: string): void {
  saveGraph(repo, setStatus(loadGraph(repo), taskId, "done"));
}

type Prefix = { kind: "contradictory"; reason: string } | { kind: "intent" | "published" | "done" | "merged" };

const exactDone = (intent: Intent) => intent.completion && { ...intent.completion, runId: intent.keys.runId,
  transactionKey: intent.keys.transactionKey, executionKey: intent.keys.executionKey, E: intent.keys.E, S: intent.keys.S };

/**
 * R293: the ONE exact transaction-prefix validator, used before projecting or appending completion and
 * when recognizing a settled merge. The transaction's rows must be exactly one bound intent, then at most
 * one bound stack-publish, one task-done deep-equal to the original payload, and one merge naming the
 * bound join's task branch, S and E — each after its predecessor, all for the intent's task. Anything
 * else under the key (another task, a repeat, a second intent, an abandon) is a contradiction.
 */
function transactionPrefix(events: readonly JournalEvent[], intent: Intent): Prefix {
  const { keys, taskId } = intent;
  const bad = (reason: string): Prefix => ({ kind: "contradictory", reason });
  const rows = events.map((row, index) => ({ row, index })).filter(({ row }) => row.data?.transactionKey === keys.transactionKey
    && ["stack-intent", "stack-publish", "task-done", "merge", "stack-leave"].includes(row.event));
  const of = (event: string) => rows.filter(({ row }) => row.event === event);
  const [intents, publish, done, merges] = ["stack-intent", "stack-publish", "task-done", "merge"].map(of);
  if (intents!.length !== 1 || !bound(intents![0]!.row, keys, taskId)) return bad("a second intent reuses this transaction key");
  if (rows.some(({ row }) => row.taskId !== taskId)) return bad("a row for another task names this transaction");
  if (of("stack-leave").length) return bad("the transaction was abandoned");
  if (publish!.length > 1 || done!.length > 1 || merges!.length > 1) return bad("a completion row repeats");
  const chain = [intents![0], publish![0], done![0], merges![0]];
  for (let at = 1; at < chain.length; at++) {
    if (chain[at] && (!chain[at - 1] || chain[at - 1]!.index >= chain[at]!.index)) return bad("completion rows are out of order");
  }
  if (publish![0] && !bound(publish![0].row, keys, taskId)) return bad("stack-publish binds other keys");
  const expected = exactDone(intent);
  const data = done![0]?.row.data;
  if (data && (!expected || Object.keys(data).length !== Object.keys(expected).length
    || Object.entries(expected).some(([name, value]) => JSON.stringify(data[name]) !== JSON.stringify(value)))) {
    return bad("task-done is not the exact original completion payload");
  }
  const merge = merges![0]?.row;
  if (merge) {
    const branch = events.find(row => row.event === "stack-join" && row.taskId === taskId && row.data.joinKey === keys.joinKey)?.data.branch;
    if (!bound(merge, keys, taskId) || merge.data.commit !== keys.S || merge.data.from !== keys.E
      || typeof branch !== "string" || merge.data.branch !== branch) return bad("the merge does not name the bound join's branch, S and E");
  }
  return { kind: merge ? "merged" : data ? "done" : publish![0] ? "published" : "intent" };
}

function finalize(journal: Journal, intent: Intent, taskBranch: string, integration: string, repo: string): StackPublishOutcome {
  const { taskId, keys } = intent;
  const uncertain = (reason: string): StackPublishOutcome => ({ kind: "uncertain", code: "completion-persistence", reason });
  const anchor = observeRef(repo, integration);
  if (anchor.kind !== "regular" || anchor.oid !== keys.S) return uncertain("the integration ref is not regular S after commit");
  const done = exactDone(intent);
  if (!done) return uncertain("the intent carries no original completion payload");
  const state = () => transactionPrefix(journal.read(), intent);
  try {
    let now = state();
    if (now.kind === "contradictory") return uncertain(now.reason);
    if (now.kind === "intent") {
      journal.append("stack-publish", taskId, { ...keys });
      if ((now = state()).kind !== "published") return uncertain("stack-publish did not persist");
    }
    if (now.kind === "published") {
      journal.append("task-done", taskId, done);
      if ((now = state()).kind !== "done") return uncertain("the original task-done is not durable under its transaction");
    }
    if (now.kind === "done") {
      // Merge requires a durable or reconstructable projection: the graph projection is written here, and
      // when that write fails the strict journal must still replay the task as done.
      try { projectDone(repo, taskId); } catch {
        if (journal.replayStatuses().get(taskId) !== "done") return uncertain("the completion projection is neither durable nor reconstructable");
      }
      journal.append("merge", taskId, { ...keys, commit: keys.S, branch: taskBranch, from: keys.E });
      if ((now = state()).kind !== "merged") return uncertain("publication rows are not durable in order");
    }
    if (readJournalSnapshot(join(journal.dir, "journal.jsonl")).unreadableLines.length) {
      return uncertain("the journal holds an unreadable line after completion");
    }
  } catch (error) {
    return uncertain(`publication persistence is uncertain: ${(error as Error).message}`);
  }
  return { kind: "published", S: keys.S };
}

/**
 * Run `decide` under a verify-only barrier at locked regular E whose history still ends at the intent's
 * checkpoint. Every abandon and every budget decision happens inside it.
 */
async function atLockedE(repo: string, qualification: StackRefQualification, intent: Intent, integration: string,
  label: string, decide: () => StackReconcileOutcome): Promise<StackReconcileOutcome> {
  const { keys } = intent;
  const transactionKey = keys.transactionKey;
  const refuse = (reason: string): StackReconcileOutcome => ({ kind: "refused", transactionKey, reason, remedy: REPAIR });
  try {
    await settleRecovery(repo, qualification, recoveryKey(keys, label), integration, keys);
    return await withStackRefRecoveryBarrier(repo, qualification, recoveryKey(keys, label),
      { integration, expected: keys.E, proposed: keys.S }, (at, barrier): StackReconcileOutcome => {
        if (at !== "expected") return refuse("the integration ref is at S");
        const breach = checkpointBreach(barrier.readHistory(), intent, "E");
        return breach ? refuse(breach) : decide();
      });
  } catch (error) {
    if (error instanceof StackRefParked) return { kind: "parked", transactionKey, reason: error.message, paths: error.paths, retry: error.retry };
    return refuse((error as Error).message);
  }
}

/**
 * R293: the budget disposition is decided under the locked-E barrier and persisted in the keyed abandon
 * row itself, so a crash between the abandon and its park leaves the decision on record; the park is
 * then completed by re-entering the barrier.
 */
async function abandonAtE(repo: string, qualification: StackRefQualification, journal: Journal, intent: Intent,
  integration: string): Promise<StackReconcileOutcome> {
  const { taskId, keys } = intent;
  const transactionKey = keys.transactionKey;
  const refuse = (reason: string): StackReconcileOutcome => ({ kind: "refused", transactionKey, reason, remedy: REPAIR });
  return atLockedE(repo, qualification, intent, integration, "abandon", () => {
    if (journal.read().some(row => completionRow(row, transactionKey))) return refuse("completion rows exist while the ref is at E");
    const rebuild = rebuildFunded(journal.read(), taskId) ? "funded" : "parked";
    try {
      journal.append("stack-leave", taskId, { ...leaveRow(keys), rebuild });
    } catch (error) {
      return refuse(`the keyed abandon was not admitted: ${(error as Error).message}`);
    }
    if (!stackFoldFor(journal).abandoned.has(transactionKey)) return refuse("the keyed abandon was not admitted");
    if (rebuild === "parked") recordSpentClaimPark(journal, taskId, transactionKey);
    return { kind: "abandoned", transactionKey, rebuild };
  });
}

function readIntent(row: JournalEvent): Intent | undefined {
  const keys = Object.fromEntries(KEY_FIELDS.map(key => [key, row.data?.[key]])) as unknown as StackPublicationKeys;
  if (!row.taskId || KEY_FIELDS.some(key => key === "attempt" ? typeof keys.attempt !== "number" : typeof keys[key] !== "string")) return;
  const checkpoint = row.data.checkpoint as Checkpoint | undefined;
  const completion = row.data.completion;
  return {
    taskId: row.taskId, keys,
    checkpoint: checkpoint && typeof checkpoint.lines === "number" && typeof checkpoint.digest === "string" ? checkpoint : undefined,
    completion: completion && typeof completion === "object" && !Array.isArray(completion) ? completion as Record<string, unknown> : undefined,
  };
}

interface PreparationRecord { key: StackRefTransactionKey; operation: StackRefOperation }
type Unresolved = { kind: "parked"; transactionKey: string; reason: string; paths: readonly string[]; retry: string };
const UNIDENTIFIED_RETRY = "the unidentified preparation is settled by its owner or removed by hand";

/** R293: the first binding field a parseable preparation or release record lacks, if any. */
function bindingGap(record: unknown): string | undefined {
  const text = (value: unknown) => typeof value === "string" && value.length > 0;
  const { key, operation } = (record ?? {}) as { key?: Record<string, unknown>; operation?: Record<string, unknown> };
  const missing = (owner: Record<string, unknown> | undefined, name: string, fields: readonly string[]) => {
    const field = fields.find(field => !text(owner?.[field]));
    return field && `${name}.${field}`;
  };
  const kind = operation?.kind;
  const shape = kind === "publication" ? ["integration", "expected", "proposed", "message"]
    : kind === "verify" ? ["integration", "expected", "proposed", "at"]
      : kind === "scratch" || kind === "scratch-verify" ? ["ref", "proposed"] : undefined;
  return missing(key, "key", ["runId", "attemptKey", "transactionKey"]) || (shape ? missing(operation, "operation", shape) : "operation.kind")
    || (kind === "publication" ? missing(operation!.member as Record<string, unknown> | undefined, "operation.member", ["ref", "oid"]) : undefined);
}

/**
 * Every durable T7 preparation of this run, of every kind (publication, verify-only recovery barrier,
 * scratch), including one whose owner died before any intent. An unreadable root or an unreadable or
 * corrupt preparation is never skipped: it parks with its exact path.
 */
function runPreparations(repository: string, runId: string): { records: PreparationRecord[]; unresolved: Unresolved[] } {
  const root = join(repository, "tickmarkr-ref-preparations");
  const unresolved: Unresolved[] = [];
  let names: string[];
  try { names = readdirSync(root); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { records: [], unresolved };
    return { records: [], unresolved: [{ kind: "parked", transactionKey: "<unidentified>", paths: [root], retry: UNIDENTIFIED_RETRY,
      reason: `the preparation directory is unreadable: ${(error as Error).message}` }] };
  }
  const records = names.flatMap(name => {
    const path = join(root, name, "preparation.json");
    try {
      const record = JSON.parse(readFileSync(path, "utf8")) as PreparationRecord;
      const gap = bindingGap(record);
      if (gap) throw new Error(`the binding field ${gap} is missing`);
      return record.key.runId === runId ? [{ key: record.key, operation: record.operation }] : [];
    } catch (error) {
      unresolved.push({ kind: "parked", transactionKey: "<unidentified>", paths: [join(root, name)], retry: UNIDENTIFIED_RETRY,
        reason: `an unidentified preparation cannot be settled: ${(error as Error).message}` });
      return [];
    }
  });
  return { records, unresolved };
}

/**
 * Whether the task holds an allowance for a rebuild: its CURRENT pending approval action (the daemon's
 * decision fold) is worker authority. A newer non-worker approval supersedes an older worker one, and the
 * dispatch it funds consumes it.
 */
function rebuildFunded(events: readonly JournalEvent[], taskId: string): boolean {
  try { return pendingApprovalActions([...events]).get(taskId)?.authority === "worker"; } catch { return false; }
}

/**
 * How the journal settled this intent: by its exact merge after an ordered intent → publish → original
 * task-done prefix, or by its one keyed abandon with no completion rows. Any other merge, abandon or
 * completion row naming the transaction is a contradiction, never a settlement.
 */
function settlement(events: readonly JournalEvent[], intent: Intent): "merged" | "abandoned" | "contradictory" | undefined {
  const { keys, taskId } = intent;
  const named = events.map((row, index) => ({ row, index })).filter(({ row }) => row.data?.transactionKey === keys.transactionKey);
  const leaves = named.filter(({ row }) => row.event === "stack-leave");
  if (leaves.length) {
    const intents = named.filter(({ row }) => row.event === "stack-intent");
    const [leave] = leaves;
    return leaves.length === 1 && intents.length === 1 && named.length === 2 && leave!.index > intents[0]!.index
      && leave!.row.taskId === taskId && leave!.row.data.disposition === "abandon" && leave!.row.data.joinKey === keys.joinKey
      && leave!.row.data.E === keys.E ? "abandoned" : "contradictory";
  }
  const state = transactionPrefix(events, intent);
  return state.kind === "contradictory" ? "contradictory" : state.kind === "merged" ? "merged" : undefined;
}

function abandonedBudgetSettled(events: readonly JournalEvent[], intent: Intent): boolean {
  const { taskId, keys: { transactionKey } } = intent;
  const at = events.findIndex(row => row.event === "stack-leave" && row.data.transactionKey === transactionKey);
  return events[at]?.data.rebuild === "funded" || events.some((row, index) => index > at && row.taskId === taskId
    && (row.event === "stack-join" || (row.event === "task-human" && row.data.spentClaim === transactionKey)));
}

const baseKey = (transactionKey: string) => transactionKey.replace(/\.recover-[a-z]+$/, "");

/**
 * A pre-intent publication preparation is released only under the locked-E barrier. Its record is
 * written durably BEFORE the T7 settlement removes the preparation, so a crash in between still leaves
 * the work item for the next resume.
 */
const releaseDir = (journal: Journal) => join(journal.dir, "stack-release");
const releasePath = (journal: Journal, transactionKey: string) => join(releaseDir(journal), `${sha256(transactionKey)}.json`);
function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
/**
 * R294: sync the release file, then its directory, then the run directory's entry for stack-release
 * (the last directory sync), so power loss after the T7 preparation is removed cannot drop the record.
 */
function syncRelease(journal: Journal, path: string): void {
  for (const at of [path, releaseDir(journal), journal.dir]) syncPath(at);
}
/** R294: publish the release atomically — a synced temporary file renamed into place, then synced entries. */
function writeRelease(journal: Journal, prep: PreparationRecord): string {
  const path = releasePath(journal, prep.key.transactionKey);
  mkdirSync(releaseDir(journal), { recursive: true });
  const temporary = `${path}.tmp`;
  const fd = openSync(temporary, "w");
  try { writeFileSync(fd, JSON.stringify({ key: prep.key, operation: prep.operation })); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, path);
  syncRelease(journal, path);
  return path;
}
const sameRecord = (left: PreparationRecord, right: PreparationRecord) =>
  JSON.stringify({ key: left.key, operation: left.operation }) === JSON.stringify({ key: right.key, operation: right.operation });

/**
 * Pending release records. An unreadable directory parks; a leftover temporary file (a write cut before
 * its rename) is discarded; an empty, partial or unparseable record is returned as torn, never as empty,
 * so reconciliation can fall back to the intact T7 preparation for its transaction.
 */
function pendingReleases(journal: Journal, discardTemporary = false): { records: PreparationRecord[]; torn: string[]; unresolved: Unresolved[] } {
  let names: string[];
  try { names = readdirSync(releaseDir(journal)); } catch (error) {
    // R293: only an absent directory is empty; an unreadable one parks naming its path.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { records: [], torn: [], unresolved: [] };
    return { records: [], torn: [], unresolved: [{ kind: "parked", transactionKey: "<unidentified>", paths: [releaseDir(journal)], retry: UNIDENTIFIED_RETRY,
      reason: `the pending release directory is unreadable: ${(error as Error).message}` }] };
  }
  const torn: string[] = [];
  const records = names.flatMap(name => {
    const path = join(releaseDir(journal), name);
    if (name.endsWith(".tmp")) { if (discardTemporary) unlinkSync(path); return []; }
    try {
      const record = JSON.parse(readFileSync(path, "utf8")) as PreparationRecord;
      const gap = record.operation?.kind === "publication" ? bindingGap(record) : "operation.kind";
      if (gap || path !== releasePath(journal, record.key.transactionKey)) throw new Error("torn");
      return [record];
    } catch {
      torn.push(path);
      return [];
    }
  });
  return { records, torn, unresolved: [] };
}

/** Read-only admission barrier. The predecessor's own resume owns T9 settlement. */
export function unresolvedStackPublication(repo: string, journal: Journal): string | undefined {
  const repository = trustedCommonDir(repo);
  const found = runPreparations(repository, journal.runId);
  const pending = pendingReleases(journal);
  const parked = [...found.unresolved, ...pending.unresolved][0];
  if (parked) return `${parked.reason} (${parked.paths.join(", ")}). Retry when ${parked.retry}.`;

  const events = journal.read();
  const integration = integrationRef(events);
  const lockPaths = (refs: readonly string[]) =>
    [...new Set(refs.filter((ref) => /^refs\/(heads|tickmarkr\/scratch)\//.test(ref) && !ref.split("/").includes(".."))
      .flatMap((ref) => [join(repository, `${ref}.lock`), join(repository, `${ref}~pid.lock`)]))].filter(existsSync);
  const lockRemedy = "Retry when the named locks are released or their original ownership, owner death and ref state can be proved.";
  const refRemedy = (ref: string | undefined, E: string, S: string, intent?: Intent): string => {
    if (!ref) return `Restore the journal's integration branch at regular E (${E}) or S (${S}).`;
    const state = observeRef(repo, ref);
    if (state.kind !== "regular" || (state.oid !== E && state.oid !== S)) {
      return `Restore ${ref} to regular E (${E}) or S (${S}), as appropriate for the verified ref history.`;
    }
    if (!intent || git(repo, ["check-ref-format", ref]).status !== 0) return "";
    // This is diagnostic only. Ordinary T9 recovery rechecks the checkpoint while holding the ref.
    const path = join(repository, "logs", ref);
    try {
      const breach = checkpointBreach(readFileSync(path, "utf8"), intent, state.oid === S ? "S" : "E");
      return breach ? `${breach} — ${REPAIR}.` : "";
    } catch {
      return `Integration ref history is unavailable at ${path} — ${REPAIR}.`;
    }
  };
  const preparations = [...found.records, ...pending.records];
  if (preparations.length || pending.torn.length) {
    const refs = preparations.flatMap(({ operation }) => operation.kind === "publication"
      ? [operation.integration, operation.member.ref]
      : "integration" in operation ? [operation.integration] : [operation.ref]);
    const locks = lockPaths(refs);
    const paths = [...locks, ...pending.torn, ...pending.records.map(({ key }) => releasePath(journal, key.transactionKey))];
    if (!paths.length) paths.push(join(repository, "tickmarkr-ref-preparations"));
    const preparation = preparations.find(({ operation }) => "integration" in operation);
    const operation = preparation?.operation;
    const row = events.find((entry) => entry.event === "stack-intent"
      && entry.data?.transactionKey === (preparation && baseKey(preparation.key.transactionKey)));
    const remedy = operation && "integration" in operation
      ? refRemedy(operation.integration, operation.expected, operation.proposed, row && readIntent(row)) : "";
    return [`unresolved stack publication preparation at ${paths.join(", ")}.`, locks.length ? lockRemedy : "", remedy]
      .filter(Boolean).join(" ");
  }

  for (const row of events) {
    if (row.event !== "stack-intent") continue;
    const intent = readIntent(row);
    if (intent) {
      const state = settlement(events, intent);
      if (state === "merged" || state === "abandoned" && abandonedBudgetSettled(events, intent)) continue;
    }
    const member = events.find((entry) => entry.event === "stack-join" && entry.taskId === row.taskId
      && entry.data?.joinKey === intent?.keys.joinKey)?.data.branch;
    const locks = lockPaths([...(integration ? [integration] : []), ...(typeof member === "string" ? [`refs/heads/${member}`] : [])]);
    return [`unresolved stack publication intent ${String(row.data?.transactionKey ?? "<unidentified>")}.`,
      locks.length ? `Locks: ${locks.join(", ")}. ${lockRemedy}` : "",
      intent ? refRemedy(integration, intent.keys.E, intent.keys.S, intent) : REPAIR].filter(Boolean).join(" ");
  }
}

/**
 * Closed reconciliation of every unsettled synced intent. Caller holds the run claim and approval
 * serialization. Settles every T7 preparation of the run, then takes a verify-only barrier at regular
 * E or S. Recovery never CASes. Intents are discovered from raw journal rows, independently of whether
 * their original proof can still be verified.
 */
export async function reconcileStackPublications(
  repo: string, qualification: StackRefQualification, journal: Journal,
): Promise<StackReconcileOutcome[]> {
  const runId = journal.runId;
  const found = runPreparations(qualification.repository, runId);
  const pending = pendingReleases(journal, true);
  const outcomes: StackReconcileOutcome[] = [...found.unresolved, ...pending.unresolved];
  if (outcomes.length) return outcomes;
  const parked = new Set<string>();
  const events = journal.read();
  const intents = new Map<string, JournalEvent>();
  const reused = new Set<string>();
  for (const row of events) {
    const transactionKey = row.data?.transactionKey;
    if (row.event !== "stack-intent" || typeof transactionKey !== "string") continue;
    // R293: a second intent reusing a transaction key is ambiguous — no verdict for either.
    if (intents.has(transactionKey)) reused.add(transactionKey);
    else if (row.data.runId === runId) intents.set(transactionKey, row);
  }
  // R294: a torn release never ends reconciliation. Its transaction's synced intent supersedes it; else the
  // intact T7 preparation for that transaction rewrites it below; with neither intact it parks naming both.
  const preparations = join(qualification.repository, "tickmarkr-ref-preparations");
  for (const path of pending.torn) {
    const named = (key: string) => releasePath(journal, key) === path;
    if ([...intents.keys()].some(named)) { unlinkSync(path); continue; }
    if (found.records.some(prep => prep.operation.kind === "publication" && named(prep.key.transactionKey))) continue;
    outcomes.push({ kind: "parked", transactionKey: "<unidentified>", paths: [path, preparations], retry: UNIDENTIFIED_RETRY,
      reason: "a pending release record is torn and no intact T7 preparation names its transaction" });
  }
  if (outcomes.length) return outcomes;
  const releases = new Map<string, { prep: PreparationRecord; path: string }>();
  for (const prep of pending.records) {
    const path = releasePath(journal, prep.key.transactionKey);
    if (intents.has(prep.key.transactionKey)) unlinkSync(path);
    else releases.set(prep.key.transactionKey, { prep, path });
  }
  for (const prep of found.records) {
    const transactionKey = prep.key.transactionKey;
    if (prep.operation.kind === "publication" && !intents.has(transactionKey)) {
      // R294: a surviving release is validated against the preparation and synced (file and both
      // directories) before T7 settles; a mismatched one is replaced from the intact preparation.
      const existing = releases.get(transactionKey);
      if (existing && sameRecord(existing.prep, prep)) syncRelease(journal, existing.path);
      else releases.set(transactionKey, { prep, path: writeRelease(journal, prep) });
    }
    try {
      await settleStackRefPreparation(repo, qualification, prep.key, prep.operation);
    } catch (error) {
      if (!(error instanceof StackRefParked)) throw error;
      parked.add(baseKey(transactionKey));
      outcomes.push({ kind: "parked", transactionKey, reason: error.message, paths: error.paths, retry: error.retry });
    }
  }
  const integration = integrationRef(events);
  // A pre-intent preparation settles at locked regular E; its job may publish again without new spend.
  for (const [transactionKey, { prep, path }] of releases) {
    if (parked.has(transactionKey) || prep.operation.kind !== "publication") continue;
    const operation = prep.operation;
    const keys = { runId, transactionKey, E: operation.expected, S: operation.proposed } as StackPublicationKeys;
    const key = { ...prep.key, transactionKey: `${transactionKey}.recover-release` };
    try {
      await settleRecovery(repo, qualification, key, operation.integration, keys);
      const outcome = await withStackRefRecoveryBarrier(repo, qualification, key,
        { integration: operation.integration, expected: operation.expected, proposed: operation.proposed },
        (at): StackReconcileOutcome => at === "expected" ? { kind: "released", transactionKey }
          : { kind: "refused", transactionKey, reason: "S is unexplained: no intent was synced", remedy: REPAIR });
      if (outcome.kind === "released") unlinkSync(path);
      outcomes.push(outcome);
    } catch (error) {
      if (!(error instanceof StackRefParked)) {
        outcomes.push({ kind: "refused", transactionKey, reason: (error as Error).message, remedy: REPAIR });
        continue;
      }
      outcomes.push({ kind: "parked", transactionKey, reason: error.message, paths: error.paths, retry: error.retry });
    }
  }
  for (const [transactionKey, row] of intents) {
    if (parked.has(transactionKey)) continue;
    if (reused.has(transactionKey)) {
      outcomes.push({ kind: "refused", transactionKey, reason: "a second intent reuses this transaction key", remedy: REPAIR });
      continue;
    }
    const intent = readIntent(row);
    if (!intent) {
      outcomes.push({ kind: "refused", transactionKey, reason: "the intent row is not decodable", remedy: REPAIR });
      continue;
    }
    const { keys } = intent;
    const settled = settlement(events, intent);
    if (settled === "contradictory") {
      outcomes.push({ kind: "refused", transactionKey, reason: "contradictory reconciliation rows name this transaction", remedy: REPAIR });
      continue;
    }
    if (settled === "merged") continue;
    if (!integration) {
      outcomes.push({ kind: "refused", transactionKey, reason: "the run has no integration branch", remedy: REPAIR });
      continue;
    }
    if (settled === "abandoned") {
      // R293: the disposition persisted in the abandon row settles the budget. A missing disposition, or a
      // parked one whose park never landed (a crash between the two), re-enters the locked-E barrier.
      const at = events.findIndex(entry => entry.event === "stack-leave" && entry.data.transactionKey === transactionKey);
      const disposition = events[at]!.data.rebuild;
      if (abandonedBudgetSettled(events, intent)) continue;
      const outcome = await atLockedE(repo, qualification, intent, integration, "fund", (): StackReconcileOutcome => {
        if (disposition !== "parked" && rebuildFunded(journal.read(), intent.taskId)) return { kind: "released", transactionKey };
        recordSpentClaimPark(journal, intent.taskId, transactionKey);
        return { kind: "spent-claim-park", transactionKey };
      });
      if (outcome.kind !== "released") outcomes.push(outcome);
      continue;
    }
    const anchor = observeRef(repo, integration);
    if (anchor.kind !== "regular" || (anchor.oid !== keys.E && anchor.oid !== keys.S)) {
      outcomes.push({ kind: "refused", transactionKey, reason: `integration ${integration} is ${anchor.kind === "regular" ? `at ${anchor.oid}` : anchor.kind}`,
        remedy: "restore the integration branch to regular E or S, then resume" });
      continue;
    }
    outcomes.push(anchor.oid === keys.E ? await abandonAtE(repo, qualification, journal, intent, integration)
      : await settleAtS(repo, qualification, journal, intent, integration));
  }
  return outcomes;
}

async function settleAtS(repo: string, qualification: StackRefQualification, journal: Journal, intent: Intent,
  integration: string): Promise<StackReconcileOutcome> {
  const { taskId, keys } = intent;
  const transactionKey = keys.transactionKey;
  const refuse = (reason: string): StackReconcileOutcome => ({ kind: "refused", transactionKey, reason, remedy: REPAIR });
  try {
    await settleRecovery(repo, qualification, recoveryKey(keys, "settle"), integration, keys);
    return await withStackRefRecoveryBarrier(repo, qualification, recoveryKey(keys, "settle"),
      { integration, expected: keys.E, proposed: keys.S }, (at, barrier): StackReconcileOutcome => {
        if (at !== "proposed") return refuse("the integration ref left S under the barrier");
        const breach = checkpointBreach(barrier.readHistory(), intent, "S");
        if (breach) return refuse(breach);
        const events = journal.read();
        if (events.some(row => row.event === "stack-leave" && row.data.disposition === "abandon"
          && row.data.transactionKey === transactionKey)) return refuse("the intent at S was abandoned");
        const fold = stackFoldFor(journal, events);
        const execution = fold.executions.get(keys.executionKey);
        if (!fold.intents.has(transactionKey) || !execution || execution.job.joinKey !== keys.joinKey
          || execution.job.closeKey !== keys.closeKey || execution.job.jobKey !== keys.jobKey || execution.job.rawS !== keys.S
          || (execution.outcome !== "green" && execution.outcome !== "forgiven")) {
          return refuse("the original witnessed proof is missing, altered or ambiguous");
        }
        const join = events.find(row => row.event === "stack-join" && row.taskId === taskId && row.data.joinKey === keys.joinKey);
        const taskBranch = typeof join?.data.branch === "string" ? join.data.branch : undefined;
        if (!taskBranch || !intent.completion) return refuse("the original completion payload is unavailable");
        const result = finalize(journal, intent, taskBranch, integration, repo);
        return result.kind === "published" ? { kind: "settled", transactionKey, S: keys.S }
          : refuse(result.kind === "uncertain" ? result.reason : "publication did not settle");
      });
  } catch (error) {
    if (error instanceof StackRefParked) return { kind: "parked", transactionKey, reason: error.message, paths: error.paths, retry: error.retry };
    return refuse((error as Error).message);
  }
}

/**
 * A settled (abandoned) intent whose spend cannot be re-funded records exactly one infra park; the spent
 * claim stays spent and only a new approval can fund the rebuild.
 */
export function recordSpentClaimPark(journal: Journal, taskId: string, transactionKey: string): boolean {
  const events = journal.read();
  if (!events.some(row => row.event === "stack-leave" && row.data.disposition === "abandon" && row.data.transactionKey === transactionKey)) return false;
  if (events.some(row => row.event === "task-human" && row.taskId === taskId && row.data.spentClaim === transactionKey)) return false;
  journal.append("task-human", taskId, {
    kind: "infra", cause: "stack-spent-claim", spentClaim: transactionKey,
    reason: "the abandoned publication's verification spend is consumed",
    remedy: `approve a new attempt: tickmarkr approve ${journal.runId} ${taskId}`,
  });
  return true;
}
