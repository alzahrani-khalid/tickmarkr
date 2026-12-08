import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { graphDefinitionHash, loadGraph } from "../../../src/graph/graph.js";
import { FakeAdapter } from "../../../src/adapters/fake.js";
import { status } from "../../../src/cli/commands/status.js";
import { wait } from "../../../src/cli/commands/wait.js";
import { readRunBoard } from "../../../src/board/read.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { integrationAnchor, outstandingApprovals, reconcileStackBeforeAnchor, runDaemon } from "../../../src/run/daemon.js";
import { Journal, pendingApprovalActions, physicalLine, readJournalSnapshot, readJournalStrict } from "../../../src/run/journal.js";
import { acquireApprovalSerialization, acquireRunLock, releaseRunLock } from "../../../src/run/lock.js";
import { createStackProofProducer, type StackProofOpening } from "../../../src/run/stack-proof.js";
import {
  publicationMarker, publishStack, reconcileStackPublications, refTransactionKey, requirePublished, StackPublicationError, stackFoldFor,
  type StackPublicationKeys, type StackPublishTarget, type StackReconcileOutcome,
} from "../../../src/run/stack-publish.js";
import {
  qualifyStackRefBackend, settleStackRefPreparation, type StackRefQualification,
} from "../../../src/run/stack-ref-transaction.js";
import { EXACT_CANDIDATE_WITNESS, sha256 } from "../../../src/run/verification-checkout.js";
import { setupRepo, T } from "../../helpers/tmprepo.js";

const pause = vi.hoisted(() => ({
  publicationCut: undefined as { path: string; keep: (bytes: Buffer) => number; event?: string } | undefined,
  /** The process "dies" right after this row lands: no later journal write reaches `path`. */
  dieAfter: undefined as { path: string; event: string; taskId?: string } | undefined,
  dead: undefined as string | undefined,
  /** When set, every path whose descriptor is fsynced, in order. */
  synced: undefined as string[] | undefined,
  /** The process dies at the fsync of this path, before it reaches the disk. */
  dieAtSync: undefined as string | undefined,
  /** Runs once when the daemon reads the integration ref for its anchor, i.e. after pre-anchor reconciliation. */
  atAnchor: undefined as (() => void) | undefined,
  /**
   * A crash inside the production projection write: the real saveGraph's temporary-file write is torn at the
   * fs seam, and the process is dead, so neither its rename nor its cleanup nor any later journal write lands.
   */
  projectionCut: undefined as { journal: string; keep: (bytes: Buffer) => number } | undefined,
}));
// tests/setup.ts loads graph.ts before this file's node:fs mock exists, so the cached module writes through the real
// fs. A fresh evaluation of the SAME production saveGraph binds the mocked fs; every caller uses it unchanged.
vi.mock("../../../src/graph/graph.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/graph/graph.js")>();
  const fresh = await import("../../../src/graph/graph.js?production-write-seam") as typeof actual;
  return { ...actual, saveGraph: fresh.saveGraph };
});
vi.mock("../../../src/run/merge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/run/merge.js")>();
  const readIntegrationRef: typeof actual.readIntegrationRef = (...args) => {
    const hook = pause.atAnchor;
    pause.atAnchor = undefined;
    hook?.();
    return actual.readIntegrationRef(...args);
  };
  return { ...actual, readIntegrationRef };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const appendFileSync: typeof actual.appendFileSync = (path, body, options) => {
    if (pause.dead && String(path) === pause.dead) throw new Error("process died at the projection boundary");
    if (pause.dieAfter && String(path) === pause.dieAfter.path && String(body).includes(`"event":"${pause.dieAfter.event}"`)
      && (pause.dieAfter.taskId === undefined || String(body).includes(`"taskId":"${pause.dieAfter.taskId}"`))) {
      const result = actual.appendFileSync(path, body, options);
      pause.dead = pause.dieAfter.path;
      pause.dieAfter = undefined;
      return result;
    }
    const cut = pause.publicationCut;
    const bytes = Buffer.from(body as string);
    // Every publication row, task-done included, is a staged family: its cut is a staged torn append.
    if (!cut || path !== cut.path || cut.event === "projection" || !actual.existsSync(`${path}.append.stage`)
      || (cut.event !== undefined && !bytes.toString().includes(`"event":"${cut.event}"`))) {
      return actual.appendFileSync(path, body, options);
    }
    pause.publicationCut = undefined;
    actual.appendFileSync(path, bytes.subarray(0, cut.keep(bytes)), options);
    throw new Error("publication cut");
  };
  const projectionTmp = (path: unknown) => String(path).endsWith(`graph.json.${process.pid}.tmp`);
  const writeFileSync: typeof actual.writeFileSync = (path, body, options) => {
    const cut = pause.projectionCut;
    if (!cut || !projectionTmp(path)) return actual.writeFileSync(path, body, options);
    pause.projectionCut = undefined;
    const bytes = Buffer.from(body as string);
    actual.writeFileSync(path, bytes.subarray(0, cut.keep(bytes)), options);
    pause.dead = cut.journal;
    throw new Error("process died inside the projection write");
  };
  const rmSync: typeof actual.rmSync = (path, options) => {
    if (pause.dead && projectionTmp(path)) throw new Error("process died before the projection cleanup");
    return actual.rmSync(path, options);
  };
  const renameSync: typeof actual.renameSync = (from, to) => {
    if (pause.dead && projectionTmp(from)) throw new Error("process died before the projection rename");
    return actual.renameSync(from, to);
  };
  const opened = new Map<number, string>();
  const openSync = ((path: string, ...rest: unknown[]) => {
    const fd = (actual.openSync as (...args: unknown[]) => number)(path, ...rest);
    opened.set(fd, String(path));
    return fd;
  }) as typeof actual.openSync;
  const fsyncSync: typeof actual.fsyncSync = (fd) => {
    pause.synced?.push(opened.get(fd) ?? `<fd ${fd}>`);
    if (pause.dieAtSync !== undefined && opened.get(fd) === pause.dieAtSync) {
      pause.dieAtSync = undefined;
      throw new Error("process died before the last directory sync");
    }
    return actual.fsyncSync(fd);
  };
  const overrides = { appendFileSync, writeFileSync, rmSync, renameSync, openSync, fsyncSync };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const TASK = "T2";
const CMD = "test \"$(git rev-parse HEAD)\" = \"$WITNESS_S\"";
type Cut = "empty" | "prefix" | "json";
const keep = (cut: Cut) => (bytes: Buffer) => cut === "empty" ? 0 : cut === "prefix" ? 24 : bytes.length - 1;

interface World {
  repo: string;
  fake: FakeAdapter;
  runId: string;
  journal: Journal;
  path: string;
  qualification: StackRefQualification;
  branch: string;
  E: string;
  H: string;
  S: string;
  tree: string;
  integration: string;
  git(...args: string[]): string;
  /** Append a complete green round (dispatch … job-complete) whose configured command really runs. */
  round(key: string, attempt?: number, dispatched?: boolean): StackPublicationKeys;
  target(keys: StackPublicationKeys, diagnosticQuota?: number): StackPublishTarget;
  locked<T>(fn: () => Promise<T>): Promise<T>;
  /** One daemon pre-anchor resume (run lock + approval serialization): its outcomes, or its refusal. */
  resume(): Promise<StackReconcileOutcome[] | Error>;
  /**
   * A full runDaemon resume with the staged writer's qualification; `atAnchor` runs after its reconciliation,
   * `afterReplay` once the resume's graph and statuses have replayed (by default it stops the daemon there).
   */
  daemon(atAnchor?: () => void, afterReplay?: () => void): Promise<Error | undefined>;
  /** Every notification the daemon sent. */
  notified: unknown[];
  rows(name: string): ReturnType<Journal["read"]>;
}

async function world(runId: string): Promise<World> {
  const { repo, fake } = setupRepo([T("T1"), T(TASK)], { tasks: {} });
  const branch = `${runId}--${TASK}`;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const E = git("rev-parse", "HEAD");
  git("checkout", "-qb", branch);
  writeFileSync(join(repo, "stack-member.txt"), "stack member");
  git("add", "stack-member.txt");
  git("commit", "-qm", "stack member");
  const H = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const S = git("commit-tree", tree, "-p", E, "-p", H, "-m", "candidate");
  git("checkout", "-q", "--detach", E);
  git("update-ref", "--create-reflog", "-m", "base", `refs/heads/${runId}`, E);
  const graph = loadGraph(repo);
  const journal = Journal.create(repo, runId);
  const path = join(journal.dir, "journal.jsonl");
  writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(graph));
  journal.append("baseline-start", undefined, { baseRef: E });
  journal.append("run-start", undefined, {
    branch: runId, baseRef: E, integrationAnchor: "journal", graphDefinitionHash: graphDefinitionHash(graph),
    pid: process.pid, engagementKey: "engagement",
  });
  journal.append("task-human", "T1", { kind: "human-gate" });
  const proofDir = join(journal.dir, "proof");
  mkdirSync(proofDir, { recursive: true });
  const qualification = await qualifyStackRefBackend(repo);
  const locked = async <T>(fn: () => Promise<T>): Promise<T> => {
    acquireRunLock(repo, runId);
    try {
      const approval = await acquireApprovalSerialization(repo, runId);
      try { return await fn(); } finally { approval.release(); }
    } finally {
      releaseRunLock(repo);
    }
  };
  const self: World = {
    repo, fake, runId, journal, path, qualification, branch, E, H, S, tree, integration: `refs/heads/${runId}`, git, locked,
    round(key, attempt = 1, dispatched = false) {
      // `dispatched`: the daemon's own routing already journaled this attempt's dispatch.
      if (!dispatched) journal.append("task-dispatch", TASK, { attempt });
      const engagement = journal.read().filter(row => row.event === "run-start" || row.event === "run-resume").at(-1)!;
      const engagementKey = String(engagement.data.engagementKey ?? engagement.ts);
      const joined = { runId, engagementKey, attempt, joinKey: `join-${key}` };
      const closed = { ...joined, closeKey: `close-${key}` };
      const job = { ...closed, jobKey: `job-${key}` };
      const subject = sha256("task diff");
      journal.append("stack-join", TASK, { ...joined, branch, subject, H, taskTree: tree, E });
      journal.append("stack-close", TASK, { ...closed, cap: 1, parents: [E, H], tree, S });
      journal.append("stack-job-start", TASK, { ...job, engineVersion: "engine", commands: { test: CMD } });
      const nonce = `test-${key}`;
      // A genuine witnessed checkout of S: a detached worktree whose own HEAD the command reports.
      const checkout = `${repo}-witness-${key}`;
      git("worktree", "add", "-q", "--detach", checkout, S);
      const witnessed = execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim();
      expect(witnessed).toBe(S);
      const opening: StackProofOpening = { gate: "test", configuredCommand: CMD, actualCommand: CMD, role: "scripted",
        invocationId: nonce, nonce, witness: { policy: EXACT_CANDIDATE_WITNESS, id: `open-${key}`, rawS: witnessed } };
      journal.append("stack-invocation", TASK, { ...job, opening });
      journal.append("stack-reservation", TASK, { ...job, reservationKey: `spent-${key}`, invocationId: nonce });
      // A genuine execution: the configured command runs and its own termination is what the receipt records.
      // The command itself fails unless its working tree is the witnessed checkout of S.
      const ran = spawnSync("sh", ["-c", opening.actualCommand], { cwd: checkout, encoding: "utf8", env: { ...process.env, WITNESS_S: witnessed } });
      expect(ran.status).toBe(0);
      expect(spawnSync("sh", ["-c", opening.actualCommand], { cwd: repo, encoding: "utf8", env: { ...process.env, WITNESS_S: witnessed } }).status).not.toBe(0);
      const producer = createStackProofProducer(proofDir, { ...job, taskId: TASK, engineVersion: "engine", rawS: S });
      const ticket = producer.authorize(opening);
      const receipt = {
        invocationId: nonce, nonce, subject: { runId, taskId: TASK, attempt, gate: "test" as const, subjectCommit: S },
        termination: { kind: "exit" as const, exitCode: ran.status!, signal: ran.signal, timedOut: false },
      };
      producer.close(ticket, {
        invocationId: nonce, openingWitnessId: `open-${key}`, witness: { ...opening.witness, id: `close-${key}` },
        completion: { outcome: "completed", confirmedStart: true, exitCode: ran.status!, signal: ran.signal }, quiescent: true, receipt,
      });
      producer.seal(ticket, nonce, { verdict: { kind: "green" }, manifest: { kind: "not-required" } });
      // Quota-independent witnesses: the logs are expired (zero retained bytes); only their digests survive.
      const artifact = (stream: "stdout" | "stderr") => ({
        path: `gate-evidence/${nonce}-${stream}.log`, availability: "expired", sha256: sha256(ran[stream]),
        retainedBytes: 0, droppedBytes: Buffer.byteLength(ran[stream]), truncated: false,
      });
      const evidenceReceipt = { ...receipt, availability: "expired", redaction: { material: false },
        stdout: artifact("stdout"), stderr: artifact("stderr") };
      const keys = { ...job, transactionKey: `transaction-${key}`, executionKey: `execution-${key}`, E, S };
      journal.append("gate-result", TASK, {
        ...job, branch, gate: "test", commit: subject, subjectHead: H, tree, measuredTree: tree,
        E, S, executionKey: keys.executionKey, cmd: CMD, fullSuite: true, testExecution: "executed", originRunRoot: journal.dir,
        pass: true, exitCode: ran.status, fingerprints: [], nonce, evidenceReceipt, evidenceReceipts: [evidenceReceipt],
      });
      journal.append("stack-job-complete", TASK, { ...job, outcome: "green", execution: { executionKey: keys.executionKey, invocationId: nonce } });
      expect(stackFoldFor(journal).executions.has(keys.executionKey)).toBe(true);
      return keys;
    },
    target(keys, diagnosticQuota) {
      return { repo, qualification, journal, taskId: TASK, taskBranch: branch, H, keys,
        done: { branch, commit: S, merged: true, round: keys.transactionKey },
        ...(diagnosticQuota === undefined ? {} : { diagnosticQuota }) };
    },
    async resume() {
      acquireRunLock(repo, runId);
      try {
        return await reconcileStackBeforeAnchor(repo, runId, journal, qualification);
      } catch (error) {
        return error as Error;
      } finally {
        releaseRunLock(repo);
      }
    },
    notified: [],
    daemon(atAnchor, afterReplay = () => { throw new Error("stopped after replay"); }) {
      const driver = new SubprocessDriver();
      driver.notify = async (...args: unknown[]) => { self.notified.push(args); };
      driver.journalWith = () => afterReplay();
      pause.atAnchor = atAnchor;
      return runDaemon(repo, { adapters: [fake as FakeAdapter], driver, runId, resume: true, approvalWindowMs: 0, stackPublication: { qualification } })
        .then(() => undefined, (error: unknown) => error as Error)
        .finally(() => { pause.atAnchor = undefined; });
    },
    rows(name) {
      return journal.read().filter(row => row.event === name);
    },
  };
  return self;
}

const tsxLoader = createRequire(import.meta.url).resolve("tsx");
const approveInCli = (repo: string, runId: string, task = "T1") => spawnSync(
  process.execPath,
  ["--import", tsxLoader, join(import.meta.dirname, "..", "..", "..", "src", "cli", "index.ts"),
    "approve", runId, task, "--by", "operator"],
  { cwd: repo, encoding: "utf8", timeout: 30_000, env: {
    ...process.env,
    NODE_OPTIONS: process.env.NODE_OPTIONS?.replace(/(^|\s)--import[= ]tsx(?=\s|$)/g, () => ` --import ${JSON.stringify(tsxLoader)}`),
  } },
);

const reflogPath = (w: World) => join(w.repo, ".git", "logs", "refs", "heads", w.runId);
const reflog = (w: World) => readFileSync(reflogPath(w), "utf8");
const markers = (w: World, keys: Pick<StackPublicationKeys, "runId" | "transactionKey">) =>
  reflog(w).split("\n").filter(line => line.endsWith(`\t${publicationMarker(keys)}`));
const COMPLETION = ["stack-intent", "stack-publish", "task-done", "merge"];
const completionOrder = (w: World) => w.journal.read().filter(r => COMPLETION.includes(r.event) && r.taskId === TASK).map(r => r.event);
const leaves = (w: World) => w.rows("stack-leave").filter(row => row.data.disposition === "abandon");
const spentParks = (w: World) => w.rows("task-human").filter(row => row.taskId === TASK && row.data.cause === "stack-spent-claim");
const refusal = (out: StackReconcileOutcome[] | Error) => {
  expect(out).toBeInstanceOf(Error);
  return (out as Error).message;
};

/** A real park of the task answered through the approve command: an effective worker approval. */
function fundByApproval(w: World) {
  w.journal.append("task-human", TASK, { kind: "infra", reason: "the publication was interrupted" });
  const approved = approveInCli(w.repo, w.runId, TASK);
  expect(approved.status, approved.stderr).toBe(0);
}

/** Lose the commit acknowledgement after Git has installed S, by killing the prepared child. */
function loseAcknowledgement(w: Pick<World, "git" | "integration" | "S">, killPublisher = false) {
  let pid = 0;
  return {
    afterIntent(owner: number) { pid = owner; },
    async afterCommit() {
      for (let i = 0; i < 400 && w.git("rev-parse", w.integration) !== w.S; i++) await new Promise(r => setTimeout(r, 5));
      if (w.git("rev-parse", w.integration) !== w.S) throw new Error("the CAS cut never reached S");
      process.kill(pid, "SIGKILL");
      if (killPublisher) process.kill(process.pid, "SIGKILL");
    },
  };
}

/** Every decoded operator surface: board, status JSON, and wait — its wake notification after `after`. */
async function surfaces(w: World, after?: number) {
  const statusJson = JSON.parse(await status([w.runId, "--json"], w.repo)) as Record<string, unknown>;
  const waited = await wait([w.runId, ...(after === undefined ? [] : ["--after", String(after)]), "--timeout", "0s", "--json"], w.repo);
  const board = readRunBoard(w.repo, [], [], Date.now()) as unknown as Record<string, unknown>;
  return { statusJson, waited: JSON.parse(waited.out) as Record<string, unknown>, board };
}

type Tasks = { id: string; state: string }[];
const states = (tasks: unknown) => Object.fromEntries((tasks as Tasks).map(t => [t.id, t.state]));
/**
 * Board, status, wait and its wake notification decode to one story: the same states and the same park
 * tokens. With `after`, the wake must be the newest park row after that line (a "park" notification) or,
 * when nothing parked, a timeout.
 */
async function decoded(w: World, after?: number) {
  const { statusJson, waited, board } = await surfaces(w, after);
  const snapshot = waited.snapshot as Record<string, unknown>;
  expect(states(snapshot.tasks)).toEqual(states(statusJson.tasks));
  expect(snapshot.parks).toEqual(statusJson.parks);
  const status = states(statusJson.tasks);
  const boarded = states(board.tasks);
  expect(boarded[TASK] === "done").toBe(status[TASK] === "merged");
  const parks = (statusJson.parks as { taskId: string; token: string }[]).map(p => `${p.taskId}:${p.token}`).sort();
  const boardParks = (board.needsYou as { task: string; cmd: string }[])
    .flatMap(n => /--park (\S+)/.exec(n.cmd) ? [`${n.task}:${/--park (\S+)/.exec(n.cmd)![1]}`] : []).sort();
  expect(boardParks).toEqual(parks);
  const rows = w.journal.read();
  const parkedAfter = after === undefined ? [] : rows.filter((row, i) => row.event === "task-human" && physicalLine(rows, i) > after);
  const notification = { cause: waited.cause, line: waited.cause === "park" ? waited.line : undefined };
  if (after !== undefined) {
    expect(notification.cause).toBe(parkedAfter.length ? "park" : "timeout");
    if (parkedAfter.length) expect(parks.some(p => p.includes(`:${String(notification.line)}@`))).toBe(true);
  }
  return { status, board: boarded, parks, notification };
}

test("happy path publishes with one CAS and ordered completion", async () => {
  const w = await world("run-happy");
  const keys = w.round("a");
  const out = await w.locked(() => publishStack(w.target(keys)));
  expect(out).toEqual({ kind: "published", S: w.S });
  expect(w.git("rev-parse", w.integration)).toBe(w.S);
  expect(markers(w, keys)).toHaveLength(1);
  expect(completionOrder(w)).toEqual(COMPLETION);
  expect(w.rows("merge")[0]!.data).toMatchObject({ branch: w.branch, commit: w.S, from: w.E, transactionKey: keys.transactionKey });
  expect(w.rows("task-done")[0]!.data).toMatchObject({ branch: w.branch, merged: true, round: keys.transactionKey, transactionKey: keys.transactionKey });
  expect(integrationAnchor(w.journal.read())).toEqual({ anchor: w.S });
  expect(loadGraph(w.repo).tasks.find(t => t.id === TASK)!.status).toBe("done");
  expect(await decoded(w)).toMatchObject({ status: { T1: "human", [TASK]: "merged" }, board: { T1: "parked", [TASK]: "done" } });
}, 60_000);

test("lost commit acknowledgement under zero or tiny diagnostic quota reaches the caller error path. Include an equal-S rebuild. Only the matching synced intent receives one ordered finalization before anchor refusal", async () => {
  for (const quota of [0, 16] as const) {
    const w = await world(`run-lost-ack-${quota}`);
    // First genuine execution at S: synced intent, then cancelled before commit -> keyed abandon at locked E.
    const first = w.round("first");
    const cancel = new AbortController();
    const abandoned = await w.locked(() => publishStack({ ...w.target(first), signal: cancel.signal }, {
      afterIntent() { cancel.abort(); },
    }));
    expect(abandoned, JSON.stringify(abandoned)).toMatchObject({ kind: "abandoned" });
    expect(w.git("rev-parse", w.integration)).toBe(w.E);
    // Equal-S rebuild: a second genuine execution at the same S.
    const second = w.round("second", 2);
    expect(second.S).toBe(first.S);
    expect(second.executionKey).not.toBe(first.executionKey);
    const lost = await w.locked(() => publishStack(w.target(second, quota), loseAcknowledgement(w)));
    // The caller error path: a typed uncertain outcome whose code survives the diagnostic quota.
    expect(lost).toMatchObject({ kind: "uncertain", code: "ack-lost" });
    expect(Buffer.byteLength((lost as { reason: string }).reason)).toBeLessThanOrEqual(quota);
    let caught: unknown;
    try { requirePublished(lost); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(StackPublicationError);
    expect((caught as StackPublicationError).outcome).toMatchObject({ kind: "uncertain", code: "ack-lost" });
    expect(w.git("rev-parse", w.integration)).toBe(w.S);
    expect(completionOrder(w)).toEqual(["stack-intent", "stack-intent"]);
    // ONE runDaemon resume: its pre-anchor reconciliation finalizes only the matching synced (second) intent,
    // once, in order; an operator reset then lands before the anchor read and the same resume refuses there.
    let atAnchor: string[] = [];
    const refused = await w.daemon(() => {
      atAnchor = completionOrder(w);
      w.git("update-ref", "-m", "operator reset", w.integration, w.E, w.S);
    });
    expect(refused?.message).toContain("does not hold its last published tip");
    expect(atAnchor).toEqual(["stack-intent", "stack-intent", "stack-publish", "task-done", "merge"]);
    expect(completionOrder(w)).toEqual(atAnchor);
    expect(w.rows("merge").map(row => row.data)).toEqual([expect.objectContaining({
      transactionKey: second.transactionKey, branch: w.branch, commit: w.S, from: w.E })]);
    expect(w.rows("task-done").map(row => row.data)).toEqual([expect.objectContaining({
      transactionKey: second.transactionKey, round: second.transactionKey })]);
    expect(leaves(w).map(row => row.data.transactionKey)).toEqual([first.transactionKey]);
    expect(markers(w, second)).toHaveLength(1);
    expect(markers(w, first)).toHaveLength(0);
    // A second resume refuses at the anchor again, journals nothing and never finalizes a second time.
    const before = w.journal.read();
    expect((await w.daemon(() => {}))?.message).toContain("does not hold its last published tip");
    expect(w.journal.read()).toEqual(before);
    expect(w.rows("merge")).toHaveLength(1);
  }
}, 180_000);

test("kill the predecessor after a real committed CAS before publication finalization. Supersession refuses before it writes an admitted start. The refusal names the exact predecessor resume command plus any applicable ref or lock remedy. Ordinary predecessor resume finalizes the original execution in order without CAS. Supersession can now admit the successor", async () => {
  const w = await world("run-predecessor-cas");
  const keys = w.round("original");
  const runSources = join(import.meta.dirname, "..", "..", "..", "src", "run");
  const { journal: _journal, qualification: _qualification, ...target } = w.target(keys);
  const publish = spawnSync(process.execPath, ["--import", tsxLoader, "--input-type=module", "-e", `
    import { execFileSync } from "node:child_process";
    import { Journal } from ${JSON.stringify(join(runSources, "journal.ts"))};
    import { acquireApprovalSerialization, acquireRunLock } from ${JSON.stringify(join(runSources, "lock.ts"))};
    import { publishStack } from ${JSON.stringify(join(runSources, "stack-publish.ts"))};
    import { qualifyStackRefBackend } from ${JSON.stringify(join(runSources, "stack-ref-transaction.ts"))};
    const target = ${JSON.stringify(target)};
    const { repo, keys: { runId, S } } = target;
    const qualification = await qualifyStackRefBackend(repo);
    acquireRunLock(repo, runId);
    await acquireApprovalSerialization(repo, runId);
    const probe = {
      S, integration: ${JSON.stringify(w.integration)},
      git: (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim(),
    };
    const cut = (${loseAcknowledgement.toString()})(probe, true);
    const outcome = await publishStack({ ...target, qualification, journal: Journal.open(repo, runId) }, cut);
    throw new Error("publisher passed the CAS cut: " + JSON.stringify(outcome));
  `], { cwd: w.repo, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", env: {
    ...process.env,
    NODE_OPTIONS: process.env.NODE_OPTIONS?.replace(/(^|\s)--import[= ]tsx(?=\s|$)/g, () => ` --import ${JSON.stringify(tsxLoader)}`),
  } });
  expect(publish.error, publish.stderr).toBeUndefined();
  expect(publish.signal, publish.stderr).toBe("SIGKILL");
  expect(w.git("rev-parse", w.integration)).toBe(w.S);
  expect(completionOrder(w)).toEqual(["stack-intent"]);
  const before = readFileSync(w.path);
  const log = reflog(w);
  const successorId = "run-after-predecessor-cas";
  const driver = new SubprocessDriver();
  driver.notify = async () => {};
  const successor = () => runDaemon(w.repo, { runId: successorId, supersedes: w.runId, driver,
    adapters: [w.fake], approvalWindowMs: 0 });
  await expect(successor()).rejects.toThrow(`tickmarkr resume ${w.runId}`);
  expect(existsSync(join(w.journal.dir, "..", successorId))).toBe(false);
  expect(readFileSync(w.path)).toEqual(before);
  expect(reflog(w)).toBe(log);

  const refPath = join(w.qualification.repository, w.integration);
  renameSync(refPath, refPath + ".fixture-saved");
  try {
    const message = await successor().catch((error: Error) => error.message);
    expect(message).toContain(`Restore ${w.integration} to regular E (${w.E}) or S (${w.S})`);
    expect(message).toContain(`tickmarkr resume ${w.runId}`);
    expect(existsSync(join(w.journal.dir, "..", successorId))).toBe(false);
  } finally { renameSync(refPath + ".fixture-saved", refPath); }

  const stop = new SubprocessDriver();
  stop.journalWith = () => { throw new Error("stopped after ordinary pre-anchor recovery"); };
  await expect(runDaemon(w.repo, { runId: w.runId, resume: true, driver: stop, adapters: [w.fake] }))
    .rejects.toThrow("stopped after ordinary pre-anchor recovery");
  expect(completionOrder(w)).toEqual(COMPLETION);
  expect(w.rows("merge")[0]!.data).toMatchObject({ executionKey: keys.executionKey, transactionKey: keys.transactionKey });
  expect(w.git("rev-parse", w.integration)).toBe(w.S);
  expect(reflog(w)).toBe(log);
  expect(markers(w, keys)).toHaveLength(1);

  await successor();
  expect(Journal.open(w.repo, successorId).read().find((row) => row.event === "run-start")?.data.supersedes).toBe(w.runId);
  expect(reflog(w)).toBe(log);
}, 120_000);

test("an unresolved predecessor publication preparation prevents an admitted successor start. The refusal names the exact predecessor resume command and preserves the named lock path with its safe retry condition when applicable", async () => {
  const w = await world("run-predecessor-preparation");
  const keys = w.round("before-intent");
  await expect(w.locked(() => publishStack(w.target(keys), {
    beforeIntent(pid) {
      process.kill(pid, "SIGKILL");
      throw new Error("killed with prepared locks");
    },
  }))).rejects.toThrow("killed with prepared locks");
  const lock = join(w.qualification.repository, `${w.integration}.lock`);
  const lockBytes = readFileSync(lock);
  const before = readFileSync(w.path);
  const log = reflog(w);
  const successorId = "run-after-predecessor-preparation";
  const refused = await runDaemon(w.repo, { runId: successorId, supersedes: w.runId,
    adapters: [w.fake], approvalWindowMs: 0 }).catch((error: Error) => error.message);
  expect(refused).toContain(`tickmarkr resume ${w.runId}`);
  expect(refused).toContain(lock);
  expect(refused).toContain("the named locks are released or their original ownership, owner death and ref state can be proved");
  expect(existsSync(join(w.journal.dir, "..", successorId))).toBe(false);
  expect(readFileSync(lock)).toEqual(lockBytes);
  expect(readFileSync(w.path)).toEqual(before);
  expect(reflog(w)).toBe(log);
  expect(w.rows("stack-intent")).toEqual([]);
}, 60_000);

test("the first-intent and post-CAS cut matrix settles exactly once after approval-first append and a second resume. Assert zero premature CAS. Park tokens remain stable without restored allowance. Unrelated funded work stays readable. Match decoded board/status/wait/notification", async () => {
  for (const event of ["stack-intent", "stack-publish", "task-done", "projection", "merge"] as const) {
    for (const cut of ["empty", "prefix", "json"] as const) {
      const label = `${event}/${cut}`;
      const w = await world(`run-cut-${event.replace("stack-", "")}-${cut}`);
      const keys = w.round("a");
      // Every cut is a crash: a torn staged journal append, or (projection) a torn write inside the production
      // projection seam (saveGraph) — zero bytes, a proper prefix, or complete JSON without its newline in its
      // temporary file — after which the process is dead and no later journal write lands.
      const tmp = `${join(w.repo, ".tickmarkr", "graph.json")}.${process.pid}.tmp`;
      if (event === "projection") pause.projectionCut = { journal: w.path, keep: keep(cut) };
      else pause.publicationCut = { path: w.path, keep: keep(cut), event };
      let out;
      try {
        out = await w.locked(() => publishStack(w.target(keys)));
      } finally {
        pause.dead = undefined;
      }
      expect(pause.publicationCut ?? pause.projectionCut, `${label} fired ${JSON.stringify(out)}`).toBeUndefined();
      expect(out, label).toMatchObject({ kind: "uncertain" });
      if (event === "projection") {
        const torn = readFileSync(tmp, "utf8");
        expect(cut === "empty" ? torn === "" : cut === "prefix" ? torn.length === 24 : torn.endsWith("}") && !!JSON.parse(torn), label).toBe(true);
        expect(loadGraph(w.repo).tasks.find(t => t.id === TASK)!.status, label).not.toBe("done");
        expect(w.rows("merge"), label).toHaveLength(0);
      }
      // Zero premature CAS: a cut intent never commits.
      expect(w.git("rev-parse", w.integration), label).toBe(event === "stack-intent" ? w.E : w.S);
      const before = readFileSync(w.path);
      const approved = approveInCli(w.repo, w.runId);
      expect(approved.status, approved.stderr).toBe(0);
      expect(readFileSync(w.path).subarray(0, before.length)).toEqual(before);
      const intentSurvived = w.rows("stack-intent").length === 1;
      // Two real runDaemon resumes; each runs its pre-anchor reconciliation, passes the anchor and replays, and
      // stops once the replay is done. Spend and allowance are asserted after replay.
      const lines = () => readJournalSnapshot(w.path).events.length;
      const afterReplay = () => {
        expect(stackFoldFor(w.journal).reservations.has("spent-a"), label).toBe(true);
        expect(pendingApprovalActions(w.journal.read()).has(TASK), label).toBe(false);
        throw new Error("stopped after replay");
      };
      const beforeFirst = lines();
      expect((await w.daemon(undefined, afterReplay))?.message, label).toBe("stopped after replay");
      const parkAfterFirst = w.journal.newestBinding(TASK);
      const surfacesAfterFirst = await decoded(w, beforeFirst);
      // The delivered notification sink, apart from wait: a park the reconciliation journaled is delivered once
      // and names the same journal line wait wakes on and the same remedy the status park carries.
      const delivered = [...w.notified];
      if (surfacesAfterFirst.notification.cause === "park") {
        const park = spentParks(w)[0]!;
        expect(delivered, label).toEqual([[
          `tickmarkr ${w.runId}: ${TASK} parked at journal line ${String(surfacesAfterFirst.notification.line)}: ${String(park.data.reason)} — ${String(park.data.remedy)}`,
          { tier: "attention" },
        ]]);
        expect(surfacesAfterFirst.parks.some(token => token.startsWith(`${TASK}:${String(surfacesAfterFirst.notification.line)}@`)), label).toBe(true);
      } else expect(delivered, label).toEqual([]);
      const afterFirst = readFileSync(w.path);
      const beforeSecond = lines();
      expect((await w.daemon(undefined, afterReplay))?.message, label).toBe("stopped after replay");
      expect(readFileSync(w.path), label).toEqual(afterFirst);
      expect(w.journal.newestBinding(TASK), label).toEqual(parkAfterFirst);
      const surfacesAfterSecond = await decoded(w, beforeSecond);
      expect(surfacesAfterSecond.parks, label).toEqual(surfacesAfterFirst.parks);
      expect(surfacesAfterSecond.board, label).toEqual(surfacesAfterFirst.board);
      expect(surfacesAfterSecond.notification, label).toEqual({ cause: "timeout", line: undefined });
      expect(await w.resume(), label).toEqual([]);
      // Neither the second resume nor a further reconciliation re-delivers the park notification.
      expect(w.notified, label).toEqual(delivered);
      expect(pendingApprovalActions(w.journal.read()).has(TASK), label).toBe(false);
      if (event === "stack-intent" && intentSurvived) {
        // A complete intent was rolled forward: locked E abandons once and, unfunded, records one spent-claim park.
        expect(cut, label).toBe("json");
        expect(leaves(w)).toHaveLength(1);
        expect(spentParks(w)).toHaveLength(1);
        expect(surfacesAfterFirst.notification.cause).toBe("park");
        expect(surfacesAfterFirst.parks.some(park => park.startsWith(`${TASK}:`))).toBe(true);
        expect(w.rows("task-approved").filter(row => row.taskId === TASK)).toHaveLength(0);
        expect(w.rows("stack-join")).toHaveLength(1);
        expect(w.rows("merge")).toHaveLength(0);
        expect(w.git("rev-parse", w.integration)).toBe(w.E);
      } else {
        expect(surfacesAfterFirst.notification.cause, label).toBe("timeout");
        if (event === "stack-intent") {
          // No intent persisted: the same execution republishes once with no new spend.
          expect(w.rows("stack-publish"), label).toHaveLength(0);
          expect(await w.locked(() => publishStack(w.target(keys)))).toEqual({ kind: "published", S: w.S });
        }
        expect(w.rows("stack-publish"), label).toHaveLength(1);
        expect(w.rows("merge"), label).toHaveLength(1);
        expect(w.rows("task-done").filter(row => row.data.transactionKey === keys.transactionKey), label).toHaveLength(1);
        expect(completionOrder(w), label).toEqual(COMPLETION);
        expect(markers(w, keys), label).toHaveLength(1);
        expect(integrationAnchor(w.journal.read())).toEqual({ anchor: w.S });
        // The projection is durable or reconstructable from the bound task-done.
        expect(w.journal.replayStatuses().get(TASK), label).toBe("done");
        expect((await decoded(w)).status[TASK], label).toBe("merged");
      }
      // The spent claim is never restored; unrelated funded work (the approved T1) stays readable.
      expect(stackFoldFor(w.journal).reservations.has("spent-a")).toBe(true);
      const snapshot = readJournalSnapshot(w.path);
      expect(snapshot.unreadableLines, label).toEqual([]);
      expect(snapshot.events.filter(row => row.event === "stack-reservation" && row.data.reservationKey === "spent-a")).toHaveLength(1);
      expect(w.journal.replayStatuses().get("T1"), label).toBe("pending");
      expect((await decoded(w)).status.T1, label).not.toBe("human");
    }
  }
}, 900_000);

test("an intent at the expected parent rebuilds with budget or records one spent-claim infra park with new-approval remedy", async () => {
  for (const budget of [true, false]) {
    const w = await world(`run-expected-parent-${budget}`);
    const keys = w.round("a");
    // A synced intent at locked E whose commit never ran.
    const crashed = await w.locked(() => publishStack(w.target(keys), {
      afterIntent() { throw new Error("crash after intent sync"); },
    }));
    expect(crashed).toMatchObject({ kind: "uncertain", code: "interrupted" });
    expect(w.rows("stack-intent")).toHaveLength(1);
    expect(w.git("rev-parse", w.integration)).toBe(w.E);
    // The allowance is an EFFECTIVE worker approval after the dispatch that bought the abandoned attempt:
    // the interrupted attempt parks and the operator answers that park through the real approve command.
    if (budget) fundByApproval(w);
    expect(await w.resume()).toEqual([{ kind: "abandoned", transactionKey: keys.transactionKey, rebuild: budget ? "funded" : "parked" }]);
    expect(await w.resume()).toEqual([]);
    expect(stackFoldFor(w.journal).reservations.has("spent-a")).toBe(true);
    if (budget) {
      expect(spentParks(w)).toHaveLength(0);
      expect(outstandingApprovals(w.journal.read())).toContain(TASK);
      // The allowance is the CURRENT pending worker action the daemon's routing enacts; its dispatch consumes it.
      expect(pendingApprovalActions(w.journal.read()).get(TASK)?.authority).toBe("worker");
      expect(leaves(w)[0]!.data.rebuild).toBe("funded");
      // A real runDaemon resume reconciles, passes the anchor, replays and routes: its own scheduler dispatches the
      // rebuild on the current worker allowance. The process dies right after that dispatch row lands.
      const dispatches = () => w.rows("task-dispatch").filter(row => row.taskId === TASK);
      const before = dispatches().length;
      pause.dieAfter = { path: w.path, event: "task-dispatch", taskId: TASK };
      try {
        expect(await w.daemon(undefined, () => {})).toBeInstanceOf(Error);
      } finally { pause.dead = undefined; pause.dieAfter = undefined; }
      expect(dispatches()).toHaveLength(before + 1);
      // The rebuild binds the daemon's own dispatch (its attempt) under the resume's engagement.
      const rebuilt = w.round("b", Number(dispatches().at(-1)!.data.attempt), true);
      expect(rebuilt.engagementKey).not.toBe(keys.engagementKey);
      expect(outstandingApprovals(w.journal.read())).not.toContain(TASK);
      expect(pendingApprovalActions(w.journal.read()).has(TASK)).toBe(false);
      expect(await w.locked(() => publishStack(w.target(rebuilt)))).toEqual({ kind: "published", S: w.S });
      expect(w.rows("merge").map(row => row.data.transactionKey)).toEqual([rebuilt.transactionKey]);
    } else {
      const parks = spentParks(w);
      expect(parks).toHaveLength(1);
      expect(parks[0]!.data).toMatchObject({ kind: "infra", spentClaim: keys.transactionKey,
        remedy: `approve a new attempt: tickmarkr approve ${w.runId} ${TASK}` });
      expect(w.journal.replayStatuses().get(TASK)).toBe("human");
      expect(w.rows("merge")).toHaveLength(0);
      // The remedy works: a new approval of the spent-claim park is the rebuild's allowance.
      expect(approveInCli(w.repo, w.runId, TASK).status).toBe(0);
      expect(outstandingApprovals(w.journal.read())).toContain(TASK);
      expect(await w.resume()).toEqual([]);
    }
  }
}, 120_000);

test("a marker-only failed ref rename at E refuses live abandon and restart reconciliation. Reset E or independent S or other contradictory reconciliation rows refuse without a second CAS or false completion", async () => {
  {
    // Block the prepared ref rename while leaving the separate reflog directory writable.
    const w = await world("run-marker-only");
    const keys = w.round("a");
    const refDir = join(w.repo, ".git", "refs", "heads");
    const mode = statSync(refDir).mode & 0o7777;
    let live;
    try {
      live = await w.locked(() => publishStack(w.target(keys), {
        afterIntent() { chmodSync(refDir, mode & ~0o222); },
      }));
    } finally {
      chmodSync(refDir, mode);
    }
    // Commit was sent and its acknowledgement never came: uncertain, so the live abandon is refused.
    expect(live).toMatchObject({ kind: "uncertain", code: "ack-lost" });
    expect(leaves(w)).toHaveLength(0);
    expect(markers(w, keys)).toHaveLength(1);
    expect(w.git("rev-parse", w.integration)).toBe(w.E);
    // The marked line names S while the ref holds E, so even the verify-only barrier refuses this history.
    expect(refusal(await w.resume())).toContain(`stack publication ${keys.transactionKey} cannot be reconciled: integration ref history disagrees with the prepared ref`);
    expect(w.git("rev-parse", w.integration)).toBe(w.E);
    expect(leaves(w)).toHaveLength(0);
    expect(w.rows("merge")).toHaveLength(0);
    expect(w.rows("task-done")).toHaveLength(0);
  }
  {
    // E→other→E after the synced intent: no marker, but the checkpoint no longer ends the history.
    const w = await world("run-e-other-e");
    const keys = w.round("a");
    await w.locked(() => publishStack(w.target(keys), { afterIntent() { throw new Error("crash after intent sync"); } }));
    const other = w.git("commit-tree", w.tree, "-p", w.E, "-m", "other");
    w.git("update-ref", "-m", "away", w.integration, other, w.E);
    w.git("update-ref", "-m", "back", w.integration, w.E, other);
    expect(refusal(await w.resume())).toContain("the integration history moved since the intent's checkpoint");
    expect(leaves(w)).toHaveLength(0);
    expect(spentParks(w)).toHaveLength(0);
  }
  {
    // Reset E: the marked CAS happened and the integration was later reset to E.
    const w = await world("run-reset-e");
    const keys = w.round("a");
    expect((await w.locked(() => publishStack(w.target(keys), loseAcknowledgement(w)))).kind).toBe("uncertain");
    w.git("update-ref", "-m", "operator reset", w.integration, w.E, w.S);
    expect(refusal(await w.resume())).toContain("cannot be reconciled");
    expect(w.git("rev-parse", w.integration)).toBe(w.E);
    expect(markers(w, keys)).toHaveLength(1);
    expect(leaves(w)).toHaveLength(0);
    expect(w.rows("stack-publish")).toHaveLength(0);
  }
  {
    // E→other→E, then the unique marked E→S: the marker is last but not the sole update since the checkpoint.
    const w = await world("run-detour-then-s");
    const keys = w.round("a");
    expect((await w.locked(() => publishStack(w.target(keys), loseAcknowledgement(w)))).kind).toBe("uncertain");
    const lines = reflog(w).slice(0, -1).split("\n");
    const other = w.git("commit-tree", w.tree, "-p", w.E, "-m", "other");
    const stamp = "tickmarkr <tickmarkr@localhost> 1700000000 +0000";
    writeFileSync(reflogPath(w), [...lines.slice(0, -1), `${w.E} ${other} ${stamp}\taway`, `${other} ${w.E} ${stamp}\tback`, lines.at(-1)!].join("\n") + "\n");
    expect(refusal(await w.resume())).toContain("the marked E→S is not the sole update since the intent's checkpoint");
    expect(w.rows("stack-publish")).toHaveLength(0);
    expect(w.rows("task-done")).toHaveLength(0);
  }
  {
    // Independent S: S was installed by something other than this transaction.
    const w = await world("run-independent-s");
    const keys = w.round("a");
    await w.locked(() => publishStack(w.target(keys), { afterIntent() { throw new Error("crash after intent sync"); } }));
    await w.locked(async () => {
      await settleStackRefPreparation(w.repo, w.qualification, refTransactionKey(keys), {
        kind: "publication", integration: w.integration, expected: w.E, proposed: w.S,
        member: { ref: `refs/heads/${w.branch}`, oid: w.H }, message: publicationMarker(keys),
      });
    });
    w.git("update-ref", "-m", "independent", w.integration, w.S, w.E);
    expect(refusal(await w.resume())).toContain("S is unexplained");
    expect(w.rows("stack-publish")).toHaveLength(0);
    expect(w.rows("merge")).toHaveLength(0);
    expect(w.rows("task-done")).toHaveLength(0);
  }
  {
    // Contradictory rows: a publication row exists while the integration is back at E.
    const w = await world("run-contradictory");
    const keys = w.round("a");
    expect((await w.locked(() => publishStack(w.target(keys), loseAcknowledgement(w)))).kind).toBe("uncertain");
    w.journal.append("stack-publish", TASK, { ...keys });
    w.git("update-ref", "-m", "operator reset", w.integration, w.E, w.S);
    expect(refusal(await w.resume())).toContain("cannot be reconciled");
    expect(markers(w, keys)).toHaveLength(1);
    expect(w.git("rev-parse", w.integration)).toBe(w.E);
    expect(w.rows("merge")).toHaveLength(0);
    expect(w.rows("task-done")).toHaveLength(0);
    expect(leaves(w)).toHaveLength(0);
  }
  {
    // Missing proof after intent sync: discovery still finds the intent and refuses with the E/S remedy.
    const w = await world("run-proof-lost");
    const keys = w.round("a");
    await w.locked(() => publishStack(w.target(keys), { afterIntent() { throw new Error("crash after intent sync"); } }));
    rmSync(join(w.journal.dir, "proof"), { recursive: true, force: true });
    expect(stackFoldFor(w.journal).intents.size).toBe(0);
    const message = refusal(await w.resume());
    expect(message).toContain(`stack publication ${keys.transactionKey} cannot be reconciled`);
    expect(message).toContain("repair E or S by hand");
    expect(leaves(w)).toHaveLength(0);
  }
}, 300_000);

test("real prepared races regate a moved member and park integration loss. Same-OID symbolic substitutions take those dispositions without CAS. Member loss leaves E unchanged. Symbolic targets stay untouched", async () => {
  const w = await world("run-races");
  const keys = w.round("a");
  const memberRef = `refs/heads/${w.branch}`;
  // Member moved under a real prepared race (after the durable preparation, before Git prepare).
  const moved = await w.locked(() => publishStack(w.target(keys), {
    beforePrepare() { w.git("update-ref", memberRef, w.E, w.H); },
  }));
  expect(moved.kind).toBe("regate");
  expect(w.git("rev-parse", w.integration)).toBe(w.E);
  w.git("update-ref", memberRef, w.H, w.E);
  // Integration lost under a real prepared race.
  const other = w.git("commit-tree", w.tree, "-p", w.E, "-m", "other");
  const lost = await w.locked(() => publishStack(w.target(keys), {
    beforePrepare() { w.git("update-ref", w.integration, other, w.E); },
  }));
  expect(lost).toMatchObject({ kind: "parked", paths: [w.integration] });
  expect(w.git("rev-parse", w.integration)).toBe(other);
  w.git("update-ref", w.integration, w.E, other);
  // Same-OID symbolic member substituted under the prepared race.
  w.git("update-ref", "refs/heads/member-alias", w.H);
  const symbolicMember = await w.locked(() => publishStack(w.target(keys), {
    beforePrepare() { w.git("symbolic-ref", memberRef, "refs/heads/member-alias"); },
  }));
  expect(symbolicMember.kind).toBe("regate");
  expect(w.git("rev-parse", w.integration)).toBe(w.E);
  expect(w.git("symbolic-ref", memberRef)).toBe("refs/heads/member-alias");
  expect(w.git("rev-parse", "refs/heads/member-alias")).toBe(w.H);
  w.git("symbolic-ref", "--delete", memberRef);
  w.git("update-ref", memberRef, w.H);
  // Same-OID symbolic integration substituted under the prepared race.
  w.git("update-ref", "refs/heads/integration-alias", w.E);
  const symbolicIntegration = await w.locked(() => publishStack(w.target(keys), {
    beforePrepare() { w.git("symbolic-ref", w.integration, "refs/heads/integration-alias"); },
  }));
  expect(symbolicIntegration).toMatchObject({ kind: "parked" });
  expect(w.git("symbolic-ref", w.integration)).toBe("refs/heads/integration-alias");
  expect(w.git("rev-parse", "refs/heads/integration-alias")).toBe(w.E);
  expect(w.rows("stack-intent")).toHaveLength(0);
  expect(w.rows("merge")).toHaveLength(0);
  expect(w.journal.read().some(row => row.event === "stack-leave")).toBe(false);
}, 120_000);

test("a real paused prepared child keeps E readable until commit or abort. Commit yields one CAS followed by ordered completion. Abort yields unchanged locked E. Never steal a live or unidentified lock. Report the unidentified lock path. Kill after prepare both before and after intent sync. Across two resumes prove one durable outcome and an eligible locked-E rebuild without a recovery CAS or restored spend", async () => {
  {
    // Paused prepared child: E stays readable; a live owner is never stolen; then commit.
    const w = await world("run-paused-commit");
    const keys = w.round("a");
    const out = await w.locked(() => publishStack(w.target(keys), {
      async afterIntent() {
        expect(w.git("rev-parse", w.integration)).toBe(w.E);
        expect(existsSync(join(w.repo, ".git", `${w.integration}.lock`))).toBe(true);
        const stolen = await reconcileStackPublications(w.repo, w.qualification, w.journal);
        expect(stolen).toEqual([expect.objectContaining({ kind: "parked", transactionKey: keys.transactionKey })]);
        expect(existsSync(join(w.repo, ".git", `${w.integration}.lock`))).toBe(true);
      },
    }));
    expect(out).toEqual({ kind: "published", S: w.S });
    expect(markers(w, keys)).toHaveLength(1);
    expect(completionOrder(w)).toEqual(COMPLETION);
  }
  {
    // Abort leaves locked E unchanged.
    const w = await world("run-paused-abort");
    const keys = w.round("a");
    const cancel = new AbortController();
    const out = await w.locked(() => publishStack({ ...w.target(keys), signal: cancel.signal }, {
      afterIntent() { expect(w.git("rev-parse", w.integration)).toBe(w.E); cancel.abort(); },
    }));
    expect(out.kind).toBe("abandoned");
    expect(w.git("rev-parse", w.integration)).toBe(w.E);
    expect(markers(w, keys)).toHaveLength(0);
  }
  {
    // An unidentified lock is never stolen and its exact path is reported.
    const w = await world("run-unidentified");
    const keys = w.round("a");
    const lock = join(w.repo, ".git", `${w.integration}.lock`);
    writeFileSync(lock, `${w.E}\n`);
    const out = await w.locked(() => publishStack(w.target(keys)));
    expect(out).toMatchObject({ kind: "parked", paths: [realpathSync(lock)] });
    expect(readFileSync(lock, "utf8")).toBe(`${w.E}\n`);
    expect(w.rows("stack-intent")).toHaveLength(0);
    // An unidentified preparation (no readable keyed record) is never skipped: resume refuses naming its path.
    const unknown = join(w.repo, ".git", "tickmarkr-ref-preparations", "unidentified");
    mkdirSync(unknown, { recursive: true });
    writeFileSync(join(unknown, "preparation.json"), "{torn");
    expect(refusal(await w.resume())).toContain(realpathSync(unknown));
    expect(existsSync(join(unknown, "preparation.json"))).toBe(true);
  }
  for (const when of ["before", "after"] as const) {
    const w = await world(`run-kill-${when}-intent`);
    const keys = w.round("a");
    const kill = (pid: number) => { process.kill(pid, "SIGKILL"); throw new Error(`killed ${when} intent sync`); };
    const crashed = w.locked(() => publishStack(w.target(keys), when === "before" ? { beforeIntent: kill } : { afterIntent: kill }));
    if (when === "before") await expect(crashed).rejects.toThrow("killed before intent sync");
    else expect(await crashed).toMatchObject({ kind: "uncertain", code: "interrupted" });
    expect(w.git("rev-parse", w.integration)).toBe(w.E);
    expect(w.rows("stack-intent")).toHaveLength(when === "before" ? 0 : 1);
    const reflogBefore = reflog(w);
    if (when === "after") fundByApproval(w);
    const release = join(w.journal.dir, "stack-release", `${sha256(keys.transactionKey)}.json`);
    // The killed child leaves the real durable T7 preparation (and its locks) that production wrote pre-intent.
    const preparations = join(w.repo, ".git", "tickmarkr-ref-preparations");
    expect(spawnSync("ls", [preparations], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean), when).toHaveLength(1);
    expect(existsSync(release)).toBe(false);
    // Two resumes: one durable outcome — the dead preparation settles at locked E — and no recovery CAS.
    const synced: string[] = [];
    pause.synced = synced;
    let first;
    try { first = await w.resume(); } finally { pause.synced = undefined; }
    if (when === "before") {
      // The pre-intent work item is durable before T7 removes its preparation: the release record, the
      // stack-release directory and the run directory holding that directory's entry are all synced, in order.
      const dir = join(w.journal.dir, "stack-release");
      const at = [release, dir, w.journal.dir].map(path => synced.indexOf(path));
      expect(at.every(index => index >= 0), JSON.stringify(synced)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    }
    const second = await w.resume();
    expect(first).toEqual(when === "before" ? [{ kind: "released", transactionKey: keys.transactionKey }]
      : [{ kind: "abandoned", transactionKey: keys.transactionKey, rebuild: "funded" }]);
    expect(second).toEqual([]);
    expect(existsSync(release)).toBe(false);
    expect(spawnSync("ls", [preparations], { encoding: "utf8" }).stdout.trim(), when).toBe("");
    expect(reflog(w)).toBe(reflogBefore);
    expect(w.git("rev-parse", w.integration)).toBe(w.E);
    expect(existsSync(join(w.repo, ".git", `${w.integration}.lock`))).toBe(false);
    expect(leaves(w)).toHaveLength(when === "before" ? 0 : 1);
    // The eligible locked-E rebuild publishes once; the original spend is not restored.
    const rebuilt = when === "before" ? keys : w.round("b", 2);
    expect(await w.locked(() => publishStack(w.target(rebuilt)))).toEqual({ kind: "published", S: w.S });
    expect(markers(w, keys)).toHaveLength(when === "before" ? 1 : 0);
    expect(markers(w, rebuilt)).toHaveLength(1);
    expect(w.rows("merge")).toHaveLength(1);
    expect(stackFoldFor(w.journal).reservations.has("spent-a")).toBe(true);
    expect(readJournalStrict(w.path)?.filter(row => row.event === "stack-reservation" && row.data.reservationKey === "spent-a")).toHaveLength(1);
  }
}, 240_000);

test("R286: journal intent admission accepts a new intent only after the earlier unmerged intent's synced keyed abandon", async () => {
  const w = await world("run-r286-admission");
  const first = w.round("a");
  await w.locked(async () => { w.journal.append("stack-intent", TASK, { ...first }); });
  // Refused while the earlier intent is unsettled.
  const another = { ...first, transactionKey: "transaction-a2" };
  expect(() => w.journal.append("stack-intent", TASK, another)).toThrow(/lost its journal binding/);
  const leave = { runId: w.runId, engagementKey: "engagement", attempt: 1, joinKey: first.joinKey, dispositionKey: "leave-a" };
  // Refused abandons: a plain park, the wrong transaction, or the wrong checkpoint.
  for (const data of [
    { ...leave, disposition: "park" },
    { ...leave, disposition: "abandon", transactionKey: "other", E: w.E },
    { ...leave, disposition: "abandon", transactionKey: first.transactionKey, E: w.S },
  ]) expect(() => w.journal.append("stack-leave", TASK, data), JSON.stringify(data)).toThrow(/lost its journal binding/);
  expect(() => w.journal.append("stack-intent", TASK, another)).toThrow(/lost its journal binding/);
  // The keyed abandon at E settles it; the rebuild's intent is admitted once.
  w.journal.append("stack-leave", TASK, { ...leave, disposition: "abandon", transactionKey: first.transactionKey, E: w.E });
  expect(stackFoldFor(w.journal).abandoned.has(first.transactionKey)).toBe(true);
  const second = w.round("b", 2);
  w.journal.append("stack-intent", TASK, { ...second });
  expect(w.rows("stack-intent").map(row => row.data.transactionKey)).toEqual([first.transactionKey, second.transactionKey]);
}, 60_000);

test("T9: a stack task-done binds its transaction once after stack-publish, and a sourced merge requires it", async () => {
  const w = await world("run-bound-done");
  const keys = w.round("a");
  await w.locked(() => publishStack(w.target(keys), loseAcknowledgement(w)));
  // The exact original completion payload the intent synced, plus its binding keys.
  const bound = { ...w.target(keys).done, runId: w.runId, transactionKey: keys.transactionKey, executionKey: keys.executionKey, E: w.E, S: w.S };
  // Before stack-publish, neither a bound task-done nor a sourced merge is admitted.
  expect(() => w.journal.append("task-done", TASK, bound)).toThrow(/lost its journal binding/);
  w.journal.append("stack-publish", TASK, { ...keys });
  expect(() => w.journal.append("merge", TASK, { ...keys, commit: w.S, branch: w.branch, from: w.E })).toThrow(/lost its journal binding/);
  expect(() => w.journal.append("task-done", TASK, { ...bound, executionKey: "other" })).toThrow(/lost its journal binding/);
  // An altered payload, one missing original fields, or one with extra fields is refused.
  const { merged: _merged, round: _round, ...missing } = bound;
  for (const data of [{ ...bound, merged: false }, missing, { ...bound, extra: 1 }]) {
    expect(() => w.journal.append("task-done", TASK, data), JSON.stringify(data)).toThrow(/lost its journal binding/);
  }
  w.journal.append("task-done", TASK, bound);
  expect(() => w.journal.append("task-done", TASK, bound)).toThrow(/lost its journal binding/);
  expect(() => w.journal.append("merge", TASK, { ...keys, commit: w.S, branch: w.branch, from: w.S })).toThrow(/lost its journal binding/);
  w.journal.append("merge", TASK, { ...keys, commit: w.S, branch: w.branch, from: w.E });
  expect(stackFoldFor(w.journal).merges.has(keys.transactionKey)).toBe(true);
  expect(() => w.journal.append("merge", TASK, { ...keys, commit: w.S, branch: w.branch, from: w.E })).toThrow(/lost its journal binding/);
}, 60_000);

/** A row that reached the journal file by some other writer: the reconciliation must judge it, not trust it. */
const rawRow = (w: World, event: string, taskId: string, data: Record<string, unknown>) =>
  writeFileSync(w.path, `${JSON.stringify({ ts: new Date().toISOString(), event, taskId, data })}\n`, { flag: "a" });

test("R293: one exact transaction-prefix validator refuses an extra-field task-done, another task's row under the key, and a merge naming another branch", async () => {
  for (const variant of ["extra-field", "other-task", "other-branch"] as const) {
    const w = await world(`run-prefix-${variant}`);
    const keys = w.round("a");
    expect((await w.locked(() => publishStack(w.target(keys), loseAcknowledgement(w)))).kind).toBe("uncertain");
    w.journal.append("stack-publish", TASK, { ...keys });
    const bound = { ...w.target(keys).done, runId: w.runId, transactionKey: keys.transactionKey, executionKey: keys.executionKey, E: w.E, S: w.S };
    if (variant === "extra-field") rawRow(w, "task-done", TASK, { ...bound, extra: 1 });
    if (variant === "other-task") rawRow(w, "task-done", "T1", bound);
    if (variant === "other-branch") {
      w.journal.append("task-done", TASK, bound);
      rawRow(w, "merge", TASK, { ...keys, commit: w.S, branch: "another-branch", from: w.E });
    }
    const merges = w.rows("merge").length;
    expect(refusal(await w.resume()), variant).toContain("cannot be reconciled");
    // No completion is projected or appended for a contradictory prefix, and the next resume refuses the same way.
    expect(w.rows("merge"), variant).toHaveLength(merges);
    expect(w.rows("task-done").filter(row => row.taskId === TASK), variant).toHaveLength(variant === "other-branch" ? 1 : variant === "extra-field" ? 1 : 0);
    expect(loadGraph(w.repo).tasks.find(t => t.id === TASK)!.status, variant).not.toBe("done");
    expect(refusal(await w.resume()), variant).toContain("cannot be reconciled");
    expect(w.git("rev-parse", w.integration)).toBe(w.S);
  }
}, 120_000);

test("R293: a newer non-worker approval supersedes the worker allowance, and a crash between abandon and budgeting re-enters the locked-E barrier", async () => {
  {
    const w = await world("run-superseded");
    const keys = w.round("a");
    await w.locked(() => publishStack(w.target(keys), { afterIntent() { throw new Error("crash after intent sync"); } }));
    fundByApproval(w);
    expect(pendingApprovalActions(w.journal.read()).get(TASK)?.authority).toBe("worker");
    w.journal.append("task-human", TASK, { kind: "infra", reason: "re-gate the same tree" });
    const recheck = spawnSync(process.execPath, ["--import", tsxLoader, join(import.meta.dirname, "..", "..", "..", "src", "cli", "index.ts"),
      "approve", w.runId, TASK, "--recheck", "--by", "operator"], { cwd: w.repo, encoding: "utf8", timeout: 30_000 });
    expect(recheck.status, recheck.stderr).toBe(0);
    expect(pendingApprovalActions(w.journal.read()).get(TASK)?.authority).toBe("battery");
    expect(await w.resume()).toEqual([{ kind: "abandoned", transactionKey: keys.transactionKey, rebuild: "parked" }]);
    expect(spentParks(w)).toHaveLength(1);
    expect(leaves(w)[0]!.data.rebuild).toBe("parked");
  }
  {
    const w = await world("run-crash-before-budget");
    const keys = w.round("a");
    await w.locked(() => publishStack(w.target(keys), { afterIntent() { throw new Error("crash after intent sync"); } }));
    // The process dies right after the keyed abandon lands, before its spent-claim park.
    pause.dieAfter = { path: w.path, event: "stack-leave" };
    try { expect(await w.resume()).toBeInstanceOf(Error); } finally { pause.dead = undefined; pause.dieAfter = undefined; }
    expect(leaves(w)).toHaveLength(1);
    expect(leaves(w)[0]!.data.rebuild).toBe("parked");
    expect(spentParks(w)).toHaveLength(0);
    // An approval and a moved E arrive before the next resume: the barrier is re-entered and refuses.
    fundByApproval(w);
    const other = w.git("commit-tree", w.tree, "-p", w.E, "-m", "other");
    w.git("update-ref", "-m", "away", w.integration, other, w.E);
    expect(await w.resume()).toBeInstanceOf(Error);
    expect(spentParks(w)).toHaveLength(0);
    // With E restored the barrier holds again only if the history is intact; the moved history still refuses.
    w.git("update-ref", "-m", "back", w.integration, w.E, other);
    expect(refusal(await w.resume())).toContain("moved since the intent's checkpoint");
  }
}, 120_000);

test("R293: an unreadable release directory or a preparation missing a binding field parks naming its path", async () => {
  {
    const w = await world("run-release-unreadable");
    const dir = join(w.journal.dir, "stack-release");
    mkdirSync(dir);
    execFileSync("chmod", ["000", dir]);
    try {
      const message = refusal(await w.resume());
      expect(message).toContain("is parked");
      expect(message).toContain(dir);
    } finally { execFileSync("chmod", ["700", dir]); }
  }
  {
    const w = await world("run-preparation-unbound");
    const keys = w.round("a");
    const prep = join(w.repo, ".git", "tickmarkr-ref-preparations", "unbound");
    mkdirSync(prep, { recursive: true });
    writeFileSync(join(prep, "preparation.json"), JSON.stringify({ key: { runId: w.runId, transactionKey: keys.transactionKey },
      operation: { kind: "publication", integration: w.integration, expected: w.E, proposed: w.S,
        member: { ref: `refs/heads/${w.branch}`, oid: w.H }, message: publicationMarker(keys) } }));
    const message = refusal(await w.resume());
    expect(message).toContain(realpathSync(prep));
    expect(message).toContain("key.attemptKey");
    expect(existsSync(join(prep, "preparation.json"))).toBe(true);
  }
}, 60_000);

test("R293: a second intent reusing a transaction key is ambiguous and retains intent and spend with the E/S repair remedy", async () => {
  const w = await world("run-reused-key");
  const first = w.round("a");
  await w.locked(() => publishStack(w.target(first), { afterIntent() { throw new Error("crash after intent sync"); } }));
  expect(await w.resume()).toEqual([{ kind: "abandoned", transactionKey: first.transactionKey, rebuild: "parked" }]);
  const second = w.round("b", 2);
  // The journal writer refuses the reuse itself; a row that reached the file anyway must still be judged.
  expect(() => w.journal.append("stack-intent", TASK, { ...second, transactionKey: first.transactionKey })).toThrow(/lost its journal binding/);
  rawRow(w, "stack-intent", TASK, { ...second, transactionKey: first.transactionKey });
  const message = refusal(await w.resume());
  expect(message).toContain("a second intent reuses this transaction key");
  expect(message).toContain("repair E or S by hand");
  expect(w.rows("stack-intent")).toHaveLength(2);
  expect(w.rows("merge")).toHaveLength(0);
  expect(stackFoldFor(w.journal).reservations.has("spent-a")).toBe(true);
  expect(stackFoldFor(w.journal).reservations.has("spent-b")).toBe(true);
  expect(w.git("rev-parse", w.integration)).toBe(w.E);
}, 60_000);

test("R294: a release cut before the last directory sync, then torn, falls back to the intact T7 preparation across two resumes", async () => {
  for (const torn of ["intact", "empty", "prefix", "garbage", "neither"] as const) {
    const w = await world(`run-release-cut-${torn}`);
    const keys = w.round("a");
    const kill = (pid: number) => { process.kill(pid, "SIGKILL"); throw new Error("killed before intent sync"); };
    await expect(w.locked(() => publishStack(w.target(keys), { beforeIntent: kill }))).rejects.toThrow("killed before intent sync");
    const release = join(w.journal.dir, "stack-release", `${sha256(keys.transactionKey)}.json`);
    const preparations = join(w.repo, ".git", "tickmarkr-ref-preparations");
    const reflogBefore = reflog(w);
    // The process dies at the run directory's sync, the last directory sync before T7 would settle.
    pause.dieAtSync = w.journal.dir;
    try { expect(await w.resume(), torn).toBeInstanceOf(Error); } finally { pause.dieAtSync = undefined; }
    expect(existsSync(release), torn).toBe(true);
    expect(JSON.parse(readFileSync(release, "utf8")).key.transactionKey, torn).toBe(keys.transactionKey);
    expect(spawnSync("ls", [preparations], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean), torn).toHaveLength(1);
    // Power loss then tears the unsynced record (or drops the preparation too, leaving neither intact).
    const text = readFileSync(release, "utf8");
    if (torn === "empty" || torn === "neither") writeFileSync(release, "");
    if (torn === "prefix") writeFileSync(release, text.slice(0, 24));
    if (torn === "garbage") writeFileSync(release, "{not json");
    if (torn === "neither") rmSync(preparations, { recursive: true, force: true });
    const first = await w.resume();
    const second = await w.resume();
    if (torn === "neither") {
      const message = refusal(first);
      expect(message).toContain(release);
      expect(message).toContain(join("tickmarkr-ref-preparations"));
      expect(refusal(second)).toBe(message);
      expect(existsSync(release)).toBe(true);
      continue;
    }
    expect(first, torn).toEqual([{ kind: "released", transactionKey: keys.transactionKey }]);
    expect(second, torn).toEqual([]);
    expect(existsSync(release), torn).toBe(false);
    expect(spawnSync("ls", [preparations], { encoding: "utf8" }).stdout.trim(), torn).toBe("");
    expect(reflog(w), torn).toBe(reflogBefore);
    expect(w.git("rev-parse", w.integration), torn).toBe(w.E);
    expect(await w.locked(() => publishStack(w.target(keys))), torn).toEqual({ kind: "published", S: w.S });
    expect(markers(w, keys), torn).toHaveLength(1);
  }
}, 240_000);
