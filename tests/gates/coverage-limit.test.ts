import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { captureBaseline, compareToBaseline } from "../../src/gates/baseline.js";
import { failedTeardown, limitOf, missedLimits, onlyMissedLimits } from "../../src/gates/coverage-limit.js";
import { makeRepo } from "../helpers/tmprepo.js";

test("a missed limit on coverage is known in the words of Vitest, nyc and Jest, without what was measured", () => {
  for (const [line, limit] of [
    ["ERROR: Coverage for lines (33.33%) does not meet global threshold (90%)", "Coverage for lines does not meet global threshold (90%)"],
    ["ERROR: Coverage for branches (50%) does not meet \"src/**.ts\" threshold (90%) for src/a.ts", "Coverage for branches does not meet \"src/**.ts\" threshold (90%) for src/a.ts"],
    ["ERROR: Coverage for lines (50%) does not meet threshold (90%) for /p/a.js", "Coverage for lines does not meet threshold (90%) for /p/a.js"],
    ["ERROR: Uncovered lines (12) exceed global threshold (10)", "Uncovered lines exceed global threshold (10)"],
    ["Jest: \"global\" coverage threshold for lines (90%) not met: 33.33%", "\"global\" coverage threshold for lines (90%) not met"],
    ["Jest: Uncovered count for lines (12) exceeds global threshold (10)", "Uncovered count for lines exceeds global threshold (10)"],
    ["web:test: ERROR: Coverage for lines (50%) does not meet global threshold (85%)", "web:test: Coverage for lines does not meet global threshold (85%)"],
    ["packages/web test: ERROR: Coverage for lines (50%) does not meet global threshold (85%)", "packages/web test: Coverage for lines does not meet global threshold (85%)"],
  ] as const) {
    expect(limitOf(line)).toBe(limit);
    expect(missedLimits(`all well\n\x1b[31m${line}\x1b[39m\n${line}\n`)).toEqual([line]);
  }
  // What a test prints is indented, or stands in its own block.
  expect(missedLimits("    ERROR: Coverage for lines (1%) does not meet global threshold (90%)\nCoverage for lines is fine\n")).toEqual([]);
});

test("a missed limit explains the exit of Vitest only where no other error follows it", () => {
  const limit = "Error: printed by a test\nERROR: Coverage for lines (50%) does not meet global threshold (85%)\n";
  expect(onlyMissedLimits(0, 1, limit + "npm error code 1\n")).toBe(true);
  for (const after of ["error during close TypeError: teardown failed\n", "\n\u23af\u23af\u23af Startup Error \u23af\u23af\u23af\nTypeError: teardown failed\n    at close\n"]) {
    expect(onlyMissedLimits(0, 1, limit + after), after).toBe(false);
    expect(failedTeardown(limit + after)).toBe("TypeError: teardown failed");
  }
  expect(failedTeardown(limit)).toBeUndefined();
  expect(onlyMissedLimits(0, 1, limit + "Error: cleanup failed\n    at teardown\n")).toBe(false); // its handler set the exit itself
  for (const thrown of ["Error [ERR_SERVER_NOT_RUNNING]: Server is not running.", "[DOMException [AbortError]: This operation was aborted]", "Error", "AssertionError [ERR_ASSERTION]: x", "Uncaught TypeError: x", "CleanupFailure: disconnect\n    at cleanup (file:///p/teardown.js:8:3)"]) {
    expect(onlyMissedLimits(0, 1, `${limit}${thrown}\n`), thrown).toBe(false);
  }
  expect(onlyMissedLimits(0, 1, limit + "(node:42) DeprecationWarning: old cleanup\n    at cleanup (file:///p/teardown.js:8:3)\nnpm error Lifecycle script `test` failed with error:\nerror Command failed with exit code 1.\n ELIFECYCLE  Test failed.\n")).toBe(true);
  expect(onlyMissedLimits(1, 1, limit)).toBe(false);
  expect(onlyMissedLimits(0, 2, limit)).toBe(false);
  expect(onlyMissedLimits(0, 1, "")).toBe(false);
});

const OLD = {
  jest: ["FAIL ./old.test.js\n  ● is old\n\n    Error: down\n\n", "Test Suites: 1 failed, 1 total\nTests:       1 failed, 1 total\n"],
  "Vitest 2": [" FAIL  test/old.test.js > is old\nError: down\n\n", " Test Files  1 failed (1)\n      Tests  1 failed (1)\n"],
} as const;
test.each(["jest", "Vitest 2"] as const)("where the printed output decides (%s), a new missed limit is red beside an old failure and alone, and one that the base missed is old", async (runner) => {
  const cwd = makeRepo({ "run.sh": "cat out.txt; exit $(cat code)\n" });
  const limit = (what: string, percent: string) => runner === "jest" ? `Jest: "global" coverage threshold for ${what} (90%) not met: ${percent}%\n`
    : `ERROR: Coverage for ${what} (${percent}%) does not meet global threshold (90%)\n`;
  const run = (failed: boolean, limits: string) => {
    writeFileSync(join(cwd, "out.txt"), (failed ? OLD[runner][0] : "") + limits + (failed ? OLD[runner][1] : ""));
    writeFileSync(join(cwd, "code"), failed || limits ? "1" : "0");
  };
  const command = { test: "sh run.sh" };
  const check = async (base: Awaited<ReturnType<typeof captureBaseline>>) => (await compareToBaseline(cwd, command, base, ["test"]))[0]!;

  run(true, "");
  const red = await captureBaseline(cwd, command);
  expect(await check(red)).toMatchObject({ pass: true });
  run(true, limit("lines", "50"));
  const beside = await check(red);
  expect(beside).toMatchObject({ pass: false, meta: { failingTests: expect.arrayContaining([limit("lines", "50").trim()]) } });
  expect(beside.details).toContain(limit("lines", "50").trim());

  run(false, "");
  const green = await captureBaseline(cwd, command);
  run(false, limit("lines", "50"));
  const alone = await check(green);
  expect(alone).toMatchObject({ pass: false, meta: { classification: "regression", failingTests: [limit("lines", "50").trim()] } });
  expect(alone.details).toContain(limit("lines", "50").trim());

  const low = await captureBaseline(cwd, command);
  run(false, limit("lines", "49.5"));
  expect(await check(low)).toMatchObject({ pass: true });
  run(false, limit("lines", "49.5") + limit("branches", "10"));
  expect(await check(low)).toMatchObject({ pass: false });
  // In a monorepo another package can miss the same limit.
  run(false, "packages/a test: " + limit("lines", "50"));
  const one = await captureBaseline(cwd, command);
  expect(await check(one)).toMatchObject({ pass: true });
  run(false, "packages/a test: " + limit("lines", "50") + "packages/b test: " + limit("lines", "50"));
  expect(await check(one)).toMatchObject({ pass: false });
});
