import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { configDefaults } from "vitest/config";
import config, {
  createVitestConfig,
  DIST_COUPLED_TESTS,
  KEYS_LEDGER_TESTS,
  SIGNAL_REAPER_TESTS,
  SYNC_HEAVY_TESTS,
  SYNC_HEAVY_TIMEOUT_MS,
} from "../../vitest.config.js";
import { DEFAULT_FORK_CAP } from "../../src/run/git.js";
import { ownedFailures, runOwned } from "../helpers/owned-process.js";

type Project = {
  test: {
    name?: string;
    include?: string[];
    exclude?: string[];
    testTimeout?: number;
    poolOptions?: { forks?: { singleFork?: boolean; maxForks?: number } };
  };
};

const projectsOf = (candidate: unknown): Project[] =>
  ((candidate as { test?: { projects?: Project[] } }).test?.projects ?? []);
const projectNamed = (candidate: unknown, name: string): Project | undefined =>
  projectsOf(candidate).find((project) => project.test.name === name);
// vitest 3.2.7 sizes its one forks pool from the ROOT config, so that is where the cap must live.
const rootForkCap = (candidate: unknown): number | undefined =>
  (candidate as { test?: { poolOptions?: { forks?: { maxForks?: number } } } }).test?.poolOptions?.forks?.maxForks;

const projects = projectsOf(config);
const parallelProject = projects.find((project) => project.test.name === "suite");
const syncHeavyProject = projects.find((project) => project.test.name === "sync-heavy");
const builtCliProject = projects.find((project) => project.test.name === "built-cli");
const signalReaperProject = projects.find((project) => project.test.name === "signal-reaper");
const keysLedgerProject = projectNamed(config, "keys-ledger");
const SIGNAL_REAPER_TEST = "tests/run/reconcile-live.test.ts";

describe("Vitest project membership", () => {
  test("test: the vitest project layout places the signal reaper suite in a serialized single fork project", () => {
    expect(signalReaperProject).toBeDefined();
    expect(signalReaperProject!.test.include).toContain(SIGNAL_REAPER_TEST);
    expect(signalReaperProject!.test.poolOptions?.forks?.singleFork).toBe(true);
  });

  test("test: the serialized project keeps the dist coupled suites it already carried", () => {
    // v2.29.0 T2 (SCOPE-2290 A3): the project keeps its members; it pools now (no ROOT dist writer, cli.test.ts closure)
    expect(builtCliProject).toBeDefined();
    expect(builtCliProject!.test.include).toEqual(DIST_COUPLED_TESTS);
    expect(builtCliProject!.test.poolOptions?.forks?.singleFork).toBeUndefined();
  });

  test("test: the parallel project excludes every suite the serialized project includes", () => {
    expect(parallelProject).toBeDefined();
    const serializedFiles = [
      ...(builtCliProject?.test.include ?? []),
      ...(keysLedgerProject?.test.include ?? []),
      ...(syncHeavyProject?.test.include ?? []),
      ...(signalReaperProject?.test.include ?? []),
    ];
    for (const file of serializedFiles) expect(parallelProject!.test.exclude).toContain(file);
  });

  test("the serialization mechanism reuses the existing project split rather than introducing a second configuration surface", () => {
    const source = readFileSync(join(process.cwd(), "vitest.config.ts"), "utf8");
    expect(source.match(/projects\s*:/g)).toHaveLength(1);
    expect(source).toContain("poolOptions: { forks: { singleFork: true } }");
    expect(source).toContain("DIST_COUPLED_TESTS");
  });

  test("test: with no fork-cap value in the environment the parallel project resolves the daemon's own default cap rather than the runner's core-count default, so a bare invocation divides the machine the way every lane does; a configuration leaving the cap unset without an environment value: it fails", () => {
    const packageJson = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(packageJson.scripts?.test).toBe("vitest run");
    expect(rootForkCap(createVitestConfig(undefined))).toBe(Number(DEFAULT_FORK_CAP));
  });

  test("test: an explicitly supplied fork-cap value still decides the cap and is not overridden by the new default, so the lanes pinning a different value keep getting it; a default applied unconditionally overrides those lanes and: it fails", () => {
    const cap = rootForkCap(createVitestConfig("2"));

    expect(cap).toBe(2);
    expect(cap).not.toBe(Number(DEFAULT_FORK_CAP));
  });

  test("test: a supplied value that is absent, empty or not a positive number falls back to the default rather than to the runner's core-count behaviour, so a malformed override cannot silently restore the unpinned fan-out; a fallback to the runner default on a malformed value: it fails", () => {
    for (const value of [undefined, "", "0", "-1", "not-a-number", "Infinity"]) {
      expect(rootForkCap(createVitestConfig(value)), `fork cap for ${String(value)}`)
        .toBe(Number(DEFAULT_FORK_CAP));
    }
  });

  // v2.29.0 T2 (R64 Q1, D-2187 add.578): the title that pinned the old serialized memberships is retired, its text recorded
  // in the v2.29.0 suite spec's NOTES; built-cli and keys-ledger pool. This title re-pins the layout that stays.
  test("test: in both layouts only signal-reaper and the lean guard's sync-heavy project keep single-fork while keys-ledger and built-cli pool with the memberships they carry, so a layout that drops single-fork from signal-reaper or moves a suite between projects fails", () => {
    const layouts = { ci: createVitestConfig(undefined, true), local: createVitestConfig(undefined, false) };
    const check = (layout: unknown, mode: string) => {
      expect(projectsOf(layout).map((project) => project.test.name), mode).toEqual([
        "suite", ...(mode === "ci" ? ["sync-heavy"] : []), "keys-ledger", "built-cli", "signal-reaper",
      ]);
      const suite = projectNamed(layout, "suite");
      expect(suite?.test.include, mode).toEqual(["tests/**/*.test.ts"]);
      expect(suite?.test.exclude, mode).toEqual([
        ...configDefaults.exclude,
        ...DIST_COUPLED_TESTS,
        ...SIGNAL_REAPER_TESTS,
        ...(mode === "ci" ? SYNC_HEAVY_TESTS : []),
        ...KEYS_LEDGER_TESTS,
      ]);
      const keysLedger = projectNamed(layout, "keys-ledger");
      expect(keysLedger?.test.include, mode).toEqual(["tests/cockpit/keys.test.ts", "tests/e2e/forced-stall.e2e.test.ts"]);
      expect(keysLedger?.test.exclude, mode).toEqual([...configDefaults.exclude, ...DIST_COUPLED_TESTS]);
      expect(projectNamed(layout, "built-cli")?.test.include, mode).toEqual(DIST_COUPLED_TESTS);
      const signalReaper = projectNamed(layout, "signal-reaper");
      expect(signalReaper?.test.include, mode).toEqual(SIGNAL_REAPER_TESTS);
      expect(signalReaper?.test.exclude, mode).toEqual([...configDefaults.exclude, ...DIST_COUPLED_TESTS]);
      expect(signalReaper?.test.testTimeout, mode).toBe(300_000);
      const single = Object.fromEntries(projectsOf(layout).map((project) => [project.test.name, project.test.poolOptions?.forks?.singleFork === true]));
      expect(single, mode).toEqual({
        suite: false, ...(mode === "ci" ? { "sync-heavy": true } : {}), "keys-ledger": false, "built-cli": false, "signal-reaper": true,
      });
      for (const project of projectsOf(layout)) expect((project.test as { pool?: string }).pool, `${mode} ${project.test.name}`).toBeUndefined();
    };
    for (const [mode, layout] of Object.entries(layouts)) {
      check(layout, mode);
      // the control: the same layout with single-fork dropped from signal-reaper, or one suite moved between projects
      const dropped = { test: { projects: projectsOf(layout).map((project) => project.test.name === "signal-reaper"
        ? { ...project, test: { ...project.test, poolOptions: { forks: {} } } } : project) } };
      expect(() => check(dropped, mode), `${mode}: single-fork dropped from signal-reaper`).toThrow();
      const moved = { test: { projects: projectsOf(layout).map((project) => project.test.name === "keys-ledger"
        ? { ...project, test: { ...project.test, include: ["tests/cockpit/keys.test.ts"] } } : project) } };
      expect(() => check(moved, mode), `${mode}: a suite moved out of keys-ledger`).toThrow();
    }
    const syncHeavy = projectNamed(layouts.ci, "sync-heavy");
    expect(syncHeavy?.test.include).toEqual(SYNC_HEAVY_TESTS);
    expect(syncHeavy?.test.exclude).toEqual([...configDefaults.exclude, ...DIST_COUPLED_TESTS]);
    expect(syncHeavy?.test.testTimeout).toBe(SYNC_HEAVY_TIMEOUT_MS);
  });
});

// v2.29.0 T2 (R64 Q1): the title that pinned the keys file to a single-fork project is retired, its text recorded in the
// v2.29.0 suite spec's NOTES; its invariant (the keys file is recorded exactly once per run) is re-pinned here, now that
// the file pools. The real keys file runs with a cheap leaf selected; project membership is file-level. The ordinary
// fixture waits until the reporter has seen the keys module start, so it passes only when the two share the pool: a
// keys-ledger run after the fan-out (the single-fork layout) leaves it waiting past its bound, which the control proves.
const LEDGER_TITLE = "test: the ledger covers every module either surface declares";
async function runKeysScheduling(singleForkKeys: boolean, rendezvousMs: number) {
  const repoRoot = join(import.meta.dirname, "../..");
  const scratch = mkdtempSync(join(tmpdir(), "tickmarkr-ledger-scheduling-"));
  const ordinary = "tests/config/ordinary-scheduling.test.ts";
  const forcedStall = "tests/e2e/forced-stall.e2e.test.ts";
  try {
    // SHARED CONVENTION (v2.7.8): the whole scripts/ directory, so every config dependency is copied
    for (const directory of ["src", "tests", "fixtures", "scripts"]) {
      cpSync(join(repoRoot, directory), join(scratch, directory), { recursive: true });
    }
    for (const file of ["package.json", "tsconfig.json", "vitest.config.ts"]) {
      copyFileSync(join(repoRoot, file), join(scratch, file));
    }
    if (singleForkKeys) {
      const source = readFileSync(join(scratch, "vitest.config.ts"), "utf8");
      const planted = source.replace(/(name: "keys-ledger",[\s\S]*?exclude: [^\n]*\n)/, "$1          poolOptions: { forks: { singleFork: true } },\n");
      expect(planted, "the control plants single-fork on keys-ledger").not.toBe(source);
      writeFileSync(join(scratch, "vitest.config.ts"), planted);
    }
    symlinkSync(join(repoRoot, "node_modules"), join(scratch, "node_modules"), "dir");
    writeFileSync(join(scratch, ordinary), `import { existsSync } from "node:fs";
      import { test, expect } from "vitest";
      test("OBS-1141 scheduling probe", async () => {
        const deadline = Date.now() + ${rendezvousMs};
        while (!existsSync(process.env.KEYS_STARTED) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
        expect(existsSync(process.env.KEYS_STARTED), "the keys module started while this file ran").toBe(true);
      }, ${rendezvousMs + 10_000});\n`);
    writeFileSync(join(scratch, forcedStall), `import { test, expect } from "vitest";
      test("OBS-1141 scheduling probe", () => expect(1 + 1).toBe(2));\n`);
    writeFileSync(join(scratch, "scheduling-reporter.mjs"), `
      import { writeFileSync } from "node:fs";
      import { relative } from "node:path";
      const rel = (module) => relative(process.cwd(), module.moduleId).replaceAll("\\\\", "/");
      export default class SchedulingReporter {
        records = [];
        onTestModuleStart(module) {
          if (rel(module) === "tests/cockpit/keys.test.ts") writeFileSync(process.env.KEYS_STARTED, "");
        }
        onTestModuleEnd(module) {
          this.records.push({
            file: rel(module),
            project: module.project.name,
            pool: module.project.config.pool,
            singleFork: module.project.config.poolOptions?.forks?.singleFork === true,
            passed: [...module.children.allTests()].filter(test => test.result().state === "passed").length,
            failed: [...module.children.allTests()].filter(test => test.result().state === "failed").length,
          });
        }
        onTestRunEnd() {
          writeFileSync("scheduling.json", JSON.stringify(this.records));
        }
      }
    `);
    const run = await vitestChild(scratch, [
      "run", "--configLoader", "runner", "--config", "vitest.config.ts",
      "tests/cockpit/keys.test.ts", ordinary, forcedStall,
      "--testNamePattern", `OBS-1141 scheduling probe|${LEDGER_TITLE}`,
      "--reporter", "./scheduling-reporter.mjs",
    ], {
      // a bounded cap of two, so the pool is genuinely parallel-capable in the child, even in serial CI
      ...process.env, VITEST_MAX_FORKS: "2", NO_COLOR: "1", FORCE_COLOR: "0", KEYS_STARTED: join(scratch, "keys-started"),
    });
    return { run, records: JSON.parse(readFileSync(join(scratch, "scheduling.json"), "utf8")) as Record<string, unknown>[], ordinary, forcedStall };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("a bounded real run of the production configuration records the keys file exactly once while it pools beside ordinary files", async () => {
  const { run, records, ordinary, forcedStall } = await runKeysScheduling(false, 60_000);
  expect(run.exitCode, `${run.out}\n${run.err}`).toBe(0);
  expect(records).toHaveLength(3);
  for (const file of ["tests/cockpit/keys.test.ts", forcedStall]) {
    expect(records.filter((record) => record.file === file), file).toEqual([
      { file, project: "keys-ledger", pool: "forks", singleFork: false, passed: 1, failed: 0 },
    ]);
  }
  expect(records.filter((record) => record.file === ordinary)).toEqual([
    { file: ordinary, project: "suite", pool: "forks", singleFork: false, passed: 1, failed: 0 },
  ]);

  // the control: keys-ledger planted back to single-fork runs after the fan-out, so the ordinary file waits in vain
  const control = await runKeysScheduling(true, 3_000);
  expect(control.run.exitCode, `${control.run.out}\n${control.run.err}`).not.toBe(0);
  expect(control.records.filter((record) => record.file === "tests/cockpit/keys.test.ts")).toEqual([
    { file: "tests/cockpit/keys.test.ts", project: "keys-ledger", pool: "forks", singleFork: true, passed: 1, failed: 0 },
  ]);
  expect(control.records.filter((record) => record.file === control.ordinary)).toMatchObject([{ passed: 0, failed: 1 }]);
}, 300_000);

// OBS-634 add (v2.6.3 T1): one scratch copy of the production configuration and the real
// tests/setup.ts, run once per mode. Fixture files stand at the real member paths so the
// production membership lists decide their projects; the reporter observes the resolved pool,
// each file's run interval, and the leaf ceiling each test was bound to at collection.
type PoolingMode = "local" | "ci";
type PoolingRecord = {
  file: string;
  project: string;
  singleFork: boolean;
  states: string[];
  timeouts: number[];
  spawned: (number | null)[];
  foreign: string[];
  start: number;
  end: number;
};
type PoolingRun = { maxForks: number; records: PoolingRecord[] };
type PlantedRun = PoolingRun & { exitCode: number | null };

const POOLING_ORDINARY = Array.from({ length: 7 }, (_, index) => `tests/pooling/ordinary-${index + 1}.test.ts`);
// v2.29.0 T2 (SCOPE-2290 A3): keys-ledger and built-cli pool; their fixtures stand at the real member paths beside the
// ordinary ones. Only the signal reaper is isolated, so its fixture observes the process table instead of holding.
const POOLING_PROJECT_MEMBERS: Readonly<Record<string, readonly string[]>> = {
  "keys-ledger": KEYS_LEDGER_TESTS,
  "built-cli": DIST_COUPLED_TESTS,
  "signal-reaper": SIGNAL_REAPER_TESTS,
};
const POOLING_FILES = [...POOLING_ORDINARY, ...SYNC_HEAVY_TESTS, ...Object.values(POOLING_PROJECT_MEMBERS).flat()];
const POOLED_HOLD_MS = 1_500;
const MEMBER_HOLD_MS = 300;
const PLANTED_FILE = POOLING_ORDINARY[0]!;

// Every fixture but the reaper's owns a marked child process (`<FOREIGN_MARK>-child` on its command line) for its hold
// and reaps it before it ends; under PLANT_FOREIGN=1 the first ordinary fixture leaves its child running (self-ending
// after 20 s, and reaped with the run's process tree by runOwned) — the planted foreign child.
const poolingProbe = (holdMs: number, plants = false) => `import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "vitest";
test("pooling probe", async ({ task }) => {
  task.meta.timeout = task.timeout;
  const plant = ${plants} && process.env.PLANT_FOREIGN === "1";
  const child = spawn(process.execPath, ["-e", \`setTimeout(() => {}, \${plant ? 20_000 : 60_000})\`, process.env.FOREIGN_MARK + "-child"], { stdio: "ignore" });
  task.meta.spawned = child.pid;
  await new Promise((resolve) => setTimeout(resolve, ${holdMs}));
  if (plant) { child.unref(); return; }
  child.kill("SIGKILL");
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
});
`;
// The reaper's fixture: it samples the process table across its hold and reds on any marked child it sees.
const reaperProbe = `import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";
test("pooling probe", async ({ task }) => {
  task.meta.timeout = task.timeout;
  const foreign = [];
  for (let sample = 0; sample < 6; sample++) {
    const table = execFileSync("ps", ["-A", "-ww", "-o", "pid=,command="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
    foreign.push(...table.split("\\n").filter((line) => line.includes(process.env.FOREIGN_MARK + "-child")).map((line) => line.trim()));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  task.meta.foreign = foreign;
  expect(foreign).toEqual([]);
});
`;

const poolingReporter = `
  import { writeFileSync } from "node:fs";
  import { relative } from "node:path";
  export default class PoolingReporter {
    records = [];
    onInit(vitest) { this.vitest = vitest; }
    onTestModuleEnd(module) {
      const tests = [...module.children.allTests()];
      const times = tests.map((test) => test.diagnostic()).filter(Boolean);
      this.records.push({
        file: relative(process.cwd(), module.moduleId).replaceAll("\\\\", "/"),
        project: module.project.name,
        singleFork: module.project.config.poolOptions?.forks?.singleFork === true,
        states: tests.map((test) => test.result().state),
        timeouts: tests.map((test) => test.meta().timeout),
        spawned: tests.map((test) => test.meta().spawned ?? null),
        foreign: tests.flatMap((test) => test.meta().foreign ?? []),
        start: Math.min(...times.map((time) => time.startTime)),
        end: Math.max(...times.map((time) => time.startTime + time.duration)),
      });
    }
    onTestRunEnd() {
      writeFileSync(process.env.POOLING_RECORD, JSON.stringify({
        maxForks: this.vitest.config.poolOptions?.forks?.maxForks,
        records: this.records,
      }));
    }
  }
`;

// Each mode's child sees only its own guard; the configured cap decides the fan-out in BOTH modes
// (no VITEST_MAX_FORKS), so CI-mode isolation is proven with a parallel pool beside it.
function modeEnv(mode: PoolingMode, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...extra };
  for (const key of ["TICKMARKR_CI_LEAN_REPORTERS", "VITEST_MAX_FORKS", "TICKMARKR_DOCS_TRUTH_MUTATION_CHILD"]) delete env[key];
  if (mode === "ci") env.TICKMARKR_CI_LEAN_REPORTERS = "1";
  return env;
}

async function vitestChild(cwd: string, args: string[], env: NodeJS.ProcessEnv) {
  const repoRoot = join(import.meta.dirname, "../..");
  const run = await runOwned(process.execPath, [join(repoRoot, "node_modules/vitest/vitest.mjs"), ...args], {
    cwd, env, ms: 120_000,
  });
  if (run.unresolved || run.survivors.length > 0) throw new Error(ownedFailures(run, "vitest child").join("; "));
  return run;
}

let poolingRuns: Promise<Record<PoolingMode, PoolingRun> & { planted: Record<PoolingMode, PlantedRun> }> | undefined;
const runPoolingFixtures = () => (poolingRuns ??= (async () => {
  const repoRoot = join(import.meta.dirname, "../..");
  const scratch = mkdtempSync(join(tmpdir(), "tickmarkr-pooling-"));
  try {
    // SHARED CONVENTION (v2.7.8): the whole scripts/ directory, so every config dependency is copied
    for (const directory of ["src", "scripts"]) cpSync(join(repoRoot, directory), join(scratch, directory), { recursive: true });
    for (const file of ["package.json", "tsconfig.json", "vitest.config.ts", "tests/setup.ts", "tests/helpers/tmprepo.ts"]) {
      mkdirSync(dirname(join(scratch, file)), { recursive: true });
      copyFileSync(join(repoRoot, file), join(scratch, file));
    }
    symlinkSync(join(repoRoot, "node_modules"), join(scratch, "node_modules"), "dir");
    const members = new Set(Object.values(POOLING_PROJECT_MEMBERS).flat());
    for (const file of POOLING_FILES) {
      mkdirSync(dirname(join(scratch, file)), { recursive: true });
      writeFileSync(join(scratch, file), SIGNAL_REAPER_TESTS.includes(file) ? reaperProbe
        : poolingProbe(members.has(file) ? MEMBER_HOLD_MS : POOLED_HOLD_MS, file === PLANTED_FILE));
    }
    writeFileSync(join(scratch, "pooling-reporter.mjs"), poolingReporter);
    const runs: Partial<Record<PoolingMode, PoolingRun>> = {};
    const planted: Partial<Record<PoolingMode, PlantedRun>> = {};
    for (const mode of ["local", "ci"] as const) {
      for (const plant of [false, true]) {
        const record = join(scratch, `pooling-${mode}${plant ? "-planted" : ""}.json`);
        const run = await vitestChild(scratch, [
          "run", "--configLoader", "runner", "--config", "vitest.config.ts", "--reporter", "./pooling-reporter.mjs",
        ], modeEnv(mode, { POOLING_RECORD: record, FOREIGN_MARK: `${basename(scratch)}-${mode}`, ...(plant ? { PLANT_FOREIGN: "1" } : {}) }));
        const result = JSON.parse(readFileSync(record, "utf8")) as PoolingRun;
        if (plant) planted[mode] = { ...result, exitCode: run.exitCode };
        else {
          expect(run.exitCode, `${mode}\n${run.out}\n${run.err}`).toBe(0);
          runs[mode] = result;
        }
      }
    }
    return { ...(runs as Record<PoolingMode, PoolingRun>), planted: planted as Record<PoolingMode, PlantedRun> };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
})());

const overlaps = (a: PoolingRecord, b: PoolingRecord) => a.start < b.end && b.start < a.end;
const maxConcurrent = (records: readonly PoolingRecord[]) =>
  Math.max(...records.map((at) => records.filter((other) => other.start <= at.start && at.start < other.end).length));
const recordFor = (run: PoolingRun, file: string) => {
  const matches = run.records.filter((record) => record.file === file);
  expect(matches, `${file} must be scheduled exactly once`).toHaveLength(1);
  return matches[0]!;
};

// The real members' own mutation controls: each must be listed (vitest list omits skipped cases).
const MUTATION_CONTROLS = [
  /both falsification levers exercising a planted violation/,
  /each property falsified by mutating renderer-drawn bytes/,
  /every retained assertion still FAILS when the thing it guards is broken/,
  /each suite re-run against the perturbed tree in a child process/,
];

async function listProduction(mode: PoolingMode, args: string[]): Promise<{ name?: string; file: string; projectName?: string }[]> {
  const repoRoot = join(import.meta.dirname, "../..");
  const out = mkdtempSync(join(tmpdir(), "tickmarkr-pooling-list-"));
  try {
    const json = join(out, "listing.json");
    const run = await vitestChild(repoRoot, ["list", "--configLoader", "runner", `--json=${json}`, ...args], modeEnv(mode));
    expect(run.exitCode, `${mode}\n${run.out}\n${run.err}`).toBe(0);
    return JSON.parse(readFileSync(json, "utf8"));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

describe("OBS-634 add: sync-heavy pools locally, isolated under the CI guard", () => {
  test("test: the production Vitest configuration pools sweep plus docs-truth at configured local cap six versus isolation under TICKMARKR_CI_LEAN_REPORTERS=1 without losing any manifest member or mutation control, so a seventh fork or skipped case fails", async () => {
    const runs = await runPoolingFixtures();
    for (const mode of ["local", "ci"] as const) {
      const run = runs[mode];
      expect(run.maxForks, mode).toBe(Number(DEFAULT_FORK_CAP));
      expect(Number(DEFAULT_FORK_CAP)).toBe(6);
      // every fixture file ran once and every case passed — none skipped, none lost
      expect(run.records.map((record) => record.file).sort(), mode).toEqual([...POOLING_FILES].sort());
      for (const record of run.records) expect(record.states, `${mode} ${record.file}`).toEqual(["passed"]);
      expect(maxConcurrent(run.records), `${mode}: a seventh concurrent fork`).toBeLessThanOrEqual(6);
    }

    const local = runs.local;
    const pooled = [...POOLING_ORDINARY, ...SYNC_HEAVY_TESTS].map((file) => recordFor(local, file));
    expect(maxConcurrent(pooled), "the local pool fans out").toBeGreaterThan(1);
    for (const file of SYNC_HEAVY_TESTS) {
      const member = recordFor(local, file);
      expect(member, file).toMatchObject({ project: "suite", singleFork: false });
      expect(POOLING_ORDINARY.some((other) => overlaps(member, recordFor(local, other))), `${file} ran inside the pool`).toBe(true);
    }
    const ci = runs.ci;
    for (const file of SYNC_HEAVY_TESTS) {
      const member = recordFor(ci, file);
      expect(member, file).toMatchObject({ project: "sync-heavy", singleFork: true });
      for (const other of ci.records.filter((record) => record.file !== file)) {
        expect(overlaps(member, other), `${file} overlapped ${other.file} under the CI guard`).toBe(false);
      }
    }

    // The real tree: every tracked test file is listed exactly once in both modes, and the real
    // members' mutation controls are listed (not skipped) in the project each mode assigns them.
    const repoRoot = join(import.meta.dirname, "../..");
    const manifest = execFileSync("git", ["ls-files", "tests/*.test.ts"], { cwd: repoRoot, encoding: "utf8" })
      .split("\n").filter(Boolean).map((file) => join(repoRoot, file));
    expect(manifest.length).toBeGreaterThan(300);
    const inventories: string[][] = [];
    for (const mode of ["local", "ci"] as const) {
      const files = (await listProduction(mode, ["--filesOnly"])).map((entry) => entry.file);
      for (const file of manifest) expect(files.filter((listed) => listed === file), `${mode} ${file}`).toHaveLength(1);

      const members = await listProduction(mode, SYNC_HEAVY_TESTS);
      expect(new Set(members.map((entry) => entry.projectName)), mode).toEqual(new Set([mode === "ci" ? "sync-heavy" : "suite"]));
      for (const control of MUTATION_CONTROLS) {
        expect(members.filter((entry) => control.test(entry.name ?? "")), `${mode} ${control}`).toHaveLength(1);
      }
      inventories.push(members.map((entry) => `${entry.file} :: ${entry.name}`).sort());
    }
    expect(inventories[0]).toEqual(inventories[1]);
  }, 300_000);

  // v2.29.0 T2 (R64 Q1): the title that pinned the isolation of all three serial projects is retired, its text recorded
  // in the v2.29.0 suite spec's NOTES; keys-ledger and built-cli pool by design. Its signal-reaper invariant — the
  // reaper's fixtures never share the machine with another file's child processes — is re-pinned here.
  test("in both local and lean modes a signal reaper fixture observes no foreign child process during a real run, and a planted foreign child reds it", async () => {
    const runs = await runPoolingFixtures();
    for (const mode of ["local", "ci"] as const) {
      const run = runs[mode];
      const reaper = recordFor(run, SIGNAL_REAPER_TESTS[0]!);
      expect(reaper, mode).toMatchObject({ project: "signal-reaper", singleFork: true, states: ["passed"], foreign: [] });
      for (const other of run.records.filter((candidate) => candidate.file !== reaper.file)) {
        expect(overlaps(reaper, other), `${mode}: the reaper overlapped ${other.file}`).toBe(false);
        // non-vacuous: every other file did own a marked child during the same run
        expect(other.spawned, `${mode} ${other.file}`).toEqual([expect.any(Number)]);
      }
      // keys-ledger and built-cli members pool: their own projects, no single fork, once each
      for (const project of ["keys-ledger", "built-cli"]) {
        for (const file of POOLING_PROJECT_MEMBERS[project]!) {
          expect(recordFor(run, file), `${mode} ${file}`).toMatchObject({ project, singleFork: false, states: ["passed"] });
        }
      }

      // the planted foreign child outlives its file, and the reaper's fixture sees it and reds
      const planted = runs.planted[mode];
      expect(planted.exitCode, mode).not.toBe(0);
      const seen = recordFor(planted, SIGNAL_REAPER_TESTS[0]!);
      expect(seen, mode).toMatchObject({ project: "signal-reaper", states: ["failed"] });
      expect(seen.foreign.length, mode).toBeGreaterThan(0);
      for (const line of seen.foreign) expect(line, mode).toContain(`-${mode}-child`);
      for (const record of planted.records.filter((candidate) => candidate.file !== seen.file)) {
        expect(record.states, `${mode} planted ${record.file}`).toEqual(["passed"]);
      }
    }
  }, 300_000);

  test("test: the production Vitest configuration keeps the 1200-second leaf ceiling on sweep and docs-truth inside the pooled local project while an ordinary pooled file keeps the 20-second default, so a pooled member inheriting the default ceiling fails", async () => {
    const { local, ci } = await runPoolingFixtures();
    expect(SYNC_HEAVY_TIMEOUT_MS).toBe(1_200_000);
    for (const file of SYNC_HEAVY_TESTS) {
      expect(recordFor(local, file), file).toMatchObject({ project: "suite", singleFork: false, timeouts: [1_200_000] });
      expect(recordFor(ci, file), file).toMatchObject({ project: "sync-heavy", timeouts: [1_200_000] });
    }
    for (const file of POOLING_ORDINARY) {
      expect(recordFor(local, file), file).toMatchObject({ project: "suite", singleFork: false, timeouts: [20_000] });
    }
  }, 300_000);
});
