import * as childProcesses from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { TestProject } from "vitest/node";
import vitestLease from "../../scripts/vitest-lease.js";
import { ExecutionBudgetExceeded, withExecutionBudget } from "../../src/run/execution-budget.js";
import {
  LeaseOrphanTimeout, readHolder, REPOSITORY_LEASE_ORPHAN_BOUND_MS, REPOSITORY_LEASE_TOKEN_ENV,
  REPOSITORY_LEASE_WAIT_REPEAT_MS, repositoryLeasePath, tryReserve, withRepositoryLease, type RepositoryLeaseHolder,
} from "../../src/run/lease.js";
import { withVerificationJob } from "../../src/run/verification-job.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// Shorten the exported caller settings only. The real lease keeps its own defaults if a caller omits either option.
vi.mock("../../src/run/lease.js", async (original) => {
  const lease = await original<typeof import("../../src/run/lease.js")>();
  return { ...lease, REPOSITORY_LEASE_ORPHAN_BOUND_MS: 60, REPOSITORY_LEASE_WAIT_REPEAT_MS: 20,
    withRepositoryLease: vi.fn(lease.withRepositoryLease) };
});
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>() }));
beforeAll(async () => { await import("../../src/run/suite-census.js"); });
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
  vi.stubEnv(REPOSITORY_LEASE_TOKEN_ENV, undefined);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function reserve(released: boolean) {
  const repo = makeRepo();
  const path = await repositoryLeasePath(repo);
  const holder: RepositoryLeaseHolder = { pid: process.pid, cwd: repo, token: "lease-caller-fixture", at: 1,
    protectOrphans: true, ...(released ? { ownerReleased: true } : {}) };
  expect(tryReserve(path, holder)).toBe(true);
  return { repo, path, holder };
}

function orphanCensus(holder: RepositoryLeaseHolder) {
  const cwd = realpathSync(makeTestTempDir("lease-blockers-"));
  const blockers = [{ pid: 2_000_000_001, executable: "node", cwd }, { pid: 2_000_000_002, executable: "sh", cwd }];
  vi.spyOn(childProcesses, "execFile").mockImplementation(((file: string, args: string[], _options: unknown,
    done: (error: null, stdout: string, stderr: string) => void) => {
    const rows = blockers.map(b => {
      if (file === "lsof") return `p${b.pid}\nn${b.cwd}`;
      if (args[0] === "eww") return `${b.pid} 1 ${b.pid} S ${b.executable} ${REPOSITORY_LEASE_TOKEN_ENV}=${holder.token}`;
      return `${b.pid} ${b.executable}`;
    });
    queueMicrotask(() => done(null, rows.join("\n"), ""));
    return { pid: 2_000_000_003 };
  }) as typeof childProcesses.execFile);
  return blockers;
}

test("a verification job that meets the orphan bound returns an infrastructure result naming the blockers and starts no suite", async () => {
  const { repo, path, holder } = await reserve(true);
  const blockers = orphanCensus(holder);
  const reportPath = join(repo, "suite.json");
  const run = vi.fn(async () => ({ pass: true, meta: {} }));
  const job = withVerificationJob("vitest run", repo, reportPath, { subjectCommit: "candidate" }, run);
  const [result] = await Promise.all([job, vi.advanceTimersByTimeAsync(REPOSITORY_LEASE_ORPHAN_BOUND_MS)]);

  expect(withRepositoryLease).toHaveBeenCalledWith(repo, expect.any(Function), expect.objectContaining({
    orphanBoundMs: REPOSITORY_LEASE_ORPHAN_BOUND_MS, waitRepeatMs: REPOSITORY_LEASE_WAIT_REPEAT_MS,
  }));
  expect(result).toMatchObject({ pass: false, kind: "infra", classification: "infra", phaseCapacities: [],
    meta: { infra: true, retryable: false, blockers } });
  for (const b of blockers) expect(result).toMatchObject({ details: expect.stringContaining(`pid ${b.pid} ${b.executable} (cwd ${b.cwd})`) });
  const report = JSON.parse(readFileSync(`${reportPath}.job.json`, "utf8"));
  expect(report).toMatchObject({ state: "failed", phases: [], waitingOn: { ...holder, blockers } });
  expect(report).not.toHaveProperty("repositoryAdmittedAt");
  expect(run).not.toHaveBeenCalled();
  expect(existsSync(reportPath)).toBe(false);
  expect(readHolder(path)).toEqual(holder);
});

test("the vitest lease entry repeats its wait line and fails its run naming the orphan when the bound expires", async () => {
  const { repo, holder } = await reserve(true);
  const blockers = orphanCensus(holder);
  vi.spyOn(process, "cwd").mockReturnValue(repo);
  vi.stubEnv("TICKMARKR_SEAT", "worker");
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const onClose = vi.fn();
  const setup = vitestLease({ vitest: { onClose } } as unknown as TestProject);
  const failure = expect(setup).rejects.toMatchObject({ name: LeaseOrphanTimeout.name, blockers });
  await vi.advanceTimersByTimeAsync(REPOSITORY_LEASE_WAIT_REPEAT_MS - 1);
  expect(stderr).toHaveBeenCalledTimes(1);
  const [line] = stderr.mock.calls[0]!;
  expect(line).toContain("vitest waits for this repository's runner lease");
  await vi.advanceTimersByTimeAsync(1);
  expect(stderr.mock.calls).toEqual([[line], [line]]);
  await vi.advanceTimersByTimeAsync(REPOSITORY_LEASE_ORPHAN_BOUND_MS - REPOSITORY_LEASE_WAIT_REPEAT_MS);
  await failure;
  for (const b of blockers) {
    const name = `pid ${b.pid} ${b.executable} (cwd ${b.cwd})`;
    expect(line).toContain(name);
    expect(stderr).toHaveBeenLastCalledWith(expect.stringContaining(name));
  }
  expect(onClose).not.toHaveBeenCalled();
});

test("a verification job waiting on a live holder past the orphan bound keeps waiting under its own ceiling", async () => {
  const { repo, path, holder } = await reserve(false);
  const reportPath = join(repo, "suite.json");
  const run = vi.fn(async () => ({ pass: true, meta: {} }));
  const ceiling = REPOSITORY_LEASE_ORPHAN_BOUND_MS * 2;
  const job = withExecutionBudget({ taskId: "T1", limitMs: ceiling, readEvents: () => [], append: () => {} },
    () => withVerificationJob("vitest run", repo, reportPath, { subjectCommit: "candidate" }, run));
  const failure = expect(job).rejects.toBeInstanceOf(ExecutionBudgetExceeded);
  await vi.advanceTimersByTimeAsync(ceiling - 1);
  const report = () => JSON.parse(readFileSync(`${reportPath}.job.json`, "utf8"));
  expect(report()).toMatchObject({ state: "queued", phases: [], waitingOn: holder });
  await vi.advanceTimersByTimeAsync(1);
  await failure;
  expect(report().state).toBe("cancelled");
  expect(run).not.toHaveBeenCalled();
  expect(readHolder(path)).toEqual(holder);
});
