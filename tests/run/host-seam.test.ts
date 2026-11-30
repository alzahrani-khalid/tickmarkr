import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { readProcessIdentity, type IdentityRead } from "../../src/run/beat-lifecycle.js";
import { resetLiveSuiteCountForTests, runDaemon, setLiveSuiteCountForTests } from "../../src/run/daemon.js";
import { observeHost, resetHostProbeSpawnForTests, setHostLatencySampleForTests, setHostProbeSpawnForTests } from "../../src/run/host-health.js";
import { Journal } from "../../src/run/journal.js";
import { TeardownLedger } from "../helpers/owned-process.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";
import { fakeProcessTable, RECORDED_EXEC_LATENCY_MS } from "../setup.js";

// SCOPE-2290 A4 (D-2187 add.579): the seams tests/setup.ts provides — the recorded exec-latency reference every
// daemon fixture reads, and the fake process table the beat suites read identity from — each against the real reading.
const ROOT = join(import.meta.dirname, "../..");
const TSX = pathToFileURL(join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;
const processes = new TeardownLedger();
afterEach(() => processes.teardown((pid, signal) => { process.kill(pid, signal); }));

afterEach(() => { resetHostProbeSpawnForTests(); resetLiveSuiteCountForTests(); vi.unstubAllEnvs(); });

test("a daemon fixture start under the suite default records the recorded exec-latency reference and starts no host-probe child", async () => {
  vi.stubEnv("TICKMARKR_LEASE_TOKEN", undefined);
  setLiveSuiteCountForTests(async () => 0);
  const probe = vi.fn<typeof spawn>(() => { throw new Error("a host-probe child started under the suite default"); });
  setHostProbeSpawnForTests(probe);
  const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [{ shell: `echo done > done.txt && ${COMMIT} done`, result: { ok: true, summary: "done" } }] } });
  const summary = await runDaemon(repo, { adapters: [fake], runId: "run-host-seam-default" });
  expect(summary.done).toEqual(["T1"]);
  const recorded = [RECORDED_EXEC_LATENCY_MS, RECORDED_EXEC_LATENCY_MS, RECORDED_EXEC_LATENCY_MS];
  const rows = Journal.open(repo, "run-host-seam-default").read();
  expect(rows.find((row) => row.event === "host-reference")?.data).toMatchObject({ medianMs: RECORDED_EXEC_LATENCY_MS, samplesMs: recorded });
  for (const row of rows.filter((r) => r.event === "host-observation")) expect(row.data).toMatchObject({ samplesMs: recorded });
  expect(probe).not.toHaveBeenCalled();
});

test("production code loaded without the test setup has no default latency sample and probes the host for real", async () => {
  // A plain node process loads the module with no setup file: its default sample must be the real probe.
  const script = `import { spawn } from "node:child_process";
const m = await import(${JSON.stringify(pathToFileURL(join(ROOT, "src/run/host-health.ts")).href)});
let children = 0;
m.setHostProbeSpawnForTests((...args) => { children++; return spawn(...args); });
const observation = await m.observeHost(new AbortController().signal);
console.log(JSON.stringify({ children, observation }));`;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", TSX, "--input-type=module", "-e", script],
    { cwd: ROOT, env, timeout: 30_000, killSignal: "SIGKILL" });
  const { children, observation } = JSON.parse(stdout.trim().split("\n").at(-1)!) as { children: number; observation: { samplesMs: Array<number | null> } };
  expect(children).toBe(3);
  expect(observation.samplesMs).toHaveLength(3);
  for (const sample of observation.samplesMs) if (sample !== null) expect(sample).not.toBe(RECORDED_EXEC_LATENCY_MS);
  // In this worker the setup's reference answers and no child starts.
  const probe = vi.fn<typeof spawn>();
  setHostProbeSpawnForTests(probe);
  expect((await observeHost(new AbortController().signal)).samplesMs).toEqual([RECORDED_EXEC_LATENCY_MS, RECORDED_EXEC_LATENCY_MS, RECORDED_EXEC_LATENCY_MS]);
  expect(probe).not.toHaveBeenCalled();
});

describe("a file's own sample", () => {
  beforeEach(() => { setHostLatencySampleForTests(async () => 7); });
  test("a file that installs its own latency sample keeps it over the suite default", async () => {
    expect((await observeHost(new AbortController().signal)).samplesMs).toEqual([7, 7, 7]);
    setHostLatencySampleForTests(async () => 11);
    expect((await observeHost(new AbortController().signal)).medianMs).toBe(11);
  });
});

test("the fake process table answers a dead pid DEAD and an unreadable cwd UNKNOWN exactly as the real reader does", async () => {
  const table = fakeProcessTable(readProcessIdentity);
  const cwd = makeTestTempDir("host-seam-table-");
  const args = ["-e", "setInterval(() => {}, 1000)", "host-seam-table"];
  const child = table.add(spawn(process.execPath, args, { cwd, detached: true, stdio: "ignore" }), process.execPath, args, { cwd, detached: true });
  processes.addChild(child);
  const pid = child.pid!;
  // Live: the table's argv, cwd and group are the real reader's (birth is the table's own stable token).
  let real: IdentityRead = "UNKNOWN";
  for (const deadline = Date.now() + 15_000; typeof real !== "object" && Date.now() < deadline;) {
    real = readProcessIdentity(pid);
    if (typeof real !== "object") await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(typeof real).toBe("object");
  const { birth: _b, ...seen } = real as Exclude<IdentityRead, string>;
  const { birth: _f, ...faked } = table.identity(pid) as Exclude<IdentityRead, string>;
  expect(faked).toEqual(seen);
  // Unreadable cwd beside a live pid: the real reader (an lsof that cannot read it) and the table both say UNKNOWN, never DEAD.
  const verdict = (read: IdentityRead) => typeof read === "object" ? "LIVE" : read.split(" — ")[0];
  table.unreadable(pid);
  expect(table.identity(pid)).toBe("UNKNOWN");
  expect(verdict(readProcessIdentity(pid, { platform: "darwin", lsof: "false" }))).toBe("UNKNOWN");
  // Dead: once the kernel reports the child gone, both say DEAD, as they do for a pid nothing holds.
  child.kill("SIGKILL");
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
  expect(table.identity(pid)).toBe("DEAD");
  expect(readProcessIdentity(pid)).toBe("DEAD");
  expect(table.identity(2_000_000_000)).toBe(readProcessIdentity(2_000_000_000));
  expect(table.identity(2_000_000_000)).toBe("DEAD");
  // A signalled child the kernel holds as a zombie (Node cannot reap it while this test runs synchronously) is DEAD
  // to the real reader's ps, and to the table, before any exit event.
  const zombie = table.add(spawn(process.execPath, args, { cwd, detached: true, stdio: "ignore" }), process.execPath, args, { cwd, detached: true });
  processes.addChild(zombie);
  table.signalled(zombie.pid!);
  zombie.kill("SIGKILL");
  for (const deadline = Date.now() + 10_000; readProcessIdentity(zombie.pid!) !== "DEAD" && Date.now() < deadline;);
  expect(readProcessIdentity(zombie.pid!)).toBe("DEAD");
  expect(zombie.exitCode === null && zombie.signalCode === null).toBe(true);
  expect(table.identity(zombie.pid!)).toBe("DEAD");
});
