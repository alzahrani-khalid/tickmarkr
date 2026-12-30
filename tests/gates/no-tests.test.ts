import { expect, test } from "vitest";
import { speaksForAll, testCount } from "../../src/gates/no-tests.js";

// Copied from real runs on 2026-12-30, each with exit code 0. Those of pytest, Go, RSpec and Swift are from their documentation.
const node = (tests: number, pass: number, skipped: number, mark = "ℹ"): string =>
  ["tests " + tests, "suites 0", "pass " + pass, "fail 0", "cancelled 0", "skipped " + skipped, "todo 0", "duration_ms 5.14"].map((line) => mark + " " + line).join("\n");
const cargo = (passed: number, ignored: number): string =>
  `running ${passed + ignored} tests\ntest result: ok. ${passed} passed; 0 failed; ${ignored} ignored; 0 measured; 0 filtered out; finished in 0.00s\n`;
const NONE: readonly [runner: string, output: string, said: string][] = [
  ["node --test without a file", node(0, 0, 0), "ℹ pass 0"],
  ["node --test, TAP", "TAP version 13\n1..0\n" + node(0, 0, 0, "#"), "# pass 0"],
  ["node --test, all skipped", "﹣ a (0.5ms) # SKIP\n" + node(1, 0, 1), "ℹ pass 0"],
  ["jest --passWithNoTests", "No tests found, exiting with code 0\n", "No tests found, exiting with code 0"],
  ["jest, all skipped", "Test Suites: 1 skipped, 0 of 1 total\nTests:       1 skipped, 1 total\nSnapshots:   0 total\nTime:        0.283 s\nRan all test suites.\n", "Tests:       1 skipped, 1 total"],
  ["vitest --passWithNoTests", " RUN  v3.2.7 /a\n\nNo test files found, exiting with code 0\n\ninclude: **/*.test.ts\n", "No test files found, exiting with code 0"],
  ["vitest, all skipped, in colour", " Test Files  1 skipped (1)\n\x1b[2m      Tests \x1b[22m 1 skipped (1)\n", "Tests  1 skipped (1)"],
  ["unittest before Python 3.12", "\n-----\nRan 0 tests in 0.000s\n\nOK\n", "Ran 0 tests in 0.000s"],
  ["unittest, all skipped", "s\n-----\nRan 1 test in 0.000s\n\nOK (skipped=1)\n", "Ran 1 test in 0.000s"],
  ["minitest", "# Running:\n\n0 runs, 0 assertions, 0 failures, 0 errors, 0 skips\n", "0 runs, 0 assertions, 0 failures, 0 errors, 0 skips"],
  ["minitest, all skipped", "S\n1 runs, 0 assertions, 0 failures, 0 errors, 1 skips\n", "1 runs, 0 assertions, 0 failures, 0 errors, 1 skips"],
  ["bun test --pass-with-no-tests", 'bun test v1.3.14 (0d9b296a)\nerror: 0 test files matching **{.test,.spec}.{js,ts} in --cwd="/a"\n', 'error: 0 test files matching **{.test,.spec}.{js,ts} in --cwd="/a"'],
  ["bun, all skipped", " 0 pass\n 1 skip\n 0 fail\nRan 1 test across 1 file. [28.00ms]\n", "0 pass"],
  ["deno test --permit-no-files", "ok | 0 passed | 0 failed (0ms)\n", "ok | 0 passed | 0 failed (0ms)"],
  ["deno, all ignored", "running 1 test from ./a_test.js\na ... ignored (0ms)\nok | 0 passed | 0 failed | 1 ignored (3ms)\n", "ok | 0 passed | 0 failed | 1 ignored (3ms)"],
  ["mocha", "\n\n  0 passing (1ms)\n  2 pending\n", "0 passing (1ms)"],
  ["rspec, all pending", "Finished in 0.001 seconds\n2 examples, 0 failures, 2 pending\n", "2 examples, 0 failures, 2 pending"],
  ["test-unit", "0 tests, 0 assertions, 0 failures, 0 errors, 0 pendings, 0 omissions, 0 notifications\n", "0 tests, 0 assertions, 0 failures, 0 errors, 0 pendings, 0 omissions, 0 notifications"],
  ["test-unit, all omitted", "1 tests, 0 assertions, 0 failures, 0 errors, 0 pendings, 1 omissions, 0 notifications\n", "1 tests, 0 assertions, 0 failures, 0 errors, 0 pendings, 1 omissions, 0 notifications"],
  ["the same as TAP", "# Subtest: Tests run: 1\nok 1 - Tests run: 1 # SKIP\n" + node(1, 0, 1, "#"), "# pass 0"],
  ["a skipped test with the words of Maven as its name", "﹣ Tests run: 1 (0.274458ms) # SKIP\n" + node(1, 0, 1), "ℹ pass 0"],
  ["pytest, all skipped", "ss\n======= 2 skipped, 1 warning in 0.01s =======\n", "======= 2 skipped, 1 warning in 0.01s ======="], ["pytest -q", "s\n1 skipped in 0.01s\n", "1 skipped in 0.01s"],
  ["go without a test file", "?   \texample.com/a\t[no test files]\n?   \texample.com/b\t[no test files]\n", "?   \texample.com/a\t[no test files]"],
  ["go with a pattern that matches none", "testing: warning: no tests to run\nPASS\nok  \texample.com/a\t0.2s [no tests to run]\n", "ok  \texample.com/a\t0.2s [no tests to run]"],
  ["jest, all todo, whose file passes", "Test Suites: 1 passed, 1 total\nTests:       1 todo, 1 total\n", "Tests:       1 todo, 1 total"],
  ["a skipped test with a count in its name", "﹣ renders 2 examples (0.346167ms) # SKIP\n" + node(1, 0, 1), "ℹ pass 0"],
  ["packages of pnpm", "packages/api test$ node --test\r\n" + node(1, 0, 1).split("\n").map((line) => "packages/api test: " + line).join("\r\n") + "\r\npackages/api test: Done\r\n", "packages/api test: ℹ pass 0"],
  ["packages of Turborepo", "api:test: \napi:test: Tests:       1 skipped, 1 total", "api:test: Tests:       1 skipped, 1 total"],
  ["cargo test, only ignored tests", cargo(0, 1) + "   Doc-tests a\n" + cargo(0, 0), "test result: ok. 0 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s"],
];
test.each(NONE)("a runner that ran no test is quoted: %s", (_, output, said) => {
  expect(testCount(output)).toEqual({ ran: false, said, times: expect.any(Number) });
});

const RAN: readonly [name: string, output: string][] = [
  ["node", node(1, 1, 0)], ["vitest", "Tests  2 passed | 1 skipped (3)"], ["jest", "Tests:       1 skipped, 1 passed, 2 total"],
  ["unittest", "..s\n-----\nRan 3 tests in 0.1s\n\nOK (skipped=1)"], ["minitest", "3 runs, 4 assertions, 0 failures, 0 errors, 1 skips"], ["rspec", "3 examples, 0 failures, 1 pending"],
  // A skipped class is no test, so `skipped` and `Ran` do not count the same things.
  ["unittest with a skipped class", ".s\n-----\nRan 1 test in 0.000s\n\nOK (skipped=1)"], ["unittest -v behind a skipped run", "s\nRan 1 test in 0.000s\nOK (skipped=1)\ntest_a (a.A.test_a) ... ok\nRan 1 test in 0.000s\nOK"],
  ["test-unit, where one test omits twice", "2 tests, 1 assertions, 0 failures, 0 errors, 0 pendings, 2 omissions, 0 notifications"], ["bun", " 1 pass\n 0 fail"], ["deno", "ok | 1 passed (2 steps) | 0 failed (1ms)"], ["cargo with an empty doc test", cargo(1, 0) + cargo(0, 0)],
  // One package of several has no tests.
  ["two packages, the last one empty", node(4, 4, 0) + "\n" + node(0, 0, 0)], ["two packages, the first one empty", "No tests found, exiting with code 0\nTests:       4 passed, 4 total"],
  ["a package of pnpm behind an empty root", "No tests found, exiting with code 0\npackages/api test: ℹ tests 1\npackages/api test: ℹ pass 1"], ["go", "?   \ta\t[no test files]\nok  \tb\t0.2s\n"], ["go, kept", "?   \ta\t[no test files]\nok  \tb\t(cached)\n"],
  // The other half of the command is a runner that says it in its own words.
  ...([["pytest", "===== 5 passed, 1 warning in 0.10s ====="], ["pytest, some skipped", "1 skipped, 5 passed in 0.10s"], ["PHPUnit", "OK (3 tests, 3 assertions)"], ["PHPUnit, some skipped", "Tests: 3, Assertions: 3, Skipped: 1."],
    ["mocha", "  3 passing (4ms)"], ["ava", "  3 tests passed"], ["Playwright", "  3 passed (5.0s)"], ["Jasmine", "3 specs, 0 failures"], ["mix", "3 tests, 0 failures"], ["nextest", "     Summary [   0.005s] 3 tests run: 3 passed, 0 skipped"],
    [".NET", "Passed!  - Failed:     0, Passed:     3, Skipped:     0, Total:     3"], ["Maven", "[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0"], ["CTest", "100% tests passed, 0 tests failed out of 3"],
    ["XCTest", "\t Executed 3 tests, with 0 failures (0 unexpected) in 0.1 seconds"], ["Swift Testing", "Executed 0 tests, with 0 failures\n✔ Test run with 1 test in 0 suites passed after 0.001 seconds."]] as const)
    .map(([name, said]): [string, string] => ["nothing in Jest, and " + name, "No tests found, exiting with code 0\n" + said]),
];
test.each(RAN)("one count above zero is enough: %s", (_, output) => {
  expect(testCount(output)).toEqual({ ran: true });
});

const UNKNOWN: readonly [name: string, output: string][] = [
  ["a script of its own", "checked everything\n"], ["no output", ""], ["node --test with dots", "\n"], ["the words inside a sentence", "it prints: a No tests found, exiting with code 0"],
  // `node --test | tail -n 5` of a run that passed.
  ["a summary without its first lines", "ℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 2.63"], ["the words of CTest, many times", "tests passed ".repeat(20_000)], ["the same of bun", " 0 fail\nRan 3 tests across 1 file. [28.00ms]"],
];
test.each(UNKNOWN)("without a known count nothing is said: %s", (_, output) => {
  expect(testCount(output)).toBeUndefined();
});

test("a number that no run has is read like any other", () => {
  expect(testCount("Ran 999999999 tests in 0.01s")).toEqual({ ran: true });
});

test("the zero of a runner is that of the whole command only when each part is known", () => {
  const all = (command: string, times = 1): boolean => speaksForAll(command, ".", times);
  for (const command of ["node --test", "npx jest --passWithNoTests", "node --import tsx --test tests/*.test.ts", "bundle exec rspec", "tsc --noEmit && eslint . && mocha", "cd web && jest", "export CI=1 && jest", "mkdir -p out && vite build && c8 node --test", "cargo clippy && cargo test",
    "make test", "turbo run test", "ruby test/a_test.rb", "python3 -m unittest"]) expect(all(command), command).toBe(true);
  expect([all("node --test && jest", 2), all("node --test && jest", 1), all("python -m pytest && go test ./...", 2)]).toEqual([true, false, true]);
  // Go says it once for each package, and a name such as `test-build.js` says nothing about what the file does.
  for (const command of ["node check.js && go test ./...", "node scripts/test-build.js && mocha", "bundle exec ruby smoke.rb && bundle exec rspec", "node all.js --test && node --test", "./smoke.sh && jest", "test \"$(node cli.js)\" = GREEN && node --test", "bun run smoke && bun test", "curl -f localhost && jest"]) expect(all(command, 9), command).toBe(false);
});

test("each runner that ran none is counted", () => {
  expect(testCount(node(0, 0, 0) + "\nNo tests found, exiting with code 0")).toMatchObject({ ran: false, times: 2 });
});
