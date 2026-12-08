import * as childProcesses from "node:child_process";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { resetCalmWindowForTests, setCalmWindowForTests } from "../../src/gates/baseline.js";
import { shq } from "../../src/adapters/types.js";
import { settleCandidateRound, candidateRetryDisposition } from "../../src/run/candidate-round.js";
import { Journal } from "../../src/run/journal.js";
import { readAccountingJournal } from "../../src/run/recovery.js";
import { buildChain, readRawStackCommit, type CandidateVerification } from "../../src/run/stack-verify.js";
import { makeRepo } from "../helpers/tmprepo.js";

vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>() }));

afterEach(resetCalmWindowForTests);

async function fixture(command: (trace: string) => string, build?: string, files = {}) {
  const repo = makeRepo({ tracked: "base\n", ...files });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const E = git("rev-parse", "HEAD");
  git("branch", "integration");
  git("checkout", "-qb", "task");
  writeFileSync(join(repo, "tracked"), "task\n");
  git("commit", "-qam", "task");
  const H = git("rev-parse", "HEAD");
  const taskTree = git("rev-parse", "HEAD^{tree}");
  const built = await buildChain(repo, { branch: "integration", expected: E, members: [{ branch: "task", gated: H, message: "candidate" }] });
  if (!built.ok) throw new Error(JSON.stringify(built));
  const { commit: S } = built;
  const journal = Journal.create(repo, "run-20261206-000000-0000000000000001");
  const trace = join(journal.dir, "trace");
  const runId = journal.runId;
  const keys = { runId, engagementKey: "run-1", joinKey: "join", attempt: 1 };
  const subject = "a".repeat(64);
  journal.append("run-start", undefined, { branch: "integration", baseRef: E, engagementKey: keys.engagementKey,
    commands: { build, test: command(shq(trace)) } });
  journal.append("task-dispatch", "T1", { attempt: 1 });
  journal.append("stack-join", "T1", { ...keys, branch: "task", H, E, taskTree, subject });
  journal.append("stack-close", "T1", { ...keys, closeKey: "close", cap: 1, S, tree: readRawStackCommit(repo, S).tree, parents: [E, H] });
  return { trace, journal, path: join(journal.dir, "journal.jsonl"), options: {
    repo, journal, subject, control: { kind: "full-test-deferred" as const, gatedHead: H, roundTree: taskTree },
    job: { ...keys, taskId: "T1", closeKey: "close", rawS: S, engineVersion: "candidate-test" },
  } };
}

test("candidate job-start and registration stages or cuts before spawn, after durable reservation and before witnessed completion preserve the correct one-execution budget. Missing or altered producer proof exposes no recovered verdict", async () => {
  const before = await fixture(trace => `echo test >> ${trace}`, "true");
  const cut = await settleCandidateRound({ ...before.options, afterAuthorize(invocation) {
    if (invocation.gate === "build") throw new Error("cut before build spawn");
  } });
  expect(cut.kind).toBe("unproved");
  expect(before.journal.read().map(row => row.event)).toContain("stack-job-start");
  expect(before.journal.read().map(row => row.event)).toContain("stack-invocation");
  expect(before.journal.read().map(row => row.event)).not.toContain("stack-reservation");
  expect((await settleCandidateRound(before.options)).kind).toBe("green");
  expect(readFileSync(before.trace, "utf8")).toBe("test\n");

  const reserved = await fixture(trace => `echo test >> ${trace}`);
  await settleCandidateRound({ ...reserved.options, afterAuthorize() {
    expect(reserved.journal.read().filter(row => row.event === "stack-reservation")).toHaveLength(1);
    throw new Error("cut after reserve");
  } });
  expect((await settleCandidateRound(reserved.options)).kind).toBe("unproved");
  expect(existsSync(reserved.trace)).toBe(false);

  const sealed = await fixture(trace => `echo test >> ${trace}`);
  await settleCandidateRound({ ...sealed.options, beforeResult() { throw new Error("cut before witnessed completion"); } });
  expect((await settleCandidateRound(sealed.options)).kind).toBe("unproved");
  expect(readFileSync(sealed.trace, "utf8")).toBe("test\n");
  expect(sealed.journal.read().some(row => row.event === "gate-result")).toBe(false);

  const split = await fixture(trace => `echo test >> ${trace}`);
  const append = split.journal.append.bind(split.journal);
  const cutPair = vi.spyOn(split.journal, "append").mockImplementation((...args) => {
    if (args[0] === "stack-job-complete") throw new Error("cut after result body");
    append(...args);
  });
  try { expect((await settleCandidateRound(split.options)).kind).toBe("unproved"); }
  finally { cutPair.mockRestore(); }
  expect(split.journal.read().some(row => row.event === "gate-result")).toBe(false);
  expect(split.journal.read().filter(row => row.event === "stack-reservation")).toHaveLength(1);
  expect((await settleCandidateRound(split.options)).kind).toBe("unproved");
  expect(readFileSync(split.trace, "utf8")).toBe("test\n");

  const closed = await fixture(trace => `echo test >> ${trace}`);
  expect((await settleCandidateRound(closed.options)).kind).toBe("green");
  const dir = join(closed.journal.dir, "proof");
  const record = readdirSync(dir).map(file => join(dir, file)).find(file => readFileSync(file, "utf8").includes('"signature"'))!;
  chmodSync(record, 0o600);
  writeFileSync(record, readFileSync(record, "utf8").replace(/"signature":"./, '"signature":"z'));
  const recovered = readAccountingJournal(closed.path);
  expect(recovered.ok && recovered.candidate?.executions.size).toBe(0);
  expect((await settleCandidateRound(closed.options)).kind).toBe("unproved");
  expect(readFileSync(closed.trace, "utf8")).toBe("test\n");
}, 60_000);

test("the candidate retry decision matches R1 through R3 including D-873 recovery under a fresh job key and terminal cancellation", async () => {
  const row = { gate: "test", cmd: "test", pass: false, exitCode: 1, fingerprints: [], details: "AssertionError" };
  const cell = (kind: "unproved" | "failed" | "cancelled", fields: Partial<CandidateVerification> = {}): CandidateVerification =>
    ({ kind, gates: [row], details: row.details, ...fields } as CandidateVerification);
  expect(candidateRetryDisposition(cell("unproved", { retryable: true }))).toBe("runner-infra");
  expect(candidateRetryDisposition(cell("failed"))).toBeUndefined();
  expect(candidateRetryDisposition(cell("cancelled", { retryable: true }))).toBeUndefined();
  expect(candidateRetryDisposition(cell("unproved", { retryable: true, continued: true }))).toBeUndefined();

  setCalmWindowForTests({ loadProvider: () => 0 });
  const f = await fixture(trace => `TRACE=${trace} node ./vitest.mjs run`, undefined, {
    "vitest.mjs": `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const file = "tests/slow.test.js";
if (process.argv.includes("list")) {
  console.log(JSON.stringify([{ file }]));
} else {
  const trace = process.env.TRACE;
  const red = !existsSync(trace);
  appendFileSync(trace, red ? "first\\n" : "second\\n");
  const diagnostic = '[vitest-worker]: Timeout calling "onTaskUpdate"';
  const exitCode = red ? 1 : 0;
  writeFileSync(process.env.TICKMARKR_TEST_REPORT, JSON.stringify({
    nonce: process.env.TICKMARKR_TEST_NONCE, requested: [file], started: { [file]: 1 },
    completed: { [file]: { at: 2, status: red ? "failed" : "passed",
      tests: { passed: red ? 0 : 1, failed: red ? 1 : 0, skipped: 0 },
      ...(red ? { failures: ["FAIL tests/slow.test.js > slow: Test timed out in 50ms"] } : {}) } },
    certificate: { at: 3, exitCode, errors: red ? 1 : 0, diagnostics: red ? [diagnostic] : [] },
  }));
  process.exitCode = exitCode;
}
`,
  });
  const result = await settleCandidateRound(f.options);
  expect(result.kind, JSON.stringify(result)).toBe("green");
  expect(readFileSync(f.trace, "utf8")).toBe("first\nsecond\n");
  const rows = f.journal.read();
  const reservations = rows.filter(row => row.event === "stack-reservation");
  expect(new Set(reservations.map(row => row.data.jobKey)).size).toBe(2);
  expect(rows.filter(row => row.event === "gate-result")).toHaveLength(1);
  expect(rows.find(row => row.event === "candidate-job-observed")?.data.reason).toBe("timeout-shaped");
  const proofDirectory = join(f.journal.dir, "proof");
  const completions = readdirSync(proofDirectory).filter(name => name.startsWith("completion-"));
  expect(completions.length).toBeGreaterThan(0);
  expect(completions.map(name => JSON.parse(readFileSync(join(proofDirectory, name), "utf8")).completion.identity.jobKey))
    .toEqual(completions.map(() => reservations[1]!.data.jobKey));

  const cancelled = await fixture(trace => `echo test >> ${trace}`);
  const controller = new AbortController();
  expect((await settleCandidateRound({ ...cancelled.options, signal: controller.signal,
    afterAuthorize() { controller.abort("cancelled before spawn"); } })).kind).toBe("cancelled");
  expect(cancelled.journal.read().filter(row => row.event === "stack-reservation")).toHaveLength(1);
  expect(existsSync(cancelled.trace)).toBe(false);
}, 60_000);

test("a candidate abort after an asynchronous authorization records one reservation and never spawns the verifier", async () => {
  const cancelled = await fixture(trace => `echo test >> ${trace}`);
  const controller = new AbortController();
  const replies: unknown[] = [];
  const spawn = childProcesses.spawn;
  // Observe the real IPC reply: a fast SIGTERM can hide a wrongly granted spawn from the trace file.
  const observeSpawn = vi.spyOn(childProcesses, "spawn").mockImplementation((...args) => {
    const child = spawn(...args);
    if (child.channel) {
      const send = child.send.bind(child);
      vi.spyOn(child, "send").mockImplementation((...message) => {
        replies.push(message[0]);
        return send(...message);
      });
    }
    return child;
  });
  try {
    const result = await settleCandidateRound({ ...cancelled.options, signal: controller.signal,
      async afterAuthorize() {
        await new Promise<void>(resolve => setImmediate(resolve));
        controller.abort("cancelled after authorization");
      },
    });
    expect(result.kind).toBe("cancelled");
    expect(cancelled.journal.read().filter(row => row.event === "stack-reservation")).toHaveLength(1);
    expect(existsSync(cancelled.trace)).toBe(false);
    expect(replies).not.toContainEqual(expect.objectContaining({ type: "witness-response", witness: expect.any(String) }));
  } finally {
    observeSpawn.mockRestore();
  }
}, 60_000);
