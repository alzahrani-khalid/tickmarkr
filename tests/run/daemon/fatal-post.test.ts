import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import type { NotificationPost } from "../../../src/drivers/types.js";
import { recordFatalRunEnd, runDaemon } from "../../../src/run/daemon.js";
import { Journal, readJournalSnapshot } from "../../../src/run/journal.js";
import * as locks from "../../../src/run/lock.js";
import { setupRepo, T } from "../../helpers/tmprepo.js";

afterEach(() => vi.restoreAllMocks());

async function schedulerCrash(postFailure?: Error, notifyFailure?: Error) {
  const { repo, fake } = setupRepo([T("T1", { humanGate: true })], { tasks: {} });
  const runId = "run-fatal-post";
  const cause = new Error("scheduler cause");
  const original = new Error("scheduler crashed", { cause });
  // This is the scheduler's final close boundary, after run-start and before its run-end append.
  vi.spyOn(locks, "acquireApprovalSerialization").mockRejectedValue(original);
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const post = vi.fn((value: NotificationPost) => {
    if (value.kind !== "run-end") return;
    if (postFailure) throw postFailure;
  });
  const notify = vi.fn(async (message: string) => {
    if (message.includes("run crashed") && notifyFailure) throw notifyFailure;
  });
  const driver = new SubprocessDriver();
  driver.postSync = post;
  driver.notify = notify;

  const caught = await runDaemon(repo, { adapters: [fake], driver, runId, approvalWindowMs: 0 })
    .then(() => new Error("runDaemon unexpectedly succeeded"), (error: unknown) => error);
  const lines = stderr.mock.calls.map((args) => args.map(String).join(" "));
  const postKinds = post.mock.calls.map(([value]) => value.kind);
  const posts = post.mock.calls.map(([value]) => value).filter((value) => value.kind === "run-end");
  const notices = notify.mock.calls.map(([message]) => message);
  const events = Journal.open(repo, runId).read();
  vi.restoreAllMocks();
  return { original, cause, caught, lines, postKinds, posts, notices, events };
}

test("a parked task's earlier post does not mask the scheduler crash or its run-end post", async () => {
  for (const failure of [undefined, new Error("run-end transport exploded")]) {
    const result = await schedulerCrash(failure);
    expect(result.caught).toBe(result.original);
    expect(result.postKinds).toEqual(["park", "run-end"]);
    expect(result.posts).toHaveLength(1);
    expect(result.lines).toEqual(failure
      ? [`tickmarkr: run-end post failed: ${failure.message} — original error: ${result.original.message}`]
      : []);
  }
});

test("test: a scheduler crash whose run end post throws reaches the caller as the same error object with one stderr line naming the post failure and the notify still called", async () => {
  const failure = new Error("post transport exploded");
  const { original, cause, caught, lines, posts, notices, events } = await schedulerCrash(failure);

  expect(caught).toBe(original);
  expect((caught as Error).message).toBe(original.message);
  expect((caught as Error).stack).toBe(original.stack);
  expect((caught as Error).cause).toBe(cause);
  expect(lines).toEqual([`tickmarkr: run-end post failed: ${failure.message} — original error: ${original.message}`]);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ kind: "run-end", text: expect.stringContaining("run ended") });
  expect(notices.filter((message) => message.includes("run crashed"))).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ event: "run-end", data: { fatal: true, phase: "scheduler", error: original.message } });
});

test("test: a crash with a healthy post prints no extra line and a crash whose post and notify both throw still reaches the caller unchanged", async () => {
  const healthy = await schedulerCrash();
  expect(healthy.caught).toBe(healthy.original);
  expect(healthy.posts).toHaveLength(1);
  expect(healthy.notices.filter((message) => message.includes("run crashed"))).toHaveLength(1);
  expect(healthy.lines).toEqual([]);

  const failure = new Error("post transport exploded");
  const bothFail = await schedulerCrash(failure, new Error("notify transport exploded"));
  expect(bothFail.caught).toBe(bothFail.original);
  expect((bothFail.caught as Error).stack).toBe(bothFail.original.stack);
  expect((bothFail.caught as Error).cause).toBe(bothFail.cause);
  expect(bothFail.posts).toHaveLength(1);
  expect(bothFail.notices.filter((message) => message.includes("run crashed"))).toHaveLength(1);
  expect(bothFail.lines).toEqual([`tickmarkr: run-end post failed: ${failure.message} — original error: ${bothFail.original.message}`]);
});

const publicationCut = vi.hoisted(() => ({
  next: undefined as { path: string; keep: (bytes: Buffer) => number } | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const appendFileSync: typeof fs.appendFileSync = (path, body, options) => {
    const cut = publicationCut.next;
    if (!cut || path !== cut.path || !fs.existsSync(`${path}.append.stage`)) {
      return fs.appendFileSync(path, body, options);
    }
    publicationCut.next = undefined;
    const bytes = Buffer.from(body);
    fs.appendFileSync(path, bytes.subarray(0, cut.keep(bytes)), options);
    throw new Error("publication cut");
  };
  return { ...fs, appendFileSync, default: { ...fs, appendFileSync } };
});

test("test: the fatal retry shares serialized framing and retains the original fault", () => {
  for (const complete of [false, true]) {
    const { repo } = setupRepo([T("T1")], { tasks: {} });
    const runId = `run-fatal-frame-${complete}`;
    const journal = Journal.create(repo, runId);
    journal.append("run-start", undefined, { runId });
    const path = join(journal.dir, "journal.jsonl");
    const prefix = readFileSync(path);
    publicationCut.next = { path, keep: (bytes) => complete ? bytes.length - 1 : 30 };
    const fault = new Error("original scheduler fault", { cause: new Error("retained cause") });
    expect(recordFatalRunEnd(journal, runId, "integration", fault, undefined, "scheduler")).toEqual({ kind: "incomplete" });
    const reading = readJournalSnapshot(path);
    expect(reading.unreadableLines).toEqual([]);
    expect(reading.events.filter((row) => row.event === "run-end")).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ error: fault.message, fatal: true, phase: "scheduler" }) }),
    ]);
    expect(readFileSync(path).subarray(0, prefix.length)).toEqual(prefix);
    expect(fault.cause).toEqual(new Error("retained cause"));
  }

  for (const cut of ["empty", "prefix", "json"] as const) {
    const { repo } = setupRepo([T("T1")], { tasks: {} });
    const runId = `run-fatal-approval-${cut}`;
    const journal = Journal.create(repo, runId);
    journal.append("run-start", undefined, { runId });
    journal.append("task-human", "T1", { kind: "human-gate" });
    const path = join(journal.dir, "journal.jsonl");
    const park = journal.newestBinding("T1");
    const approval = { by: "operator", via: "cli", reason: "retain the original approval payload", park };
    publicationCut.next = { path, keep: (bytes) => cut === "empty" ? 0 : cut === "prefix" ? 30 : bytes.length - 1 };
    expect(() => journal.append("task-approved", "T1", approval)).toThrow("publication cut");
    const prefix = readFileSync(path);
    expect(readJournalSnapshot(path).events.some((row) => row.event === "task-approved")).toBe(false);

    const fault = new Error("original scheduler fault");
    expect(recordFatalRunEnd(journal, runId, "integration", fault, undefined, "scheduler")).toEqual({ kind: "incomplete" });
    const repaired = readJournalSnapshot(path);
    expect(repaired.unreadableLines).toEqual([]);
    expect(repaired.events.at(-1)).toMatchObject({ event: "run-end", data: { fatal: true, error: fault.message } });
    expect(repaired.events.filter((row) => row.event === "task-approved").map((row) => row.data))
      .toEqual(cut === "json" ? [approval] : []);
    expect(journal.newestBinding("T1")).toEqual(park);
    expect(readFileSync(path).subarray(0, prefix.length)).toEqual(prefix);
  }
});
