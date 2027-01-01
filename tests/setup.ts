// v1.51 T2 / gate hermeticity: TICKMARKR_QUALITY and TICKMARKR_NO_EXPLORE are legacy routing env
// vars that --quality no longer sets (v1.51 T2 made it a pure --mode partner-led alias with no floor
// raise of its own). An ambient value inherited from the operator's shell would still perturb
// unit-test routing, so seal both before any test collects — green in a clean pane shell, red at the
// gate otherwise. Constants are imported (not hardcoded) so a rename can't silently un-seal this.
// Runtime entrypoints also delete QUALITY_ENV; this setup guard keeps direct route() unit tests hermetic.
import { spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, expect, inject, vi } from "vitest";
import type { CensusContext, CensusSidecar } from "../scripts/ci/census.js";
import checkout from "../package.json";
import { NO_EXPLORE_ENV, QUALITY_ENV } from "../src/route/router.js";
import type { IdentityRead, ProcessIdentity } from "../src/run/beat-lifecycle.js";
import { relocateTestTmpDir, restoreTestTmpDir, TEST_TEMP_ROOT } from "./helpers/tmprepo.js";

async function startTestCensus(context: CensusContext, testPath: string): Promise<void> {
  const { censusFork, readCensusOwner } = await import("../scripts/ci/census.js");
  const { directory, nonce } = context;
  const ownsDirectory = () => readCensusOwner(directory)?.nonce === nonce;
  if (!ownsDirectory()) return;

  const [{ createHash }, { default: childProcess }, { syncBuiltinESMExports }, { promisify }] = await Promise.all([
    import("node:crypto"), import("node:child_process"), import("node:module"), import("node:util"),
  ]);
  if (!censusFork.installed) {
    const methods = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;
    type Method = typeof methods[number];
    type Call = (...args: unknown[]) => unknown;
    const builtin = childProcess as unknown as Record<Method, Call>;
    const now = performance.now.bind(performance);
    const observed = new WeakSet<ChildProcess>();

    function syncArgv0(method: Method, args: unknown[], options: SpawnOptions | undefined): string {
      const shell = method === "execSync" && typeof options?.shell !== "string" ? true : options?.shell;
      return options?.argv0 ?? (typeof shell === "string" ? shell
        : shell ? (process.platform === "win32" ? process.env.comspec || "cmd.exe" : "/bin/sh") : args[0] as string);
    }

    // In declaration order, with true marking a flag that consumes the next element.
    const psFlags = new Map<string, boolean>([
      ["-A", false], ["-a", false], ["-e", false], ["-x", false],
      ["-l", false], ["-j", false], ["-ww", false], ["-ax", false],
      ["-o", true], ["-p", true], ["-eo", true], ["-axo", true],
    ]);
    function siteOf(argv0: string, args: readonly unknown[], start: number): string {
      const kept = new Set<string>();
      for (let i = start; i < args.length; i++) {
        const token = args[i];
        if (token === "--") break;
        if (typeof token !== "string") return argv0;
        const takesValue = psFlags.get(token);
        if (takesValue === undefined || (takesValue && i + 1 === args.length)) return argv0;
        kept.add(token);
        if (takesValue) i++;
      }
      return [argv0, ...Array.from(psFlags.keys()).filter((flag) => kept.has(flag))].join(" ");
    }

    function wrap(original: Call, method: Method, returnsPromise = false): Call {
      const sync = method.endsWith("Sync");
      const wrapped = function (this: unknown, ...args: unknown[]): unknown {
        const capture = censusFork.current;
        if (!capture) return Reflect.apply(original, this, args);
        const options = (method === "execSync" || (args[1] != null && !Array.isArray(args[1]))
          ? args[1] : args[2]) as SpawnOptions | undefined;
        const keepsFlags = method !== "exec" && method !== "execSync" && method !== "fork" && !options?.shell
          && typeof args[0] === "string" && basename(args[0]) === "ps";
        const started = now();
        const settleSync = () => {
          const argv0 = syncArgv0(method, args, options);
          const seconds = (now() - started) / 1_000;
          const site = keepsFlags && Array.isArray(args[1]) ? siteOf(argv0, args[1], 0) : argv0;
          capture.settle(argv0, site, seconds);
        };
        let result: unknown;
        try {
          result = Reflect.apply(original, this, args);
        } catch (error) {
          // A synchronous exec can throw after a real child exits (nonzero status or timeout).
          if (sync && ((error as { pid?: number } | null)?.pid ?? 0) > 0) settleSync();
          throw error;
        }
        if (sync) {
          if (method !== "spawnSync" || (result as { pid: number }).pid > 0) settleSync();
        } else {
          const child = returnsPromise ? (result as { child: ChildProcess }).child : result as ChildProcess;
          // Failed spawns have no pid. Listening for exit preserves the caller's error handling.
          // Node's exec can delegate through the public execFile export, returning the same child.
          if (child instanceof childProcess.ChildProcess && child.pid && !observed.has(child)) {
            observed.add(child);
            const argv0 = child.spawnargs[0]!;
            const spawned = method === "spawn";
            const source = spawned ? child.spawnargs : args[1];
            const site = keepsFlags && Array.isArray(source) ? siteOf(argv0, source, spawned ? 1 : 0) : argv0;
            child.once("exit", () => capture.settle(argv0, site, (now() - started) / 1_000));
          }
        }
        return result;
      };
      Object.defineProperties(wrapped, { name: { value: original.name }, length: { value: original.length } });
      return wrapped;
    }

    for (const method of methods) {
      const original = builtin[method];
      const wrapped = wrap(original, method);
      // Node's custom promisified entry points call the original functions and expose the real child
      // on the promise. Observe that child while retaining the original promise and callback APIs.
      const custom = Reflect.get(original, promisify.custom) as Call | undefined;
      if (custom) Object.defineProperty(wrapped, promisify.custom, { value: wrap(custom, method, true) });
      builtin[method] = wrapped;
    }
    syncBuiltinESMExports();
    censusFork.installed = true;
  }

  const file = relative(realpathSync(process.cwd()), testPath).split(sep).join("/");
  const key = createHash("sha256").update(file).digest("hex");
  const path = join(directory, `${nonce}-${key}-${process.pid}.json`);
  const now = performance.now.bind(performance);
  const started = now();
  const cpuStart = process.cpuUsage();
  const spawns: CensusSidecar["spawns"] = Object.create(null);
  const sites: CensusSidecar["spawns"] = Object.create(null);
  let row: CensusSidecar | undefined;
  const write = () => {
    if (!row || !ownsDirectory()) return;
    const temp = `${path}.tmp`;
    writeFileSync(temp, JSON.stringify(row));
    renameSync(temp, path);
  };
  censusFork.current = {
    settle(argv0, site, seconds) {
      for (const counter of [spawns[argv0] ??= { count: 0, seconds: 0 }, sites[site] ??= { count: 0, seconds: 0 }]) {
        counter.count++;
        counter.seconds += seconds;
      }
      // Late exits update the spawning file's closed snapshot without holding the next file open.
      if (row) write();
    },
    finish() {
      row = { nonce, file, pid: process.pid, wallSeconds: (now() - started) / 1_000,
        cpu: process.cpuUsage(cpuStart), spawns, sites };
      write();
    },
  };
}

const testCensus = inject("testCensus");
if (testCensus) {
  const testPath = expect.getState().testPath;
  if (testPath) await startTestCensus(testCensus, testPath);
}

for (const k of [QUALITY_ENV, NO_EXPLORE_ENV]) delete process.env[k];

// OBS-1005 (2026-09-12): the same leak class for HOST markers. A suite launched from an Orca terminal
// inherits TERM_PROGRAM=Orca + ORCA_TERMINAL_HANDLE, so every `auto` driver pick resolves to orca —
// seven byte-pinned plan/init/brand tests red, and the built CLI's resume dispatched on the REAL
// `orca` binary. vitest.config.ts seals HERDR_ENV/HERDR_SOCKET_PATH in the parent before workers
// fork; this per-worker scrub seals the Orca pair (and HERDR_ENV again, for a worker whose parent
// was not that config). Tests that need a host set it explicitly inside the test.
// Queue row 340 (D-2180): and the Herdr app's HC pair plus the launching terminal's HC_SCOPE, for the same reason.
// Queue row 390 (D-2187 add.9): and a Rex terminal's addressing names, so a suite started from Rex stays hermetic.
for (const k of ["TERM_PROGRAM", "ORCA_TERMINAL_HANDLE", "HERDR_ENV", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE",
  "REX_BIN_DIR", "REX_BLOCK", "REX_SERVER", "REX_SESSION", "TICKMARKR_PI_ROAM"]) delete process.env[k];

// Queue row 673: the same leak class for a RUN of this repository. Its test gate and its baseline start the suite with a report file
// of their own, a lease token and the Python checkout of the worktree, and through `npm test`, whose script the program takes for a
// value to withhold. 19 tests were red for that alone, in every task. The reporter has read its two before a worker starts.
for (const k of ["TICKMARKR_TEST_REPORT", "TICKMARKR_TEST_NONCE", "TICKMARKR_LEASE_TOKEN", "TICKMARKR_PYTHON_CHECKOUT", "TICKMARKR_PYTHON_OTHERS",
  "PYTHONPATH", "npm_lifecycle_script"]) delete process.env[k];

// D-1522 (2026-10-08): the same leak class for a CATALOG KEY. The operator's shell exports a real
// ARTIFICIAL_ANALYSIS_API_KEY, so every catalog refresh under test grew an Artificial Analysis leg — two fleet
// tests red at the gate, green in a shell without the key — and the real key reached test fetchers. Tests that
// need a key set one with vi.stubEnv.
delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;

// Import after collection so each file's node:os mock reaches the gate runner.
beforeEach(async () => {
  // Adapter-only tests can mock just git.sh. The gate runner's manifest needs
  // ROUTING_ENV_SEAMS at module initialization, so it can't run with that mock.
  const git = await import("../src/run/git.js");
  if (!("ROUTING_ENV_SEAMS" in git)) return;
  const { setLoadProviderForTests } = await import("../src/gates/run-gates.js");
  setLoadProviderForTests(() => 0);
});

// SCOPE-2290 A4 (D-2187 add.579): the host-health probe is three real `node -e` children per observation, so
// every daemon fixture reads this recorded exec-latency reference instead. Installed before each test and restored
// after it; a file's own sample (its beforeEach or the test body runs after this hook) wins. Only this setup touches
// the seam: a module loaded without it keeps the production probe, and tests/run/daemon/host-health.test.ts turns it
// off as the real-host witness. Imported lazily, like the gate-load pin above, so each file's mocks reach the module;
// and guarded like it: under a partial git.sh or node:child_process mock the probe's module tree cannot load, so no
// daemon runs there either (an unguarded import red every test of such a file; host-seam.test.ts loads it unmocked).
export const RECORDED_EXEC_LATENCY_MS = 20;
const hostHealth = async () => {
  try {
    return "ROUTING_ENV_SEAMS" in await import("../src/run/git.js") ? await import("../src/run/host-health.js") : undefined;
  } catch { return undefined; }
};
beforeEach(async () => { (await hostHealth())?.setHostLatencySampleForTests(async () => RECORDED_EXEC_LATENCY_MS); });
afterEach(async () => { (await hostHealth())?.resetHostLatencySampleForTests(); });

// A PATH prefix still exposes later installs to the login shell's `type -a`. Install the
// recorded probe when a suite first imports doctor, so unrelated tests needn't load the CLI.
type DoctorModule = typeof import("../src/cli/commands/doctor.js");
let doctorModule: DoctorModule | undefined;
const inheritedPath = process.env.PATH;
const installSelfShadowProbe = () => doctorModule?.setSelfShadowProbeForTests({
  resolve: (bin) => {
    // The recorded install stands in for the inherited PATH. On a replacement PATH,
    // only test-owned directories can supply a name, even if a host tool shares Git's directory.
    const path = process.env.PATH;
    const installed = path === inheritedPath || path?.split(delimiter).some(dir =>
      dir.startsWith(TEST_TEMP_ROOT + sep) && existsSync(join(dir, bin)));
    return { all: installed ? [`/fixture/bin/${bin}`] : [] };
  },
  versionOf: () => checkout.version,
});
vi.doMock("../src/cli/commands/doctor.js", async (importOriginal) => {
  doctorModule = await importOriginal<DoctorModule>();
  installSelfShadowProbe();
  return doctorModule;
});
beforeEach(installSelfShadowProbe);
afterEach(() => doctorModule?.resetSelfShadowProbeForTests());

/**
 * SCOPE-2290 A4: a fake process table for the beat suites' BeatLifecycleDeps.identity, answering a child the test
 * spawned without a blocking ps and lsof (or /proc) read. Liveness stays the kernel's (kill 0, the child's own
 * exit); a row's argv, cwd and group are what the real reader reports for it, and its birth is stable per pid. A
 * pid the table never spawned (or whose child has exited) is read for real (this process once: its identity cannot change), and a row marked
 * unreadable answers UNKNOWN while it lives, as the real reader does for an unreadable cwd.
 */
export function fakeProcessTable(real: (pid: number) => IdentityRead) {
  const rows = new Map<number, { child: ChildProcess; identity?: ProcessIdentity; dead?: true; signalled?: true }>();
  let self: IdentityRead | undefined;
  let group: number | undefined;
  const ownGroup = () => group ??= Number(spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).stdout.trim());
  const cwdOf = (cwd: SpawnOptions["cwd"]) => { try { return realpathSync(String(cwd ?? process.cwd())); } catch { return String(cwd); } };
  return {
    add(child: ChildProcess, command: string, args: readonly string[], options: SpawnOptions = {}): ChildProcess {
      const pid = child.pid;
      if (!pid) return child;
      rows.set(pid, { child, identity: {
        birth: `table-birth-${pid}`, command: [command, ...args].join(" "), cwd: cwdOf(options.cwd), pgid: options.detached ? pid : ownGroup(),
      } });
      // An exited child's pid may be reused by a process this table never spawned: from then on it is read for real.
      child.once("exit", () => { if (rows.get(pid)?.child === child) rows.delete(pid); });
      return child;
    },
    unreadable(pid: number): void { const row = rows.get(pid); if (row) rows.set(pid, { child: row.child }); },
    /** The kernel confirmed this row's death (a zombie before Node reaps it, which the real reader's ps reads as Z). */
    dead(pid: number): void { const row = rows.get(pid); if (row) rows.set(pid, { child: row.child, dead: true }); },
    /**
     * A signal went to this row (or its group): until Node reaps it, a zombie answers kill 0, so from now on its
     * reads ask ps for Z, as the real reader does — a lifecycle wait whose sleep never yields never sees the exit event.
     */
    signalled(pid: number): void { const row = rows.get(Math.abs(pid)); if (row) rows.set(Math.abs(pid), { ...row, signalled: true }); },
    identity(pid: number): IdentityRead {
      try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "DEAD" : "UNKNOWN"; }
      const row = rows.get(pid);
      if (!row) return pid === process.pid ? self ??= real(pid) : real(pid);
      if (row.dead || row.child.exitCode !== null || row.child.signalCode !== null) return "DEAD";
      if (row.signalled && spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout?.trim().startsWith("Z")) return "DEAD";
      return row.identity ?? "UNKNOWN";
    },
  };
}

// OBS-1155: every temporary this file or its child processes create lands in one recorded TMPDIR,
// reaped at teardown together with the inherited value's restoration.
relocateTestTmpDir();
afterAll(restoreTestTmpDir);

// OBS-634 add (v2.6.3 T1): a project's testTimeout is one value for all its files, so the pooled
// `suite` project provides per-file leaf ceilings (vitest.config.ts SYNC_HEAVY_LEAF_CEILINGS) and
// this file applies the current file's ceiling before its tests collect — a test binds its timeout
// at collection. Vitest resets vi.setConfig after every file, so the ceiling never leaks onward.
const leafCeiling = inject("leafCeilings")?.[
  relative(fileURLToPath(new URL("..", import.meta.url)), expect.getState().testPath ?? "").replaceAll("\\", "/")
];
if (leafCeiling) vi.setConfig({ testTimeout: leafCeiling });
