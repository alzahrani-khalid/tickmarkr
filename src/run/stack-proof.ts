import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import {
  closeSync, constants, fsyncSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { GATE_NAMES } from "../graph/schema.js";
import type { GateInvocationRole } from "./git.js";
import { GateEvidenceReceiptSchema, ShellReceiptSchema } from "./protocol.js";

const version = z.literal("tickmarkr.stack-completion/v1");
const id = z.string().min(1).refine(value => value.trim() === value && !value.includes("\0"));
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
const role = z.enum(["scripted", "discovery", "first-pass", "continuation-discovery", "continuation"] satisfies GateInvocationRole[]);
const jobIdentity = z.strictObject({
  runId: id,
  taskId: id,
  attempt: count,
  engagementKey: id,
  joinKey: id,
  closeKey: id,
  jobKey: id,
  engineVersion: id,
  rawS: oid,
});
const identity = jobIdentity.extend({ invocationId: id });
const witness = z.strictObject({ id, policy: id, rawS: oid });
const opening = z.strictObject({
  invocationId: id,
  nonce: id,
  parentNonce: id.optional(),
  gate: z.enum(GATE_NAMES),
  configuredCommand: z.string().min(1),
  actualCommand: z.string().min(1),
  role,
  witness,
});
const receiptIdentity = GateEvidenceReceiptSchema.pick({
  invocationId: true, nonce: true, subject: true, termination: true,
}).required();
const closing = z.strictObject({
  invocationId: id,
  openingWitnessId: id,
  witness,
  completion: ShellReceiptSchema.pick({ outcome: true, confirmedStart: true, exitCode: true, signal: true }).extend({
    outcome: z.literal("completed"),
    confirmedStart: z.literal(true),
    exitCode: count,
    signal: z.null(),
  }),
  quiescent: z.literal(true),
  receipt: receiptIdentity,
});
const manifest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("not-required") }),
  z.strictObject({ kind: z.literal("incomplete") }),
  z.strictObject({
    kind: z.literal("complete"),
    listing: z.strictObject({ invocationId: id, sha256: digest }),
    continuationListing: z.strictObject({ invocationId: id, sha256: digest }).optional(),
    reports: z.array(z.strictObject({ invocationId: id, sha256: digest })).min(1),
    expectedFiles: count.min(1),
    completedFiles: count.min(1),
  }),
]);
const decision = z.strictObject({
  verdict: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.enum(["observed", "green", "failed"]) }),
    z.strictObject({
      kind: z.literal("forgiven"),
      baselineSha256: digest,
      fingerprints: z.array(id).min(1),
    }),
  ]),
  manifest,
});

const completion = z.strictObject({ version, identity, opening, closing, decision });
const signedRecord = z.strictObject({ completion, signature: z.string().regex(/^[a-f0-9]{128}$/) });
const anchor = z.strictObject({ version, job: jobIdentity, publicKey: z.string().regex(/^[a-f0-9]{88}$/) });

export type StackProofJob = z.infer<typeof jobIdentity>;
export type StackProofIdentity = z.infer<typeof identity>;
export type StackProofOpening = z.infer<typeof opening>;
export type StackProofClosing = z.infer<typeof closing>;
export type StackProofDecision = z.infer<typeof decision>;
export type StackCompletion = z.infer<typeof completion>;

declare const authorization: unique symbol;
export type StackProofAuthorization = { readonly [authorization]: true };

interface Invocation {
  opening: StackProofOpening;
  ticket: StackProofAuthorization;
  closing?: StackProofClosing;
  sealed?: { payload: Buffer; record: Buffer };
}

const canonical = (value: object): Buffer => Buffer.from(JSON.stringify(value));
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

function decode<T>(schema: z.ZodType<T>, bytes: Buffer): T {
  const value = schema.parse(JSON.parse(bytes.toString("utf8")));
  // All stored schemas use ordered, strict object shapes. Require their exact serialized bytes,
  // including when a JSON parser would otherwise collapse duplicate keys or replace invalid UTF-8.
  if (typeof value !== "object" || value === null || !canonical(value).equals(bytes)) {
    throw new Error("Noncanonical stack proof");
  }
  return value;
}

function jobOf({ invocationId: _invocationId, ...job }: StackProofIdentity): StackProofJob {
  return job;
}

// Context fields are authenticated too, but changing one cannot choose another anchor or slot.
const jobSlot = (job: StackProofJob) => [job.runId, job.engagementKey, job.joinKey, job.closeKey, job.jobKey];
const anchorName = (job: StackProofJob): string => `anchor-${sha256(canonical(jobSlot(job)))}.json`;
const recordName = (key: StackProofIdentity): string =>
  `completion-${sha256(canonical([...jobSlot(key), key.invocationId]))}.json`;

function trustedDirectory(directory: string): string {
  // This is provisioned by the caller's trusted producer configuration on each host. All names
  // inside it are derived here. Keep it outside diagnostic retention and child-controlled storage.
  if (!isAbsolute(directory)) throw new Error("Stack proof directory must be an absolute trusted path");
  const path = resolve(directory);
  if (!lstatSync(path).isDirectory()) throw new Error("Stack proof directory must be a real directory");
  return path;
}

function readRegular(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Stack proof entry must be a regular file");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

/** File sync precedes atomic create-only publication. Directory sync precedes acknowledgement. */
function createImmutable(directory: string, name: string, bytes: Buffer, retry: boolean): void {
  const path = join(directory, name);
  const temp = join(directory, `.pending-${randomUUID()}`);
  const fd = openSync(temp, "wx", 0o400);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (error) {
      if (!retry || (error as NodeJS.ErrnoException).code !== "EEXIST" || !readRegular(path).equals(bytes)) throw error;
    }
  } finally {
    unlinkSync(temp);
  }
  syncDirectory(directory);
}

function checkClose(job: StackProofJob, open: StackProofOpening, close: StackProofClosing): void {
  const { receipt } = close;
  if (close.invocationId !== open.invocationId || close.openingWitnessId !== open.witness.id
    || close.witness.policy !== open.witness.policy || close.witness.rawS !== job.rawS
    || receipt.invocationId !== open.invocationId || receipt.nonce !== open.nonce
    || receipt.subject.runId !== job.runId || receipt.subject.taskId !== job.taskId
    || receipt.subject.attempt !== job.attempt || receipt.subject.gate !== open.gate
    || receipt.subject.subjectCommit !== job.rawS || receipt.termination.kind !== "exit"
    || receipt.termination.exitCode !== close.completion.exitCode
    || receipt.termination.signal !== null || receipt.termination.timedOut !== false) {
    throw new Error("Stack proof close does not match its authorized invocation");
  }
}

function checkDecision(open: StackProofOpening, close: StackProofClosing, result: StackProofDecision): void {
  const { manifest, verdict } = result;
  const passing = verdict.kind === "green" || verdict.kind === "forgiven";
  const discovery = open.role === "discovery" || open.role === "continuation-discovery";
  if ((open.role === "scripted") !== (manifest.kind === "not-required")
    || (passing && (discovery || manifest.kind === "incomplete"))
    || (verdict.kind === "green" && open.role === "scripted" && close.completion.exitCode !== 0)
    || (verdict.kind === "forgiven" && close.completion.exitCode === 0)) {
    throw new Error("Stack proof verdict does not match its completion");
  }
  if (manifest.kind === "complete") {
    const reportIds = manifest.reports.map(report => report.invocationId);
    const phaseIds = [manifest.listing.invocationId, ...reportIds];
    if (manifest.continuationListing) phaseIds.push(manifest.continuationListing.invocationId);
    if (manifest.expectedFiles !== manifest.completedFiles || new Set(phaseIds).size !== phaseIds.length
      || reportIds.length !== (manifest.continuationListing ? 2 : 1) || !phaseIds.includes(open.invocationId)
      || (passing && open.invocationId !== reportIds.at(-1))) {
      throw new Error("Stack proof manifest is incomplete or ambiguous");
    }
  }
}

function checkManifestInvocations(invocations: Map<string, Invocation>, open: StackProofOpening,
  manifest: Extract<StackProofDecision["manifest"], { kind: "complete" }>): void {
  function phase(invocationId: string, role: GateInvocationRole): NonNullable<Invocation["closing"]> {
    const entry = invocations.get(invocationId);
    if (!entry?.closing || entry.opening.role !== role || entry.opening.gate !== open.gate
      || entry.opening.configuredCommand !== open.configuredCommand) {
      throw new Error("Stack proof manifest has no matching closed invocation set");
    }
    return entry.closing;
  }
  const listing = phase(manifest.listing.invocationId, "discovery");
  const first = phase(manifest.reports[0]!.invocationId, "first-pass");
  if (listing.completion.exitCode !== 0) throw new Error("Stack proof manifest discovery failed");
  if (manifest.continuationListing) {
    const listed = phase(manifest.continuationListing.invocationId, "continuation-discovery");
    const continued = phase(manifest.reports[1]!.invocationId, "continuation");
    if (listed.completion.exitCode !== 0 || invocations.get(listed.invocationId)?.opening.parentNonce !== first.receipt.nonce
      || invocations.get(continued.invocationId)?.opening.parentNonce !== first.receipt.nonce) {
      throw new Error("Stack proof manifest continuation does not match its first pass");
    }
  }
}

/**
 * Create a fresh job's producer in the verifier parent. Retain this capability in the parent, feed
 * it live admission and close observations, and never pass it to the child or journal replay.
 * The directory must already be durable on a qualified backend. Recovery opens only the reader.
 * A restarted producer needs a fresh job identity. The private key never leaves this closure.
 */
export function createStackProofProducer(directory: string, proposedJob: StackProofJob) {
  const root = trustedDirectory(directory);
  const job = jobIdentity.parse(proposedJob);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pin = canonical(anchor.parse({
    version: version.value, job, publicKey: publicKey.export({ type: "spki", format: "der" }).toString("hex"),
  }));
  createImmutable(root, anchorName(job), pin, false);
  const invocations = new Map<string, Invocation>();

  return {
    authorize(proposed: StackProofOpening): StackProofAuthorization {
      const open = opening.parse(proposed);
      if (open.witness.rawS !== job.rawS || invocations.has(open.invocationId)) {
        throw new Error("Stack proof invocation is ineligible for authorization");
      }
      const ticket = Object.freeze({}) as StackProofAuthorization;
      invocations.set(open.invocationId, { opening: open, ticket });
      return ticket;
    },

    close(ticket: StackProofAuthorization, measured: StackProofClosing): void {
      const close = closing.parse(measured);
      const entry = invocations.get(close.invocationId);
      if (!entry || entry.ticket !== ticket || entry.closing) throw new Error("Stack proof close has no open authorization");
      checkClose(job, entry.opening, close);
      entry.closing = close;
    },

    seal(ticket: StackProofAuthorization, invocationId: string, measured: StackProofDecision): StackCompletion {
      const entry = invocations.get(invocationId);
      if (!entry || entry.ticket !== ticket || !entry.closing) throw new Error("Stack proof seal has no paired close");
      const result = decision.parse(measured);
      checkDecision(entry.opening, entry.closing, result);
      if (result.manifest.kind === "complete") checkManifestInvocations(invocations, entry.opening, result.manifest);
      const payload = completion.parse({
        version: version.value, identity: { ...job, invocationId }, opening: entry.opening, closing: entry.closing, decision: result,
      });
      if (!readRegular(join(root, anchorName(job))).equals(pin)) throw new Error("Stack proof anchor changed");
      const bytes = canonical(payload);
      if (entry.sealed && !entry.sealed.payload.equals(bytes)) throw new Error("Stack proof completion is immutable");
      entry.sealed ??= {
        payload: bytes,
        record: canonical(signedRecord.parse({
          completion: payload, signature: sign(null, bytes, privateKey).toString("hex"),
        })),
      };
      createImmutable(root, recordName(payload.identity), entry.sealed.record, true);
      return payload;
    },
  };
}

/** Resolve by exact expected identity. The reader only obtains a public anchor from trusted state. */
function readStackProof(directory: string, expected: unknown): StackCompletion | undefined {
  try {
    const key = identity.parse(expected);
    const root = trustedDirectory(directory);
    const job = jobOf(key);
    const pinned = decode(anchor, readRegular(join(root, anchorName(job))));
    if (!canonical(pinned.job).equals(canonical(job))) return undefined;
    const record = decode(signedRecord, readRegular(join(root, recordName(key))));
    const payload = record.completion;
    if (!canonical(payload.identity).equals(canonical(key)) || payload.opening.invocationId !== key.invocationId
      || payload.opening.witness.rawS !== key.rawS) return undefined;
    const publicKey = createPublicKey({ type: "spki", format: "der", key: Buffer.from(pinned.publicKey, "hex") });
    if (publicKey.asymmetricKeyType !== "ed25519"
      || !verify(null, canonical(payload), publicKey, Buffer.from(record.signature, "hex"))) return undefined;
    checkClose(job, payload.opening, payload.closing);
    checkDecision(payload.opening, payload.closing, payload.decision);
    // A producer may have died after link and before its directory sync. The file was already
    // synced at link time. Finish the directory sync before a recovering reader can expose proof.
    syncDirectory(root);
    return payload;
  } catch {
    return undefined;
  }
}

/** Bind recovery to the host's trusted producer configuration before consuming journal rows. */
export function createStackProofReader(directory: string) {
  return {
    read(expected: unknown): StackCompletion | undefined {
      return readStackProof(directory, expected);
    },
    verify(claim: unknown): boolean {
      const expected = completion.safeParse(claim);
      if (!expected.success) return false;
      const retained = readStackProof(directory, expected.data.identity);
      return retained !== undefined && canonical(retained).equals(canonical(expected.data));
    },
  };
}
