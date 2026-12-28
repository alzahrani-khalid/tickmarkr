import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { run } from "../../src/cli/commands/run.js";
import { setOnLiveRun } from "../../src/cli/commands/run-set.js";
import { status } from "../../src/cli/commands/status.js";
import { graphDefinitionHash, loadGraph, tickmarkrDir } from "../../src/graph/graph.js";
import { Journal } from "../../src/run/journal.js";
import { acquireRunLock, releaseRunLock, runLockOwner } from "../../src/run/lock.js";
import { setupRepo, T } from "../helpers/tmprepo.js";

const locked: string[] = [];
afterEach(() => { for (const repo of locked.splice(0)) releaseRunLock(repo); });

/** A run whose daemon is this test: it holds the lock and answers only when the test does. */
function liveRun(policy: Record<string, unknown> = { concurrency: 1, concurrencyDecision: { requested: 1, source: "config" } }) {
  const { repo } = setupRepo([T("A"), T("B")], {});
  const journal = Journal.create(repo, "run-live");
  journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(loadGraph(repo)), effectivePolicy: policy, pid: process.pid });
  acquireRunLock(repo, "run-live");
  locked.push(repo);
  return { repo, journal, asked: () => journal.read().filter((e) => e.event === "concurrency-set") };
}

test("run --set asks the live run once, starts nothing, and says that the run has not answered yet", async () => {
  const { repo, journal, asked } = liveRun();
  const before = journal.read().length;
  expect(await setOnLiveRun("concurrency=3", repo, 0)).toMatch(/^run run-live was asked for concurrency 3 and has not answered yet/);
  expect(asked().map((e) => e.data)).toEqual([{ requested: 3, pid: process.pid, ask: expect.any(String) }]);
  expect(journal.read()).toHaveLength(before + 1);
  expect(runLockOwner(repo)).toMatchObject({ runId: "run-live", pid: process.pid, live: true });
  expect(await status(["run-live"], repo)).toContain("concurrency 3 asked, not yet in force");
});

test("the command itself takes --set, and answers with what the run did", async () => {
  const { repo, journal, asked } = liveRun();
  const said = run(["--set", "concurrency=auto"], repo);
  while (asked().length === 0) await new Promise((go) => setTimeout(go, 10));
  journal.append("concurrency-changed", undefined, { from: 3, to: 1, request: 99, inflight: 1 }); // the answer to somebody else
  journal.append("concurrency-changed", undefined, { from: 1, to: 2, request: 2, inflight: 1 });
  expect(await said).toEqual({ out: "run run-live now works on 2 tasks at once (was 1); tasks already running go on", code: 0 });
});

test("the answer is found by the request's own line, and tells of a later request that changed it again", async () => {
  const { repo, journal, asked } = liveRun();
  appendFileSync(join(journal.dir, "journal.jsonl"), "\n"); // a blank line: the request is the second row and the third line
  const said = setOnLiveRun("concurrency=2", repo);
  while (asked().length === 0) await new Promise((go) => setTimeout(go, 10));
  journal.append("concurrency-set", undefined, { requested: 4 });
  journal.append("concurrency-changed", undefined, { from: 1, to: 2, request: 3, inflight: 1 });
  journal.append("concurrency-changed", undefined, { from: 2, to: 4, request: 4, inflight: 1 });
  expect(await said).toBe("run run-live went to 2 at once (was 1), and a later request has made it 4; tasks already running go on");
});

test("a run that has not recorded its start yet, or has ended and is closing, is not asked", async () => {
  const { repo, journal, asked } = liveRun();
  journal.append("run-end", undefined, { fatal: true });
  await expect(setOnLiveRun("concurrency=2", repo, 0)).rejects.toThrow("run run-live has ended and is closing, so nothing was changed. To continue it: tickmarkr resume run-live --concurrency 2");
  // The lock is a resume's by now: that one is starting, and the end on record is the session's before it.
  const lock = join(tickmarkrDir(repo), "graph.lock");
  const own = readFileSync(lock, "utf8");
  writeFileSync(lock, JSON.stringify({ ...JSON.parse(own), pid: process.ppid }));
  const answered = setOnLiveRun("concurrency=2", repo, 0);
  await expect(answered).rejects.toThrow("run run-live is still starting, so nothing was changed. Ask again in a moment");
  writeFileSync(lock, own);
  // A resume holds the lock before its own start is on record.
  journal.append("run-resume", undefined, { effectivePolicy: { concurrencyDecision: { requested: 3, source: "flag" } }, pid: process.pid + 1 });
  await expect(setOnLiveRun("concurrency=2", repo, 0)).rejects.toThrow("run run-live is still starting, so nothing was changed. Ask again in a moment");
  expect(asked()).toEqual([]);
});

test("a run that has the lock and no journal yet is starting", async () => {
  const { repo } = setupRepo([T("A")], {});
  acquireRunLock(repo, "run-new");
  locked.push(repo);
  await expect(setOnLiveRun("concurrency=2", repo, 0)).rejects.toThrow("run run-new is still starting, so nothing was changed. Ask again in a moment");
});

test("a run that failed is over once its end is on record, though it still holds the lock; the newest request is what a resume takes", async () => {
  const { repo, journal, asked } = liveRun();
  const said = setOnLiveRun("concurrency=2", repo);
  while (asked().length === 0) await new Promise((go) => setTimeout(go, 10));
  journal.append("concurrency-set", undefined, { requested: 4 });
  journal.append("run-end", undefined, { fatal: true });
  await expect(said).rejects.toThrow("run run-live stopped before it answered. A plain `tickmarkr resume run-live` takes concurrency 4");
});

test("a run that took the request and has stopped by the time it is read is not said to work on", async () => {
  const { repo, journal, asked } = liveRun();
  const said = setOnLiveRun("concurrency=3", repo);
  while (asked().length === 0) await new Promise((go) => setTimeout(go, 10));
  journal.append("concurrency-changed", undefined, { from: 1, to: 3, request: 2, inflight: 0 });
  journal.append("run-end", undefined, {});
  expect(await said).toBe("run run-live went to 3 at once (was 1) and has stopped since. A plain `tickmarkr resume run-live` takes concurrency 3");
});

test("an answer from before a resume is not told as the count of the session that is on now", async () => {
  const { repo, journal, asked } = liveRun();
  const said = setOnLiveRun("concurrency=3", repo);
  while (asked().length === 0) await new Promise((go) => setTimeout(go, 10));
  journal.append("concurrency-changed", undefined, { from: 1, to: 3, request: 2, inflight: 0 });
  journal.append("run-end", undefined, {});
  journal.append("run-resume", undefined, { effectivePolicy: { concurrency: 1, concurrencyDecision: { requested: 1, source: "flag" } }, pid: process.pid });
  expect(await said).toBe("run run-live went to 3 at once (was 1) and has been resumed since. A plain `tickmarkr resume run-live` takes concurrency 1");
});

test("a request the run refused is an error with the run's reason", async () => {
  const { repo, journal, asked } = liveRun();
  const said = setOnLiveRun("concurrency=3", repo);
  while (asked().length === 0) await new Promise((go) => setTimeout(go, 10));
  journal.append("concurrency-set-refused", undefined, { request: 2, reason: "resumed with --concurrency 1 after it" });
  await expect(said).rejects.toThrow("run run-live did not take concurrency 3: resumed with --concurrency 1 after it");
});

test("a run that stops before it answers is told apart from a slow one, and its resume keeps the request", async () => {
  const { repo, asked } = liveRun();
  const said = setOnLiveRun("concurrency=2", repo);
  while (asked().length === 0) await new Promise((go) => setTimeout(go, 10));
  releaseRunLock(repo);
  await expect(said).rejects.toThrow("run run-live stopped before it answered. A plain `tickmarkr resume run-live` takes concurrency 2");
});

test("a value or a name it does not know, and any other option beside it, is refused with nothing asked", async () => {
  const { repo, asked } = liveRun();
  for (const bad of ["concurrency=0", "concurrency=1.5", "concurrency=", "concurrency", "driver=rex", "xconcurrency=2", "concurrency=2 "]) {
    await expect(run(["--set", bad], repo), bad).rejects.toThrow("is not a setting a live run takes; usage: tickmarkr run --set concurrency=<N|auto>");
  }
  await expect(run(["--set", "concurrency=2", "--driver", "subprocess"], repo)).rejects.toThrow("--set changes the live run and starts none, so it takes no --driver");
  expect(asked()).toEqual([]);
});

test("with no live run nothing is asked, and the answer names the resume that takes a count", async () => {
  const { repo, asked } = liveRun();
  releaseRunLock(repo);
  await expect(run(["--set", "concurrency=2"], repo)).rejects.toThrow("no run is known to be live in this repository, so nothing was changed. To continue a stopped run with another count: tickmarkr resume <run-id> --concurrency 2");
  // The lock of a daemon that died: no process has this pid.
  acquireRunLock(repo, "run-live");
  const lock = join(tickmarkrDir(repo), "graph.lock");
  writeFileSync(lock, JSON.stringify({ ...JSON.parse(readFileSync(lock, "utf8")), pid: 2 ** 22 + 1 }));
  await expect(run(["--set", "concurrency=2"], repo)).rejects.toThrow(/nothing was changed.*tickmarkr resume run-live --concurrency 2/s);
  expect(asked()).toEqual([]);
});

test("a run of an older tickmarkr, which would never act on it, is not asked", async () => {
  const { repo, asked } = liveRun({ concurrency: 1 });
  await expect(run(["--set", "concurrency=2"], repo)).rejects.toThrow(/older tickmarkr.*tickmarkr resume run-live --concurrency 2/s);
  expect(asked()).toEqual([]);
});

test("run and resume refuse a count that is none", async () => {
  const { repo } = setupRepo([T("A")], {});
  await expect(run(["--concurrency", "0"], repo)).rejects.toThrow("--concurrency must be a positive integer or auto (got 0)");
  const { resume } = await import("../../src/cli/commands/resume.js");
  await expect(resume(["run-x", "--concurrency", "two"], repo)).rejects.toThrow("--concurrency must be a positive integer or auto (got two)");
});
