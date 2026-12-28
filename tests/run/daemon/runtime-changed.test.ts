import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { shq } from "../../../src/adapters/types.js";
import { report } from "../../../src/cli/commands/report.js";
import { StatusSnapshotSchema } from "../../../src/cli/commands/status-snapshot.js";
import { decisionEventsFromJournal, status } from "../../../src/cli/commands/status.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { getVerdictStore, resolveStateDir } from "../../../src/gates/cache.js";
import { resetSuiteWaitCeilingForTests, runDaemon, setSuiteWaitCeilingForTests, type RunOptions } from "../../../src/run/daemon.js";
import { shGitOk } from "../../../src/run/git.js";
import { setNodeProbeLimitsForTests } from "../../../src/run/node-runtime.js";
import { resetHostLatencySampleForTests, resetHostProbeSpawnForTests, setHostProbeSpawnForTests } from "../../../src/run/host-health.js";
import { Journal, runHasEnded } from "../../../src/run/journal.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

const version = "v24.13.5";
const runId = "run-runtime-change";
const resume = `tickmarkr resume ${runId}`;
const realNode = process.execPath;

function runtime() {
  const dir = makeTestTempDir("runtime-");
  const node = join(dir, "node");
  const probes = join(dir, "probes");
  // This many of the next questions get no answer.
  const silent = join(dir, "silent");
  const replace = (next = version) => {
    const fresh = join(dir, "new-node");
    writeFileSync(fresh, `#!/bin/sh
if [ "$1" = --version ]; then
  echo probe >> ${shq(probes)}
  left=$(cat ${shq(silent)} 2>/dev/null || echo 0)
  if [ "$left" -gt 0 ]; then echo $((left - 1)) > ${shq(silent)}; exec sleep 60; fi
  echo ${shq(next)}
else
  exec ${shq(realNode)} "$@"
fi
`, { mode: 0o755 });
    renameSync(fresh, node);
  };
  replace();
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
  vi.stubEnv("npm_config_ignore_scripts", "false");
  return { node, replace, silence: (questions: number) => writeFileSync(silent, String(questions)), probes: () => existsSync(probes) ? readFileSync(probes, "utf8").trim().split("\n").length : 0 };
}

function fixture(lint?: string, steps: Record<string, string> = { T1: "" }, parallel = false) {
  const ids = Object.keys(steps);
  const { repo, fake } = setupRepo(ids.map((id, i) => T(id, {
    files: [`${id}.txt`], deps: parallel ? [] : ids.slice(0, i), gates: ["build", "test", "lint", "evidence", "scope"],
  })), {
    tasks: Object.fromEntries(ids.map(id => [id, [{
      shell: `echo ${id} > ${id}.txt && ${COMMIT} ${id}${steps[id]}`,
      result: { ok: true, summary: id },
    }]])),
    consult: { action: "human", notes: "stop after the ordinary red" },
  }, lint ? stringify({ gates: { lint } }) : "");
  const opts: RunOptions = { adapters: [fake], runId, concurrency: 1, approvalWindowMs: 0 };
  const journal = () => Journal.open(repo, runId);
  return { repo, journal, rows: () => journal().read(), run: (over: RunOptions = {}) => runDaemon(repo, { ...opts, ...over }) };
}

async function stopped(f: ReturnType<typeof fixture>, opts: RunOptions = {}) {
  const exit = vi.fn();
  await expect(f.run({ ...opts, exit })).rejects.toThrow("Node runtime changed midrun");
  expect(exit.mock.calls).toEqual([[2]]);
  const rows = f.rows();
  expect(rows.filter(row => row.event === "exit-cause").map(row => row.data.cause)).toEqual(["deliberate"]);
  expect(rows.filter(row => ["run-end", "task-human", "task-failed"].includes(row.event))).toEqual([]);
  expect(runHasEnded(rows)).toBe(false);
  const changes = rows.filter(row => row.event === "runtime-changed-midrun");
  expect(changes).toHaveLength(1);
  return changes[0]!;
}

afterEach(() => {
  resetHostProbeSpawnForTests();
  resetSuiteWaitCeilingForTests();
  setNodeProbeLimitsForTests();
  process.execPath = realNode;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test("a runtime that vanishes during a run stops it once with one row that names both runtimes and no fatal end", async () => {
  const { node } = runtime();
  const daemon = join(makeTestTempDir("daemon-"), "node");
  writeFileSync(daemon, `#!/bin/sh\nexec ${shq(realNode)} "$@"\n`, { mode: 0o755 });
  process.execPath = daemon;
  const f = fixture(undefined, { T1: "", T2: "" });
  const notify = vi.spyOn(SubprocessDriver.prototype, "notify").mockResolvedValue();
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const change = await stopped(f, { narrate(row) {
    if (row.event === "worker-launch") {
      unlinkSync(daemon);
      unlinkSync(node);
    }
  } });
  expect(change.data).toMatchObject({
    recorded: { daemon: { path: daemon, version: process.version }, gate: { path: node, version } },
    current: { daemon: { path: daemon, version: "absent" }, gate: { version: expect.any(String) } },
    resume,
  });
  expect(f.rows().filter(row => row.event === "task-dispatch").map(row => row.taskId)).toEqual(["T1"]);
  expect(notify.mock.calls.filter(([, o]) => o?.tier === "attention")).toEqual([
    [expect.stringContaining(resume), { tier: "attention" }],
  ]);
  expect(stderr.mock.calls.filter(([line]) => String(line).includes(resume))).toHaveLength(1);
}, 120_000);

test("a red or a pass that met the changed runtime is not stored or journaled or charged or sent to consult", async () => {
  for (const exit of [0, 1]) {
    const { node, replace } = runtime();
    const measured = join(makeTestTempDir("measured-"), "lint");
    const f = fixture(`if [ -f T1.txt ]; then echo ${exit} > ${shq(measured)}; rm ${shq(node)}; exit ${exit}; fi`);
    await stopped(f);
    expect(readFileSync(measured, "utf8").trim()).toBe(String(exit));
    const rows = f.rows();
    expect(rows.some(row => row.event === "gate-result" && row.data.gate === "lint")).toBe(false);
    expect(rows.some(row => ["escalation", "consult-verdict", "review-no-verdict", "channel-exclusion"].includes(row.event))).toBe(false);
    expect(f.journal().readTelemetry()).toEqual([]);
    expect(getVerdictStore(resolveStateDir(f.repo, f.journal().dir)).size()).toBe(0);
    // The next loop's PATH must never refer back to a vanished fixture runtime.
    replace();
    vi.unstubAllEnvs();
  }
}, 120_000);

test("a runtime that vanishes before the tip verify keeps every merge and status and report lead with the resume command", async () => {
  const { node } = runtime();
  const f = fixture("true");
  await stopped(f, { narrate(row) { if (row.event === "merge") unlinkSync(node); } });
  const rows = f.rows();
  const merge = rows.find(row => row.event === "merge")!;
  const branch = rows.find(row => row.event === "run-start")!.data.branch as string;
  expect((await shGitOk(`git rev-parse ${shq(branch)}`, f.repo)).trim()).toBe(merge.data.commit);
  expect(rows.some(row => row.event.startsWith("tip-verify"))).toBe(false);
  expect(StatusSnapshotSchema.parse(JSON.parse(await status(["--json", runId], f.repo)))).toMatchObject({
    daemon: "dead", lifecycle: "PARTIAL", verdict: { fatal: false, green: false }, runtimeStop: expect.stringContaining(resume),
  });
  expect(decisionEventsFromJournal(rows, runId)).toContainEqual(expect.objectContaining({
    type: "phase-change", phase: "stopped", reason: expect.stringContaining(resume),
  }));
  const outputs = await Promise.all([status([], f.repo), status(["--oneline"], f.repo), report([runId], f.repo), report([runId, "--md"], f.repo)]);
  for (const out of outputs) {
    const lead = out.split("\n")[0];
    expect(lead).toContain("run stopped");
    expect(lead).toContain(resume);
    expect(lead).not.toContain("finished");
  }
}, 120_000);

test("a plain resume after that stop continues the work in flight and finishes the run and repeats no merged task", async () => {
  const { node, replace } = runtime();
  const cut = shq(join(makeTestTempDir("cut-"), "once"));
  const f = fixture("true", { T1: "", T2: ` && { if [ ! -e ${cut} ]; then touch ${cut}; rm ${shq(node)}; fi; }` });
  await stopped(f);
  const before = f.rows();
  expect(before.filter(row => row.event === "merge").map(row => row.taskId)).toEqual(["T1"]);
  expect(before.filter(row => row.event === "worker-launch").map(row => row.taskId)).toEqual(["T1", "T2"]);
  replace();
  const summary = await f.run({ resume: true, exit: vi.fn() });
  expect(summary.done).toEqual(["T1", "T2"]);
  const rows = f.rows();
  expect(runHasEnded(rows)).toBe(true);
  expect(rows.filter(row => row.event === "merge").map(row => row.taskId)).toEqual(["T1", "T2"]);
  expect(rows.filter(row => row.event === "task-dispatch" && row.taskId === "T1")).toHaveLength(1);
  const launches = rows.filter(row => row.event === "worker-launch" && row.taskId === "T2");
  expect(rows.find(row => row.event === "task-done" && row.taskId === "T2")?.data.attempts).toBe(launches.length);
  expect((await status(["--oneline"], f.repo)).split("\n")[0]).not.toContain("run stopped");
  expect((await report([runId], f.repo)).split("\n")[0]).not.toContain("run stopped");
}, 120_000);

test("an unrelated command that is not found is charged as before when both runtimes still answer", async () => {
  const { probes } = runtime();
  const f = fixture("if [ -f T1.txt ]; then tickmarkr-no-such-command-runtime-test; fi");
  const summary = await f.run({ exit: vi.fn() });
  const rows = f.rows();
  expect(summary.human).toEqual(["T1"]);
  expect(rows.some(row => row.event === "runtime-changed-midrun")).toBe(false);
  expect(rows).toContainEqual(expect.objectContaining({ event: "gate-result", taskId: "T1",
    data: expect.objectContaining({ gate: "lint", pass: false, details: expect.stringContaining("exited 127") }),
  }));
  expect(f.journal().readTelemetry().some(row => row.taskId === "T1" && (row.gateFails ?? 0) > 0)).toBe(true);
  expect(probes()).toBeGreaterThan(1);
}, 120_000);

test("a command that is not found is charged as before when the machine gives no answer about an unchanged runtime", async () => {
  const { probes, silence } = runtime();
  setNodeProbeLimitsForTests([500, 500, 500]);
  const f = fixture("if [ -f T1.txt ]; then tickmarkr-no-such-command-runtime-test; fi");
  let atStart = 0;
  const summary = await f.run({ exit: vi.fn(), narrate(row) {
    if (row.event === "run-start") { atStart = probes(); silence(1_000); }
  } });
  expect(summary.human).toEqual(["T1"]);
  expect(f.rows().some(row => row.event === "runtime-changed-midrun")).toBe(false);
  expect(probes()).toBeGreaterThan(atStart);
}, 120_000);

test.each([["the same version at last", 2, true], ["no answer", 1_000, false]])("a new runtime file that gives %s decides whether the run goes on", async (_says, questions, goesOn) => {
  const { replace, silence } = runtime();
  const f = fixture("true", { T1: "", T2: "" });
  const narrate: RunOptions["narrate"] = (row) => {
    if (row.event !== "merge" || row.taskId !== "T1") return;
    setNodeProbeLimitsForTests([500, 500, goesOn ? 30_000 : 500]);
    silence(questions);
    replace();
  };
  if (goesOn) {
    expect((await f.run({ narrate })).done).toEqual(["T1", "T2"]);
    expect(f.rows().some(row => row.event === "runtime-changed-midrun")).toBe(false);
  } else expect((await stopped(f, { narrate })).data).toMatchObject({ current: { gate: { version: "unknown" } } });
}, 120_000);

test("a Node that never said its version is not taken for another one that says none either", async () => {
  const { replace, silence } = runtime();
  setNodeProbeLimitsForTests([300, 300, 300]);
  silence(1_000);
  const f = fixture("true", { T1: "", T2: "" });
  const narrate: RunOptions["narrate"] = (row) => { if (row.event === "merge" && row.taskId === "T1") replace(); };
  expect((await stopped(f, { narrate })).data).toMatchObject({ recorded: { gate: { version: "unknown" } }, current: { gate: { version: "unknown" } } });
}, 120_000);

test("after run start an unchanged runtime costs no probe and a new file with the same version costs one", async () => {
  const { probes, replace } = runtime();
  const f = fixture("true", { T1: "", T2: "" });
  let atStart = 0;
  let beforeReplacement = 0;
  const summary = await f.run({ narrate(row) {
    if (row.event === "run-start") atStart = probes();
    if (row.event === "merge" && row.taskId === "T1") {
      beforeReplacement = probes();
      replace();
    }
  } });
  expect(summary.done).toEqual(["T1", "T2"]);
  expect(atStart).toBe(1);
  expect(beforeReplacement).toBe(atStart);
  expect(probes()).toBe(atStart + 1);
}, 120_000);

test("the tip child drops its measured verdict when its command removes Node", async () => {
  const { node } = runtime();
  const f = fixture(`case "$PWD" in */tip-verify-*) rm ${shq(node)};; esac`);
  await stopped(f);
  const rows = f.rows();
  expect(rows.filter(row => row.event === "merge")).toHaveLength(1);
  expect(rows.filter(row => row.event === "tip-verify-start")).toHaveLength(1);
  expect(rows.some(row => ["tip-verify", "tip-verify-failed"].includes(row.event))).toBe(false);
}, 120_000);

test("a runtime stop reaps a sibling gate without recording its failure", async () => {
  const { node } = runtime();
  const dir = makeTestTempDir("sibling-gate-");
  const pid = join(dir, "pid");
  const completed = join(dir, "completed");
  const f = fixture(`
if [ -f T1.txt ]; then
  for i in {1..200}; do [ -s ${shq(pid)} ] && break; sleep 0.05; done
  test -s ${shq(pid)} && rm ${shq(node)}
elif [ -f T2.txt ]; then
  echo $$ > ${shq(pid)}
  sleep 20
  touch ${shq(completed)}
fi`, { T1: "", T2: "" }, true);
  let detectedAt = 0;
  await stopped(f, { concurrency: 2, narrate(row) {
    if (row.event === "runtime-changed-midrun") detectedAt = performance.now();
  } });
  expect(detectedAt).toBeGreaterThan(0);
  expect(performance.now() - detectedAt).toBeLessThan(10_000);
  expect(existsSync(completed)).toBe(false);
  expect(f.rows().filter(row => row.event === "worker-launch")).toHaveLength(2);
  expect(f.rows().some(row => row.event === "gate-result" && row.data.gate === "lint")).toBe(false);
  expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow("ESRCH");
}, 120_000);

test.each(["spawn error", "launch exit"])("a daemon runtime %s stops before publishing the host observation", async failure => {
  runtime();
  const dir = makeTestTempDir("host-runtime-");
  const daemon = join(dir, "node");
  const failed = join(dir, "failed");
  writeFileSync(daemon, `#!/bin/sh
if [ -e ${shq(failed)} ]; then exit 127; fi
exec ${shq(realNode)} "$@"
`, { mode: 0o755 });
  process.execPath = daemon;
  const f = fixture();
  resetHostLatencySampleForTests();
  setSuiteWaitCeilingForTests(1);
  const launch = vi.fn((binary: string, args: readonly string[], options: import("node:child_process").SpawnOptions) => {
    // Leave the Node file's identity intact. Only a probe triggered by the failed child
    // can discover that this runtime no longer answers its recorded version.
    writeFileSync(failed, "");
    return spawn(binary, args, failure === "spawn error"
      ? { ...options, cwd: join(dir, "missing") }
      : options);
  });
  setHostProbeSpawnForTests(launch as typeof spawn);
  const change = await stopped(f);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(change.data).toMatchObject({ current: { daemon: { path: daemon, version: "unknown" } } });
  expect(f.rows().some(row => row.event === "host-observation")).toBe(false);
}, 120_000);
