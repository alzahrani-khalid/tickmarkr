import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { journaledFailureBrief, normalizeGateFailure, type JournalEvent } from "../../src/run/journal.js";
import { redactSecrets } from "../../src/run/redact.js";
import { augmentRetryBrief } from "../../src/run/consult.js";
import { committedWork, gateFailure } from "../../src/run/repair-brief.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "repair-brief-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const failing = (count: number, text = "expected 1 to be 2") =>
  Array.from({ length: count }, (_, i) => ({ test: `tests/a.test.ts > case ${i}`, text: `${text} (${i})` }));

test("what an interrupted test run said is dropped once the tests have run again, and not before", () => {
  const row = (details: string, data: Record<string, unknown> = {}) =>
    ({ ts: "2026-12-28T12:00:00.000Z", event: "gate-result", taskId: "T1", data: { gate: "test", pass: false, details, testExecution: "executed", ...data } }) as JournalEvent;
  const interrupted = row("shaken", { disposition: "interrupted" });
  expect(journaledFailureBrief([interrupted], "T1")).toEqual(["test: shaken"]);
  expect(journaledFailureBrief([interrupted, row("no list of the tests", { infra: true, testExecution: "unexecuted" })], "T1")).toEqual(["test: shaken", "test: no list of the tests"]);
  expect(journaledFailureBrief([interrupted, row("files left behind", { testExecution: "unexecuted" })], "T1")).toEqual(["test: shaken", "test: files left behind"]);
  expect(journaledFailureBrief([interrupted, row("no database", { infra: true })], "T1")).toEqual(["test: shaken", "test: no database"]);
  expect(journaledFailureBrief([interrupted, row("again", { infra: true, disposition: "interrupted" })], "T1")).toEqual(["test: again"]);
  expect(journaledFailureBrief([interrupted, row("broken")], "T1")).toEqual(["test: broken"]);
  expect(journaledFailureBrief([interrupted, row("green", { pass: true })], "T1")).toEqual([]);
  expect(journaledFailureBrief([interrupted, row("stored green", { pass: true, testExecution: "reused" })], "T1")).toEqual([]);
  expect(journaledFailureBrief([interrupted, row("stored red", { testExecution: "reused" })], "T1")).toEqual(["test: shaken", "test: stored red"]);
});

test("a short failure and every review are quoted whole", () => {
  expect(gateFailure("test", "FAIL tests/a.test.ts > one", failing(3), dir)).toBeUndefined();
  expect(gateFailure("review", "- [material] rule: x\n".repeat(2_000), undefined, dir)).toBeUndefined();
  expect(readdirSync(dir)).toEqual([]);
});

test("a long test failure names every failing test, shows messages while there is room, and says which file holds the rest", () => {
  const rows = failing(120, "x".repeat(900));
  const details = ["test report names failing fingerprint(s):", ...rows.map((row) => `FAIL ${row.test}: ${row.text}`), "FAIL tests/b.test.ts > unmeasured: no message"].join("\n");
  const text = gateFailure("test", details, rows, dir)!;
  for (const row of rows) expect(text).toContain(`- ${row.test}`);
  expect(text).toContain("- tests/b.test.ts > unmeasured: no message");
  expect(text).toMatch(/^121 failing tests\. Full output: /);
  expect(Buffer.byteLength(text)).toBeLessThan(20_000);
  const file = /Full output: (\S+)/.exec(text)![1]!;
  expect(readFileSync(file, "utf8")).toContain(details);
  expect(readFileSync(file, "utf8")).toContain(JSON.stringify(rows, null, 2));
});

test("more failing tests than a brief can list are counted, and all of them are in the file", () => {
  const rows = failing(2_000);
  const text = gateFailure("test", "red", rows, dir)!;
  expect(text).toMatch(/… and \d+ more$/);
  expect(readFileSync(/Full output: (\S+)/.exec(text)![1]!, "utf8")).toContain("case 1999");
});

test("long output without named tests keeps both ends, every criterion a judge called unmet, and no giant line", () => {
  const unmet = `✗ c7: ${"the board still shows the old state ".repeat(40)}`;
  const lines = Array.from({ length: 3_000 }, (_, i) => `line ${i}`);
  const details = ["npx vitest run " + "--exclude=tests/x.test.ts ".repeat(700), ...lines.slice(0, 1_500), unmet, ...lines.slice(1_500), "error TS2304: Cannot find name 'gone'."].join("\n");
  const text = gateFailure("acceptance", details, undefined, dir)!;
  expect(text).toContain(unmet);
  expect(text).toContain("error TS2304: Cannot find name 'gone'.");
  expect(text).toMatch(/npx vitest run .* characters left out/);
  expect(text).toMatch(/… \d+ lines left out …/);
  expect(Buffer.byteLength(text)).toBeLessThan(12_000);
  expect(readFileSync(/Full output: (\S+)/.exec(text)![1]!, "utf8")).toBe(details);
});

test("the live brief and the journal give one text for one failure, so a merge of both says it once", () => {
  const rows = failing(120, "x".repeat(900));
  const events = [{ ts: "", event: "gate-result", taskId: "T1", data: { gate: "test", pass: false, details: "red", failureEvidence: rows } }] as JournalEvent[];
  const [row] = journaledFailureBrief(events, "T1", (gate, details, evidence) => gateFailure(gate, details, evidence, dir));
  expect(row).toBe(`test: ${gateFailure("test", "red", rows, dir)}`);
  expect(journaledFailureBrief(events, "T1")).toEqual(["test: red"]);
  expect(readdirSync(join(dir, "gate-output"))).toHaveLength(1);
});

test("text-only failures are named even when their lines are left out", () => {
  const details = Array.from({ length: 300 }, (_, i) => `FAIL tests/b.test.ts > case ${i}\n${"y".repeat(900)}`).join("\n");
  const named = new Set(gateFailure("test", details, undefined, dir)!.split("\n").map((line) => line.replace(/^(?:- |FAIL )/, "")));
  for (let i = 0; i < 300; i++) expect(named).toContain(`tests/b.test.ts > case ${i}`);
});

test("a failure is named in every runner format the gate reads, and a long message on its line does not push names out", () => {
  const names = (details: string) => gateFailure("test", details, undefined, dir)!;
  const formats: Record<string, (i: number) => string> = {
    pytest: (i) => `FAILED tests/test_api.py::test_case_${i}_end - AssertionError: ${"p".repeat(40)}`,
    turbo: (i) => `web:test:  FAIL  tests/b.test.ts > case ${i} end`,
    glyph: (i) => `✖ case ${i} end (0.5ms)`,
    go: (i) => `--- FAIL: TestCase${i}End (0.00s)`,
    inline: (i) => `FAIL tests/b.test.ts > case ${i} end: ${"m".repeat(900)}`,
  };
  for (const [format, line] of Object.entries(formats)) {
    const text = names(Array.from({ length: 300 }, (_, i) => `${line(i)}\n    at somewhere (file.ts:${i})`).join("\n"));
    for (let i = 0; i < 300; i++) expect(text, `${format} ${i}`).toMatch(new RegExp(`(?:case[ _]|TestCase)${i}[ _]?end`, "i"));
    expect(Buffer.byteLength(text), format).toBeLessThan(45_000);
  }
});

test("every failed command or test criterion is named, and a giant line in one is cut", () => {
  const oracles = Array.from({ length: 30 }, (_, i) => `oracle failed: test "criterion ${i}" (exit 1)\n${"d".repeat(480)}`).join("\n");
  const text = gateFailure("acceptance", oracles, undefined, dir)!;
  for (let i = 0; i < 30; i++) expect(text).toContain(`oracle failed: test "criterion ${i}" (exit 1)`);
  expect(Buffer.byteLength(gateFailure("acceptance", `oracle failed: $ check (exit 1)\n✗ ${"g".repeat(200_000)}`, undefined, dir)!)).toBeLessThan(6_000);
  expect(Buffer.byteLength(gateFailure("acceptance", Array.from({ length: 9_000 }, (_, i) => `✗ case ${i} ${"z".repeat(80)}`).join("\n"), undefined, dir)!)).toBeLessThan(45_000);
});

test("a criterion with much to say never pushes another one out of the brief", () => {
  const verbose = Array.from({ length: 6 }, (_, i) => `oracle failed: $ check-${i} (exit 1)\n✗ check failed\n${Array.from({ length: 6 }, (_, n) => `detail ${i}.${n} ${"d".repeat(1_800)}`).join("\n")}`).join("\n");
  const text = gateFailure("acceptance", verbose, undefined, dir)!;
  for (let i = 0; i < 6; i++) expect(text).toContain(`oracle failed: $ check-${i} (exit 1)`);
  const judged = gateFailure("acceptance", Array.from({ length: 18 }, (_, i) => `✗ c${i}: ${"why ".repeat(660)}end of c${i}`).join("\n"), undefined, dir)!;
  for (let i = 0; i < 18; i++) expect(judged).toMatch(new RegExp(`✗ c${i}: why .*end of c${i}\n?`));
  expect(Buffer.byteLength(judged)).toBeLessThan(45_000);
  for (const [letter, count] of [["ش", 2_640], ["界", 1_000]] as const) {
    const text = gateFailure("acceptance", Array.from({ length: 18 }, (_, i) => `✗ c${i}: ${letter.repeat(count)}`).join("\n"), undefined, dir)!;
    for (let i = 0; i < 18; i++) expect(text, letter).toContain(`✗ c${i}: `);
    expect(Buffer.byteLength(text)).toBeLessThan(45_000);
  }
});

test("test names that fit are listed whole beside long ones, and a long one keeps its own end", () => {
  const long = (i: number) => `tests/deep.test.ts > ${"a shared describe path > ".repeat(14)}case ${i}`;
  const names = [...Array.from({ length: 180 }, (_, i) => `tests/a.test.ts > case ${i}`), ...Array.from({ length: 20 }, (_, i) => long(i))];
  const rows = names.map((name) => ({ test: name, text: "m".repeat(120) }));
  const text = gateFailure("test", "red", rows, dir)!;
  for (const name of names) expect(text).toContain(`- ${name}\n`.trimEnd());
  const pytest = (i: number) => `tests/integration/checkout/test_payments.py::test_authorization[case-${i} - card]`;
  const named = (i: number) => `tests/test_parse.py::test_parse[expected: ValueError case ${i}]`;
  const said = (i: number) => `tests/b.test.ts > expected: ValueError case ${i}`;
  for (const [name, line] of [[pytest, "FAILED @ - AssertionError: "], [pytest, "api:test: FAILED @ - AssertionError: "], [named, "FAILED @ - assert "], [said, "FAIL @: TypeError: "]] as const) {
    const cases = gateFailure("test", Array.from({ length: 300 }, (_, i) => `${line.replace("@", name(i))}${"m".repeat(180)}`).join("\n"), undefined, dir)!;
    for (let i = 0; i < 300; i++) expect(cases, line).toContain(name(i));
  }
  const urls = Array.from({ length: 220 }, (_, i) => `FAIL parses http://[::1]/${i}${"a".repeat(32_000)} - as an address`).join("\n");
  const since = Date.now();
  gateFailure("test", urls, undefined, dir);
  const nested = Array.from({ length: 20 }, (_, i) => `tests/p.test.ts > parses ${i} ${'{"x": ['.repeat(2_000)}0${"]}".repeat(2_000)}`);
  gateFailure("test", nested.map((name) => `FAIL ${name}`).join("\n"), nested.slice(1).map((test) => ({ test, text: "too deep" })), dir);
  expect(Date.now() - since).toBeLessThan(20_000); // was minutes when each name was searched from every place
  const many = gateFailure("test", "red", Array.from({ length: 300 }, (_, i) => ({ test: long(i), text: "m" })), dir)!;
  for (let i = 0; i < 300; i++) expect(many).toMatch(new RegExp(`- tests/deep\\.test\\.ts > .*case ${i}$`, "m"));
});

test("one failure of a named Vitest project is counted once, and a line of many colons is matched quickly", () => {
  const rows = [{ test: "tests/a.test.ts > decode", text: "x".repeat(9_000) }];
  expect(gateFailure("test", "FAIL tests/a.test.ts > decode [node]: broken\nFAIL tests/a.test.ts > decode [node]", rows, dir)).toMatch(/^1 failing test\. /);
  const colons = `FAIL tests/b.test.ts > parse${": x".repeat(200_000)}`;
  const started = performance.now();
  expect(gateFailure("test", colons, rows, dir)).toMatch(/^2 failing tests\. /);
  expect(performance.now() - started).toBeLessThan(2_000);
});

test("a criterion's reason is kept over several lines, and only a judge's verdict gets that room", () => {
  const noise = Array.from({ length: 2_000 }, (_, i) => `✓ c${i}: fine`).join("\n");
  expect(gateFailure("acceptance", `${noise}\n✗ c2: fails for\nempty array\n${noise}`, undefined, dir)).toContain("✗ c2: fails for\nempty array\n");
  expect(gateFailure("acceptance", `${noise}\n✗ c2: fails for\n\nempty array\n${noise}`, undefined, dir)).toContain("✗ c2: fails for\n\nempty array\n");
  const crosses = Array.from({ length: 2_000 }, (_, i) => `✗ case ${i} ${"z".repeat(80)}`).join("\n");
  expect(Buffer.byteLength(gateFailure("test", crosses, undefined, dir)!)).toBeLessThan(10_000);
});

test("a run folder that cannot take the full output still gives the worker its brief", () => {
  writeFileSync(join(dir, "gate-output"), "in the way");
  const text = gateFailure("test", "red", failing(400, "x".repeat(300)), dir)!;
  expect(text).toMatch(/^400 failing tests\. The full output could not be saved\./);
  expect(readdirSync(dir)).toEqual(["gate-output"]);
});

test("a secret in the output is masked in the kept file", () => {
  const text = gateFailure("build", `${"compiling\n".repeat(2_000)}API_KEY=${"sk-ant-" + "a1b2".repeat(12)}`, undefined, dir)!;
  expect(readFileSync(/Full output: (\S+)/.exec(text)![1]!, "utf8")).not.toContain("a1b2a1b2");
  const session = ["eyJhbGciOiJub25l", "eyJzdWIiOiJ0ZXN0", "c2lnbmF0dXJl"].join(".");
  const red = `expected ${session} to be valid\n${"noise\n".repeat(2_000)}`;
  const live = gateFailure("test", red, undefined, dir)!;
  expect(live).not.toContain(session);
  expect(readFileSync(/Full output: (\S+)/.exec(live)![1]!, "utf8")).not.toContain(session);
  // The journal keeps the masked copy; both must read as one failure, here and where repeated failures are counted.
  expect(gateFailure("test", redactSecrets(red), undefined, dir)).toBe(live);
  expect(normalizeGateFailure(red)).toBe(normalizeGateFailure(redactSecrets(red)));
});

test("a password this process holds is masked in the brief and in the kept file, whatever it looks like", () => {
  for (const [name, value] of [["DB_PASSWORD", "correct horse battery"], ["DB_PASSWORD", "p@ssw0d"], ["DB_PASSWORD", "1234567890"], ["AUTHORIZATION", "basicpass987"]] as const) {
    vi.stubEnv(name, value);
    const text = gateFailure("test", `expected '${value}' to be hidden, password=${value}\n${"noise\n".repeat(2_000)}`, undefined, dir)!;
    vi.unstubAllEnvs();
    expect(text, name).toContain("expected '[REDACTED]' to be hidden");
    for (const word of value.split(" ")) expect(readFileSync(/Full output: (\S+)/.exec(text)![1]!, "utf8"), name).not.toContain(word);
  }
  // The journal's copy masks a passphrase only up to its first space. Both copies read as one failure, without the rest.
  vi.stubEnv("DB_PASSWORD", "longword horse battery");
  const red = `expected password=longword horse battery to be hidden\n${"noise\n".repeat(2_000)}`;
  expect(redactSecrets(red)).toContain("horse battery");
  expect(gateFailure("test", redactSecrets(red), undefined, dir)).toBe(gateFailure("test", red, undefined, dir));
  expect(gateFailure("test", red, undefined, dir)).not.toContain("horse battery");
  vi.unstubAllEnvs();
  // A value of a few characters is masked where it is assigned, and nowhere else.
  vi.stubEnv("DB_PASSWORD", "q!7");
  const tiny = gateFailure("test", `expected password=q!7 to be hidden, and q!7 is no word\n${"noise\n".repeat(2_000)}`, undefined, dir)!;
  expect(tiny).toContain("expected password=[REDACTED] to be hidden, and q!7 is no word");
  vi.unstubAllEnvs();
  vi.stubEnv("GIT_AUTHOR_NAME", "noise");
  expect(gateFailure("test", "noise\n".repeat(2_000), undefined, dir)).toContain("noise"); // an author is no secret
  vi.unstubAllEnvs();
});

test("the kept file holds all that a failed criterion printed, not only the end its details quote", () => {
  const output = `the cause is here, API_KEY=${"sk-ant-" + "c3d4".repeat(12)}\n${"later output\n".repeat(50)}`;
  const oracles = Array.from({ length: 30 }, (_, index) => ({ index, kind: "command", criterion: `check-${index}`, failure: "red", output }));
  const details = oracles.map(({ criterion }) => `oracle failed: $ ${criterion} (exit 1)\n${output.slice(-500)}`).join("\n");
  const live = gateFailure("acceptance", details, undefined, dir, oracles)!;
  const file = readFileSync(/Full output: (\S+)/.exec(live)![1]!, "utf8");
  expect(file.split("the cause is here")).toHaveLength(31);
  expect(file).toContain('Output of command "check-29":');
  expect(file).not.toContain("c3d4c3d4");
  const events = [{ ts: "", event: "gate-result", taskId: "T1", data: { gate: "acceptance", pass: false, details, oracles } }] as unknown as JournalEvent[];
  expect(journaledFailureBrief(events, "T1", (gate, text, evidence, said) => gateFailure(gate, text, evidence, dir, said))).toEqual([`acceptance: ${live}`]);
});

test("a short failure of a criterion that printed much names the file with all of it", () => {
  const output = `the cause is here\n${"diagnostic\n".repeat(4_000)}`;
  const details = "oracle failed: $ check (exit 1)\ndiagnostic\ndiagnostic";
  const said = gateFailure("acceptance", details, undefined, dir, [{ index: 0, kind: "command", criterion: "check", failure: "red", output }])!;
  expect(said.startsWith(`${details}\nFull output: `)).toBe(true);
  expect(readFileSync(/Full output: (\S+)/.exec(said)![1]!, "utf8")).toContain("the cause is here");
  // What the details already quote whole needs no file.
  expect(gateFailure("acceptance", details, undefined, dir, [{ index: 0, kind: "command", criterion: "check", failure: "red", output: "diagnostic\ndiagnostic\n" }])).toBeUndefined();
});

test("the kept file says which evidence the reporter had already cut or could not get", () => {
  const rows = [{ test: "tests/a.test.ts > one", text: "x".repeat(9_000), truncated: true }, { test: "tests/a.test.ts > two", text: "", unavailable: true }];
  const file = readFileSync(/Full output: (\S+)/.exec(gateFailure("test", "red", rows, dir)!)![1]!, "utf8");
  expect(file).toContain('"truncated": true');
  expect(file).toContain('"unavailable": true');
});

test("a line that says 'already committed' is not dropped because the kept file's path holds digits", () => {
  const brief = "test: FAIL tests/checkout.test.ts > already committed orders are not charged twice\nFull output: /tmp/runs/run-20261228-032053-0000000000012007/gate-output/test-0123456789abcdef.txt";
  expect(augmentRetryBrief(brief, { attempted: ["a".repeat(40)], carried: ["a".repeat(40)], present: new Set(["a".repeat(40)]) })).toContain("already committed orders are not charged twice");
});

test("the committed work is listed by file with the command that reads it", () => {
  const text = committedWork("12\t3\tsrc/run/a.ts\n-\t-\tdocs/shot.png\n0\t40\told name.txt\n", "0123456789abcdef0123456789abcdef01234567");
  expect(text.split("\n")).toEqual([
    "### The work under review (git diff 0123456789ab..HEAD)",
    "3 files, +12 -43. It is committed here: read it with `git diff 0123456789abcdef0123456789abcdef01234567..HEAD`, or one file with `-- <path>` added.",
    "- src/run/a.ts +12 -3", "- docs/shot.png (binary)", "- old name.txt +0 -40"]);
  expect(existsSync(join(dir, "gate-output"))).toBe(false);
});
