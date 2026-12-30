import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { type Baseline, captureBaseline, compareToBaseline, freshFailures, stoppedCommand, unlistedCommands } from "../../src/gates/baseline.js";
import { listedFailures, ranToTheEnd, readListing } from "../../src/gates/listed-failures.js";
import { verifyIntegrationTip } from "../../src/run/merge.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// v2.59.0. What RSpec 3.13, Minitest 6.1, test-unit 3.7, Swift 6.4 (XCTest and Swift Testing) and Bun 1.3 printed, shortened to the lines
// around each failure. Before, each of these passed the test gate with a newly broken test wherever another test had failed at the base.
const COMMANDS = { test: "cat output.txt; exit 1" };
const project = () => makeRepo({ "output.txt": "" });
async function gate(repo: string, baseline: Baseline, output: string) {
  writeFileSync(join(repo, "output.txt"), output);
  return (await compareToBaseline(repo, COMMANDS, baseline, ["test"]))[0]!;
}
async function based(output: string) {
  const repo = project(), said = vi.spyOn(console, "error").mockImplementation(() => {});
  writeFileSync(join(repo, "output.txt"), output);
  const baseline = await captureBaseline(repo, COMMANDS);
  said.mockRestore();
  return { repo, baseline };
}
const ids = (output: string) => listedFailures(output.split("\n")).map(({ id }) => id);

const rspec = (...tests: [file: string, title: string, got: number][]) => `${"F".repeat(tests.length)}...

Failures:

${tests.map(([file, title, got], i) => `  ${i + 1}) ${title}
     Failure/Error: expect(add(1, 1)).to eq(9)

       expected: 9
            got: ${got}

       (compared using ==)
     # ${file}:4:in 'block (2 levels) in <top (required)>'
`).join("\n")}
Finished in 0.01194 seconds (files took 0.09549 seconds to load)
${tests.length + 3} examples, ${tests.length} failure${tests.length > 1 ? "s" : ""}

Failed examples:

${tests.map(([file, title], i) => `rspec ${file}:${3 + 4 * i} # ${title}`).join("\n")}

`;
const minitest = (...tests: [title: string, actual: number][]) => `Run options: --seed ${1000 + tests.length}

# Running:

${"F".repeat(tests.length)}..

Finished in 0.000531s, 7532.9571 runs/s, 7532.9571 assertions/s.

${tests.map(([title, actual], i) => `  ${i + 1}) Failure:
${title} [test/a_test.rb:${5 + i}]:
Expected: 9
  Actual: ${actual}
`).join("\n")}
${tests.length + 2} runs, 4 assertions, ${tests.length} failures, 0 errors, 0 skips
`;
const swift = (...tests: [file: string, name: string][]) => `Build complete! (4.49 sec)
Test Suite 'All tests' started at 2026-12-29 16:36:58.168.
Test Suite 'All tests' passed at 2026-12-29 16:36:58.169.
	 Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.001) seconds
◇ Test run started.
↳ Testing Library Version: 2503
◇ Test fine() started.
${tests.map(([, name]) => `◇ Test ${name} started.`).join("\n")}
✔ Test fine() passed after 0.001 seconds.
${tests.map(([file, name], i) => `✘ Test ${name} recorded an issue at ${file}:${4 + i}:21: Expectation failed: add(1, 1) == 9
↳ add(1, 1) == 9 → false`).join("\n")}
${tests.map(([, name]) => `✘ Test ${name} failed after 0.001 seconds with 1 issue.`).join("\n")}
✘ Test run with 4 tests in 0 suites failed after 0.001 seconds with ${tests.length} issues.
Note: Some test targets reported failures:
  - DemoTests (Swift Testing)
`;
const xctest = (...names: string[]) => `Test Suite 'LegacyTests' started at 2026-12-29 16:39:55.529.
Test Case '-[DemoTests.LegacyTests testFine]' started.
Test Case '-[DemoTests.LegacyTests testFine]' passed (0.002 seconds).
${names.map((name, i) => `Test Case '-[DemoTests.LegacyTests ${name}]' started.
/p/Tests/DemoTests/T.swift:${15 + i}: error: -[DemoTests.LegacyTests ${name}] : XCTAssertEqual failed: ("2") is not equal to ("3")
Test Case '-[DemoTests.LegacyTests ${name}]' failed (1.3${i} seconds).`).join("\n")}
Test Suite 'LegacyTests' failed at 2026-12-29 16:39:56.887.
	 Executed 3 tests, with ${names.length} failures (0 unexpected) in 1.358 (1.358) seconds
`;
const testUnit = (...tests: string[]) => `Loaded suite test/u_test
Started
${tests.map((name) => `F
===============================================================================
Failure: ${name}
test/u_test.rb:3:in 'CartTest#test_old'
  => 3:   def test_old = assert_equal(3, 2)
<3> expected but was
<2>
===============================================================================
`).join("")}Finished in 0.005769 seconds.
-------------------------------------------------------------------------------
3 tests, 2 assertions, ${tests.length} failures, 0 errors, 0 pendings, 0 omissions, 0 notifications
`;

// The next three are not installed here. This is what their documentation shows.
const phpunit = (...tests: string[]) => `PHPUnit 11.5.2 by Sebastian Bergmann and contributors.\n\n${"F".repeat(tests.length)}..   4 / 4 (100%)\n\nTime: 00:00.012, Memory: 8.00 MB\n\nThere ${tests.length > 1 ? `were ${tests.length} failures` : "was 1 failure"}:\n\n`
  + tests.map((name, i) => `${i + 1}) ${name}\nFailed asserting that 2 matches expected 3.\n\n/p/tests/CartTest.php:${9 + i}\n`).join("\n") + `\nFAILURES!\nTests: 4, Assertions: 4, Failures: ${tests.length}.\n`;
const CHROME = "Chrome Headless 131.0.0.0 (Linux x86_64)";
const karma = (...tests: string[]) => `${tests.map((name, i) => `${CHROME} ${name} FAILED\n\tError: offline\n\t    at <Jasmine>\n\t    at UserContext.<anonymous> (cart.spec.ts:${7 + i}:9)\n${CHROME}: Executed ${i + 1} of 3 (${i + 1} FAILED) (0.012 secs / 0.005 secs)\n`).join("")}TOTAL: ${tests.length} FAILED, ${3 - tests.length} SUCCESS\n`;
const jasmine = (...tests: string[]) => `Randomized with seed 7${tests.length}\nStarted\n${"F".repeat(tests.length)}..\n\nFailures:\n${tests.map((name, i) => `${i + 1}) ${name}\n  Message:\n    Error: offline\n  Stack:\n        at <Jasmine>\n        at UserContext.<anonymous> (/p/spec/cart.js:${3 + i}:9)\n`).join("")}\n3 specs, ${tests.length} failure${tests.length > 1 ? "s" : ""}\nFinished in 0.01 seconds\n`;

/** The base with one old failure; the old one again, another way round; a new one beside it; and a new one in its place. */
const RUNNERS: Record<string, { old: string; again: string; both: string; other: string; added: string }> = {
  RSpec: { old: rspec(["./spec/a_spec.rb", "Cart is old", 2]), again: rspec(["./spec/a_spec.rb", "Cart is old", 3]), both: rspec(["./spec/b_spec.rb", "Cart is new", 2], ["./spec/a_spec.rb", "Cart is old", 2]),
    other: rspec(["./spec/a_spec.rb", "Cart is new", 2]), added: "Cart is new" },
  Minitest: { old: minitest(["ATest#test_old", 2]), again: minitest(["ATest#test_old", 3]), both: minitest(["BTest#test_new", 2], ["ATest#test_old", 2]), other: minitest(["ATest#test_new", 2]), added: "#test_new" },
  "test-unit": { old: testUnit("test_old(CartTest)"), again: testUnit("test_old(CartTest)"), both: testUnit("test: with words(CartTest): <false> is not true.", "test_old(CartTest)"),
    other: testUnit("test: with words(CartTest)"), added: "test: with words(CartTest)" },
  "Swift Testing": { old: swift(["A.swift", "old()"]), again: swift(["A.swift", "old()"]).replaceAll("0.001", "0.123").replaceAll("✘", "\u{100185}").replaceAll("✔", "\u{100060}").replaceAll("◇", "\u{1007C8}"),
    both: swift(["B.swift", "\"is new\""], ["A.swift", "old()"]), other: swift(["B.swift", "old()"]), added: "B.swift › " },
  PHPUnit: { old: phpunit("Tests\\CartTest::testOld"), again: phpunit("Tests\\CartTest::testOld").replace("matches expected 3", "matches expected 4"), both: phpunit("Tests\\CartTest::testNew with data set #0 (1, 2)", "Tests\\CartTest::testOld"),
    other: phpunit("Tests\\CartTest::testNew"), added: "Tests\\CartTest::testNew" },
  Karma: { old: karma("Cart is old"), again: karma("Cart is old").replaceAll("131.0.0.0", "132.0.1.0"), both: karma("Cart is new", "Cart is old"), other: karma("Cart is new"), added: "Chrome Headless (Linux x#) › Cart is new — Error: offline" },
  Jasmine: { old: jasmine("Cart is old"), again: jasmine("Cart is old").replace("offline", "online"), both: jasmine("Cart is new", "Cart is old"), other: jasmine("Cart is new"), added: "FAIL Cart is new — Error: offline" },
  XCTest: { old: xctest("testOld"), again: xctest("testOld").replaceAll("1.30", "2.51"), both: xctest("testNew", "testOld"), other: xctest("testNew"), added: "DemoTests.LegacyTests.testNew" },
};

describe.each(Object.entries(RUNNERS))("%s", (_name, { old, again, both, other, added }) => {
  test("an old failure passes, and a new one beside it or in its place is named", async () => {
    const { repo, baseline } = await based(old);
    expect(baseline.commands.test!.listedFailures).toHaveLength(1);
    expect(baseline.warnings).toBeUndefined();
    for (const output of [old, again]) expect(await gate(repo, baseline, output)).toMatchObject({ pass: true, details: "exit 1 but only pre-existing failures (forgiven)" });
    for (const output of [both, other]) {
      const red = await gate(repo, baseline, output);
      expect(red).toMatchObject({ pass: false, details: expect.stringContaining(added) });
      expect(red.details).toMatch(/^FAIL .*(?:new|New|with words|B\.swift)/m);
    }
    expect(ids(both)).toHaveLength(2);
    expect(ids(both)).toContain(baseline.commands.test!.listedFailures![0]);
  });

  test("the last check of a run forgives the old failure by name too", async () => {
    const { repo, baseline } = await based(old);
    const [tip] = await verifyIntegrationTip(repo, COMMANDS, makeTestTempDir("tip-"), baseline);
    expect(tip).toMatchObject({ gate: "test", pass: true });
    writeFileSync(join(repo, "output.txt"), both);
    expect((await verifyIntegrationTip(repo, COMMANDS, makeTestTempDir("tip-"), baseline))[0]).toMatchObject({ pass: false });
  });

  test("a run that broke off before its end is no old failure", async () => {
    const { repo, baseline } = await based(old);
    expect(ranToTheEnd(old.split("\n"))).toBe(true);
    expect(await gate(repo, baseline, "bin/start:3:in 'require': cannot load such file -- cart (LoadError)\n")).toMatchObject({ pass: false, details: expect.stringContaining("the command failed before it had run the tests") });
  });
});

test("RSpec: examples of the same name, a hook and a file that does not load are each told apart", () => {
  const shared = rspec(["./spec/x_spec.rb", "Cart behaves like a sum adds up", 1]).replace(/^rspec .*$/m, "rspec './spec/x_spec.rb[1:2:1]' # Cart behaves like a sum adds up\nrspec './spec/x_spec.rb[1:3:1]' # Cart behaves like a sum adds up");
  expect(ids(shared)).toEqual(Array(2).fill("rspec: ./spec/x_spec.rb › Cart behaves like a sum adds up"));
  const outside = "\nAn error occurred in an `after(:context)` hook.\nFailure/Error: after(:all) { raise 'late' }\n\nRuntimeError:\n  late\n# ./spec/x_spec.rb:22:in 'block'\n\n\n";
  expect(listedFailures((outside + rspec(["./spec/a_spec.rb", "Cart is old", 2])).split("\n")).map(({ line }) => line)).toEqual([
    "FAIL ./spec/x_spec.rb › error in `after(:context)` hook — RuntimeError: late", "FAIL ./spec/a_spec.rb › Cart is old — expected: 9 got: 2"]);
  const load = "An error occurred while loading ./spec/y_spec.rb.\nFailure/Error: raise 'cannot load'\n\nRuntimeError:\n  cannot load\n# ./spec/y_spec.rb:1:in '<top (required)>'\n\n\nFinished in 0.00003 seconds (files took 0.67 seconds to load)\n0 examples, 0 failures, 1 error occurred outside of examples\n";
  expect(ids(load)).toEqual(["rspec: ./spec/y_spec.rb does not load"]);
  expect(ids("While loading ./spec/b_spec.rb a `raise SyntaxError` occurred, RSpec will now quit.\nFailure/Error: x\n\nSyntaxError:\n  no end\n" + rspec(["./spec/a_spec.rb", "Cart is old", 2]))).toContain("rspec: ./spec/b_spec.rb does not load");
  // Nothing else ran, so nothing is known of the rest.
  expect(stoppedCommand("bundle exec rspec", load, "/p")).toMatchObject({ line: "0 examples, 0 failures, 1 error occurred outside of examples" });
  expect(stoppedCommand("bundle exec rspec", rspec(["./spec/a_spec.rb", "Cart is old", 2]), "/p")).toBeUndefined();
});

test("Minitest: an error, a spec that moved and what Rails prints", () => {
  expect(ids("  4) Error:\nCartTest#test_raises:\nArgumentError: boom\n    test/m_test.rb:4:in 'x'\n\n6 runs, 4 assertions, 4 failures, 1 errors, 1 skips\n")).toEqual(["minitest: CartTest#test_raises"]);
  expect(ids("100) Failure:\nCartTest#test_a [test/m_test.rb:4]:\nno\n\n600 runs, 4 assertions, 100 failures, 0 errors, 1 skips\n")).toEqual(["minitest: CartTest#test_a"]);
  const spec = (nth: string) => ids(minitest([`Cart::nested one#test_${nth}_is deep`, 2]));
  expect(spec("0001")).toEqual(spec("0002"));
  const rails = "Failure:\nCartTest#test_total [test/models/cart_test.rb:7]:\nExpected: 3\n  Actual: 2\n\n\nbin/rails test test/models/cart_test.rb:5\n\nError: printed by a script\n\n9 runs, 9 assertions, 1 failures, 0 errors, 0 skips\n";
  expect(ids(rails)).toEqual(["minitest: CartTest#test_total"]);
});

test("Swift: a test that brings the run down is named, and the rest is known to be missing", async () => {
  const crash = `error: Process '/x/swiftpm-testing-helper /p/DemoTests' exited with unexpected signal code 5
◇ Test run started.
◇ Test old() started.
◇ Test crashes() started.
✘ Test old() recorded an issue at A.swift:4:21: Expectation failed: add(1, 1) == 9
✘ Test old() failed after 0.001 seconds with 1 issue.
DemoTests/T.swift:5: Fatal error: boom`;
  expect(ids(crash)).toEqual(["swift: A.swift › old()", "swift: crashes()"]);
  const { repo, baseline } = await based(swift(["A.swift", "old()"]));
  expect(await gate(repo, baseline, crash)).toMatchObject({ pass: false, details: expect.stringContaining("FAIL crashes() — it started and never ended") });
  expect(stoppedCommand("swift test", crash, "/p")).toEqual({ line: "exited with unexpected signal code 5" });
  expect(ids("Test Case '-[DemoTests.LegacyTests testCrash]' started.\nSwift/ContiguousArrayBuffer.swift:695: Fatal error: Index out of range\n")).toEqual(["xctest: DemoTests.LegacyTests.testCrash"]);
  expect(ids(swift(["A.swift", '"a \\"skipped after\\" test"']))).toEqual(['swift: A.swift › "a \\"skipped after\\" test"']);
  // A test that is run again and passes is none.
  expect(ids("Test Case 'CartTests.testAdds' started (Iteration 1 of 2).\nTest Case 'CartTests.testAdds' failed (0.1 seconds).\nTest Case 'CartTests.testAdds' started (Iteration 2 of 2).\nTest Case 'CartTests.testAdds' passed (0.1 seconds).\n")).toEqual([]);
  // xcodebuild
  expect(ids("Test case 'CartTests.testAdds()' failed on 'My Mac - xctest (412)' (0.002 seconds)")).toEqual(["xctest: CartTests.testAdds()"]);
  expect(ids(swift(["A.swift", "old()"]).replace("✘ Test old() failed", "━ Test known() passed after 0.001 seconds with 1 known issue.\n✘ Suite \"A cart\" failed after 0.001 seconds with 1 issue.\n✘ Test old() failed").replace("old() recorded an issue at", "old() recorded an issue with 1 argument n → 3 at"))).toEqual(["swift: A.swift › old()"]);
});

test("a file that Bun cannot load is a failure of its own", async () => {
  const old = "tests/a.test.ts:\nerror: expect(received).toBe(expected)\n\nExpected: 3\nReceived: 2\n\n(fail) A > is old [0.21ms]\n";
  const broken = "tests/b.test.ts:\n\n# Unhandled error between tests\n-------------------------------\n1 | const = 1;\n          ^\nerror: Expected identifier but found \"=\"\n    at /p/tests/b.test.ts:1:7\n-------------------------------\n\n\n";
  const { repo, baseline } = await based(`${old}\n 3 pass\n 1 fail\nRan 4 tests across 2 files. [92.00ms]\n`);
  const red = await gate(repo, baseline, `${broken}${old}\n 1 pass\n 2 fail\n 1 error\nRan 3 tests across 2 files. [22.00ms]\n`);
  expect(red).toMatchObject({ pass: false, details: expect.stringContaining('FAIL tests/b.test.ts › error outside a test — error: Expected identifier but found "="') });
  expect(red.details).not.toContain("is old");
});

// Go 1.26 and Cargo 1.99. A panic of Go names its test; os.Exit and an abort say nothing of the tests that were left out.
const go = (cut: boolean) => `--- FAIL: TestSub (0.00s)
    --- FAIL: TestSub/one_case (0.00s)
        c_test.go:5: no
${cut ? "" : "FAIL\n"}FAIL\tdemo/c\t0.2${cut ? 38 : 51}s
ok  \tdemo/d\t0.244s
FAIL\tdemo/b [build failed]
FAIL
`;
const cargo = (how = "") => `running 3 tests
test a_old ... FAILED
${how ? "" : "\nfailures:\n    a_old\n\ntest result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\n"}error: test failed, to rerun pass \`--test a\`
${how && `\nCaused by:\n  process didn't exit successfully: \`/p/target/debug/deps/a-ac3a5f868a8d9d9e\` (${how})\n`}     Running tests/b.rs (target/debug/deps/b-75146bb2332d339a)
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: 1 target failed:
    \`--test a\`
`;
test.each([
  ["Go", go(false), go(true), "FAIL demo/c ended before its last test"],
  ["Cargo", cargo(), cargo("signal: 6, SIGABRT: process abort signal"), "FAIL --test a ended before its last test — signal: 6, SIGABRT: process abort signal"],
  ["Cargo, with an exit of its own", cargo(), cargo("exit status: 3"), "FAIL --test a ended before its last test — exit status: 3"],
])("%s: a test that ends the whole program is a failure of its own beside an old one", async (_name, whole, cut, line) => {
  const { repo, baseline } = await based(whole);
  expect(await gate(repo, baseline, whole)).toMatchObject({ pass: true });
  expect(await gate(repo, baseline, cut)).toMatchObject({ pass: false, details: expect.stringContaining(line) });
  // An old one is forgiven.
  const old = await based(cut);
  expect(await gate(old.repo, old.baseline, cut)).toMatchObject({ pass: true });
  expect(ids(cargo("exit status: 101"))).toEqual([]);
});

test("Go: where the test that ended the program is repaired, the other old failures stay old", async () => {
  const { repo, baseline } = await based(go(true));
  expect(baseline.commands.test!.listedFailures).toEqual(["go: demo/c ended before its last test"]);
  expect(await gate(repo, baseline, go(false))).toMatchObject({ pass: true });
});

test("Cargo and Swift build everything first, so what does not compile leaves all tests out", () => {
  const cargo = 'error[E0308]: mismatched types\nerror: could not compile `demo` (test "b") due to 1 previous error; 1 warning emitted\n';
  for (const command of ["cargo test --no-fail-fast", "cargo nextest run", "cargo +nightly test"]) expect(stoppedCommand(command, cargo, "/p")).toEqual({ line: expect.stringContaining("could not compile `demo`") });
  expect(stoppedCommand("cargo clippy --keep-going", cargo, "/p")).toBeUndefined();
  expect(stoppedCommand("swift test", "error: Build failed\nerror: fatalError\n", "/p")).toEqual({ line: "error: Build failed" });
});

describe("output in no form that is known", () => {
  // The bracketed lines are Maven's, the next ones ExUnit's, and the last is a script of the project's own.
  const exunit = (...tests: string[]) => `Running ExUnit with seed: 1${tests.length}, max_cases: 8\n\n..\n\n${tests.map((name, i) => `  ${i + 1}) test ${name} (CartTest)\n     test/cart_test.exs:${5 + i}\n     Assertion with == failed\n     code:  assert add(1, 1) == 3\n     left:  2\n     right: 3\n     stacktrace:\n       test/cart_test.exs:${6 + i}: (test)\n`).join("\n")}\nFinished in 0.02 seconds (0.00s async, 0.02s sync)\n4 tests, ${tests.length} failure${tests.length > 1 ? "s" : ""}\n`;
  const maven = (...tests: string[]) => `[INFO] Results:\n[INFO]\n[ERROR] Failures:\n${tests.map((name) => `[ERROR]   CartTest.${name}:12 expected: <3> but was: <2>`).join("\n")}\n[INFO]\n[ERROR] Tests run: 4, Failures: ${tests.length}, Errors: 0, Skipped: 0\n`;
  const script = (...tests: string[]) => `checking 4 things\n${["reads an error", ...tests].map((name, i) => i ? `${name} is broken: assertion` : `${name} ... ok`).join("\n")}\n${tests.length} failed\n`;

  test.each(Object.entries({ exunit, maven, script }))("%s: a new failure is red, beside the old one and in its place, and the old one passes", async (_name, print) => {
    const { repo, baseline } = await based(print("testOld"));
    expect(baseline.commands.test!.listedFailures).toEqual([]);
    const old = await gate(repo, baseline, print("testOld").replaceAll("0.012", "1.250"));
    expect(old).toMatchObject({ pass: true, details: expect.stringContaining("beside the base's, it has no new line about a failure") });
    const two = (await based(print("testOther", "testOld")));
    for (const output of [print("testOld", "testOther"), print("testOld")]) expect(await gate(two.repo, two.baseline, output)).toMatchObject({ pass: true });
    for (const output of [print("testOld", "testNew"), print("testNew", "testOld"), print("testNew")]) {
      expect(await gate(repo, baseline, output)).toMatchObject({ pass: false, details: expect.stringMatching(/speaks of a failure that was not in it at the base:[^]*testNew/) });
    }
  });

  test("a repaired failure, another order and more tests that pass are no new failure", async () => {
    const { repo, baseline } = await based(script("testOld", "testOther"));
    for (const output of [script("testOld"), script("testOther", "testOld"), script("testOld", "testOther").replace("checking", "✓ reads an exception (3 ms)\nhandles a failure ... ok\nok 7 - throws an error\n\nchecking")]) {
      expect(await gate(repo, baseline, output)).toMatchObject({ pass: true });
    }
  });

  // Each in the form of its tool: the base, then what is fine, such as one of two failures repaired or a new warning, and then what is not.
  const eslint = (name: string, how = "error") => `\n/p/src/${name}.js\n  1:7  ${how}  'x' is assigned a value but never used  no-unused-vars\n`;
  const stylelint = (name: string, sign = "✖") => `\n${name}.css\n  1:3  ${sign}  Empty block  block-no-empty\n`;
  const LINT: Record<string, { base: string; good: string[]; bad: string[] }> = {
    "Prettier in a script of pnpm": { base: "Checking formatting...\n[warn] a.ts\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.\n\u2009ELIFECYCLE\u2009 Command failed with exit code 1.",
      good: [], bad: ["Checking formatting...\n[warn] a.ts\n[warn] b.ts\n[warn] Code style issues found in 2 files. Run Prettier with --write to fix.\n\u2009ELIFECYCLE\u2009 Command failed with exit code 1."] },
    "ESLint and Prettier": { base: "\n/p/src/b.js\n  1:7  error  'b' is assigned a value but never used  no-unused-vars\n\n✖ 1 problem (1 error, 0 warnings)\n\n[warn] src/a.ts\n[warn] src/c.ts\n[warn] Code style issues found in 2 files. Run Prettier with --write to fix.",
      good: ["[warn] src/a.ts\n[warn] src/c.ts\n[warn] Code style issues found in 2 files. Run Prettier with --write to fix.",
        "\n/p/src/b.js\n  1:7  error  'b' is assigned a value but never used  no-unused-vars\n\n✖ 1 problem (1 error, 0 warnings)\n",
        "\n/p/src/b.js\n  1:7  error  'b' is assigned a value but never used  no-unused-vars\n\n/p/src/d.js\n  3:7  warning  Unexpected console statement  no-console\n\n✖ 1 problem (1 error, 0 warnings)\n\n[warn] src/a.ts\n[warn] Code style issues found in the above file. Run Prettier with --write to fix."],
      bad: ["\n/p/src/b.js\n  1:7  error  'b' is assigned a value but never used  no-unused-vars\n\n✖ 1 problem (1 error, 0 warnings)\n\n[warn] src/a.ts\n[warn] src/b.ts\n[warn] Code style issues found in 2 files. Run Prettier with --write to fix."] },
    Ruff: { base: "F401 [*] `os` imported but unused\n --> app.py:1:8\n  |\n1 | import os\n  |        ^^\n  |\nhelp: Remove unused import: `os`\n\nFound 1 error.\n[*] 1 fixable with the `--fix` option.",
      good: ["F401 [*] `os` imported but unused\n --> app.py:4:8\n  |\n3 | expected = 'an error'\n4 | import os\n  |        ^^\n  |\nhelp: Remove unused import: `os`\n\nFound 1 error.\n[*] 1 fixable with the `--fix` option."],
      bad: ["F821 Undefined name `missing`\n --> app.py:1:7\n  |\n1 | print(missing)\n  |       ^^^^^^^\n  |\n\nFound 1 error."] },
    Black: { base: "would reformat /p/a.py\nwould reformat /p/b.py\n\nOh no! 💥 💔 💥\n2 files would be reformatted.",
      good: ["would reformat /p/b.py\n\nOh no! 💥 💔 💥\n1 file would be reformatted, 1 file would be left unchanged."], bad: ["would reformat /p/a.py\nwould reformat /p/ok.py\n\nOh no! 💥 💔 💥\n2 files would be reformatted, 1 file would be left unchanged."] },
    Clippy: { base: "error: unneeded `return` statement\n --> src/a.rs:2:5\n  |\n2 |     return 1;\n  |     ^^^^^^^^\n\nerror: could not compile `demo` (lib) due to 1 previous error",
      good: ["   Compiling thiserror v1.0.61\n   Compiling fail-fast v1.0.0\nwarning: unused variable: `x`\n --> src/b.rs:9:5\n\nerror: unneeded `return` statement\n --> src/a.rs:7:5\n  |\n7 |     return 1;\n  |     ^^^^^^^^\n\nwarning: `demo` (lib) generated 1 warning\nerror: could not compile `demo` (lib) due to 1 previous error; 1 warning emitted"],
      bad: ["error: unneeded `return` statement\n --> src/a.rs:2:5\n\nerror: this could be a `const`\n --> src/ok.rs:2:5\n\nerror: could not compile `demo` (lib) due to 2 previous errors"] },
    "a linter that fails on warnings": { base: "lib/a.dart:3:8 warning unused import\n1 issue found.", good: ["lib/a.dart:9:8 warning unused import\n1 issue found."], bad: ["lib/a.dart:3:8 warning unused import\nlib/b.dart:3:8 warning unused import\n2 issues found."] },
    "two packages": { base: "a:lint: [warn] src/index.ts\nb:lint: All matched files use Prettier code style!", good: [], bad: ["b:lint: [warn] src/index.ts\na:lint: All matched files use Prettier code style!"] },
    "ESLint, with one of two repaired": { base: `${eslint("a")}${eslint("b")}\n✖ 2 problems (2 errors, 0 warnings)\n`,
      good: [`${eslint("b")}\n✖ 1 problem (1 error, 0 warnings)\n`, `${eslint("a")}${eslint("b")}${eslint("c", "warning")}\n✖ 3 problems (2 errors, 1 warning)\n`],
      bad: [`${eslint("b")}${eslint("c")}\n✖ 2 problems (2 errors, 0 warnings)\n`, `${eslint("c")}\n✖ 1 problem (1 error, 0 warnings)\n`] },
    "ESLint, with more warnings than it may have": { base: `${eslint("a", "warning")}${eslint("b", "warning")}\n✖ 2 problems (0 errors, 2 warnings)\n\nESLint found too many warnings (maximum: 0).\n`,
      good: [`${eslint("b", "warning")}\n✖ 1 problem (0 errors, 1 warning)\n\nESLint found too many warnings (maximum: 0).\n`],
      bad: [`${eslint("b", "warning")}${eslint("c", "warning")}\n✖ 2 problems (0 errors, 2 warnings)\n\nESLint found too many warnings (maximum: 0).\n`, `${eslint("a", "warning")}${eslint("b", "warning")}${eslint("c")}\n✖ 3 problems (1 error, 2 warnings)\n`] },
    "ESLint, with errors repaired and the warnings left": { base: `${eslint("a")}${eslint("b", "warning")}\n✖ 2 problems (1 error, 1 warning)\n\nESLint found too many warnings (maximum: 0).\n`,
      good: [`${eslint("b", "warning")}\n✖ 1 problem (0 errors, 1 warning)\n\nESLint found too many warnings (maximum: 0).\n`], bad: [] },
    "Stylelint, with one of two repaired": { base: `${stylelint("a")}${stylelint("b")}\n✖ 2 problems (2 errors, 0 warnings)\n`,
      good: [`${stylelint("b")}\n✖ 1 problem (1 error, 0 warnings)\n`, `${stylelint("a")}${stylelint("b")}${stylelint("c", "⚠")}\n✖ 3 problems (2 errors, 1 warning)\n`],
      bad: [`${stylelint("b")}${stylelint("c")}\n✖ 2 problems (2 errors, 0 warnings)\n`] },
    "ESLint, with a warning that speaks of an error": { base: "/p/src/errors/a.js\n  1:1  error  'foo' is not defined  no-undef\n  2:7  warning  'error' is assigned a value but never used  no-unused-vars\n\n✖ 2 problems (1 error, 1 warning)\n",
      good: ["/p/src/errors/a.js\n  2:7  warning  'error' is assigned a value but never used  no-unused-vars\n\n✖ 1 problem (0 errors, 1 warning)\n"],
      bad: ["/p/src/errors/a.js\n  2:7  warning  'error' is assigned a value but never used  no-unused-vars\n\n/p/src/b.js\n  2:7  warning  'x' is assigned a value but never used  no-unused-vars\n\n✖ 2 problems (0 errors, 2 warnings)\n"] },
    "ESLint in two packages at once": { base: "a:lint: /p/a/a.ts\na:lint:   1:1  error  Unexpected var  no-var\nb:lint: /p/b/b.ts\nb:lint:   2:1  error  Unexpected var  no-var\n",
      good: ["a:lint: /p/a/a.ts\nb:lint: /p/b/b.ts\na:lint:   1:1  error  Unexpected var  no-var\nb:lint:   2:1  error  Unexpected var  no-var\n"], bad: ["a:lint: /p/a/a.ts\nb:lint: /p/b/c.ts\na:lint:   1:1  error  Unexpected var  no-var\nb:lint:   2:1  error  Unexpected var  no-var\n"] },
    "Stylelint, with the warning above an error repaired": { base: "a.css\n  1:1  ⚠  Some warning  some-rule\n  2:3  ✖  Empty block  block-no-empty\n\n✖ 2 problems (1 error, 1 warning)\n",
      good: ["a.css\n  2:3  ✖  Empty block  block-no-empty\n\n✖ 1 problem (1 error, 0 warnings)\n"], bad: ["b.css\n  2:3  ✖  Empty block  block-no-empty\n\n✖ 1 problem (1 error, 0 warnings)\n"] },
    Biome: { base: `src/a.ts:9:7  lint/suspicious/x  FIXABLE  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n  × This is an unexpected use.\n  \n    2 │   an error;\n  > 3 │   debugger;\n      │   ^^^\n`, good: [`src/a.ts:10:7  lint/suspicious/x  FIXABLE  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n  × This is an unexpected use.\n  \n    2 │   an error;\n  > 3 │   debugger;\n      │   ^^^\n`, `src/a.ts:9:7  lint/suspicious/x  FIXABLE  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n  × This is an unexpected use.\n  \n    2 │   an error;\n  > 3 │   debugger;\n      │   ^^^\n` + `src/b.ts:9:7  lint/suspicious/x  FIXABLE  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n  ! This variable is unused.\n  \n    2 │   an error;\n  > 3 │   debugger;\n      │   ^^^\n`],
      bad: [`src/b.ts:9:7  lint/suspicious/x  FIXABLE  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n  × This is an unexpected use.\n  \n    2 │   an error;\n  > 3 │   debugger;\n      │   ^^^\n`, `src/a.ts:9:7  lint/suspicious/x  FIXABLE  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n  × This is another one.\n  \n    2 │   an error;\n  > 3 │   debugger;\n      │   ^^^\n`] },
    "Oxlint with frames": { base: "  × eslint(no-debugger): `debugger` statement is not allowed\n   ╭─[src/a.ts:3:1]\n 3 │ debugger;\n   · ─────────\n   ╰────\n\nFound 0 warnings and 1 error.\n",
      good: ["  × eslint(no-debugger): `debugger` statement is not allowed\n   ╭─[src/a.ts:7:1]\n 7 │ debugger;\n   · ─────────\n   ╰────\n\n  ⚠ eslint(no-console): Unexpected console statement.\n   ╭─[src/b.ts:3:1]\n 3 │ console.log(1);\n   ╰────\n\nFound 1 warning and 1 error.\n"],
      bad: ["  × eslint(no-debugger): `debugger` statement is not allowed\n   ╭─[src/b.ts:3:1]\n 3 │ debugger;\n   ╰────\n\nFound 0 warnings and 1 error.\n"] },
    "Ruff, where a finding changes its file": { base: "F821 Undefined name `x`\n --> a.py:1:7\n\nF821 Undefined name `y`\n --> b.py:1:7\n\nFound 2 errors.\n", good: ["F821 Undefined name `y`\n --> b.py:4:7\n\nFound 1 error.\n"], bad: ["F821 Undefined name `y`\n --> a.py:1:7\n\nFound 1 error.\n"] },
    "Ruff in the packages of pnpm": { base: "packages/api lint$ ruff check .\npackages/api lint: F821 Undefined name `x`\npackages/api lint:  --> a.py:1:7\npackages/api lint: Found 1 error.\npackages/api lint: Failed\n",
      good: ["packages/api lint$ ruff check .\npackages/web lint$ ruff check .\npackages/api lint: F821 Undefined name `x`\npackages/web lint: All checks passed!\npackages/api lint:  --> a.py:3:7\npackages/api lint: Found 1 error.\npackages/api lint: Failed\npackages/web lint: Done\n"],
      bad: ["packages/api lint$ ruff check .\npackages/api lint: F821 Undefined name `y`\npackages/api lint:  --> a.py:1:7\npackages/api lint: Found 1 error.\npackages/api lint: Failed\n"] },
    "Flake8, and then nothing at all": { base: "a.py:1:1: F401 'os' imported but unused\n", good: [], bad: ["done\n"] },
    PHP_CodeSniffer: { base: "FILE: /p/a.php\n----------\nFOUND 1 ERROR AFFECTING 1 LINE\n----------\n 3 | ERROR | [x] Missing doc comment\n----------\n", good: ["FILE: /p/a.php\n----------\nFOUND 1 ERROR AFFECTING 1 LINE\n----------\n 9 | ERROR | [x] Missing doc comment\n----------\n"],
      bad: ["FILE: /p/b.php\n----------\nFOUND 1 ERROR AFFECTING 1 LINE\n----------\n 3 | ERROR | [x] Missing doc comment\n----------\n"] },
    PHPStan: { base: " ------ -------------------------\n  Line   src/a.php\n ------ -------------------------\n  3      Undefined variable: $x\n ------ -------------------------\n\n [ERROR] Found 1 error\n",
      good: [" ------ -------------------------\n  Line   src/a.php\n ------ -------------------------\n  12     Undefined variable: $x\n ------ -------------------------\n\n [ERROR] Found 1 error\n"],
      bad: [" ------ -------------------------\n  Line   src/a.php\n ------ -------------------------\n  3      Undefined variable: $y\n ------ -------------------------\n\n [ERROR] Found 1 error\n"] },
    "PHPStan, with a number before an error": { base: "  Line   src/a.php\n  3      Failed to parse $x\n", good: ["  Line   src/a.php\n  9      Failed to parse $x\n"], bad: ["  Line   src/a.php\n  3      Failed to parse $y\n"] },
    ShellCheck: { base: "\nIn a.sh line 3:\necho $x\n     ^-- SC2086 (info): Double quote to prevent globbing and word splitting.\n\nFor more information:\n  https://www.shellcheck.net/wiki/SC2086 -- Double quote to prevent globbing ...\n",
      good: ["\nIn a.sh line 8:\necho $x\n     ^-- SC2086 (info): Double quote to prevent globbing and word splitting.\n\nFor more information:\n  https://www.shellcheck.net/wiki/SC2086 -- Double quote to prevent globbing ...\n"],
      bad: ["\nIn a.sh line 3:\necho $x\n     ^-- SC2154 (warning): x is referenced but not assigned.\n\nFor more information:\n  https://www.shellcheck.net/wiki/SC2154 -- x is referenced but not assigned.\n"] },
    "ruff format": { base: "Would reformat: src/a.py\nWould reformat: src/b.py\n2 files would be reformatted, 1 file already formatted\n",
      good: ["Would reformat: src/b.py\n1 file would be reformatted, 2 files already formatted\n"], bad: ["Would reformat: src/b.py\nWould reformat: src/c.py\n2 files would be reformatted, 1 file already formatted\n"] },
    "Biome's formatter": { base: "src/a.ts format ━━━━━━━━━━━━━━━━━━━━━━━━\n\n  × Formatter would have printed the following content:\n  \n    1 1 │   const a = 1;\n    2   │ - const b=2;\n      2 │ + const b = 2;\n\nChecked 2 files in 4ms. No fixes applied.\nFound 1 error.\n",
      good: ["src/a.ts format ━━━━━━━━━━━━━━━━━━━━━━━━\n\n  × Formatter would have printed the following content:\n  \n    7 7 │   const an_error = 1;\n    8   │ - const b=2;\n      8 │ + const b = 2;\n\nChecked 3 files in 9ms. No fixes applied.\nFound 1 error.\n"],
      bad: ["src/b.ts format ━━━━━━━━━━━━━━━━━━━━━━━━\n\n  × Formatter would have printed the following content:\n  \n    1 1 │   const a = 1;\n\nChecked 2 files in 4ms. No fixes applied.\nFound 1 error.\n"] },
    RuboCop: { base: "Inspecting 3 files\nC.C\n\nOffenses:\n\na.rb:2:3: C: Style/X: Use y.\n  x = 1\n  ^\nc.rb:2:3: C: Style/X: Use y.\n  x = 1\n  ^\n\n3 files inspected, 2 offenses detected, 2 offenses autocorrectable\n",
      good: ["Inspecting 4 files\n.C.C\n\nOffenses:\n\na.rb:2:3: C: Style/X: Use y.\n  x = 1\n  ^\nc.rb:2:3: C: Style/X: Use y.\n  x = 1\n  ^\n\n4 files inspected, 2 offenses detected, 2 offenses autocorrectable\n", "Inspecting 3 files\n..C\n\nOffenses:\n\nc.rb:9:3: C: Style/X: Use y.\n  x = 1\n  ^\n\n3 files inspected, 1 offense detected, 1 offense autocorrectable\n"],
      bad: ["Inspecting 3 files\n.CC\n\nOffenses:\n\nb.rb:2:3: C: Style/X: Use y.\n  x = 1\n  ^\nc.rb:2:3: C: Style/X: Use y.\n  x = 1\n  ^\n\n3 files inspected, 2 offenses detected, 2 offenses autocorrectable\n"] },
    "the routes of Next.js": { base: `src/app/page.tsx\nsrc/app/[slug]/page.tsx:5:1 lint/x ━━━━━━━━\n\n  × An unexpected use.\n`, good: [`src/app/page.tsx\nsrc/app/[slug]/page.tsx:9:1 lint/x ━━━━━━━━\n\n  × An unexpected use.\n`],
      bad: [`src/app/page.tsx\nsrc/app/[id]/page.tsx\nsrc/app/[slug]/page.tsx:5:1 lint/x ━━━━━━━━\n\n  × An unexpected use.\n`, `src/app/page.tsx\nsrc/app/(auth)/login/page.tsx:5:1 lint/x ━━━━━━━━\n\n  × An unexpected use.\n`] },
    "Prettier, and ESLint with a new warning that fails nothing": { base: "[warn] src/a.ts\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.\n", good: [`${eslint("b", "warning")}\n✖ 1 problem (0 errors, 1 warning)\n\n[warn] src/a.ts\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.\n`],
      bad: [`${eslint("b", "warning")}\n✖ 1 problem (0 errors, 1 warning)\n\nESLint found too many warnings (maximum: 0).\n[warn] src/a.ts\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.\n`] },
    mypy: { base: "a.py:1: error: Invalid syntax  [syntax]\nb.py:1: error: Name \"x\" is not defined  [name-defined]\nFound 2 errors in 2 files (errors prevented further checking)\n", good: ["b.py:3: error: Name \"x\" is not defined  [name-defined]\nFound 1 error in 1 file (checked 3 source files)\n"], bad: ["a.py:1: error: Name \"x\" is not defined  [name-defined]\nFound 1 error in 1 file (checked 3 source files)\n"] },
    "ESLint in the packages of pnpm": { base: "packages/api lint$ eslint .\npackages/api lint: /p/a.ts\npackages/api lint:   1:1  error  'foo' is not defined  no-undef\npackages/api lint: ✖ 1 problem (1 error, 0 warnings)\npackages/api lint: Failed\n\u2009ELIFECYCLE\u2009 Command failed with exit code 1.\n",
      good: ["packages/api lint$ eslint .\npackages/api lint: /p/a.ts\npackages/api lint:   4:1  error  'foo' is not defined  no-undef\npackages/api lint:   5:1  warning  'x' is unused  no-unused-vars\npackages/api lint: ✖ 2 problems (1 error, 1 warning)\npackages/api lint: Failed\n\u2009ELIFECYCLE\u2009 Command failed with exit code 1.\n"],
      bad: ["packages/api lint$ eslint .\npackages/api lint: /p/a.ts\npackages/api lint:   1:1  error  'foo' is not defined  no-undef\npackages/api lint:   2:1  error  'bar' is not defined  no-undef\npackages/api lint: ✖ 2 problems (2 errors, 0 warnings)\npackages/api lint: Failed\n\u2009ELIFECYCLE\u2009 Command failed with exit code 1.\n"] },
    "tsc in the packages of pnpm": { base: "packages/api lint$ tsc\npackages/api lint: src/a.ts(3,4): error TS2322: Type 'a' is not assignable.\npackages/api lint: Failed\n", good: ["packages/api lint$ tsc\npackages/api lint: src/a.ts(9,4): error TS2322: Type 'a' is not assignable.\npackages/api lint: Failed\n"],
      bad: ["packages/api lint$ tsc\npackages/api lint: src/b.ts(3,4): error TS2322: Type 'a' is not assignable.\npackages/api lint: Failed\n"] },
    "tsc --pretty": { base: "src/a.ts:3:7 - error TS2322: Type 'a' is not assignable.\n\n3 const error = 1;\n        ~~~~~\n\nsrc/a.ts:8:7 - error TS2304: Cannot find name 'b'.\n\n8 b;\n  ~\n\n\nFound 2 errors in the same file, starting at: src/a.ts:3\n\n",
      good: ["src/a.ts:8:7 - error TS2304: Cannot find name 'b'.\n\n8 b;\n  ~\n\n\nFound 1 error in src/a.ts:8\n\n"], bad: ["src/a.ts:8:7 - error TS2304: Cannot find name 'c'.\n\n8 c;\n  ~\n\n\nFound 1 error in src/a.ts:8\n\n"] },
    "tsc --pretty, in two files": { base: "src/a.ts:3:7 - error TS2322: Type 'a' is not assignable.\n\nsrc/a.ts:9:7 - error TS2304: Cannot find name 'b'.\n\nsrc/b.ts:3:7 - error TS2322: Type 'a' is not assignable.\n\nFound 3 errors in 2 files.\n\nErrors  Files\n     2  src/a.ts:3\n     1  src/b.ts:3\n",
      good: ["src/a.ts:3:7 - error TS2322: Type 'a' is not assignable.\n\nsrc/b.ts:3:7 - error TS2322: Type 'a' is not assignable.\n\nFound 2 errors in 2 files.\n\nErrors  Files\n     1  src/a.ts:3\n     1  src/b.ts:3\n"], bad: [] },
    "a linter that shows the code": { base: "a.rb:3:6: C: Style/StringLiterals: Prefer single quotes.\nputs \"bad\"\n     ^^^^^\n", good: ["a.rb:3:6: C: Style/StringLiterals: Prefer single quotes.\nputs \"error\"\n     ^^^^^^^\n"], bad: [] },
    "a list of files": { base: "main.go\n", good: [], bad: ["main.go\nok.go\n", "pass.go\n"] },
  };
  test.each(Object.entries(LINT))("a linter: %s", async (_name, { base, good, bad }) => {
    const repo = project(), lint = { lint: COMMANDS.test }, said = vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(join(repo, "output.txt"), base);
    const baseline = await captureBaseline(repo, lint);
    said.mockRestore();
    const check = async (output: string) => { writeFileSync(join(repo, "output.txt"), output); return (await compareToBaseline(repo, lint, baseline, ["lint"]))[0]!; };
    for (const output of [base, ...good]) expect({ output, ...(await check(output)) }).toMatchObject({ output, pass: true });
    for (const output of bad) expect({ output, ...(await check(output)) }).toMatchObject({ output, pass: false });
    // The last check of a run says the same, and nobody was warned of it.
    for (const output of [base, ...good]) expect(freshFailures(baseline.commands.lint, output)).toMatchObject({ failing: [], unreadable: false });
    expect(baseline.warnings).toBeUndefined();
    // One that an earlier version measured is measured again.
    const { unread: _unread, ...older } = baseline.commands.lint!;
    expect(unlistedCommands({ commands: { lint: older } }, lint, repo)).toEqual(["lint"]);
    expect(unlistedCommands(baseline, lint, repo)).toEqual([]);
  });

  test("a failure that says \"ok\" is one, and one of an application's own errors is not counted", async () => {
    const { repo, baseline } = await based("2 of 3 checks\nerror: 500 at /pay\n1 failed\n");
    for (const line of ["Failed asserting that 'err' matches expected 'ok'.", "src/http.py: expected status 200 OK"]) expect(await gate(repo, baseline, `2 of 3 checks\nerror: 500 at /pay\n${line}\n1 failed\n`)).toMatchObject({ pass: false });
    expect(await gate(repo, baseline, "2 of 3 checks\nerror: 500 at /pay\n✓ 1 test failed to sign in (2 ms)\n1 failed\n")).toMatchObject({ pass: true });
  });

  test("Biome shows 20 findings, and the rest is known by number", async () => {
    const repo = project(), lint = { lint: COMMANDS.test }, said = vi.spyOn(console, "error").mockImplementation(() => {});
    const biome = (from: number, all: number) => `${Array.from({ length: 20 }, (_, i) => `src/${from + i}.ts:9:7 lint/x  FIXABLE  ━━━━━━━━\n\n  × The variable v${from + i} is unused.\n`).join("\n")}\nThe number of diagnostics exceeds the limit allowed. Use --max-diagnostics to increase it.\nDiagnostics not shown: ${all - 20}.\nChecked 90 files in 5ms. No fixes applied.\nFound ${all} errors.\n`;
    const check = async (output: string) => { writeFileSync(join(repo, "output.txt"), output); return (await compareToBaseline(repo, lint, baseline, ["lint"]))[0]!; };
    writeFileSync(join(repo, "output.txt"), biome(1, 25));
    const baseline = await captureBaseline(repo, lint);
    said.mockRestore();
    for (const output of [biome(1, 25), biome(2, 24)]) expect(await check(output)).toMatchObject({ pass: true });
    expect(await check(biome(1, 26))).toMatchObject({ pass: false, details: expect.stringContaining("Found 26 errors.") });
  });

  test("Vitest and Jest in the packages of pnpm", async () => {
    const own = (name: string, lines: string[]) => `packages/${name} test$ run\n${lines.map((line) => `packages/${name} test: ${line}\n`).join("")}packages/${name} test: Failed\n`;
    const vitest = (...tests: string[]) => own("web", ["stderr | a.test.ts > logs", `an error that ${tests.length} tests expected`, ...tests.flatMap((name) => [` FAIL  a.test.ts > ${name}`, "AssertionError: expected 2 to be 3"])]);
    const jest = (...tests: string[]) => own("api", ["FAIL ./a.test.js", ...tests.flatMap((name) => [`  ● ${name}`, "", "    offline", ""]), `Tests:       ${tests.length} failed, 1 passed, ${tests.length + 1} total`, "Test Suites: 1 failed, 1 total"]);
    for (const print of [vitest, jest]) {
      const { repo, baseline } = await based(print("is old", "is another"));
      for (const output of [print("is old", "is another"), print("is another")]) expect(await gate(repo, baseline, output)).toMatchObject({ pass: true });
      for (const output of [print("is old", "is another", "is new"), print("is old", "is new")]) expect(await gate(repo, baseline, output)).toMatchObject({ pass: false, details: expect.stringContaining("is new") });
    }
  });

  test("a bare error below the name of its test", async () => {
    const { repo, baseline } = await based("Cart adds\n  Error: offline\n");
    expect(await gate(repo, baseline, "Cart adds\n  Error: offline\n")).toMatchObject({ pass: true });
    expect(await gate(repo, baseline, "Cart subtracts\n  Error: offline\n")).toMatchObject({ pass: false });
  });

  test("a number that grew is shown", async () => {
    const { repo, baseline } = await based("api: 1 failed\n");
    expect((await gate(repo, baseline, "api: 2 failed\n")).details).toContain("api: 2 failed");
  });

  test("AVA and others that name the test beside a bare error", async () => {
    const ava = (...names: string[]) => `${names.map((name) => `  ✘ [fail]: ${name}`).join("\n")}\n  ─\n${names.map((name) => `\n  ${name}\n\n  test.js:4\n\n   3:\n   4:   throw new Error('offline');\n\n  Error: offline\n`).join("")}\n  ${names.length} ${names.length > 1 ? "tests" : "test"} failed\n`;
    const { repo, baseline } = await based(ava("saves", "loads"));
    for (const output of [ava("saves", "loads"), ava("loads")]) expect(await gate(repo, baseline, output)).toMatchObject({ pass: true });
    for (const output of [ava("saves", "adds"), ava("saves", "loads", "adds")]) expect(await gate(repo, baseline, output)).toMatchObject({ pass: false });
  });

  test("Karma: a new failure beside an error, and the order of the tests", async () => {
    const at = "Chrome Headless 131.0.0.0 (Linux x86_64)", error = "\tError: offline\n\t    at <Jasmine>\n", sum = (failed: number, passed: number) => `TOTAL: ${failed} FAILED, ${passed} SUCCESS\n`;
    const old = `${at} Cart saves FAILED\n${error}`, { repo, baseline } = await based(`${at}: Executed 1 of 2 SUCCESS\n${old}${at}: Executed 2 of 2 (1 FAILED)\n${sum(1, 1)}`);
    expect(await gate(repo, baseline, `${old}${at}: Executed 1 of 2 (1 FAILED)\n${at}: Executed 2 of 2 (1 FAILED)\n${sum(1, 1)}`)).toMatchObject({ pass: true });
    for (const next of ["\tExpected 2 to be 3.\n", error]) expect(await gate(repo, baseline, `${old}${at} Cart adds FAILED\n${next}${at}: Executed 2 of 2 (2 FAILED)\n${sum(2, 0)}`)).toMatchObject({ pass: false });
    expect(await gate(repo, baseline, `${at} Cart adds FAILED\n${error}${at}: Executed 2 of 2 (1 FAILED)\n${sum(1, 1)}`)).toMatchObject({ pass: false });
  });

  test("sums that name a package or a class", async () => {
    const { repo, baseline } = await based("api: 1 failed, 2 passed\nweb: 0 failed, 9 passed\n");
    expect(await gate(repo, baseline, "api: 1 failed, 5 passed\nweb: 0 failed, 10 passed\n")).toMatchObject({ pass: true });
    for (const output of ["api: 2 failed, 1 passed\nweb: 0 failed, 9 passed\n", "api: 1 failed, 2 passed\nweb: 1 failed, 8 passed\n"]) expect(await gate(repo, baseline, output)).toMatchObject({ pass: false });
  });

  test("a failure that prints more lines than a call takes arguments", () => {
    const { failures } = readListing(["Failures:", "", "  1) Cart adds", ...Array<string>(200_000).fill("     more"), "", "Finished in 1 second", "1 example, 1 failure", "", "rspec ./spec/a_spec.rb:3 # Cart adds"]);
    expect(failures.map(({ id }) => id)).toEqual(["rspec: ./spec/a_spec.rb › Cart adds"]);
  });

  test("a password in the title of a test is not kept", async () => {
    const { baseline } = await based("\nFailures:\n\n  1) Config is \"postgres://ci:DEMO_FAKE_PASSWORD@localhost/app\"\n     no\n\n1 example, 1 failure\n\nFailed examples:\n\nrspec ./spec/a_spec.rb:3 # Config is \"postgres://ci:DEMO_FAKE_PASSWORD@localhost/app\"\n");
    expect(baseline.commands.test!.listedFailures).toHaveLength(1);
    expect(JSON.stringify(baseline)).not.toContain("DEMO_FAKE_PASSWORD");
    vi.stubEnv("DEMO_DB_PASSWORD", "DEMO_fake_42");
    const login = (key: string) => phpunit(`Tests\\LoginTest::testAuth with data set #0 ('ghp_DEMOFAKE1234567890', '${key}')`), key = await based(login("DEMO_fake_42"));
    expect(JSON.stringify(key.baseline)).not.toMatch(/DEMOFAKE|DEMO_fake_42/);
    expect(await gate(key.repo, key.baseline, login("DEMO_fake_42"))).toMatchObject({ pass: true });
    // It is the same test where the environment no longer has the password, and another one where only that part differs.
    vi.unstubAllEnvs();
    expect(await gate(key.repo, key.baseline, login("DEMO_fake_42"))).toMatchObject({ pass: true });
    expect(await gate(key.repo, key.baseline, login("DEMO_fake_43"))).toMatchObject({ pass: false });
    const jest = (title: string) => `FAIL ./auth.test.js\n  ● rejects token=${title}\n\n    offline\n\nTest Suites: 1 failed, 1 total\nTests:       1 failed, 1 total\n`, old = await based(jest("expired"));
    expect(await gate(old.repo, old.baseline, jest("expired"))).toMatchObject({ pass: true });
    expect(await gate(old.repo, old.baseline, jest("malformed"))).toMatchObject({ pass: false });
    const red = await gate(key.repo, key.baseline, phpunit("Tests\\CartTest::testNew").replace("Failed asserting", "postgres://ci:DEMO_FAKE_PASSWORD@localhost/app: Failed asserting"));
    expect(red).toMatchObject({ pass: false, details: expect.not.stringContaining("DEMO_FAKE_PASSWORD") });
  });

  test("a base without a failure: the new one is named, and without the password", async () => {
    const repo = project(), said = vi.spyOn(console, "error").mockImplementation(() => {}), commands = { test: "cat output.txt; test ! -s output.txt" };
    const baseline = await captureBaseline(repo, commands);
    said.mockRestore();
    expect(baseline.commands.test!.exitCode).toBe(0);
    writeFileSync(join(repo, "output.txt"), rspec(["./spec/a_spec.rb", "Config reads postgres://ci:DEMO_FAKE_PASSWORD@localhost/app", 2]));
    const verdict = freshFailures(baseline.commands.test, rspec(["./spec/a_spec.rb", "Config reads postgres://ci:DEMO_FAKE_PASSWORD@localhost/app", 2]));
    expect(verdict.failing).toEqual([expect.stringMatching(/^rspec: \.\/spec\/a_spec\.rb › Config reads \[REDACTED\]localhost\/app #[0-9a-f]{16}$/)]);
    expect((await compareToBaseline(repo, commands, baseline, ["test"]))[0]).toMatchObject({ pass: false, details: expect.not.stringContaining("DEMO_FAKE_PASSWORD") });
  });

  test("a password in a line of JSON is not shown where the base cannot be read", async () => {
    const { baseline } = await based('{"level":"error","password":"DEMO_test_pwd","msg":"cannot connect"}\n');
    expect(baseline.warnings).toEqual([expect.objectContaining({ kind: "unread-failure", reason: expect.stringContaining("cannot connect") })]);
    expect(JSON.stringify(baseline)).not.toContain("DEMO_test_pwd");
  });

  test("Gradle says how long it took in another unit", async () => {
    const short = (took: string, ...names: string[]) => `${names.map((name) => `FooTest > ${name}() FAILED\n    java.lang.AssertionError at FooTest.java:12\n`).join("\n")}\n4 tests completed, ${names.length} failed\n\nBUILD FAILED in ${took}\n`;
    const { repo, baseline } = await based(short("59s", "adds"));
    for (const took of ["1m 2s", "912ms", "1m", "1h 3m 2s"]) expect(await gate(repo, baseline, short(took, "adds"))).toMatchObject({ pass: true });
    expect(await gate(repo, baseline, short("59s", "adds", "subtracts"))).toMatchObject({ pass: false });
    expect(await gate(repo, baseline, short("59s", "subtracts"))).toMatchObject({ pass: false });
  });

  test("a data set of PHPUnit that has moved is the same one, and one without values is known by its number", async () => {
    const one = (set: string) => phpunit(`Tests\\CartTest::testTotal with data set ${set}`), { repo, baseline } = await based(one("#0 (1, 2)"));
    expect(await gate(repo, baseline, one("#1 (1, 2)"))).toMatchObject({ pass: true });
    expect(await gate(repo, baseline, one("#0 (1, 3)"))).toMatchObject({ pass: false });
    const bare = await based(one("#0"));
    expect(await gate(bare.repo, bare.baseline, one("#1"))).toMatchObject({ pass: false });
  });

  test.each([
    ['{"level":"error","headers":{"authorization":"Bearer demo-test-token-123"},"msg":"request failed"}'], ["request failed: Authorization: Basic ZGVtby10ZXN0LXRva2VuLTEyMw=="], ["curl failed: authorization=token demo-test-token-123"],
    ['{"level":"error","headers":{"Authorization":["Bearer demo-test-token-123"]},"msg":"request failed"}'], ["request failed with bearer demo-test-token-123"],
  ])("a header with a token is not shown: %s", async (line) => {
    const { baseline } = await based(`${line}\n`);
    expect(baseline.warnings).toEqual([expect.objectContaining({ kind: "unread-failure", reason: expect.stringContaining("request failed") })].filter(() => line.includes("request failed")).concat(line.includes("request failed") ? [] : [expect.objectContaining({ kind: "unread-failure" })]));
    expect(JSON.stringify(baseline)).not.toMatch(/demo-test-token-123|ZGVtby10/);
  });

  const mavenRun = (took: string, at: string, ...names: string[]) => `[INFO] Scanning for projects...
[INFO] 
[INFO] --- surefire:3.2.5:test (default-test) @ cart ---
[INFO] Running com.example.CartTest
[ERROR] Tests run: 4, Failures: ${names.length}, Errors: 0, Skipped: 0, Time elapsed: ${took} s <<< FAILURE! -- in com.example.CartTest
${names.map((name) => `[ERROR] com.example.CartTest.${name} -- Time elapsed: ${took} s <<< FAILURE!
org.opentest4j.AssertionFailedError: expected: <3> but was: <2>
	at com.example.CartTest.${name}(CartTest.java:12)
`).join("\n")}
[INFO] 
[INFO] Results:
[INFO] 
[ERROR] Failures: 
${names.map((name) => `[ERROR]   CartTest.${name}:12 expected: <3> but was: <2>`).join("\n")}
[INFO] 
[ERROR] Tests run: 4, Failures: ${names.length}, Errors: 0, Skipped: 0
[INFO] 
[INFO] Reactor Summary for shop 1.0:
[INFO] 
[INFO] money .............................................. SUCCESS [${took.length > 4 ? "01:12 min" : "  0.501 s"}]
[INFO] cart ............................................... FAILURE [${took.length > 4 ? " 72.312 s" : "  9.123 s"}]
[INFO] ------------------------------------------------------------------------
[INFO] BUILD FAILURE
[INFO] ------------------------------------------------------------------------
[INFO] Total time:  ${took.length > 4 ? "01:12 min" : `${took} s`}
[INFO] Finished at: ${at}
[INFO] ------------------------------------------------------------------------
[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.2.5:test (default-test) on project cart: There are test failures.
[ERROR] 
[ERROR] Please refer to CWD/target/surefire-reports for the individual test results.
`;
  const gradleRun = (took: string, cached: string, ...names: string[]) => `Starting a Gradle Daemon (subsequent builds will be faster)
> Task :compileJava${cached}
> Task :processResources NO-SOURCE
> Task :classes${cached}
> Task :compileTestJava${cached}
> Task :testClasses${cached}

> Task :test FAILED

${names.map((name) => `CartTest > ${name}() FAILED
    org.opentest4j.AssertionFailedError at CartTest.java:12
`).join("\n")}
4 tests completed, ${names.length} failed

FAILURE: Build failed with an exception.

* What went wrong:
Execution failed for task ':test'.
> There were failing tests. See the report at: file://CWD/build/reports/tests/test/index.html

* Try:
> Run with --scan to get full insights.

BUILD FAILED in ${took}
4 actionable tasks: ${cached ? "1 executed, 3 up-to-date" : "4 executed"}
Configuration cache entry ${cached ? "reused" : "stored"}.
`;
  const exunitRun = (took: string, seed: string, ...names: string[]) => `Running ExUnit with seed: ${seed}, max_cases: 16

${names.map((name, i) => `  ${i + 1}) test ${name} (CartTest)
     test/cart_test.exs:5
     Assertion with == failed
     code:  assert Cart.add(1, 1) == 3
     left:  2
     right: 3
     stacktrace:
       test/cart_test.exs:6: (test)
`).join("\n")}

Finished in ${took} seconds (0.00s async, ${took}s sync)
4 tests, ${names.length} failure${names.length > 1 ? "s" : ""}
`;
  const dotnetRun = (took: string, ...names: string[]) => `  Determining projects to restore...
  Cart.Tests -> CWD/bin/Debug/net8.0/Cart.Tests.dll
Test run for CWD/bin/Debug/net8.0/Cart.Tests.dll (.NETCoreApp,Version=v8.0)
Starting test execution, please wait...
A total of 1 test files matched the specified pattern.
${names.map((name) => `[xUnit.net 00:00:00.${took}]     Cart.Tests.CartTests.${name} [FAIL]`).join("\n")}
${names.map((name) => `  Failed Cart.Tests.CartTests.${name} [${took} ms]
  Error Message:
   Assert.Equal() Failure: Values differ
Expected: 3
Actual:   2
  Stack Trace:
     at Cart.Tests.CartTests.${name}() in CWD/CartTests.cs:line 12`).join("\n")}

Failed!  - Failed:     ${names.length}, Passed:     ${4 - names.length}, Skipped:     0, Total:     4, Duration: ${took} ms - Cart.Tests.dll (net8.0)
`;
  test.each([
    ["Maven", (...names: string[]) => mavenRun("0.05", "2026-12-29T19:13:06+03:00", ...names), (...names: string[]) => mavenRun("72.312", "2026-12-30T07:01:59+03:00", ...names)],
    ["Gradle", (...names: string[]) => gradleRun("59s", "", ...names), (...names: string[]) => gradleRun("1m 2s", " UP-TO-DATE", ...names)],
    ["ExUnit", (...names: string[]) => exunitRun("0.03", "12345", ...names), (...names: string[]) => exunitRun("1.2", "998", ...[...names].reverse())],
    ["dotnet test", (...names: string[]) => dotnetRun("12", ...names), (...names: string[]) => dotnetRun("345", ...names)],
  ])("%s, run again in another folder", async (_, before, after) => {
    const repo = project(), told = (output: string, cwd: string) => output.replaceAll("CWD", cwd), said = vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(join(repo, "output.txt"), told(before("adds", "removes"), repo));
    const baseline = await captureBaseline(repo, COMMANDS);
    said.mockRestore();
    const other = project();
    const again = await gate(other, baseline, told(after("adds", "removes"), other));
    expect(again.pass, again.details).toBe(true);
    expect(await gate(other, baseline, told(after("adds"), other))).toMatchObject({ pass: true });
    expect(await gate(other, baseline, told(after("adds", "removes", "clears"), other))).toMatchObject({ pass: false, details: expect.stringContaining("clears") });
    expect(await gate(other, baseline, told(after("adds", "clears"), other))).toMatchObject({ pass: false, details: expect.stringContaining("clears") });
  });

  test("a runner that broke off in the middle of a failure", () => {
    expect(ids("Ran 1 test across 1 file. [10.00ms]\nb.test.ts:\n# Unhandled error between tests\n-------------------------------\nReferenceError: x is not defined")).toEqual(["bun: b.test.ts › error outside a test"]);
  });

  test("pnpm: a package whose old failure is repaired, beside another with one", async () => {
    const web = "packages/web test$ vitest run\npackages/web test:  FAIL  src/b.test.ts > old\npackages/web test: Failed\n";
    const { repo, baseline } = await based(`packages/api test$ jest\npackages/api test: FAIL test/a.test.js\npackages/api test:   ● old\npackages/api test: \npackages/api test:     offline\npackages/api test: \npackages/api test: Test Suites: 1 failed, 1 total\npackages/api test: Failed\n${web}`);
    expect(baseline.commands.test!.listedFailures).toEqual(["packages/api test: jest: test/a.test.js › old"]);
    expect(await gate(repo, baseline, `packages/api test$ jest\npackages/api test: PASS test/a.test.js\npackages/api test: Test Suites: 1 passed, 1 total\npackages/api test: Done\n${web}`)).toMatchObject({ pass: true });
  });

  test("a line as long as a file takes no time", async () => {
    const long = ["foo ok", "error: exit ", "✘ Test x ", "/p/a.rb:1: error: "].map((start) => `${start}${"exit   ".repeat(60_000)}x`).join("\n");
    const started = performance.now(), { repo, baseline } = await based(`${long}\nit failed\n`);
    expect(await gate(repo, baseline, `${long}\nit failed\n`)).toMatchObject({ pass: true });
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("a password in an address is not shown", async () => {
    const { repo, baseline } = await based("it failed\n");
    const red = await gate(repo, baseline, "it failed\nConnecting to postgres://ci:DEMO_FAKE_PASSWORD@localhost/app\nrequest failed\n");
    expect(red.pass).toBe(false);
    expect(red.details).toContain("request failed");
    expect(JSON.stringify([red, baseline])).not.toContain("DEMO_FAKE_PASSWORD");
  });

  test("npm's own lines and what differs from run to run are not compared", async () => {
    const print = (log: string, folder: string, id: string) => `> demo@1.0.0 test\n> ./check\n\ntestOld is broken: assertion in ${folder} (0x${id})\nnpm error Lifecycle script \`test\` failed with error:\nnpm error A complete log of this run can be found in: /home/u/.npm/_logs/${log}-debug-0.log\n`;
    const { repo, baseline } = await based(print("2026-12-29T13_37_07_882Z", "/tmp/demo-a1b2/x", "00ff12"));
    expect(await gate(repo, baseline, print("2026-12-30T01_02_03_004Z", "/tmp/demo-c3d4/y", "00aa99"))).toMatchObject({ pass: true });
  });

  test("whoever runs it hears that the base fails and nothing says what", async () => {
    const repo = project(), said = vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(join(repo, "output.txt"), "lib/autorun.rb:1:in `require': syntax error, unexpected '='\n");
    const { warnings } = await captureBaseline(repo, { ...COMMANDS, build: "exit 3" });
    expect(said.mock.calls.flat().join("\n")).toContain('the base\'s "test" command fails (exit 1), and tickmarkr cannot tell from its output what failed, or whether any test ran (it starts with: lib/autorun.rb:1:');
    said.mockRestore();
    expect(warnings).toMatchObject([{ kind: "unread-failure", commands: ["test"] }, { kind: "unread-failure", commands: ["build"], reason: expect.stringContaining("; it printed nothing.") }]);
  });

  test("where the base's failures were read, a command that now fails for another reason is red", async () => {
    const { repo, baseline } = await based(rspec(["./spec/a_spec.rb", "Cart is old", 2]));
    const green = "....\n\nFinished in 0.01 seconds (files took 0.09 seconds to load)\n4 examples, 0 failures\n\n";
    expect(await gate(repo, baseline, `${green}Line coverage (71%) is below the minimum (80%)\n`)).toMatchObject({ pass: false, details: expect.stringMatching(/names neither a failure that it had at the base[^]*below the minimum/) });
  });
});
