import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { captureBaseline, compareToBaseline, stoppedCommand } from "../../src/gates/baseline.js";
import { stoppedEarly } from "../../src/gates/stopped-early.js";
import { commandsOf } from "../../src/gates/test-manifest.js";
import { candidateForgiveness, verifyIntegrationTip } from "../../src/run/merge.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// Queue row 639: a command that stops at an old failure leaves the rest out, and a new failure behind it passed as "only pre-existing failures".
// The lines are what the real tools printed for one failure among several files or packages: Cargo 1.95, pnpm 10, Lerna 8, Turborepo 2,
// pytest 8, Bun 1.3, AVA 6, Playwright 1.5x, Jest 29, Mocha 10, Vitest 1.6 and Deno 2.
const STOPPED: Record<string, [command: string, output: string, line: string, remedy: string]> = {
  "Cargo by itself": ["cargo test", "test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\nerror: test failed, to rerun pass `--lib`", "error: test failed, to rerun pass `--lib`", "--no-fail-fast"],
  "pnpm -r by itself": ["pnpm -r test", "packages/a test: Failed\n/p/packages/a:\n ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  a@1.0.0 test: `node t.js`\nExit status 1", "ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  a@1.0.0 test", "--no-bail"],
  "Lerna by itself": ["npm test", " Lerna (powered by Nx)   Running target test for 3 projects failed\n\nTasks not run because their dependencies failed or --nx-bail=true:\n\n- b:test\n\nFailed tasks:\n\n- a:test", "Tasks not run because their dependencies failed or --nx-bail=true:", "--no-bail"],
  "Turborepo by itself": ["npm test", " Tasks:    1 successful, 3 total\nCached:    0 cached, 3 total\n  Time:    502ms \nFailed:    a#test\n\n ERROR  run failed: command  exited (1)", "Tasks:    1 successful, 3 total", "--continue"],
  "pytest at a file that does not load": ["pytest -q", "ERROR test_a.py\n!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!\n1 error in 0.08s", "!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!", "--continue-on-collection-errors"],
  "pytest -x": ["pytest -x", "FAILED test_1.py::test_t1 - assert 1 == 9\n!!!!!!!!!!!!!!!!!!!!!!!!!! stopping after 1 failures !!!!!!!!!!!!!!!!!!!!!!!!!!!\n1 failed in 0.02s", "!!!!!!!!!!!!!!!!!!!!!!!!!! stopping after 1 failures !!!!!!!!!!!!!!!!!!!!!!!!!!!", "no -x or --maxfail"],
  "Bun": ["bun test --bail", "(fail) t1 [2.52ms]\n\nRan 1 test across 1 file. [59.00ms]\nBailed out after 1 failure", "Bailed out after 1 failure", "no --bail"],
  "AVA": ["ava --fail-fast", "  ─\n\n  `--fail-fast` is on. 3 test files were skipped.\n\n  1 test failed", "`--fail-fast` is on. 3 test files were skipped.", "no --fail-fast"],
  "Playwright": ["npx playwright test -x", "Testing stopped early after 1 maximum allowed failures.\n\n  1 failed\n  3 did not run", "Testing stopped early after 1 maximum allowed failures.", "no --max-failures or -x"],
  "Jest": ["jest --bail", "Test Suites: 1 failed, 1 of 4 total\nTests:       1 failed, 1 total\nRan all test suites.", "Test Suites: 1 failed, 1 of 4 total", "no --bail"],
  "Vitest 1": ["npm test", "> vitest run --bail 1\n\n Test Files  1 failed | 3 skipped (4)\n      Tests  1 failed (4)", "Tests  1 failed (4)", "no --bail"],
  "Mocha, which says nothing": ["npm test", "> p@1.0.0 test\n> mocha --bail test\n\n  1) t1\n\n  0 passing (3ms)\n  1 failing", "mocha --bail", "no option that stops at a failure"],
  "a script that npm does not repeat": ["npm run -s quiet", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "a script of Vitest 1 that npm does not repeat": ["npm run -s vitest", " Test Files  1 failed | 3 skipped (4)\n      Tests  1 failed (4)", "Tests  1 failed (4)", "no --bail"],
  "what npm runs before a script": ["npm run -s unit", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "a package that npm is told, by its folder": ["npm run -s test --workspace packages/api", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "by its name": ["npm -w @x/api run -s test", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "by another folder": ["npm --prefix packages/api run -s test", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "a package of pnpm": ["pnpm -s --filter @x/api run test", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "a folder of pnpm": ["pnpm -C packages/api -s run test", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "a package of Yarn": ["yarn -s workspace @x/api test", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "a script of the project that chooses one": ["npm run -s one", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "an option handed on": ["npm run -s unit -w @x/api -- --bail", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "a report in a file for the first of two": ["mocha --reporter json a > a.json && mocha --bail b", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "a quiet script behind one that npm repeats": ["npm run build && npm run -s quiet", "> p@1.0.0 build\n> tsc\n\n" + "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "Python, whose summary stays out of the file": ["python3 -m unittest -f tests.unit > unit.log && python3 -m unittest tests.other", "FAILED (failures=1)", "unittest -f", "no option that stops at a failure"],
  "a report of RSpec in a file for the first of two": ["rspec --format json --out unit.json spec/unit && rspec --fail-fast spec/other", "3 examples, 1 failure", "rspec --fail-fast", "no option that stops at a failure"],
  "Python with everything in the file, for the first of two": ["python3 -m unittest tests.unit > unit.log 2>&1 && python3 -m unittest -f tests.other", "FAILED (failures=1)", "unittest -f", "no option that stops at a failure"],
  "a plain report in a file for the first of two": ["mocha a > a.txt && mocha --bail b", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "the second of two packages": ["npm run -s test --workspaces", "  2 passing (4ms)\n\n  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old", "mocha --bail", "no option that stops at a failure"],
  "a version in the name": ["npx mocha@10 --bail", "  0 passing (4ms)\n  1 failing", "mocha --bail", "no option that stops at a failure"],
  "the second of two Mocha commands": ["mocha --bail a && mocha -b b", "  3 passing (4ms)\n\n  0 passing (4ms)\n  1 failing", "mocha -b", "no option that stops at a failure"],
  "more runs than commands": ["mocha --bail a", "  3 passing (4ms)\n\n  0 passing (4ms)\n  1 failing", "mocha --bail", "no option that stops at a failure"],
  "Jest with suites that it skipped": ["jest --bail -t old", "Test Suites: 1 failed, 1 skipped, 1 of 4 total", "Test Suites: 1 failed, 1 skipped, 1 of 4 total", "no --bail"],
  "the first of two Turborepo commands": ["turbo run test; turbo run lint", " Tasks:    0 successful, 3 total\nFailed:    a#test\n Tasks:    1 successful, 2 total\nFailed:    a#lint", "Tasks:    0 successful, 3 total", "--continue"],
  "the same Cargo target twice": ["cargo test; cargo test --no-fail-fast --features x", "error: test failed, to rerun pass `--lib`\nerror: test failed, to rerun pass `--lib`\nerror: 1 target failed:\n    `--lib`", "error: test failed, to rerun pass `--lib`", "--no-fail-fast"],
  "an option behind a quoted expression": ["go test -run 'TestA|TestB' -failfast ./...", "--- FAIL: TestA (0.00s)", "go test -failfast", "no option that stops at a failure"],
  "Deno, which says nothing": ["deno test --fail-fast", "FAILED | 0 passed | 1 failed (6ms)", "deno test --fail-fast", "no option that stops at a failure"],
  "Go, which says nothing": ["go test -failfast ./...", "--- FAIL: TestA (0.00s)", "go test -failfast", "no option that stops at a failure"],
  "Go with a value": ["go vet ./... && go test -failfast=true ./...", "--- FAIL: TestA (0.00s)", "go test -failfast=true", "no option that stops at a failure"],
  "unittest": ["python3 -m unittest -vf", "FAIL: test_a (tests.T.test_a)\nFAILED (failures=1)", "unittest -vf", "no option that stops at a failure"],
  "Deno at its limit": ["deno test --fail-fast=2", "FAILED | 0 passed | 2 failed (6ms)", "deno test --fail-fast=2", "no option that stops at a failure"],
  "Deno at its limit, before another one": ["deno test --fail-fast=2 a_test.ts; deno test b_test.ts", "FAILED | 0 passed | 2 failed (6ms)\nFAILED | 0 passed | 1 failed (6ms)", "deno test --fail-fast=2", "no option that stops at a failure"],
  "a line that ends as on Windows": ["pytest -x", "FAILED test_a.py::test_old - assert 1 == 2\r\n!!!!!!!!!! stopping after 1 failures !!!!!!!!!!\r\n1 failed in 0.02s\r", "!!!!!!!!!! stopping after 1 failures !!!!!!!!!!", "no -x or --maxfail"],
  "the second of two workspaces": ["npm run each --workspaces", "> vitest run\n\n      Tests  3 passed (3)\n\n> vitest run --bail 1\n\n Test Files  1 failed | 3 skipped (4)\n      Tests  1 failed (4)", "Tests  1 failed (4)", "no --bail"],
  "the second of two Cargo commands": ["cargo test --no-fail-fast -p a; cargo test -p b", "error: test failed, to rerun pass `--lib`\nerror: 1 target failed:\n    `--lib`\n    Finished `test` profile target(s) in 0.02s\nerror: test failed, to rerun pass `-p b --lib`", "error: test failed, to rerun pass `-p b --lib`", "--no-fail-fast"],
  "the first of two Cargo commands": ["cargo test -p a; cargo test --no-fail-fast -p b", "error: test failed, to rerun pass `-p a --lib`\nerror: test failed, to rerun pass `-p b --lib`\nerror: 1 target failed:\n    `-p b --lib`", "error: test failed, to rerun pass `-p a --lib`", "--no-fail-fast"],
};
const RAN: Record<string, [command: string, output: string]> = {
  "Cargo": ["cargo test --no-fail-fast", "error: test failed, to rerun pass `--lib`\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\nerror: 1 target failed:\n    `--lib`"],
  "pnpm": ["pnpm -r --no-bail test", "Summary: 1 fails, 1 passes\n\n/p/packages/a:\n ERROR  a@1.0.0 test: `node t.js`\nExit status 1"],
  "Turborepo": ["npm test", " Tasks:    1 successful, 3 total\n  Time:    681ms \nFailed:    a#test, b#test\n\n ERROR  run failed: command  exited (1)"],
  "pytest": ["pytest --maxfail=2", "FAILED test_4.py::test_t4 - assert 4 == 9\n1 failed, 3 passed in 0.01s"],
  "Jest": ["jest --bail", "Test Suites: 1 failed, 3 passed, 4 total\nTests:       1 failed, 3 passed, 4 total\nRan all test suites."],
  "Vitest 1 with a limit that it did not reach": ["vitest run --bail 3", " Test Files  1 failed | 3 passed (4)\n      Tests  1 failed | 2 passed | 1 skipped (4)"],
  "Vitest 1 without one": ["vitest run", " Test Files  1 failed (1)\n      Tests  1 failed (3)"],
  "Mocha": ["npm test", "> p@1.0.0 test\n> mocha test\n\n  1) stops with --bail\n\n  1 failing"],
  "unittest that holds back output": ["python3 -m unittest -b", "FAIL: test_a (tests.T.test_a)\nFAILED (failures=1)"],
  "an option of the next command": ["mocha test; tar -b 20 -cf a.tar a", "  1 failing"],
  "Go told not to": ["go test -failfast=false ./...", "--- FAIL: TestA (0.00s)"],
  "Deno below its limit": ["deno test --fail-fast=2", "FAILED | 3 passed | 1 failed (6ms)"],
  "a command with the option that passed": ["mocha --bail test/unit && mocha test/integration", "  1 passing (3ms)\n\n  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old"],
  "scripts one after another, and the one with the option passed": ["npm run pair", "> p@1.0.0 pair\n> npm run unit && npm run other\n\n> p@1.0.0 unit\n> mocha --bail --reporter json a > a.json\n\n> p@1.0.0 other\n> mocha\n\n" + "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old"],
  "a package without the option": ["npm run -s test --workspace packages/web", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old"],
  "each package, and the one with the option passed": ["npm run -s test -w @x/api -w web", "  2 passing (4ms)\n\n  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old"],
  "Python that passed, with its output in a file": ["python3 -m unittest -f tests.unit > unit.log && python3 -m unittest tests.other", "OK\nFAILED (failures=1)"],
  "a command that stands before the one with the option": ["mocha test/unit && mocha --bail test/integration", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old"],
  "a script that npm repeats without the lines of its own scripts": ["npm test --workspaces", "> a@1.0.0 test\n> npm run quiet\n\n> a@1.0.0 quiet\n> mocha --bail\n\n  1 passing (3ms)\n\n> b@1.0.0 test\n> mocha\n\n" + "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old"],
  "a script that no package has": ["npm run -s nope --workspaces", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old"],
  "a package that starts the root again": ["npm run -s round", "  0 passing (4ms)\n  1 failing\n\n  1) old:\n      AssertionError: old"],
  "Jest where a name was asked for": ["jest -t old", "Test Suites: 1 failed, 3 skipped, 1 of 4 total\nTests:       1 failed, 3 skipped, 4 total"],
  "a workspace with the option that passed": ["npm test --workspaces", "> a@1.0.0 test\n> mocha --bail\n\n  1 passing (3ms)\n\n> b@1.0.0 test\n> mocha\n\n  1 failing\n\n  1) old:\n      AssertionError: old"],
  "npm for each workspace": ["npm test --workspaces", "npm error Lifecycle script `test` failed with error:\nnpm error workspace a@1.0.0\n\n> b@1.0.0 test\nran b"],
};

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

test("a command that stopped at a failure is told from one that ran to its end", () => {
  const repo = makeRepo({ "package.json": JSON.stringify({ workspaces: ["packages/web", "packages/*"], scripts: { build: "tsc", quiet: "mocha --bail", vitest: "vitest run --bail 1", preunit: "mocha --bail", unit: "mocha",
      test: "npm run lint", one: "npm run test -w @x/api", pair: "npm run unit && npm run other", other: "mocha", round: "npm run round -w @x/api" } }),
    "packages/api/package.json": JSON.stringify({ name: "@x/api", scripts: { test: "mocha --bail", unit: "mocha", round: "npm run round --prefix ../.." } }),
    "packages/web/package.json": JSON.stringify({ name: "web", scripts: { test: "mocha" } }) });
  const read = (command: string) => commandsOf(command, repo, false, [], true);
  for (const [who, [command, output, line, remedy]] of Object.entries(STOPPED)) expect([who, stoppedEarly(command, output.split("\n"), read)]).toEqual([who, { line, remedy }]);
  for (const [who, [command, output]] of Object.entries(RAN)) expect([who, stoppedEarly(command, output.split("\n"), read)]).toEqual([who, undefined]);
});

test("the packages of a workspace are read one by one, and a secret in a command is not repeated", () => {
  vi.stubEnv("API_TOKEN", undefined);
  const stop = stoppedCommand("turbo run test", "a:test: > vitest run\na:test:       Tests  3 passed (3)\nb:test: > vitest run --bail 1\nb:test:       Tests  1 failed (4)", ".");
  expect(stop).toEqual({ line: "Tests  1 failed (4)", remedy: "no --bail" });
  for (const [command, output] of [["API_TOKEN=demoSecret42 mocha --bail", "  1 failing"], ["npm test", "> API_TOKEN='demoSecret42' mocha --bail\n  1 failing"]] as const)
    expect(stoppedCommand(command, output, ".")?.line).toBe("mocha --bail");
  expect(stoppedCommand("pnpm -r test", " ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  a@1.0.0 test:e2e: `API_TOKEN='demoSecret42' node t.js`", ".")?.line)
    .toBe("ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  a@1.0.0 test:e2e");
});

test("an old failure passes only where the command ran on, at the gate and at the final check", async () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = "FAILED test_old.py::test_old - assert 1 == 2";
  const repo = makeRepo({ "package.json": "{}", "out.txt": "" });
  const commands = { test: "cat out.txt; exit 1" };
  const measured = async (output: string) => {
    writeFileSync(join(repo, "out.txt"), `${output}\n`);
    const captured = await captureBaseline(repo, commands);
    return { ...captured, provenance: { baseRef: "HEAD", capturedAt: new Date(0).toISOString() } };
  };
  const stop = "!!!!!!!!!!!!! stopping after 1 failures !!!!!!!!!!!!!";
  const base = await measured(`${failure}\n${stop}\n1 failed in 0.02s`);
  const reason = `the base's "test" command stopped at a failure and left the rest out (${stop}), so no work can pass this gate while that failure is there. Let the command run to its end (no -x or --maxfail): in the project's own script, or as gates.test in .tickmarkr/config.yaml.`;
  expect(base.warnings).toEqual([{ kind: "stopped-early", commands: ["test"], reason }]);
  expect(said.mock.calls.flat()).toContain(`tickmarkr: ${reason}`);

  const [red] = await compareToBaseline(repo, commands, base, ["test"]);
  expect(red).toMatchObject({ pass: false, meta: { infra: true, retryable: false, kind: "stopped-early" } });
  expect(red!.details).toBe(`exit 1; every failure is recorded in the baseline, but the command stopped there and left the rest out, so a new failure can stand behind it: ${stop}\nLet the command run to its end (no -x or --maxfail): in the project's own script, or as gates.test in .tickmarkr/config.yaml.`);
  const [tip] = await verifyIntegrationTip(repo, commands, makeTestTempDir("tip-"), base);
  expect(tip).toMatchObject({ pass: false, cause: "infra" });
  expect(tip!.details).toContain("the command stopped there and left the rest out");
  expect(tip!.meta).toMatchObject({ kind: "stopped-early", retryable: false });
  const own = { ...commands, tipTest: "cat out.txt; exit 1 # all" };
  const [final] = await verifyIntegrationTip(repo, own, makeTestTempDir("tip-"), { ...base, commands: { ...base.commands, tipTest: base.commands.test! } });
  expect(final!.details).toContain("or as gates.tipTest in .tickmarkr/config.yaml.");
  const forgiven = (output: string) => candidateForgiveness(base, "test", commands.test, output, 1, base.commands.test!.capacity, repo);
  expect([forgiven(`${failure}\n${stop}`), forgiven(failure)]).toEqual([undefined, [expect.stringContaining("test_old")]]);

  // A new failure before the stop stays the news, and the same old one passes once the command runs on.
  writeFileSync(join(repo, "out.txt"), `FAILED test_new.py::test_new - assert 0\n${stop}\n`);
  const [fresh] = await compareToBaseline(repo, commands, base, ["test"]);
  expect(fresh).toMatchObject({ pass: false });
  expect(fresh!.details).toContain("test_new");
  expect(fresh!.meta?.infra).toBeUndefined();
  const whole = await measured(`${failure}\n1 failed, 3 passed in 0.02s`);
  expect(whole.warnings).toBeUndefined();
  expect((await compareToBaseline(repo, commands, whole, ["test"]))[0]).toMatchObject({ pass: true });
  expect((await verifyIntegrationTip(repo, commands, makeTestTempDir("tip-"), whole))[0]).toMatchObject({ pass: true, forgiven: true });
}, 120_000);
