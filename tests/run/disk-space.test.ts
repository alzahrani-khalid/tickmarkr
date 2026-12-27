import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { wait } from "../../src/cli/commands/wait.js";
import { status } from "../../src/cli/commands/status.js";
import { tickmarkrDir } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { addDetachedWorktree, createWorktree } from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { openVerificationCheckout } from "../../src/run/verification-checkout.js";
import { diskSpaceLow, requireDiskSpace } from "../../src/run/disk-space.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const volume = vi.hoisted(() => ({ statfs: undefined as undefined | (() => unknown) }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const statfsSync = ((...args: Parameters<typeof fs.statfsSync>) => volume.statfs ? volume.statfs() : fs.statfsSync(...args)) as typeof fs.statfsSync;
  return { ...fs, statfsSync, default: { ...fs, statfsSync } };
});

const full = () => vi.stubEnv("TICKMARKR_MIN_FREE_MIB", "999999999");
const space = () => vi.stubEnv("TICKMARKR_MIN_FREE_MIB", "1");
const fixture = () => setupRepo([T("T1", { files: ["ok.txt"] })],
  { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } });
afterEach(() => { vi.unstubAllEnvs(); volume.statfs = undefined; });

test("a volume that cannot be measured never blocks work, while a measured full one does at any reserve", () => {
  vi.stubEnv("TICKMARKR_MIN_FREE_MIB", "1");
  for (const statfs of [() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); }, () => ({ bavail: 0n, bsize: 4096n, blocks: 0n })]) {
    volume.statfs = statfs;
    expect(diskSpaceLow(tmpdir())).toBe(false);
    expect(() => requireDiskSpace(tmpdir(), "start")).not.toThrow();
  }
  volume.statfs = () => ({ bavail: 0n, bsize: 4096n, blocks: 1000n });
  expect(diskSpaceLow(tmpdir())).toBe(true);
  expect(() => requireDiskSpace(tmpdir(), "start")).toThrow(/0 MiB free/);
});

test("low space holds new tasks while a running worker finishes, and dispatches them once space returns", async () => {
  const release = join(makeTestTempDir("disk-hold-"), "release");
  const work = (file: string, wait = "") => [{ shell: `${wait}echo ok > ${file} && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }];
  const { repo, fake } = setupRepo([T("T1", { files: ["one.txt"] }), T("T2", { files: ["two.txt"] }), T("T3", { files: ["three.txt"], deps: ["T2"] })],
    { tasks: { T1: work("one.txt", `while [ ! -f '${release}' ]; do sleep 0.1; done; `), T2: work("two.txt"), T3: work("three.txt") } }, "concurrency: 2");
  const runId = "run-disk-hold";
  const held = vi.spyOn(console, "error").mockImplementation(() => {});
  space();
  const summary = await runDaemon(repo, { runId, adapters: [fake], narrate(row) {
    if (row.event !== "task-done" || row.taskId !== "T2") return;
    full();
    setTimeout(() => { space(); writeFileSync(release, ""); }, 3000);
  } });
  expect([...summary.done].sort()).toEqual(["T1", "T2", "T3"]);
  const events = Journal.open(repo, runId).read();
  expect(events.filter(e => e.event === "disk-space-pause")).toEqual([]);
  expect(events.filter(e => e.event === "worker-launch" && e.taskId === "T1")).toHaveLength(1);
  expect(held.mock.calls.filter(([line]) => String(line).includes("no new attempt starts"))).toHaveLength(1);
  held.mockRestore();
}, 60_000);

test("a repair waits for space instead of ending the other worker, and pauses once every running task waits", async () => {
  const release = join(makeTestTempDir("disk-repair-"), "release");
  const good = (file: string, wait = "") => ({ shell: `${wait}echo ok > ${file} && ${COMMIT} ok`, result: { ok: true, summary: "ok" } });
  for (const freed of [true, false]) {
    const { repo, fake } = setupRepo([T("T1", { files: ["one.txt"] }), T("T2", { files: ["two.txt"] })],
      { tasks: { T1: [good("one.txt", `while [ ! -f '${release}${freed}' ]; do sleep 0.1; done; `)],
        T2: [{ shell: `echo no > outside.txt && ${COMMIT} no`, result: { ok: true, summary: "no" } }, { shell: `git rm -q outside.txt && echo ok > two.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } }, "concurrency: 2");
    let filled = false;
    const runId = "run-disk-repair-" + freed;
    vi.spyOn(console, "error").mockImplementation(() => {});
    space();
    const running = runDaemon(repo, { runId, adapters: [fake], narrate(row) {
      if (row.event !== "gate-result" || row.taskId !== "T2" || row.data.pass !== false || filled) return;
      filled = true;
      full();
      setTimeout(() => { if (freed) space(); writeFileSync(release + freed, ""); }, 3000);
    } });
    if (freed) expect([...(await running).done].sort()).toEqual(["T1", "T2"]);
    else await expect(running).rejects.toThrow(/tickmarkr resume/);
    const events = Journal.open(repo, runId).read();
    expect(events.filter(e => e.event === "disk-space-pause")).toHaveLength(freed ? 0 : 1);
    expect(events.filter(e => e.event === "worker-result" && e.taskId === "T1" && e.data.ok === true)).toHaveLength(1);
  }
}, 90_000);

test("low space refuses startup before a graph mutation or a new engagement and names the amounts", async () => {
  const { repo, fake } = fixture();
  const state = tickmarkrDir(repo);
  const before = readFileSync(join(state, "graph.json"));
  full();
  await expect(runDaemon(repo, { adapters: [fake], runId: "run-low" })).rejects.toThrow(/free.*999999999 MiB.*tickmarkr clean/i);
  expect(readFileSync(join(state, "graph.json"))).toEqual(before);
  expect(existsSync(join(state, "graph.lock"))).toBe(false);
  expect(existsSync(join(state, "runs", "run-low"))).toBe(false);
});

test("a change in free space stops before dispatch and resumes the same run without a failure or repair", async () => {
  const { repo, fake } = fixture();
  const runId = "run-disk-pause";
  space();
  await expect(runDaemon(repo, { runId, adapters: [fake], narrate(row) {
    if (row.event === "run-start") full();
  } })).rejects.toThrow(/tickmarkr resume run-disk-pause/);
  const journal = Journal.open(repo, runId);
  const events = journal.read();
  expect(events.filter(e => e.event === "disk-space-pause")).toHaveLength(1);
  expect(events.filter(e => ["task-failed", "repair-attempt", "task-human", "worker-launch", "task-dispatch", "run-end"].includes(e.event))).toEqual([]);
  expect(existsSync(join(tickmarkrDir(repo), "graph.lock"))).toBe(false);
  expect(await status([runId, "--oneline"], repo)).toContain("tickmarkr resume run-disk-pause");
  const snapshot = JSON.parse(await status([runId, "--json"], repo));
  expect(snapshot).toMatchObject({ daemon: "dead", lifecycle: "PARTIAL", runtimeStop: expect.stringContaining("tickmarkr resume"), verdict: { green: false, fatal: false } });
  const wake = await wait([runId, "--json", "--timeout", "0s"], repo);
  expect(wake.code).toBe(5);
  expect(JSON.parse(wake.out)).toMatchObject({ cause: "disk-space-pause", snapshot: { runtimeStop: snapshot.runtimeStop, verdict: { green: false } } });
  await expect(runDaemon(repo, { runId, resume: true, adapters: [fake] })).rejects.toThrow(/free/i);
  expect(journal.read()).toEqual(events);
  space();
  expect((await runDaemon(repo, { runId, resume: true, adapters: [fake] })).done).toEqual(["T1"]);
  expect(journal.read().filter(e => e.event === "task-dispatch")).toHaveLength(1);
  expect(await status([runId, "--oneline"], repo)).not.toContain("disk space");
});

test("branch, focused, verification and baseline checkout creation all protect the destination volume", async () => {
  const { repo } = fixture();
  full();
  const created = vi.fn();
  const detached = join(repo, "not-created");
  await expect(createWorktree(repo, "tickmarkr/run-low--T1", "HEAD")).rejects.toThrow(/disk space/i);
  await expect(addDetachedWorktree(repo, detached, "HEAD")).rejects.toThrow(/disk space/i);
  await expect(openVerificationCheckout(repo, "HEAD", created)).rejects.toThrow(/disk space/i);
  expect(created).not.toHaveBeenCalled();
  expect(existsSync(detached)).toBe(false);
});

test("low disk after the merge leaves verification pending, then proves the same tip once without a new worker", async () => {
  const { repo, fake } = setupRepo([T("T1", { files: ["ok.txt"] })],
    { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } },
    'gates: { lint: "true" }');
  const runId = "run-disk-verify";
  space();
  await expect(runDaemon(repo, { runId, adapters: [fake], narrate(row) {
    if (row.event === "merge") full();
  } })).rejects.toThrow(/tickmarkr resume run-disk-verify/);
  const journal = Journal.open(repo, runId);
  const events = journal.read();
  expect(events.filter(e => e.event === "disk-space-pause")).toHaveLength(1);
  expect(events.filter(e => ["task-failed", "repair-attempt", "task-human", "run-end"].includes(e.event))).toEqual([]);
  expect(events.filter(e => e.event === "tip-identity-close" && e.data.disposition === "passed")).toEqual([]);
  expect(existsSync(join(tickmarkrDir(repo), "graph.lock"))).toBe(false);
  space();
  const resumed = await runDaemon(repo, { runId, resume: true, adapters: [fake] });
  expect(resumed).toMatchObject({ done: ["T1"], tipVerify: "passed" });
  for (const name of ["merge", "task-dispatch", "run-end"]) expect(journal.read().filter(e => e.event === name)).toHaveLength(1);
});
