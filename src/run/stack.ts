import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { GateEvidenceReceiptSchema, type GateEvidenceReceipt } from "./protocol.js";
import type { StackCompletion, StackProofIdentity, StackProofJob, StackProofOpening } from "./stack-proof.js";
import type { RawStackCommit } from "./stack-verify.js";

const id = z.string().min(1).refine(value => value.trim() === value && !value.includes("\0"));
const command = z.string().refine(value => value.trim().length > 0 && !value.includes("\0"));
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const attempt = z.number().int().nonnegative();
const gate = z.enum(["build", "test", "lint"]);
const role = z.enum(["scripted", "discovery", "first-pass", "continuation-discovery", "continuation"]);
const witness = z.strictObject({
  id, policy: z.literal("tickmarkr.raw-tree-exact-entries/v1"), rawS: oid,
});
const opening = z.strictObject({
  invocationId: id, nonce: id, parentNonce: id.optional(), gate, role,
  configuredCommand: command, actualCommand: command, witness,
});
const commands = z.strictObject({ build: command.optional(), test: command, lint: command.optional() });
const joined = z.strictObject({ runId: id, engagementKey: id, joinKey: id, attempt });
const closed = joined.extend({ closeKey: id });
const jobBinding = closed.extend({ jobKey: id });
const publication = jobBinding.extend({ transactionKey: id, executionKey: id, E: oid, S: oid });
const joinData = joined.extend({ branch: id, subject: oid, H: oid, taskTree: oid, E: oid });
const closeData = closed.extend({ cap: z.literal(1), S: oid, tree: oid, parents: z.tuple([oid, oid]) });
const outcome = z.enum(["green", "forgiven", "failed", "unproved", "cancelled"]);
const leave = joined.extend({
  dispositionKey: id,
  disposition: z.enum(["regate", "retry", "park", "cancelled", "abandon"]),
  // R286: an abandon of a recorded intent names its transaction and the locked regular E checkpoint.
  transactionKey: id.optional(),
  E: oid.optional(),
  // R293: the budget disposition decided under the same locked-E barrier as the abandon.
  rebuild: z.enum(["funded", "parked"]).optional(),
});
const taskRow = jobBinding.loose().extend({
  gate: z.literal("test"), branch: id, commit: oid, subjectHead: oid, tree: oid,
  measuredTree: oid, E: oid, S: oid, executionKey: id, cmd: command,
  fullSuite: z.literal(true), testExecution: z.literal("executed"),
  pass: z.boolean(), forgiven: z.boolean().optional(), exitCode: attempt, fingerprints: z.array(z.string()),
  meta: z.record(z.string(), z.unknown()).optional(),
  nonce: id, spawnedCommand: command.optional(), originRunRoot: id,
  evidenceReceipt: GateEvidenceReceiptSchema,
  evidenceReceipts: z.array(GateEvidenceReceiptSchema).min(1),
});

const event = <Name extends string, Data extends z.ZodType>(name: Name, data: Data) =>
  z.looseObject({ event: z.literal(name), taskId: id, data });

export const StackEventSchema = z.discriminatedUnion("event", [
  event("stack-join", joinData),
  event("stack-close", closeData),
  event("stack-job-start", jobBinding.extend({ engineVersion: id, commands })),
  event("stack-invocation", jobBinding.extend({ opening })),
  event("stack-reservation", jobBinding.extend({ reservationKey: id, invocationId: id })),
  event("stack-job-complete", jobBinding.extend({
    outcome, execution: z.strictObject({ executionKey: id, invocationId: id }).optional(),
  })),
  event("gate-result", taskRow),
  // T9: the intent binds the locked regular-E reflog checkpoint and the original completion payload.
  event("stack-intent", publication.extend({
    checkpoint: z.strictObject({ lines: z.number().int().positive(), digest }).optional(),
    completion: z.record(z.string(), z.unknown()).optional(),
  })),
  event("stack-publish", publication),
  // T9: a stack merge names {branch: taskBranch, commit: S, from: E}.
  event("merge", publication.extend({ commit: oid, branch: id.optional(), from: oid.optional() })),
  event("stack-leave", leave),
]);

export type StackEvent = z.infer<typeof StackEventSchema>;
type EventOf<Name extends StackEvent["event"]> = Extract<StackEvent, { event: Name }>;
type TaskRow = EventOf<"gate-result">;

export interface StackFoldInputs {
  runId: string;
  engineVersion: string;
  commands: z.infer<typeof commands>;
  originRunRoot: string;
  // Both adapters are caller-owned. The journal cannot choose their Git policy or producer namespace.
  readRawCommit(oid: string): RawStackCommit | undefined;
  readCompletion(identity: StackProofIdentity): StackCompletion | undefined;
}

export interface StackExecution {
  job: StackProofJob;
  executionKey: string;
  outcome: "green" | "forgiven" | "failed";
  row: TaskRow;
  completion: EventOf<"stack-job-complete">;
  proofs: StackCompletion[];
}

export interface StackFold {
  active: Map<string, EventOf<"stack-join">>;
  reservations: Map<string, EventOf<"stack-reservation">>;
  discoveries: Map<string, StackCompletion>;
  executions: Map<string, StackExecution>;
  /** Joins whose build or lint failed on the merged commit, by a completion that still verifies. */
  commandReds: Set<string>;
  intents: Map<string, EventOf<"stack-intent">>;
  publications: Map<string, EventOf<"stack-publish">>;
  merges: Map<string, EventOf<"merge">>;
  leaves: Map<string, EventOf<"stack-leave">>;
  /** Intents settled by their one keyed abandon at locked regular E. Their spend stays recorded. */
  abandoned: Map<string, EventOf<"stack-leave">>;
}

interface Member {
  join: EventOf<"stack-join">;
  close?: EventOf<"stack-close">;
  job?: Job;
  intent?: EventOf<"stack-intent">;
}

interface Job {
  identity: StackProofJob;
  close: EventOf<"stack-close">;
  openings: StackProofOpening[];
  reservation?: EventOf<"stack-reservation">;
  row?: TaskRow;
  ambiguousRow?: boolean;
  completed?: boolean;
}

const receiptIdentity = GateEvidenceReceiptSchema.pick({
  invocationId: true, nonce: true, subject: true, termination: true,
}).required();
const manifestPart = z.strictObject({ invocationId: id, sha256: digest });
const verifiedCompletion = z.strictObject({
  version: z.literal("tickmarkr.stack-completion/v1"),
  identity: jobBinding.extend({ taskId: id, engineVersion: id, rawS: oid, invocationId: id }),
  opening,
  closing: z.strictObject({
    invocationId: id, openingWitnessId: id, witness,
    completion: z.strictObject({
      outcome: z.literal("completed"), confirmedStart: z.literal(true), exitCode: attempt, signal: z.null(),
    }),
    quiescent: z.literal(true), receipt: receiptIdentity,
  }),
  decision: z.strictObject({
    verdict: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.enum(["observed", "green", "failed"]) }),
      z.strictObject({ kind: z.literal("forgiven"), baselineSha256: digest, fingerprints: z.array(id).min(1) }),
    ]),
    manifest: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("not-required") }),
      z.strictObject({ kind: z.literal("incomplete") }),
      z.strictObject({
        kind: z.literal("complete"), listing: manifestPart, continuationListing: manifestPart.optional(),
        reports: z.array(manifestPart).min(1), expectedFiles: attempt.min(1), completedFiles: attempt.min(1),
      }),
    ]),
  }),
});

const listing = (entry: StackProofOpening) => entry.role === "discovery" || entry.role === "continuation-discovery";
const firstFullTest = (entry: StackProofOpening) =>
  entry.gate === "test" && (entry.role === "scripted" || entry.role === "first-pass");

function readProof(inputs: StackFoldInputs, job: Job, entry: StackProofOpening): StackCompletion | undefined {
  const identity = { ...job.identity, invocationId: entry.invocationId };
  try {
    const parsed = verifiedCompletion.safeParse(inputs.readCompletion(identity));
    if (!parsed.success) return undefined;
    const proof = parsed.data;
    const { closing } = proof;
    const subject = { runId: identity.runId, taskId: identity.taskId, attempt: identity.attempt,
      gate: entry.gate, subjectCommit: identity.rawS };
    const termination = { kind: "exit", exitCode: closing.completion.exitCode, signal: null, timedOut: false };
    if (!isDeepStrictEqual(proof.identity, identity) || !isDeepStrictEqual({ ...proof.opening, parentNonce: proof.opening.parentNonce }, { ...entry, parentNonce: entry.parentNonce })
      || closing.invocationId !== entry.invocationId || closing.openingWitnessId !== entry.witness.id
      || closing.witness.id === entry.witness.id || closing.witness.rawS !== identity.rawS
      || !isDeepStrictEqual(closing.receipt, { invocationId: entry.invocationId, nonce: entry.nonce, subject, termination })) return undefined;
    return proof;
  } catch {
    // Revalidation can lose access to the trusted producer store during replay.
    return undefined;
  }
}

function rawCommitMatches(inputs: StackFoldInputs, oid: string, tree: string, parents?: readonly string[]): boolean {
  try {
    const measured = inputs.readRawCommit(oid);
    return measured?.tree === tree && (parents === undefined || isDeepStrictEqual(measured.parents, parents));
  } catch {
    // Missing or unreadable objects cannot settle a close.
    return false;
  }
}

function acceptsOpening(job: Job, next: z.infer<typeof opening>, configured: StackFoldInputs["commands"]): boolean {
  const { gate, role, nonce, configuredCommand, actualCommand, parentNonce, witness } = next;
  if (next.invocationId !== nonce || !/^[a-z0-9-]+$/i.test(nonce) || witness.rawS !== job.identity.rawS
    || configured[gate] !== configuredCommand || job.row) return false;
  const order = (["build", "test", "lint"] as const).filter(name => configured[name] !== undefined);
  const previous = job.openings.at(-1);
  const at = previous ? order.indexOf(previous.gate as typeof gate) : -1;
  if (previous?.gate !== gate && order[at + 1] !== gate) return false;
  const phases = job.openings.filter(entry => entry.gate === gate);
  if (role === "scripted") return !phases.length && !parentNonce && actualCommand === configuredCommand && !nonce.endsWith("-listing");
  if (gate !== "test" || role !== ["discovery", "first-pass", "continuation-discovery", "continuation"][phases.length]) return false;
  if (phases.length === 0) return !parentNonce && nonce.endsWith("-listing");
  if (phases.length === 1) return !parentNonce && phases[0]!.nonce === nonce + "-listing";
  if (!job.reservation || parentNonce !== phases[1]!.nonce) return false;
  return phases.length === 2 ? nonce.endsWith("-listing") : phases[2]!.nonce === nonce + "-listing";
}

function receiptMatches(receipt: GateEvidenceReceipt, proof: StackCompletion): boolean {
  const { invocationId, nonce, subject, termination } = receipt;
  // Optional tails may expire. Their names and origin still belong to this invocation.
  return isDeepStrictEqual({ invocationId, nonce, subject, termination }, proof.closing.receipt)
    && receipt.stdout.path === `gate-evidence/${invocationId}-stdout.log`
    && receipt.stderr.path === `gate-evidence/${invocationId}-stderr.log`;
}

function isDiscoveryEvidence(proof: StackCompletion): boolean {
  const { manifest, verdict } = proof.decision;
  if (proof.closing.completion.exitCode !== 0 || verdict.kind !== "observed") return false;
  if (manifest.kind !== "complete") return manifest.kind === "incomplete";
  const listing = proof.opening.role === "discovery" ? manifest.listing : manifest.continuationListing;
  return manifest.expectedFiles === manifest.completedFiles && listing?.invocationId === proof.identity.invocationId;
}

function checkTestPhases(phases: StackCompletion[]): StackCompletion | undefined {
  const final = phases.at(-1);
  if (!final) return undefined;
  const manifest = final.decision.manifest;
  if (manifest.kind === "not-required") return phases.length === 1 && final.opening.role === "scripted" ? final : undefined;
  if (manifest.kind !== "complete" || manifest.expectedFiles !== manifest.completedFiles) return undefined;
  const roles = manifest.continuationListing
    ? ["discovery", "first-pass", "continuation-discovery", "continuation"]
    : ["discovery", "first-pass"];
  const order = manifest.continuationListing
    ? [manifest.listing, manifest.reports[0], manifest.continuationListing, manifest.reports[1]]
    : [manifest.listing, manifest.reports[0]];
  if (phases.length !== roles.length || manifest.reports.length !== roles.length / 2) return undefined;
  return phases.every((proof, index) => proof.opening.role === roles[index]
    && proof.identity.invocationId === order[index]?.invocationId
    && isDeepStrictEqual(proof.decision.manifest, manifest)
    && (index === roles.length - 1 || proof.decision.verdict.kind === "observed")
    && (!listing(proof.opening) || proof.closing.completion.exitCode === 0)) ? final : undefined;
}

function recoverExecution(inputs: StackFoldInputs, member: Member, job: Job,
  completion: EventOf<"stack-job-complete">): StackExecution | undefined {
  const { row, close, reservation, identity } = job;
  const { outcome, execution } = completion.data;
  const { H, taskTree } = member.join.data;
  const { S, tree, parents } = close.data;
  if (!row || job.ambiguousRow || !reservation || !execution || execution.executionKey !== row.data.executionKey
    || execution.invocationId !== row.data.evidenceReceipt.invocationId
    || outcome === "unproved" || outcome === "cancelled"
    || !rawCommitMatches(inputs, H, taskTree) || !rawCommitMatches(inputs, S, tree, parents)) return undefined;
  const proofs = job.openings.map(entry => readProof(inputs, job, entry));
  if (!proofs.every((proof): proof is StackCompletion => proof !== undefined)) return undefined;
  if (new Set(proofs.flatMap(proof => [proof.opening.witness.id, proof.closing.witness.id])).size !== proofs.length * 2) return undefined;
  const testPhases = proofs.filter(proof => proof.opening.gate === "test");
  const final = checkTestPhases(testPhases);
  const { data } = row;
  if (!final || final.identity.invocationId !== execution.invocationId
    || data.evidenceReceipts.length !== testPhases.length
    || !testPhases.every((proof, index) => receiptMatches(data.evidenceReceipts[index]!, proof))
    || !isDeepStrictEqual(data.evidenceReceipt, data.evidenceReceipts.at(-1))
    || data.nonce !== final.opening.nonce || data.exitCode !== final.closing.completion.exitCode
    || (data.spawnedCommand !== undefined && data.spawnedCommand !== final.opening.actualCommand)) return undefined;

  const testVerdict = final.decision.verdict;
  if (testVerdict.kind === "observed"
    || data.pass !== (testVerdict.kind !== "failed") || (data.forgiven ?? false) !== (testVerdict.kind === "forgiven")
    || (testVerdict.kind === "forgiven" && (!data.exitCode || !isDeepStrictEqual(data.fingerprints, testVerdict.fingerprints)))
    || (testVerdict.kind === "green" && data.exitCode !== 0)
    || (testVerdict.kind === "failed" && data.exitCode === 0)) return undefined;

  const battery = proofs.filter(proof => proof.opening.gate !== "test");
  if (battery.some(proof => proof.opening.role !== "scripted" || proof.decision.manifest.kind !== "not-required"
    || (proof.decision.verdict.kind === "green" ? proof.closing.completion.exitCode !== 0
      : proof.decision.verdict.kind !== "forgiven" || proof.closing.completion.exitCode === 0))) return undefined;
  if ((outcome === "failed") !== (testVerdict.kind === "failed")) return undefined;
  if (outcome !== "failed") {
    const optionalGates = [inputs.commands.build, inputs.commands.lint].filter(value => value !== undefined);
    const forgiven = proofs.some(proof => proof.decision.verdict.kind === "forgiven");
    if (battery.length !== optionalGates.length || (outcome === "forgiven") !== forgiven) return undefined;
  }

  return { job: identity, executionKey: execution.executionKey, outcome, row, completion, proofs };
}

function claimsReceipts(row: unknown): GateEvidenceReceipt[] {
  if (typeof row !== "object" || row === null || !("event" in row) || row.event !== "gate-result"
    || !("taskId" in row) || !("data" in row) || typeof row.data !== "object" || row.data === null) return [];
  const data = row.data as Record<string, unknown>;
  return [data.evidenceReceipt, ...(Array.isArray(data.evidenceReceipts) ? data.evidenceReceipts : [])].flatMap(value => {
    const parsed = GateEvidenceReceiptSchema.safeParse(value);
    return parsed.success && parsed.data.subject.taskId === row.taskId && parsed.data.subject.gate === data.gate
      ? [parsed.data] : [];
  });
}

function samePublication(left: z.infer<typeof publication>, right: z.infer<typeof publication>): boolean {
  return left.transactionKey === right.transactionKey && left.executionKey === right.executionKey
    && left.runId === right.runId && left.engagementKey === right.engagementKey && left.attempt === right.attempt
    && left.joinKey === right.joinKey && left.closeKey === right.closeKey && left.jobKey === right.jobKey
    && left.E === right.E && left.S === right.S;
}

// This reducer uses caller order, including rows that cannot be decoded. Keys confer authority only
// at the position where their prerequisites were active. Durable evidence survives later retirement.
export function foldStack(rows: readonly unknown[], inputs: StackFoldInputs): StackFold {
  const fold: StackFold = {
    active: new Map(), reservations: new Map(), discoveries: new Map(), executions: new Map(), commandReds: new Set(),
    intents: new Map(), publications: new Map(), merges: new Map(), leaves: new Map(), abandoned: new Map(),
  };
  const members = new Map<string, Member>();
  const attempts = new Map<string, { engagementKey: string; attempt: number }>();
  const engagements = new Set<string>();
  let engagement: string | undefined;
  const spentKeys = new Set<string>();
  const invocationKeys = new Set<string>();
  const witnessKeys = new Set<string>();
  const receiptKeys = new Set<string>();
  const executionKeys = new Set<string>();
  const closeKeys = new Set<string>();
  const jobKeys = new Set<string>();
  const joinedBranches = new Map<string, string>();
  let publishedTip: string | undefined;
  let pendingIntent: string | undefined;

  const retire = (member: Member) => {
    fold.active.delete(member.join.taskId);
  };

  for (const raw of rows) {
    let copied = false;
    const receiptTokens = new Set(claimsReceipts(raw).filter(receipt => receipt.subject.runId === inputs.runId)
      .flatMap(receipt => [receipt.invocationId, receipt.nonce ?? receipt.invocationId]));
    for (const token of receiptTokens) {
      if (receiptKeys.has(token)) copied = true;
      receiptKeys.add(token);
    }

    const parsed = StackEventSchema.safeParse(raw);
    if (!parsed.success) continue;
    const row = parsed.data;
    const { taskId, data } = row;
    if (data.runId !== inputs.runId) continue;
    if (row.event === "stack-join") {
      const proposed = row.data;
      if (members.has(proposed.joinKey) || (engagements.has(proposed.engagementKey) && engagement !== proposed.engagementKey)
        || (publishedTip !== undefined && proposed.E !== publishedTip)
        || !rawCommitMatches(inputs, proposed.H, proposed.taskTree)) continue;
      const current = fold.active.get(taskId);
      const branchOwner = joinedBranches.get(proposed.branch);
      const previous = attempts.get(taskId);
      if ((branchOwner !== undefined && branchOwner !== taskId)
        || (previous?.engagementKey === proposed.engagementKey && previous.attempt > proposed.attempt)) continue;
      if (current && members.get(current.data.joinKey)!.intent) continue;
      if (engagement !== proposed.engagementKey) {
        // A pending transaction has its own exact continuation even across a restart.
        for (const old of fold.active.values()) {
          const member = members.get(old.data.joinKey)!;
          if (!member.intent) retire(member);
        }
        engagement = proposed.engagementKey;
        engagements.add(engagement);
      }
      if (current) retire(members.get(current.data.joinKey)!);
      attempts.set(taskId, { engagementKey: proposed.engagementKey, attempt: proposed.attempt });
      joinedBranches.set(proposed.branch, taskId);
      members.set(proposed.joinKey, { join: row });
      fold.active.set(taskId, row);
      continue;
    }

    const member = members.get(data.joinKey);
    if (!member || member.join !== fold.active.get(taskId) || member.join.data.engagementKey !== data.engagementKey
      || member.join.data.attempt !== data.attempt) continue;
    const joined = member.join.data;
    if (row.event === "stack-leave") {
      const { dispositionKey, disposition, transactionKey, E } = row.data;
      if (fold.leaves.has(dispositionKey)) continue;
      const intent = member.intent;
      if (intent) {
        // R286: exactly one keyed abandon, at the intent's locked regular E, before any completion row.
        if (disposition !== "abandon" || transactionKey !== intent.data.transactionKey || E !== intent.data.E
          || fold.publications.has(intent.data.transactionKey) || fold.merges.has(intent.data.transactionKey)
          || fold.abandoned.has(intent.data.transactionKey)) continue;
        fold.abandoned.set(intent.data.transactionKey, row);
        if (pendingIntent === intent.data.transactionKey) pendingIntent = undefined;
      } else if (transactionKey !== undefined || E !== undefined) continue;
      fold.leaves.set(dispositionKey, row);
      retire(member);
      continue;
    }
    if (member.intent && row.event !== "stack-publish" && row.event !== "merge") continue;
    const closeKey = row.data.closeKey;
    if (row.event === "stack-close") {
      const { S, tree, parents } = row.data;
      if (closeKeys.has(closeKey) || parents[0] !== joined.E || parents[1] !== joined.H || joined.E === joined.H
        || [joined.E, joined.H].includes(S) || !rawCommitMatches(inputs, S, tree, parents)) continue;
      closeKeys.add(closeKey);
      member.close = row;
      member.job = undefined;
      continue;
    }
    const close = member.close;
    if (close?.data.closeKey !== closeKey) continue;
    const jobKey = row.data.jobKey;
    if (row.event === "stack-job-start") {
      if (jobKeys.has(jobKey) || row.data.engineVersion !== inputs.engineVersion
        || (["build", "test", "lint"] as const).some(gate => row.data.commands[gate] !== inputs.commands[gate])) continue;
      jobKeys.add(jobKey);
      member.job = { close, openings: [], identity: {
        runId: data.runId, taskId, attempt: data.attempt, engagementKey: data.engagementKey,
        joinKey: data.joinKey, closeKey, jobKey, engineVersion: row.data.engineVersion, rawS: close.data.S,
      } };
      continue;
    }
    const job = member.job;
    if (job?.identity.jobKey !== jobKey) continue;
    switch (row.event) {
      case "stack-invocation": {
        const next = row.data.opening;
        if (job.completed || invocationKeys.has(next.invocationId) || witnessKeys.has(next.witness.id)
          || !acceptsOpening(job, next, inputs.commands)) break;
        invocationKeys.add(next.invocationId);
        witnessKeys.add(next.witness.id);
        job.openings.push(next);
        if (listing(next)) {
          const proof = readProof(inputs, job, next);
          if (proof && isDiscoveryEvidence(proof)) fold.discoveries.set(next.invocationId, proof);
        }
        break;
      }
      case "stack-reservation": {
        const { reservationKey, invocationId } = row.data;
        const last = job.openings.at(-1);
        if (job.completed || job.reservation || spentKeys.has(reservationKey) || !last
          || invocationId !== last.invocationId || !firstFullTest(last)) break;
        spentKeys.add(reservationKey);
        job.reservation = row;
        fold.reservations.set(reservationKey, row);
        break;
      }
      case "gate-result": {
        const { data: test } = row;
        if (job.completed) break;
        if (job.row) { job.ambiguousRow = true; break; }
        if (copied || executionKeys.has(test.executionKey) || !job.reservation || test.branch !== joined.branch
          || test.commit !== joined.subject || test.subjectHead !== joined.H || test.tree !== joined.taskTree
          || test.E !== joined.E || test.S !== close.data.S || test.measuredTree !== close.data.tree
          || test.cmd !== inputs.commands.test || !isAbsolute(inputs.originRunRoot) || test.originRunRoot !== inputs.originRunRoot
          || ["selectedTests", "reused", "skipped", "replayedFromAttempt", "evidenceAbsence"].some(key => test[key] !== undefined)
          || test.cause === "infra" || test.meta?.infra === true || test.meta?.noVerdict === true
          || test.meta?.selectedTests !== undefined
          || (test.stdoutPath !== undefined && test.stdoutPath !== join(test.originRunRoot, test.evidenceReceipt.stdout.path))
          || (test.stderrPath !== undefined && test.stderrPath !== join(test.originRunRoot, test.evidenceReceipt.stderr.path))) break;
        job.row = row;
        executionKeys.add(test.executionKey);
        break;
      }
      case "stack-job-complete": {
        if (job.completed) break;
        job.completed = true;
        const execution = recoverExecution(inputs, member, job, row);
        if (execution) fold.executions.set(execution.executionKey, execution);
        else if (job.openings.some(entry => entry.gate !== "test" && readProof(inputs, job, entry)?.decision.verdict.kind === "failed")) {
          fold.commandReds.add(data.joinKey);
        }
        break;
      }
      case "stack-intent": {
        const binding = row.data;
        const execution = fold.executions.get(binding.executionKey);
        if (!execution || execution.job !== job.identity || execution.outcome === "failed"
          || pendingIntent !== undefined || fold.intents.has(binding.transactionKey) || binding.E !== joined.E || binding.S !== close.data.S
          || (publishedTip !== undefined && binding.E !== publishedTip)) break;
        member.intent = row;
        pendingIntent = binding.transactionKey;
        fold.intents.set(binding.transactionKey, row);
        break;
      }
      case "stack-publish": {
        const binding = row.data;
        if (!member.intent || !samePublication(member.intent.data, binding) || fold.publications.has(binding.transactionKey)
          || (publishedTip !== undefined && binding.E !== publishedTip)) break;
        fold.publications.set(binding.transactionKey, row);
        publishedTip = binding.S;
        break;
      }
      case "merge": {
        const binding = row.data;
        const published = fold.publications.get(binding.transactionKey);
        if (!published || !samePublication(published.data, binding) || binding.commit !== binding.S
          || (binding.from !== undefined && binding.from !== binding.E)
          || (binding.branch !== undefined && binding.branch !== joined.branch)) break;
        fold.merges.set(binding.transactionKey, row);
        pendingIntent = undefined;
        retire(member);
        break;
      }
    }
  }
  return fold;
}
