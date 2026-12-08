import { randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { stateDirName } from "../graph/graph.js";
import { journalPublicationMetadata, readJournalSnapshot, type Journal, type JournalEvent } from "./journal.js";
import { ownsApprovalSerialization } from "./lock.js";
import { StackEventSchema } from "./stack.js";
import {
  settleStackRefPreparation, StackRefParked, withPreparedStackRefs,
  type StackRefQualification, type StackRefTransactionKey,
} from "./stack-ref-transaction.js";
import {
  moveStackRef, ownedScratchMove, readRawStackCommit, readStackRef, stackScratchRef,
  type StackRefExpectation, type StackRefHooks, type StackRefResult,
} from "./stack-verify.js";

const joinSchema = StackEventSchema.options[0];
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const bindingSchema = z.strictObject({
  version: z.literal(1),
  repository: z.string(),
  taskId: joinSchema.shape.taskId,
  join: joinSchema.shape.data,
  transactionKey: z.uuid(),
  expected: oid.nullable(),
  rawS: oid,
  tree: oid,
  recoveryAt: z.enum(["expected", "proposed"]).optional(),
});

type Binding = z.infer<typeof bindingSchema>;
export type StackScratchCandidate = Pick<Binding, "taskId" | "rawS" | "tree"> & {
  join: Omit<Binding["join"], "runId" | "joinKey">;
};
export interface StackScratchContext {
  repo: string;
  qualification: StackRefQualification;
  journal: Journal;
}
export interface StackScratchHooks extends StackRefHooks {
  /** The predecessor is settled, and the successor has no durable join yet. */
  beforeJoin?(expected: StackRefExpectation): void | Promise<void>;
}

const active = new Set<string>();
const expectation = (oid: string | null): StackRefExpectation =>
  oid === null ? { kind: "missing" } : { kind: "regular", commit: oid };

function transactionKey(binding: Binding): StackRefTransactionKey {
  const { runId, joinKey, attempt } = binding.join;
  return { runId, attemptKey: `${joinKey}@${attempt}`, transactionKey: binding.transactionKey };
}

function sync(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

function saveBinding(path: string, binding: Binding): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(binding), { flag: "wx", mode: 0o600 });
    sync(temporary);
    renameSync(temporary, path);
    sync(dirname(path));
  } finally { rmSync(temporary, { force: true }); }
}

function loadBinding(path: string): Binding | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`invalid scratch binding at ${path}`);
    return bindingSchema.parse(JSON.parse(readFileSync(fd, "utf8")));
  } finally { closeSync(fd); }
}

function validateCandidate(repo: string, binding: Binding): void {
  const { rawS, tree, join: { E, H, taskTree } } = binding;
  const raw = readRawStackCommit(repo, rawS);
  readRawStackCommit(repo, E);
  if (E === H || rawS === E || rawS === H || raw.tree !== tree || !isDeepStrictEqual(raw.parents, [E, H])
    || readRawStackCommit(repo, H).tree !== taskTree) {
    throw new Error("scratch candidate disagrees with its raw tree and ordered join parents");
  }
}

function park(context: StackScratchContext, reason: string, records: string[] = []): never {
  const lock = join(context.qualification.repository, stackScratchRef(context.journal.runId) + ".lock");
  throw new StackRefParked([lock, ...records], reason, "the named lock is safely released and the durable scratch binding and exact ref state can be verified");
}

async function serialized<T>(context: StackScratchContext, operation: (path: string) => Promise<T>): Promise<T> {
  const { repo, journal } = context;
  const dir = realpathSync(journal.dir);
  if (dir !== join(realpathSync(repo), stateDirName(repo), "runs", journal.runId)) {
    throw new Error("scratch setup requires the journal from the claimed checkout");
  }
  if (!ownsApprovalSerialization(repo, journal.runId)) throw new Error("scratch setup requires approval serialization");
  const refPath = join(context.qualification.repository, stackScratchRef(journal.runId));
  if (active.has(refPath)) park(context, "scratch setup is already in progress");
  active.add(refPath);
  try { return await operation(join(dir, "scratch-setup.json")); }
  finally { active.delete(refPath); }
}

function exactJoin(rows: readonly JournalEvent[], binding: Binding): boolean {
  const joins = rows.filter(row => row.event === "stack-join" && row.data.joinKey === binding.join.joinKey);
  return joins.length === 1 && joins[0]!.taskId === binding.taskId && isDeepStrictEqual(joins[0]!.data, binding.join);
}

function finishSetupPublication(context: StackScratchContext, binding: Binding, path: string): void {
  const { journal } = context;
  const journalPath = join(journal.dir, "journal.jsonl");
  const metadata = journalPublicationMetadata(journalPath);
  if (!metadata) return;
  try {
    const { rows } = JSON.parse(metadata.toString()) as { rows?: string[] };
    if (rows?.length === 1) {
      const row = JSON.parse(rows[0]!) as JournalEvent;
      if (exactJoin([row], binding) || (row.event === "stack-leave" && row.taskId === binding.taskId
        && row.data.joinKey === binding.join.joinKey && row.data.dispositionKey === binding.transactionKey
        && row.data.disposition === "retry")) {
        journal.recoverPublications();
        return;
      }
    }
  } catch (error) {
    park(context, `scratch journal publication could not be recovered: ${String(error)}`, [journalPath, path]);
  }
  park(context, "journal has a pending publication outside this scratch setup", [journalPath]);
}

function retire(context: StackScratchContext, binding: Binding, path: string, at: "expected" | "proposed"): void {
  const { journal, repo } = context;
  finishSetupPublication(context, binding, path);
  const snapshot = readJournalSnapshot(join(journal.dir, "journal.jsonl"));
  if (snapshot.unreadableLines.length || snapshot.pendingLine !== undefined) park(context, "scratch join journal is unreadable", [path]);
  const rows = snapshot.events.filter(row => row.data.joinKey === binding.join.joinKey);
  // The binding is installed just before the join append, so a crash can leave it unjoined.
  if (!rows.length && at === "expected") return;
  if (!exactJoin(rows, binding)) {
    park(context, "scratch setup has no exact durable join", [path]);
  }
  validateCandidate(repo, binding);
  const { runId, engagementKey, attempt, joinKey } = binding.join;
  const terminal = rows.filter(row => row.event === "stack-leave" || row.event === "merge");
  if (terminal.length === 1) {
    const parsed = StackEventSchema.safeParse(terminal[0]);
    if (parsed.success && parsed.data.taskId === binding.taskId && parsed.data.data.runId === runId
      && parsed.data.data.attempt === attempt && parsed.data.data.engagementKey === engagementKey
      && (parsed.data.event !== "merge" || (parsed.data.data.E === binding.join.E && parsed.data.data.S === binding.rawS))) return;
  }
  if (terminal.length || rows.some(row => row.event === "stack-job-start" || row.event === "stack-intent")) {
    park(context, "scratch setup has unresolved stack work", [path]);
  }
  journal.append("stack-leave", binding.taskId, {
    runId, engagementKey, attempt, joinKey, dispositionKey: binding.transactionKey, disposition: "retry",
  });
}

async function reconcile(context: StackScratchContext, path: string): Promise<StackRefExpectation> {
  const { repo, qualification, journal } = context;
  let binding: Binding | undefined;
  try { binding = loadBinding(path); }
  catch (error) { return park(context, `scratch setup binding is unreadable: ${String(error)}`, [path]); }
  if (!binding) {
    const ref = stackScratchRef(journal.runId);
    const primary = join(qualification.repository, ref);
    const busy = [`${primary}.lock`, `${primary}~pid.lock`].filter(lock => lstatSync(lock, { throwIfNoEntry: false }));
    if (busy.length) {
      throw new StackRefParked(busy, "scratch ref lock has no keyed setup", "the named locks are safely released and the scratch ref is verified absent");
    }
    if (readStackRef(repo, ref).kind !== "missing") park(context, "existing scratch ref has no keyed setup", [path]);
    return expectation(null);
  }
  if (binding.repository !== qualification.repository || binding.join.runId !== journal.runId) {
    park(context, "scratch setup belongs to a different repository or run", [path]);
  }

  const key = transactionKey(binding);
  const recovery = { ...key, transactionKey: `${key.transactionKey}.recover-scratch` };
  const move = ownedScratchMove(journal.runId, expectation(binding.expected), binding.rawS);
  let at = binding.recoveryAt;
  if (!at) {
    await settleStackRefPreparation(repo, qualification, key, move);
    const state = readStackRef(repo, move.ref);
    if (state.kind !== "missing" && state.kind !== "regular") park(context, "scratch ref is symbolic or unreadable", [path]);
    const current = state.kind === "regular" ? state.commit : null;
    if (current === move.expected) at = "expected";
    else if (current === move.proposed) at = "proposed";
    else park(context, "scratch ref no longer matches its keyed old state or proposed commit", [path]);
    // A crash in the verify-only barrier must settle that exact preparation on the next resume.
    binding = { ...binding, recoveryAt: at };
    saveBinding(path, binding);
  }

  const verify = { ...move, kind: "scratch-verify", at } as const;
  await settleStackRefPreparation(repo, qualification, recovery, verify);
  await withPreparedStackRefs(repo, qualification, recovery, verify, () => {
    retire(context, binding, path, at);
    return "abort";
  });
  return expectation(at === "proposed" ? move.proposed : move.expected);
}

/** Caller holds the repository run claim and approval serialization, including across restart recovery. */
export function reconcileStackScratch(context: StackScratchContext): Promise<StackRefExpectation> {
  return serialized(context, path => reconcile(context, path));
}

/** Reconcile first, then admit one fresh join and its owned ref move. The caller owns subsequent close and job admission. */
export function prepareStackScratch(context: StackScratchContext, candidate: StackScratchCandidate, hooks: StackScratchHooks = {}):
  Promise<{ joinKey: string; transactionKey: string; expected: StackRefExpectation; result: StackRefResult }> {
  candidate = structuredClone(candidate);
  const { repo, qualification, journal } = context;
  return serialized(context, async path => {
    const expected = await reconcile(context, path);
    await hooks.beforeJoin?.(structuredClone(expected));

    const binding = bindingSchema.parse({
      ...candidate, version: 1, repository: qualification.repository,
      join: { ...candidate.join, runId: journal.runId, joinKey: randomUUID() },
      transactionKey: randomUUID(), expected: expected.kind === "regular" ? expected.commit : null,
    });
    validateCandidate(repo, binding);
    const key = transactionKey(binding);
    const result = await moveStackRef(repo, qualification, key, { kind: "scratch", expected, rawS: binding.rawS }, {
      async beforePrepare(preparation) {
        if (journal.hasPendingPublication()) park(context, "settle the pending journal publication before scratch setup", [journal.dir]);
        saveBinding(path, binding);
        journal.append("stack-join", binding.taskId, binding.join);
        if (!exactJoin(journal.read(), binding)) park(context, "scratch move requires its exact durable join", [path]);
        await hooks.beforePrepare?.(preparation);
      },
      prepared: hooks.prepared,
      afterCommit: hooks.afterCommit,
    });
    return { joinKey: binding.join.joinKey, transactionKey: key.transactionKey, expected, result };
  });
}
