import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { type Baseline, captureBaseline, classifyFailureOutput, compareToBaseline, freshFailures, unlistedCommands } from "../../src/gates/baseline.js";
import { listedFailures, ranToTheEnd } from "../../src/gates/listed-failures.js";
import { verifyIntegrationTip } from "../../src/run/merge.js";
import { makeRepo } from "../helpers/tmprepo.js";

// What Jest 29.7, Mocha 11.8, Bun 1.3, Deno 2 and Playwright 1.5x printed for one old failure ("old trouble") and one more,
// shortened to the lines around each. `old` alone is the base; `both` is the same project after a change broke a second test.
interface Runner { old: string; both: string; ids: [old: string, added: string]; none: string }
const RUNNERS: Record<string, Runner> = {
  jest: {
    old: `FAIL test/a.test.js
  ● old trouble

    always red

      at Object.<anonymous> (test/a.test.js:2:31)

Test Suites: 1 failed, 1 passed, 2 total
Tests:       1 failed, 3 passed, 4 total
Time:        0.465 s
Ran all test suites.`,
    both: `PASS test/b.test.js
FAIL test/a.test.js (5.21 s)
  ● Console

    console.log
        ● not a failure

      at Object.log (test/a.test.js:1:69)

  ● old trouble

    always red

      at Object.<anonymous> (test/a.test.js:7:31)

  ● sum › of two › adds

    expect(received).toBe(expected) // Object.is equality

    Expected: 2
    Received: 1

      at Object.toBe (test/a.test.js:1:104)

Test Suites: 1 failed, 1 passed, 2 total
Tests:       2 failed, 2 passed, 4 total
Time:        5.62 s
Ran all test suites.`,
    ids: ["jest: test/a.test.js › old trouble", "jest: test/a.test.js › sum › of two › adds"],
    none: "● Validation Error:\n\n  Module jest-environment-jsdom in the testEnvironment option was not found.\n",
  },
  mocha: {
    old: `  1) old trouble
  ✔ two is two

  1 passing (3ms)
  1 failing

  1) old trouble:

      AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

5 !== 6

      at Context.<anonymous> (test/a.js:1:112)
`,
    both: `  sum
    of two
      1) adds
  2) old trouble

  1 passing (7ms)
  2 failing

  1) sum
       of two
         adds:

      AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

7 !== 1

      at Context.<anonymous> (test/a.js:1:162)

  2) old trouble:

      AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

5 !== 6

      at Context.<anonymous> (test/a.js:4:112)
`,
    ids: ["mocha: old trouble", "mocha: sum › of two › adds"],
    none: " Exception during run: ReferenceError: nothing is not defined\n    at Object.<anonymous> (test/a.js:1:81)\n",
  },
  bun: {
    old: `bun test v1.3.14 (0d9b296a)

a.test.ts:
error: always red
      at <anonymous> (a.test.ts:2:132)
(fail) old trouble [0.26ms]

 3 pass
 1 fail
Ran 4 tests across 2 files. [94.00ms]`,
    both: `bun test v1.3.14 (0d9b296a)

b.test.ts:

a.test.ts:
error: expect(received).toBe(expected)

Expected: 2
Received: 1

      at <anonymous> (a.test.ts:2:48)
(fail) sum > adds [1.40ms]
error: always red
      at <anonymous> (a.test.ts:9:132)
(fail) old trouble

 2 pass
 2 fail
Ran 4 tests across 2 files. [61.00ms]`,
    ids: ["bun: a.test.ts › old trouble", "bun: a.test.ts › sum > adds"],
    none: "bun test v1.3.14 (0d9b296a)\n\nThe following filters did not match any test files:\n src\n",
  },
  deno: {
    old: `old trouble ... FAILED (1ms)
fine ... ok (368µs)

 ERRORS

old trouble => ./a_test.ts:1:6
error: Error: always red

 FAILURES

old trouble => ./a_test.ts:1:6

FAILED | 1 passed | 1 failed (7ms)

error: Test failed`,
    both: `sum ... deep => ./a_test.ts:1:113
error: Error: x

 FAILURES

old trouble => ./a_test.ts:12:6
sum ... deep => ./a_test.ts:1:113

FAILED | 0 passed | 2 failed (1 step) (9ms)

error: Test failed`,
    ids: ["deno: ./a_test.ts › old trouble", "deno: ./a_test.ts › sum ... deep"],
    none: "Check file:///project/a_test.ts\nThe module's source code could not be parsed: Expected ')', got ';' at file:///project/a_test.ts:1:9\n",
  },
  playwright: {
    old: `Running 2 tests using 1 worker
F·

  1) [chromium] › tests/a.spec.js:3:1 › old trouble ────────────────

    Error: always red

  1 failed
    [chromium] › tests/a.spec.js:3:1 › old trouble ────────────────
  1 passed (585ms)`,
    both: `  1) [chromium] › tests/a.spec.js:2:26 › sum › adds ────────────────

    Error: expect(received).toBe(expected) // Object.is equality

  2) [chromium] › tests/a.spec.js:9:1 › old trouble ────────────────

    Error: always red

  2 failed
    [chromium] › tests/a.spec.js:2:26 › sum › adds ────────────────
    [chromium] › tests/a.spec.js:9:1 › old trouble ────────────────
  1 flaky
    [chromium] › tests/b.spec.js:1:1 › now and then ────────────────
  1 passed (684ms)`,
    ids: ["playwright: [chromium] › tests/a.spec.js › old trouble", "playwright: [chromium] › tests/a.spec.js › sum › adds"],
    none: "[WebServer] listen on port 3000 refused\n\nThe web server was not able to start. Exit code: 1\n",
  },
};
const ids = (output: string) => listedFailures(output.split("\n")).map(({ id }) => id);

const COMMANDS = { test: "bash run.sh" };
const replayRepo = () => makeRepo({ "run.sh": 'cat output.txt; exit "$(cat exit-code.txt)"\n' });
function stage(repo: string, output: string, code = 1): void {
  writeFileSync(join(repo, "output.txt"), output + "\n");
  writeFileSync(join(repo, "exit-code.txt"), String(code));
}
async function gate(repo: string, baseline: Baseline, output: string) {
  stage(repo, output);
  return (await compareToBaseline(repo, COMMANDS, baseline, ["test"]))[0]!;
}
async function tip(repo: string, baseline: Baseline) {
  const runDir = join(repo, "tip-run");
  mkdirSync(runDir, { recursive: true });
  return (await verifyIntegrationTip(repo, COMMANDS, runDir, baseline))[0]!;
}

describe.each(Object.entries(RUNNERS))("%s", (_runner, { old, both, ids: [was, added], none }) => {
  test("each failed test is read by name, whatever its position, its time and its line in the file", () => {
    expect(ids(old)).toEqual([was]);
    expect(ids(both).sort()).toEqual([was, added].sort());
    expect(ranToTheEnd(old.split("\n"))).toBe(true);
    expect(ranToTheEnd(none.split("\n"))).toBe(false);
    expect(classifyFailureOutput(both + "\nspawn EAGAIN")).toBe("regression");
  });

  test("behind an old failure a newly broken test is red and named, and the old one alone stays forgiven", async () => {
    const repo = replayRepo();
    stage(repo, old);
    const baseline = await captureBaseline(repo, COMMANDS);
    expect(baseline.commands.test!.listedFailures).toEqual([was]);

    expect(await gate(repo, baseline, old)).toMatchObject({ pass: true, details: "exit 1 but only pre-existing failures (forgiven)" });
    expect(await tip(repo, baseline)).toMatchObject({ pass: true, forgiven: true });

    const red = await gate(repo, baseline, both);
    expect(red.pass).toBe(false);
    expect(red.details).toContain(`FAIL ${added.slice(added.indexOf(": ") + 2)}`);
    expect(freshFailures(baseline.commands.test, both).failing).toContain(added);
    expect(freshFailures(baseline.commands.test, both).failing).not.toContain(was);
    expect(await tip(repo, baseline)).toMatchObject({ pass: false });

    // The same title twice: one of them is new.
    expect(freshFailures({ ...baseline.commands.test!, listedFailures: [was, added] }, both).failing).not.toContain(added);
  });

  test("a command that ends before it has run the tests is no old failure", async () => {
    const repo = replayRepo();
    stage(repo, old);
    const baseline = await captureBaseline(repo, COMMANDS);
    const red = await gate(repo, baseline, none);
    expect(red.pass).toBe(false);
    expect(red.details).toContain("the command failed before it had run the tests");
    expect(red.details).toContain(none.split("\n").find((line) => line.trim())!.trim());
    expect(await tip(repo, baseline)).toMatchObject({ pass: false });
  });
});

test("the same lines are ordinary text where the runner's closing summary is missing", () => {
  const text = ["FAIL the build", "  ● first point", "  1) first step", "       of two", "(fail) sum > adds", "adds => ./a.ts:1:6", "    [web] › tests/a.spec.js:3:1 › old ──"];
  expect(listedFailures(text)).toEqual([]);
  expect(ranToTheEnd(text)).toBe(false);
});

test("Jest's closing repetition of every failure counts once, and alone where a reporter prints only that part", () => {
  const { old, ids: [was] } = RUNNERS.jest!;
  const [body, end] = [old.slice(0, old.indexOf("Test Suites:")), old.slice(old.indexOf("Test Suites:"))];
  expect(ids(`${body}\nSummary of all failing tests\n${body}\n${end}`)).toEqual([was]);
  expect(ids(`Summary of all failing tests\n${body}\n${end}`)).toEqual([was]);
  expect(ids(`${body}\n${body}\n${end}`)).toEqual([was, was]);
});

test("a file that Deno cannot load is one of its failures", () => {
  expect(ids(" FAILURES \n\n./b_test.ts (uncaught error)\n\nFAILED | 1 passed | 1 failed (52ms)")).toEqual(["deno: ./b_test.ts › uncaught error"]);
});

test("the time that Jest gives a slow file does not make its old failure a new one", async () => {
  const repo = replayRepo();
  const quick = RUNNERS.jest!.old;
  const slow = quick.replace("FAIL test/a.test.js", "FAIL test/a.test.js (7.104 s)");
  for (const [before, now] of [[quick, slow], [slow, quick]] as const) {
    stage(repo, before);
    expect((await gate(repo, await captureBaseline(repo, COMMANDS), now)).pass).toBe(true);
  }
  // An entry of an earlier version still has the time in it.
  expect(freshFailures({ exitCode: 1, fingerprintVersion: 2, fingerprints: ["FAIL test/a.test.js (# s)"] }, quick).failing).toEqual([]);
});

test("after a complete run without a failed test, another reason to fail is none that the base had", async () => {
  const repo = replayRepo();
  stage(repo, RUNNERS.jest!.old);
  const baseline = await captureBaseline(repo, COMMANDS);
  const green = "PASS test/a.test.js\n\nTest Suites: 1 passed, 1 total\n";
  expect(await gate(repo, baseline, `${green}The size report is missing`)).toMatchObject({ pass: false, details: expect.stringMatching(/names neither a failure that it had at the base[^]*The size report is missing/) });
  // v2.51.0: a missed limit on coverage has a name, so it is a new failure.
  expect(await gate(repo, baseline, `${green}Jest: "global" coverage threshold for lines (80%) not met: 70%`)).toMatchObject({ pass: false, details: expect.stringContaining('Jest: "global" coverage threshold for lines (80%) not met') });
});

test("a baseline of an earlier version compares as it did, and a cached one of verify is taken again", async () => {
  const repo = replayRepo();
  const { old, both } = RUNNERS.jest!;
  stage(repo, old);
  const baseline = await captureBaseline(repo, COMMANDS);
  const { listedFailures: _listed, unlistedFingerprints: _apart, listedBy: _by, unread: _unread, ...entry } = baseline.commands.test!;
  expect(freshFailures(entry, both).failing).toEqual([]);
  expect(unlistedCommands({ commands: { test: entry } }, COMMANDS, repo)).toEqual(["test"]);
  expect(unlistedCommands(baseline, COMMANDS, repo)).toEqual([]);
  // v2.59.0 reads more runners. An entry from before is compared with the readers of its time, and taken again where that is possible.
  const { listedBy: _readers, ...older } = baseline.commands.test!;
  expect(unlistedCommands({ commands: { test: older } }, COMMANDS, repo)).toEqual(["test"]);
  expect(freshFailures(older, both).failing).toEqual([RUNNERS.jest!.ids[1]]);
  const rspec = "1 example, 1 failure\n\nFailed examples:\n\nrspec ./spec/a_spec.rb:3 # A is old\n";
  expect(freshFailures({ exitCode: 1, fingerprintVersion: 2, fingerprints: ["<unrecognized failure output>"], listedFailures: [] }, rspec).failing).toEqual([]);
  expect(unlistedCommands({ commands: { test: { ...entry, exitCode: 0 } } }, COMMANDS, repo)).toEqual([]);
});

describe("what a runner prints about a listed test decides nothing beside its name", () => {
  const baselineOf = async (output: string) => {
    const repo = replayRepo();
    stage(repo, output);
    return { repo, baseline: await captureBaseline(repo, COMMANDS) };
  };

  test("an old failure with another message stays forgiven", async () => {
    const mocha = (message: string) => `  1 passing (3ms)
  1 failing

  1) reads:
     Error: ${message}
      at Context.<anonymous> (test/a.js:1:112)
`;
    const jest = (message: string) => `FAIL test/a.test.js
  ● reads

    TypeError: ${message}

      at x (test/a.test.js:1:1)

Test Suites: 1 failed, 1 total`;
    for (const print of [mocha, jest]) {
      const { repo, baseline } = await baselineOf(print("down"));
      expect(await gate(repo, baseline, print("offline"))).toMatchObject({ pass: true });
      // The same line outside the list is another program's.
      expect(await gate(repo, baseline, print("down") + "\nTypeError: from a script\n")).toMatchObject({ pass: false });
    }
  });

  test("an error outside the tests is new, also with the message of an old test, and also behind an earlier suite", async () => {
    const list = (suite: string) => `  3 passing (2ms)\n\n${suite}`;
    const failed = "  1 failing\n\n  1) reads:\n     Error: down\n      at Context.<anonymous> (test/a.js:1:112)\n";
    const { repo, baseline } = await baselineOf(list(failed));
    expect(await gate(repo, baseline, list(failed))).toMatchObject({ pass: true });
    expect(await gate(repo, baseline, list(failed) + "\nError: down\n    at setup.js:1:1\n")).toMatchObject({ pass: false });
    for (const error of ["ReferenceError: db is not defined", "Error: down", " Exception during run: ReferenceError: db is not defined"])
      expect({ error, ...(await gate(repo, baseline, list(`\n${error}\n    at Object.<anonymous> (test/integration/a.js:1:1)\n`))) }).toMatchObject({ error, pass: false });
  });

  test("the packages that a workspace runner tests at the same time are told apart", async () => {
    const jest = (name: string, title: string) => `FAIL test/a.test.js\n  ● ${title}\n\n    TypeError: down\n\n      at x (test/a.test.js:1:1)\n\nTest Suites: 1 failed, 1 total`
      .split("\n").map((line) => `${name}:test: ${line}`);
    const mixed = (a: string[], b: string[]) => a.flatMap((line, i) => [line, b[i]!]).join("\n");
    const { repo, baseline } = await baselineOf(mixed(jest("web", "one"), jest("api", "two")));
    expect(baseline.commands.test!.listedFailures).toEqual(["api:test: jest: test/a.test.js › two", "web:test: jest: test/a.test.js › one"]);
    expect(await gate(repo, baseline, mixed(jest("api", "two"), jest("web", "one")))).toMatchObject({ pass: true });
    expect(await gate(repo, baseline, mixed(jest("web", "two"), jest("api", "one")))).toMatchObject({ pass: false });
    expect(await gate(repo, baseline, mixed(jest("web", "three"), jest("api", "two")))).toMatchObject({ pass: false });
  });

  test("a command that starts Jest twice names the failed tests of both runs", async () => {
    const unit = "PASS test/unit.test.js\n\nTest Suites: 1 passed, 1 total\nRan all test suites.\n";
    const { repo, baseline } = await baselineOf(unit + RUNNERS.jest!.old);
    expect(baseline.commands.test!.listedFailures).toEqual([RUNNERS.jest!.ids[0]]);
    expect(await gate(repo, baseline, unit + RUNNERS.jest!.old)).toMatchObject({ pass: true });
    expect(await gate(repo, baseline, unit + RUNNERS.jest!.old.replace("old trouble", "new trouble"))).toMatchObject({ pass: false });
    const none = "No tests found, exiting with code 1\nRun with `--passWithNoTests` to exit with code 0\n";
    for (const output of [unit + none, none + unit, unit + "\nNo test files found, exiting with code 1\n"]) expect(await gate(repo, baseline, output)).toMatchObject({ pass: false });
  });

  test("Jest prints every failure twice from 21 files on, and that makes no old one new", async () => {
    const failure = "FAIL test/a.test.js\n  ● reads\n\n    TypeError: down\n\n      at x (test/a.test.js:1:1)\n\n";
    const { repo, baseline } = await baselineOf(failure + "Test Suites: 1 failed, 19 passed, 20 total");
    expect(await gate(repo, baseline, failure + "Summary of all failing tests\n" + failure + "\nTest Suites: 1 failed, 20 passed, 21 total")).toMatchObject({ pass: true });
  });

  test("a command that says nothing more, or only what it always says, is no old failure", async () => {
    const trailer = "\u2009ELIFECYCLE\u2009 Test failed. See above for more details.\n";
    for (const [before, now] of [[RUNNERS.mocha!.old, ""], [RUNNERS.mocha!.old + trailer, "ReferenceError: nothing is not defined\n" + trailer]] as const) {
      const { repo, baseline } = await baselineOf(before);
      expect(await gate(repo, baseline, before)).toMatchObject({ pass: true });
      expect((await gate(repo, baseline, now)).details).toContain("the command failed before it had run the tests");
    }
  });
});

test("two tests of a suite whose name ends in a colon are two in Mocha", () => {
  const list = (title: string) => ids(`  1 failing

  1) API:
       ${title}:
     Error: down
      at Context.<anonymous> (test/a.js:1:1)
`);
  expect(list("reads")).toEqual(["mocha: API: › reads"]);
  expect(list("writes")).toEqual(["mocha: API: › writes"]);
});

test("Jest's title goes on to its message, and a test can have the name of its console section", () => {
  const list = (title: string, message: string, use = "") => ids(`FAIL test/a.test.js${use}
  ● ${title}

    ${message}

Test Suites: 1 failed, 1 total`);
  expect(list("renders\nUSD", "no")).toEqual(["jest: test/a.test.js › renders USD"]);
  expect(list("renders\nEUR", "no")).toEqual(["jest: test/a.test.js › renders EUR"]);
  expect(list("renders\n\nEUR", "no\n\n    more of it")).toEqual(["jest: test/a.test.js › renders EUR"]);
  for (const use of [" (5.1 s)", " (30 MB heap size)", " (5.1 s, 31 MB heap size)"]) expect(list("renders", "no", use)).toEqual(["jest: test/a.test.js › renders"]);
  expect(list("Console", "expect(received).toBe(expected)")).toEqual(["jest: test/a.test.js › Console"]);
  expect(list("Console", "console.error\n      Error: printed by a test")).toEqual([]);
});
