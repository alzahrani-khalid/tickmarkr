import { expect, test } from "vitest";
import { cannotFail, hidesFailure, speaksForAll, testCount } from "../../src/gates/no-tests.js";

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
  for (const command of ["node --test", "npx jest --passWithNoTests", "node --import tsx --test tests/*.test.ts", "bundle exec rspec", "tsc --noEmit && eslint . && mocha", "jest 2> errors.log", "cd web && jest", "export CI=1 && jest", "mkdir -p out && vite build && c8 node --test", "cargo clippy && cargo test",
    "make test", "turbo run test", "ruby test/a_test.rb", "python3 -m unittest"]) expect(all(command), command).toBe(true);
  expect([all("node --test && jest", 2), all("node --test && jest", 1), all("python -m pytest && go test ./...", 2)]).toEqual([true, false, true]);
  // Go says it once for each package, and a name such as `test-build.js` says nothing about what the file does.
  for (const command of ["node check.js && go test ./...", "node scripts/test-build.js && mocha", "bundle exec ruby smoke.rb && bundle exec rspec", "node all.js --test && node --test", "./smoke.sh && jest", "test \"$(node cli.js)\" = GREEN && node --test", "bun run smoke && bun test", "curl -f localhost && jest"]) expect(all(command, 9), command).toBe(false);
});

test("each runner that ran none is counted", () => {
  expect(testCount(node(0, 0, 0) + "\nNo tests found, exiting with code 0")).toMatchObject({ ran: false, times: 2 });
});

// From real runs on 2026-12-30, each with a failed test. Those of pytest, Go, RSpec and Vitest are from their documentation.
const failedNode = (fail: number, cancelled = 0, mark = "ℹ"): string => ["tests 2", "pass 1", "fail " + fail, "cancelled " + cancelled, "skipped 0", "todo 0"].map((line) => mark + " " + line).join("\n");
const FAILED: readonly [runner: string, output: string, said: string][] = [
  ["node --test", failedNode(1), "ℹ fail 1"], ["node --test, TAP", failedNode(1, 0, "#"), "# fail 1"], ["node --test, stopped", failedNode(0, 1), "ℹ cancelled 1"],
  ["jest", "Test Suites: 1 failed, 1 total\nTests:       1 failed, 1 passed, 2 total\n", "Test Suites: 1 failed, 1 total"],
  ["jest, a file that cannot be read", "Test Suites: 1 failed, 1 passed, 2 total\nTests:       1 passed, 1 total\n", "Test Suites: 1 failed, 1 passed, 2 total"],
  ["vitest, every test", " Test Files  1 passed (1)\n      Tests  1 failed (1)\n", "Tests  1 failed (1)"],
  ["bun", " 1 pass\n 1 fail\nRan 2 tests across 1 file.\n", "1 fail"], ["deno", "FAILED | 1 passed | 1 failed (4ms)\n\nerror: Test failed\n", "FAILED | 1 passed | 1 failed (4ms)"],
  ["cargo", "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n", "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"],
  ["cargo --no-fail-fast, whose last crate passes", "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n" + cargo(1, 0) + "error: 1 target failed:\n", "error: 1 target failed:"],
  ["unittest", "Ran 3 tests in 0.001s\n\nFAILED (failures=1, errors=1)\n", "FAILED (failures=1, errors=1)"], ["minitest, an error", "3 runs, 1 assertions, 0 failures, 1 errors, 0 skips\n", "3 runs, 1 assertions, 0 failures, 1 errors, 0 skips"],
  ["test-unit", "2 tests, 1 assertions, 1 failures, 0 errors, 0 pendings, 0 omissions, 0 notifications\n", "2 tests, 1 assertions, 1 failures, 0 errors, 0 pendings, 0 omissions, 0 notifications"],
  ["rspec", "2 examples, 1 failure\n", "2 examples, 1 failure"], ["rspec, a file that cannot be read", "0 examples, 0 failures, 1 error occurred outside of examples\n", "0 examples, 0 failures, 1 error occurred outside of examples"],
  ["mocha", "  1 passing (4ms)\n  1 failing\n", "1 failing"], ["pytest", "==== 1 failed, 2 passed, 1 warning in 0.12s ====\n", "==== 1 failed, 2 passed, 1 warning in 0.12s ===="], ["pytest, only an error", "1 error in 0.05s\n", "1 error in 0.05s"],
  ["go, one package of two", "FAIL\texample.com/bad\t0.2s\nok  \texample.com/ok\t0.1s\n", "FAIL\texample.com/bad\t0.2s"], ["go, a package that does not compile", "FAIL\texample.com/bad [build failed]\n", "FAIL\texample.com/bad [build failed]"],
  ["one package of two", "packages/a test: ℹ fail 1\npackages/b test: ℹ fail 0\n", "packages/a test: ℹ fail 1"], ["one runner of two", failedNode(1) + "\nTests:       2 passed, 2 total\n", "ℹ fail 1"],
];
test.each(FAILED)("the last word of a runner is that tests failed: %s", (_, output, said) => {
  expect(testCount(output)).toEqual({ ran: true, failed: { said, last: true } });
});
test("a second try takes the first one back, and a second suite does not", () => {
  expect(testCount("Test Suites: 1 failed, 1 total\nTests:       1 failed, 1 total\nTest Suites: 1 passed, 1 total\nTests:       1 passed, 1 total\n")).toEqual({ ran: true, failed: { said: "Test Suites: 1 failed, 1 total", last: false } });
  expect(testCount("FAIL\ta\t0.2s\nok  \ta\t0.2s\n")).toMatchObject({ failed: { last: false } });
  const counts = (command: string): boolean => hidesFailure(command, ".", false);
  expect(["node --test a | tee log && node --test b", "node --test a; node --test b", "jest a || true; jest b", "jest a || { echo failed; }; jest b", "jest || true; jest tests/e2e", "pytest || true && pytest tests/e2e", "node --test a | cat && node --test b || exit 1", "jest a | cat || exit 1; jest b || exit 1", "jest a | cat && mocha || curl -d failed example.com", "node --test a; node --test b || node --test b"].filter((command) => !counts(command))).toEqual([]);
  const several = ["pnpm -r test | tee log", "pnpm --filter ./packages test || true", "npm test --workspaces --if-present | tee log", "yarn workspaces foreach -A run test | cat", "cargo test --workspace --no-fail-fast | tee log", "npx turbo run test | tee log", "{ nx run-many -t test; } 2>&1 | tee log"];
  const unread = (command: string): boolean => hidesFailure(command, "/no/such/folder", false); // where the packages can be read, each one is a part of its own
  expect(several.filter((command) => !unread(command))).toEqual([]);
  expect([...several.map((command) => command.replace(/ (?:\||2>).*/, "").replace("{ nx", "nx")), "npm test | tee log", "jest --runInBand | tee log", "pytest -r a | tee log"].filter(unread)).toEqual([]);
  // A test of a single run can print the summary of another program.
  expect(["jest || jest --onlyFailures", "CI=1 pytest --cov || pytest --lf", "npm test || (sleep 5; npm test)", "sh -ec 'node --test || node --test'", "node --test | tee log", "node --test"].filter(counts)).toEqual([]);
});

test("what stands behind the tests can hide that they failed", () => {
  const hides = ["node --test | tee log", "node --test || true", "node --test; echo done", "jest & wait", "sh -c 'node --test | tee log'", "bash -c \"jest; echo done\"", "tsc && jest | tee log", "command node --test | cat", "source run-tests.sh | cat", "npm ci; command jest; echo done"], shows = ["node --test", "tsc && jest", "rm -rf out; jest", "jest 2>&1", "jest && echo done | tee log", "sh -c 'node --test'", "mkdir -p out || true; jest", "npm install -g chomp; chomp test", "tsc; node --test", "npm ci || npm install; jest"];
  expect(hides.filter((command) => !hidesFailure(command, "."))).toEqual([]);
  expect(shows.filter((command) => hidesFailure(command, "."))).toEqual([]);
});
test("a command that ends with 0 whatever the tests do", () => {
  const never = ["mvn test | tee log", "make test || true", "./test.sh; echo done", "./test.sh; exit 0", "mvn test 2>&1 | tee log | tail -n 20", "make test || echo failed", "make test; sleep 1", "cd packages/app && make test; cd ../..", "make test | tee log; unset CI", "make test &",  "make test || true; tsc", "tsc && (jest > test.log 2>&1 || true)", "npm run build && make test | tee test.log", "eslint . && npm ci && make test | cat", "jest 2>&1 | tee test.log > /dev/null", "jest > test.log 2>&1 || echo failed > errors.log", "sh -c 'make test | tee log'", "sh -ce 'make test | tee log'", "sh -ec 'make test | tee log'", "set -e; make test | tee log", "set -e; make test || true; echo done"];
  const can = ["mvn test", "set -o pipefail; mvn test | tee log", "bash -eo pipefail -c 'mvn test | tee log'", "set -e; ./test.sh; echo done", "sh -c \"set -e; ./test.sh; echo done\"", "sh -ce './test.sh; echo done'", "set -o errexit; ./test.sh; cat log | head", "set -e; node --test -t 'unit|e2e'; echo done", "bash -o pipefail -c 'make test | tee log'",  "mvn test | tee log; exit ${PIPESTATUS[0]}", "./test.sh; code=$?; echo done; exit $code",
    "make test && echo done | tee log", "make test || exit 1", "mvn test | grep -q SUCCESS", "echo start; mvn test", "docker compose up -d; make test", "echo a; echo b", "V=$(git describe) make test", "node check.js && make test | tee log", "make test > test.log", "tsc && eslint .", "cd packages/app; make test", "set -e; make test; cd ..", "cd ..", ""];
  expect(never.filter((command) => !cannotFail(command, "."))).toEqual([]);
  expect(can.filter((command) => cannotFail(command, "."))).toEqual([]);
});
