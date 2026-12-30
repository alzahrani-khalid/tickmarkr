import { VITEST_CACHE_ENV, worktreeVitestCache } from "./src/gates/test-manifest.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configDefaults, coverageConfigDefaults, defineConfig, type Plugin } from "vitest/config";
import type { SerializedError } from "vitest/node";
import LptSequencer from "./scripts/ci/shard.js";
import { DEFAULT_FORK_CAP } from "./src/run/git.js";

// Queue row 574 (D-2187 add.622, add.626): export before Vitest forks so workers and their Node
// children share the versioned cache across working directories. Node handles cache creation and misses.
// A nonempty value of either override leaves both inherited values alone.
if (!process.env.NODE_COMPILE_CACHE && !process.env.NODE_DISABLE_COMPILE_CACHE) {
  process.env.NODE_COMPILE_CACHE = resolve("node_modules", ".cache", "node-compile-cache", process.version);
}

/** The Herdr app's addressing pair plus the inherited scope token, removed before collection forks (queue row 340). */
export const COLLECTION_HC_MARKERS = ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE"] as const;

// v1.22 T3 / OBS-17: seal herdr control-plane vars before workers fork so the suite never inherits
// HERDR_ENV=1 (or a live socket) from the operator's shell. Tests may re-set these explicitly
// (e.g. pickDriver HERDR_ENV oracle); the leak class is ambient inheritance, not deliberate fixtures.
// Daemon process under a real run keeps its env — only the vitest process tree is sealed here.
// Queue row 340 (D-2180): the same for the Herdr app — a suite launched from an hc terminal carries HC_TERMINAL_ID +
// HC_TERMINAL_SOCKET (auto would pick herdr-app) and that terminal's HC_SCOPE token; neither may reach a forked worker.
for (const k of ["HERDR_ENV", "HERDR_SOCKET_PATH", ...COLLECTION_HC_MARKERS] as const) delete process.env[k];

// Ink detects CI via `is-in-ci` (memoized at import time) and suppresses interactive re-renders when it's
// set, so the fleet interaction tests read EMPTY frames under CI (release.yml) though they render real
// frames locally — mid-session lastFrame assertions saw '\n'. is-in-ci checks ONLY these two vars
// (node_modules/is-in-ci/index.js: check('CI') || check('CONTINUOUS_INTEGRATION')), so seal them here —
// before workers fork — so is-in-ci memoizes non-CI in every worker and Ink renders identically in CI and
// local. Real CI runs (release.yml) thus exercise the same interactive frames the local suite does.
for (const k of ["CI", "CONTINUOUS_INTEGRATION"] as const) delete process.env[k];

// Same leak class for the GLOBAL config overlay: the operator's ~/.config/tickmarkr/config.yaml
// (e.g. extra pi tier models) must never reach unit-test fixtures — byte-pinned doctor/plan output
// broke on the dev machine while green in CI (2026-07-15). Point XDG at a committed empty dir.
process.env.XDG_CONFIG_HOME = new URL("./tests/.xdg-empty", import.meta.url).pathname;

// Queue row 101 part (1) (D-1874): Node's native process.title setter checks in with LaunchServices on every write, and
// every Vitest worker writes it; launchservicesd keeps about one Mach port per check-in until PORT_SPACE_FULL kills it, and
// every GUI app started before its respawn stops taking input. The shipped title preload keeps a title write in JavaScript,
// so it joins NODE_OPTIONS before workers fork: forks and the children tests spawn inherit it. Measured on tests/config/:
// 175 check-ins without it, 56 with it alone (the runner and nested fixture runners start before the config loads), 2 when
// the preload is also set before the runner starts (scripts/verify-export.sh). Darwin only; fails open when dist is not
// built yet (a fresh clone before `npm run build`).
const titlePreload = new URL("./dist/run/title-preload.cjs", import.meta.url).pathname;
if (process.platform === "darwin" && existsSync(titlePreload) && !(process.env.NODE_OPTIONS ?? "").includes(titlePreload))
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--require ${JSON.stringify(titlePreload)}`].filter(Boolean).join(" ");

// OBS-96 (v1.60 T9): the repro rig's captured crash telemetry (scripts/repro-obs96.mjs REPRO_RECORD.sampleCrashStderr)
// identified the contended resource as the ROOT dist tree: bin.test.ts ran a full `npm run build` MID-SUITE (tsc emits
// truncate-then-write) while forks in cli.test.ts/version.test.ts spawned `node dist/cli/index.js`, and a reader that
// imported a module inside the rewrite window loaded an empty file and exited 1 with no stdout. Until v2.29.0 these
// files ran in one single fork after the parallel fan-out. v2.29.0 T2 (SCOPE-2290 A3, R64 Q1) removes the writer
// instead: no test writes ROOT dist (a missing or stale build goes to a private tree its own file owns,
// tests/helpers/built-cli.ts), so the readers pool beside every other file. The run-level snapshot below checks
// for root dist writes across all selected files. The `built-cli` project keeps its name and include for CI.
// The `suite` project's include is `tests/**/*.test.ts`, so a reader of the built CLI ANYWHERE under tests/ —
// tests/e2e/ included — is listed here.
export const DIST_COUPLED_TESTS = [
  "tests/cli/bin.test.ts", // reader: builds a private entry, links each bin name to it and packs ROOT
  "tests/cli/cli.test.ts", // reader: spawns the helper's entry (ROOT when current, else private)
  "tests/cli/focused-verify-exit.test.ts", // reader: sandboxed worker uses the helper's built entry
  "tests/cli/route.test.ts", // reader: offline routing through the built binary
  "tests/cli/version.test.ts", // reader: as cli.test.ts
  // reader (OBS-965): pty-spawns the helper's entry. Its body is TICKMARKR_E2E-gated (skipped under `npm test`),
  // but the file is still collected, and `npm run e2e` runs it for real.
  "tests/e2e/deaf-board.e2e.test.ts",
  "tests/repo/packed-answers.test.ts", // reader: packs a build of its own and runs it on small projects
];

// Include write metadata so rewriting identical bytes still fails the comparison.
function snapshotTree(root: string, tree: string, strict = false): Map<string, string> {
  const snapshot = new Map<string, string>();
  const ancestors = new Set<string>();
  const stamp = (entry: BigIntStats) =>
    `${entry.dev}:${entry.ino}:${entry.mode}:${entry.mtimeNs}:${entry.ctimeNs}`;
  const visit = (rel: string, optional: boolean) => {
    const path = join(root, rel);
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: !optional });
    if (!entry) return;
    const link = entry.isSymbolicLink() ? readlinkSync(path) : undefined;
    const target = link === undefined ? entry : statSync(path, { bigint: true, throwIfNoEntry: strict });
    const digest = target?.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined;
    snapshot.set(rel, JSON.stringify([stamp(entry), link, target && stamp(target), digest]));
    if (!target?.isDirectory()) return;
    const id = `${target.dev}:${target.ino}`;
    if (ancestors.has(id)) return;
    ancestors.add(id);
    for (const name of readdirSync(path)) visit(join(rel, name), !strict);
    ancestors.delete(id);
  };
  visit(tree, true);
  return snapshot;
}

export const snapshotRootDist = (root: string): Map<string, string> => snapshotTree(root, "dist");

function changedEntries(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path)).sort();
}

type TempRootSnapshot = Map<string, { entries: Map<string, string> } | { error: string }>;

function snapshotTempRoots(roots: readonly string[]): TempRootSnapshot {
  const snapshots: TempRootSnapshot = new Map();
  for (const root of roots) {
    let parent = resolve(root);
    try {
      parent = realpathSync(parent);
    } catch (error) {
      // A missing base has no state folder. Let the tree read distinguish absence from other errors.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        snapshots.set(join(parent, ".tickmarkr"), { error: String(error) });
        continue;
      }
    }
    const state = join(parent, ".tickmarkr");
    if (snapshots.has(state)) continue;
    try {
      snapshots.set(state, { entries: snapshotTree(parent, ".tickmarkr", true) });
    } catch (error) {
      snapshots.set(state, { error: String(error) });
    }
  }
  return snapshots;
}

function tempRootChanges(before: TempRootSnapshot, after: TempRootSnapshot): string | undefined {
  const failures: string[] = [];
  for (const state of new Set([...before.keys(), ...after.keys()])) {
    const start = before.get(state);
    const end = after.get(state);
    const unreadable = [
      start && "error" in start ? `at start: ${start.error}` : "",
      end && "error" in end ? `at end: ${end.error}` : "",
    ].filter(Boolean);
    if (unreadable.length) {
      failures.push(`${state} unreadable ${unreadable.join("; ")}`);
      continue;
    }
    const changed = changedEntries(
      start && "entries" in start ? start.entries : new Map(),
      end && "entries" in end ? end.entries : new Map(),
    );
    if (changed.length) failures.push(`${state} changed: ${changed.join(", ")}`);
  }
  return failures.length ? `Temp root state guard failed:
${failures.join("\n")}` : undefined;
}

function filesystemGuard<T>(
  name: string,
  snapshot: (root: string) => T,
  explainChanges: (before: T, after: T) => string | undefined,
): Plugin {
  return {
    name,
    configureVitest({ vitest, project }) {
      if (project !== vitest.projects[0] || vitest.config.mergeReports) return;
      const root = vitest.config.root;
      let before: T | undefined;
      let failure: SerializedError | undefined;
      // Vitest 3.2.7 has resolved --reporter by this hook, but has not instantiated the reporters yet.
      // Register once for the run, including when the CLI picks a subset of projects or reporters.
      vitest.config.reporters.unshift({
        onTestRunStart() {
          before = snapshot(root);
          failure = undefined;
        },
        onTestRunEnd(_modules, errors) {
          const baseline = before;
          if (baseline === undefined) return;
          before = undefined;
          const message = explainChanges(baseline, snapshot(root));
          if (!message) return;
          failure = { name: "Error", message, type: "Unhandled Error" };
          process.exitCode = 1;
          vitest.state.catchError(failure, "Unhandled Error");
          // Vitest dispatches the modern and legacy reporter hooks with separate error arrays.
          (errors as SerializedError[]).push(failure);
        },
        onFinished(_files, errors) {
          if (failure) errors.push(failure);
        },
      });
    },
  };
}

const rootDistGuard = filesystemGuard("tickmarkr-root-dist-guard", snapshotRootDist, (before, after) => {
  const changed = changedEntries(before, after);
  if (changed.length) return `OBS-96: root dist changed during Vitest: ${changed.join(", ")}`;
});

export const tempRootGuard = (roots: readonly string[]): Plugin =>
  filesystemGuard("tickmarkr-temp-root-guard", () => snapshotTempRoots(roots), tempRootChanges);

// The one project that stays single-fork in every layout: its members drive a fake daemon world through group SIGKILLs
// and a `sleep 30` child, so they run alone after the fan-out, where no foreign child process of another file exists.
export const SIGNAL_REAPER_TESTS = ["tests/run/reconcile-live.test.ts"];

// OBS-618: the fork budget tickmarkr already sets, that nothing on this side ever read.
// `src/run/git.ts` writes VITEST_MAX_FORKS (FORK_CAP_ENV, DEFAULT_FORK_CAP "6") into EVERY child it
// spawns — gate batteries, baseline capture, tip verify — and derives it from the run's concurrency so
// one run's suites divide the machine by that run's number. But **vitest has no VITEST_MAX_FORKS**, and
// this config never read it, so the cap was a NO-OP: gate suites ran at vitest's default (~cores-1; an
// 18-core machine measured 19-23 concurrent forks) while the daemon believed it had capped them at 6.
//
// Each fork spawns daemons that themselves spawn `git`, so the counts MULTIPLY and exhaust the fork
// table. `spawn EAGAIN` then surfaces inside a test as `expected [] to have a length of N` — a resource
// failure wearing an assertion failure's clothes. Six gates died that way in one run, across two tasks
// with no shared file (T1, T3) and two vendors (claude, codex), at load1 as low as 2.21.
//
// A bare local invocation must use the same standalone default as the daemon rather than silently
// returning to vitest's core-count fan-out. A sane lane/operator override still wins; an absent,
// empty, zero, negative, or non-numeric value falls back to the daemon default.
export const resolveForkCap = (value: string | undefined): number => {
  const supplied = Number(value);
  return Number.isFinite(supplied) && supplied > 0 ? supplied : Number(DEFAULT_FORK_CAP);
};

// Report-26 birpc-starver class (Q72s): on the hosted runner (measured 4 cores Linux, 3 macOS; ANL-022 X8)
// the single vitest worker starves its own birpc channel under long SYNCHRONOUS work — first 4/4 deterministic
// end-of-suite kills (docs-truth member sweep, remedied by async spawn), then run 31452816678
// still lost sweep.test.ts at 601s + post-suite onTaskUpdate timeouts. The starver is a CLASS;
// this list is ONLY its members with a produced CI red (RULING-1890-CI-DESIGN option c: own
// serial CI step, no rpc tuning, no class-wide absorption — an unknown red does not belong
// here). ci.public.yml runs this project as a separate step so the main suite's worker channel
// never carries their sync work.
// OBS-634 add (v2.6.3 T1): that isolation is a hosted-CI remedy (one fork on 4 cores Linux, 3 macOS), so only
// the CI guard keeps it.
// Locally the members pool in `suite` under its fork cap instead of paying their ~221 s as a
// one-fork tail while five forks idle; their generous leaf ceiling moves with them per file
// (SYNC_HEAVY_LEAF_CEILINGS, applied by tests/setup.ts), and every other file keeps 20 s.
export const SYNC_HEAVY_TESTS = ["tests/cockpit/sweep.test.ts", "tests/docs-truth-testing.test.ts"];
export const SYNC_HEAVY_TIMEOUT_MS = 1_200_000; // generous by ruling: these members starve their own RPC under load
export const SYNC_HEAVY_LEAF_CEILINGS: Record<string, number> = Object.fromEntries(
  SYNC_HEAVY_TESTS.map((file) => [file, SYNC_HEAVY_TIMEOUT_MS]),
);
// Queue row 508 (a) (D-2187 add.395, add.403): files whose measured leaf time outgrew the 20 s default get a ceiling of
// at least ten times their slowest measurement; tests/hygiene/measured-ceilings.test.ts pins each row.
export const MEASURED_LEAF_CEILINGS: Record<string, number> = {
  "tests/gates/review-retry.test.ts": 180_000, // 17.8 s alone at load 120-150 (row 508), times ten
};
export const leanCiGuard = (): boolean => process.env.TICKMARKR_CI_LEAN_REPORTERS === "1";

declare module "vitest" {
  interface ProvidedContext {
    // root-relative test file → testTimeout that tests/setup.ts applies before that file collects
    leafCeilings: Record<string, number>;
    testCensus?: import("./scripts/ci/census.js").CensusContext;
  }
}

// OBS-1141: the executed ledger has a size-derived leaf budget and real mutation children.
// Keep it separate from sync-heavy's no-inline-timeout law; projects schedule whole files.
export const KEYS_LEDGER_TESTS = [
  "tests/cockpit/keys.test.ts",
  "tests/e2e/forced-stall.e2e.test.ts",
];

export const VITEST_LEASE_HOOK = "./scripts/vitest-lease.ts";

// v2.7.8 T2: the CI record (FORMAT F2, scripts/ci/reporter.ts) is written only when TICKMARKR_CI_RECORD is set
// at config load. It is read ONCE here and deleted before any fork is spawned, so forks and every nested
// runner they start inherit no record variable and never write over this run's record.
export const CI_RECORD_ENV = "TICKMARKR_CI_RECORD";
export const CI_RECORD_REPORTER = "./scripts/ci/reporter.ts";
const ciRecordValue = process.env[CI_RECORD_ENV];
delete process.env[CI_RECORD_ENV];
const ciRecordPath = ciRecordValue ? resolve(ciRecordValue) : undefined;

// SCOPE-2290 A1: only the explicitly opted-in runner owns the directory. Its forks receive
// the nonce via provide, and their children (including nested Vitest runs) inherit neither input.
// Keep the claim synchronous: tsx loads this config as CommonJS in the package-less parity
// fixtures, where even a conditional top-level await prevents the config from loading.
function claimCensus(path: string): import("./scripts/ci/census.js").CensusContext {
  const directory = resolve(path);
  const nonce = randomUUID();
  mkdirSync(directory, { recursive: true });
  try {
    // Exclusive creation is the claim. Keep it with the sidecars after the invocation exits.
    writeFileSync(join(directory, "owner.json"), JSON.stringify({ pid: process.pid, nonce }), { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`census directory already owned: ${directory}`, { cause: error });
    }
    throw error;
  }
  return { directory, nonce };
}

const censusValue = process.env.TICKMARKR_TEST_CENSUS;
delete process.env.TICKMARKR_TEST_CENSUS;
const census = censusValue ? claimCensus(censusValue) : undefined;
// Workspace projects reload this config after the variable is consumed. Carry the runner
// on the inline project definitions from the owning load so every project uses the file hook.
const censusRunner = census ? { runner: "./scripts/ci/census.ts" } : {};

// v2.8.2 T7 (ANL-022 §7.4, from 2.7.8 T5): TICKMARKR_CI_COVERAGE_BLOB=<path> marks ONE shard of a coverage run, read
// once and deleted like the record variable. It adds Vitest's blob reporter (the shard's results and coverage map go to
// <path>) and clears the thresholds: a partial map checks no floor. The per-OS `vitest run --merge-reports=<dir>
// --coverage` over every shard's blob writes the merged summary the floors step (`cli.ts floors`) decides. Vitest
// refuses to merge with a blob reporter configured, so the variable leaked into the merge fails it.
export const CI_COVERAGE_BLOB_ENV = "TICKMARKR_CI_COVERAGE_BLOB";
const ciBlobValue = process.env[CI_COVERAGE_BLOB_ENV];
delete process.env[CI_COVERAGE_BLOB_ENV];
const ciBlobPath = ciBlobValue ? resolve(ciBlobValue) : undefined;

export const createVitestConfig = (forkCapValue: string | undefined, lean = leanCiGuard(), record = ciRecordPath, blob = ciBlobPath) => defineConfig({
  cacheDir: worktreeVitestCache(process.cwd(), process.env[VITEST_CACHE_ENV]),
  // A nested runner inherits the base from tests/setup.ts, ahead of its relocated TMPDIR.
  plugins: [rootDistGuard, tempRootGuard(["/tmp", process.env.TICKMARKR_TEST_BASE_TMPDIR ?? tmpdir()])],
  test: {
    ...(census ? { provide: { testCensus: census } } : {}),
    setupFiles: ["tests/setup.ts"], // v1.51 T2: scrub leaked TICKMARKR_QUALITY/NO_EXPLORE (gate hermeticity)
    // OBS-880 suite (2) / OBS-1071: worker, reviewer and gate suites of this clone share one file lease
    // (scripts/vitest-lease.ts); `vitest list` and a repository-less cwd take none.
    globalSetup: [VITEST_LEASE_HOOK],
    testTimeout: 20000,
    // v2.7.8 T2: `--shard` plans by LPT over scripts/ci/durations.json. SCOPE-2290 A8 (queue row 574): every run then starts
    // its longest files first by that seeded table, an unlisted file at the lower median weight of the run's or shard's
    // listed files, ties in BaseSequencer's order (BaseSequencer's alone with no table)
    sequence: { sequencer: LptSequencer },
    // The fork budget lives on the ROOT: vitest 3.2.7 builds one forks pool from the root config
    // (and VITEST_MAX_FORKS), so a project-level maxForks is never read — a bare local run fanned out
    // to ~cores-1 while `suite` claimed 6 (OBS-634 add, measured: 8 files, project cap 3, 8 live).
    // singleFork projects (signal-reaper; sync-heavy under the CI guard) still run one file at a time after the
    // parallel fan-out: vitest 3.2.7 awaits every multiple-fork file first (v2.29.0 T2, SCOPE-2290 A3).
    poolOptions: { forks: { maxForks: resolveForkCap(forkCapValue) } },
    // GO-10 cycle-2 final candidate (threads reverted: 45 isolation-semantics fails at local
    // proof): the CI host (4 cores Linux, 3 macOS) answers worker birpc BETWEEN reporter/coverage rendering work,
    // and the fixed 60s worker->host timeout fires at the suite tail with every test green.
    // Trim host-side rendering under an env guard so CI's host answers inside the window;
    // local runs keep full reporters. Env-only delta: run commands and the ci-platform pin
    // stay byte-stable.
    ...(lean ? { reporters: ["dot" as const] } : {}),
    // v2.7.8 T2 / v2.8.2 T7: the record and blob reporters join the reporters the run would otherwise use, never replace them
    ...(record || blob ? {
      reporters: [
        lean ? "dot" as const : "default" as const,
        ...(record ? [[CI_RECORD_REPORTER, { outputFile: record }] as const] : []),
        ...(blob ? [["blob", { outputFile: blob }] as const] : []),
      ],
    } : {}),
    // Each project owns a Vite server; set its cacheDir explicitly as well as the root.
    // Leave test.cache untouched so --no-cache keeps disabling result persistence.
    projects: [
      {
        extends: true,
        cacheDir: worktreeVitestCache(process.cwd(), process.env[VITEST_CACHE_ENV]),
        test: {
          ...censusRunner,
          name: "suite",
          include: ["tests/**/*.test.ts"],
          // no single-fork: ordinary files fan out under the root fork cap, with sync-heavy outside CI
          exclude: [
            ...configDefaults.exclude, ...DIST_COUPLED_TESTS, ...SIGNAL_REAPER_TESTS,
            ...(lean ? SYNC_HEAVY_TESTS : []), ...KEYS_LEDGER_TESTS,
          ],
          provide: { leafCeilings: { ...SYNC_HEAVY_LEAF_CEILINGS, ...MEASURED_LEAF_CEILINGS } },
        },
      },
      ...(lean ? [{
        extends: true,
        cacheDir: worktreeVitestCache(process.cwd(), process.env[VITEST_CACHE_ENV]),
        test: {
          ...censusRunner,
          name: "sync-heavy",
          include: SYNC_HEAVY_TESTS,
          exclude: [...configDefaults.exclude, ...DIST_COUPLED_TESTS],
          // single-fork: the isolation is from the CI host's birpc starvation (one fork, after the fan-out)
          poolOptions: { forks: { singleFork: true } },
          testTimeout: SYNC_HEAVY_TIMEOUT_MS,
        },
      }] : []),
      {
        extends: true,
        cacheDir: worktreeVitestCache(process.cwd(), process.env[VITEST_CACHE_ENV]),
        test: {
          ...censusRunner,
          name: "keys-ledger",
          include: KEYS_LEDGER_TESTS,
          exclude: [...configDefaults.exclude, ...DIST_COUPLED_TESTS],
          // no single-fork (v2.29.0 T2, SCOPE-2290 A3): it pools beside the fan-out. Its isolation is file-level:
          // its own project, so it is scheduled exactly once, and the ledger's size-derived leaf ceiling is
          // declared on its own tests (keys.test.ts BRANCH_LEDGER_LEAF_TIMEOUT_MS), so pooling keeps it.
        },
      },
      {
        extends: true,
        cacheDir: worktreeVitestCache(process.cwd(), process.env[VITEST_CACHE_ENV]),
        test: {
          ...censusRunner,
          name: "built-cli",
          include: DIST_COUPLED_TESTS,
          // no single-fork (v2.29.0 T2, SCOPE-2290 A3): files build into private outDirs and pool beside the fan-out.
          // The run-level OBS-96 guard checks that the shared root dist stays unchanged.
        },
      },
      {
        extends: true,
        cacheDir: worktreeVitestCache(process.cwd(), process.env[VITEST_CACHE_ENV]),
        test: {
          ...censusRunner,
          name: "signal-reaper",
          include: SIGNAL_REAPER_TESTS,
          exclude: [...configDefaults.exclude, ...DIST_COUPLED_TESTS],
          // single-fork in every layout: the isolation is time. Vitest 3.2.7 runs it after every pooled file ends, so
          // its fixtures never share the machine with a foreign child process; the engine's stranded single-fork
          // recovery keeps this one member (vitest-serial.test.ts plants a foreign child to prove the observer).
          poolOptions: { forks: { singleFork: true } },
          // OBS-962 / OBS-98 class: these members wait until a fake daemon world reaches a state (real git
          // commits, gate commands, a `sleep 30` child, a group SIGKILL) and carry their own 60 s fire
          // deadline (RECONCILE_FIRE_TIMEOUT_MS) that NAMES what was awaited. vitest's 20 s default fired
          // first on the macOS CI runner (2.5.0 run 34202020498, 0.5 s here and on ubuntu), hiding that
          // evidence behind a bare timeout. The project owns the ceiling; the harness deadline is the oracle.
          testTimeout: 300_000,
        },
      },
    ],
    coverage: {
      provider: "v8",
      // v2.8.4 T1 (D-2008): each run converts V8 coverage through the AST, so a sharded merge counts every branch as the
      // serial run does — default remapping credited phantom branch hits once shards merged. The option is experimental
      // in Vitest 3, so package.json pins vitest and @vitest/coverage-v8 to exactly 3.2.7.
      experimentalAstAwareRemapping: true,
      // GO-10: json-summary alone under the CI guard — thresholds enforce off the coverage map
      // regardless of reporter; text/html rendering is pure host-side crunch the hosted runner (4 cores Linux,
      // 3 macOS) pays while the worker's last onTaskUpdate waits.
      ...(lean ? { reporter: ["json-summary" as const] } : {}),
      // v2.8.2 T2 (ANL-022 N9): the summary is written when a test fails too, so the floors step (`cli.ts floors`,
      // the only coverage-threshold verdict) reads a summary whatever the tests did.
      reportOnFailure: true,
      include: [
        "src/graph/**", "src/route/**", "src/gates/**", "src/run/**",
        "src/config/**", "src/compile/**", "src/adapters/**", "src/drivers/**", "src/cli/**",
      ],
      // src/drivers/types.ts: pure ExecutorDriver/Slot interfaces, zero executable statements — a
      // coverage threshold on a type-only file is meaningless and would force a fake test to satisfy it.
      exclude: [...coverageConfigDefaults.exclude, "src/drivers/types.ts"],
      // Per-glob floors — each glob is enforced INDEPENDENTLY (a drop in one dir fails on that dir's key,
      // never averaged against another). Every floor sits below its measured value: a regression alarm,
      // not a brag. Core-4 stays ONE brace glob at the exact 80/80/70 CLAUDE.md invariant.
      thresholds: {
        "src/{graph,route,gates,run}/**": { lines: 80, functions: 80, branches: 70 }, // CLAUDE.md invariant — verbatim
        "src/config/**": { lines: 90, branches: 90 },   // measured 99.27 / 96.96 on 2026-07-10
        "src/compile/**": { lines: 90, branches: 80 },  // measured 97.07 / 88.26 on 2026-07-10
        "src/adapters/**": { lines: 90, branches: 80 }, // measured 98.18 / 89.78 on 2026-07-10
        "src/drivers/**": { lines: 82, branches: 80 },  // measured 93.33 / 88.88 on 2026-07-10 (types.ts excluded)
        "src/cli/**": { lines: 85, branches: 75 },      // measured 94.82 / 81.52 on 2026-07-10 (post-backfill)
      },
      // v2.8.2 T7: a shard's partial map checks no floor; the floors step over the merge of every blob decides them
      ...(blob ? { thresholds: undefined } : {}),
    },
  },
});

export default createVitestConfig(process.env.VITEST_MAX_FORKS);
