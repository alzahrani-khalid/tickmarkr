import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { acceptanceGate } from "../../src/gates/acceptance.js";
import * as llm from "../../src/gates/llm.js";
import { dewrapPaneVerdict, extractJson, extractVerdictJson, runHeadless } from "../../src/gates/llm.js";
import { validateGraph } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { COMMIT, makeRepo, setupRepo, T } from "../helpers/tmprepo.js";

const task = validateGraph({
  version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 3, acceptance: ["greets by name"] }],
}).tasks[0];

const twoCriteria = validateGraph({
  version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [{ id: "T2", title: "t", goal: "g", shape: "implement", complexity: 3, acceptance: ["first", "second"] }],
}).tasks[0];

function fakeWithJudge(judge: unknown): FakeAdapter {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-judge-"));
  const p = join(dir, "s.json");
  writeFileSync(p, JSON.stringify({ tasks: {}, judge }));
  return new FakeAdapter(p);
}

function repoWithDiff(): { repo: string; base: string } {
  const repo = makeRepo({ "greet.js": "module.exports = () => 'hi';\n" });
  const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  writeFileSync(join(repo, "greet.js"), "module.exports = (n) => `hi ${n}`;\n");
  execSync("git add -A && git commit -m greet --no-gpg-sign", { cwd: repo });
  return { repo, base };
}

describe("extractJson", () => {
  test("fenced block, bare object, garbage", () => {
    expect(extractJson('noise\n```json\n{"a":1}\n```\ntail')).toEqual({ a: 1 });
    expect(extractJson('prose {"pass":true,"criteria":[]} more')).toEqual({ pass: true, criteria: [] });
    expect(extractJson("no json here")).toBeNull();
  });
});

// OBS-155 regression. The fixture is the VERBATIM pane capture from the k3 pane-judge probe
// (run-20260724-224703) — the exact bytes acceptance parsed, per captureLlmOutput's contract.
// k3's verdict was flawless; the pane hard-wrapped it under a "• " bullet with 2-space
// continuation indents, splitting words mid-token, so no line begins with `{` and extractJson
// returned null. That scored a perfect verdict as a flake and burned a retry on another channel.
describe("dewrapPaneVerdict (OBS-155)", () => {
  const NONCE = "9d83ffd3";
  const capture = readFileSync(join(import.meta.dirname, "../fixtures/k3-pane-verdict/frame-01.txt"), "utf8");

  test("a hard-wrapped bullet verdict is unreadable raw and parses once de-wrapped", () => {
    // guard the fixture: if a line ever starts with `{`, the capture was tidied and this is theatre
    expect(capture.split("\n").some((line) => line.trimStart().startsWith("{"))).toBe(false);
    expect(capture).toContain(`TICKMARKR_EXIT_${NONCE}:0`);

    expect(extractJson(capture)).toBeNull();

    const verdict = extractJson<{ nonce: string; pass: boolean; criteria: { met: boolean }[] }>(
      dewrapPaneVerdict(capture, NONCE),
    );
    expect(verdict?.nonce).toBe(NONCE);
    expect(verdict?.pass).toBe(true);
    expect(verdict?.criteria[0].met).toBe(true);
  });

  test("the nonce is the acceptance test — a verdict this call did not ask for is never reconstructed", () => {
    // wrong nonce: bytes come back untouched, so the gate still sees an unparseable verdict and
    // fails closed. This is the property that keeps a de-wrapper from loosening a fail-closed gate.
    expect(dewrapPaneVerdict(capture, "deadbeef")).toBe(capture);
    expect(extractJson(dewrapPaneVerdict(capture, "deadbeef"))).toBeNull();
  });

  test("the original rendering survives verbatim for the evidence capture", () => {
    expect(dewrapPaneVerdict(capture, NONCE).startsWith(capture)).toBe(true);
  });

  test("output with no verdict at all is left alone", () => {
    expect(dewrapPaneVerdict("just prose, no braces", NONCE)).toBe("just prose, no braces");
  });
});

// OBS-209 regression. The fixture is the VERBATIM raw the review gate captured and scored
// `malformed-verdict` on run-20260728-110135 T1 — kimi's verdict was a complete, nonce-bound
// APPROVAL, but a bare `{` earlier in its own reasoning captured dewrap's findIndex scan, so the
// real verdict below was unreachable and a passing review parked the task instead.
describe("dewrapPaneVerdict — a decoy brace must not capture the scan (OBS-209)", () => {
  const NONCE = "c9194ce4";
  const capture = readFileSync(
    join(import.meta.dirname, "../fixtures/k3-review-verdict/decoy-brace-01.txt"), "utf8",
  );

  test("the decoy is real: an earlier brace-start line precedes the verdict and cannot parse", () => {
    // guard the fixture — if this shape is ever tidied away the regression stops being tested
    const braceLines = capture.split("\n")
      .map((line, i) => (line.trimStart().startsWith("{") ? i : -1)).filter((i) => i >= 0);
    expect(braceLines.length).toBeGreaterThanOrEqual(2);
    expect(capture.split("\n")[braceLines[0]!]!.trim()).toBe("{"); // the decoy: a lone brace
    expect(capture).toContain(`TICKMARKR_EXIT_${NONCE}:0`);
  });

  test("the approval is recovered, so a passing review is no longer scored malformed", () => {
    // the gate's own path is nonce-gated, and on the raw bytes it returns null — that null IS the
    // defect: it became `malformed-verdict` and parked a task the reviewer had approved
    expect(extractVerdictJson(capture, NONCE)).toBeNull();

    const verdict = extractVerdictJson<{ approve: boolean; findings: { defer?: boolean }[] }>(
      dewrapPaneVerdict(capture, NONCE), NONCE,
    );
    expect(verdict?.approve).toBe(true);
    // both findings were minor and deferred — this verdict never justified a park
    expect(verdict?.findings.every((f) => f.defer)).toBe(true);
  });

  test("nonce-binding is why an unrelated object in the transcript cannot pose as the verdict", () => {
    // extractJson happily returns a package-deps blob the reviewer quoted mid-transcript; only the
    // nonce-gated path rejects it. This is the property that makes de-wrapping safe to widen.
    expect(extractJson(capture)).not.toBeNull();
    expect(extractVerdictJson(capture, "deadbeef")).toBeNull();
  });

  test("fail-closed survives: a verdict this call did not ask for is still never reconstructed", () => {
    expect(dewrapPaneVerdict(capture, "deadbeef")).toBe(capture);
    expect(extractVerdictJson(dewrapPaneVerdict(capture, "deadbeef"), "deadbeef")).toBeNull();
  });
});

describe("runHeadless", () => {
  test("routes prompt file through adapter.headlessCommand", async () => {
    const fake = fakeWithJudge({ pass: true, criteria: [] });
    const out = await runHeadless(fake, "fake-1", "TICKMARKR-JUDGE\njudge this", "/tmp");
    expect(out).toContain('"pass"');
  });
});

describe("acceptanceGate", () => {
  test("a verdict covering every criterion id exactly once with all met parses as a pass", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "uses n" }] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r).toMatchObject({ gate: "acceptance", pass: true });
    expect(r.details).toContain("c1");
  });

  test("failing verdict → fail listing unmet criteria", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({ pass: false, criteria: [{ criterion: "c1", met: false, reason: "hardcoded" }] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toContain("hardcoded");
  });

  test("test: a verdict with a malformed or absent comment block parses exactly as today with no new failure mode", async () => {
    const { repo, base } = repoWithDiff();
    const verdict = {
      pass: false,
      criteria: [{
        criterion: "c1",
        met: false,
        reason: "hardcoded",
        evidence: { path: "greet.js", line: 1 },
      }],
    };
    const absent = await acceptanceGate(
      task,
      repo,
      base,
      { adapter: fakeWithJudge(verdict), model: "fake-1" },
    );
    const malformed = await acceptanceGate(
      task,
      repo,
      base,
      {
        adapter: fakeWithJudge({
          ...verdict,
          comments: [{ path: "greet.js", line: "one", body: "replace the shortcut" }],
        }),
        model: "fake-1",
      },
    );

    expect(malformed).toEqual(absent);
    expect(malformed.pass).toBe(false);
    expect(malformed.details).not.toContain("Anchored review");
  });

  test("a verdict omitting a criterion id fails closed", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({ pass: true, criteria: [] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/missing criterion id c1/i);
    expect(r.meta?.unparseable).toBeUndefined();
  });

  test("a verdict whose overall pass contradicts an unmet item fails closed", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: false, reason: "missing" }] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/pass=true contradicts unmet criterion c1/i);
    expect(r.meta?.unparseable).toBeUndefined();
  });

  test("a verdict with fewer criteria than judge items fails naming the missing id", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] });
    const r = await acceptanceGate(twoCriteria, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/missing criterion id c2/i);
    expect(r.meta?.unparseable).toBeUndefined();
  });

  test("a verdict with a duplicate criterion id fails closed", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({
      pass: true,
      criteria: [
        { criterion: "c1", met: true, reason: "ok" },
        { criterion: "c1", met: true, reason: "dup" },
      ],
    });
    const r = await acceptanceGate(twoCriteria, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/duplicate criterion id c1/i);
    expect(r.details).toMatch(/missing criterion id c2/i);
    expect(r.meta?.unparseable).toBeUndefined();
  });

  test("a verdict with an unknown criterion id fails closed", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({
      pass: true,
      criteria: [{ criterion: "c9", met: true, reason: "bogus" }],
    });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/unknown criterion id c9/i);
    expect(r.details).toMatch(/missing criterion id c1/i);
    expect(r.meta?.unparseable).toBeUndefined();
  });

  test("a verdict with a non-string reason fails closed", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({
      pass: true,
      criteria: [{ criterion: "c1", met: true, reason: 42 }],
    });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/malformed verdict shape/i);
    // S23: a schema failure is a protocol failure — unparseable, so GATE-09 retries the judge, never a charged red
    expect(r.meta).toMatchObject({ unparseable: true, cause: "malformed-verdict", judge: "fake:fake-1" });
  });

  test("verdict with more items than criteria fails closed even when all met=true", async () => {
    const { repo, base } = repoWithDiff();
    const multiClause = validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T3", title: "t", goal: "g", shape: "implement", complexity: 3,
        acceptance: [{ oracle: "judge", text: "clause one; clause two; clause three" }] }],
    }).tasks[0];
    const fake = fakeWithJudge({
      pass: true,
      criteria: [
        { criterion: "c1", met: true, reason: "ok" },
        { criterion: "c2", met: true, reason: "ok" },
        { criterion: "c3", met: true, reason: "ok" },
      ],
    });
    const r = await acceptanceGate(multiClause, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/unknown criterion id c2/i);
    expect(r.meta?.unparseable).toBeUndefined();
  });

  test("the judge prompt renders each criterion with its stable id", async () => {
    const { repo, base } = repoWithDiff();
    let capturedPrompt = "";
    const fake = fakeWithJudge({
      pass: true,
      criteria: [
        { criterion: "c1", met: true, reason: "ok" },
        { criterion: "c2", met: true, reason: "ok" },
      ],
    });
    const orig = fake.headlessCommand.bind(fake);
    fake.headlessCommand = (promptFile, model) => {
      capturedPrompt = readFileSync(promptFile, "utf8");
      return orig(promptFile, model);
    };
    await acceptanceGate(twoCriteria, repo, base, { adapter: fake, model: "fake-1" });
    expect(capturedPrompt).toContain("[c1] first");
    expect(capturedPrompt).toContain("[c2] second");
  });

  test("a judge that ran out of time is recorded so, whatever it had printed", async () => {
    const { repo, base } = repoWithDiff();
    for (const output of ["", "still working", "You've hit your usage limit."]) {
      const spy = vi.spyOn(llm, "runLlmDetailed").mockResolvedValue({ output, exitCode: 1, timedOut: true });
      const r = await acceptanceGate(task, repo, base, { adapter: fakeWithJudge({}), model: "fake-1" });
      spy.mockRestore();
      expect(r.meta, output).toMatchObject({ cause: "timeout", infra: true });
      expect(r.meta, output).not.toHaveProperty("limited");
    }
  });

  test("the acceptance judge invocation uses a 900000ms timeout", async () => {
    const { repo, base } = repoWithDiff();
    const spy = vi.spyOn(llm, "runLlmDetailed").mockImplementation(async (_a, _m, prompt) => {
      const n = llm.extractPromptNonce(prompt)!;
      return { output: JSON.stringify({ nonce: n, pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] }), timedOut: false };
    });
    await acceptanceGate(task, repo, base, { adapter: fakeWithJudge({}), model: "fake-1" });
    expect(spy).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), undefined, 900_000,
    );
    spy.mockRestore();
  });

  test("diff over the configured cap fails closed before any judge call", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] });
    const command = fake.headlessCommand.bind(fake);
    let calls = 0;
    fake.headlessCommand = (...args) => { calls++; return command(...args); };
    const opts = { testCmd: undefined, diffCap: 1 };
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" }, undefined, opts);
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/diff exceeds verifiable cap/i);
    expect(r.details).toMatch(/split the task/i);
    expect(r.details).toMatch(/raise gates\.diffCap/i);
    expect(r.meta).toMatchObject({ parkKind: "diff-cap", permittedBytes: 1 });
    expect(calls).toBe(0);
  });

  test("unparseable judge output fails closed", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge("not an object at all");
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/unparseable/i);
  });

  // v1.19 (T1, still true under T2): a typed {oracle:"judge"} item renders into the judge prompt via
  // the same shared helper as the worker prompt (no [object Object]). Under T2 judge items are the ONLY
  // thing rendered — deterministic oracles run mechanically and never reach the prompt.
  test("typed judge acceptance items render into the judge prompt without breaking the gate", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] });
    const typedTask = validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T9", title: "t", goal: "g", shape: "implement", complexity: 3,
        acceptance: [{ oracle: "judge", text: "reads nice" }] }],
    }).tasks[0];
    const r = await acceptanceGate(typedTask, repo, base, { adapter: fake, model: "fake-1" });
    expect(r).toMatchObject({ gate: "acceptance", pass: true });
    expect(r.details).toContain("c1");
  });
});

// v1.19 (T2): deterministic command/test oracles run mechanically, fail-closed, BEFORE any LLM judge
// dispatch. A judge verdict can never override a failed command/test. Named-test oracles filter the
// detected test runner via -t. Only-judge tasks warn.
describe("acceptanceGate — deterministic oracles (T2)", () => {
  const task = (acceptance: unknown[]) => validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "TD", title: "t", goal: "g", shape: "implement", complexity: 3, acceptance }],
  }).tasks[0];

  // judge would fail-closed IF consulted: a pass here proves it never ran (zero LLM calls).
  const noCall = () => fakeWithJudge("DEFINITELY NOT JSON");

  test("a command oracle whose own execution produced no verdict records an infra cause naming that blocker, so an unevaluable oracle billed against the diff fails", async () => {
    const { repo, base } = repoWithDiff();
    const command = "printf '%s\\n' 'Token not found in system keyring' 'Error: Process from config.webServer was not able to start. Exit code: 1' >&2; exit 1";
    const r = await acceptanceGate(
      task([{ oracle: "command", command }]),
      repo,
      base,
      { adapter: noCall(), model: "fake-1" },
    );

    expect(r).toMatchObject({
      gate: "acceptance",
      pass: false,
      meta: { cause: "oracle-execution", classification: "infra", infra: true, retryable: false },
    });
    expect(r.details).toContain("Token not found in system keyring");
    expect(r.details).toContain("Process from config.webServer was not able to start");
    expect(r.details).toContain("verified nothing");
    expect(r.details).not.toMatch(/unparseable/i); // the judge was never dispatched
  });

  test("test: acceptance oracles terminated by SIGTERM 143 or SIGKILL 137 record terminal infrastructure non-verdicts naming the signal; a real assertion failure in the same suite still records a chargeable quality red", async () => {
    const { repo, base } = repoWithDiff();
    const named = task([{ oracle: "test", test: "reports an oracle verdict" }]);
    const cases = [
      { code: 143, signal: "SIGTERM" },
      { code: 137, signal: "SIGKILL" },
    ];

    for (const { code, signal } of cases) {
      const r = await acceptanceGate(named, repo, base, { adapter: noCall(), model: "fake-1" }, undefined, {
        testCmd: `bash -c 'printf "%s\\n" " ↓ |suite| tests/oracle.test.ts (1 test | 1 skipped)" "      Tests  0 passed | 1 skipped (1)"; exit ${code}'`,
      });
      expect(r).toMatchObject({
        gate: "acceptance",
        pass: false,
        meta: { cause: "oracle-execution", classification: "infra", infra: true, retryable: false },
      });
      expect(r.details).toContain(`exit ${code}`);
      expect(r.details).toContain(signal);
      expect(r.details).toContain("verified nothing");
    }

    const assertion = await acceptanceGate(named, repo, base, { adapter: noCall(), model: "fake-1" }, undefined, {
      testCmd: "bash -c 'printf \"%s\\n\" \"FAIL  tests/oracle.test.ts > reports an oracle verdict\" \"AssertionError: expected true to be false\" \"      Tests  1 failed (1)\"; exit 143'",
    });
    expect(assertion).toMatchObject({ gate: "acceptance", pass: false });
    expect(assertion.details).toContain("AssertionError");
    expect(assertion.meta?.infra).not.toBe(true);
    expect(assertion.meta?.retryable).toBeUndefined();

    for (const code of [128, 255]) {
      const ordinaryFailure = await acceptanceGate(named, repo, base, { adapter: noCall(), model: "fake-1" }, undefined, {
        testCmd: `bash -c 'exit ${code}'`,
      });
      expect(ordinaryFailure).toMatchObject({ gate: "acceptance", pass: false });
      expect(ordinaryFailure.details).toContain(`exit ${code}`);
      expect(ordinaryFailure.details).not.toContain("signal-shaped");
      expect(ordinaryFailure.meta?.infra).not.toBe(true);
    }
  });

  test("test: a runner reporting zero tests run and no failure identity classifies as infrastructure on a nonzero exit; an assertion failure carrying the same nonzero exit still charges its attempt", async () => {
    const { repo, base } = repoWithDiff();
    const named = task([{ oracle: "test", test: "reports an oracle verdict" }]);
    const zeroRun = await acceptanceGate(named, repo, base, { adapter: noCall(), model: "fake-1" }, undefined, {
      testCmd: "bash -c 'printf \"%s\\n\" \" ↓ |suite| tests/oracle.test.ts (4 tests | 4 skipped)\" \"      Tests  0 passed | 4 skipped (4)\"; exit 7'",
    });
    expect(zeroRun).toMatchObject({
      gate: "acceptance",
      pass: false,
      meta: { cause: "oracle-execution", classification: "infra", infra: true, retryable: false },
    });
    expect(zeroRun.details).toContain("zero tests run");
    expect(zeroRun.details).toContain("verified nothing");

    const assertion = await acceptanceGate(named, repo, base, { adapter: noCall(), model: "fake-1" }, undefined, {
      testCmd: "bash -c 'printf \"%s\\n\" \"FAIL  tests/oracle.test.ts > reports an oracle verdict\" \"AssertionError: expected one to equal two\" \"      Tests  1 failed (1)\"; exit 7'",
    });
    expect(assertion).toMatchObject({ gate: "acceptance", pass: false });
    expect(assertion.details).toContain("exit 7");
    expect(assertion.details).toContain("AssertionError");
    expect(assertion.meta?.infra).not.toBe(true);
    expect(assertion.meta?.retryable).toBeUndefined();
  });

  test("command oracle exits non-zero → fails before any LLM judge dispatch", async () => {
    const { repo, base } = repoWithDiff();
    const r = await acceptanceGate(task([{ oracle: "command", command: "printf 'boom\\n' >&2; exit 7" }]), repo, base, { adapter: noCall(), model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/exit 7/);
    expect(r.details).toContain("boom"); // stderr tail surfaced as context
    expect(r.details).not.toMatch(/unparseable/i); // judge never ran
  });

  test("command oracle exits zero → passes with zero LLM calls", async () => {
    const { repo, base } = repoWithDiff();
    const r = await acceptanceGate(task([{ oracle: "command", command: "true" }]), repo, base, { adapter: noCall(), model: "fake-1" });
    expect(r.pass).toBe(true);
    expect(r.details).toMatch(/exit 0/);
    expect(r.details).not.toMatch(/unparseable/i);
  });

  test("only deterministic oracles (command + test) → passes with zero LLM calls; test named in details", async () => {
    const { repo, base } = repoWithDiff();
    const r = await acceptanceGate(
      task([{ oracle: "command", command: "true" }, { oracle: "test", test: "greets by name" }]),
      repo, base, { adapter: noCall(), model: "fake-1" }, undefined,
      { testCmd: `bash -c 'printf "%s\\n" "      Tests  1 passed | 0 skipped (1)"'` },
    );
    expect(r.pass).toBe(true);
    expect(r.details).toContain("greets by name");
    expect(r.details).not.toMatch(/unparseable/i);
  });

  test("test oracle fails → names the test + exit code, fail-closed, zero LLM calls", async () => {
    const { repo, base } = repoWithDiff();
    const r = await acceptanceGate(
      task([{ oracle: "test", test: "greets by name" }]),
      repo, base, { adapter: noCall(), model: "fake-1" }, undefined, { testCmd: "false" },
    );
    expect(r.pass).toBe(false);
    expect(r.details).toContain("greets by name");
    expect(r.details).toMatch(/exit/);
    expect(r.details).not.toMatch(/unparseable/i);
  });

  test("test oracle with no testCmd configured → fails closed naming the test", async () => {
    const { repo, base } = repoWithDiff();
    const r = await acceptanceGate(
      task([{ oracle: "test", test: "greets" }]),
      repo, base, { adapter: fakeWithJudge({ pass: true, criteria: [] }), model: "fake-1" },
    );
    expect(r.pass).toBe(false);
    expect(r.details).toContain("greets");
  });

  test("a passing judge can never override a failed deterministic oracle", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({ pass: true, criteria: [] }); // a judge that WOULD pass
    const r = await acceptanceGate(
      task([{ oracle: "command", command: "exit 1" }, { oracle: "judge", text: "looks nice" }]),
      repo, base, { adapter: fake, model: "fake-1" },
    );
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/exit 1/);
    expect(r.details).not.toMatch(/judge passed/);
  });

  test("deterministic passes THEN judge runs — details carry both, no only-judge warning", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] });
    const r = await acceptanceGate(
      task([{ oracle: "command", command: "true" }, { oracle: "judge", text: "reads nice" }]),
      repo, base, { adapter: fake, model: "fake-1" },
    );
    expect(r.pass).toBe(true);
    expect(r.details).toMatch(/exit 0/);       // deterministic line present
    expect(r.details).toContain("c1"); // judge line present
    expect(r.details).not.toMatch(/warning/i); // not only-judge → no warning
  });
});

test("parsed judge refusals never acquire infra metadata from credential-like prose", async () => {
  const reason = "the login handler accepts the credentials but the error banner is missing; the secrets, tokens and keyring copy are also wrong";
  const { repo, base } = repoWithDiff();
  const judge = fakeWithJudge({
    pass: false,
    criteria: [{ criterion: "c1", met: false, reason, evidence: { path: "greet.js", line: 1 } }],
  });
  const r = await acceptanceGate(task, repo, base, { adapter: judge, model: "fake-1" });

  expect(r.pass).toBe(false);
  expect(r.details).toContain(reason);
  expect(r.meta?.infra).not.toBe(true);
  expect(r.meta?.retryable).toBeUndefined();
});

// v1.64 gate-integrity: adversarial rubric — the judge prompt carries the completion-faking checklist,
// every criterion row must quote diff evidence, and a quote the judged diff doesn't contain is a
// hallucinated verdict (treated as unparseable → GATE-09 failover retry).
describe("acceptanceGate — adversarial judge rubric (v1.64)", () => {
  test("the acceptance judge prompt names the completion faking shortcuts as an explicit checklist", async () => {
    const { repo, base } = repoWithDiff();
    let capturedPrompt = "";
    const fake = fakeWithJudge({ pass: true, criteria: [] });
    const orig = fake.headlessCommand.bind(fake);
    fake.headlessCommand = (promptFile, model) => {
      capturedPrompt = readFileSync(promptFile, "utf8");
      return orig(promptFile, model);
    };
    await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(capturedPrompt).toContain("Completion-faking checklist");
    for (const shortcut of ["hardcoded-result", "test-weakening", "vacuous-assertion", "fixture-overfit", "self-mocking", "check-bypass"]) {
      expect(capturedPrompt).toContain(shortcut);
    }
    // the checklist instructs the verdict to name which shortcut a failed criterion matches
    expect(capturedPrompt).toMatch(/criterion fails.*name which shortcut/i);
    // the response format demands the per-criterion structured-citation evidence field
    expect(capturedPrompt).toContain('"evidence"');
    expect(capturedPrompt).toMatch(/structured citation/i);
    expect(capturedPrompt).toContain('"line"');
  });

  test("a judge verdict citing a line the diff changed parses and its verdict stands", async () => {
    const { repo, base } = repoWithDiff();
    // S23: evidence cites line 1 of greet.js, the line repoWithDiff's committed change rewrites
    const ok = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "greets by name", evidence: { path: "greet.js", line: 1 } }] });
    const r1 = await acceptanceGate(task, repo, base, { adapter: ok, model: "fake-1" });
    expect(r1).toMatchObject({ gate: "acceptance", pass: true });
    expect(r1.meta?.unparseable).toBeUndefined();
    // a failing verdict with genuine evidence stands too — the parsed verdict decides
    const bad = fakeWithJudge({ pass: false, criteria: [{ criterion: "c1", met: false, reason: "hardcoded-result shortcut", evidence: { path: "greet.js", line: 1 } }] });
    const r2 = await acceptanceGate(task, repo, base, { adapter: bad, model: "fake-1" });
    expect(r2.pass).toBe(false);
    expect(r2.details).toContain("hardcoded-result");
    expect(r2.meta?.unparseable).toBeUndefined();
  });

  test("a judge verdict whose quoted evidence is absent from the diff fails closed", async () => {
    // the bystander file exists in the worktree but never changes: quoting it proves the check runs
    // against the diff the judge received, not the worktree or any other artifact
    const repo = makeRepo({ "greet.js": "module.exports = () => 'hi';\n", "bystander.txt": "untouched worktree text\n" });
    const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    writeFileSync(join(repo, "greet.js"), "module.exports = (n) => 'hi ' + n;\n");
    execSync("git add -A && git commit -m greet --no-gpg-sign", { cwd: repo });
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok", evidence: "untouched worktree text" }] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    // S23: no option accepts a string — a quote is a malformed verdict whatever text it holds
    expect(r.details).toMatch(/malformed verdict shape/i);
    // treated as unparseable: GATE-09 retries the judge on a failover channel off this meta
    expect(r.meta).toMatchObject({ unparseable: true, cause: "malformed-verdict", judge: "fake:fake-1" });
  });

  test("a judge verdict missing the evidence field entirely fails closed", async () => {
    const { repo, base } = repoWithDiff();
    // spy bypasses the fake adapter's zero-token evidence-injection seam: the gate itself must reject
    const spy = vi.spyOn(llm, "runLlmDetailed").mockImplementation(async (_a, _m, prompt) => {
      const n = llm.extractPromptNonce(prompt)!;
      return { output: JSON.stringify({ nonce: n, pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] }), timedOut: false };
    });
    const r = await acceptanceGate(task, repo, base, { adapter: fakeWithJudge({}), model: "fake-1" });
    spy.mockRestore();
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/malformed verdict shape/i);
  });

  test("an empty evidence string fails closed like an absent quote", async () => {
    const { repo, base } = repoWithDiff();
    // every diff contains the empty string — a vacuous quote must not slip through includes()
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok", evidence: "  " }] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.meta).toMatchObject({ unparseable: true });
  });

  test("existing passing and failing judge verdict fixtures keep their outcomes under the extended schema", async () => {
    const { repo, base } = repoWithDiff();
    // pre-v1.64 fixtures carry no evidence field — the fake seam cites the first entry of the gate's citable
    // index for them (S23), so the whole zero-token suite keeps its outcomes while real judges face the strict schema
    const pass = await acceptanceGate(task, repo, base,
      { adapter: fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "uses n" }] }), model: "fake-1" });
    expect(pass).toMatchObject({ gate: "acceptance", pass: true });
    const fail = await acceptanceGate(task, repo, base,
      { adapter: fakeWithJudge({ pass: false, criteria: [{ criterion: "c1", met: false, reason: "hardcoded" }] }), model: "fake-1" });
    expect(fail.pass).toBe(false);
    expect(fail.details).toContain("hardcoded");
    expect(fail.meta?.unparseable).toBeUndefined();
    const inconsistent = await acceptanceGate(task, repo, base,
      { adapter: fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: false, reason: "contradiction" }] }), model: "fake-1" });
    expect(inconsistent.pass).toBe(false);
    expect(inconsistent.details).toMatch(/pass=true contradicts unmet criterion c1/i);
  });
});

// v1.70 evidence-comparison T1: evidence is a structured {path, line} citation checked against the
// diff's actual changed hunks — a citation to an untouched file or an unchanged line fails closed, and
// a met criterion with no citation at all is malformed shape (the same failure a missing field is today).
describe("acceptanceGate — evidence-addressed citation (v1.70)", () => {
  test("a verdict citing a file and line genuinely changed in the judged diff is accepted as valid evidence for that criterion", async () => {
    const { repo, base } = repoWithDiff(); // repoWithDiff rewrites greet.js line 1 — cite that added line
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "uses n", evidence: { path: "greet.js", line: 1 } }] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r).toMatchObject({ gate: "acceptance", pass: true });
    expect(r.meta?.unparseable).toBeUndefined();
  });

  test("a verdict citing a file untouched by the judged diff is rejected as fabricated evidence rather than accepted", async () => {
    // bystander.txt exists in the repo but the committed diff only touches greet.js
    const repo = makeRepo({ "greet.js": "module.exports = () => 'hi';\n", "bystander.txt": "one\ntwo\nthree\n" });
    const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    writeFileSync(join(repo, "greet.js"), "module.exports = (n) => 'hi ' + n;\n");
    execSync("git add -A && git commit -m greet --no-gpg-sign", { cwd: repo });
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok", evidence: { path: "bystander.txt", line: 1 } }] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/evidence absent from the judged diff/i);
    // S23: constant diagnostics name no model value; the cause and the dispatched judge carry the identity
    expect(r.meta).toMatchObject({ unparseable: true, cause: "malformed-verdict", judge: "fake:fake-1" });
  });

  test("a verdict citing a line outside every changed hunk of a file that was otherwise touched is rejected rather than accepted", async () => {
    // a 20-line file; only line 10 changes, so git's 3-line context hunk covers ~7..13 — line 1 is
    // in the diff's file but outside every changed hunk
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const repo = makeRepo({ "big.txt": lines });
    const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    writeFileSync(join(repo, "big.txt"), lines.replace("line 10\n", "line 10 CHANGED\n"));
    execSync("git add -A && git commit -m edit --no-gpg-sign", { cwd: repo });
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok", evidence: { path: "big.txt", line: 1 } }] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/evidence absent from the judged diff/i);
    expect(r.meta).toMatchObject({ unparseable: true });
  });

  test("a criterion marked met with no citation at all fails the same way a malformed verdict shape fails today", async () => {
    const { repo, base } = repoWithDiff();
    // spy bypasses the fake seam's evidence injection: a met criterion returned with NO evidence field
    const spy = vi.spyOn(llm, "runLlmDetailed").mockImplementation(async (_a, _m, prompt) => {
      const n = llm.extractPromptNonce(prompt)!;
      return { output: JSON.stringify({ nonce: n, pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] }), timedOut: false };
    });
    const r = await acceptanceGate(task, repo, base, { adapter: fakeWithJudge({}), model: "fake-1" });
    spy.mockRestore();
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/malformed verdict shape/i);
    // S23: the raw citation shape is checked before the schema — a protocol failure, not a charged red
    expect(r.meta).toMatchObject({ unparseable: true, cause: "malformed-verdict", judge: "fake:fake-1" });
  });

  // OBS-129: a single-line modification (the T4/c2 shape — e.g. PRIOR_RELEASE_VERSION moving forward) where
  // the judge cites an ADJACENT line of the same hunk, not the exact `+` line. Two frontier judges did this
  // on correct work and the exact-added-line check voided the whole verdict, looping to a human park.
  // The fix accepts any new-file line inside the changed hunk; the anti-hallucination guard still rejects a
  // line outside every hunk (covered by the "outside every changed hunk" test above).
  test("OBS-129: a citation to a context line inside the changed hunk validates, not only the exact +line", async () => {
    const src = Array.from({ length: 8 }, (_, i) => `const L${i + 1} = ${i + 1};`).join("\n") + "\n";
    const repo = makeRepo({ "consts.ts": src });
    const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    writeFileSync(join(repo, "consts.ts"), src.replace("const L4 = 4;", "const L4 = 40;")); // only line 4 changes
    execSync("git add -A && git commit -m edit --no-gpg-sign", { cwd: repo });
    // line 4 is the `+` line; git's 3-context hunk spans new-file lines 1..7, so line 3 is a context line
    // inside the SAME changed hunk — a near-miss the pre-OBS-129 exact check rejected.
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "L4 moved forward", evidence: { path: "consts.ts", line: 3 } }] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r).toMatchObject({ gate: "acceptance", pass: true });
    expect(r.meta?.unparseable).toBeUndefined();
  });

  test("OBS-129: the judge prompt lists the citable new-file line numbers per changed file", async () => {
    const { repo, base } = repoWithDiff(); // repoWithDiff rewrites greet.js line 1 → citable entry for greet.js line 1
    let capturedPrompt = "";
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] });
    const orig = fake.headlessCommand.bind(fake);
    fake.headlessCommand = (promptFile, model) => { capturedPrompt = readFileSync(promptFile, "utf8"); return orig(promptFile, model); };
    await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(capturedPrompt).toMatch(/Citable evidence lines/i);
    expect(capturedPrompt).toMatch(/\nCITABLE_LINES_BEGIN ([0-9a-f]{8})\n\{"path":"greet\.js","lines":\[1\]\}\nCITABLE_LINES_END \1\n/);
  });

  test("the judge context represents each deleted file as a file-level fact rather than its full deleted body", async () => {
    const repo = makeRepo({
      "retired/alpha.ts": "ALPHA_DELETED_BODY\n".repeat(200),
      "retired/beta.ts": "BETA_DELETED_BODY\n".repeat(200),
      "kept.ts": "export const kept = 'before';\n",
    });
    const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    rmSync(join(repo, "retired"), { recursive: true });
    writeFileSync(join(repo, "kept.ts"), "export const kept = 'after';\n");
    execSync("git add -A && git commit -m retire --no-gpg-sign", { cwd: repo });

    let capturedPrompt = "";
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "retired" }] });
    const orig = fake.headlessCommand.bind(fake);
    fake.headlessCommand = (promptFile, model) => {
      capturedPrompt = readFileSync(promptFile, "utf8");
      return orig(promptFile, model);
    };

    await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(capturedPrompt).toContain("deleted file: retired/alpha.ts");
    expect(capturedPrompt).toContain("deleted file: retired/beta.ts");
    expect(capturedPrompt).not.toContain("ALPHA_DELETED_BODY");
    expect(capturedPrompt).not.toContain("BETA_DELETED_BODY");
  });
});

describe("acceptanceGate — only-judge warning (T2)", () => {
  test("only judge oracles → warning in details; judge verdict still decides", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge({ pass: true, criteria: [{ criterion: "c1", met: true, reason: "uses n" }] });
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(true);
    expect(r.details).toMatch(/warning/i);
  });

  test("only judge oracles + unparseable verdict → fails closed (today's behavior preserved)", async () => {
    const { repo, base } = repoWithDiff();
    const fake = fakeWithJudge("not an object at all");
    const r = await acceptanceGate(task, repo, base, { adapter: fake, model: "fake-1" });
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/unparseable/i);
    expect(r.meta).toMatchObject({ unparseable: true });
  });
});

test("test: a signal-killed oracle red neither increments the run loop's gate-failure count nor funds a fresh ladder rung; an evaluated assertion failure at the same gate does both", async () => {
  const signal = setupRepo(
    [T("T1", { acceptance: [{ oracle: "command", command: "exit 143" }] })],
    { tasks: { T1: [{ shell: `echo landed > landed.txt && ${COMMIT} landed`, result: { ok: true, summary: "landed" } }] } },
  );
  const signalSummary = await runDaemon(signal.repo, { adapters: [signal.fake], runId: "run-oracle-signal-infra" });
  expect(signalSummary.human).toEqual(["T1"]);

  const signalEvents = Journal.open(signal.repo, "run-oracle-signal-infra").read();
  const signalRed = signalEvents.find((event) =>
    event.event === "gate-result" && event.taskId === "T1" && event.data.gate === "acceptance"
  );
  expect(signalRed?.data).toMatchObject({ pass: false, infra: true, retryable: false });
  expect(String(signalRed?.data.details)).toContain("SIGTERM");
  expect(signalEvents.filter((event) => event.event === "task-dispatch" && event.taskId === "T1")).toHaveLength(1);
  expect(signalEvents.some((event) => event.event === "escalation" && event.taskId === "T1")).toBe(false);
  expect(Journal.open(signal.repo, "run-oracle-signal-infra").readTelemetry().find((row) => row.taskId === "T1")?.gateFails).toBe(0);

  const assertionCommand = `case "$(cat marker.txt)" in
    one) printf '%s\\n' 'AssertionError: marker one failed'; exit 1 ;;
    two) printf '%s\\n' 'AssertionError: marker two failed'; exit 1 ;;
    three) printf '%s\\n' 'AssertionError: marker three failed'; exit 1 ;;
    *) exit 0 ;;
  esac`;
  const assertion = setupRepo(
    [T("T1", { acceptance: [{ oracle: "command", command: assertionCommand }] })],
    { tasks: { T1: [
      { shell: `echo one > marker.txt && ${COMMIT} one`, result: { ok: true, summary: "one" } },
      { shell: `echo two > marker.txt && ${COMMIT} two`, result: { ok: true, summary: "two" } },
      { shell: `echo three > marker.txt && ${COMMIT} three`, result: { ok: true, summary: "three" } },
      { shell: `echo pass > marker.txt && ${COMMIT} pass`, result: { ok: true, summary: "pass" } },
    ] } },
  "gates: { test: 'test -e .git' }\n",
  );
  const assertionSummary = await runDaemon(assertion.repo, { adapters: [assertion.fake], runId: "run-oracle-assertion-quality" });
  expect(assertionSummary.done).toEqual(["T1"]);

  const assertionEvents = Journal.open(assertion.repo, "run-oracle-assertion-quality").read();
  const assertionReds = assertionEvents.filter((event) =>
    event.event === "gate-result" && event.taskId === "T1"
      && event.data.gate === "acceptance" && event.data.pass === false
  );
  expect(assertionReds).toHaveLength(3);
  expect(assertionReds.every((event) => event.data.infra === undefined)).toBe(true);
  expect(assertionReds.every((event) => String(event.data.details).includes("AssertionError"))).toBe(true);
  expect(Journal.open(assertion.repo, "run-oracle-assertion-quality").readTelemetry().find((row) => row.taskId === "T1")?.gateFails).toBe(3);

  const escalations = assertionEvents.filter((event) => event.event === "escalation" && event.taskId === "T1");
  expect(escalations.slice(0, 2).map((event) => event.data.repair)).toEqual([1, 2]);
  expect(escalations[2]?.data).toMatchObject({ step: "retry" });
  expect(escalations[2]?.data.repair).toBeUndefined();
  const dispatches = assertionEvents.filter((event) => event.event === "task-dispatch" && event.taskId === "T1");
  expect(dispatches[3]?.data.retryMode).toBe("fresh");
}, 120_000);
