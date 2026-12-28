import { execFileSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { gitHead } from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { readGroupLeader, readOwnedProcessGroup, reapOwnedProcessGroup, workerReapHost, type ReapProcess } from "../../src/run/stall.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

/** The pid of a program that leads its own group in `cwd` and is no child of this process: a reap spares those. It ends by itself. */
const program = (cwd: string): number => Number(execFileSync(process.execPath, ["-e",
  `const child = require("node:child_process").spawn("sleep", ["45"], { detached: true, stdio: "ignore" }); child.unref(); console.log(child.pid);`], { cwd, encoding: "utf8" }));
const runs = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const EARLIER = "Mon Jun  1 09:00:00 2026";
/** The group's files, as a dispatch shell wrote them: with the leader that has the number now, or one that had it earlier. */
function recorded(file: string, group: number, leader?: string): string {
  writeFileSync(file, `${group}\n`);
  writeFileSync(`${file}.leader`, leader === undefined ? execFileSync("ps", ["-o", "pid=,lstart=", "-p", String(group)], { encoding: "utf8" }) : `${group} ${leader}\n`);
  return file;
}
afterEach(() => { vi.restoreAllMocks(); });

test("a group with another leader than the recorded one is another program's, and is left alone", async () => {
  const cwd = realpathSync(makeTestTempDir("tickmarkr-group-"));
  const reap = async (leader?: string) => {
    const pid = program(cwd);
    const file = recorded(join(cwd, "T1-a0.sh.n0.pgid"), pid, leader);
    const survivors = await reapOwnedProcessGroup(readOwnedProcessGroup(file), cwd, {
      marker: join(cwd, "T1-a0.sh"), leader: readGroupLeader(file), strays: [], excludedGroups: [], excludedWorktrees: [] });
    if (leader === undefined) await vi.waitFor(() => expect(runs(pid)).toBe(false), { timeout: 5_000 });
    return { survivors, runs: runs(pid) };
  };
  expect(await reap(EARLIER)).toEqual({ survivors: [], runs: true });
  expect(await reap()).toEqual({ survivors: [], runs: false }); // the worker's own group
}, 60_000);

test("a member whose leader has ended is still the worker's, and a number without a recorded leader speaks for itself", async () => {
  const cwd = realpathSync(makeTestTempDir("tickmarkr-group-"));
  const row = (pid: number, startedAt: string): ReapProcess => ({ pid, ppid: 1, group: 90_000_001, session: "1", identity: `${pid}:${startedAt}`, command: "tool", startedAt });
  const late = "Mon Dec 28 11:00:00 2026";
  const targets = async (rows: ReapProcess[], leader?: string) => {
    const killed: number[] = [];
    vi.spyOn(workerReapHost, "snapshot").mockImplementation(async () => rows.filter(({ pid }) => !killed.includes(pid)));
    vi.spyOn(workerReapHost, "inspect").mockResolvedValue({ cwd });
    vi.spyOn(workerReapHost, "identity").mockImplementation(async (pid) => rows.find((one) => one.pid === pid && !killed.includes(pid))?.identity);
    vi.spyOn(workerReapHost, "kill").mockImplementation((pid) => { killed.push(pid); });
    await reapOwnedProcessGroup(90_000_001, cwd, { marker: "/nowhere/T1-a0.sh", leader, strays: [], excludedGroups: [], excludedWorktrees: [] });
    return killed;
  };
  expect(await targets([row(90_000_002, late)], EARLIER)).toEqual([-90_000_001, 90_000_002]);
  expect(await targets([row(90_000_001, late), row(90_000_002, late)], EARLIER)).toEqual([]);
  expect(await targets([row(90_000_001, late), row(90_000_002, late)], "")).toEqual([]); // it had ended before the worker began
  expect(await targets([row(90_000_001, late)], "Mon Dec 28 11:00:01 2026")).toEqual([-90_000_001, 90_000_001]);
  expect(await targets([row(90_000_001, late)])).toEqual([-90_000_001, 90_000_001]);
}, 60_000);

test("a resume leaves a person's program in the task's checkout alone when it has the number of the worker's ended group", async () => {
  const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [{ shell: `echo again > again.txt && ${COMMIT} again`, result: { ok: true, summary: "again" } }] } });
  const runId = "run-reused";
  const cwd = await new SubprocessDriver().worktree(repo, `tickmarkr/${runId}--T1`, await gitHead(repo));
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, { baseRef: await gitHead(repo), commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  const dispatchScript = join(journal.dir, "T1-a0.sh");
  writeFileSync(dispatchScript, "true\n");
  const theirs = program(cwd);
  recorded(`${dispatchScript}.a1b2c3d4.pgid`, theirs, EARLIER);
  const assignment = { adapter: "fake", model: "fake-2", channel: "api", tier: "mid" };
  journal.append("task-dispatch", "T1", { assignment, attempt: 0, workerDispatchOrdinal: 0, retryMode: "fresh" });
  journal.append("worker-launch", "T1", { attempt: 0, retryMode: "fresh", nonce: "a1b2c3d4", dispatchScript, driver: "subprocess", slot: { id: "pane", name: "T1-worker-fake-a0-reused", cwd } });
  journal.append("worker-result", "T1", { ok: false, summary: "cut", deviations: [], finished: false, exitCode: 0, mode: "print" });
  expect((await runDaemon(repo, { adapters: [fake], runId, resume: true })).done).toEqual(["T1"]);
  expect(journal.read().find((e) => e.event === "worker-process-reaped" && e.data.processGroup === theirs)!.data).toMatchObject({ survivors: [] });
  expect(runs(theirs)).toBe(true);
}, 120_000);
