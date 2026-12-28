import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { shq } from "../../src/adapters/types.js";
import { acceptanceGate, auditAcceptanceCorpus, testFiltered } from "../../src/gates/acceptance.js";
import { testCommandForFiles } from "../../src/gates/run-gates.js";
import { validateGraph } from "../../src/graph/schema.js";
import { SYNC_HEAVY_TESTS } from "../../vitest.config.js";
import { ownedFailures, runOwned } from "../helpers/owned-process.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

function noCall(): FakeAdapter {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-judge-"));
  const p = join(dir, "s.json");
  writeFileSync(p, JSON.stringify({ tasks: {}, judge: "DEFINITELY NOT JSON" }));
  return new FakeAdapter(p);
}

const repoRoot = process.cwd();
const base = execSync("git rev-parse HEAD", { cwd: repoRoot, encoding: "utf8" }).trim();

// Dedicated file-level fixtures: a named-test oracle means the criterion is the complete TRAILING
// segment of the runner-visible name — top-level equality and describe-nested verbatim leaves both
// match (OBS-511); a decorative suffix on the leaf still makes a different name.
test("OBS55_MATCH_PASS", () => {
  expect(true).toBe(true);
});

// OBS-62: criterion strings with regex metachars must match verbatim-titled tests once escaped.
test("init points at existing specs when specs/*.spec.md already exist", () => {
  expect(true).toBe(true);
});

// OBS-511: two independent workers nested the verbatim criterion under a describe and the old
// full-name equality selected zero tests. This fixture pins the widened contract: nested verbatim
// leaf matches; a leaf that merely CONTAINS the criterion mid-title still selects zero.
describe("OBS511 enclosing suite title", () => {
  test("OBS511_NESTED_MATCH_PASS", () => {
    expect(true).toBe(true);
  });
});
test("OBS511_MIDSTRING_DECOY trailing words", () => {
  expect(true).toBe(true);
});

const oracleTask = (testName: string) => validateGraph({
  version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 3,
    acceptance: [{ oracle: "test", test: testName }] }],
}).tasks[0];

// vitest-shaped stdout stubs for tmp-repo tests that lack a real runner
const stubRan = (summary: string) => `bash -c 'printf "%s\\n" "${summary}"'`;
const stubFail = (summary: string) => `bash -c 'printf "%s\\n" "${summary}" >&2; exit 1'`;

// real-runner tests pin the nested vitest to THIS file: `npm test` alone collects all 114
// suite files (~19s on 18 cores, >20s vitest cap on 2-core CI — OBS-59). One file keeps the
// runner real, exercises `--` composition, and cannot recurse (the -t filter skips these
// async tests in the nested run).
const oneFileCmd = "npm test --ignore-scripts -- --configLoader runner tests/gates/obs55-oracle.test.ts";

describe("OBS-55 — test oracle match verification", () => {
  test("a test oracle whose name filter matches zero tests fails closed even when the runner exits 0", async () => {
    const filter = "OBS55_ZERO_MATCH_UNIQUE_NAME";
    const r = await acceptanceGate(
      oracleTask(filter),
      repoRoot, base, { adapter: noCall(), model: "fake-1" }, undefined, { testCmd: withPrivateRunReport(oneFileCmd) },
    );
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/no test of that title passed/);
  }, 60_000);

  test("the zero-match failure message names the test filter that matched nothing", async () => {
    const filter = "OBS55_ZERO_MATCH_UNIQUE_NAME";
    const r = await acceptanceGate(
      oracleTask(filter),
      repoRoot, base, { adapter: noCall(), model: "fake-1" }, undefined, { testCmd: withPrivateRunReport(oneFileCmd) },
    );
    expect(r.pass).toBe(false);
    expect(r.details).toContain(filter);
  }, 60_000);

  test("a test oracle with a matching passing test still passes", async () => {
    const r = await acceptanceGate(
      oracleTask("OBS55_MATCH_PASS"),
      repoRoot, base, { adapter: noCall(), model: "fake-1" }, undefined, { testCmd: withPrivateRunReport(oneFileCmd) },
    );
    expect(r.pass).toBe(true);
    expect(r.details).toContain("OBS55_MATCH_PASS");
  }, 60_000);

  test("OBS-511: a verbatim criterion leaf nested under a describe now matches and passes", async () => {
    const r = await acceptanceGate(
      oracleTask("OBS511_NESTED_MATCH_PASS"),
      repoRoot, base, { adapter: noCall(), model: "fake-1" }, undefined, { testCmd: withPrivateRunReport(oneFileCmd) },
    );
    expect(r.pass).toBe(true);
    expect(r.details).toContain("OBS511_NESTED_MATCH_PASS");
  }, 60_000);

  test("OBS-511: a leaf that merely contains the criterion mid-title still selects zero tests and fails closed", async () => {
    const r = await acceptanceGate(
      oracleTask("OBS511_MIDSTRING_DECOY"),
      repoRoot, base, { adapter: noCall(), model: "fake-1" }, undefined, { testCmd: withPrivateRunReport(oneFileCmd) },
    );
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/no test of that title passed/);
  }, 60_000);

  test("a test oracle with a matching failing test still fails", async () => {
    const repo = makeRepo({ "x.txt": "x\n" });
    const b = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    const name = "OBS55_MATCH_FAIL";
    const r = await acceptanceGate(
      oracleTask(name),
      repo, b, { adapter: noCall(), model: "fake-1" }, undefined,
      { testCmd: stubFail("      Tests  1 failed | 0 skipped (1)") },
    );
    expect(r.pass).toBe(false);
    expect(r.details).toContain(name);
    expect(r.details).toMatch(/exit/);
  });

  test("testFiltered composes a base command already containing `--` without dropping the name filter", () => {
    const cmd = testFiltered("npm test -- --maxWorkers=6", "OBS55_MATCH_PASS");
    expect(cmd).toBe("npm test -- --maxWorkers=6 -t '(^| )OBS55_MATCH_PASS$'");
    expect(cmd).not.toMatch(/\s--\s-t\b/);

    expect(testFiltered("vitest run", "OBS55_MATCH_PASS"))
      .toBe("vitest run -t '(^| )OBS55_MATCH_PASS$'");
    expect(testFiltered("npm test", "OBS55_MATCH_PASS"))
      .toBe("npm test -- -t '(^| )OBS55_MATCH_PASS$'");
  });

  // npx, pnpm and yarn hand a `--` on to vitest, which reads neither a file nor an option after it: the whole suite ran.
  test.each(["npx vitest run", "pnpm test", "yarn test"])("a filter for `%s` is not put behind a separator", (cmd) => {
    expect(testFiltered(cmd, "OBS55_MATCH_PASS")).toBe(`${cmd} -t '(^| )OBS55_MATCH_PASS$'`);
    expect(testCommandForFiles(cmd, ["tests/a.test.ts"])).toBe(`${cmd} 'tests/a.test.ts'`);
    expect(testCommandForFiles("npm test", ["tests/a.test.ts"])).toBe("npm test -- 'tests/a.test.ts'");
  });

  // npm takes one `--` for itself in every script it starts, so a filter needs as many as there are npm scripts on its way.
  test.each([
    ["npm test --", undefined, "npm test --"],
    ['CI=1 npm test "--"', "vitest run", 'CI=1 npm test "--"'],
    ['"npm" test', "vitest run", '"npm" test --'],
    ["npm test", "vitest run", "npm test --"],
    ["CI=1 npm test 2>&1", "vitest run", "CI=1 npm test 2>&1 --"],
    ["npm run lint && npx vitest run", "vitest run", "npm run lint && npx vitest run"],
    ["pnpm run test", "npm run unit", "pnpm run test --"],
    ["yarn test", "npm run build && npm run unit", "yarn test --"],
    ["pnpm test -- --maxWorkers=2", "npm run unit", "pnpm test -- --maxWorkers=2"],
    ["npm test", "npm run unit", "npm test -- --"], // each of the two takes one
    ["npm test", "npm run unit --", "npm test --"],
    ["pnpm test", "npm test", "pnpm test --"],
    ["pnpm test", "pnpm run test", "pnpm test"], // it starts itself, so there is no way to follow
    ["npm run test --workspace=web", "npm run test --workspaces", "npm run test --workspace=web --"],
    ["cd web && pnpm test", "npm run unit", "cd web && pnpm test"], // the script is another package's
    ["pnpm --filter web test", "npm run unit", "pnpm --filter web test"],
    ["env CI=1 npm --prefix web test", undefined, "env CI=1 npm --prefix web test --"],
    ["dotenv -- npm test", undefined, "dotenv -- npm test --"],
    ["pnpm run test", "env NODE_ENV=test npm run unit", "pnpm run test --"],
    ["npm test", "npx cross-env A=1 npm run unit", "npm test -- --"],
    ["npm test", "vitest run --project npm", "npm test --"],
  ])("a filter for `%s` whose script is `%s` is put behind its separators", (cmd, script, forwarded) => {
    const dir = makeTestTempDir("tickmarkr-separators-");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: script, unit: "vitest run" } }));
    expect(testFiltered(cmd, "x", dir)).toBe(`${forwarded} -t '(^| )x$'`);
    expect(testCommandForFiles(cmd, ["tests/a.test.ts"], dir)).toBe(`${forwarded} 'tests/a.test.ts'`);
  });

  test.each([
    ["npm test $TEST_ARGS", "-- --reporter=default", ""],
    ["env CI=1 npm test ${TEST_ARGS}", "--silent -- --reporter=default", ""],
    ['npm test "$TEST_ARGS"', "--", ""],
    ['npm test "$TEST_ARGS"', "-- --reporter=default", " --"], // one word, and no separator
    ["npm test $TEST_ARGS", "--silent", " --"],
    ["npm test $TEST_ARGS", undefined, " --"],
    ["CI=1 npm test ${TEST_ARGS:-}", "-- --reporter=default", ""],
    ["CI=1 npm test ${TEST_ARGS:-}", undefined, " --"],
    ["npm test ${TEST_ARGS:---}", undefined, ""],
    ['npm test ${TEST_ARGS:-"--"}', undefined, " --"], // a default with a quote is not read, so as before
    ['CI=1 npm test ${TEST_ARGS:-"--"} --reporter=default', undefined, ""],
    ["npm test $(cat args)", undefined, " --"], // not known, so as before: for a command that starts with npm only
    ["CI=1 npm test $(cat args)", undefined, ""],
    ["npm run lint && npx vitest run ${TEST_ARGS:+--silent}", undefined, ""],
  ])("a filter for `%s` with TEST_ARGS=`%s` is put behind one separator", (cmd, value, separator) => {
    vi.stubEnv("TEST_ARGS", value);
    try { expect(testFiltered(cmd, "x")).toBe(`${cmd}${separator} -t '(^| )x$'`); }
    finally { vi.unstubAllEnvs(); }
  });

  test("no code path lets a zero-matched test run count as an oracle pass", async () => {
    const repo = makeRepo({ "x.txt": "x\n" });
    const b = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    const r = await acceptanceGate(
      oracleTask("nothing"),
      repo, b, { adapter: noCall(), model: "fake-1" }, undefined,
      { testCmd: stubRan("      Tests  0 passed | 99 skipped (99)") },
    );
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/matched zero tests/i);
  });
});

interface ListedTest {
  name: string;
  file: string;
  projectName?: string;
}

const vitestBin = join(repoRoot, "node_modules/.bin/vitest");

function privateReport() {
  const nonce = randomUUID();
  const report = join(makeTestTempDir("obs55-runner-"), `report-${nonce}.json`);
  return { nonce, report };
}

function withPrivateRunReport(command: string): string {
  // Keep the normal reporter for acceptanceGate's real stdout test-count contract.
  const { report } = privateReport();
  return `${command} --reporter=default --reporter=json --outputFile.json=${shq(report)}`;
}

async function vitestReport<T>(
  kind: "list" | "run",
  args: readonly string[],
  { nonce, report } = privateReport(),
  lean = process.env.TICKMARKR_CI_LEAN_REPORTERS,
): Promise<T> {
  const reporter = kind === "list" ? ["--json", report] : ["--reporter=json", `--outputFile.json=${report}`];
  const run = await runOwned(process.execPath, [vitestBin, kind, ...args, ...reporter], {
    cwd: repoRoot,
    ms: kind === "list" ? 480_000 : 180_000,
    env: {
      ...process.env,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      TICKMARKR_CI_LEAN_REPORTERS: lean,
      VITEST_MAX_FORKS: kind === "list" ? "4" : process.env.VITEST_MAX_FORKS,
      TICKMARKR_CI_RECORD: undefined,
      TICKMARKR_CI_COVERAGE_BLOB: undefined,
      TICKMARKR_TEST_NONCE: nonce,
      TICKMARKR_TEST_REPORT: report,
    },
  });
  expect(ownedFailures(run, `Vitest ${kind}`)).toEqual([]);
  expect(run.exitCode, run.err).toBe(0);
  return JSON.parse(readFileSync(report, "utf8")) as T;
}

function runnerVisibleName(name: string): string {
  return name.split(" > ").join(" ");
}

function fixtureSource(title: string, suites: readonly string[] = []): string {
  let body = `test(${JSON.stringify(title)}, () => expect(true).toBe(true));\n`;
  for (const suite of [...suites].reverse()) {
    body = `describe(${JSON.stringify(suite)}, () => {\n${body}});\n`;
  }
  return body;
}

function writeFixture(title: string, suites: readonly string[] = []): { root: string; file: string } {
  const root = mkdtempSync(join(tmpdir(), "tickmarkr-t6-vitest-"));
  const file = join(root, "fixture.test.ts");
  writeFileSync(file, fixtureSource(title, suites));
  return { root, file };
}

function fixtureArgs(root: string, file: string): string[] {
  return ["--globals", "--configLoader", "runner", "--root", root, file];
}

// Q72s / queue row 8 (D-1547): every Vitest child this file starts is ASYNC. A synchronous one blocks this worker's event
// loop, and the whole-repository listing below measured 70.6 s under load — past birpc's 60 s timeout, so an in-flight
// onTaskUpdate rejected ("Timeout calling onTaskUpdate") and the run lost its single-fork projects to a retry.
function listFixture(root: string, file: string, pattern?: string): Promise<ListedTest[]> {
  const args = fixtureArgs(root, file);
  if (pattern !== undefined) args.push("-t", pattern);
  return vitestReport<ListedTest[]>("list", args);
}

async function runUnanchored(root: string, file: string, criterion: string): Promise<{ listed: ListedTest[]; passed: number }> {
  const listed = await listFixture(root, file, criterion);
  const report = await vitestReport<{ numPassedTests: number }>("run", [...fixtureArgs(root, file), "-t", criterion]);
  return { listed, passed: report.numPassedTests };
}

async function runAcceptanceGate(root: string, file: string, criterion: string) {
  const testCmd = `${shq(vitestBin)} run --globals --configLoader runner --root ${shq(root)} ${shq(file)}`;
  return runAcceptanceGateWithCommand(root, criterion, testCmd);
}

async function runAcceptanceGateWithCommand(root: string, criterion: string, testCmd: string) {
  return acceptanceGate(
    oracleTask(criterion),
    root,
    base,
    { adapter: noCall(), model: "fake-1" },
    undefined,
    { testCmd: withPrivateRunReport(testCmd) },
  );
}

const t6AcceptanceTitles: string[] = [];

function t6AcceptanceTest(
  title: string,
  body: () => void | Promise<void>,
  timeout = 180_000,
): void {
  t6AcceptanceTitles.push(title);
  test(title, body, timeout);
}

t6AcceptanceTest(
  `runAcceptanceGate invokes Vitest on identical fixtures whose full names are "test: criterion extra" and "test: criterion"; the first records acceptance failed and the second passed, while the old unanchored filter passes both, so helper-only anchoring or dropped forwarding fails`,
  async () => {
    const criterion = "test: criterion";
    const fixtures = [writeFixture(`${criterion} extra`), writeFixture(criterion)];
    try {
      const listedNames: string[] = [];
      for (const { root, file } of fixtures) {
        const listed = await listFixture(root, file);
        expect(listed).toHaveLength(1);
        listedNames.push(runnerVisibleName(listed[0]!.name));
      }
      expect(listedNames).toEqual([`${criterion} extra`, criterion]);

      const old: Awaited<ReturnType<typeof runUnanchored>>[] = [];
      for (const { root, file } of fixtures) old.push(await runUnanchored(root, file, criterion));
      expect(old.map((result) => result.listed.length)).toEqual([1, 1]);
      expect(old.map((result) => result.passed)).toEqual([1, 1]);

      const gates = [];
      for (const { root, file } of fixtures) gates.push(await runAcceptanceGate(root, file, criterion));
      expect(gates.map((result) => result.pass)).toEqual([false, true]);
      expect(gates[0]!.details).toMatch(/no test of that title passed/);
    } finally {
      for (const { root } of fixtures) rmSync(root, { recursive: true, force: true });
    }
  },
  240_000,
);

interface AuditResult {
  specPath: string;
  status: "parsed" | "parse-failed";
  error?: string;
  item?: unknown;
  namedTest?: { criterion: string; matches: ListedTest[] };
}

type AuditAcceptanceCorpus = (corpusRoot: string, listedTests: readonly ListedTest[]) => AuditResult[];

function productionCorpusAudit(corpusRoot: string, listedTests: readonly ListedTest[]): AuditResult[] {
  const audit: AuditAcceptanceCorpus = auditAcceptanceCorpus;
  return audit(corpusRoot, listedTests);
}

function quietProductionCorpusAudit(corpusRoot: string, listedTests: readonly ListedTest[]): AuditResult[] {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return productionCorpusAudit(corpusRoot, listedTests);
  } finally {
    console.warn = warn;
  }
}

function specBody(criterion: string): string {
  return `## T1: fixture\n- acceptance:\n  - test: ${criterion}\n`;
}

function writePath(path: string, bytes: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function filesystemSpecPaths(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[])
    .filter((path) => path.endsWith(".spec.md"))
    .map((path) => join(root, path))
    .sort();
}

function writeMultiProjectFixture(projectTitles: Readonly<Record<string, readonly string[]>>): {
  root: string;
  config: string;
  fileByTitle: Map<string, string>;
} {
  const root = mkdtempSync(join(tmpdir(), "tickmarkr-t6-projects-"));
  const config = join(root, "vitest.config.mjs");
  const fileByTitle = new Map<string, string>();
  const projects = Object.entries(projectTitles).map(([projectName, titles]) => {
    titles.forEach((title, index) => {
      const file = join(root, projectName, `fixture-${index}.test.ts`);
      writePath(file, fixtureSource(title));
      fileByTitle.set(title, file);
    });
    return {
      test: {
        name: projectName,
        globals: true,
        include: [`${projectName}/**/*.test.ts`],
      },
    };
  });
  writeFileSync(config, `export default ${JSON.stringify({ test: { projects } })};\n`);
  return { root, config, fileByTitle };
}

function projectArgs(root: string, config: string): string[] {
  return ["--configLoader", "runner", "--root", root, "--config", config];
}

function listProjects(root: string, config: string): Promise<ListedTest[]> {
  return vitestReport<ListedTest[]>("list", projectArgs(root, config));
}

function projectTestCommand(root: string, config: string): string {
  return `${shq(vitestBin)} run --configLoader runner --root ${shq(root)} --config ${shq(config)}`;
}

// The projects the acceptance corpus oracle requires a listing to name. Under the CI guard
// (TICKMARKR_CI_LEAN_REPORTERS=1) sync-heavy stays its own isolated project; locally (OBS-634 add)
// its members pool into `suite`, and every other project survives in both modes.
// v2.29.0 suite-4 T3 (R107 item 2, R111): the closed member inventory — one file per project, its expected project in
// the local mode and the CI mode. The other mode's listing lists only these files; the expected project sets derive here.
const MEMBER_INVENTORY = {
  "tests/gates/obs55-oracle.test.ts": { local: "suite", ci: "suite" },
  "tests/cockpit/sweep.test.ts": { local: "suite", ci: "sync-heavy" },
  "tests/docs-truth-testing.test.ts": { local: "suite", ci: "sync-heavy" },
  "tests/cockpit/keys.test.ts": { local: "keys-ledger", ci: "keys-ledger" },
  "tests/cli/version.test.ts": { local: "built-cli", ci: "built-cli" },
  "tests/run/reconcile-live.test.ts": { local: "signal-reaper", ci: "signal-reaper" },
} as const;
type ListingMode = "local" | "ci";
const MEMBER_FILES = Object.keys(MEMBER_INVENTORY) as (keyof typeof MEMBER_INVENTORY)[];
const ORACLE_PROJECTS: Record<ListingMode, string[]> = {
  local: [...new Set(MEMBER_FILES.map((file) => MEMBER_INVENTORY[file].local))],
  ci: [...new Set(MEMBER_FILES.map((file) => MEMBER_INVENTORY[file].ci))],
};
const currentListingMode = (): ListingMode => process.env.TICKMARKR_CI_LEAN_REPORTERS === "1" ? "ci" : "local";
const otherListingMode = (): ListingMode => currentListingMode() === "ci" ? "local" : "ci";

/** Every way a mode's listing breaks the closed member inventory: a member absent, or listed outside its project. */
function inventoryProblems(listed: readonly ListedTest[], mode: ListingMode): string[] {
  return MEMBER_FILES.flatMap((file) => {
    const projects = [...new Set(listed.filter((entry) => entry.file === join(repoRoot, file)).map((entry) => entry.projectName))];
    const expected = MEMBER_INVENTORY[file][mode];
    return projects.length === 1 && projects[0] === expected
      ? []
      : [`${mode} ${file}: listed in [${projects.join(", ")}], expected ${expected}`];
  });
}

const repositoryListings = new Map<ListingMode, Promise<ListedTest[]>>();
const listingStarts: { mode: ListingMode; scope: "full" | "members"; nonce: string; report: string }[] = [];

/**
 * The LISTING SCHEDULE: one full listing in the outer mode (every title reader and that mode's project checks read it)
 * and one listing of the closed member inventory in the other mode (read only by its project-name and sync-heavy
 * membership checks). Two listings in all, one per mode, each with its own nonce and report.
 */
function listRepositoryAllProjects(mode = currentListingMode()): Promise<ListedTest[]> {
  const cached = repositoryListings.get(mode);
  if (cached) return cached;

  const record = privateReport();
  const scope = mode === currentListingMode() ? "full" : "members";
  listingStarts.push({ mode, scope, ...record });
  const files = scope === "full" ? [] : MEMBER_FILES;
  const listed = vitestReport<ListedTest[]>("list", ["--configLoader", "runner", ...files], record, mode === "ci" ? "1" : "");
  repositoryListings.set(mode, listed);
  return listed;
}

/** What every title reader reads: the full outer-mode listing, never the member inventory. */
const titleListing = (): Promise<ListedTest[]> => listRepositoryAllProjects(currentListingMode());

test("test: a real Vitest listing under the production configuration names every project the acceptance corpus oracle expects in both the pooled local mode and the isolated CI mode, so a project dropped by pooling fails", async () => {
  const syncHeavy = SYNC_HEAVY_TESTS.map((file) => join(repoRoot, file));
  for (const mode of ["local", "ci"] as const) {
    const listed = await listRepositoryAllProjects(mode);
    expect(new Set(listed.map((entry) => entry.projectName)), mode).toEqual(new Set(ORACLE_PROJECTS[mode]));
    // Each member contributes many titles but belongs to exactly one project in this mode.
    for (const file of syncHeavy) {
      expect([...new Set(listed.filter((entry) => entry.file === file).map((entry) => entry.projectName))], `${mode} ${file}`)
        .toEqual([mode === "ci" ? "sync-heavy" : "suite"]);
    }
  }
}, 600_000);

test("test: the obs55 oracle starts one full outer-mode listing and one member-inventory listing of the other mode, and every title reader reads the full one", async () => {
  const outer = currentListingMode();
  const full = await listRepositoryAllProjects(outer);
  const members = await listRepositoryAllProjects(otherListingMode());
  expect(await listRepositoryAllProjects(outer)).toBe(full);
  expect(await listRepositoryAllProjects(otherListingMode())).toBe(members);
  expect(listingStarts.map(({ mode, scope }) => `${mode}:${scope}`).sort())
    .toEqual([`${outer}:full`, `${otherListingMode()}:members`].sort());
  expect(new Set(listingStarts.map(({ nonce }) => nonce)).size).toBe(2);
  expect(new Set(listingStarts.map(({ report }) => report)).size).toBe(2);
  // the member listing holds the inventory's files alone; the full one reaches past it
  const inventory = new Set(MEMBER_FILES.map((file) => join(repoRoot, file)));
  expect([...new Set(members.map((entry) => entry.file))].sort()).toEqual([...inventory].sort());
  expect(full.some((entry) => !inventory.has(entry.file))).toBe(true);
  expect(new Set(full.map((entry) => entry.projectName))).toEqual(new Set(ORACLE_PROJECTS[outer]));
  expect(await titleListing()).toBe(full);
  for (const title of t6AcceptanceTitles) {
    expect(full.filter((entry) => runnerVisibleName(entry.name) === title)).toHaveLength(1);
  }
}, 600_000);

test("test: the other-mode listing names every expected project from the closed member inventory and fails when a member leaves its project", async () => {
  const mode = otherListingMode();
  const listed = await listRepositoryAllProjects(mode);
  expect(new Set(listed.map((entry) => entry.projectName))).toEqual(new Set(ORACLE_PROJECTS[mode]));
  expect(inventoryProblems(listed, mode)).toEqual([]);
  // a member moved out of its project, and a member missing, each fail by name
  const keys = join(repoRoot, "tests/cockpit/keys.test.ts");
  const moved = listed.map((entry) => entry.file === keys ? { ...entry, projectName: "suite" } : entry);
  expect(inventoryProblems(moved, mode)).toEqual([`${mode} tests/cockpit/keys.test.ts: listed in [suite], expected keys-ledger`]);
  const version = join(repoRoot, "tests/cli/version.test.ts");
  expect(inventoryProblems(listed.filter((entry) => entry.file !== version), mode))
    .toEqual([`${mode} tests/cli/version.test.ts: listed in [], expected built-cli`]);
}, 600_000);

test("test: the outer-mode corpus audit reads the full listing and finds a title outside the member inventory", async () => {
  const full = await titleListing();
  const inventory = new Set(MEMBER_FILES.map((file) => join(repoRoot, file)));
  const outside = full.find((entry) => !inventory.has(entry.file))!;
  expect(outside).toBeDefined();
  const criterion = runnerVisibleName(outside.name);
  const root = mkdtempSync(join(tmpdir(), "tickmarkr-t3-outer-audit-"));
  const spec = join(root, "outside-inventory.spec.md");
  writePath(spec, specBody(criterion));
  try {
    const found = quietProductionCorpusAudit(root, full).find((result) => result.specPath === spec);
    expect(found?.namedTest?.criterion).toBe(criterion);
    expect(found?.namedTest?.matches.some((match) => match.file === outside.file)).toBe(true);
    // the member inventory could not have answered it
    const members = await listRepositoryAllProjects(otherListingMode());
    const fromMembers = quietProductionCorpusAudit(root, members).find((result) => result.specPath === spec);
    expect(fromMembers?.namedTest?.matches.some((match) => match.file === outside.file)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 600_000);

t6AcceptanceTest(
  `enumerate every spec path from the corpus filesystem, require each path to yield parsed acceptance items or a named parse failure, then match those items against Vitest's JSON listing from every configured project; include one bad spec and one test outside suite so an omitted path or project cannot pass`,
  async () => {
    const root = mkdtempSync(join(tmpdir(), "tickmarkr-t6-corpus-"));
    const corpus = join(root, "corpus");
    const shippedRoot = join(repoRoot, "specs");
    for (const source of filesystemSpecPaths(shippedRoot)) {
      const relative = source.slice(shippedRoot.length + 1);
      writePath(join(corpus, "shipped", relative), readFileSync(source, "utf8"));
    }

    const listed = await titleListing();
    expect(new Set(listed.map((entry) => entry.projectName)))
      .toEqual(new Set(ORACLE_PROJECTS[currentListingMode()]));
    const outsideTest = listed.find((entry) => entry.projectName !== "suite")!;
    const outsideCriterion = runnerVisibleName(outsideTest.name);
    // A suite-project control drawn from the listing itself, so suite-project matching is proven
    // hermetically — the exported tree excludes specs/ (scripts/export-public.sh), leaving no
    // shipped spec that could match a suite test there; the prior assertion relied on one and was
    // satisfiable only in the private checkout (found by the 1.89.0 release proof).
    const suiteTest = listed.find((entry) => entry.projectName === "suite")!;
    const suiteCriterion = runnerVisibleName(suiteTest.name);
    const suiteSpec = join(corpus, "controls", "suite-project.spec.md");
    const outsideSpec = join(corpus, "controls", "outside-project.spec.md");
    const badSpec = join(corpus, "controls", "bad.spec.md");
    writePath(suiteSpec, specBody(suiteCriterion));
    writePath(outsideSpec, specBody(outsideCriterion));
    writePath(badSpec, "this is not a native spec\n");
    try {
      const results = quietProductionCorpusAudit(corpus, listed);
      const discovered = filesystemSpecPaths(corpus);
      expect(discovered).toHaveLength(filesystemSpecPaths(shippedRoot).length + 3);
      expect([...new Set(results.map((result) => result.specPath))].sort()).toEqual(discovered);
      for (const path of discovered) {
        const outcomes = results.filter((result) => result.specPath === path);
        expect(outcomes.length).toBeGreaterThan(0);
        expect(outcomes.every((result) => result.status === "parsed") ||
          (outcomes.length === 1 && outcomes[0]!.status === "parse-failed")).toBe(true);
      }

      const failure = results.find((result) => result.specPath === badSpec);
      expect(failure).toMatchObject({ status: "parse-failed", specPath: badSpec });
      expect(failure?.error).toContain(badSpec);

      const named = results.filter((result) => result.namedTest);
      expect(named.length).toBeGreaterThan(0);
      const suiteResult = named.find((result) => result.specPath === suiteSpec)!;
      expect(suiteResult.namedTest?.criterion).toBe(suiteCriterion);
      expect(suiteResult.namedTest?.matches.some((match) => match.projectName === "suite")).toBe(true);
      const outsideResult = named.find((result) => result.specPath === outsideSpec)!;
      expect(outsideResult.namedTest?.criterion).toBe(outsideCriterion);
      expect(outsideResult.namedTest?.matches).toEqual([outsideTest]);

      const suiteOnly = quietProductionCorpusAudit(corpus, listed.filter((entry) => entry.projectName === "suite"));
      const omittedProject = suiteOnly.find((result) => result.specPath === outsideSpec);
      expect(omittedProject?.namedTest?.matches).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  600_000,
);

t6AcceptanceTest(
  `the production corpus audit enumerates two spec paths, one valid and one unparseable; it records the bad path as parse-failed and the good path's named-test result, while an all-valid corpus records two results, so catch-and-drop and hardcoded failure both fail`,
  () => {
    const root = mkdtempSync(join(tmpdir(), "tickmarkr-t6-audit-"));
    const good = join(root, "good.spec.md");
    const bad = join(root, "bad.spec.md");
    writePath(good, specBody("test: good audit criterion"));
    writePath(bad, "not a task\n");
    try {
      const first = productionCorpusAudit(root, [{
        name: "test: good audit criterion",
        file: "/fixture/good.test.ts",
        projectName: "suite",
      }]);
      expect(first).toHaveLength(2);
      expect(first.find((result) => result.specPath === bad)).toMatchObject({ status: "parse-failed" });
      expect(first.find((result) => result.specPath === good)?.namedTest?.matches).toHaveLength(1);

      writePath(bad, specBody("test: repaired audit criterion"));
      const allValid = productionCorpusAudit(root, [
        { name: "test: good audit criterion", file: "/fixture/good.test.ts", projectName: "suite" },
        { name: "test: repaired audit criterion", file: "/fixture/repaired.test.ts", projectName: "outside" },
      ]);
      expect(allValid).toHaveLength(2);
      expect(allValid.every((result) => result.status === "parsed")).toBe(true);
      expect(allValid.every((result) => result.namedTest?.matches.length === 1)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

t6AcceptanceTest(
  `execute every T6 acceptance title through Vitest's all-project listing and runAcceptanceGate, recording one collected test and gate result per title. Mutate one title with a suffix and require that title alone to fail, so citations or a transcribed name set cannot pass`,
  async () => {
    // This array is populated by t6AcceptanceTest itself as tests are registered; it is not a second
    // transcription of the six criteria. The repository listing proves those registrations are real.
    expect(t6AcceptanceTitles).toHaveLength(6);
    const repositoryListed = await titleListing();
    for (const title of t6AcceptanceTitles) {
      expect(repositoryListed.filter((entry) => runnerVisibleName(entry.name) === title)).toHaveLength(1);
    }

    const split = Math.ceil(t6AcceptanceTitles.length / 2);
    const fixture = writeMultiProjectFixture({
      suite: t6AcceptanceTitles.slice(0, split),
      outside: t6AcceptanceTitles.slice(split),
    });
    try {
      const listed = await listProjects(fixture.root, fixture.config);
      expect(new Set(listed.map((entry) => entry.projectName))).toEqual(new Set(["suite", "outside"]));
      const collected = new Map(t6AcceptanceTitles.map((title) => [
        title,
        listed.filter((entry) => runnerVisibleName(entry.name) === title),
      ]));
      expect([...collected.values()].every((matches) => matches.length === 1)).toBe(true);

      const command = projectTestCommand(fixture.root, fixture.config);
      const before = new Map<string, Awaited<ReturnType<typeof runAcceptanceGateWithCommand>>>();
      for (const title of t6AcceptanceTitles) {
        before.set(title, await runAcceptanceGateWithCommand(fixture.root, title, command));
      }
      expect(before.size).toBe(t6AcceptanceTitles.length);
      expect([...before.values()].every((result) => result.pass)).toBe(true);

      const mutated = t6AcceptanceTitles[0]!;
      writePath(fixture.fileByTitle.get(mutated)!, fixtureSource(`${mutated} suffix`));
      const relisted = await listProjects(fixture.root, fixture.config);
      expect(relisted.filter((entry) => runnerVisibleName(entry.name) === mutated)).toHaveLength(0);
      expect(relisted.filter((entry) => runnerVisibleName(entry.name) === `${mutated} suffix`)).toHaveLength(1);

      const after = new Map<string, Awaited<ReturnType<typeof runAcceptanceGateWithCommand>>>();
      for (const title of t6AcceptanceTitles) {
        after.set(title, await runAcceptanceGateWithCommand(fixture.root, title, command));
      }
      expect([...after].filter(([, result]) => !result.pass).map(([title]) => title)).toEqual([mutated]);
      expect(after.get(mutated)?.details).toMatch(/no test of that title passed/);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  },
  600_000,
);

t6AcceptanceTest(
  `runAcceptanceGate records pass for exact full names "test: [a+b]?" and "test: plain", and failure for those same names with a trailing suffix; varying metacharacters and equality together makes unanchored filtering and broken escaping both fail`,
  async () => {
    const criteria = ["test: [a+b]?", "test: plain"];
    const cases = criteria.flatMap((criterion) => [
      { criterion, fixture: writeFixture(criterion), expected: true },
      { criterion, fixture: writeFixture(`${criterion} suffix`), expected: false },
    ]);
    try {
      const results = [];
      for (const entry of cases) {
        const listed = await listFixture(entry.fixture.root, entry.fixture.file);
        expect(listed).toHaveLength(1);
        results.push(await runAcceptanceGate(entry.fixture.root, entry.fixture.file, entry.criterion));
      }
      expect(results.map((result) => result.pass)).toEqual(cases.map((entry) => entry.expected));
    } finally {
      for (const { fixture } of cases) rmSync(fixture.root, { recursive: true, force: true });
    }
  },
  240_000,
);

t6AcceptanceTest(
  `runAcceptanceGate uses Vitest's listed full name for fixtures at one and two describe levels; the exact space-joined criterion and the verbatim leaf title both pass through describe prefixes, while an enclosing describe title alone still matches zero tests`,
  async () => {
    const fixtures = [writeFixture("inner", ["outer"]), writeFixture("inner", ["outer", "middle"])];
    try {
      for (const { root, file } of fixtures) {
        const listed = await listFixture(root, file);
        expect(listed).toHaveLength(1);
        const fullName = runnerVisibleName(listed[0]!.name);
        expect(fullName).not.toBe("inner");

        const exact = await runAcceptanceGate(root, file, fullName);
        // OBS-511: the verbatim leaf title is the criterion contract — describe nesting no longer hides it.
        const leafOnly = await runAcceptanceGate(root, file, "inner");
        // A describe title is never a criterion: nothing in the full name ENDS with it.
        const describeOnly = await runAcceptanceGate(root, file, "outer");
        expect(exact.pass).toBe(true);
        expect(leafOnly.pass).toBe(true);
        expect(describeOnly.pass).toBe(false);
        expect(describeOnly.details).toMatch(/no test of that title passed/);
      }
    } finally {
      for (const { root } of fixtures) rmSync(root, { recursive: true, force: true });
    }
  },
  240_000,
);

// OBS-62: escape regex metachars in -t filters so verbatim-titled tests match; zero-match stays fail-closed.
describe("OBS-62 — test oracle regex escaping", () => {
  const metacharCriterion = "init points at existing specs when specs/*.spec.md already exist";
  const metacharZeroMatch = "no test named specs/*.spec.md [unique-zm]";

  test("a criterion containing regex metachars matches its verbatim titled test", async () => {
    const r = await acceptanceGate(
      oracleTask(metacharCriterion),
      repoRoot, base, { adapter: noCall(), model: "fake-1" }, undefined, { testCmd: withPrivateRunReport(oneFileCmd) },
    );
    expect(r.pass).toBe(true);
    expect(r.details).toContain(metacharCriterion);
  }, 60_000);

  test("a criterion containing regex metachars that matches no test still fails closed", async () => {
    const r = await acceptanceGate(
      oracleTask(metacharZeroMatch),
      repoRoot, base, { adapter: noCall(), model: "fake-1" }, undefined, { testCmd: withPrivateRunReport(oneFileCmd) },
    );
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/no test of that title passed/);
    expect(r.details).toContain(metacharZeroMatch);
  }, 60_000);

  test("testFiltered regex-escapes metachars in the -t pattern", () => {
    const cmd = testFiltered("npm test", metacharCriterion);
    expect(cmd).toContain(String.raw`specs/\*\.spec\.md`);
  });
});
