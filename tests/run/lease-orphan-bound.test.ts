import * as childProcesses from "node:child_process";
import { realpathSync, unlinkSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import {
  describeLeaseWait, LeaseOrphanTimeout, readHolder, REPOSITORY_LEASE_TOKEN_ENV, repositoryLeasePath, tryReserve, withRepositoryLease,
  type RepositoryLeaseHolder, type RepositoryLeaseOptions,
} from "../../src/run/lease.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// Row 573 (D-2187 add.670): control the process census and clock while using the real lease file and queue.
vi.mock("node:child_process", async (importOriginal) => ({ ...await importOriginal<typeof import("node:child_process")>() }));
beforeAll(async () => { await import("../../src/run/suite-census.js"); }); // warm the diagnostics' lazy import before advancing time
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const deadPid = 2_000_000_000;
const firstPid = deadPid + 1;
const secondPid = deadPid + 2;
const thirdPid = deadPid + 3;

async function reserve(overrides: Partial<RepositoryLeaseHolder> = {}) {
  const repo = makeRepo({ "base.txt": "base" });
  const path = await repositoryLeasePath(repo);
  const holder: RepositoryLeaseHolder = { pid: deadPid, cwd: repo, at: 1, token: "row573", protectOrphans: true, ...overrides };
  expect(tryReserve(path, holder)).toBe(true);
  return { repo, path, holder };
}

function mockCensus(holder: RepositoryLeaseHolder, pids: () => readonly number[]) {
  const cwd = realpathSync(makeTestTempDir("lease-orphan-"));
  const census = vi.spyOn(childProcesses, "execFile").mockImplementation(((file: string, args: string[], _options: childProcesses.ExecFileOptions,
    done: (error: Error | null, stdout: string, stderr: string) => void) => {
    let rows: string[];
    if (file === "ps" && args[0] === "eww") {
      rows = pids().map(pid => `${pid} 1 ${pid} S node ${REPOSITORY_LEASE_TOKEN_ENV}=${holder.token}`);
    } else {
      const requested = args[args.indexOf("-p") + 1]!.split(",").map(Number);
      expect(requested).toEqual([...pids()]);
      rows = requested.map(pid => file === "ps" ? `${pid} node` : `p${pid}\nn${cwd}`);
    }
    queueMicrotask(() => done(null, rows.join("\n"), ""));
    return { pid: deadPid + 4 } as childProcesses.ChildProcess;
  }) as unknown as typeof childProcesses.execFile);
  return { cwd, census };
}

function observeWait(repo: string, opts: RepositoryLeaseOptions = {}) {
  const run = vi.fn(async () => "acquired");
  const settled = vi.fn<(outcome: unknown) => void>();
  void withRepositoryLease(repo, run, { isolated: true, inherited: "", protectOrphans: false, pollMs: 10, ...opts })
    .then(settled, settled);
  return { run, settled };
}

test("a released lease kept by a live protected orphan fails the waiter within the bound naming the orphan's pid and working directory", async () => {
  const { repo, path, holder } = await reserve({ pid: process.pid, ownerReleased: true });
  const { cwd } = mockCensus(holder, () => [firstPid]);
  const { run, settled } = observeWait(repo, { orphanBoundMs: 25, pollMs: 100 });

  await vi.advanceTimersByTimeAsync(24);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledExactlyOnceWith(expect.any(LeaseOrphanTimeout));
  const error = settled.mock.calls[0]![0] as LeaseOrphanTimeout;
  expect(error.holder).toEqual(holder);
  expect(error.blockers).toEqual([{ pid: firstPid, executable: "node", cwd }]);
  expect(error.message).toContain(`pid ${firstPid} node (cwd ${cwd})`);
  expect(run).not.toHaveBeenCalled();
  expect(readHolder(path)).toEqual(holder);
});

test("a change of blockers during the wait does not reset the orphan bound", async () => {
  const { repo, path, holder } = await reserve();
  let pids = [firstPid];
  const { cwd } = mockCensus(holder, () => pids);
  const onWait = vi.fn<NonNullable<RepositoryLeaseOptions["onWait"]>>();
  const { run, settled } = observeWait(repo, { orphanBoundMs: 30, onWait });

  await vi.advanceTimersByTimeAsync(10);
  expect(onWait).toHaveBeenCalledExactlyOnceWith(holder, [{ pid: firstPid, executable: "node", cwd }]);
  pids = [secondPid, thirdPid];
  const current = pids.map(pid => ({ pid, executable: "node", cwd }));
  await vi.advanceTimersByTimeAsync(19);
  expect(onWait).toHaveBeenCalledTimes(2);
  expect(onWait).toHaveBeenLastCalledWith(holder, current);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledExactlyOnceWith(expect.any(LeaseOrphanTimeout));
  const error = settled.mock.calls[0]![0] as LeaseOrphanTimeout;
  expect(error.blockers).toEqual(current);
  for (const pid of pids) expect(error.message).toContain(`pid ${pid} node (cwd ${cwd})`);
  expect(error.message).not.toContain(`pid ${firstPid} `);
  expect(run).not.toHaveBeenCalled();
  expect(readHolder(path)).toEqual(holder);
});

test("the wait line repeats at its interval while the blocker lives", async () => {
  const { repo, holder } = await reserve();
  const { cwd } = mockCensus(holder, () => [firstPid]);
  const stop = new AbortController();
  const onWait = vi.fn<NonNullable<RepositoryLeaseOptions["onWait"]>>();
  const { settled } = observeWait(repo, { waitRepeatMs: 25, pollMs: 100, onWait, signal: stop.signal });

  await vi.advanceTimersByTimeAsync(24);
  const blockers = [{ pid: firstPid, executable: "node", cwd }];
  expect(onWait).toHaveBeenCalledExactlyOnceWith(holder, blockers);
  await vi.advanceTimersByTimeAsync(1);
  expect(onWait.mock.calls).toEqual([[holder, blockers], [holder, blockers]]);
  for (const [owner, left] of onWait.mock.calls) {
    expect(describeLeaseWait(owner, left)).toContain("tickmarkr unlock --runner-lease");
  }
  await vi.advanceTimersByTimeAsync(24);
  expect(onWait).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(onWait).toHaveBeenCalledTimes(3);

  stop.abort();
  await vi.advanceTimersByTimeAsync(25);
  expect(settled).toHaveBeenCalledExactlyOnceWith(stop.signal.reason);
});

test("a lease held by a live owner never starts the orphan bound and a free lease is acquired at once", async () => {
  const { repo, path, holder } = await reserve({ pid: process.pid });
  const { census } = mockCensus(holder, () => []);
  const stop = new AbortController();
  const onWait = vi.fn<NonNullable<RepositoryLeaseOptions["onWait"]>>();
  const { run, settled } = observeWait(repo, { orphanBoundMs: 5, waitRepeatMs: 20, onWait, signal: stop.signal });

  await vi.advanceTimersByTimeAsync(45);
  expect(onWait.mock.calls).toEqual([[holder, undefined], [holder, undefined], [holder, undefined]]);
  expect(settled).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(census).not.toHaveBeenCalled();
  stop.abort(new Error("caller ceiling"));
  await vi.advanceTimersByTimeAsync(5);
  expect(settled).toHaveBeenCalledExactlyOnceWith(stop.signal.reason);
  expect(readHolder(path)).toEqual(holder);

  unlinkSync(path);
  onWait.mockClear();
  const free = observeWait(repo, { orphanBoundMs: 5, onWait });
  await vi.advanceTimersByTimeAsync(0);
  expect(free.settled).toHaveBeenCalledExactlyOnceWith("acquired");
  expect(onWait).not.toHaveBeenCalled();
  expect(readHolder(path)).toBeUndefined();
});
