import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { readTestReport } from "../src/gates/test-manifest.js";
import { TEST_REPORTER_SOURCE } from "../src/gates/test-reporter.js";
import { makeTestTempDir } from "./helpers/tmprepo.js";
import { ownedFailures, runOwned } from "./helpers/owned-process.js";

const repoRoot = join(import.meta.dirname, "..");
const codebaseDocs = join(repoRoot, "docs", "codebase");
const mutationChild = process.env.TICKMARKR_DOCS_TRUTH_MUTATION_CHILD === "1";
const vitestBin = join(repoRoot, "node_modules", "vitest", "vitest.mjs");

const COUNT_INDEPENDENCE_CRITERION = "test: a `*.test.ts` file added to every directory the guide publishes a count for, and one removed from another, leaves both the documentation-truth suite and the release-docs suite green, proven member by member over the closed set of those directories read from the guide and the tree at run time rather than listed in the test, each suite re-run against the perturbed tree in a child process";
const RETAINED_CONTRACTS_CRITERION = "test: every retained assertion still FAILS when the thing it guards is broken, proven member by member over the closed set of retained contracts — a cited file that does not exist, a removed authoring-law clause, and a coverage threshold that diverges from `vitest.config.ts` — each broken in a scratch copy and each producing a failure that names what it guarded";
const COVERAGE_THRESHOLDS_TITLE = "test: every coverage threshold published in the testing guide matches vitest.config.ts";

// All files cited in TESTING and CLI-DESIGN docs. These must exist in the tree.
const TESTING_CITED_FILES = [
  // TESTING.md citations
  "vitest.config.ts",
  "src/adapters/fake.ts",
  "src/gates/baseline.ts",
  "src/run/daemon.ts",
  "tests/adapters/fake.test.ts",
  "tests/adapters/prompt.test.ts",
  "tests/adapters/real-adapters.test.ts",
  "tests/compile/gsd.test.ts",
  "tests/compile/prd.test.ts",
  "tests/compile/speckit.test.ts",
  "tests/config/config.test.ts",
  "tests/drivers/herdr.test.ts",
  "tests/drivers/subprocess.test.ts",
  "tests/e2e/real-cli.test.ts",
  "tests/gates/baseline.test.ts",
  "tests/gates/acceptance.test.ts",
  "tests/gates/evidence-scope.test.ts",
  "tests/gates/review.test.ts",
  "tests/gates/via-driver.test.ts",
  "tests/graph/graph.test.ts",
  "tests/graph/schema.test.ts",
  "tests/helpers/tmprepo.ts",
  "tests/route/router.test.ts",
  "tests/run/consult.test.ts",
  "tests/run/daemon.test.ts",
  "tests/run/daemon-interactive.test.ts",
  "tests/run/git.test.ts",
  "tests/run/journal.test.ts",
  "tests/run/merge.test.ts",
  "tests/smoke.test.ts",
  "package.json",
];

const DESIGN_CITED_FILES = [
  // CLI-DESIGN.md citations
  "src/brand.ts",
];

/**
 * Clauses the v1.80 amendment (OBS-164) added to the AUTHORING LAW in TESTING.md.
 * Removing the law from the guide fails every test that reads this map.
 */
const AMENDED_LAW_CLAUSES = {
  productionRenderPath: /captured through the production render path/i,
  equivalenceAsserted: /equivalence to that path asserted, not assumed/i,
  equivalencePrimary: /Equivalence is the primary oracle/i,
  provenanceInsufficient: /Provenance and stability together are insufficient/i,
  regenerationCircular: /compares a capture against itself and therefore proves nothing/i,
  positiveForm: /State positively what only the production tree can produce/i,
  namedStructure: /bordered panel enclosing its own content across more than one row/i,
  incident: /OBS-164/,
  whyWordingFailed: /put the whole burden on the word \*\*real\*\*, which no test can enforce/i,
} as const;

type CoverageThreshold = { key: string; values: string; raw: string };

function coverageThresholds(source: string): CoverageThreshold[] {
  const block = source.match(/thresholds:\s*\{([\s\S]*?)\n\s*\},/)?.[1] ?? "";
  return [...block.matchAll(/^\s*("([^"]+)":\s*\{\s*([^}\n]+)\s*\})/gm)].map((match) => ({
    key: match[2],
    values: match[3].replace(/\s+/g, " ").trim(),
    raw: match[1],
  }));
}

function publishedTestDirs(testing: string): string[] {
  return [...testing.matchAll(/([a-z]+)\/ +(\d+) \*\.test\.ts files?/g)].map((match) => match[1]);
}

function makeScratchRepo(prefix: string): string {
  const scratch = mkdtempSync(join(tmpdir(), prefix));
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  for (const relativePath of tracked) {
    const destination = join(scratch, relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(repoRoot, relativePath), destination);
  }
  symlinkSync(realpathSync(join(repoRoot, "node_modules")), join(scratch, "node_modules"), "dir");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: scratch });
  execFileSync("git", ["add", "-A"], { cwd: scratch });
  execFileSync(
    "git",
    ["-c", "user.name=docs-truth-test", "-c", "user.email=docs-truth@test.invalid", "commit", "-q", "--no-gpg-sign", "-m", "scratch"],
    { cwd: scratch }
  );
  return scratch;
}

const COUNT_SUITES = ["tests/docs-truth-testing.test.ts", "tests/repo/release-docs.test.ts"] as const;
const COUNT_INPUT_ENV = "TICKMARKR_DOCS_TRUTH_COUNTS";
const countTestFiles = (root: string, dir: string) =>
  readdirSync(join(root, "tests", dir)).filter((file) => file.endsWith(".test.ts"));

async function runScratchTests(scratch: string, counts: Record<string, number>) {
  const nonce = randomUUID();
  const dir = makeTestTempDir("docs-truth-child-");
  const reportPath = join(dir, `report-${nonce}.json`);
  const reporter = join(dir, "reporter.mjs");
  writeFileSync(reporter, TEST_REPORTER_SOURCE);
  const args = [vitestBin, "run", "--configLoader", "runner", ...COUNT_SUITES,
    "--reporter=default", `--reporter=${reporter}`, `--outputFile=${reportPath}`];
  // The async owned run lets the worker answer birpc while the runner is active, and reaps its forks.
  const run = await runOwned(process.execPath, args, {
    cwd: scratch,
    ms: 120_000,
    env: {
      ...process.env,
      FORCE_COLOR: "0",
      NO_COLOR: "1",
      TICKMARKR_DOCS_TRUTH_MUTATION_CHILD: "1",
      [COUNT_INPUT_ENV]: JSON.stringify(counts),
      TICKMARKR_CI_RECORD: undefined,
      TICKMARKR_CI_COVERAGE_BLOB: undefined,
      TICKMARKR_TEST_NONCE: nonce,
      TICKMARKR_TEST_REPORT: reportPath,
      VITEST_MAX_FORKS: "1",
    },
  });
  expect(ownedFailures(run, "docs-truth child")).toEqual([]);
  return { nonce, reportPath, report: readTestReport(reportPath), run };
}

function assertCitedFiles(root: string): void {
  const allCited = [...TESTING_CITED_FILES, ...DESIGN_CITED_FILES];
  const missing: string[] = [];
  for (const file of allCited) {
    if (!existsSync(join(root, file))) {
      missing.push(file);
    }
  }
  expect(missing, `missing cited files: ${missing.join(", ")}`).toStrictEqual([]);
}

function assertCoverageThresholds(root: string): void {
  const testing = readFileSync(join(root, "docs/codebase/TESTING.md"), "utf8");
  const vitest = readFileSync(join(root, "vitest.config.ts"), "utf8");
  const documented = coverageThresholds(testing);
  const configured = coverageThresholds(vitest);

  expect(configured.length, "vitest.config.ts coverage threshold set is empty").toBeGreaterThan(0);
  expect(
    documented.map(({ key }) => key),
    "coverage threshold keys published in TESTING.md"
  ).toStrictEqual(configured.map(({ key }) => key));
  for (const threshold of configured) {
    expect(
      documented.find(({ key }) => key === threshold.key)?.values,
      `coverage threshold ${threshold.key}`
    ).toBe(threshold.values);
  }
}

function assertAuthoringLaw(root: string): void {
  const testing = readFileSync(join(root, "docs/codebase/TESTING.md"), "utf8");
  // the law is one block, not two competing statements
  expect(testing.match(/\*\*AUTHORING LAW/g)?.length).toBe(1);
  const law = testing.slice(testing.indexOf("**AUTHORING LAW"), testing.indexOf("**Static file fixtures**"));
  expect(law).not.toBe("");
  for (const [name, clause] of Object.entries(AMENDED_LAW_CLAUSES)) {
    expect(clause.test(law), `AUTHORING LAW lost its ${name} clause`).toBe(true);
  }
}

/** Parse vitest.config.ts coverage.include globs → top-level src/ directory names. */
function gatedSrcDirsFromVitestConfig(vitestSource: string): string[] {
  const coverageBlock = vitestSource.match(/coverage:\s*\{([\s\S]*?)\n\s*\},/)?.[1] ?? "";
  const includeBlock = coverageBlock.match(/include:\s*\[([\s\S]*?)\],/)?.[1] ?? "";
  return [...includeBlock.matchAll(/"src\/([^/]+)\/\*\*"/g)].map((m) => m[1]).sort();
}

describe.skipIf(!existsSync(codebaseDocs))("docs-truth-testing", () => {
  test.runIf(mutationChild)("the count-independence child sees every perturbed member on disk", () => {
    const expected = JSON.parse(process.env[COUNT_INPUT_ENV]!);
    const dirs = publishedTestDirs(readFileSync(join(codebaseDocs, "TESTING.md"), "utf8"));
    const actual = Object.fromEntries(dirs.map((dir) => [dir, countTestFiles(repoRoot, dir).length]));
    expect(actual).toEqual(expected);
  });

  test("test: every source file cited on the testing and cli design pages exists in the tree", () => {
    assertCitedFiles(repoRoot);
  });

  test("test: the testing and cli design pages carry no stopgap banner", () => {
    for (const file of ["TESTING.md", "CLI-DESIGN.md"]) {
      const path = join(codebaseDocs, file);
      const content = readFileSync(path, "utf8");
      expect(content).not.toMatch(/^> \*\*STOPGAP:/, `${file} should not carry stopgap banner`);
    }
  });

  test("test: every claim the guide already made that the documentation-truth check verifies continues to hold", () => {
    const testingPath = join(codebaseDocs, "TESTING.md");
    const vitestPath = join(repoRoot, "vitest.config.ts");
    const pkgPath = join(repoRoot, "package.json");
    const testing = readFileSync(testingPath, "utf8");
    const vitest = readFileSync(vitestPath, "utf8");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));

    // npm scripts must match package.json
    expect(testing).toContain("npm test");
    expect(testing).toContain("npm run test:coverage");
    expect(testing).toContain("npm run e2e");
    expect(pkg.scripts.test).toBe("vitest run");
    expect(pkg.scripts["test:coverage"]).toBe("vitest run --coverage");
    expect(pkg.scripts.e2e).toBe("TICKMARKR_E2E=1 vitest run tests/e2e --testTimeout 900000");

    // vitest config contract
    expect(testing).toContain("vitest.config.ts");
    expect(vitest).toContain('include: ["tests/**/*.test.ts"]');
    expect(vitest).toContain('setupFiles: ["tests/setup.ts"]');
    expect(testing).toContain("tests/setup.ts");
    expect(testing).toContain("setupFiles");

    // coverage thresholds match vitest.config.ts
    expect(testing).toContain('"src/{graph,route,gates,run}/**": { lines: 80, functions: 80, branches: 70 }');
    expect(vitest).toContain('"src/{graph,route,gates,run}/**": { lines: 80, functions: 80, branches: 70 }');

    // coverage include count derived from vitest.config.ts — plan/ and report/ are un-gated exceptions
    const gatedDirs = gatedSrcDirsFromVitestConfig(vitest);
    expect(gatedDirs.length).toBeGreaterThan(0);
    const countLabels = [String(gatedDirs.length), ...(gatedDirs.length === 9 ? ["nine"] : [])];
    expect(countLabels.some((n) => testing.includes(`gates ${n} of them`))).toBe(true);
    for (const dir of gatedDirs) {
      expect(testing).toContain(dir);
    }
    expect(testing).toContain("src/plan/");
    expect(testing).toContain("src/report/");
    expect(testing).toMatch(/not in the coverage include/i);
    expect(testing).not.toMatch(/All nine `src\/` directories are coverage-gated/);
    expect(testing).not.toMatch(/Every `src\/` change is coverage-gated independently/);

    // must not carry disproven blanket denials
    expect(testing).not.toMatch(/zero occurrences of `vi\.fn`/);
    expect(testing).not.toMatch(/No `beforeEach`\/`afterEach`\/`beforeAll`\/`afterAll` anywhere/);
    expect(testing).not.toMatch(/the only non-`\*\.test\.ts` file under `tests\/`/);

    // must acknowledge actual vi.* and hook usage where it exists
    expect(testing).toMatch(/vi\.(fn|mock|spyOn)/);
    expect(testing).toMatch(/beforeEach|afterEach/);

    // stable structure landmarks are present; volatile per-directory file counts are descriptive only
    expect(testing).toContain("brand.test.ts");
    expect(testing).toContain("smoke.test.ts");

    // non-test.ts infrastructure files documented
    expect(testing).toContain("setup.ts");
    expect(testing).toContain("tmprepo.ts");
    expect(testing).toContain("codex-mcp-spinner/capture.ts");
    for (const infra of ["tests/setup.ts", "tests/helpers/tmprepo.ts", "tests/fixtures/codex-mcp-spinner/capture.ts"]) {
      expect(existsSync(join(repoRoot, infra))).toBe(true);
    }

    // test types section present
    expect(testing).toContain("Unit tests");
    expect(testing).toContain("Integration tests");
    expect(testing).toContain("E2E tests");
  });

  test(COVERAGE_THRESHOLDS_TITLE, () => {
    assertCoverageThresholds(repoRoot);
  });

  test("test: the shipped testing guide states that a fixture standing in for the product's own rendered surface must be captured through the production render path and that equivalence with it is asserted, not assumed", () => {
    const testing = readFileSync(join(codebaseDocs, "TESTING.md"), "utf8");
    expect(testing).toMatch(/a fixture standing in for the product's \*own\* rendered surface/i);
    expect(testing).toMatch(AMENDED_LAW_CLAUSES.productionRenderPath);
    expect(testing).toMatch(AMENDED_LAW_CLAUSES.equivalenceAsserted);
    expect(testing).toMatch(AMENDED_LAW_CLAUSES.equivalencePrimary);
    // the requirement is byte identity against the production path, not a structural import check
    expect(testing).toMatch(/identical to the production path's bytes for the same data at the same dimensions/i);
    expect(testing).toMatch(/\*imports\* the product's components is structural/i);
  });

  test("test: the guide states that provenance and stability together are insufficient, and that a regeneration check comparing a capture against itself proves nothing", () => {
    const testing = readFileSync(join(codebaseDocs, "TESTING.md"), "utf8");
    expect(testing).toMatch(AMENDED_LAW_CLAUSES.provenanceInsufficient);
    expect(testing).toMatch(AMENDED_LAW_CLAUSES.regenerationCircular);
    expect(testing).toMatch(/both true of a second renderer built for capture/i);
  });

  test("test: the guide requires the positive form, naming at least one structure only the production tree can produce, rather than only forbidding hand-authoring", () => {
    const testing = readFileSync(join(codebaseDocs, "TESTING.md"), "utf8");
    expect(testing).toMatch(AMENDED_LAW_CLAUSES.positiveForm);
    expect(testing).toMatch(/rather than only forbidding hand-authoring/i);
    const namedStructures = [
      AMENDED_LAW_CLAUSES.namedStructure,
      /stat tile whose value and whose series both sit inside the tile's own border/i,
      /journal rows inside a border rather than as bare lines/i,
    ];
    expect(namedStructures.filter((s) => s.test(testing)).length).toBeGreaterThanOrEqual(1);
    // and it says why naming one works: a flat-line renderer cannot produce it
    expect(testing).toMatch(/A flat-line renderer cannot counterfeit those/i);
  });

  test("test: the guide records the incident that motivated the amendment, so a future reader learns why the earlier wording failed rather than only what replaced it", () => {
    const testing = readFileSync(join(codebaseDocs, "TESTING.md"), "utf8");
    expect(testing).toMatch(AMENDED_LAW_CLAUSES.incident);
    // the incident, not just the rule: what the corpus depicted and how the gates passed
    expect(testing).toMatch(/golden corpus/i);
    expect(testing).toMatch(/used zero times/i);
    expect(testing).toMatch(/Every gate passed honestly/i);
    // and why the earlier wording failed, not only what replaced it
    expect(testing).toMatch(/captured verbatim from the real surface/i);
    expect(testing).toMatch(AMENDED_LAW_CLAUSES.whyWordingFailed);
    expect(testing).toMatch(/it was never violated/i);
  });

  test("test: the documentation-truth check asserts the amended law's presence, so removing it fails a test rather than passing a review", () => {
    assertAuthoringLaw(repoRoot);
  });

  test("test: the cli design page does not contradict the brand module design contract", () => {
    const designPath = join(codebaseDocs, "CLI-DESIGN.md");
    const brandPath = join(repoRoot, "src/brand.ts");
    const design = readFileSync(designPath, "utf8");
    const brand = readFileSync(brandPath, "utf8");

    // Verify src/brand.ts is mentioned
    expect(design).toContain("src/brand.ts");

    // Verify tokens section and all token names
    expect(design).toContain("`brand`");
    expect(design).toContain("`ok`");
    expect(design).toContain("`fail`");
    expect(design).toContain("`warn`");
    expect(design).toContain("`dim`");
    expect(design).toContain("`bold`");

    // Verify glyphs section and all glyph names
    expect(design).toContain("`pointer`");
    expect(design).toContain("`toggleActive`");
    expect(design).toContain("`toggleInactive`");
    expect(design).toContain("`pass`");
    expect(design).toContain("`fail`");
    expect(design).toContain("`attention`");
    expect(design).toContain("`neutral`");

    // Verify helpers are documented
    expect(design).toContain("`toggleActive()`");
    expect(design).toContain("`toggleInactive()`");
    expect(design).toContain("`title`");
    expect(design).toContain("`legend`");
    expect(design).toContain("`rule`");
    expect(design).toContain("`kvRow`");
    expect(design).toContain("`statusRow`");

    // Verify design mandates are documented
    expect(design).toMatch(/brand\s+tickmark/i);
    expect(design).toMatch(/dim circle/i);
    expect(design).toMatch(/Bracket toggle glyphs .* forbidden/i);
    expect(design).toMatch(/glyph-first/i);
    expect(design).toMatch(/Color is meaning, never decoration/i);
    expect(design).toMatch(/never the only signal/i);

    // Verify brand.ts exports these
    expect(brand).toContain("export const TOKENS");
    expect(brand).toContain("export const GLYPHS");
    expect(brand).toContain("export const toggleActive");
    expect(brand).toContain("export const toggleInactive");
    expect(brand).toContain("export const title");
    expect(brand).toContain("export const legend");
    expect(brand).toContain("export const rule");
    expect(brand).toContain("export const kvRow");
    expect(brand).toContain("export const statusRow");

    // BRAND_RAMP anchor matches source
    expect(design).toContain("[84, 78, 41, 35]");
    expect(brand).toContain("BRAND_RAMP");
    expect(brand).toMatch(/\[84,\s*78,\s*41,\s*35\]/);
  });

  let countIndependence: ReturnType<typeof proveCountIndependence> | undefined;
  async function proveCountIndependence() {
    const scratch = makeScratchRepo("tickmarkr-count-independence-");
    try {
      const testing = readFileSync(join(scratch, "docs/codebase/TESTING.md"), "utf8");
      const dirs = publishedTestDirs(testing);
      expect(dirs.length, "TESTING.md published test-directory count set is empty").toBeGreaterThan(1);
      expect(new Set(dirs).size, "TESTING.md publishes a directory count more than once").toBe(dirs.length);
      for (const dir of dirs) {
        expect(existsSync(join(scratch, "tests", dir)), `published test directory tests/${dir}`).toBe(true);
      }

      const cited = new Set([...TESTING_CITED_FILES, ...DESIGN_CITED_FILES]);
      const testFiles = (dir: string) => countTestFiles(scratch, dir);
      const base = new Map(dirs.map((dir) => [dir, testFiles(dir).length]));
      // Queue row 102, D-1626: two children, each moving EVERY member by a DISTINCT delta — member i gains i + 1
      // probes in the first, 2(n − i) in the second, which also removes one uncited test file from every member
      // that has one. A uniform shift would hide a cross-wired count (one member read against another's).
      const children = [
        dirs.map((dir, index) => ({ dir, added: index + 1, removed: [] as string[] })),
        dirs.map((dir, index) => ({
          dir,
          added: 2 * (dirs.length - index),
          removed: testFiles(dir).map((file) => `tests/${dir}/${file}`).filter((file) => !cited.has(file)).slice(0, 1),
        })),
      ];
      expect(children[1]!.filter(({ removed }) => removed.length > 0).length, "members holding a removable test file")
        .toBeGreaterThanOrEqual(2); // so every member's addition has a removal from another member beside it
      const evidence = [];
      for (const [child, members] of children.entries()) {
        const addedPaths: string[] = [];
        const removedSources = new Map<string, string>();
        try {
          for (const { dir, added, removed } of members) {
            for (let probe = 0; probe < added; probe++) {
              const addedPath = join(scratch, "tests", dir, `zz-doc-truth-count-probe-${probe}.test.ts`);
              writeFileSync(addedPath, 'import { test } from "vitest";\ntest.skip("temporary test-count perturbation probe", () => {});\n');
              addedPaths.push(addedPath);
            }
            for (const file of removed) {
              removedSources.set(file, readFileSync(join(scratch, file), "utf8"));
              unlinkSync(join(scratch, file));
            }
          }
          const deltas = members.map(({ dir, added, removed }) => ({ dir, delta: added - removed.length }));
          expect(new Set(deltas.map(({ delta }) => delta)).size, `child ${child + 1}: every member moves by its own delta`)
            .toBe(deltas.length);
          const counts = Object.fromEntries(deltas.map(({ dir, delta }) => [dir, base.get(dir)! + delta]));
          for (const { dir, delta } of deltas) {
            expect(testFiles(dir).length, `child ${child + 1}: tests/${dir} moved by ${delta}`).toBe(counts[dir]);
          }
          const { run, report, nonce, reportPath } = await runScratchTests(scratch, counts);
          const moved = deltas.map(({ dir, delta }) => `tests/${dir} ${delta > 0 ? "+" : ""}${delta}`).join(", ");
          expect(run.exitCode, `count perturbation child ${child + 1} (${moved})\n${run.out}\n${run.err}`).toBe(0);
          expect(report).toMatchObject({ nonce, certificate: { exitCode: 0, errors: 0 } });
          expect(report?.requested.toSorted()).toEqual(COUNT_SUITES);
          for (const suite of COUNT_SUITES) {
            expect(report?.started[suite]).toBeGreaterThan(0);
            expect(report?.completed[suite]).toMatchObject({ status: "passed", tests: { failed: 0 } });
            expect(report?.completed[suite]?.tests?.passed).toBeGreaterThan(0);
          }
          evidence.push({ dirs: deltas.map(({ dir }) => dir), pid: run.pid, nonce, reportPath });
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        } finally {
          for (const addedPath of addedPaths) rmSync(addedPath, { force: true });
          for (const [file, source] of removedSources) writeFileSync(join(scratch, file), source);
        }
      }
      return evidence;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  test.skipIf(mutationChild)(COUNT_INDEPENDENCE_CRITERION, async () => {
    await (countIndependence ??= proveCountIndependence());
  });

  test.skipIf(mutationChild)("test: the docs-truth count-independence check still reruns each perturbed member in a child process", async () => {
    const evidence = await (countIndependence ??= proveCountIndependence());
    const members = publishedTestDirs(readFileSync(join(codebaseDocs, "TESTING.md"), "utf8"));
    expect(evidence.map(({ dirs }) => dirs)).toEqual([members, members]);
    for (const { pid } of evidence) {
      expect(pid).toBeGreaterThan(0);
      expect(pid).not.toBe(process.pid);
    }
    expect(new Set(evidence.map(({ nonce }) => nonce)).size).toBe(2);
    expect(new Set(evidence.map(({ reportPath }) => reportPath)).size).toBe(2);
  });

  test.skipIf(mutationChild)(RETAINED_CONTRACTS_CRITERION, () => {
    const scratch = makeTestTempDir("retained-contracts-");

    try {
      for (const file of new Set([...TESTING_CITED_FILES, ...DESIGN_CITED_FILES, "docs/codebase/TESTING.md"])) {
        const destination = join(scratch, file);
        mkdirSync(dirname(destination), { recursive: true });
        copyFileSync(join(repoRoot, file), destination);
      }
      // These are the exact named guards. Each reads the scratch tree at assertion time.
      assertCitedFiles(scratch);
      assertAuthoringLaw(scratch);
      assertCoverageThresholds(scratch);
      for (const citedFile of [...TESTING_CITED_FILES, ...DESIGN_CITED_FILES]) {
        const path = join(scratch, citedFile);
        const source = readFileSync(path);
        try {
          unlinkSync(path);
          expect(() => assertCitedFiles(scratch)).toThrow(`missing cited files: ${citedFile}`);
        } finally {
          writeFileSync(path, source);
        }
      }

      const testingPath = join(scratch, "docs/codebase/TESTING.md");
      const testing = readFileSync(testingPath, "utf8");
      for (const [name, clause] of Object.entries(AMENDED_LAW_CLAUSES)) {
        const match = clause.exec(testing);
        expect(match, `AUTHORING LAW clause ${name} was not found for mutation`).toBeTruthy();
        const index = match!.index;
        try {
          writeFileSync(testingPath, testing.slice(0, index) + testing.slice(index + match![0].length));
          expect(() => assertAuthoringLaw(scratch)).toThrow(`AUTHORING LAW lost its ${name} clause`);
        } finally {
          writeFileSync(testingPath, testing);
        }
      }

      const thresholds = coverageThresholds(testing);
      expect(thresholds.length, "TESTING.md coverage threshold set is empty").toBeGreaterThan(0);
      for (const threshold of thresholds) {
        const mutated = threshold.raw.replace(/\d+/, (value) => String(Number(value) + 1));
        try {
          writeFileSync(testingPath, testing.replace(threshold.raw, mutated));
          expect(() => assertCoverageThresholds(scratch)).toThrow(`coverage threshold ${threshold.key}`);
        } finally {
          writeFileSync(testingPath, testing);
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

test("test: the documented host probe stays production's default latency sample and the suite's recorded reference is installed only by the test setup, before each test and restored after it", () => {
  // SCOPE-2290 A4 re-pin: the section above documents the REAL probe; this file reads source text, not the host, so it
  // opts out of the seam, and pins that the seam cannot reach production or outlive one test.
  const source = readFileSync(join(repoRoot, "src/run/host-health.ts"), "utf8");
  expect(source).toContain("let sample = execLatency;");
  expect(source).toContain("export const resetHostLatencySampleForTests = (): void => { sample = execLatency; };");
  // No shipped module installs a sample: the seam's only production reference is its own definition.
  const shipped = execFileSync("git", ["grep", "-l", "setHostLatencySampleForTests", "--", "src", "skills"], { cwd: repoRoot, encoding: "utf8" });
  expect(shipped.trim().split("\n")).toEqual(["src/run/host-health.ts"]);
  const setup = readFileSync(join(repoRoot, "tests/setup.ts"), "utf8");
  const install = setup.indexOf("setHostLatencySampleForTests(async () => RECORDED_EXEC_LATENCY_MS)");
  const restore = setup.indexOf("resetHostLatencySampleForTests()");
  expect(install).toBeGreaterThan(setup.lastIndexOf("beforeEach(", install));
  expect(setup.lastIndexOf("beforeEach(", install)).toBeGreaterThan(-1);
  expect(setup.lastIndexOf("afterEach(", restore)).toBeGreaterThan(install);
});

test("docs/codebase/TESTING.md's changed host-health section precisely documents the implemented latency-admission protocol including its measurement bounds.", () => {
  const guide = readFileSync(join(codebaseDocs, "TESTING.md"), "utf8").split("**Host-health admission (OBS-1160):**")[1]?.split("**Regression tests")[0];
  expect(guide, "host-health admission section").toBeTruthy();
  const source = readFileSync(join(repoRoot, "src/run/host-health.ts"), "utf8");
  const daemon = readFileSync(join(repoRoot, "src/run/daemon.ts"), "utf8");
  const slack = readFileSync(join(repoRoot, "src/gates/test-manifest.ts"), "utf8");
  const constant = (text: string, name: string) => Number(text.match(new RegExp(`export const ${name} = ([\\d_]+)`))?.[1].replaceAll("_", ""));
  expect(constant(source, "HOST_PROBE_SAMPLES")).toBe(3);
  expect(constant(source, "HOST_PROBE_SAMPLE_MS")).toBe(1_000);
  expect(constant(source, "HOST_LATENCY_FLOOR_MS")).toBe(50);
  expect(constant(slack, "FILE_HANG_SLACK")).toBe(3);
  expect(constant(daemon, "SUITE_WAIT_CEILING_MS")).toBe(600_000);
  expect(constant(daemon, "SUITE_POLL_MS")).toBe(250);
  for (const clause of ["three sequential", "1,000 ms timeout", "3,000 ms budget", "max(50 ms, 3.0 × reference median)",
    "600,000 ms", "250 ms", "at least 3,000 ms remains", "latest complete observation", "NODE_OPTIONS", "SIGKILL", "await close",
    "host-reference", "host-observation", "host-degraded", "host-reference-reset", "referenceMs", "medianMs", "zero live suites at every poll",
    "entire admission deadline", "unreadable host parks infra", "conservative-cap fallback", "Legacy journals"]) {
    expect(guide, `host-health documentation lost ${clause}`).toContain(clause);
  }
});
