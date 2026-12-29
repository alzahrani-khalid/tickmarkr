import { setRowRearmTokenFlatMsForTests, resetRowRearmTokenFlatMsForTests } from "../../../src/run/stall.js";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { extractPromptNonce } from "../../../src/gates/llm.js";
import { writeBashEnvFixture } from "../../helpers/bash-env.js";
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { describe, expect, test, vi } from "vitest";
import * as stall from "../../../src/run/stall.js";
import { FakeAdapter } from "../../../src/adapters/fake.js";
import { shq } from "../../../src/adapters/types.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { checkoutProofLine, OrcaDriver } from "../../../src/drivers/orca.js";
import { HerdrDriver } from "../../../src/drivers/herdr.js";
import { agentShellCommand } from "../../../src/drivers/agent-env.js";
import { FakeOrca } from "../../helpers/fake-orca.js";
import { canonicalizeLegacyName, formatOwnedName, type ExecutorDriver, type Slot } from "../../../src/drivers/types.js";
import { graphDefinitionHash, loadGraph, tickmarkrDir } from "../../../src/graph/graph.js";
import { NO_TRAILER_SUMMARY } from "../../../src/adapters/prompt.js";
import { setAttemptHardTimeoutMsForTests, resetAttemptHardTimeoutMsForTests, HARVESTED_RESULT_SUMMARY, harvestCpuFlatWindowMs, NUDGEABLE_ADAPTERS, resetDeadChannelFastKillMsForTests, resetHarvestCpuFlatMsForTests, resetHarvestSilentMsForTests, resetNudgeTimingForTests, runDaemon, setDeadChannelFastKillMsForTests, setHarvestCpuFlatMsForTests, setHarvestSilentMsForTests, setNudgeTimingForTests, workerTreeCpuMs } from "../../../src/run/daemon.js";
import { gitHead } from "../../../src/run/git.js";
import { Journal, type JournalEvent } from "../../../src/run/journal.js";
import { processLivenessHost } from "../../../src/run/process-liveness.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

// Startup includes imports, repo setup and daemon settlement. Only an event-loop leak AFTER
// settlement owes a prompt exit; a loaded host gets a separate launch ceiling.
const SETTLED_MARKER = "accountant-cleanup-settled";
const waitForSettledExit = (child: ChildProcess) => new Promise<{
  stdout: string; stderr: string; exitCode: number | null; settled: boolean;
  launchTimedOut: boolean; killedForLeak: boolean;
}>((resolve, reject) => {
  let stdout = "", stderr = "", settled = false, launchTimedOut = false, killedForLeak = false;
  let timer = setTimeout(() => { launchTimedOut = true; child.kill("SIGKILL"); }, 60_000);
  child.stdout!.on("data", chunk => {
    stdout += chunk;
    if (!settled && stdout.includes(SETTLED_MARKER)) {
      settled = true;
      clearTimeout(timer);
      timer = setTimeout(() => { killedForLeak = true; child.kill("SIGKILL"); }, 4_000);
    }
  });
  child.stderr!.on("data", chunk => { stderr += chunk; });
  child.once("error", error => { clearTimeout(timer); reject(error); });
  child.once("close", exitCode => {
    clearTimeout(timer);
    resolve({ stdout, stderr, exitCode, settled, launchTimedOut, killedForLeak });
  });
});

// ── T2 (OBS-264): finished work is harvested, never redone ─────────────────────────────────────
// Every case here rides a worker that COMMITS and then goes quiet without a trailer — the exact
// shape of all 18 observed stalls, each of which carried 2-33 commits that the next attempt then
// re-bought at full price. The pane is frozen by construction (constant text, no exit marker ever
// seen), so the only thing that can end a wait early is the liveness triad itself.
describe("harvest: finished work is gated, never redispatched (OBS-264)", () => {
  const hdriver = (overrides: Record<string, unknown> = {}): ExecutorDriver => {
    const inner = new SubprocessDriver();
    const { useRealRead = false, ...driverOverrides } = overrides;
    return {
      id: "harvest-fake",
      interactive: true,
      slot: inner.slot.bind(inner),
      run: inner.run.bind(inner),
      waitOutput: async () => { await new Promise((r) => setTimeout(r, 50)); return false; },
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: useRealRead ? inner.read.bind(inner) : async () => "working-on-it",
      notify: inner.notify.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
      status: async () => "working",
      ...driverOverrides,
    } as ExecutorDriver;
  };

  const evsOf = (repo: string, runId: string) => Journal.open(repo, runId).read();

  // A worker that keeps burning CPU at `dutyPct` of one core. BOUNDED and self-terminating: a
  // spinner that outlives the test run it was spawned for is an orphan pegging a core forever, so
  // the burn carries its own deadline instead of trusting anything to kill it (the daemon's
  // closeSlot SIGKILLs the process group too — the deadline is the belt to that suspenders).
  // It is a GRANDCHILD of the dispatch script — the matched root's own CPU time never moves, so
  // only the probe's descendant walk can see it. Sleeping between bursts is Atomics.wait, not a
  // child `sleep`: a spawned sleep would be another process in the very tree under measurement.
  const burnFor = (ms: number, dutyPct = 100) => `node -e ${shq(
    `const idle = new Int32Array(new SharedArrayBuffer(4)), end = Date.now() + ${ms};`
    + ` while (Date.now() < end) { const s = Date.now(); while (Date.now() - s < 10) { /* burn */ }`
    + ` if (${dutyPct} < 100) Atomics.wait(idle, 0, 0, 10 * (100 - ${dutyPct}) / ${dutyPct}); }`,
  )}`;

  // Review regression: the worker's persistent shell stays almost idle while each CPU-heavy tool
  // is a short-lived child. The 800ms gaps line up with the daemon's sparse harvest observations,
  // so summing only processes alive in those observations reads flat even though a new burner runs
  // between them. A retained descendant ledger sees the CPU before each child exits.
  const burnInShortChildren = (iterations = 12) =>
    `for i in {1..${iterations}}; do node -e ${shq("const end = Date.now() + 120; while (Date.now() < end) { /* burn */ }")}; sleep 0.8; done`;

  // OBS-707: a burn the tree accrues in its OWN process, in shell builtins only — no fork, so no
  // sample has to land while some child is alive for the reading to be positive. A process's CPU
  // time is CUMULATIVE, so once this has run the tree's total stays positive however quiet the
  // worker then goes: a conclusion drawn over such a tree records a MEASURED total, and the
  // exact-zero readings the old assertions pinned were only ever the empty sum of a tree that had
  // already exited before anything sampled it — a value suite-parallel contention moves (10 and
  // 100 on 2.1.2's two CI platforms, 10, 110 and 1 on 2.1.3's).
  const BURN_IN_ROOT = "{ i=0; while [ $i -lt 100000 ]; do i=$((i+1)); done; }";

  // A host that cannot answer `ps` at all — the managed sandbox in production, made deterministic
  // here so the UNREADABLE reading is exercised everywhere rather than only where `ps` is denied.
  const denyPs = (): (() => void) => {
    const bashEnv = join(makeTestTempDir("tickmarkr-ps-denied-"), "bash-env");
    writeBashEnvFixture(bashEnv, "ps() { return 1; }\n");
    const prior = process.env.BASH_ENV;
    process.env.BASH_ENV = bashEnv;
    return () => {
      if (prior === undefined) delete process.env.BASH_ENV;
      else process.env.BASH_ENV = prior;
    };
  };

  // The managed macOS test sandbox denies `ps` even to child processes. Production and ordinary CI
  // use the live process tree; only that named environmental gap gets a deterministic snapshot
  // source with the same shape: a persistent root plus 120ms child burners that disappear between
  // the daemon's ~1s observations. The fast accountant's 100ms samples see and retain them.
  const cpuProbeFallback = async (repo: string, runId: string, mode: "flat" | "bursty" | "quiet" = "bursty"): Promise<() => void> => {
    if (await workerTreeCpuMs("tickmarkr-cpu-probe-capability", repo) !== undefined) return () => {};
    const dir = makeTestTempDir("tickmarkr-ps-fallback-");
    const script = join(dir, "ps.mjs");
    const bashEnv = join(dir, "bash-env");
    const state = join(dir, "state");
    const marker = join(tickmarkrDir(repo), "runs", runId, "prompts", "T1-a0.sh");
    writeFileSync(script, [
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      'const now = Date.now();',
      'const started = existsSync(process.env.TICKMARKR_TEST_PS_STATE) ? Number(readFileSync(process.env.TICKMARKR_TEST_PS_STATE, "utf8")) : now;',
      'writeFileSync(process.env.TICKMARKR_TEST_PS_STATE, String(started));',
      'const phase = (now - started) % 1000;',
      // "flat": no row carries the marker — the probed tree is EMPTY and its total is the empty sum.
      // "quiet": the marker's own process, holding CPU it burned before falling quiet and never
      // moving again. "bursty": the same root plus a grandchild that comes and goes between the
      // daemon's sparse observations.
      mode === "flat"
        ? 'const rows = ["999 1 0:00.00 unrelated-process"];'
        : mode === "quiet"
          ? 'const rows = [`100 1 0:00.42 ${process.env.TICKMARKR_TEST_PS_MARKER}`];'
          : 'const rows = [`100 1 0:00.00 ${process.env.TICKMARKR_TEST_PS_MARKER}`, "101 100 0:00.00 fake-agent"];',
      mode === "bursty"
        ? 'if (phase >= 400 && phase <= 700) rows.push("102 101 0:00.20 short-lived-burner");'
        : "",
      'process.stdout.write(rows.join("\\n") + "\\n");',
    ].join("\n"));
    writeBashEnvFixture(bashEnv, `ps() { node ${shq(script)}; }\n`);
    const prior = {
      bashEnv: process.env.BASH_ENV,
      marker: process.env.TICKMARKR_TEST_PS_MARKER,
      state: process.env.TICKMARKR_TEST_PS_STATE,
    };
    process.env.BASH_ENV = bashEnv;
    process.env.TICKMARKR_TEST_PS_MARKER = marker;
    process.env.TICKMARKR_TEST_PS_STATE = state;
    return () => {
      const restore = (key: string, value: string | undefined) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      };
      restore("BASH_ENV", prior.bashEnv);
      restore("TICKMARKR_TEST_PS_MARKER", prior.marker);
      restore("TICKMARKR_TEST_PS_STATE", prior.state);
    };
  };

  // Both harvest seams at once. Tests that assert a CONCLUSION pin the flat window so they need not
  // sit through a real one; tests that assert a worker is NOT concluded leave it at its real,
  // resolution-derived value — pinning it there would be the fixture answering its own question.
  const withSeams = async (silentMs: number, flatMs: number | undefined, body: () => Promise<void>) => {
    setHarvestSilentMsForTests(silentMs);
    if (flatMs !== undefined) setHarvestCpuFlatMsForTests(flatMs);
    try {
      await body();
    } finally {
      resetHarvestSilentMsForTests();
      resetHarvestCpuFlatMsForTests();
    }
  };

  // Queue row 231 (D-2119): a recording PATH stand-in observes an owned connector child. Real
  // loopback sockets run wherever permitted; only EPERM/EACCES uses the managed sandbox fallback.
  // CPU is pinned independently so connection cases cannot pass by accidentally burning CPU.
  const connectionCase = async (mode: "held" | "none" | "close" | "child-gone" | "error" | "hang", options: {
    interactive?: boolean; burning?: boolean; commits?: boolean; releaseMs?: number; delayLsofStamp?: boolean;
  } = {}) => {
    const dir = makeTestTempDir("tickmarkr-connections-");
    const state = join(dir, "state.json"), control = join(dir, "control"), calls = join(dir, "calls.jsonl");
    const worker = join(dir, "worker.cjs");
    const runId = "run-connection-harvest";
    const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 2 })], {
      consult: { action: "human", notes: "queue row 231 (D-2119): connection fixture" },
      tasks: { T1: [{
        shell: `${options.commits === false ? "true" : `echo connection > c.txt && ${COMMIT} c`} && ${shq(process.execPath)} ${shq(worker)}`,
        result: { ok: true, summary: "queue row 231 (D-2119): natural worker exit" },
      }] },
    });
    const prompts = join(tickmarkrDir(repo), "runs", runId, "prompts");
    const connector = `
      const net = require('node:net');
      let socket;
      if (process.argv[1] === 'sandbox') process.send('connected');
      else { socket = net.connect(Number(process.argv[1]), '127.0.0.1', () => process.send('connected'));
        socket.on('close', () => process.send('disconnected')); }
      process.on('message', () => { if (socket) socket.destroy(); else process.send('disconnected'); });
      setTimeout(() => process.exit(), 30000);
    `;
    writeFileSync(worker, `
      const fs = require('node:fs'), net = require('node:net'), {spawn} = require('node:child_process');
      const state = ${JSON.stringify(state)}, control = ${JSON.stringify(control)};
      let child, connected = false, accepted;
      const server = net.createServer(socket => { accepted = socket; });
      const save = () => { fs.writeFileSync(state + '.next', JSON.stringify({connected, pid: child?.pid, parent: process.pid}));
        fs.renameSync(state + '.next', state); };
      const finish = () => { if (child && child.exitCode === null) child.kill('SIGKILL');
        accepted?.destroy(); server.close(); setTimeout(() => process.exit(), 50); };
      const start = port => {
        if (${JSON.stringify(mode)} === 'none' || ${options.commits === false}) { save(); return; }
        child = spawn(process.execPath, ['-e', ${JSON.stringify(connector)}, String(port)], {stdio:['ignore','ignore','inherit','ipc']});
        child.on('message', message => { connected = message === 'connected'; save(); });
        child.on('exit', () => { connected = false; save(); });
      };
      server.on('error', error => { if (!['EPERM','EACCES'].includes(error.code)) throw error; start('sandbox'); });
      server.listen(0, '127.0.0.1', () => start(server.address().port));
      setInterval(() => {
        let command; try { command = fs.readFileSync(control, 'utf8'); } catch {}
        if (command === 'exit') finish();
        if (command === 'close' && connected) child.send('close');
        if (command === 'child-gone' && connected) child.kill('SIGKILL');
        ${options.burning ? "const until = Date.now() + 20; while (Date.now() < until) {}" : ""}
      }, 40);
      setTimeout(finish, ${options.commits === false ? 1600 : 30000});
    `);
    const lsof = join(dir, "lsof");
    writeFileSync(lsof, `#!${process.execPath}
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      // Queue row 231 (D-2119): preserve census cwd reads without counting them as
      // harvest connection probes. Only this exact unrelated query bypasses the recorder.
      if (args.length === 6 && args[0] === '-a' && args[1] === '-p' && /^\\d+(?:,\\d+)*$/.test(args[2])
          && args[3] === '-d' && args[4] === 'cwd' && args[5] === '-Fn') {
        const child = require('node:child_process').spawn('lsof', args, {
          env: {...process.env, PATH: ${JSON.stringify(process.env.PATH ?? "")}}, stdio: 'inherit',
          timeout: 10_000, killSignal: 'SIGKILL',
        });
        child.on('error', () => process.exit(2));
        child.on('exit', code => process.exit(code ?? 2));
        return;
      }
      ${options.delayLsofStamp ? "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);" : ""}
      const prompts = ${JSON.stringify(prompts)};
      const groupFile = fs.readdirSync(prompts).find(name => name.endsWith('.pgid'));
      const group = groupFile && fs.readFileSync(require('node:path').join(prompts, groupFile), 'utf8').trim();
      const record = {args, group, pid:process.pid, at:Date.now()};
      fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(record) + '\\n');
      if (!group || !args.includes('-a') || args[args.indexOf('-g') + 1] !== group
          || !args.includes('-iTCP') || !args.includes('-sTCP:ESTABLISHED')) process.exit(2);
      const count = fs.readFileSync(${JSON.stringify(calls)}, 'utf8').trim().split('\\n').length;
      const mode = ${JSON.stringify(mode)};
      if (mode === 'hang') {
        process.on('SIGTERM', () => {});
        fs.writeFileSync(${JSON.stringify(control)}, 'exit-at-deadline');
        setInterval(() => {}, 1000);
      } else {
        const value = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
        if (['held','error'].includes(mode) && count >= 2) fs.writeFileSync(${JSON.stringify(control)}, 'exit');
        if (mode === 'error') { process.stderr.write('queue row 231 (D-2119): denied'); process.exit(2); }
        if (!value.connected) process.exit(1);
        process.stdout.write('p' + value.pid + '\\nf3\\n');
      }
    `);
    chmodSync(lsof, 0o755);
    const priorPath = process.env.PATH, priorBashEnv = process.env.BASH_ENV;
    const cpuStart = vi.spyOn(stall.WorkerTreeCpuAccountant.prototype, "start").mockResolvedValue();
    const cpuStop = vi.spyOn(stall.WorkerTreeCpuAccountant.prototype, "stop").mockResolvedValue();
    let cpuMs = 0;
    const cpuRead = vi.spyOn(stall.WorkerTreeCpuAccountant.prototype, "read").mockImplementation(() => ({
      cpu: { ms: options.burning ? ++cpuMs : 42, resolutionMs: 10 }, gaps: 0,
    }));
    let sandboxReap: ReturnType<typeof vi.spyOn> | undefined;
    try {
      execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { stdio: "pipe" });
    } catch {
      // Queue row 231 (D-2119): ps is denied in the managed sandbox. Only its group marker and
      // cleanup census are substituted; the dispatch, PATH execFile and timeout remain real.
      const bashEnv = join(dir, "bash-env");
      writeBashEnvFixture(bashEnv, `ps() { if [ "$1" = -o ] && [ "$2" = pgid= ]; then if [ "$4" = ${process.pid} ]; then echo 90000001; else echo 90000002; fi; else command ps "$@"; fi; }\n`);
      process.env.BASH_ENV = bashEnv;
      sandboxReap = vi.spyOn(stall.workerReapHost, "snapshot").mockResolvedValue([]);
    }
    const inner = new SubprocessDriver();
    let workerSlot: Slot | undefined;
    const driver = hdriver({
      interactive: options.interactive ?? false, useRealRead: true,
      run: async (slot: Slot, command: string) => {
        workerSlot = slot;
        await inner.run(slot, command);
        const deadline = Date.now() + 5000;
        while (!existsSync(state) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
        if (!existsSync(state)) throw new Error("queue row 231 (D-2119): worker did not start");
      },
      slot: inner.slot.bind(inner), read: inner.read.bind(inner), close: inner.close.bind(inner),
      waitOutput: async (slot: Slot, pattern: string, timeout: number, opts: { regex?: boolean }) => {
        const held = evsOf(repo, runId).some(event => event.event === "worker-harvest-held");
        if (held && ["close", "child-gone"].includes(mode)) writeFileSync(control, mode);
        if (options.interactive && !options.burning && options.commits !== false && existsSync(state)) {
          expect(JSON.parse(readFileSync(state, "utf8")).connected).toBe(true);
        }
        return inner.waitOutput(slot, pattern, Math.min(timeout, 100), opts);
      },
    });
    const invocations: { at: number; timeoutMs: number }[] = [];
    const readConnection = processLivenessHost.connection.bind(processLivenessHost);
    const connection = vi.spyOn(processLivenessHost, "connection").mockImplementation((group, timeoutMs) => {
      invocations.push({ at: Date.now(), timeoutMs });
      return readConnection(group, timeoutMs);
    });
    let heartbeat = 0;
    const timer = setInterval(() => {
      heartbeat++;
      const first = invocations[0];
      if (first && Date.now() - first.at >= (options.releaseMs ?? 14_500)
          && existsSync(control) && readFileSync(control, "utf8") === "exit-at-deadline") {
        writeFileSync(control, "exit");
      }
      if (options.burning && existsSync(state) && heartbeat >= 35) writeFileSync(control, "exit");
    }, 100);
    process.env.PATH = `${dir}:${priorPath ?? ""}`;
    try {
      await withSeams(mode === "hang" ? 3_000 : 150, 100, async () => runDaemon(repo, { adapters: [fake], runId, driver }).then(() => {}));
      return {
        events: evsOf(repo, runId), heartbeat, invocations,
        calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as {args: string[]; group: string; pid: number; at: number}) : [],
      };
    } finally {
      clearInterval(timer);
      connection.mockRestore();
      if (workerSlot) await inner.close(workerSlot);
      cpuStart.mockRestore(); cpuStop.mockRestore(); cpuRead.mockRestore(); sandboxReap?.mockRestore();
      if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath;
      if (priorBashEnv === undefined) delete process.env.BASH_ENV; else process.env.BASH_ENV = priorBashEnv;
    }
  };

  test("test: a headless worker that committed early and then holds an open TCP connection while silent past the harvest gate with flat CPU is never concluded and journals one harvest-held row, so a harvest that reaps a live worker waiting on its provider fails", async () => {
    const { events, calls } = await connectionCase("held");
    expect(events.filter(event => event.event === "worker-harvest")).toHaveLength(0);
    expect(events.filter(event => event.event === "worker-harvest-held")).toHaveLength(1);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(events.find(event => event.event === "worker-result")?.data.finished).toBe(true);
  }, 60_000);

  test("test: the same headless worker holding no connection is still harvested, one that drops its connection by closing the socket or losing its connector child while staying silent and flat is harvested on a later fresh reading after one held row, and one with no commits is never harvested, so a cached connection verdict fails", async () => {
    for (const mode of ["none", "close", "child-gone"] as const) {
      const { events, calls } = await connectionCase(mode);
      expect(events.filter(event => event.event === "worker-harvest")).toHaveLength(1);
      expect(events.filter(event => event.event === "worker-harvest-held")).toHaveLength(mode === "none" ? 0 : 1);
      if (mode !== "none") expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(events.find(event => event.event === "worker-result")?.data.finished).toBe(false);
    }
    const uncommitted = await connectionCase("held", { commits: false });
    expect(uncommitted.events.filter(event => event.event === "worker-harvest")).toHaveLength(0);
    expect(uncommitted.calls).toHaveLength(0);
  }, 60_000);

  test("test: a headless committed silent worker whose connection reading fails, the lsof stand-in exiting with an error, is never concluded and journals harvest-unmeasurable naming the connection reading, so an unreadable reading taken as no connection fails", async () => {
    const { events, calls } = await connectionCase("error");
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(events.filter(event => event.event === "worker-harvest")).toHaveLength(0);
    const unreadable = events.filter(event => event.event === "worker-harvest-unmeasurable");
    expect(unreadable).toHaveLength(1);
    expect(unreadable[0]!.data.reason).toMatch(/connection reading/);
  }, 60_000);

  test("test: with an lsof stand-in that never returns, each reading is one asynchronous query reading no environment, selecting the owned process group or its complete pid set intersected by -a with established TCP, timed out as unreadable by a deadline counted from invocation, and the wait still ends at the worker's exit, so a broad, synchronous or unbounded reading fails", async () => {
    const { events, calls, heartbeat, invocations } = await connectionCase("hang");
    const unreadable = events.find(event => event.event === "worker-harvest-unmeasurable");
    expect(unreadable?.data.reason).toMatch(/connection reading/);
    // The daemon writes this verdict before it can take another reading. A late worker exit
    // may legitimately start a second query AFTER that row; only the verdict's window counts.
    const beforeUnreadable = calls.filter(call => call.at < Date.parse(unreadable!.ts));
    expect(beforeUnreadable).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["-nP", "-a", "-g", calls[0]!.group, "-iTCP", "-sTCP:ESTABLISHED", "-Fp"]);
    expect(heartbeat).toBeGreaterThan(140);
    const elapsed = Date.parse(unreadable!.ts) - invocations[0]!.at;
    expect(elapsed).toBeGreaterThanOrEqual(14_000);
    // loose guard (test-margins rule): under the worker's own 30 s exit, so the reading's deadline, not that exit, ended it
    expect(elapsed).toBeLessThan(25_000);
    for (const call of calls) expect(() => process.kill(call.pid, 0), JSON.stringify(call)).toThrow();
    expect(events.filter(event => event.event === "worker-harvest")).toHaveLength(0);
    expect(events.find(event => event.event === "worker-result")?.data.finished).toBe(true);
    const source = readFileSync(new URL("../../../src/run/daemon.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/(?:ps\s+eww|\/proc\/[^\n]*\/environ)/);
  }, 60_000);

  test("with an lsof stand-in that starts a second late and never returns, the reading is still timed out as unreadable no sooner than fourteen seconds after its invocation", async () => {
    const { events, calls, invocations } = await connectionCase("hang", { delayLsofStamp: true });
    const unreadable = events.find(event => event.event === "worker-harvest-unmeasurable");
    expect(unreadable?.data.reason).toMatch(/connection reading/);
    const first = invocations[0]!;
    expect(first.timeoutMs).toBe(15_000);
    expect(calls[0]!.at - first.at).toBeGreaterThanOrEqual(1_000);
    const elapsed = Date.parse(unreadable!.ts) - first.at;
    expect(elapsed).toBeGreaterThanOrEqual(14_000);
    // loose guard (test-margins rule): under the worker's own 30 s exit, so the reading's deadline, not that exit, ended it
    expect(elapsed).toBeLessThan(25_000);
  }, 60_000);

  test("test: with the worker released half a second after the first reading's deadline a second reading starts after the unreadable row, yet exactly one reading started before it and every recorded reading's process is dead, so a count of every recorded reading fails", async () => {
    const { events, calls } = await connectionCase("hang", { releaseMs: 15_500 });
    const unreadable = events.find(event => event.event === "worker-harvest-unmeasurable");
    expect(unreadable?.data.reason).toMatch(/connection reading/);
    const verdictAt = Date.parse(unreadable!.ts);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.filter(call => call.at < verdictAt)).toHaveLength(1);
    expect(calls[1]!.at).toBeGreaterThan(verdictAt);
    for (const call of calls) expect(() => process.kill(call.pid, 0), JSON.stringify(call)).toThrow();
    expect(events.filter(event => event.event === "worker-harvest")).toHaveLength(0);
    expect(events.find(event => event.event === "worker-result")?.data.finished).toBe(true);
  }, 60_000);

  test("test: an interactive committed silent worker with flat CPU holding an open connection is still harvested, and an interactive worker burning CPU is still not concluded, so a connection leg applied to pane workers or a weakened CPU leg fails", async () => {
    const flat = await connectionCase("held", { interactive: true });
    expect(flat.events.filter(event => event.event === "worker-harvest")).toHaveLength(1);
    expect(flat.calls).toHaveLength(0);
    const burning = await connectionCase("held", { interactive: true, burning: true });
    expect(burning.events.filter(event => event.event === "worker-harvest")).toHaveLength(0);
    expect(burning.calls).toHaveLength(0);
    expect(burning.events.find(event => event.event === "worker-result")?.data.finished).toBe(true);
    const uncommitted = await connectionCase("none", { interactive: true, commits: false });
    expect(uncommitted.events.filter(event => event.event === "worker-harvest")).toHaveLength(0);
    expect(uncommitted.calls).toHaveLength(0);
  }, 60_000);

  test("the flat-CPU window is sized against the host's own CPU-clock quantum", () => {
    // darwin `ps` prints hundredths, linux whole seconds. Equality across a window shorter than the
    // quantum is not evidence: a throttled worker accrues less than one tick per sample and reads
    // flat while working. 30 ticks of the clock in use, floored — never a fixed two seconds.
    expect(harvestCpuFlatWindowMs(10)).toBe(3_000);
    expect(harvestCpuFlatWindowMs(1_000)).toBe(30_000);
    expect(harvestCpuFlatWindowMs(1_000)).toBeGreaterThan(harvestCpuFlatWindowMs(10));
  });

  test("test: a marker matching no live process yields a measurable reading while a snapshot that cannot be read yields none at all; a probe answering the empty tree the way it answers an unreadable one erases the distinction the conclusion depends on and fails", async () => {
    // The probe's two "no number" readings are opposites, and the triad turns on telling them
    // apart: a MEASURABLE reading means the snapshot was read and nothing of this worker was in it
    // — the strongest at-rest signal there is — while undefined means UNMEASURABLE and is journaled
    // rather than concluded on. A marker matching no process must produce the first; were it ever to
    // produce undefined, the triad would fall silent on exactly the finished, exited workers OBS-264
    // is about, and the feature would be gone with only a journal line to say so.
    // OBS-707: what this case exists to pin is that discrimination, not the arithmetic that the
    // empty sum happens to be. Asserting the empty tree at exactly zero states a fact about summing
    // no rows, and states it in the one place a loaded runner can also make true by accident.
    const marker = `tickmarkr-no-live-process-${randomBytes(16).toString("hex")}`;
    const restoreProbe = await cpuProbeFallback(process.cwd(), "unused", "flat");
    let empty: Awaited<ReturnType<typeof workerTreeCpuMs>>;
    try {
      empty = await workerTreeCpuMs(marker, process.cwd());
    } finally {
      restoreProbe();
    }
    const restoreDeny = denyPs();
    let unreadable: Awaited<ReturnType<typeof workerTreeCpuMs>>;
    try {
      unreadable = await workerTreeCpuMs(marker, process.cwd());
    } finally {
      restoreDeny();
    }

    // the empty tree: a reading, at the quantum it was read at
    expect(empty).toBeDefined();
    expect(Number.isFinite(empty!.ms)).toBe(true);
    expect(empty!.ms).toBeGreaterThanOrEqual(0);
    expect([10, 1_000]).toContain(empty!.resolutionMs); // the quantum is read off the rows, not assumed
    // the unreadable snapshot: no reading at all — missing evidence can never prove inactivity
    expect(unreadable).toBeUndefined();
    // demonstrated rather than claimed: a probe that answered the empty tree the way it answers an
    // unreadable one would erase the distinction, and this is the assertion that would then hold
    expect(() => expect(empty).toBeUndefined()).toThrow();
  });

  test("test: a harvest concluded over a worker tree that accrued processor time before falling quiet records that positive total beside the resolution it was read at and still concludes; the exact-zero form of that same row reds against this same fixture, which the case demonstrates rather than claims: that form fails", async () => {
    await withSeams(500, 200, async () => {
      // 5m stall window: if the triad did not conclude this wait, the 120s test budget would expire
      // long before the window did. The worker commits, prints no trailer, burns measurable CPU and
      // then goes quiet WITHOUT exiting — the shape every real harvested stall has and the one the
      // triad reads: what a conclusion turns on is FLATNESS across the window, never a total of
      // zero. A tree that burned before falling quiet is flat at a POSITIVE total.
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 5 })], {
        consult: { action: "human", notes: "a harvested attempt must never reach a consult" },
        tasks: { T1: [{ shell: `echo harvested > h.txt && ${COMMIT} h && ${BURN_IN_ROOT} && sleep 30` }] },
      });
      const restoreProbe = await cpuProbeFallback(repo, "run-harvest-ok", "quiet");
      let s: Awaited<ReturnType<typeof runDaemon>>;
      try {
        s = await runDaemon(repo, { adapters: [fake], runId: "run-harvest-ok", driver: hdriver() });
      } finally {
        restoreProbe();
      }

      expect(s.done).toEqual(["T1"]); // gated and merged on the harvested worktree
      const evs = evsOf(repo, "run-harvest-ok");
      const concluded = evs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1");
      expect(concluded).toHaveLength(1); // the triad ended the wait, not the window
      expect(concluded[0]!.data.commits).toBe(1);
      // the conclusion carries the reading it was drawn on, at the quantum that reading was taken
      // at — a harvest that never asked the accountant could record neither
      const cpuMs = concluded[0]!.data.cpuMs as number;
      expect(cpuMs).toBeGreaterThan(0);
      expect([10, 1_000]).toContain(concluded[0]!.data.cpuResolutionMs);
      // OBS-707, demonstrated rather than claimed: the exact-zero form of this same row reds
      // against this same fixture — it asserts a total the tree never had, and only an unloaded
      // runner whose worker exited before anything sampled it ever made it true
      expect(() => expect(cpuMs).toBe(0)).toThrow();
      // the carried worktree went to gates on THIS attempt — one dispatch, no fresh worker
      expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.some((e) => e.event === "gate-result" && e.taskId === "T1" && e.data.gate === "evidence" && e.data.pass === true)).toBe(true);
      expect(evs.some((e) => e.event === "gate-result" && e.taskId === "T1" && e.data.gate === "acceptance" && e.data.pass === true)).toBe(true);
      expect(evs.filter((e) => e.event === "consult-verdict")).toHaveLength(0); // no stall consult was bought
      expect(evs.findIndex((e) => e.event === "worker-harvest"))
        .toBeLessThan(evs.findIndex((e) => e.event === "gate-result"));
    });
  }, 120_000);

  test("test: a concluded harvest with failing gates falls into the existing retry ladder exactly as a trailered failure does", async () => {
    await withSeams(500, 200, async () => {
      // Same task, same red judge, same worker diff — the ONLY difference is whether the worker
      // emitted a trailer. The transcript must stay CLEAN of every pre-gate routing signature
      // (quota banner, provider outage, CLI-death text): a committed attempt whose tail carries
      // one now routes BEFORE gates by design — that precedence is pinned by the dedicated
      // routing tests below, and seeding a signature here would reroute instead of laddering.
      const red = {
        judge: { pass: false, criteria: [{ criterion: "done", met: false, reason: "not met" }] },
        consult: { action: "human", notes: "gates stayed red" },
      };
      const shell = `node -e ${shq('require("fs").appendFileSync("w.txt", `${Date.now()}-${process.pid}\\n`)')} && ${COMMIT} w`;

      const trailered = setupRepo([T("T1", { timeoutMinutes: 0.02 })], {
        ...red, tasks: { T1: [{ shell, result: { ok: true, summary: "claimed" } }] },
      });
      const claimed = await runDaemon(trailered.repo, { adapters: [trailered.fake, reviewOnlySeat(trailered.repo, trailered.scriptPath)], runId: "run-ladder-claimed" });

      const silent = setupRepo([T("T1", { timeoutMinutes: 0.02 })], {
        ...red, tasks: { T1: [{ shell }] }, // no trailer — harvested
      });
      const harvested = await runDaemon(silent.repo, { adapters: [silent.fake, reviewOnlySeat(silent.repo, silent.scriptPath)], runId: "run-ladder-harvested", driver: hdriver({ useRealRead: true }) });

      const ladder = (repo: string, runId: string) =>
        evsOf(repo, runId).filter((e) => e.event === "escalation").map((e) => e.data.step);
      expect(ladder(silent.repo, "run-ladder-harvested")).toEqual(ladder(trailered.repo, "run-ladder-claimed"));
      expect(ladder(silent.repo, "run-ladder-harvested")).toEqual(["retry", "escalate", "consult"]);
      expect(harvested.human).toEqual(claimed.human); // same terminal decision
      expect(harvested.human).toEqual(["T1"]);
      const parks = (repo: string, runId: string) =>
        evsOf(repo, runId).filter((e) => e.event === "task-human").map((e) => e.data.kind);
      expect(parks(silent.repo, "run-ladder-harvested")).toEqual(parks(trailered.repo, "run-ladder-claimed"));
      // every harvested attempt really was harvested — none of them was a stall consult
      expect(evsOf(silent.repo, "run-ladder-harvested").filter((e) => e.event === "worker-result-harvested")).toHaveLength(3);
      expect(evsOf(trailered.repo, "run-ladder-claimed").filter((e) => e.event === "worker-result-harvested")).toHaveLength(0);
      const assignments = (repo: string, runId: string) => evsOf(repo, runId)
        .filter((e) => e.event === "task-dispatch")
        .map((e) => e.data.assignment);
      expect(assignments(silent.repo, "run-ladder-harvested"))
        .toEqual(assignments(trailered.repo, "run-ladder-claimed"));
    });
  }, 180_000);

  test("a committed attempt that walls on quota still fails over — its commits ride the carry-forward, not a gate run", async () => {
    // T2 review (material, routing precedence): the harvest synthesis used to set ok:true and
    // finished:true BEFORE the quota branch, and the branch's `!finished` guard then made quota
    // failover unreachable for ANY harvested attempt — including one the loop already broke on a
    // journaled quota-banner. A worker that committed partial work and hit the wall bought a full
    // gate run (baseline+evidence+scope+judge+review) on throttled work, burned a ladder step
    // spec §4 says quota must not consume, and retried on the same throttled channel. The branch
    // now classifies the PRE-HARVEST outcome (workerFinished + the pre-synthesis parse): the
    // walled attempt fails over exactly like a commit-less one, and its commits survive via the
    // existing commitsToCarry/cherryPickCommits carry-forward into the next attempt's worktree.
    const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.02 })], {
      consult: { action: "human", notes: "a quota-routed attempt must never reach a consult" },
      tasks: { T1: [
        { shell: `echo partial > p.txt && ${COMMIT} p && printf '%s\\n' 'usage limit reached for this model'` }, // commits, then walls — no trailer
        { shell: "test -f p.txt", result: { ok: true, summary: "carried work verified" } },
      ] },
    });
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-harvest-quota-route", driver: hdriver({ useRealRead: true }) });

    expect(s.done).toEqual(["T1"]); // the other channel carried it to done
    const evs = evsOf(repo, "run-harvest-quota-route");
    // the walled attempt's commits WERE recognized — harvest journaling is not the defect — …
    expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1")).toHaveLength(1);
    // … but the attempt routed on its PRE-HARVEST outcome instead of buying a gate run
    const failover = evs.filter((e) => e.event === "quota-failover" && e.taskId === "T1");
    expect(failover).toHaveLength(1);
    expect(failover[0]!.data.from).not.toBe(failover[0]!.data.to);
    expect(evs.findIndex((e) => e.event === "gate-result"))
      .toBeGreaterThan(evs.findIndex((e) => e.event === "quota-failover")); // gates ran only on the failover attempt
    expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(2);
    // the landed commit survived the reroute through the existing carry-forward — never re-earned
    const recreations = evs.filter((e) => e.event === "worktree-recreation" && e.taskId === "T1");
    expect(recreations).toHaveLength(1);
    expect((recreations[0]!.data.attempted as string[]).length).toBe(1);
    expect(recreations[0]!.data.carried).toEqual(recreations[0]!.data.attempted);
    expect(evs.filter((e) => e.event === "consult-verdict")).toHaveLength(0);
  }, 120_000);

  test("a committed attempt on a dead channel is excluded and failed over — the synthesis cannot swallow auth-required", async () => {
    // Same precedence defect, dead-channel leg: classifyDeadChannel bails on any ok:true result,
    // so reading the SYNTHESIZED harvest result swallowed auth-required / setup-required /
    // provider-outage for every committed-but-walled attempt in BOTH modes — the channel stayed
    // eligible and the next attempt retried on a CLI that could never answer. Classification now
    // reads the pre-harvest parse, so the dead channel demotes and fails over while the commits
    // ride the same carry-forward as the quota case above.
    const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.02 })], {
      consult: { action: "human", notes: "a dead-channel-routed attempt must never reach a consult" },
      tasks: { T1: [
        { shell: `echo partial > p.txt && ${COMMIT} p && printf '%s\\n' 'Please run /login'` }, // commits, then the CLI reports it is dead — no trailer
        { shell: "test -f p.txt", result: { ok: true, summary: "carried work verified" } },
      ] },
    });
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-harvest-dead-route", driver: hdriver({ useRealRead: true }) });

    expect(s.done).toEqual(["T1"]);
    const evs = evsOf(repo, "run-harvest-dead-route");
    expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1")).toHaveLength(1);
    expect(evs.filter((e) => e.event === "channel-exclusion" && e.data.reason === "auth-required")).toHaveLength(1);
    const failover = evs.filter((e) => e.event === "dead-channel-failover" && e.data.reason === "auth-required");
    expect(failover).toHaveLength(1);
    expect(failover[0]!.data.from).not.toBe(failover[0]!.data.to);
    expect(evs.findIndex((e) => e.event === "gate-result"))
      .toBeGreaterThan(evs.findIndex((e) => e.event === "dead-channel-failover"));
    expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(2);
    const recreations = evs.filter((e) => e.event === "worktree-recreation" && e.taskId === "T1");
    expect(recreations).toHaveLength(1);
    expect((recreations[0]!.data.attempted as string[]).length).toBe(1);
    expect(recreations[0]!.data.carried).toEqual(recreations[0]!.data.attempted);
    expect(evs.filter((e) => e.event === "consult-verdict")).toHaveLength(0);
  }, 120_000);

  test("a committed attempt that then dies on a provider outage still requeues in place — the harvest cannot null the routing signature", async () => {
    await withSeams(500, 200, async () => {
      // T2 review (material, third routing branch): the harvest synthesis used to null the
      // pre-harvest cause for ANY harvested attempt, which made the v1.46 same-channel requeue
      // unreachable whenever commits landed — control fell through to classifyDeadChannel, whose
      // OUTAGE_RE matched the same banner and demoted the channel for every later attempt AND
      // every later task in the run, breaking the documented "a transient blip still recovers in
      // place" invariant. Every existing provider-death fixture exits, so workerFinished is true
      // and the harvest never fires — this worker COMMITS, prints the outage banner, and HANGS
      // (no exit, no trailer), the exact OBS-264 shape. The cause must survive synthesis: the
      // capped same-channel requeue fires, the channel is never demoted, and the commits ride
      // the carry-forward into the requeued attempt. The free requeue does not burn the attempt
      // counter, so the SAME scripted step replays — p.txt's presence in the recreated worktree
      // (carried forward) is what turns the replay into a trailer-emitting finisher.
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.05 })], {
        consult: { action: "human", notes: "a provider-death requeue must never reach a consult" },
        tasks: { T1: [
          { shell: `if [ -f p.txt ]; then test -s p.txt; else echo partial > p.txt && ${COMMIT} p && printf '%s\\n' 'Unable to reach the model provider' && sleep 60; fi`, result: { ok: true, summary: "carried work verified" } },
        ] },
      });
      const restoreProbe = await cpuProbeFallback(repo, "run-harvest-provider-death", "flat");
      let s: Awaited<ReturnType<typeof runDaemon>>;
      try {
        s = await runDaemon(repo, { adapters: [fake], runId: "run-harvest-provider-death", driver: hdriver({ useRealRead: true }) });
      } finally {
        restoreProbe();
      }

      expect(s.done).toEqual(["T1"]); // the free same-channel requeue carried it to done
      const evs = evsOf(repo, "run-harvest-provider-death");
      // the harvest still recognized and journaled the committed work — recognition is not the defect
      expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1")).toHaveLength(1);
      // the worker's OWN outcome keeps its provider-death signature through the synthesis …
      expect(evs.filter((e) => e.event === "worker-result" && e.data.cause === "provider-death")).toHaveLength(1);
      // … so the capped same-channel requeue fires BEFORE any gate run …
      const requeues = evs.filter((e) => e.event === "provider-death-requeue" && e.taskId === "T1");
      expect(requeues).toHaveLength(1);
      expect(evs.findIndex((e) => e.event === "gate-result"))
        .toBeGreaterThan(evs.findIndex((e) => e.event === "provider-death-requeue"));
      // … and the transient blip never demotes the channel — no dead-channel classification at all
      expect(evs.filter((e) => e.event === "channel-exclusion")).toHaveLength(0);
      expect(evs.filter((e) => e.event === "dead-channel-failover")).toHaveLength(0);
      // the requeue kept the same assignment and did not burn the attempt counter
      expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(2);
      const dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
      expect(dispatches[1]!.data.assignment).toEqual(dispatches[0]!.data.assignment);
      // the landed commit survived the requeue through the existing carry-forward — never re-earned
      const recreations = evs.filter((e) => e.event === "worktree-recreation" && e.taskId === "T1");
      expect(recreations).toHaveLength(1);
      expect((recreations[0]!.data.attempted as string[]).length).toBe(1);
      expect(recreations[0]!.data.carried).toEqual(recreations[0]!.data.attempted);
      expect(evs.filter((e) => e.event === "consult-verdict")).toHaveLength(0);
    });
  }, 120_000);

  test("a silent retry that only carries a prior attempt's commits is gated on the spot, never redispatched to re-earn them", async () => {
    // T2 review (material): harvest eligibility was measured against THIS attempt's post-carry
    // HEAD, so a retry that produced nothing of its own — while its worktree already held the
    // entire deliverable, cherry-picked forward — was invisible to both the triad and the
    // synthesis. Reproduced exactly: attempt 0 commits and walls on quota; attempt 1 receives that
    // commit and goes silent WITHOUT COMMITTING ANYTHING ITSELF. Before the fix the journal showed
    // worktree-recreation, then a stall consult, with no gate-result and no worker-result-harvested
    // — finished work sitting unverified in a worktree that was eligible to be bought again. The
    // commit-less retry is the whole point of this fixture: every other harvest case here lands a
    // fresh commit, which is exactly what hid this defect.
    await withSeams(300, 200, async () => {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.05 })], {
        consult: { action: "human", notes: "a carried-only retry must never reach a stall consult" },
        tasks: { T1: [
          { shell: `echo carried > c.txt && ${COMMIT} c && printf '%s\\n' 'usage limit reached for this model'` },
          { shell: "sleep 30" }, // silent, flat CPU, and not one commit of its own
        ] },
      });
      const restoreProbe = await cpuProbeFallback(repo, "run-harvest-carried-only", "flat");
      let s: Awaited<ReturnType<typeof runDaemon>>;
      try {
        s = await runDaemon(repo, { adapters: [fake], runId: "run-harvest-carried-only", driver: hdriver({ useRealRead: true }) });
      } finally {
        restoreProbe();
      }

      expect(s.done).toEqual(["T1"]);
      const evs = evsOf(repo, "run-harvest-carried-only");
      // attempt 0 routed on quota, as its own dedicated case pins …
      expect(evs.filter((e) => e.event === "quota-failover" && e.taskId === "T1")).toHaveLength(1);
      // … and its commit rode the carry-forward into attempt 1's recreated worktree
      const recreations = evs.filter((e) => e.event === "worktree-recreation" && e.taskId === "T1");
      expect(recreations).toHaveLength(1);
      expect(recreations[0]!.data.carried).toEqual(recreations[0]!.data.attempted);
      expect((recreations[0]!.data.carried as string[]).length).toBe(1);
      // the carried-only retry was harvested and GATED — the assertion that was red before the fix
      const harvested = evs.filter((e) => e.event === "worker-result-harvested" && e.data.attempt === 1);
      expect(harvested).toHaveLength(1);
      expect((harvested[0]!.data.commits as string[]).length).toBe(1); // the carried one; the worker made none
      const from = evs.indexOf(harvested[0]!);
      expect(evs.slice(from).some((e) => e.event === "gate-result" && e.taskId === "T1")).toBe(true);
      // and nothing was redispatched to re-produce work the worktree already held
      expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(2);
      expect(evs.filter((e) => e.event === "consult-verdict")).toHaveLength(0);
    });
  }, 120_000);

  test("a carried-only silent retry on a dead channel still routes first — the harvest gates a worktree, it never certifies a channel", async () => {
    // The same carried-only retry, with a routing signature on it. Recognizing carried work must
    // not cost the pre-harvest routing precedence the closed-set constraint pins: attempt 1 lands
    // no commit of its own, is harvestable purely on the carry-forward, and STILL fails its dead
    // channel over before any gate runs on it. Both features are live in this one fixture — the
    // harvested event proves the harvest fired, the exclusion proves routing outranked it.
    await withSeams(100, 100, async () => {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.01 })], {
        judge: [
          { pass: false, criteria: [{ criterion: "done", met: false, reason: "retry once" }] },
          { pass: true, criteria: [{ criterion: "done", met: true, reason: "carried work is valid" }] },
        ],
        consult: { action: "human", notes: "unexpected gate failure" },
        tasks: { T1: [
          { shell: `echo landed > landed.txt && ${COMMIT} landed`, result: { ok: true, summary: "landed" } },
          { shell: "printf '%s\\n' 'Please run /login'; sleep 2" },
          { shell: "true", result: { ok: true, summary: "verified carried work" } },
        ] },
      });

      await runDaemon(repo, {
        adapters: [fake],
        runId: "run-harvest-attempt-base",
        driver: hdriver({ useRealRead: true }),
      });
      const evs = evsOf(repo, "run-harvest-attempt-base");

      const dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
      expect(dispatches.length).toBeGreaterThanOrEqual(3);
      // the carried-only retry IS recognized as holding work …
      expect(evs.filter((e) => e.event === "worker-result-harvested" && e.data.attempt === 1)).toHaveLength(1);
      // … and still routes on its PRE-HARVEST outcome, before any gate sees that worktree
      expect(evs.filter((e) => e.event === "channel-exclusion" && e.data.reason === "auth-required")).toHaveLength(1);
      const failover = evs.filter((e) => e.event === "dead-channel-failover" && e.data.reason === "auth-required");
      expect(failover).toHaveLength(1);
      const attempt1 = evs.indexOf(dispatches[1]!);
      const attempt2 = evs.indexOf(dispatches[2]!);
      const window = evs.slice(attempt1, attempt2);
      expect(window.some((e) => e.event === "dead-channel-failover")).toBe(true);
      expect(window.some((e) => e.event === "gate-result")).toBe(false);
      const recreations = evs.filter((e) => e.event === "worktree-recreation" && e.taskId === "T1");
      expect(recreations.length).toBeGreaterThanOrEqual(2);
      expect(recreations.every((e) => (e.data.carried as string[]).length === 1)).toBe(true);
    });
  }, 120_000);

  const assertWaitLoopStopsAccountant = async () => {
    const probeDir = makeTestTempDir("tickmarkr-accountant-cleanup-");
    const probe = join(probeDir, "probe.ts");
    const daemonUrl = new URL("../../../src/run/daemon.ts", import.meta.url).href;
    const driverUrl = new URL("../../../src/drivers/subprocess.ts", import.meta.url).href;
    const helperUrl = new URL("../../helpers/tmprepo.ts", import.meta.url).href;
    const journalUrl = new URL("../../../src/run/journal.ts", import.meta.url).href;
    writeFileSync(probe, [
      `import { setAttemptHardTimeoutMsForTests, runDaemon, resetHarvestCpuFlatMsForTests, resetHarvestSilentMsForTests, setHarvestCpuFlatMsForTests, setHarvestSilentMsForTests } from ${JSON.stringify(daemonUrl)};`,
      `import { SubprocessDriver } from ${JSON.stringify(driverUrl)};`,
      `import { setupRepo, T } from ${JSON.stringify(helperUrl)};`,
      `import { Journal } from ${JSON.stringify(journalUrl)};`,
      "async function main() {",
      'const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 5 })], { tasks: { T1: [{ shell: "echo working" }] }, consult: { action: "human", notes: "unreadable worker" } });',
      "const inner = new SubprocessDriver();",
      "let reads = 0;",
      "const driver = {",
      '  id: "accountant-cleanup-probe", interactive: true,',
      "  slot: inner.slot.bind(inner), run: inner.run.bind(inner),",
      "  waitOutput: async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return false; },",
      '  read: async () => { if (++reads >= 2) throw new Error("probe read failure"); return "working-on-it"; },',
      '  waitAgentStatus: inner.waitAgentStatus.bind(inner), status: async () => "working",',
      "  notify: inner.notify.bind(inner), close: inner.close.bind(inner), worktree: inner.worktree.bind(inner),",
      "};",
      "setAttemptHardTimeoutMsForTests(600); setHarvestSilentMsForTests(0); setHarvestCpuFlatMsForTests(60_000);",
      "try {",
      '  const summary = await runDaemon(repo, { adapters: [fake], runId: "run-accountant-cleanup", driver });',
      '  if (!Journal.open(repo, "run-accountant-cleanup").read().some((row) => row.event === "contact-unreadable" && row.data.source === "driver")) throw new Error("the wait loop never observed the injected failure");',
      '  if (!summary.human.includes("T1")) throw new Error(`unexpected summary: ${JSON.stringify(summary)}`);',
      "} finally { resetHarvestSilentMsForTests(); resetHarvestCpuFlatMsForTests(); }",
      `process.stdout.write(${JSON.stringify(SETTLED_MARKER + "\n")});`,
      "}",
      "main().catch((error) => { console.error(error); process.exitCode = 1; });",
    ].join("\n"));

    const child = spawn(process.execPath, ["--import", "tsx", probe], {
      cwd: dirname(fileURLToPath(import.meta.url)),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const { stdout, stderr, exitCode, settled, launchTimedOut, killedForLeak } = await waitForSettledExit(child);

    expect(launchTimedOut, stderr).toBe(false);
    expect(settled, stderr).toBe(true);
    expect(killedForLeak, stderr).toBe(false);
    expect(exitCode, stderr).toBe(0);
    expect(stdout).toContain(SETTLED_MARKER);
  };
  test("a wait-loop exception always stops the worker CPU accountant", assertWaitLoopStopsAccountant, 90_000);

  test("test: the settled-exit bound passes a child that starts slowly and exits within the bound after printing its settled marker, and kills one that prints the marker and keeps running, so a bound measured from spawn fails", async () => {
    const slow = spawn(process.execPath, ["-e", `
      setTimeout(() => {
        process.stdout.write(${JSON.stringify(SETTLED_MARKER + "\n")});
        setTimeout(() => process.exit(0), 100);
      }, 4_500);
    `], { stdio: ["ignore", "pipe", "pipe"] });
    const exited = await waitForSettledExit(slow);
    expect(exited, exited.stderr).toMatchObject({ settled: true, launchTimedOut: false, killedForLeak: false, exitCode: 0 });
    expect(() => process.kill(slow.pid!, 0)).toThrow();

    const leaking = spawn(process.execPath, ["-e", `
      process.stdout.write(${JSON.stringify(SETTLED_MARKER + "\n")});
      setInterval(() => {}, 1000);
    `], { stdio: ["ignore", "pipe", "pipe"] });
    const killed = await waitForSettledExit(leaking);
    expect(killed, killed.stderr).toMatchObject({ settled: true, launchTimedOut: false, killedForLeak: true, exitCode: null });
    expect(leaking.signalCode).toBe("SIGKILL");
    expect(() => process.kill(leaking.pid!, 0)).toThrow();
  }, 90_000);

  test("test: a worker still burning CPU is not concluded however silent its tracker is", async () => {
    // Pin three seconds, not one sparse observation: the window crosses three complete burner/gap
    // cycles on both CPU-clock resolutions, so only retained exited-child CPU can hold it open.
    setAttemptHardTimeoutMsForTests(7_200);
    try { await withSeams(300, 3_000, async () => {
      // Commits ahead of base AND a frozen tracker: two of the three legs are satisfied from the
      // first slice. The worker then burns, so the CPU leg alone must hold the wait open.
      // The persistent worker launches CPU-heavy tool children for 120ms, then waits 800ms. Every
      // child exits before the next sparse daemon observation; the persistent shell itself is idle.
      const runId = "run-harvest-busy";
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.12 })], {
        consult: { action: "human", notes: "stalled" },
        tasks: { T1: [{ shell: `echo busy > b.txt && ${COMMIT} b && ${burnInShortChildren()}` }] },
      });
      const restoreProbe = await cpuProbeFallback(repo, runId);
      let s: Awaited<ReturnType<typeof runDaemon>>;
      let waited = 0;
      try {
        const startedAt = Date.now();
        s = await runDaemon(repo, { adapters: [fake], runId, driver: hdriver() });
        waited = Date.now() - startedAt;
      } finally {
        restoreProbe();
      }

      const evs = evsOf(repo, "run-harvest-busy");
      // the triad never concluded this wait — the CPU leg alone held it, since the other two were
      // satisfied from the first slice
      expect(evs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1")).toHaveLength(0);
      expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(0); // nor killed
      expect(waited).toBeGreaterThanOrEqual(7_200);
      expect(evs.filter((e) => e.event === "worker-hard-timeout")).toHaveLength(1);
      expect(evs.find((e) => e.event === "worker-result" && e.taskId === "T1")!.data.cause).toBe("stall-timeout");
      // The CPU leg governs WHEN a wait ends, never whether landed work is gated: once the window
      // itself expired at the fixture's hard ceiling, the same carried worktree was still gated
      // rather than redispatched. The busy worker cannot be silently harvested before that ceiling.
      expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(1);
      expect(s.done).toEqual(["T1"]);
    }); } finally { resetAttemptHardTimeoutMsForTests(); }
  }, 120_000);

  // OBS-548: the dead-channel fast-kill concluded on three CHANNEL-side legs — no trailer, an
  // unchanged launch tree, no output growth — and read none of the CPU this same loop already
  // measures. A worker holding 219,290 ms of tree CPU accruing at ~90 ms/s was declared dead at
  // 607 s of silence: its verification pass discarded, its gates run on a partial harvest, a healthy
  // channel demoted. The three runs below hold every one of those channel legs identical and vary
  // ONLY the CPU reading, so the kill's own arithmetic is the single thing under test.
  test("test: a dead-channel conclusion drawn over a tree that accrued processor time before falling quiet records that positive total while a tree still accruing is held instead of concluded; the exact-zero form of that row reds against this fixture and fails", async () => {
    // 3s flat window, the shipped value on a hundredths host: the burner below runs in short-lived
    // children with ~800ms gaps, so a shorter window would read one gap as rest and answer the
    // test's own question. 0.12m of stall window leaves the kill room to land long before expiry.
    setAttemptHardTimeoutMsForTests(7_200);
    try { await withSeams(300, 3_000, async () => {
      setDeadChannelFastKillMsForTests(100);
      const run = async (runId: string, shell: string, cpu: "flat" | "accruing" | "denied") => {
        const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.12 })], {
          consult: { action: "human", notes: "a stalled worker parks" },
          tasks: { T1: [{ shell }] }, // no trailer, no commit — the tree never changes after launch
        });
        const restore = cpu === "denied"
          ? denyPs()
          : await cpuProbeFallback(repo, runId, cpu === "flat" ? "quiet" : "bursty");
        try {
          await runDaemon(repo, { adapters: [fake], runId, driver: hdriver() });
        } finally {
          restore();
        }
        return evsOf(repo, runId);
      };

      // the flat tree BURNS first and only then falls quiet: flatness is the reading the kill draws
      // on, and a tree that worked before going silent is flat at a positive total
      const flat = await run("run-fastkill-cpu-flat", `${BURN_IN_ROOT}; sleep 30`, "flat");
      const accruing = await run("run-fastkill-cpu-busy", burnInShortChildren(), "accruing");
      const denied = await run("run-fastkill-cpu-denied", "sleep 30", "denied");

      const rows = (evs: JournalEvent[], event: string) =>
        evs.filter((e) => e.event === event && e.taskId === "T1");
      const heldReasons = (evs: JournalEvent[]) => rows(evs, "worker-dead-held").map((e) => e.data.reason);

      // flat CPU under a silent tracker and an unchanged tree: the channel really is dead
      expect(rows(flat, "worker-dead")).toHaveLength(1);
      // the death carries the reading it concluded on — a kill that never asked cannot record one
      const deadCpuMs = rows(flat, "worker-dead")[0]!.data.cpuMs as number;
      expect(deadCpuMs).toBeGreaterThan(0);
      expect(rows(flat, "worker-dead")[0]!.data.cpuResolutionMs).toBeTypeOf("number");
      // OBS-707, demonstrated rather than claimed: the exact-zero form of this row reds against
      // this fixture. It was never asserting the property the kill reads — flatness across the
      // window — only that no sample had caught the tree working, which suite-parallel contention
      // decides (2.1.2 CI: 10 on macOS, 100 on ubuntu; 2.1.3 CI: 10, 110 and 1)
      expect(() => expect(deadCpuMs).toBe(0)).toThrow();

      // a live CPU delta is a live worker, by construction — the kill stands down and says why
      expect(rows(accruing, "worker-dead")).toHaveLength(0);
      expect(heldReasons(accruing)).toEqual(["cpu-accruing"]); // journaled once per attempt

      // unmeasurable is never evidence a worker stopped: the fail-open contract the probe states
      expect(rows(denied, "worker-dead")).toHaveLength(0);
      expect(heldReasons(denied)).toEqual(["cpu-unmeasurable"]);
      expect(rows(denied, "worker-harvest-unmeasurable").length).toBeGreaterThan(0);
    }); } finally { resetAttemptHardTimeoutMsForTests(); }
  }, 120_000);

  test("test: the synthesized no-trailer result is journaled as harvested, distinct from a worker-claimed ok", async () => {
    await withSeams(500, 200, async () => {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 5 })], {
        tasks: { T1: [{ shell: `echo silent > s.txt && ${COMMIT} s` }] },
      });
      const restoreProbe = await cpuProbeFallback(repo, "run-harvest-journal", "flat");
      try {
        await runDaemon(repo, { adapters: [fake], runId: "run-harvest-journal", driver: hdriver() });
      } finally {
        restoreProbe();
      }
      const evs = evsOf(repo, "run-harvest-journal");

      // the parsed truth is recorded first and stays truthful: the worker claimed nothing
      const parsed = evs.filter((e) => e.event === "worker-result" && e.taskId === "T1");
      expect(parsed).toHaveLength(1);
      expect(parsed[0]!.data.ok).toBe(false);
      expect(parsed[0]!.data.finished).toBe(false);
      expect(parsed[0]!.data.summary).toBe(NO_TRAILER_SUMMARY);
      // the synthesis is its OWN event — a worker-claimed ok can never produce this row
      const synthesized = evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1");
      expect(synthesized).toHaveLength(1);
      expect(synthesized[0]!.data.source).toBe("harvest");
      expect(synthesized[0]!.data.summary).toBe(HARVESTED_RESULT_SUMMARY);
      expect((synthesized[0]!.data.commits as string[]).length).toBe(1);
      expect(evs.findIndex((e) => e.event === "worker-result"))
        .toBeLessThan(evs.findIndex((e) => e.event === "worker-result-harvested"));

      // and a genuine worker-claimed ok never mints one
      const claimed = setupRepo([T("T1")], {
        tasks: { T1: [{ shell: `echo claimed > c.txt && ${COMMIT} c`, result: { ok: true, summary: "claimed" } }] },
      });
      await runDaemon(claimed.repo, { adapters: [claimed.fake], runId: "run-claimed-journal" });
      const claimedEvs = evsOf(claimed.repo, "run-claimed-journal");
      expect(claimedEvs.filter((e) => e.event === "worker-result-harvested")).toHaveLength(0);
      expect(claimedEvs.some((e) => e.event === "worker-result" && e.data.ok === true && e.data.finished === true)).toBe(true);
    });
  }, 120_000);

  test("no attempt whose worktree already carries the work is redispatched from scratch", async () => {
    await withSeams(500, 200, async () => {
      // A permanently red gate, so the ladder runs its full length and every attempt is a silent
      // worker that has already landed a commit. The invariant under test is per-attempt: whatever
      // the ladder decides next, the attempt that HOLDS the work is the attempt that gets verified.
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 5 })], {
        judge: { pass: false, criteria: [{ criterion: "done", met: false, reason: "not met" }] },
        consult: { action: "human", notes: "gates stayed red" },
        tasks: { T1: [{ shell: `echo work >> w.txt && ${COMMIT} w` }] },
      });
      const restoreProbe = await cpuProbeFallback(repo, "run-harvest-never-redone", "flat");
      try {
        await runDaemon(repo, { adapters: [fake], runId: "run-harvest-never-redone", driver: hdriver() });
      } finally {
        restoreProbe();
      }
      const evs = evsOf(repo, "run-harvest-never-redone");

      const harvests = evs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1");
      expect(harvests.length).toBeGreaterThan(1); // several attempts, every one of them carrying work
      // every harvest reaches gates BEFORE any next dispatch: the carried worktree is what got
      // verified, so no attempt was ever spent re-producing work the worktree already held.
      for (const h of harvests) {
        const from = evs.indexOf(h);
        const next = evs.findIndex((e, i) => i > from && e.event === "task-dispatch");
        const window = evs.slice(from, next === -1 ? evs.length : next);
        expect(window.some((e) => e.event === "gate-result")).toBe(true);
      }
      // one harvest per attempt: no attempt ended in the stall consult that buys a fresh worker
      expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(harvests.length);
      // and the landed commits ride every worktree recreation intact — nothing is ever re-earned
      const recreations = evs.filter((e) => e.event === "worktree-recreation" && e.taskId === "T1");
      expect(recreations.length).toBeGreaterThan(0);
      for (const r of recreations) {
        expect((r.data.attempted as string[]).length).toBeGreaterThan(0);
        expect(r.data.carried).toEqual(r.data.attempted);
      }
    });
  }, 180_000);

  test("a burning seeded worker is never concluded: its launch is outside the probed tree, so it has no CPU leg at all", async () => {
    // Review finding: interactiveSeed adapters (kimi) are launched by runInteractiveSeed, NOT by the
    // dispatch script — so a probe keyed to the script found nothing, read 0, called it FLAT, and
    // could harvest a worker that was mid-turn. tickmarkr does not own that launch line (the adapter
    // does, and it must be delivered verbatim), so the seeded path has no measurable CPU leg and is
    // never concluded by the triad; it keeps the no-redispatch half of OBS-264 through the tail.
    // Both seams are pinned SHORT on purpose: that removes "the window was too long" as an
    // explanation, so a probe that trusted its own zero would conclude this worker within seconds.
    const hardMs = 3_000;
    setAttemptHardTimeoutMsForTests(hardMs);
    try { await withSeams(200, 100, async () => {
      const { repo, scriptPath } = setupRepo([T("T1", { timeoutMinutes: 0.15 })], {
        consult: { action: "human", notes: "stalled" },
        tasks: { T1: [{ shell: "unused — the seed launch is the dispatch" }] },
      });
      const ready = "SEED-READY";
      // a tenth of a core, not a whole one: what this case needs is a worker that is ALIVE and
      // quiet with commits landed, and the suite runs test files in parallel forks — every
      // core-second here is charged to whatever else is running (tests/cockpit/live.test.ts sweeps
      // the frame-contract domain single-threaded and sits ~3% under its own timeout).
      const seedLaunch = `echo ${ready} && echo seeded > s.txt && ${COMMIT} s && ${burnFor(hardMs + 3_000, 10)}`;
      const fake = new FakeAdapter(scriptPath) as FakeAdapter & { interactiveSeed?: unknown };
      fake.interactiveCommand = () => null; // kimi's shape: no argv-seeding surface at all
      fake.interactiveSeed = {
        launch: () => seedLaunch,
        readinessMatch: ready,
        seedLine: (promptFile: string) => `Read ${promptFile} and do exactly what it says.`,
      };

      // Only the FIRST delivery spawns: a real seeded TUI receives the seed line as typed input, so
      // spawning a second process for it would both lie about the tree and drop the launch's handle.
      let launched: string | undefined;
      const inner = new SubprocessDriver();
      const driver = hdriver({
        waitOutput: inner.waitOutput.bind(inner), // real: readiness must be genuinely observed
        read: inner.read.bind(inner),
        run: async (slot: Slot, cmd: string) => {
          if (launched !== undefined) return;
          launched = cmd;
          await inner.run(slot, cmd);
        },
        slot: inner.slot.bind(inner), close: inner.close.bind(inner), worktree: inner.worktree.bind(inner),
      });
      const s = await runDaemon(repo, { adapters: [fake], runId: "run-harvest-seeded", driver });

      // the burning seeded worker was NOT concluded — the assertion that goes red the moment the
      // probe treats "my marker matched nothing" as "this worker is at rest"
      const evs = evsOf(repo, "run-harvest-seeded");
      expect(evs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1")).toHaveLength(0);
      // the launch really did bypass the dispatch script (the gap is structural, not incidental)
      // and the daemon says so out loud rather than leaving a silent hole in the feature
      expect(launched).toBe(agentShellCommand(seedLaunch)); // queue row 439: delivered sealed
      const unmeasurable = evs.filter((e) => e.event === "worker-harvest-unmeasurable" && e.taskId === "T1");
      expect(unmeasurable).toHaveLength(1); // once per attempt, not once per slice
      expect(unmeasurable[0]!.data.reason).toContain("interactive-seed");
      // and the other half of OBS-264 still holds on this path: the attempt's end (its hard ceiling — the CPU leg
      // is held unmeasurable, so the window cannot conclude) gates the commits
      // the seeded worker landed instead of buying a fresh worker to re-produce them
      expect(evs.filter((e) => e.event === "worker-hard-timeout" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(1);
      expect(s.done).toEqual(["T1"]); // and the attempt's end, its pinned hard ceiling, still gates the work it landed
    }); } finally { resetAttemptHardTimeoutMsForTests(); }
  }, 120_000);

  test("a headless worker that committed and went quiet is harvested without riding out its window", async () => {
    // Review finding: the triad lived only in the interactive wait loop, so a print-mode worker —
    // the fallback EVERY adapter without a TUI surface lands in — still paid the full stall window.
    // A real SubprocessDriver (runDaemon's default), a real 5m window, and a worker that commits and
    // then sleeps: alive, zero CPU, silent. It must be concluded in seconds, not minutes.
    await withSeams(500, 200, async () => {
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 5 })], {
        consult: { action: "human", notes: "a harvested attempt must never reach a consult" },
        tasks: { T1: [{ shell: `echo headless > h.txt && ${COMMIT} h && sleep 20` }] },
      });
      const restoreProbe = await cpuProbeFallback(repo, "run-harvest-headless", "flat");
      let s: Awaited<ReturnType<typeof runDaemon>>;
      try {
        s = await runDaemon(repo, { adapters: [fake], runId: "run-harvest-headless" });
      } finally {
        restoreProbe();
      }

      expect(s.done).toEqual(["T1"]);
      // ANL-022 §3 T1 #29 (EV, T-F1): 5 min window > T = 120 s;
      // s.done == [T1] and the worker-harvest row still reject the long path.
      const evs = evsOf(repo, "run-harvest-headless");
      const concluded = evs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1");
      expect(concluded).toHaveLength(1);
      expect(concluded[0]!.data.commits).toBe(1);
      expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.filter((e) => e.event === "consult-verdict")).toHaveLength(0);
    });
  }, 120_000);

  test("a headless worker that commits and exits cleanly without a trailer is harvested, never counted as completion", async () => {
    // T2 review (material): print mode set `finished` from the EXIT MARKER, so a worker that
    // committed and exited normally without a trailer entered the tail as finished:true — the
    // synthesis is gated on !workerFinished, so it never fired: gates ran on the worker's own
    // ok:false with no HARVESTED_RESULT_SUMMARY and no worker-result-harvested row. That is the
    // natural exit path every headless adapter takes; the other headless case here keeps its
    // process alive until the triad breaks the loop, which is exactly what hid this. `finished`
    // now means the trailer in BOTH modes, and the cause taxonomy's "clean-exit-no-trailer" —
    // unreachable in print mode until now — names the shape.
    const shell = `echo exited > e.txt && ${COMMIT} e`; // exits immediately; no trailer at all
    const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 5 })], {
      consult: { action: "human", notes: "a harvested attempt must never reach a consult" },
      tasks: { T1: [{ shell }] },
    });
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-harvest-print-exit" });

    expect(s.done).toEqual(["T1"]);
    const evs = evsOf(repo, "run-harvest-print-exit");
    // the exit marker ended the wait — the triad never ran, so this is the natural-exit path
    expect(evs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1")).toHaveLength(0);
    // the parsed worker truth stays truthful: it exited, it claimed nothing
    const parsed = evs.filter((e) => e.event === "worker-result" && e.taskId === "T1");
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.data.finished).toBe(false);
    expect(parsed[0]!.data.exitCode).toBe(0);
    expect(parsed[0]!.data.summary).toBe(NO_TRAILER_SUMMARY);
    expect(parsed[0]!.data.cause).toBe("clean-exit-no-trailer");
    // and the committed worktree reached gates through the synthesis, on this same attempt
    const synthesized = evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1");
    expect(synthesized).toHaveLength(1);
    expect(synthesized[0]!.data.summary).toBe(HARVESTED_RESULT_SUMMARY);
    expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(1);
    expect(evs.filter((e) => e.event === "consult-verdict")).toHaveLength(0);

    // the SAME shell with a trailer is a worker-claimed completion — no synthesis, finished:true.
    // Both outcomes are reachable in this fixture; only the trailer differs.
    const claimed = setupRepo([T("T1", { timeoutMinutes: 5 })], {
      tasks: { T1: [{ shell, result: { ok: true, summary: "claimed" } }] },
    });
    await runDaemon(claimed.repo, { adapters: [claimed.fake], runId: "run-harvest-print-claimed" });
    const claimedEvs = evsOf(claimed.repo, "run-harvest-print-claimed");
    expect(claimedEvs.filter((e) => e.event === "worker-result-harvested")).toHaveLength(0);
    expect(claimedEvs.some((e) => e.event === "worker-result" && e.data.finished === true && e.data.ok === true)).toBe(true);
  }, 120_000);

  test("an unreadable ps stops the CPU accountant instead of forking one every 100ms for the rest of the window", async () => {
    // T2 review (material): the accountant samples at 10Hz and each sample forks bash + ps. Where
    // ps is unsupported or DENIED — the managed-sandbox class, and the named fail-open path — every
    // sample fails, so it kept forking for the remainder of the stall window: tens of thousands of
    // processes per silent attempt, multiplied by daemon concurrency, for a probe that can never
    // conclude anything. Persistent failure is structural, so the sampler stops. This shims `ps`
    // itself (a bash function via BASH_ENV, the same seam the sandbox fallback uses) to fail and
    // COUNT its calls, then measures the count against a window long enough that an unbounded
    // sampler would have forked ~90 times.
    const dir = makeTestTempDir("tickmarkr-ps-denied-");
    const counter = join(dir, "calls");
    const bashEnv = join(dir, "bash-env");
    writeFileSync(counter, "");
    writeBashEnvFixture(bashEnv, 'ps() { printf x >> "$TICKMARKR_TEST_PS_CALLS"; return 1; }\n');
    const prior = { bashEnv: process.env.BASH_ENV, calls: process.env.TICKMARKR_TEST_PS_CALLS };

    setAttemptHardTimeoutMsForTests(9_000);
    try { await withSeams(200, 200, async () => {
      // commits, then stays alive and silent for the whole 9s window — the accountant's own
      // population, and the one it must not keep forking through
      const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: 0.15 })], {
        consult: { action: "human", notes: "an unmeasurable probe must never reach a consult" },
        tasks: { T1: [{ shell: `echo denied > d.txt && ${COMMIT} d && sleep 20` }] },
      });
      let s: Awaited<ReturnType<typeof runDaemon>>;
      process.env.BASH_ENV = bashEnv;
      process.env.TICKMARKR_TEST_PS_CALLS = counter;
      try {
        s = await runDaemon(repo, { adapters: [fake], runId: "run-harvest-ps-denied", driver: hdriver() });
      } finally {
        if (prior.bashEnv === undefined) delete process.env.BASH_ENV;
        else process.env.BASH_ENV = prior.bashEnv;
        if (prior.calls === undefined) delete process.env.TICKMARKR_TEST_PS_CALLS;
        else process.env.TICKMARKR_TEST_PS_CALLS = prior.calls;
      }

      const calls = readFileSync(counter, "utf8").length;
      expect(calls).toBeGreaterThan(0); // the accountant really did start — otherwise this proves nothing
      expect(calls).toBeLessThanOrEqual(25); // bounded by the cap, NOT by the 9s window
      const evs = evsOf(repo, "run-harvest-ps-denied");
      // it fails open exactly as before: nothing is concluded on an unreadable snapshot, the gap is
      // named once, and the attempt's end — its pinned hard ceiling, since the unmeasurable CPU leg holds the
      // window — still gates the work the worker landed
      expect(evs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1")).toHaveLength(0);
      const unmeasurable = evs.filter((e) => e.event === "worker-harvest-unmeasurable" && e.taskId === "T1");
      expect(unmeasurable).toHaveLength(1);
      expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1")).toHaveLength(1);
      expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(1);
      expect(s.done).toEqual(["T1"]);
    }); } finally { resetAttemptHardTimeoutMsForTests(); }
  }, 120_000);

  // ── the harvest's precedence over every sibling guard in the wait loop ───────────────────────
  // The closed set is: the routing branches (quota + dead-channel classification — the two cases
  // above), the dead-channel fast-kill, the liveness nudge, and the noTrailerStreak accounting.
  // Each member below gets a fixture in which BOTH the harvest and that member can genuinely fire:
  // a fixture where only one of them is reachable proves precedence for neither, so every case
  // here carries a second run of the SAME fixture, differing only in the seam that decides which
  // member wins, and asserts the other one really was live in it.

  // Member: the liveness nudge (T1/OBS-262). A worker that COMMITS and goes quiet is harvestable
  // from the first slice, at seams pinned BELOW the nudge gate exactly as the shipped harvest 5m
  // sits below the shipped nudge 10m — and the adapter here is on the nudge allowlist, claude-code's
  // shape and the only member of it. Before the hold, the harvest concluded such an attempt at the
  // harvest gate and closed its slot, so the nudge was unreachable for every committed claude-code
  // worker: the CPU leg cannot tell "idle because finished" from "idle while holding an unsubmitted
  // turn in the input box" — both read flat CPU under a silent tracker — and the nudge is the one
  // signal that can. Holding concludes at nudge+grace instead of the whole window, and the landed
  // commits still go to gates through the same synthesis.
  test("a committed worker on a nudgeable adapter is nudged first — the harvest holds, then gates the same work", async () => {
    const fixture = (runId: string) => setupRepo([T("T1", { timeoutMinutes: 5 })], {
      consult: { action: "human", notes: `${runId}: a harvested attempt must never reach a consult` },
      tasks: { T1: [{ shell: `echo nudgeable > n.txt && ${COMMIT} n` }] }, // commits, then exits: flat CPU, silent tracker
    });
    await withSeams(200, 200, async () => {
      setNudgeTimingForTests(1_500, 600); // harvest gate (200ms) strictly below the nudge gate, as 5m < 10m
      try {
        // 1) the nudgeable run: the harvest is eligible from the first slice and must NOT take it
        const held = fixture("run-harvest-nudge-held");
        NUDGEABLE_ADAPTERS.add("fake");
        let nudges = 0;
        let s: Awaited<ReturnType<typeof runDaemon>>;
        const restoreProbe = await cpuProbeFallback(held.repo, "run-harvest-nudge-held", "flat");
        try {
          s = await runDaemon(held.repo, {
            adapters: [held.fake], runId: "run-harvest-nudge-held",
            driver: hdriver({ nudge: async () => { nudges++; return true; }, notify: async () => {} }),
          });
        } finally {
          NUDGEABLE_ADAPTERS.delete("fake");
          restoreProbe();
        }
        const evs = evsOf(held.repo, "run-harvest-nudge-held");
        // the rescue was reachable: it fired, and the harvest never preempted it
        expect(nudges).toBe(1);
        expect(evs.filter((e) => e.event === "worker-nudge" && e.taskId === "T1")).toHaveLength(1);
        expect(evs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1")).toHaveLength(0);
        // the hold is bounded by the nudge's own grace, never by the 5m window
        expect(evs.filter((e) => e.event === "worker-nudge-expired" && e.taskId === "T1")).toHaveLength(1);
        // ANL-022 §3 T1 #30 (EV, T-F1): 5 min window > T = 120 s;
        // the single worker-nudge-expired row above proves grace expiry.
        // and the OBS-264 win survives the hold: the committed work is still gated on THIS attempt
        expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1")).toHaveLength(1);
        expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(1);
        expect(evs.filter((e) => e.event === "consult-verdict")).toHaveLength(0);
        expect(s.done).toEqual(["T1"]);

        // 2) the SAME fixture with the adapter off the allowlist — nothing else changed. It
        // harvests at these very seams, which is what makes run 1's silence a HOLD rather than a
        // fixture in which the triad could never have concluded anything.
        const free = fixture("run-harvest-nudge-free");
        const restoreFree = await cpuProbeFallback(free.repo, "run-harvest-nudge-free", "flat");
        try {
          await runDaemon(free.repo, {
            adapters: [free.fake], runId: "run-harvest-nudge-free",
            driver: hdriver({ nudge: async () => true, notify: async () => {} }),
          });
        } finally {
          restoreFree();
        }
        const freeEvs = evsOf(free.repo, "run-harvest-nudge-free");
        expect(freeEvs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1")).toHaveLength(1);
        expect(freeEvs.filter((e) => e.event === "worker-nudge" && e.taskId === "T1")).toHaveLength(0);
      } finally {
        resetNudgeTimingForTests();
      }
    });
  }, 120_000);

  // Member: the dead-channel fast-kill. Its worktree clause and the harvest are mutually exclusive
  // by construction: committed work changes the launch tree, irrespective of whether a nudge can
  // reach the pane. An unreachable pane holding commits is therefore never condemned as a dead
  // empty tree, and its existing work goes straight to gates.
  // OBS-548 moved the MECHANISM and left the claim standing. Until v1.97 a failed delivery LIFTED
  // both holds — `(!nudgePending || nudgeFailed)` — so this pane was concluded 2.2 s after
  // `worker-nudge-failed` and the delivery failure was itself the trigger, on precisely the
  // population that has no input box to accept a nudge. Now both holds stand, so the pane rides its
  // OWN attempt to its end — the held nudge keeps the window from concluding, so that end is the hard ceiling,
  // pinned here at 6.5 s, just past the 6 s window (queue row 102) — and the no-trailer tail harvests the same
  // commits off the same worktree: still harvested, still never condemned, but by the attempt's end rather than by
  // the failure.
  test("an unreachable pane holding commits is harvested rather than condemned by failed delivery, and its work still gated", async () => {
    const fixture = (id: string) => setupRepo([T("T1", { timeoutMinutes: 0.1 })], { // 6s window, held to the 6.5s ceiling
      consult: { action: "human", notes: "an unreachable pane must never reach a consult" },
      tasks: { T1: [{ shell: `echo ${id} > u.txt && ${COMMIT} u` }] },
    });
    setAttemptHardTimeoutMsForTests(6_500);
    try { await withSeams(300, 200, async () => {
      NUDGEABLE_ADAPTERS.add("fake");
      setNudgeTimingForTests(300, 400);
      setDeadChannelFastKillMsForTests(1_500); // kill window well inside the 6s: an unheld kill fires at ~1.5s
      try {
        // 1) the delivery fails, so neither hold lifts: no kill, no triad harvest, and the held nudge keeps the
        //    window from concluding, so the pinned hard ceiling ends the attempt — and the committed tree is
        //    still what goes to gates.
        const killed = fixture("unreachable");
        const restoreProbe = await cpuProbeFallback(killed.repo, "run-harvest-unreachable", "flat");
        let s: Awaited<ReturnType<typeof runDaemon>>;
        let waited = 0;
        try {
          const startedAt = Date.now();
          s = await runDaemon(killed.repo, {
            adapters: [killed.fake], runId: "run-harvest-unreachable",
            driver: hdriver({ nudge: async () => false, notify: async () => {} }), // both deliveries fail → nudgeFailed
          });
          waited = Date.now() - startedAt;
        } finally {
          restoreProbe();
        }
        const evs = evsOf(killed.repo, "run-harvest-unreachable");
        expect(evs.filter((e) => e.event === "worker-nudge-failed" && e.taskId === "T1")).toHaveLength(1);
        expect(evs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(0);
        expect(evs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1")).toHaveLength(0);
        expect(waited).toBeGreaterThanOrEqual(6_000); // ridden to the hard ceiling past the 6s window, not short-circuited
        // the conclusion is still not a redispatch: the same worktree went to gates
        expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1")).toHaveLength(1);
        expect(evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(1);
        expect(s.done).toEqual(["T1"]);

        // 2) the SAME fixture with the adapter off the allowlist — nothing else changed, and the
        //    seams are identical. No nudge is ever owed, so nothing is pending and nothing can fail
        //    to deliver: the triad concludes on the very evidence leg 1 also had, far inside that
        //    window. This is what makes leg 1's silence a HOLD rather than a fixture in which
        //    nothing could ever have been concluded.
        NUDGEABLE_ADAPTERS.delete("fake");
        const free = fixture("free");
        const restoreFree = await cpuProbeFallback(free.repo, "run-harvest-unreachable-free", "flat");
        try {
          await runDaemon(free.repo, {
            adapters: [free.fake], runId: "run-harvest-unreachable-free",
            driver: hdriver({ nudge: async () => false, notify: async () => {} }),
          });
        } finally {
          restoreFree();
        }
        const freeEvs = evsOf(free.repo, "run-harvest-unreachable-free");
        expect(freeEvs.filter((e) => e.event === "worker-nudge-failed" && e.taskId === "T1")).toHaveLength(0);
        expect(freeEvs.filter((e) => e.event === "worker-harvest" && e.taskId === "T1")).toHaveLength(1);
        expect(freeEvs.filter((e) => e.event === "worker-dead" && e.taskId === "T1")).toHaveLength(0);
        // ANL-022 §3 T1 #20 (EV, T-F1), T = 120 s: the hard ceiling past 6 s
        // writes worker-result-harvested but NO worker-harvest. The row above excludes it;
        // keep the held leg's >= 6 s lower bound as well.
      } finally {
        NUDGEABLE_ADAPTERS.delete("fake");
        resetNudgeTimingForTests();
        resetDeadChannelFastKillMsForTests();
      }
    }); } finally { resetAttemptHardTimeoutMsForTests(); }
  }, 120_000);

  // Member: the noTrailerStreak accounting (OBS-57). A harvested attempt is a no-trailer window —
  // gates are the truth about its WORKTREE, never about its CHANNEL. Reading the synthesized
  // ok/finished here reset the streak on every harvest, so a CLI that produces commits and swallows
  // every trailer was immune to the two-window demotion and stayed first pick for the whole run.
  test("a harvested attempt still burns a no-trailer window — the channel is demoted, never certified", async () => {
    const red = {
      judge: { pass: false, criteria: [{ criterion: "done", met: false, reason: "not met" }] },
      consult: { action: "human", notes: "gates stayed red" },
    };
    const shell = `echo work >> w.txt && ${COMMIT} w`;
    await withSeams(300, 200, async () => {
      // 1) silent worker, red gates: every attempt is harvested, and the channel demotes on the second
      const silent = setupRepo([T("T1", { timeoutMinutes: 5 })], { ...red, tasks: { T1: [{ shell }] } });
      const restoreProbe = await cpuProbeFallback(silent.repo, "run-harvest-streak", "flat");
      try {
        await runDaemon(silent.repo, { adapters: [silent.fake, reviewOnlySeat(silent.repo, silent.scriptPath)], runId: "run-harvest-streak", driver: hdriver() });
      } finally {
        restoreProbe();
      }
      const evs = evsOf(silent.repo, "run-harvest-streak");
      const dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
      const key = (a: unknown) => `${(a as { adapter: string }).adapter}:${(a as { model: string }).model}`;

      // both features live in this one fixture: the attempts really were harvested and gated …
      expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1").length).toBeGreaterThanOrEqual(2);
      expect(evs.some((e) => e.event === "gate-result" && e.taskId === "T1")).toBe(true);
      // … and the missing trailers still accumulated into the OBS-57 demotion
      const demotions = evs.filter((e) => e.event === "channel-demotion" && e.taskId === "T1");
      expect(demotions).toHaveLength(1);
      expect(demotions[0]!.data.streak).toBe(2);
      expect(demotions[0]!.data.channel).toBe(key(dispatches[0]!.data.assignment));
      // the demotion is not cosmetic: no later attempt was dispatched back onto that channel
      const after = evs.slice(evs.indexOf(demotions[0]!)).filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
      expect(after.length).toBeGreaterThan(0);
      expect(after.every((e) => key(e.data.assignment) !== demotions[0]!.data.channel)).toBe(true);

      // 2) the SAME fixture, same red gates, same diff — the worker merely emits a trailer. No
      // demotion, so run 1's demotion came from the missing trailers and not from the red ladder.
      const trailered = setupRepo([T("T1", { timeoutMinutes: 5 })], {
        ...red, tasks: { T1: [{ shell, result: { ok: true, summary: "claimed" } }] },
      });
      await runDaemon(trailered.repo, { adapters: [trailered.fake, reviewOnlySeat(trailered.repo, trailered.scriptPath)], runId: "run-harvest-streak-claimed" });
      const claimedEvs = evsOf(trailered.repo, "run-harvest-streak-claimed");
      expect(claimedEvs.filter((e) => e.event === "worker-result-harvested")).toHaveLength(0);
      expect(claimedEvs.filter((e) => e.event === "channel-demotion")).toHaveLength(0);
    });
  }, 180_000);

  // ── v1.85 T3: the repair seam, composed with this suite's own fixture ────────────────────────
  // The repair decision reads `commits` and `lostCommits` from an attempt the HARVEST concluded, so
  // it is proven here rather than beside a trailer-emitting worker: the same run must show T1's
  // liveness nudge firing on a worker holding commits ahead of base BEFORE anything concludes it,
  // and the review-only failure that follows must buy a repair instead of a fresh re-onboarding.
  test("test: a review-only failure with fully carried commits dispatches a repair attempt whose prompt carries the diff content and the findings verbatim, and in the same composed fixture a nudge-eligible worker with commits ahead of base still receives the merged liveness nudge before any conclude", async () => {
    const { repo, fake } = setupRepo(
      // complexity 8 puts the task above review.complexityThreshold; the command oracle keeps
      // acceptance deterministic so REVIEW is the only gate that can fail.
      [T("T1", { complexity: 8, timeoutMinutes: 5, acceptance: [{ oracle: "command", command: "true" }] })],
      {
        review: {
          approve: false,
          findings: [{ note: "`renderRow` in src/ui/row.ts drops the last column", severity: "material" }],
          comments: [{ path: "src/ui/row.ts", line: 88, body: "off-by-one in `renderRow`" }],
        },
        consult: { action: "human", notes: "a repair fixture must never reach a consult" },
        // commits, then goes quiet without a trailer — the OBS-264 shape, carrying real work
        tasks: { T1: [{ shell: `echo carried > repairable.txt && ${COMMIT} carried` }] },
      },
    );
    await withSeams(200, 200, async () => {
      setNudgeTimingForTests(1_500, 600); // harvest gate (200ms) strictly below the nudge gate, as 5m < 10m
      NUDGEABLE_ADAPTERS.add("fake");
      let nudges = 0;
      const restoreProbe = await cpuProbeFallback(repo, "run-repair-review", "flat");
      try {
        await runDaemon(repo, {
          adapters: [fake], runId: "run-repair-review",
          driver: hdriver({ nudge: async () => { nudges++; return true; }, notify: async () => {} }),
        });
      } finally {
        NUDGEABLE_ADAPTERS.delete("fake");
        resetNudgeTimingForTests();
        restoreProbe();
      }
      const evs = evsOf(repo, "run-repair-review");

      // ── the merged liveness nudge still runs, and still runs FIRST ──
      expect(nudges).toBeGreaterThanOrEqual(1);
      const firstNudge = evs.findIndex((e) => e.event === "worker-nudge" && e.taskId === "T1");
      expect(firstNudge).toBeGreaterThanOrEqual(0);
      const concludes = ["worker-harvest", "worker-result-harvested", "worker-result"];
      const firstConclude = evs.findIndex((e) => concludes.includes(e.event) && e.taskId === "T1");
      expect(firstConclude).toBeGreaterThan(firstNudge); // nudged before any conclude, never after
      // the worker really did hold commits ahead of base, and that work reached the gates
      expect(evs.filter((e) => e.event === "worker-result-harvested" && e.taskId === "T1").length).toBeGreaterThanOrEqual(1);

      // ── review-only failure over fully carried commits → a REPAIR attempt ──
      const reviewFail = evs.find((e) => e.event === "gate-result" && e.taskId === "T1"
        && e.data.gate === "review" && e.data.pass === false)!;
      expect(reviewFail).toBeDefined();
      // both review rounds this engagement earned a repair (the budget is 2); the second one's
      // dispatch never happens because the review round cap parks the task first.
      const repairs = evs.filter((e) => e.event === "repair-attempt" && e.taskId === "T1");
      expect(repairs.length).toBeGreaterThanOrEqual(1);
      expect(repairs[0]!.data.gates).toEqual(["review"]);
      expect(String(repairs[0]!.data.findings)).toContain("renderRow"); // the findings ride the ledger
      const sent = evs.filter((e) => e.event === "repair-dispatch" && e.taskId === "T1");
      expect(Number(sent[0]!.data.diffBytes)).toBeGreaterThan(0);
      const dispatches = evs.filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
      expect(dispatches.length).toBeGreaterThanOrEqual(2);
      expect(dispatches[1]!.data.retryMode).toBe("repair"); // not a fresh re-onboarding

      // ── the repair prompt carries the diff CONTENT and the findings VERBATIM ──
      const prompt = readFileSync(join(tickmarkrDir(repo), "runs", "run-repair-review", "prompts", "T1-a1.md"), "utf8");
      expect(prompt).toContain("## Repair attempt — make the rule these findings name hold");
      expect(prompt).toContain(String(reviewFail.data.details)); // the journal's own bytes, unabridged
      expect(prompt).toContain("`renderRow` in src/ui/row.ts drops the last column");
      expect(prompt).toMatch(/read it with `git diff [0-9a-f]{40}\.\.HEAD`/); // the command and the files, not a hash manifest
      expect(prompt).toContain("- repairable.txt +1 -0");
    });
  }, 240_000);

});

// These carry/retry scenarios author work on both fake vendors. Keep the third seat
// local and review-only, with the same scripted verdict and explicit closure evidence.
function reviewOnlySeat(repo: string, scriptPath: string): FakeAdapter {
  const configPath = join(tickmarkrDir(repo), "config.yaml");
  const config = parseYaml(readFileSync(configPath, "utf8"));
  config.routing ??= {};
  config.routing.deny ??= {};
  config.routing.deny.workers ??= {};
  config.routing.deny.workers.adapters = [...new Set([...(config.routing.deny.workers.adapters ?? []), "third-review"])];
  writeFileSync(configPath, stringifyYaml(config));
  const seat = new FakeAdapter(scriptPath);
  seat.id = "third-review";
  seat.vendor = "third-vendor";
  seat.probe = async () => ({ installed: true, authed: true, version: "fake", models: [seat.id],
    modelAuth: { [seat.id]: { authed: true, probedAt: "2026-07-16T00:00:00.000Z" } } });
  seat.channels = () => [{ adapter: seat.id, model: seat.id, vendor: seat.vendor, channel: "api", tier: "frontier" }];
  seat.headlessCommand = (file) => {
    const prompt = readFileSync(file, "utf8");
    const prior = [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map((m) => m[1]);
    const { review } = JSON.parse(readFileSync(scriptPath, "utf8"));
    return `printf '%s\\n' ${shq(JSON.stringify({ ...review, nonce: extractPromptNonce(prompt),
      resolved: review.approve ? prior : [], reraised: review.approve ? [] : prior }))}`;
  };
  return seat;
}

// OBS-1173: a busy worker launches short-lived tool children; one exiting between the reap's cwd
// probe and its identity recheck is a normal race, not unreadable ownership. Treating it as unknown
// parked the whole attempt as "cleanup unknown" and swallowed the harvest (7/9 reds at 3-way load).
describe("reap: a candidate exiting after its cwd probe is spared, never unknown (OBS-1173)", () => {
  const sweep = async (recheck: string | null | undefined, cwdReadable = true, childListedFor = Infinity) => {
    const root = realpathSync(makeTestTempDir("reap-race"));
    const marker = join(root, "dispatch.sh");
    const group = 700_001;
    const child = 700_002;
    const rows = new Map<number, stall.ReapProcess>([
      [group, { pid: group, ppid: 1, group, session: "9", identity: `${group}:o`, command: `bash ${marker}` }],
      [child, { pid: child, ppid: group, group, session: "9", identity: `${child}:o`, command: "tool-child" }],
    ]);
    let snapshots = 0;
    vi.spyOn(stall.workerReapHost, "snapshot").mockImplementation(async () =>
      [...rows.values()].filter((r) => r.pid !== child || snapshots++ < childListedFor).map((r) => ({ ...r })));
    vi.spyOn(stall.workerReapHost, "inspect").mockImplementation(async (pid) =>
      pid === child && !cwdReadable ? undefined : { cwd: root });
    vi.spyOn(stall.workerReapHost, "identity").mockImplementation(async (pid) =>
      pid === child ? recheck : rows.get(pid)?.identity);
    vi.spyOn(stall.workerReapHost, "kill").mockImplementation((pid) => { rows.delete(Math.abs(pid)); });
    try {
      return await stall.reapOwnedProcessGroup(group, root, { marker, excludedGroups: [], excludedWorktrees: [], strays: [], signal: AbortSignal.abort() }); // one look
    } finally { vi.restoreAllMocks(); }
  };

  test("an exited candidate yields a clean census while a reused pid still fails closed", async () => {
    expect(await sweep(undefined)).toEqual([]);
    expect(await sweep("700002:replacement")).toBeNull();
  });

  // OBS-1173 add.2: a probe that timed out or was signalled proves nothing. A live in-worktree
  // candidate whose recheck FAILS is unknown (harvest refused), on both the readable-cwd branch and
  // the unreadable-cwd branch; a pid that is really gone is still spared on both.
  // Public CI 37302193795 (D-1263): a tool child exiting during the reap loses its cwd but keeps its
  // birth identity until it is reaped. Once a fresh snapshot no longer lists it (ps drops Z rows) it has
  // finished and is spared; while that snapshot still lists it live it stays unknown.
  test("a candidate with no readable cwd and an unchanged identity is spared once a fresh snapshot no longer lists it, and unknown while it is still listed", async () => {
    expect(await sweep("700002:o", false, 1)).toEqual([]);
    expect(await sweep("700002:o", false)).toBeNull();
  });

  test("a failed identity recheck is unknown, never gone — on either cwd branch", async () => {
    expect(await sweep(null)).toBeNull();
    expect(await sweep(null, false)).toBeNull();
    expect(await sweep(undefined, false)).toEqual([]);
  });

  // Public CI 37324617042 (D-1278): an exiting process can stay listed for a moment after its cwd is
  // gone, so the reap reads up to three fresh snapshots before calling it unknown.
  test("a candidate with no readable cwd still listed by two fresh snapshots is spared once the third omits it, and unknown while all three list it", async () => {
    expect(await sweep("700002:o", false, 3)).toEqual([]);
    expect(await sweep("700002:o", false, 4)).toBeNull();
  });
});

// Public CI 37324617042 (D-1278): a worker that exited cleanly can still leave a census the reap
// cannot read. That is the same stall disposition as a reap before harvest — a printed park that
// approve --recheck re-verifies — never a silent task failure, and a kept slot is still closed once.
describe("reap after a clean exit: an unreadable census parks the task, never fails it silently (D-1278)", () => {
  test.each([["kept panes", "visibility:\n  keepPanes: run\n"], ["attempt panes", "visibility:\n  keepPanes: attempt\n"]] as const)("%s: a clean exit whose census is unreadable parks a recheck-able stall and never starts gates", async (label, cfg) => {
    const { repo, fake } = setupRepo([T("T1")], {
      tasks: { T1: [{ shell: `echo one > one.txt && ${COMMIT} one`, result: { ok: true, summary: "one" } }] },
    }, cfg);
    vi.restoreAllMocks(); // the sweeps above leave reap-host spies installed
    const snapshot = vi.spyOn(stall.workerReapHost, "snapshot").mockResolvedValue(undefined);
    vi.spyOn(stall.workerReapHost, "pause").mockResolvedValue(undefined);
    try {
      const inner = new SubprocessDriver();
      const closes: string[] = [];
      const driver = {
        id: "reap-exit", interactive: false,
        status: inner.status.bind(inner), run: inner.run.bind(inner), waitOutput: inner.waitOutput.bind(inner),
        waitAgentStatus: inner.waitAgentStatus.bind(inner), read: inner.read.bind(inner), notify: inner.notify.bind(inner),
        worktree: inner.worktree.bind(inner), slot: inner.slot.bind(inner),
        async close(s: Slot) { closes.push(s.name); return inner.close(s); },
      } as ExecutorDriver;
      const runId = `run-reap-exit-${label.split(" ")[0]}`;
      const s = await runDaemon(repo, { adapters: [fake], runId, driver });
      const evs = Journal.open(repo, runId).read();
      expect(s.failed, label).toEqual([]);
      expect(s.human, label).toEqual(["T1"]);
      expect(evs.find((e) => e.event === "task-human" && e.taskId === "T1")?.data, label)
        .toMatchObject({ kind: "stall", reapFailure: expect.stringMatching(/^worker group \d+ cleanup unknown \(looked 3 times; the computer may be too busy\)$/) });
      expect(evs.some((e) => e.event === "phase-start" && e.data.phase === "gates"), label).toBe(false);
      if (label === "kept panes") expect(closes.filter((name) => name.includes("T1-worker-")), label).toHaveLength(1);
    } finally { snapshot.mockRestore(); vi.mocked(stall.workerReapHost.pause).mockRestore(); }
  }, 60_000);
});

// OBS-1170: ownership is the recorded group, the dispatch root and descendants observed while the
// root lived — never the session id. On Linux a same-session sibling in a kept pane whose cwd is the
// worktree is not a descendant and must survive; an observed descendant that detached is still ours.
describe("reap: a same-session non-descendant survives, an observed detached descendant is reaped (OBS-1170)", () => {
  const sweep = async (descendantObserved: boolean) => {
    const root = realpathSync(makeTestTempDir("reap-session"));
    const marker = join(root, "dispatch.sh");
    const group = 710_001;
    const sibling = 710_002; // same session as the dispatch, child of the pane shell, cwd in the worktree
    const detached = 710_003; // setsid child of the dispatch: its own group and session
    const rows = new Map<number, stall.ReapProcess>([
      [1, { pid: 1, ppid: 0, group: 1, session: "1", identity: "1:o", command: "init" }],
      [700, { pid: 700, ppid: 1, group: 700, session: "700", identity: "700:o", command: "pane-shell" }],
      [group, { pid: group, ppid: 700, group, session: "700", identity: `${group}:o`, command: `bash ${marker}` }],
      [sibling, { pid: sibling, ppid: 700, group: sibling, session: "700", identity: `${sibling}:o`, command: "operator-job" }],
      [detached, { pid: detached, ppid: 1, group: detached, session: String(detached), identity: `${detached}:o`, command: "stray" }],
    ]);
    const killed: number[] = [];
    vi.spyOn(stall.workerReapHost, "snapshot").mockImplementation(async () => [...rows.values()].map((r) => ({ ...r })));
    vi.spyOn(stall.workerReapHost, "inspect").mockImplementation(async () => ({ cwd: root }));
    vi.spyOn(stall.workerReapHost, "identity").mockImplementation(async (pid) => rows.get(pid)?.identity);
    vi.spyOn(stall.workerReapHost, "kill").mockImplementation((pid) => {
      killed.push(pid);
      if (pid < 0) { for (const row of rows.values()) if (row.group === -pid) rows.delete(row.pid); return; }
      rows.delete(pid);
    });
    try {
      const strays: number[] = [];
      const survivors = await stall.reapOwnedProcessGroup(group, root, { marker, session: "700", strays,
        descendants: descendantObserved ? new Map([[detached, `${detached}:o`]]) : undefined,
        excludedGroups: [], excludedWorktrees: [] });
      return { survivors, strays, killed, alive: [...rows.keys()] };
    } finally { vi.restoreAllMocks(); }
  };

  test("the same-session sibling is never signalled; the observed descendant is reaped only when observed", async () => {
    const observed = await sweep(true);
    expect(observed.survivors).toEqual([]);
    expect(observed.strays).toEqual([710_003]);
    expect(observed.killed).not.toContain(710_002);
    expect(observed.alive).toContain(710_002);
    expect(observed.alive).not.toContain(710_003);
    const unobserved = await sweep(false);
    expect(unobserved.survivors).toEqual([]);
    expect(unobserved.killed).not.toContain(710_002);
    expect(unobserved.killed).not.toContain(710_003);
    expect(unobserved.alive).toEqual(expect.arrayContaining([710_002, 710_003]));
  });
});

// ── OBS-1109: a daemon that died while its worker ran must harvest that attempt on resume ──────────
// The interrupted attempt is written exactly as a live daemon writes it (task-dispatch, then a
// worker-launch carrying the attempt's nonce, dispatch script and slot) and then left unanswered: no
// worker-result, the task branch holding the finished work, and a still-running process in the
// attempt's owned group. The fake script would commit redo.txt if the task were dispatched again.
describe("resume harvest: an interrupted finished attempt is gated, never redispatched (OBS-1109)", () => {
  const fake2 = { adapter: "fake", model: "fake-2", channel: "api" as const, tier: "frontier" as const };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // A terminal host that outlives daemon instances. Every driver instance starts EMPTY, as production
  // drivers do after a restart: the journaled slot is unknown to it until the daemon restores the
  // owned pane by name through its read-only adopt, and its reconcile closes every owned pane the
  // journal fold no longer desires. A name the host does not hold cannot be adopted.
  class PaneHost { panes = new Map<string, string | Error>(); closed: string[] = []; }
  const hostDriver = (host: PaneHost): ExecutorDriver => {
    const inner = new SubprocessDriver();
    const adopted = new Map<string, string>(); // slot id → pane name
    let n = 0;
    return {
      id: "pane-host", interactive: false,
      slot: inner.slot.bind(inner),
      // a read-only binding to the pane the host still holds under the owned name — never an allocation
      adopt: async (s: Slot) => {
        if (!host.panes.has(s.name)) throw new Error(`no pane ${s.name} to adopt`);
        const id = `host-${++n}`;
        adopted.set(id, s.name);
        return { id, name: s.name, cwd: s.cwd };
      },
      run: inner.run.bind(inner), waitOutput: inner.waitOutput.bind(inner),
      waitAgentStatus: inner.waitAgentStatus.bind(inner), status: inner.status.bind(inner),
      read: async (s: Slot, lines: number) => {
        const name = adopted.get(s.id);
        if (!name) return inner.read(s, lines);
        const pane = host.panes.get(name);
        if (pane === undefined) throw new Error(`pane ${name} is closed`);
        if (pane instanceof Error) throw pane;
        return pane;
      },
      notify: inner.notify.bind(inner),
      close: async (s: Slot) => { if (adopted.has(s.id)) host.panes.delete(adopted.get(s.id)!); else await inner.close(s); },
      worktree: inner.worktree.bind(inner),
      reconcile: async (desired, runId) => {
        for (const name of Array.from(host.panes.keys())) {
          if (desired.has(formatOwnedName(canonicalizeLegacyName(name, runId)))) continue;
          host.panes.delete(name);
          host.closed.push(name);
        }
      },
    } as ExecutorDriver;
  };

  test("test: the resumed production daemon harvests a finished interrupted branch with a matching trailer versus gating committed trailerless work before any worker dispatch, so redoing either finished attempt fails", async () => {
    // "live-result": a LIVE daemon recorded the worker's own result and died before handling its reap —
    // that row never proves cleanup, so the resume reaps the still-running orphan before harvesting it
    for (const mode of ["trailer", "trailerless", "live-result"] as const) {
      const trailer = mode !== "trailerless";
      const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [
        { shell: `echo redo > redo.txt && ${COMMIT} redo`, result: { ok: true, summary: "redone" } },
      ] } });
      const runId = `run-resume-harvest-${mode}`;
      const base = await gitHead(repo);
      const wt = await new SubprocessDriver().worktree(repo, `tickmarkr/${runId}--T1`, base);
      writeFileSync(join(wt, "harvest.txt"), "finished before the daemon died\n");
      git(wt, "add", "-A");
      git(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--no-gpg-sign", "-qm", "finished work");
      const journal = Journal.create(repo, runId);
      journal.append("run-start", undefined, { baseRef: base, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
      writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
      const nonce = "a1b2c3d4";
      const dispatchScript = join(journal.dir, "T1-a0.sh");
      writeFileSync(dispatchScript, "sleep 30\n");
      // the worker the dead daemon launched is still running in its own group — it must be reaped first
      const orphan = spawn("bash", [dispatchScript], { cwd: wt, detached: true, stdio: "ignore" });
      orphan.unref();
      writeFileSync(`${dispatchScript}.${nonce}.pgid`, `${orphan.pid}\n`);
      const slot = { id: `pane-${runId}`, name: `T1-worker-fake-a0-${runId.replace(/^run-/, "")}`, cwd: wt };
      journal.append("task-dispatch", "T1", { assignment: fake2, attempt: 0, workerDispatchOrdinal: 0, retryMode: "fresh" });
      journal.append("worker-launch", "T1", { attempt: 0, retryMode: "fresh", nonce, dispatchScript, driver: "pane-world", slot });
      if (mode === "live-result") {
        journal.append("worker-result", "T1", { ok: true, summary: "t1 finished before the daemon died", deviations: [], finished: true, exitCode: 0, mode: "print" });
      }
      const host = new PaneHost();
      // trailerless: the pane holds no trailer, only the committed branch speaks for the attempt
      if (mode === "trailer") host.panes.set(slot.name, `working…\nTICKMARKR_RESULT_${nonce} {"ok":true,"summary":"t1 finished before the daemon died","deviations":[]}\n`);
      if (mode === "trailerless") host.panes.set(slot.name, "working…\n");
      try {
        const s = await runDaemon(repo, { adapters: [fake], runId, resume: true, driver: hostDriver(host) });
        expect(s.done).toEqual(["T1"]);
        const all = journal.read();
        const post = all.slice(all.findIndex((e) => e.event === "run-resume") + 1);
        expect(post.filter((e) => e.event === "task-dispatch" || e.event === "worker-launch")).toEqual([]);
        const harvests = post.filter((e) => e.event === "worker-result-harvested");
        expect(harvests).toHaveLength(1);
        expect(harvests[0]!.data).toMatchObject({
          attempt: 0, source: "resume", trailer,
          summary: trailer ? "t1 finished before the daemon died" : HARVESTED_RESULT_SUMMARY,
        });
        if (mode === "live-result") expect(post.filter((e) => e.event === "worker-result")).toEqual([]); // finished, never rewritten
        else expect(post.find((e) => e.event === "worker-result")!.data).toMatchObject({ finished: trailer, ok: trailer, attempt: 0 });
        // owned-process cleanup precedes the harvest, and the orphan is gone
        const reaped = post.findIndex((e) => e.event === "worker-process-reaped");
        expect(reaped).toBeGreaterThanOrEqual(0);
        expect(reaped).toBeLessThan(post.indexOf(harvests[0]!));
        expect(post[reaped]!.data).toMatchObject({ attempt: 0, processGroup: orphan.pid, survivors: [] });
        expect(alive(orphan.pid!)).toBe(false);
        // the startup reconcile spared the evidence pane; once harvested it is swept like any other
        if (mode === "trailer") expect(host.closed).toEqual([slot.name]);
        expect(post.some((e) => e.event === "gate-result")).toBe(true);
        expect(post.find((e) => e.event === "task-done")!.data.assignment).toEqual(fake2);
        expect(git(repo, "show", `tickmarkr/${runId}:harvest.txt`)).toBe("finished before the daemon died");
        expect(() => git(repo, "show", `tickmarkr/${runId}:redo.txt`)).toThrow();
      } finally {
        if (alive(orphan.pid!)) process.kill(-orphan.pid!, "SIGKILL");
      }
    }
  }, 60_000);

  // The production Orca driver keeps an instance-local slot registry and Orca has no adopt verb, so
  // a FRESH OrcaDriver binds the interrupted attempt's terminal only on ownership evidence: the one tab
  // carrying the journaled owned title on the tracked worktree, resolving to one terminal whose
  // scrollback proves the task checkout. Through that binding the real driver reads the pane: a
  // matching trailer is harvested, a foreign one is declined, and no candidate at all stays unreadable
  // — declined, never classified. The exec seam emulates the orca CLI; the live CLI is never reached.
  test("a fresh production OrcaDriver adopts the interrupted owned terminal on ownership evidence: a matching trailer is harvested, a foreign trailer and an absent terminal are declined onto recovery", async () => {
    for (const mode of ["matching", "foreign", "absent"] as const) {
      const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [
        { shell: `echo redo > redo.txt && ${COMMIT} redo`, result: { ok: true, summary: "redone" } },
      ] } });
      const runId = `run-resume-harvest-orca-${mode}`;
      const base = await gitHead(repo);
      const wt = await new SubprocessDriver().worktree(repo, `tickmarkr/${runId}--T1`, base);
      writeFileSync(join(wt, "harvest.txt"), "finished before the daemon died\n");
      git(wt, "add", "-A");
      git(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--no-gpg-sign", "-qm", "finished work");
      const journal = Journal.create(repo, runId);
      journal.append("run-start", undefined, { baseRef: base, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
      writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
      const nonce = "0rca0rca";
      const dispatchScript = join(journal.dir, "T1-a0.sh");
      writeFileSync(dispatchScript, "sleep 30\n");
      const slot = { id: "orca-1", name: formatOwnedName({ role: "worker", taskId: "T1", attempt: 0, runId }), cwd: wt };
      journal.append("task-dispatch", "T1", { assignment: fake2, attempt: 0, workerDispatchOrdinal: 0, retryMode: "fresh" });
      journal.append("worker-launch", "T1", { attempt: 0, retryMode: "fresh", nonce, dispatchScript, driver: "orca", slot });
      const trailerNonce = mode === "foreign" ? "deadbeef" : nonce;
      const trailer = `TICKMARKR_RESULT_${trailerNonce} {"ok":true,"summary":"t1 finished before the daemon died","deviations":[]}`;
      // the terminal table the dead daemon left behind: Orca tracks the clone, the owned title lives at
      // TAB identity only, and the create command's proof frame names the task checkout
      const orcaHost = new FakeOrca({ trackedWorktrees: [repo], pageSize: 8, terminals: mode === "absent" ? [] : [
        { handle: "term_owned", title: slot.name, worktree: repo, lines: [checkoutProofLine(wt), "working…", trailer, "$ "] }, // the pane's shell is still up
      ] });
      const orca = new OrcaDriver({ exec: orcaHost.exec, launchingHandle: "term_launch" });
      const inner = new SubprocessDriver();
      // the interrupted attempt's owned slot goes through the real OrcaDriver; the recovery dispatch runs headless
      const orcaSlots = new Set([slot.id]);
      const driver: ExecutorDriver = {
        ...inner, id: "orca", interactive: false,
        slot: inner.slot.bind(inner),
        adopt: async (s: Slot) => { const a = await orca.adopt(s); orcaSlots.add(a.id); return a; },
        read: (s, lines) => orcaSlots.has(s.id) ? orca.read(s, lines) : inner.read(s, lines),
        close: (s) => orcaSlots.has(s.id) ? Promise.resolve() : inner.close(s),
        run: inner.run.bind(inner), waitOutput: inner.waitOutput.bind(inner), waitAgentStatus: inner.waitAgentStatus.bind(inner),
        status: inner.status.bind(inner), notify: inner.notify.bind(inner), worktree: inner.worktree.bind(inner),
      } as ExecutorDriver;
      const s = await runDaemon(repo, { adapters: [fake], runId, resume: true, driver });
      expect(s.done).toEqual(["T1"]);
      const all = journal.read();
      const post = all.slice(all.findIndex((e) => e.event === "run-resume") + 1);
      // the real driver bound (or refused) through Orca's own verbs: no terminal was created or invented
      expect(orcaHost.families()).toContain("list");
      expect(orcaHost.families().filter((f) => f === "create" || f === "close")).toEqual([]);
      if (mode === "matching") {
        expect(orcaHost.families()).toContain("read");
        const harvests = post.filter((e) => e.event === "worker-result-harvested");
        expect(harvests).toHaveLength(1);
        expect(harvests[0]!.data).toMatchObject({ attempt: 0, source: "resume", trailer: true, summary: "t1 finished before the daemon died" });
        expect(post.find((e) => e.event === "worker-result")!.data).toMatchObject({ finished: true, ok: true, attempt: 0, source: "resume" });
        expect(post.filter((e) => e.event === "task-dispatch" || e.event === "worker-launch")).toEqual([]);
        expect(post.find((e) => e.event === "task-done")!.data.assignment).toEqual(fake2);
        expect(git(repo, "show", `tickmarkr/${runId}:harvest.txt`)).toBe("finished before the daemon died");
        expect(() => git(repo, "show", `tickmarkr/${runId}:redo.txt`)).toThrow();
        continue;
      }
      const declined = post.findIndex((e) => e.event === "resume-harvest-declined");
      expect(post[declined]!.data).toEqual({ attempt: 0, reason: mode === "foreign"
        ? "foreign-nonce"
        : expect.stringMatching(/^pane unreadable: .*no tab in .* carries the owned title/) });
      expect(post.filter((e) => ["worker-result-harvested", "worker-process-reaped"].includes(e.event) && e.data.attempt === 0)).toEqual([]);
      expect(post.some((e) => e.event === "worker-result" && e.data.source === "resume")).toBe(false);
      const dispatches = post.filter((e) => e.event === "task-dispatch");
      expect(dispatches.map((e) => e.data.attempt)).toEqual([1]);
      expect(post.indexOf(dispatches[0]!)).toBeGreaterThan(declined);
      expect(git(repo, "show", `tickmarkr/${runId}:redo.txt`)).toBe("redo");
    }
  }, 90_000);
  // A fresh OrcaDriver numbers its slots from orca-1 again, so a journaled slot.id names whatever
  // terminal THIS instance bound under it: here T2's dead-daemon id is the id T1's adoption takes first.
  // Each attempt must still be read through its OWN terminal — bound on title and checkout, never on id.
  test("two interrupted tasks whose journaled Orca slot ids collide after a resume re-numbers them are each harvested through their own terminal", async () => {
    const { repo, fake } = setupRepo([T("T1"), T("T2")], { tasks: {
      T1: [{ shell: `echo redo > redo.txt && ${COMMIT} redo`, result: { ok: true, summary: "redone" } }],
      T2: [{ shell: `echo redo > redo.txt && ${COMMIT} redo`, result: { ok: true, summary: "redone" } }],
    } });
    const runId = "run-resume-harvest-orca-collide";
    const base = await gitHead(repo);
    const journal = Journal.create(repo, runId);
    journal.append("run-start", undefined, { baseRef: base, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
    writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
    const terminals = [];
    const nonces = { T1: "aaaa1111", T2: "bbbb2222" } as const;
    // T2 was slot orca-1 in the dead daemon; this instance hands orca-1 to a different terminal first
    const ids = { T1: "orca-2", T2: "orca-1" } as const;
    for (const id of ["T1", "T2"] as const) {
      const wt = await new SubprocessDriver().worktree(repo, `tickmarkr/${runId}--${id}`, base);
      writeFileSync(join(wt, `${id}.txt`), `${id} finished\n`);
      git(wt, "add", "-A");
      git(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--no-gpg-sign", "-qm", `${id} work`);
      const dispatchScript = join(journal.dir, `${id}-a0.sh`);
      writeFileSync(dispatchScript, "sleep 30\n");
      const slot = { id: ids[id], name: formatOwnedName({ role: "worker", taskId: id, attempt: 0, runId }), cwd: wt };
      journal.append("task-dispatch", id, { assignment: fake2, attempt: 0, workerDispatchOrdinal: 0, retryMode: "fresh" });
      journal.append("worker-launch", id, { attempt: 0, retryMode: "fresh", nonce: nonces[id], dispatchScript, driver: "orca", slot });
      terminals.push({ handle: `term_${id}`, title: slot.name, worktree: repo,
        lines: [checkoutProofLine(wt), `TICKMARKR_RESULT_${nonces[id]} {"ok":true,"summary":"${id} finished","deviations":[]}`, "$ "] });
    }
    // a terminal the fresh driver binds BEFORE either harvest (as a resumed daemon adopts its prior
    // watch pane): it takes orca-1, the id T2's dead daemon journaled, and holds a foreign trailer
    const strayWt = await new SubprocessDriver().worktree(repo, `tickmarkr/${runId}--T9`, base);
    const strayName = formatOwnedName({ role: "worker", taskId: "T9", attempt: 0, runId });
    terminals.push({ handle: "term_stray", title: strayName, worktree: repo,
      lines: [checkoutProofLine(strayWt), 'TICKMARKR_RESULT_deadbeef {"ok":true,"summary":"a stranger","deviations":[]}', "$ "] });
    const orcaHost = new FakeOrca({ trackedWorktrees: [repo], pageSize: 8, terminals });
    const orca = new OrcaDriver({ exec: orcaHost.exec, launchingHandle: "term_launch" });
    const inner = new SubprocessDriver();
    const orcaSlots = new Set(Object.values(ids));
    const stray = await orca.adopt({ id: "orca-9", name: strayName, cwd: strayWt });
    expect(stray.id).toBe(ids.T2);
    orcaSlots.add(stray.id);
    const driver: ExecutorDriver = {
      ...inner, id: "orca", interactive: false,
      slot: inner.slot.bind(inner),
      adopt: async (s: Slot) => { const a = await orca.adopt(s); orcaSlots.add(a.id); return a; },
      read: (s, lines) => orcaSlots.has(s.id) ? orca.read(s, lines) : inner.read(s, lines),
      close: (s) => orcaSlots.has(s.id) ? Promise.resolve() : inner.close(s),
      run: inner.run.bind(inner), waitOutput: inner.waitOutput.bind(inner), waitAgentStatus: inner.waitAgentStatus.bind(inner),
      status: inner.status.bind(inner), notify: inner.notify.bind(inner), worktree: inner.worktree.bind(inner),
    } as ExecutorDriver;
    const s = await runDaemon(repo, { adapters: [fake], runId, resume: true, driver });
    expect(s.done.sort()).toEqual(["T1", "T2"]);
    const all = journal.read();
    const post = all.slice(all.findIndex((e) => e.event === "run-resume") + 1);
    expect(post.filter((e) => e.event === "task-dispatch" || e.event === "worker-launch" || e.event === "resume-harvest-declined")).toEqual([]);
    for (const id of ["T1", "T2"] as const) {
      expect(post.find((e) => e.event === "worker-result-harvested" && e.taskId === id)!.data).toMatchObject({ attempt: 0, trailer: true, summary: `${id} finished` });
      expect(git(repo, "show", `tickmarkr/${runId}:${id}.txt`)).toBe(`${id} finished`);
    }
    expect(() => git(repo, "show", `tickmarkr/${runId}:redo.txt`)).toThrow();
  }, 90_000);

  // OBS-1203: HerdrDriver.slot() is an ALLOCATION — a fresh tab whose reclaimStaleLabel closes the
  // original same-named pane before its trailer is read, holding a dispatch lease only run() releases
  // (D-546) — so the resume binds the surviving pane through the driver's READ-ONLY adopt instead: exactly
  // one pane carrying the full owned label, whose herdr-reported cwd is the task checkout, which is its
  // own git checkout. The `herdr` binary is a stub that records every invocation and emulates the pane
  // registry; the live CLI is never reached.
  test("the resumed production daemon harvests a matching trailer through a fresh HerdrDriver adopting one owned label cwd and checkout proof without allocating closing or leasing a pane, versus declining zero ambiguous or foreign matches, so redoing completed work fails", async () => {
    for (const mode of ["matching", "zero", "ambiguous", "foreign-cwd", "foreign-nonce", "unreadable"] as const) {
      const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [
        { shell: `echo redo > redo.txt && ${COMMIT} redo`, result: { ok: true, summary: "redone" } },
      ] } });
      const runId = `run-resume-harvest-herdr-${mode}`;
      const base = await gitHead(repo);
      const wt = await new SubprocessDriver().worktree(repo, `tickmarkr/${runId}--T1`, base);
      writeFileSync(join(wt, "harvest.txt"), "finished before the daemon died\n");
      git(wt, "add", "-A");
      git(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--no-gpg-sign", "-qm", "finished work");
      const journal = Journal.create(repo, runId);
      journal.append("run-start", undefined, { baseRef: base, commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
      writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
      const nonce = "4e4d4e4d";
      const dispatchScript = join(journal.dir, "T1-a0.sh");
      writeFileSync(dispatchScript, "sleep 30\n");
      const slot = { id: "w1:pSTALE", name: formatOwnedName({ role: "worker", taskId: "T1", attempt: 0, runId }), cwd: wt };
      journal.append("task-dispatch", "T1", { assignment: fake2, attempt: 0, workerDispatchOrdinal: 0, retryMode: "fresh" });
      journal.append("worker-launch", "T1", { attempt: 0, retryMode: "fresh", nonce, dispatchScript, driver: "herdr", slot });
      const dir = makeTestTempDir("tickmarkr-herdr-stub-");
      const log = join(dir, "calls.log");
      const panes = join(dir, "panes.txt");
      const pane = join(dir, "owned-pane.txt");
      writeFileSync(log, "");
      const other = formatOwnedName({ role: "worker", taskId: "T2", attempt: 0, runId });
      // the pane registry the dead daemon left behind: id, label, the shell's cwd as herdr reports it
      const rows = {
        matching: [["w1:pOWNED", slot.name, wt]],
        "foreign-nonce": [["w1:pOWNED", slot.name, wt]],
        zero: [["w1:pOTHER", other, wt]],
        ambiguous: [["w1:pOWNED", slot.name, wt], ["w1:pTWIN", slot.name, wt]],
        "foreign-cwd": [["w1:pOWNED", slot.name, repo]],
        unreadable: [["w1:pOWNED", slot.name, wt]],
      }[mode];
      const registry = rows.map((r) => `${r.join("\t")}\n`).join("");
      writeFileSync(panes, registry);
      writeFileSync(pane, `working…\nTICKMARKR_RESULT_${mode === "foreign-nonce" ? "deadbeef" : nonce} {"ok":true,"summary":"t1 finished before the daemon died","deviations":[]}\n`);
      const bin = join(dir, "herdr");
      writeFileSync(bin, [
        "#!/bin/bash",
        `printf '%s\\n' "$*" >> ${shq(log)}`,
        'case "$1 $2" in',
        `  "pane list") printf '{"result":{"panes":['; sep=; while IFS=$'\\t' read -r id label cwd; do printf '%s{"pane_id":"%s","label":"%s","cwd":"%s"}' "$sep" "$id" "$label" "$cwd"; sep=,; done < ${shq(panes)}; echo ']}}' ;;`,
        // unreadable: adoption proves ownership, but the evidence read itself fails — never an empty pane
        mode === "unreadable" ? `  "pane read") echo 'pane read failed' >&2; exit 1 ;;` : `  "pane read") [ "$3" = w1:pOWNED ] && cat ${shq(pane)} ;;`,
        `  "tab create") echo '{"result":{"tab":{"tab_id":"w1:t1"},"root_pane":{"pane_id":"w1:pNEW"}}}' ;;`,
        `  "pane rename") printf '%s\\t%s\\t%s\\n' "$3" "$4" "$PWD" >> ${shq(panes)}; echo '{}' ;;`,
        `  "pane close") awk -F'\\t' -v id="$3" '$1 != id' ${shq(panes)} > ${shq(`${panes}.tmp`)}; mv ${shq(`${panes}.tmp`)} ${shq(panes)}; echo '{}' ;;`,
        "  *) echo '{}' ;;",
        "esac",
      ].join("\n"));
      chmodSync(bin, 0o755);
      // the driver captures its workspace at construction: with one, a slot() here WOULD place a pane
      const prior = process.env.HERDR_WORKSPACE_ID;
      process.env.HERDR_WORKSPACE_ID = "wTEST";
      const herdr = new HerdrDriver(bin);
      if (prior === undefined) delete process.env.HERDR_WORKSPACE_ID;
      else process.env.HERDR_WORKSPACE_ID = prior;
      const inner = new SubprocessDriver();
      // the interrupted attempt's owned pane is bound through the real HerdrDriver; a recovery dispatch runs headless
      const adopted = new Set<Slot>();
      const driver: ExecutorDriver = {
        id: "herdr", interactive: false,
        slot: inner.slot.bind(inner),
        adopt: async (s: Slot) => { const a = await herdr.adopt(s); adopted.add(a); return a; },
        read: (s: Slot, lines: number) => adopted.has(s) ? herdr.read(s, lines) : inner.read(s, lines),
        close: (s: Slot) => adopted.has(s) ? herdr.close(s) : inner.close(s),
        run: inner.run.bind(inner), waitOutput: inner.waitOutput.bind(inner), waitAgentStatus: inner.waitAgentStatus.bind(inner),
        status: inner.status.bind(inner), notify: inner.notify.bind(inner), worktree: inner.worktree.bind(inner),
      } as ExecutorDriver;
      const s = await runDaemon(repo, { adapters: [fake], runId, resume: true, driver });
      expect(s.done).toEqual(["T1"]);
      const all = journal.read();
      const post = all.slice(all.findIndex((e) => e.event === "run-resume") + 1);
      // adoption only LISTS and READS: no pane allocated, renamed, run into or closed, whatever the outcome
      const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
      expect(calls).toContain("pane list");
      expect(calls.filter((c) => /^(tab (create|close|rename)|pane (split|rename|run|close|send))/.test(c))).toEqual([]);
      expect(readFileSync(panes, "utf8")).toBe(registry);
      // ...and no dispatch lease is left holding the driver's delivery chain
      let free = false;
      void (herdr as unknown as { deliverySerial: Promise<unknown> }).deliverySerial.then(() => { free = true; });
      await new Promise((r) => setImmediate(r));
      expect(free).toBe(true);
      if (mode === "matching") {
        expect(calls.filter((c) => c.startsWith("pane read")).every((c) => c.startsWith("pane read w1:pOWNED "))).toBe(true);
        expect(calls.some((c) => c.startsWith("pane read"))).toBe(true);
        const harvests = post.filter((e) => e.event === "worker-result-harvested");
        expect(harvests).toHaveLength(1);
        expect(harvests[0]!.data).toMatchObject({ attempt: 0, source: "resume", trailer: true, summary: "t1 finished before the daemon died" });
        expect(post.find((e) => e.event === "worker-result")!.data).toMatchObject({ finished: true, ok: true, attempt: 0, source: "resume" });
        expect(post.filter((e) => e.event === "task-dispatch" || e.event === "worker-launch" || e.event === "resume-harvest-declined")).toEqual([]);
        expect(post.find((e) => e.event === "task-done")!.data.assignment).toEqual(fake2);
        expect(git(repo, "show", `tickmarkr/${runId}:harvest.txt`)).toBe("finished before the daemon died");
        expect(() => git(repo, "show", `tickmarkr/${runId}:redo.txt`)).toThrow();
        continue;
      }
      const declined = post.findIndex((e) => e.event === "resume-harvest-declined");
      expect(post[declined]!.data).toEqual({ attempt: 0, reason: {
        "foreign-nonce": "foreign-nonce",
        zero: expect.stringMatching(/^pane unreadable: herdr adopt: no pane carries the owned label /),
        ambiguous: expect.stringMatching(/^pane unreadable: herdr adopt: 2 panes carry the owned label /),
        "foreign-cwd": expect.stringMatching(/^pane unreadable: herdr adopt: pane w1:pOWNED .* not the task checkout .* — foreign$/),
        unreadable: expect.stringMatching(/^pane unreadable: herdr pane read w1:pOWNED failed \(exit 1\)/),
      }[mode] });
      // a declined adoption never reads a pane it could not prove it owns
      if (mode !== "foreign-nonce" && mode !== "unreadable") expect(calls.filter((c) => c.startsWith("pane read"))).toEqual([]);
      expect(post.filter((e) => ["worker-result-harvested", "worker-process-reaped"].includes(e.event) && e.data.attempt === 0)).toEqual([]);
      expect(post.some((e) => e.event === "worker-result" && e.data.source === "resume")).toBe(false);
      const dispatches = post.filter((e) => e.event === "task-dispatch");
      expect(dispatches.map((e) => e.data.attempt)).toEqual([1]);
      expect(post.indexOf(dispatches[0]!)).toBeGreaterThan(declined);
      expect(git(repo, "show", `tickmarkr/${runId}:redo.txt`)).toBe("redo");
    }
  }, 180_000);
});

// Queue row 233 (D-2130): the FIFO writer belongs to the test, outside the worker's tree;
// the worker only relays it with cat. CPU and connections cannot conceal a broken output signal.
type PrintByteOptions = {
  channel: "stdout" | "stderr"; stream: "below" | "rows" | "buffer";
  committed: boolean; ending: "trailer" | "silent" | "deadline";
  windowMs?: number; durationMs?: number; hardMs?: number | null; harvestSilentMs?: number; metered?: boolean;
  delayDeadlineWait?: boolean;
};
const PRINT_HARVEST_WITNESS_MS = 400;
// A streaming worker writes every 50 ms; a loaded CI host can stall it past 400 ms, which is real silence, not a defect.
// Still far inside the shortest stream (2200 ms), so a measure that misses the bytes is harvested and caught.
const PRINT_STREAMING_SILENCE_MS = 1_100;

async function printByteCase(options: PrintByteOptions) {
  const { channel, stream, committed, ending, windowMs = 1200, durationMs = 2800, hardMs = 12_000,
    harvestSilentMs = ending === "silent" ? PRINT_HARVEST_WITNESS_MS : PRINT_STREAMING_SILENCE_MS } = options;
  const dir = makeTestTempDir("tickmarkr-print-bytes-");
  const fifo = join(dir, "stream"), stateFile = join(dir, "state.json");
  execFileSync("mkfifo", [fifo]);
  const priorPath = process.env.PATH, priorBashEnv = process.env.BASH_ENV;
  const bashEnv = join(dir, "bash-env"), lsof = join(dir, "lsof");
  // Queue row 233 (D-2130): flatten only CPU reads; dispatch still needs its real group marker.
  let groupProbe = "";
  let sandboxReap: ReturnType<typeof vi.spyOn> | undefined;
  try {
    execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { stdio: "pipe" });
  } catch {
    // Queue row 233 (D-2130): a denied host census uses the existing cleanup seam;
    // SubprocessDriver.close still kills the actual worker group, including the FIFO relay.
    groupProbe = `if [ "$1" = -o ] && [ "$2" = pgid= ]; then if [ "$4" = ${process.pid} ]; then echo 90000001; else echo 90000002; fi; return; fi; `;
    sandboxReap = vi.spyOn(stall.workerReapHost, "snapshot").mockResolvedValue([]);
  }
  writeBashEnvFixture(bashEnv, `ps() { ${groupProbe}if [ "$1" = -Awwo ] && [ "$2" = pid=,ppid=,pgid=,time=,command= ]; then echo '1 1 1 0:00.00 unrelated-process'; else command ps "$@"; fi; }\n`);
  writeFileSync(lsof, `#!/bin/sh\ncase "$*" in *-iTCP*) exit 1;; esac\nPATH=${shq(priorPath ?? "")} exec lsof "$@"\n`);
  chmodSync(lsof, 0o755);
  const { repo, fake } = setupRepo([T("T1", { timeoutMinutes: windowMs / 60_000 })], {
    consult: { action: "human", notes: "queue row 233 (D-2130): print wait concluded" },
    tasks: { T1: [{
      shell: `${committed ? `echo ready > work.txt && ${COMMIT} ready && ` : ""}cat ${shq(fifo)}${channel === "stderr" ? " >&2" : ""}`
        + (ending === "trailer" && !committed ? ` && echo ready > work.txt && ${COMMIT} ready` : ""),
      result: { ok: true, summary: "queue row 233 (D-2130): own trailer" },
    }] },
  }, "visibility:\n  worker: print\n");
  const writer = spawn(process.execPath, ["-e", `
    const fs = require('node:fs');
    const out = fs.createWriteStream(${JSON.stringify(fifo)});
    const state = {firstAt: 0, lastAt: 0, finalAt: 0, bytes: 0, writes: 0};
    const save = () => { fs.writeFileSync(${JSON.stringify(stateFile)} + '.next', JSON.stringify(state));
      fs.renameSync(${JSON.stringify(stateFile)} + '.next', ${JSON.stringify(stateFile)}); };
    const send = (text, final = false) => out.write(text, () => {
      state.firstAt ||= Date.now(); state.lastAt = Date.now(); state.bytes += Buffer.byteLength(text); state.writes++;
      if (final) state.finalAt = state.lastAt;
      save();
      if (final && ${JSON.stringify(ending)} === 'trailer') out.end();
    });
    out.on('error', () => process.exit());
    out.on('open', () => {
      const prefix = ${JSON.stringify(stream)} === 'buffer' ? ('x'.repeat(255) + '\\n').repeat(9000)
        : ${JSON.stringify(stream)} === 'rows' ? 'prefix\\n'.repeat(800) : 'prefix\\n';
      send(prefix);
      const started = Date.now();
      const timer = setInterval(() => {
        if (${JSON.stringify(ending)} !== 'deadline' && Date.now() - started >= ${durationMs}) {
          clearInterval(timer); send('queue-row-233-final\\n', true);
        } else send(${JSON.stringify(stream)} === 'below' ? '⠋\\r' : 'streaming\\n');
      }, 50);
    });
    setTimeout(() => process.exit(), 30_000);
  `], { cwd: dir, stdio: "ignore" });
  const writerDone = new Promise<void>((resolve) => writer.once("exit", () => resolve()));
  let attemptStart = 0, stoppedAt = 0;
  let liveAttemptStart: number | undefined;
  const realNow = Date.now;
  const clock = options.delayDeadlineWait ? vi.spyOn(Date, "now") : undefined;
  if (clock) {
    const invoke = fake.invoke.bind(fake);
    fake.invoke = (...args) => {
      const invocation = invoke(...args);
      // Dispatch setup is synchronous between invoke and the daemon's attemptStart read.
      clock.mockImplementationOnce(() => {
        liveAttemptStart = realNow();
        return liveAttemptStart;
      });
      return invocation;
    };
  }
  const collect = fake.collectUsage.bind(fake);
  fake.collectUsage = (cwd, since) => { attemptStart ||= since; return collect(cwd, since); };
  if (options.metered) fake.contextUsage = () => ({ tokens: 500 });
  const waits: { startedAt: number; returnedAt: number }[] = [];
  let delayedWait: (typeof waits)[number] | undefined;
  class RecordingPrintDriver extends SubprocessDriver {
    override async waitOutput(...args: Parameters<SubprocessDriver["waitOutput"]>) {
      if (!args[0].name.includes("-worker-")) return super.waitOutput(...args);
      const wait = { startedAt: Date.now(), returnedAt: 0 };
      waits.push(wait);
      const matched = await super.waitOutput(...args);
      if (options.delayDeadlineWait && !delayedWait && liveAttemptStart !== undefined && hardMs !== null
          && wait.startedAt - liveAttemptStart >= hardMs - 400) {
        await new Promise(resolve => setTimeout(resolve, 2_000));
        delayedWait = wait;
      }
      wait.returnedAt = Date.now();
      return matched;
    }
    override async close(slot: Slot) {
      if (slot.name.includes("-worker-") && !stoppedAt) stoppedAt = Date.now();
      await super.close(slot);
    }
  }
  process.env.BASH_ENV = bashEnv;
  process.env.PATH = `${dir}:${priorPath ?? ""}`;
  setHarvestSilentMsForTests(harvestSilentMs);
  setHarvestCpuFlatMsForTests(100);
  if (hardMs === null) resetAttemptHardTimeoutMsForTests(); else setAttemptHardTimeoutMsForTests(hardMs);
  if (options.metered) setRowRearmTokenFlatMsForTests(350);
  try {
    const runId = "run-print-received-bytes";
    const summary = await runDaemon(repo, { adapters: [fake], runId, driver: new RecordingPrintDriver() });
    if (clock) expect(liveAttemptStart).toBe(attemptStart);
    const events = Journal.open(repo, runId).read();
    if (!existsSync(stateFile)) throw new Error(JSON.stringify({ summary, events }));
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
      firstAt: number; lastAt: number; finalAt: number; bytes: number; writes: number;
    };
    expect(state.writes).toBeGreaterThan(3);
    if (stream === "buffer") expect(state.bytes).toBeGreaterThan(2 * 1024 * 1024);
    return { summary, events, state, attemptStart, stoppedAt, waits, delayedWait };
  } finally {
    clock?.mockRestore();
    writer.kill("SIGKILL");
    await writerDone;
    sandboxReap?.mockRestore();
    if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath;
    if (priorBashEnv === undefined) delete process.env.BASH_ENV; else process.env.BASH_ENV = priorBashEnv;
    resetAttemptHardTimeoutMsForTests();
    resetHarvestSilentMsForTests();
    resetHarvestCpuFlatMsForTests();
    resetRowRearmTokenFlatMsForTests();
  }
}

test("test: a committed print-mode worker whose CPU reads flat and that keeps streaming, on stdout or on stderr, past the 500-line read or past the 2 MB retained buffer, is never harvested while it streams and ends on its own trailer, so a progress measure read from the bounded tail, the retained buffer or one channel fails", async () => {
  for (const channel of ["stdout", "stderr"] as const) {
    for (const stream of ["rows", "buffer"] as const) {
      const result = await printByteCase({ channel, stream, committed: true, ending: "trailer" });
      expect(result.summary.done).toEqual(["T1"]);
      expect(result.state.finalAt - result.state.firstAt).toBeGreaterThan(1200);
      expect(result.events.filter(e => e.event === "worker-harvest" || e.event === "worker-result-harvested")).toEqual([]);
      expect(result.events.find(e => e.event === "worker-result")?.data).toMatchObject({
        finished: true, ok: true, summary: "queue row 233 (D-2130): own trailer",
      });
    }
    for (const stream of ["below", "rows", "buffer"] as const) {
      const hardMs = 2200;
      const result = await printByteCase({ channel, stream, committed: true, ending: "deadline", windowMs: 700, hardMs });
      // Row 364 BRIEF r3 cell 5 (D-2185 add.3): every reading at the hard deadline ends as hard-timeout.
      expect(result.events.filter(e => e.event === "worker-harvest")).toEqual([]);
      expect(result.events.filter(e => e.event === "worker-hard-timeout")).toHaveLength(1);
      expect(result.state.finalAt).toBe(0);
      expect(result.stoppedAt - result.attemptStart).toBeGreaterThanOrEqual(hardMs);
      for (const wait of result.waits) expect(wait.startedAt).toBeLessThan(result.attemptStart + hardMs);
      // Bound the time from the deadline through the last wake and daemon cleanup up to worker close.
      expect(result.stoppedAt - result.attemptStart).toBeLessThanOrEqual(hardMs + 10_000);
      expect(result.events.find(e => e.event === "worker-result")?.data.cause).toBe("hard-timeout");
      expect(result.events.find(e => e.event === "worker-reaped-before-harvest")?.data.cause).toBe("hard-timeout");
      expect(result.events.filter(e => e.event === "worker-result-harvested")).toHaveLength(1);
    }
  }
}, 120_000);

test("a committed print-mode worker streaming at its seamed deadline whose last wait before it is delayed two seconds stops at that wake with no later wait", async () => {
  const hardMs = 5_000;
  const result = await printByteCase({
    channel: "stdout", stream: "rows", committed: true, ending: "deadline", windowMs: 350, hardMs, delayDeadlineWait: true,
  });
  const deadline = result.attemptStart + hardMs;
  expect(result.delayedWait).toBeDefined();
  const delayedWait = result.delayedWait!;
  expect(delayedWait.startedAt).toBeGreaterThanOrEqual(deadline - 400);
  expect(delayedWait.startedAt).toBeLessThan(deadline);
  expect(delayedWait.returnedAt).toBeGreaterThanOrEqual(deadline);
  expect(result.waits.at(-1)).toBe(delayedWait);
  expect(result.state.lastAt).toBeGreaterThanOrEqual(deadline);
  expect(result.events.filter(e => e.event === "worker-hard-timeout")).toHaveLength(1);
  expect(result.events.find(e => e.event === "worker-result")?.data.cause).toBe("hard-timeout");
}, 60_000);

test("test: a committed print-mode worker with flat CPU that streams below the 500-line read is never harvested, while one that streams past it and then falls silent is harvested exactly once and only after its last streamed line, so a fix that disables the harvest or still concludes mid-stream fails", async () => {
  for (const channel of ["stdout", "stderr"] as const) {
    const active = await printByteCase({ channel, stream: "below", committed: true, ending: "trailer" });
    expect(active.summary.done).toEqual(["T1"]);
    expect(active.events.filter(e => e.event === "worker-harvest" || e.event === "worker-result-harvested")).toEqual([]);
    expect(active.events.find(e => e.event === "worker-result")?.data.finished).toBe(true);
    for (const stream of ["below", "rows", "buffer"] as const) {
      // v2.29.0 T4 (SCOPE-2290 A5): the stdout/below silent cell runs once, in the file's real-clock witness below,
      // which carries every assertion of this loop for it.
      if (channel === "stdout" && stream === "below") continue;
      const harvestSilentMs = 200;
      const quiet = await printByteCase({
        channel, stream, committed: true, ending: "silent", windowMs: 2400, durationMs: 800, harvestSilentMs,
      });
      const harvests = quiet.events.filter(e => e.event === "worker-harvest");
      expect(quiet.state.finalAt).toBeGreaterThan(quiet.state.firstAt);
      expect(harvests).toHaveLength(1);
      expect(Date.parse(harvests[0]!.ts) - quiet.state.finalAt).toBeGreaterThanOrEqual(harvestSilentMs);
      expect(harvests[0]!.data.silentMs).toBeGreaterThanOrEqual(harvestSilentMs);
      expect(harvests[0]!.data.cpuMs).toBe(0);
      expect(quiet.events.filter(e => e.event === "worker-result-harvested")).toHaveLength(1);
      expect(quiet.summary.done).toEqual(["T1"]);
    }
  }
}, 120_000);

// v2.29.0 T4 (SCOPE-2290 A5): the file's one real-clock witness. Every wait in this file runs on the real clock
// for a duration the daemon's set*MsForTests seams inject; this case pins that the production loop, not the
// fixture, decides the harvest: the verdict lands no sooner than the silence window after the last streamed byte.
function expectHarvestAfterSilence(verdict: { harvestAt: number; lastOutputAt: number; silentMs: number }, windowMs: number): void {
  expect(verdict.harvestAt - verdict.lastOutputAt).toBeGreaterThanOrEqual(windowMs);
  expect(verdict.silentMs).toBeGreaterThanOrEqual(windowMs);
}

test("the harvest real-clock witness waits its real silence window and reds when its verdict is planted one window early", async () => {
  expect(vi.isFakeTimers()).toBe(false);
  const silenceMs = PRINT_HARVEST_WITNESS_MS;
  // The matrix's stdout/below silent cell, run only here: every assertion that loop makes for it, then the witness.
  const quiet = await printByteCase({ channel: "stdout", stream: "below", committed: true, ending: "silent", windowMs: 2400 });
  const harvests = quiet.events.filter(e => e.event === "worker-harvest");
  expect(quiet.state.finalAt).toBeGreaterThan(quiet.state.firstAt);
  expect(harvests).toHaveLength(1);
  expect(harvests[0]!.data.cpuMs).toBe(0);
  expect(quiet.events.filter(e => e.event === "worker-result-harvested")).toHaveLength(1);
  expect(quiet.summary.done).toEqual(["T1"]);
  const verdict = { harvestAt: Date.parse(harvests[0]!.ts), lastOutputAt: quiet.state.finalAt, silentMs: harvests[0]!.data.silentMs as number };
  expectHarvestAfterSilence(verdict, silenceMs);
  // Planted control: the earliest harvest the window allows, planted one window early (at the last byte, nothing silent),
  // reds; it is dated from the window, not from the observed verdict, so a late real harvest cannot mask it.
  const planted = { ...verdict, harvestAt: verdict.lastOutputAt + silenceMs - silenceMs, silentMs: silenceMs - silenceMs };
  expect(() => expectHarvestAfterSilence(planted, silenceMs)).toThrow();
}, 60_000);
