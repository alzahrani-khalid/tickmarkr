// Rows 486, 508 (b): the closed case table of isolatedRerunTrigger — each trigger beside the baits that take none.
import { describe, expect, test } from "vitest";
import { isolatedRerunTrigger } from "../../src/gates/timeout-shaped.js";
import { validateGraph } from "../../src/graph/schema.js";
import { T } from "../helpers/tmprepo.js";

const SUBJECT = "a".repeat(40);
const OUTSIDE = "tests/outside.test.ts";
const CLEAN = "\nclassification: regression; runner-level diagnostic: never-started 0; reporter errors 0; runner vitest";
const task = validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1", { files: ["src/**"] })] }).tasks[0]!;
/** An in-scope behavioral red: no outside-scope trigger, so each row tests only the field it varies. */
const red = (over: Record<string, unknown> = {}) => ({
  gate: "test", pass: false, commit: SUBJECT, classification: "regression", disposition: "behavioral", fullSuite: true,
  failingFiles: ["src/a.test.ts"], details: `FAIL src/a.test.ts > reads one\nAssertionError: expected 1 to be 2${CLEAN}`, ...over,
});
const entry = (message: string) => `FAIL src/a.test.ts > suite > reads one: ${message}`;

describe("rows 486, 508 (b) — isolatedRerunTrigger (pure, zero tokens)", () => {
  test("the isolated rerun trigger closed table names outside scope, timing only and host load and every bait takes no trigger", () => {
    const cores = 8;
    // outside-scope: outsideScopeRed's own rule for the task
    const outside = red({ failingFiles: [OUTSIDE], details: `FAIL ${OUTSIDE} > reads one\nAssertionError: expected 1 to be 2${CLEAN}` });
    expect(isolatedRerunTrigger(outside, task, cores)).toBe("outside-scope");
    expect(isolatedRerunTrigger({ ...outside, commit: undefined }, task, cores), "no subject").toBeUndefined();
    expect(isolatedRerunTrigger(outside, { ...task, files: [] }, cores), "unrestricted files[]").toBeUndefined();
    expect(isolatedRerunTrigger({ ...outside, details: `FAIL ${OUTSIDE} > reads one` }, task, cores), "no runner certificate").toBeUndefined();
    // the first reason wins: an outside red that is also timing-only names outside-scope
    expect(isolatedRerunTrigger({ ...outside, failingTests: [entry("Test timed out in 5000ms.")], load1Mean: 99 }, task, cores)).toBe("outside-scope");
    // timing-only: every entry a FAIL file > title: message whose message is a wall-clock bound
    for (const messages of [
      ["Test timed out in 5000ms.\nIf this is a long-running test, pass a timeout value"], ["Hook timed out in 10000ms."], ["Test timed out in #ms."],
      ["expected 1180 to be less than 1000"], ["expected 1180 to be less than or equal to 1000"], ["expected 12.5 to be below 10"],
      ["expected # to be at most #"], ["Test timed out in 5000ms.", "expected 2100 to be below 2000"],
    ]) expect(isolatedRerunTrigger(red({ failingTests: messages.map(entry) }), task, cores), messages.join(" | ")).toBe("timing-only");
    for (const [bait, failingTests] of [
      ["an entry with no message", ["FAIL src/a.test.ts > reads one"]],
      ["a bare FAIL file", ["FAIL src/a.test.ts"]],
      ["expected a to be b", [entry("expected a to be b")]],
      ["greater than", [entry("expected 900 to be greater than 1000")]],
      ["a mixed list", [entry("Test timed out in 5000ms."), entry("expected 1 to be 2")]],
      ["no failingTests list", undefined],
      ["an empty list", []],
      ["socket timed out", [entry("socket timed out")]],
      ["a timing message not at the message head", [entry("AssertionError: wrapped Test timed out in 5000ms.")]],
    ] as const) expect(isolatedRerunTrigger(red(failingTests === undefined ? {} : { failingTests: [...failingTests] }), task, cores), bait).toBeUndefined();
    // the reporter's attribution (failureEvidence[].test = file > fullName) splits title from message exactly: spaces in
    // a path, newlines and colons in a title, colons in a message; each bound operand complete
    const owned = (entries: string[], tests: string[]) => red({ failingTests: entries, failureEvidence: tests.map((test) => ({ test, text: "", unavailable: true })) });
    for (const [label, row] of [
      ["a path with a space", owned(["FAIL tests/slow path.test.ts > slow: expected 1 to be below 2"], ["tests/slow path.test.ts > slow"])],
      ["a path with a space, unattributed", red({ failingTests: ["FAIL tests/slow path.test.ts > slow: expected 1 to be below 2"] })],
      ["a title with a newline", owned(["FAIL src/a.test.ts > multi\nline: Test timed out in 5000ms."], ["src/a.test.ts > multi\nline"])],
      ["a title with a newline, unattributed", red({ failingTests: ["FAIL src/a.test.ts > multi\nline: Test timed out in 5000ms."] })],
      ["a title with a colon", owned(["FAIL src/a.test.ts > case: one: Test timed out in 5000ms."], ["src/a.test.ts > case: one"])],
    ] as const) expect(isolatedRerunTrigger(row, task, cores), label).toBe("timing-only");
    for (const [bait, row] of [
      ["socket timed out before a bound", owned([entry("socket timed out: expected 2 to be below 3")], ["src/a.test.ts > suite > reads one"])],
      ["socket timed out before a bound, unattributed", red({ failingTests: [entry("socket timed out: expected 2 to be below 3")] })],
      ["a bound in the title, an assertion in the message", owned(["FAIL src/a.test.ts > case: expected 2 to be below 3: expected 1 to be 2"], ["src/a.test.ts > case: expected 2 to be below 3"])],
      ["a bound in the title, unattributed", red({ failingTests: ["FAIL src/a.test.ts > case: expected 2 to be below 3: expected 1 to be 2"] })],
      ["a numeric prefix followed by units", red({ failingTests: [entry("expected 1 to be below 2.5seconds")] })],
      ["a bound followed by more text", red({ failingTests: [entry("expected 1 to be below 2 items")] })],
      ["a timeout followed by more text on its line", red({ failingTests: [entry("Test timed out in 5000ms.: expected 1 to be 2")] })],
      ["an attributed entry with no message", owned(["FAIL src/a.test.ts > case: Test timed out in 5ms."], ["src/a.test.ts > case: Test timed out in 5ms."])],
    ] as const) expect(isolatedRerunTrigger(row, task, cores), bait).toBeUndefined();
    // host-load: load1Mean finite and at least twice the cores
    expect(isolatedRerunTrigger(red({ load1Mean: 16 }), task, cores)).toBe("host-load");
    expect(isolatedRerunTrigger(red({ load1Mean: 190 }), task, cores)).toBe("host-load");
    expect(isolatedRerunTrigger(red({ load1Mean: 15.9 }), task, cores), "below twice the cores").toBeUndefined();
    expect(isolatedRerunTrigger(red({ load1Mean: 16 }), task, 9), "cores injected").toBeUndefined();
    for (const [bait, over] of [
      ["load1Mean missing", {}], ["load1Mean non-numeric", { load1Mean: "190" }], ["load1Mean NaN", { load1Mean: Number.NaN }],
      ["load1Mean infinite", { load1Mean: Number.POSITIVE_INFINITY }], ["a high load1Max beside a lower load1Mean", { load1Max: 190, load1Mean: 4 }],
    ] as const) expect(isolatedRerunTrigger(red(over), task, cores), bait).toBeUndefined();
    // the default cores is the host's availableParallelism(): a mean far above any host still names host-load
    expect(isolatedRerunTrigger(red({ load1Mean: 1e9 }), task)).toBe("host-load");
  });
});
