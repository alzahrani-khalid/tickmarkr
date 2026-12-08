import { createHash } from "node:crypto";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  createStackProofProducer, createStackProofReader,
  type StackProofAuthorization, type StackProofClosing, type StackProofDecision,
  type StackProofJob, type StackProofOpening,
} from "../../src/run/stack-proof.js";

const syncFault = vi.hoisted(() => ({ kind: undefined as "file" | "directory" | undefined }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    fsyncSync(fd: number) {
      const kind = fs.fstatSync(fd).isDirectory() ? "directory" : "file";
      if (syncFault.kind === kind) throw new Error(`interrupted ${kind} sync`);
      fs.fsyncSync(fd);
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  syncFault.kind = undefined;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function root() {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-stack-proof-"));
  roots.push(dir);
  return dir;
}

const job: StackProofJob = {
  runId: "run", taskId: "T2", attempt: 1, engagementKey: "engagement",
  joinKey: "join", closeKey: "close", jobKey: "job", engineVersion: "2.33.0", rawS: "a".repeat(40),
};
const open: StackProofOpening = {
  invocationId: "invocation", nonce: "nonce", gate: "test", role: "scripted",
  configuredCommand: "npm test", actualCommand: "npm test",
  witness: { id: "opening", policy: "exact-entry/v1", rawS: job.rawS },
};
const key = { ...job, invocationId: open.invocationId };
const green: StackProofDecision = { verdict: { kind: "green" }, manifest: { kind: "not-required" } };
const red: StackProofDecision = { verdict: { kind: "failed" }, manifest: { kind: "not-required" } };
const forgiven: StackProofDecision = {
  verdict: { kind: "forgiven", baselineSha256: "b".repeat(64), fingerprints: ["recorded failure"] },
  manifest: { kind: "not-required" },
};

function closeFor(admitted = open, exitCode = 0): StackProofClosing {
  return {
    invocationId: admitted.invocationId,
    openingWitnessId: admitted.witness.id,
    witness: { ...admitted.witness, id: `closed-${admitted.invocationId}` },
    completion: { outcome: "completed", confirmedStart: true, exitCode, signal: null },
    quiescent: true,
    receipt: {
      invocationId: admitted.invocationId, nonce: admitted.nonce,
      subject: { runId: job.runId, taskId: job.taskId, attempt: job.attempt, gate: admitted.gate, subjectCommit: job.rawS },
      termination: { kind: "exit", exitCode, signal: null, timedOut: false },
    },
  };
}

function entry(dir: string, prefix: "anchor" | "completion") {
  const entries = readdirSync(dir).filter(name => name.startsWith(`${prefix}-`));
  expect(entries).toHaveLength(1);
  return join(dir, entries[0]!);
}

test("only an authorized paired close yields a verifiable completion and durable immutable record across interruption and retry", () => {
  const dir = root();
  const producer = createStackProofProducer(dir, job);
  const reader = createStackProofReader(dir);
  const ticket = producer.authorize(open);
  const fabricated = {} as StackProofAuthorization;
  const measured = closeFor();

  expect(() => createStackProofProducer(dir, job)).toThrow(/EEXIST/);
  expect(() => createStackProofProducer(dir, { ...job, engineVersion: "2.34.0" })).toThrow(/EEXIST/);
  expect(() => producer.authorize(open)).toThrow(/authorization/);
  expect(() => producer.close(fabricated, measured)).toThrow(/authorization/);
  expect(() => producer.close(ticket, { ...measured, openingWitnessId: "other-opening" })).toThrow(/match/);
  expect(() => producer.close(ticket, { ...measured, quiescent: false } as unknown as StackProofClosing)).toThrow();
  expect(() => producer.seal(ticket, open.invocationId, green)).toThrow(/paired close/);
  expect(reader.read(key)).toBeUndefined();
  producer.close(ticket, measured);
  expect(() => producer.close(ticket, measured)).toThrow(/authorization/);
  expect(() => producer.seal(fabricated, open.invocationId, green)).toThrow(/paired close/);

  // Before the file sync, there's no published name. After the link, a reader must establish
  // durability itself if the producer was interrupted before syncing the directory.
  syncFault.kind = "file";
  expect(() => producer.seal(ticket, open.invocationId, green)).toThrow(/interrupted file sync/);
  expect(readdirSync(dir).filter(name => !name.startsWith("anchor-"))).toEqual([]);
  syncFault.kind = "directory";
  expect(() => producer.seal(ticket, open.invocationId, green)).toThrow(/interrupted directory sync/);
  const path = entry(dir, "completion");
  const original = readFileSync(path);
  const inode = statSync(path).ino;
  expect(reader.read(key)).toBeUndefined();
  syncFault.kind = undefined;
  const recovered = reader.read(key);
  expect(recovered?.closing).toEqual(measured);
  expect(producer.seal(ticket, open.invocationId, green)).toEqual(recovered);
  expect(() => producer.seal(ticket, open.invocationId, red)).toThrow(/immutable/);
  expect(readFileSync(path)).toEqual(original);
  expect(statSync(path).ino).toBe(inode);
});

test("journal-selected keys paths or digests cannot substitute another trust anchor or producer record and altered completion fields fail verification", () => {
  const trusted = root();
  const alternate = root();
  const producer = createStackProofProducer(trusted, job);
  const reader = createStackProofReader(trusted);
  const other = createStackProofProducer(alternate, job);
  const ticket = producer.authorize(open);
  const otherTicket = other.authorize(open);
  // Structurally plausible rewrite from baseline forgiveness to green.
  producer.close(ticket, closeFor(open, 1));
  other.close(otherTicket, closeFor());
  const genuine = producer.seal(ticket, open.invocationId, forgiven);
  const alternateClaim = other.seal(otherTicket, open.invocationId, green);
  expect(reader.verify(genuine)).toBe(true);
  expect(createStackProofReader(alternate).verify(alternateClaim)).toBe(true);
  expect(reader.verify(alternateClaim)).toBe(false);

  const alternateRecord = entry(alternate, "completion");
  const journal = {
    identity: key, publicKey: JSON.parse(readFileSync(entry(alternate, "anchor"), "utf8")).publicKey,
    path: alternateRecord, digest: createHash("sha256").update(readFileSync(alternateRecord)).digest("hex"),
  };
  expect(reader.read(journal)).toBeUndefined();
  expect(reader.read({ ...journal.identity, path: journal.path, publicKey: journal.publicKey, digest: journal.digest })).toBeUndefined();
  expect(reader.read(journal.identity)).toEqual(genuine);
  for (const field of ["runId", "taskId", "engagementKey", "joinKey", "closeKey", "jobKey", "invocationId", "engineVersion"] as const) {
    expect(reader.read({ ...key, [field]: "other" })).toBeUndefined();
  }
  expect(reader.read({ ...key, attempt: 2 })).toBeUndefined();
  expect(reader.read({ ...key, rawS: "b".repeat(40) })).toBeUndefined();

  const path = entry(trusted, "completion");
  const original = readFileSync(path);
  rmSync(path);
  copyFileSync(alternateRecord, path);
  expect(reader.read(key)).toBeUndefined();

  // Keep the authentic signature and change one sealed observation at a time.
  rmSync(path);
  for (const mutate of [
    (payload: typeof genuine) => { payload.opening.actualCommand = "npm test -- --changed"; },
    (payload: typeof genuine) => { payload.closing.witness.id = "swapped-witness"; },
    (payload: typeof genuine) => { payload.closing.completion.exitCode = 2; payload.closing.receipt.termination.exitCode = 2; },
    (payload: typeof genuine) => { payload.decision = red; },
  ]) {
    const stored = JSON.parse(original.toString("utf8"));
    mutate(stored.completion);
    writeFileSync(path, JSON.stringify(stored));
    expect(reader.read(key)).toBeUndefined();
  }
  expect(() => producer.seal(ticket, open.invocationId, forgiven)).toThrow(/EEXIST/);

  // Even a copied anchor file from another job at the expected name does not identify this job.
  writeFileSync(path, original);
  const otherJobRoot = root();
  createStackProofProducer(otherJobRoot, { ...job, jobKey: "different-job" });
  const pin = entry(trusted, "anchor");
  rmSync(pin);
  copyFileSync(entry(otherJobRoot, "anchor"), pin);
  expect(reader.read(key)).toBeUndefined();
});

test("missing producer data refuses and genuine proof remains verifiable after diagnostic-tail expiry", () => {
  const producerRoot = root();
  const artifactRoot = root();
  const diagnostics = join(artifactRoot, "gate-evidence");
  mkdirSync(diagnostics);
  writeFileSync(join(diagnostics, "invocation-stdout.log"), "diagnostic tail");
  const producer = createStackProofProducer(producerRoot, job);
  const reader = createStackProofReader(producerRoot);
  const discovery: StackProofOpening = { ...open, invocationId: "list", nonce: "list", role: "discovery", actualCommand: "vitest list" };
  const first: StackProofOpening = { ...open, role: "first-pass", actualCommand: "vitest run --reporter=retained" };
  const discoveryTicket = producer.authorize(discovery);
  const firstTicket = producer.authorize(first);
  producer.close(firstTicket, closeFor(first));
  const result: StackProofDecision = {
    verdict: { kind: "green" },
    manifest: {
      kind: "complete", listing: { invocationId: "list", sha256: "a".repeat(64) },
      reports: [{ invocationId: first.invocationId, sha256: "b".repeat(64) }], expectedFiles: 3, completedFiles: 3,
    },
  };
  expect(() => producer.seal(firstTicket, first.invocationId, result)).toThrow(/closed invocation set/);
  producer.close(discoveryTicket, closeFor(discovery));
  expect(() => producer.seal(firstTicket, first.invocationId, {
    ...result, manifest: { ...result.manifest, completedFiles: 2 },
  })).toThrow(/incomplete/);

  const proof = producer.seal(firstTicket, first.invocationId, result);
  rmSync(diagnostics, { recursive: true });
  expect(reader.verify(proof)).toBe(true);
  expect(reader.read(key)?.decision.manifest).toEqual(result.manifest);
  expect(createStackProofReader(artifactRoot).read(key)).toBeUndefined();

  const path = entry(producerRoot, "completion");
  const bytes = readFileSync(path);
  rmSync(path);
  expect(reader.read(key)).toBeUndefined();
  writeFileSync(path, bytes.subarray(0, bytes.length - 5));
  expect(reader.read(key)).toBeUndefined();
  rmSync(path);
  const copy = join(artifactRoot, "copied-record.json");
  writeFileSync(copy, bytes);
  symlinkSync(copy, path);
  expect(reader.read(key)).toBeUndefined();
  rmSync(path);
  writeFileSync(path, bytes);
  expect(reader.verify(proof)).toBe(true);
  rmSync(entry(producerRoot, "anchor"));
  expect(reader.read(key)).toBeUndefined();
  expect(() => producer.seal(firstTicket, first.invocationId, result)).toThrow(/ENOENT/);
});
