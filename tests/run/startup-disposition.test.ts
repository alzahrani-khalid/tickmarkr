import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { parseQwenResult } from "../../src/adapters/qwen.js";
import { setStartupBannersForTests } from "../../src/adapters/startup-banners.js";
import { shq, type Assignment } from "../../src/adapters/types.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import type { Slot } from "../../src/drivers/types.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { gitHead, runWithForkBudget } from "../../src/run/git.js";
import { interruptedAttempt, Journal, type JournalEvent } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const banner = "Not logged in. Please run /login to authenticate.";
const banners = [/^Not logged in\. Please run \/login to authenticate\.$/];
const failedLaunch = (text = banner) => ({ shell: `printf '%s\\n' ${shq(text)}; exit 1` });
const noTrailer = { shell: "echo ordinary work; exit 0" };
const task = (id: string, deps: string[] = []) => T(id, { deps,
  gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
  acceptance: [{ oracle: "command", command: `test -f ${id}.txt` }],
});
const finish = (id: string) => ({ shell: `echo done > ${id}.txt && ${COMMIT} ${id}`, result: { ok: true, summary: id } });
const pool = (channels: string[]) => `routing:\n  map:\n    implement:\n      pool: { mode: ordered, channels: [${channels.join(", ")}] }\n`;
const fake1: Assignment = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
const fake2: Assignment = { adapter: "fake", model: "fake-2", channel: "api", tier: "frontier" };
const rowsOf = (rows: JournalEvent[], event: string) => rows.filter(e => e.event === event);
const dispatches = (rows: JournalEvent[]) => rowsOf(rows, "task-dispatch")
  .map(e => [e.taskId, e.data.attempt, (e.data.assignment as Assignment).model]);
const evidence = { matchedBytes: banner, offset: 0, row: banner, rowNumber: 1 };

test("a banner-matched startup failure reaps the attempt uncharged and skips its channel for that task only, leaving the no-trailer streak unchanged", async () => {
  // Sandwich the banner between two real no-trailer windows on fake-1. Advancing the
  // streak demotes it on T1. Resetting it prevents the expected demotion on T2.
  const { repo, fake } = setupRepo([task("T1"), task("T2", ["T1"])], {
    tasks: { T1: [noTrailer, failedLaunch(), finish("T1")], T2: [noTrailer, finish("T2")] },
    consult: { action: "retry", notes: "retry this window" },
  }, "gates: { test: 'test -f base.txt' }\n");
  setStartupBannersForTests(fake, banners);
  const runId = "run-suspect-streak";
  const summary = await runDaemon(repo, { adapters: [fake], runId });
  expect(summary.done).toEqual(["T1", "T2"]);
  const j = Journal.open(repo, runId);
  const rows = j.read();
  expect(rows.find((e) => e.event === "run-start")?.data.commands).toMatchObject({ test: "test -f base.txt" });
  expect(dispatches(rows)).toEqual([
    ["T1", 0, "fake-1"], ["T1", 1, "fake-1"], ["T1", 1, "fake-2"],
    ["T2", 0, "fake-1"], ["T2", 1, "fake-2"],
  ]);
  expect(rowsOf(rows, "channel-exclusion")).toEqual([]);
  expect(rowsOf(rows, "channel-demotion")).toMatchObject([{ taskId: "T2", data: { channel: "fake:fake-1", streak: 2 } }]);
  const suspects = rowsOf(rows, "channel-suspect");
  expect(suspects).toHaveLength(1);
  const launch = rowsOf(rows, "worker-launch")[1]!;
  expect(suspects[0]).toMatchObject({ taskId: "T1", data: {
    attempt: 1, workerDispatchOrdinal: 1, channel: "fake:fake-1", nonce: launch.data.nonce,
    evidence: { matchedBytes: banner, row: banner },
  } });
  const end = rows.slice(rows.indexOf(launch) + 1, rows.indexOf(rowsOf(rows, "task-dispatch")[2]!));
  expect(end.filter(e => ["channel-suspect", "worker-reaped-before-harvest", "worker-result"].includes(e.event))
    .map(e => e.event)).toEqual(["channel-suspect", "worker-reaped-before-harvest", "worker-result"]);
  expect(rowsOf(end, "worker-reaped-before-harvest")[0]!.data).toMatchObject({
    cause: "startup-failure", evidence: suspects[0]!.data.evidence,
  });
  expect(rowsOf(end, "worker-result")[0]!.data.cause).toBe("startup-failure");
  expect(j.replayResumeState().get("T1")?.attempts).toBe(2);
}, 60_000);

test("a banner-matched failure carrying quota text settles once task-local, while a decoded-only auth failure keeps the run-wide exclusion and no suspect row", async () => {
  const mixed = setupRepo([task("T1")], { tasks: { T1: [
    failedLaunch(banner + "\nRate limit exceeded\nProvider is currently at capacity"), finish("T1"),
  ] } }, "gates: { test: 'test -f base.txt' }\n");
  setStartupBannersForTests(mixed.fake, banners);
  const runId = "run-suspect-quota";
  const summary = await runDaemon(mixed.repo, { runId, adapters: [mixed.fake] });
  expect(summary.done).toEqual(["T1"]);
  const rows = Journal.open(mixed.repo, runId).read();
  expect(dispatches(rows)).toEqual([["T1", 0, "fake-1"], ["T1", 0, "fake-2"]]);
  expect(rowsOf(rows, "channel-suspect")).toHaveLength(1);
  for (const event of ["quota-failover", "quota-failover-refused", "capacity-requeue", "capacity-failover",
    "dead-channel-failover", "channel-exclusion", "worker-result-harvested"]) expect(rowsOf(rows, event)).toEqual([]);

  const error = { type: "result", subtype: "error_during_execution", is_error: true, error: { message: "No auth type is selected." } };
  const decoded = setupRepo([task("T1")], { tasks: { T1: [failedLaunch(JSON.stringify([error]))] } }, pool(["fake:fake-1"]));
  decoded.fake.parse = parseQwenResult;
  await runDaemon(decoded.repo, { runId, adapters: [decoded.fake] });
  const typed = Journal.open(decoded.repo, runId).read();
  expect(rowsOf(typed, "worker-result")[0]!.data.cause).toBe("startup-failure");
  expect(rowsOf(typed, "channel-exclusion")).toMatchObject([{ data: { channel: "fake:fake-1", kind: "dead-channel" } }]);
  expect(rowsOf(typed, "channel-suspect")).toEqual([]);
}, 60_000);

test("a task whose only eligible channel turns suspect parks reroute-exhausted with its startup attempts uncharged", async () => {
  for (const channels of [["fake:fake-1"], ["fake:fake-1", "fake:fake-2"]]) {
    const { repo, fake } = setupRepo([task("T1")], { tasks: { T1: [failedLaunch()] } }, pool(channels));
    setStartupBannersForTests(fake, banners);
    const runId = "run-suspect-exhausted";
    expect((await runDaemon(repo, { runId, adapters: [fake] })).human).toEqual(["T1"]);
    const j = Journal.open(repo, runId);
    const rows = j.read();
    expect(dispatches(rows)).toEqual(channels.map(key => ["T1", 0, key.split(":")[1]]));
    expect(rowsOf(rows, "channel-suspect").map(e => e.data.channel)).toEqual(channels);
    expect(rowsOf(rows, "task-human")).toMatchObject([{ data: { kind: "reroute-exhausted" } }]);
    expect(j.readTelemetry()).toContainEqual(expect.objectContaining({ taskId: "T1", attempts: 0, parkKind: "reroute-exhausted" }));
    expect(j.replayResumeState().get("T1")?.attempts).toBe(0);
    expect(j.replayExcludedChannels().size).toBe(0);
  }
}, 60_000);

async function resumeFixture(runId: string) {
  const commands = { test: "test -f base.txt" };
  const { repo, fake } = setupRepo([task("T1"), task("T2", ["T1"])], { tasks: { T1: [finish("T1")], T2: [finish("T2")] } }, `gates: ${JSON.stringify(commands)}\n`);
  const j = Journal.create(repo, runId);
  const base = await gitHead(repo);
  j.append("run-start", undefined, { baseRef: base, commands, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
  const baseline = { ...await runWithForkBudget(1, () => captureBaseline(repo, commands)), provenance: { baseRef: base, capturedAt: new Date().toISOString() } };
  expect(baseline.commands.test).toMatchObject({ exitCode: 0, fingerprints: [] });
  writeFileSync(join(j.dir, "baseline.json"), JSON.stringify(baseline));
  return { repo, fake, base, j };
}

test("Cite fresh and seeded startup success fixtures that furnish matching command provenance and retain the retry and refund assertions.", async () => {
  for (const laterCharge of [false, true]) {
    const runId = "run-bound-refund";
    const { repo, fake, j } = await resumeFixture(runId);
    j.append("task-dispatch", "T1", { attempt: 0, workerDispatchOrdinal: 0, assignment: fake2 });
    j.append("task-dispatch", "T1", { attempt: 1, workerDispatchOrdinal: 1, assignment: fake1 });
    j.append("worker-launch", "T1", { attempt: 1, nonce: "abc1" });
    const suspect = { attempt: 1, workerDispatchOrdinal: 1, nonce: "abc1", channel: "fake:fake-1", evidence };
    j.append("channel-suspect", "T1", suspect);
    j.append("channel-suspect", "T1", suspect);
    if (laterCharge) {
      j.append("task-dispatch", "T1", { attempt: 1, workerDispatchOrdinal: 2, assignment: fake2 });
      j.append("worker-launch", "T1", { attempt: 1, nonce: "abc2" });
      j.append("channel-suspect", "T1", suspect); // delayed duplicate, after a charged dispatch
      const current = { ...suspect, workerDispatchOrdinal: 2, nonce: "abc2", channel: "fake:fake-2" };
      for (const wrong of [{ nonce: "abc1" }, { workerDispatchOrdinal: 1 }, { channel: "fake:fake-1" }, { attempt: 0 }]) {
        j.append("channel-suspect", "T1", { ...current, ...wrong });
      }
      j.append("channel-suspect", "T2", current);
    }
    const attempts = laterCharge ? 2 : 1;
    expect(j.replayResumeState().get("T1")).toMatchObject({ attempts, suspectChannels: ["fake:fake-1"] });
    const summary = await runDaemon(repo, { runId, resume: true, adapters: [fake] });
    expect(summary.done).toEqual(["T1", "T2"]);
    const all = j.read();
    expect(all.find((e) => e.event === "run-start")?.data.commands).toMatchObject({ test: "test -f base.txt" });
    const resumed = all.slice(all.findIndex(e => e.event === "run-resume") + 1);
    expect(rowsOf(resumed, "resume-restore")[0]!.data.attempts).toBe(attempts);
    expect(dispatches(resumed)).toEqual([["T1", attempts, "fake-2"], ["T2", 0, "fake-1"]]);
  }
}, 60_000);

test("a restart after the suspect row but before its reap or worker-result row refunds that dispatch without harvesting the launch or its carried commits", async () => {
  const runId = "run-suspect-before-reap";
  const { repo, fake, base, j } = await resumeFixture(runId);
  const driver = new SubprocessDriver();
  const wt = await driver.worktree(repo, `tickmarkr/${runId}--T1`, base);
  writeFileSync(join(wt, "carried.txt"), "earlier attempt\n");
  execFileSync("git", ["add", "carried.txt"], { cwd: wt });
  execFileSync("git", ["commit", "--no-gpg-sign", "-qm", "earlier attempt"], { cwd: wt });
  j.append("task-dispatch", "T1", { attempt: 0, workerDispatchOrdinal: 0, assignment: fake2, base });
  j.append("task-dispatch", "T1", { attempt: 1, workerDispatchOrdinal: 1, assignment: fake1, base });
  const slot = { id: "old-pane", name: "old-worker", cwd: wt };
  j.append("worker-launch", "T1", { attempt: 1, nonce: "abc1", dispatchScript: join(j.dir, "prompts", "T1-a1.sh"), slot });
  expect(interruptedAttempt(j.read(), "T1")?.launch?.slot).toEqual(slot);
  const suspect = { attempt: 1, workerDispatchOrdinal: 1, channel: "fake:fake-1", nonce: "abc1", evidence };
  j.append("channel-suspect", "T1", { ...suspect, nonce: "old" });
  expect(interruptedAttempt(j.read(), "T1")?.launch?.slot).toEqual(slot);
  j.append("channel-suspect", "T1", suspect);
  const adopt = vi.fn(async (owned: Slot) => owned);
  const read = driver.read.bind(driver);
  driver.read = (owned, lines) => owned.id === slot.id ? Promise.resolve(banner) : read(owned, lines);
  const summary = await runDaemon(repo, { runId, resume: true, adapters: [fake], driver: Object.assign(driver, { adopt }) });
  expect(adopt).not.toHaveBeenCalled();
  expect(summary.done).toEqual(["T1", "T2"]);
  const rows = j.read();
  const resumed = rows.slice(rows.findIndex(e => e.event === "run-resume") + 1);
  expect(dispatches(resumed)[0]).toEqual(["T1", 1, "fake-2"]);
  const beforeDispatch = resumed.slice(0, resumed.findIndex(e => e.event === "task-dispatch"));
  expect(beforeDispatch.some(e => ["gate-result", "worker-result"].includes(e.event) || e.data.phase === "gates")).toBe(false);
  expect(rowsOf(resumed, "worker-result-harvested")).toEqual([]);
  expect(execFileSync("git", ["show", summary.branch + ":carried.txt"], { cwd: repo, encoding: "utf8" })).toBe("earlier attempt\n");
}, 60_000);
