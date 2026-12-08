import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fingerprint } from "../../src/gates/baseline.js";
import type { TipVerifyResult } from "../../src/run/merge.js";
import type { GateEvidenceReceipt } from "../../src/run/protocol.js";
import {
  createStackProofProducer, createStackProofReader, type StackCompletion, type StackProofDecision,
  type StackProofIdentity, type StackProofJob, type StackProofOpening,
} from "../../src/run/stack-proof.js";
import { buildChain, readRawStackCommit, verifyCandidate } from "../../src/run/stack-verify.js";
import { foldStack, type StackEvent, type StackFoldInputs } from "../../src/run/stack.js";
import { EXACT_CANDIDATE_WITNESS, sha256 } from "../../src/run/verification-checkout.js";
import { makeRepo } from "../helpers/tmprepo.js";

const git = (repo: string, ...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

type EventOf<Name extends StackEvent["event"]> = Extract<StackEvent, { event: Name }>;
const byEvent = <Name extends StackEvent["event"]>(rows: StackEvent[], name: Name) =>
  rows.find((row): row is EventOf<Name> => row.event === name)!;

async function fixture(cmd = "true") {
  const repo = makeRepo({ tracked: "base" });
  const E = git(repo, "rev-parse", "HEAD");
  git(repo, "branch", "integration", E);
  git(repo, "checkout", "-qb", "member");
  writeFileSync(join(repo, "tracked"), "task\n");
  git(repo, "commit", "-qam", "task");
  const H = git(repo, "rev-parse", "HEAD");
  const taskTree = git(repo, "rev-parse", "HEAD^{tree}");
  const candidate = await buildChain(repo, { branch: "integration", expected: E, members: [{ branch: "member", gated: H, message: "candidate" }] });
  if (!candidate.ok) throw new Error(JSON.stringify(candidate));
  const S = candidate.commit;
  const { tree } = readRawStackCommit(repo, S);
  const runId = "model-run";
  const taskId = "member";
  const runDir = join(repo, ".tickmarkr", "runs", runId);
  const proofDirectory = join(runDir, "producer");
  mkdirSync(proofDirectory, { recursive: true });
  const commands = { test: cmd };
  const engineVersion = "proof-engine";
  const subject = sha256("task's canonical diff");
  const reader = createStackProofReader(proofDirectory);
  const inputs: StackFoldInputs = {
    runId, engineVersion, commands, originRunRoot: runDir,
    readRawCommit: raw => readRawStackCommit(repo, raw),
    readCompletion: reader.read,
  };

  const round = (key: string, attempt = 1, engagementKey = "engagement") => {
    const joined = { runId, attempt, engagementKey, joinKey: `join-${key}` };
    const closed = { ...joined, closeKey: `close-${key}` };
    const binding = { ...closed, jobKey: `job-${key}` };
    const executionKey = `execution-${key}`;
    const branch = "member";
    const job: StackProofJob = { ...binding, taskId, engineVersion, rawS: S };
    const row = <Name extends StackEvent["event"]>(event: Name, data: EventOf<Name>["data"]) =>
      ({ event, taskId, data }) as EventOf<Name>;
    const start = [
      row("stack-join", { ...joined, branch, subject, H, taskTree, E }),
      row("stack-close", { ...closed, cap: 1, S, tree, parents: [E, H] }),
      row("stack-job-start", { ...binding, engineVersion, commands }),
    ];
    const invoke = (opening: StackProofOpening) => row("stack-invocation", { ...binding, opening: opening as EventOf<"stack-invocation">["data"]["opening"] });
    const reserve = (invocationId: string) => row("stack-reservation", { ...binding, reservationKey: `spend-${key}`, invocationId });
    const durable = (test: Pick<TipVerifyResult, "pass" | "exitCode" | "forgiven" | "fingerprints">, receipts: GateEvidenceReceipt[]) => {
      const primary = receipts.at(-1)!;
      return row("gate-result", {
        ...binding, branch, gate: "test", commit: subject, subjectHead: H, tree: taskTree, measuredTree: tree,
        E, S, executionKey, cmd, fullSuite: true, testExecution: "executed", originRunRoot: runDir,
        ...test, nonce: primary.nonce!, evidenceReceipt: primary, evidenceReceipts: receipts,
        stdoutPath: join(runDir, primary.stdout.path), stderrPath: join(runDir, primary.stderr.path),
      });
    };
    const finish = (outcome: "green" | "forgiven" | "failed", invocationId: string) =>
      row("stack-job-complete", { ...binding, outcome, execution: { executionKey, invocationId } });
    const write = { ...binding, transactionKey: `transaction-${key}`, executionKey, E, S };
    const publish = [row("stack-intent", write), row("stack-publish", write), row("merge", { ...write, commit: S })];
    const leave = row("stack-leave", { ...joined, dispositionKey: `leave-${key}`, disposition: "park" });
    return { key, job, start, invoke, reserve, durable, finish, publish, leave, executionKey };
  };
  return { repo, runDir, proofDirectory, inputs, round, reader, E, H, S, tree, commands };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Round = ReturnType<Fixture["round"]>;

function diagnosticReceipt(proof: StackCompletion): GateEvidenceReceipt {
  const { receipt } = proof.closing;
  const artifact = (stream: string) => ({
    path: `gate-evidence/${receipt.invocationId}-${stream}.log`, availability: "expired" as const,
    sha256: sha256("retained digest"), retainedBytes: 0, droppedBytes: 0, truncated: false,
  });
  return { ...receipt, availability: "expired", redaction: { material: false }, stdout: artifact("stdout"), stderr: artifact("stderr") };
}

function sealRound(f: Fixture, round: Round, mode: "scripted" | "manifest" | "continuation" = "scripted") {
  const producer = createStackProofProducer(f.proofDirectory, round.job);
  const first = `test-${round.key}`;
  const retry = `retry-${round.key}`;
  const roles: [StackProofOpening["role"], string, number, string?][] = mode === "scripted"
    ? [["scripted", first, 0]]
    : [["discovery", first + "-listing", 0], ["first-pass", first, mode === "continuation" ? 1 : 0]];
  if (mode === "continuation") roles.push(["continuation-discovery", retry + "-listing", 0, first], ["continuation", retry, 0, first]);
  const opens = roles.map(([role, nonce, exitCode, parentNonce]) => {
    const opening: StackProofOpening = {
      gate: "test", invocationId: nonce, nonce, role, parentNonce,
      configuredCommand: f.commands.test, actualCommand: role === "scripted" ? f.commands.test : `runner ${role}`,
      witness: { id: `open-${nonce}`, policy: EXACT_CANDIDATE_WITNESS, rawS: f.S },
    };
    const ticket = producer.authorize(opening);
    producer.close(ticket, {
      invocationId: nonce, openingWitnessId: opening.witness.id, witness: { ...opening.witness, id: `closed-${nonce}` },
      completion: { outcome: "completed", confirmedStart: true, exitCode, signal: null }, quiescent: true,
      receipt: {
        invocationId: nonce, nonce, subject: { runId: round.job.runId, taskId: round.job.taskId, attempt: round.job.attempt, gate: "test", subjectCommit: f.S },
        termination: { kind: "exit", exitCode, signal: null, timedOut: false },
      },
    });
    return { opening, ticket };
  });
  const part = (invocationId: string) => ({ invocationId, sha256: sha256(invocationId) });
  const manifest: StackProofDecision["manifest"] = mode === "scripted" ? { kind: "not-required" } : {
    kind: "complete", listing: part(first + "-listing"), reports: mode === "continuation" ? [part(first), part(retry)] : [part(first)],
    ...(mode === "continuation" ? { continuationListing: part(retry + "-listing") } : {}),
    expectedFiles: roles.length / 2, completedFiles: roles.length / 2,
  };
  const proofs = opens.map(({ opening, ticket }, index) => producer.seal(ticket, opening.invocationId, {
    manifest, verdict: { kind: index === opens.length - 1 ? "green" : "observed" },
  }));
  const rows: StackEvent[] = [...round.start];
  for (const { opening } of opens) {
    rows.push(round.invoke(opening));
    if (opening.invocationId === first) rows.push(round.reserve(first));
  }
  rows.push(round.durable({ pass: true, exitCode: 0, fingerprints: [] }, proofs.map(diagnosticReceipt)),
    round.finish("green", proofs.at(-1)!.opening.invocationId));
  return { rows, proofs };
}

test("keyed joins leave or publish in journal order without reviving an older attempt", async () => {
  const f = await fixture();
  const old = f.round("old");
  const newest = f.round("new", 2);
  const delayed = f.round("delayed");
  const prior = sealRound(f, old).rows;
  const current = sealRound(f, newest).rows;
  const rows = [...prior, ...current, old.leave, ...old.publish, ...delayed.start, old.start[0]];
  const pending = foldStack(rows, f.inputs);
  expect(pending.active.get("member")).toMatchObject({ data: { joinKey: newest.job.joinKey } });
  expect([...pending.executions.keys()]).toEqual([old.executionKey, newest.executionKey]);
  expect(pending.leaves.size).toBe(0);
  expect(pending.intents.size).toBe(0);

  const left = foldStack([...rows, newest.leave, ...newest.publish, ...delayed.start], f.inputs);
  expect(left.active.size).toBe(0);
  expect([...left.leaves.values()]).toEqual([newest.leave]);
  expect(left.executions.size).toBe(2);
  expect(left.publications.size).toBe(0);

  const [intent, published, merge] = newest.publish;
  const premature = foldStack([...rows, merge, published, intent, merge], f.inputs);
  expect(premature.intents.size).toBe(1);
  expect(premature.publications.size).toBe(0);
  expect(premature.merges.size).toBe(0);
  const settled = foldStack([...rows, intent, published, merge, newest.leave, ...newest.publish, ...delayed.start], f.inputs);
  expect(settled.active.size).toBe(0);
  expect([...settled.publications.values()]).toEqual([published]);
  expect([...settled.merges.values()]).toEqual([merge]);
  expect(settled.executions.size).toBe(2);

  const nextEngagement = f.round("restart", 1, "new-engagement");
  expect(foldStack([...rows, ...nextEngagement.start, ...f.round("late", 3).start], f.inputs).active.get("member"))
    .toMatchObject({ data: { joinKey: nextEngagement.job.joinKey } });
}, 15_000);

test("equal Git commits do not make a verdict from one close settle another", async () => {
  const f = await fixture();
  const first = f.round("first");
  const second = f.round("second");
  const genuine = sealRound(f, first);
  const newRows = sealRound(f, second).rows;
  const sameJoinNewClose = newRows.slice(1).map(row => ({ ...row, data: { ...row.data, joinKey: first.job.joinKey } }));
  const newClose = sameJoinNewClose[0]!;
  expect(byEvent(genuine.rows, "stack-close").data.S).toBe(byEvent(newRows, "stack-close").data.S);
  const transplanted = genuine.rows.slice(3).map(row => ({
    ...row, data: { ...row.data, joinKey: second.job.joinKey, closeKey: second.job.closeKey, jobKey: second.job.jobKey },
  }));
  const fold = foldStack([...genuine.rows, ...second.start, ...transplanted, ...second.publish], f.inputs);
  expect([...fold.executions.keys()]).toEqual([first.executionKey]);
  expect(fold.publications.size).toBe(0);
  expect(fold.active.get("member")?.data.joinKey).toBe(second.job.joinKey);
  expect(foldStack([...genuine.rows, newClose, ...first.publish], f.inputs).intents.size).toBe(0);
  expect(foldStack([...genuine.rows, ...newRows, ...second.publish], f.inputs).merges.size).toBe(1);
}, 15_000);

test("the pure fold yields execution proof only for the matching producer-backed fold-table cases", async () => {
  const f = await fixture();
  const round = f.round("continuation");
  const { rows, proofs } = sealRound(f, round, "continuation");
  const good = foldStack(rows, f.inputs);
  expect(good.executions.get(round.executionKey)).toMatchObject({ outcome: "green", proofs: JSON.parse(JSON.stringify(proofs)) });
  expect(good.discoveries.size).toBe(2);
  expect(good.reservations.size).toBe(1);
  const unclosed = foldStack(rows.slice(0, -1), f.inputs);
  expect(unclosed.executions.size).toBe(0);
  expect(unclosed.reservations.size).toBe(1);
  expect(foldStack([null, { event: "unrelated", data: false }, ...rows, { event: "stack-close", data: {} }], f.inputs).executions.size).toBe(1);

  const denied: [string, (copy: StackEvent[]) => void][] = [
    ["wrong task", copy => { byEvent(copy, "gate-result").taskId = "other"; }],
    ["wrong task attempt", copy => { byEvent(copy, "gate-result").data.attempt++; }],
    ["wrong tree", copy => { byEvent(copy, "gate-result").data.tree = "a".repeat(40); }],
    ["wrong subject", copy => { byEvent(copy, "gate-result").data.commit = f.H; }],
    ["wrong origin", copy => { byEvent(copy, "gate-result").data.originRunRoot = join(f.runDir, "other"); }],
    ["wrong measured S", copy => { byEvent(copy, "gate-result").data.S = f.H; }],
    ["selected", copy => { byEvent(copy, "gate-result").data.selectedTests = ["one.test.js"]; }],
    ["reused", copy => { byEvent(copy, "gate-result").data.reused = true; }],
    ["cap > 1", copy => { Object.assign(byEvent(copy, "stack-close").data, { cap: 2 }); }],
    ["reversed parents", copy => { byEvent(copy, "stack-close").data.parents.reverse(); }],
    ["malformed object ID", copy => { byEvent(copy, "stack-close").data.S = "HEAD"; }],
    ["wrong matched completion", copy => { byEvent(copy, "stack-job-complete").data.execution!.invocationId = proofs[0]!.identity.invocationId; }],
    ["copy of receipt", copy => { copy.unshift(structuredClone(byEvent(copy, "gate-result"))); }],
    ["duplicate in job", copy => { copy.splice(-1, 0, structuredClone(byEvent(copy, "gate-result"))); }],
    ["copied opening witness", copy => {
      const registrations = copy.filter(row => row.event === "stack-invocation");
      registrations[1]!.data.opening.witness.id = registrations[0]!.data.opening.witness.id;
    }],
    ["altered command", copy => { byEvent(copy, "stack-invocation").data.opening.actualCommand += " --other"; }],
    ["different claim", copy => { byEvent(copy, "stack-reservation").data.invocationId = proofs[0]!.identity.invocationId; }],
    ["end before task row", copy => { copy.splice(-2, 0, copy.pop()!); }],
    ["leave before result", copy => { copy.splice(-2, 0, round.leave); }],
  ];
  for (const [name, mutate] of denied) {
    const copy = structuredClone(rows);
    mutate(copy);
    expect(foldStack(copy, f.inputs).executions.size, name).toBe(0);
  }

  const final = proofs.at(-1)!;
  const reject = (readCompletion: StackFoldInputs["readCompletion"]) =>
    expect(foldStack(rows, { ...f.inputs, readCompletion }).executions.size).toBe(0);
  reject(() => undefined);
  reject(() => final);
  function alterFinal(change: (proof: StackCompletion) => void) {
    return (identity: StackProofIdentity) => {
      const snapshot = f.reader.read(identity);
      if (snapshot?.identity.invocationId === final.identity.invocationId) change(snapshot);
      return snapshot;
    };
  }
  reject(alterFinal(proof => { proof.identity.engineVersion = "stale"; }));
  reject(alterFinal(proof => { Object.assign(proof.closing, { quiescent: false }); }));
  reject(alterFinal(proof => { proof.closing.witness.id = proof.opening.witness.id; }));
  reject(alterFinal(proof => { proof.closing.receipt.subject.subjectCommit = f.H; }));
  reject(alterFinal(proof => { proof.decision.manifest = { kind: "incomplete" }; }));
  reject(alterFinal(proof => {
    if (proof.decision.manifest.kind === "complete") proof.decision.manifest.reports[0]!.invocationId = proofs[0]!.identity.invocationId;
  }));
  expect(foldStack(rows, { ...f.inputs, readRawCommit: oid => oid === f.S
    ? { tree: f.tree, parents: [f.H, f.E] } : f.inputs.readRawCommit(oid) }).executions.size).toBe(0);

  for (const exitCode of [0, 1]) {
    const cmd = `echo 'FAIL recorded-baseline'; exit ${exitCode}`;
    const scripted = await fixture(cmd);
    const scriptRound = scripted.round("script");
    writeFileSync(join(scripted.runDir, "journal.jsonl"),
      JSON.stringify({ event: "run-start", data: { commands: scripted.commands, baseRef: scripted.E } }) + "\n");
    const verification = await verifyCandidate({
      repo: scripted.repo, runDir: scripted.runDir, proofDirectory: scripted.proofDirectory, job: scriptRound.job,
      evidence: { quotaBytes: 0 },
      baseline: { provenance: { baseRef: scripted.E, capturedAt: "2026-10-02T00:00:00Z" }, commands: {
        test: { exitCode: 1, commandIdentity: sha256(cmd), fingerprints: fingerprint("FAIL recorded-baseline") },
      } },
    });
    const outcome = exitCode ? "forgiven" : "green";
    if (!("proofs" in verification) || verification.kind !== outcome) throw new Error(JSON.stringify(verification));
    const [seal] = verification.proofs;
    const [testRow] = verification.gates;
    const invocationId = seal!.opening.invocationId;
    const script = [...scriptRound.start, scriptRound.invoke(seal!.opening), scriptRound.reserve(invocationId),
      scriptRound.durable(testRow!, testRow!.evidenceReceipts!), scriptRound.finish(outcome, invocationId), ...scriptRound.publish];
    expect(testRow!.evidenceReceipt?.availability).toBe("expired");
    expect(foldStack(script, scripted.inputs).executions.get(scriptRound.executionKey)?.outcome).toBe(outcome);
    expect(foldStack(script, scripted.inputs).merges.size).toBe(1);

    if (exitCode === 1) {
      const rewrite = structuredClone(script);
      const data = byEvent(rewrite, "gate-result").data;
      data.forgiven = false;
      data.exitCode = 0;
      data.fingerprints = [];
      data.evidenceReceipt.termination.exitCode = 0;
      data.evidenceReceipts[0]!.termination.exitCode = 0;
      byEvent(rewrite, "stack-job-complete").data.outcome = "green";
      expect(data.evidenceReceipt.stdout).toEqual(testRow!.evidenceReceipt!.stdout);
      const forged = structuredClone(seal!);
      forged.closing.completion.exitCode = 0;
      forged.closing.receipt.termination.exitCode = 0;
      forged.decision.verdict = { kind: "green" };
      data.proof = forged;
      expect(scripted.reader.verify(forged)).toBe(false);
      expect(foldStack(rewrite, scripted.inputs).executions.size).toBe(0);
      expect(foldStack(rewrite, scripted.inputs).intents.size).toBe(0);

      const file = readdirSync(scripted.proofDirectory).find(name => name.startsWith("completion-"))!;
      const path = join(scripted.proofDirectory, file);
      const original = JSON.parse(readFileSync(path, "utf8"));
      rmSync(path);
      writeFileSync(path, JSON.stringify({ ...original, completion: forged }));
      expect(foldStack(rewrite, scripted.inputs).executions.size).toBe(0);
      expect(foldStack(script, scripted.inputs).executions.size).toBe(0);
    }
  }
}, 60_000);

test("R286: one keyed abandon at locked regular E settles an intent before completion rows and keeps the spend", async () => {
  const f = await fixture();
  const first = f.round("first");
  const second = f.round("second", 2);
  const rows = [...sealRound(f, first).rows];
  const [intent, published, merge] = first.publish;
  const abandon = (over: Record<string, unknown> = {}, key = "abandon-first") => ({
    ...first.leave, data: { ...first.leave.data, dispositionKey: key, disposition: "abandon",
      transactionKey: intent.data.transactionKey, E: f.E, ...over },
  }) as StackEvent;

  const settled = foldStack([...rows, intent, abandon()], f.inputs);
  expect([...settled.abandoned.keys()]).toEqual([intent.data.transactionKey]);
  expect(settled.active.size).toBe(0);
  expect(settled.reservations.has("spend-first")).toBe(true);
  // A rebuild at equal S with its own budget can then record its own intent and publish.
  const rebuilt = foldStack([...rows, intent, abandon(), ...sealRound(f, second).rows, ...second.publish], f.inputs);
  expect(rebuilt.merges.size).toBe(1);
  expect([...rebuilt.merges.keys()]).toEqual([second.publish[0].data.transactionKey]);
  // The abandoned intent never completes afterwards.
  expect(foldStack([...rows, intent, abandon(), published, merge], f.inputs).publications.size).toBe(0);

  // Refused: plain leaves, unkeyed or other-transaction abandons, abandons off E, after completion rows, or twice.
  for (const refused of [
    first.leave,
    abandon({ transactionKey: undefined }),
    abandon({ transactionKey: "other-transaction" }),
    abandon({ E: f.S }),
    abandon({ disposition: "park" }),
  ]) {
    const fold = foldStack([...rows, intent, refused], f.inputs);
    expect(fold.abandoned.size).toBe(0);
    expect(fold.leaves.size).toBe(0);
    expect(fold.active.size).toBe(1);
  }
  const afterPublish = foldStack([...rows, intent, published, abandon()], f.inputs);
  expect(afterPublish.abandoned.size).toBe(0);
  const twice = foldStack([...rows, intent, abandon(), abandon({}, "abandon-again")], f.inputs);
  expect(twice.abandoned.size).toBe(1);
  expect([...twice.leaves.keys()]).toEqual(["abandon-first"]);
  // A keyed abandon without a recorded intent is refused too.
  expect(foldStack([...rows, abandon()], f.inputs).leaves.size).toBe(0);
}, 60_000);
