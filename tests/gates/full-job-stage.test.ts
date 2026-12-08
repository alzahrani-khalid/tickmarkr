import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { channelKey, shq, type BillingChannel } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { VerdictStore } from "../../src/gates/cache.js";
import { judgmentSubjectKey, runGates, type GateContext, type GateEvent } from "../../src/gates/run-gates.js";
import { validateGraph } from "../../src/graph/schema.js";
import { makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const known = "tests/repair.test.ts";
const command = "sh run.sh";
const testDebt = { skipped: true, infra: true, gateOwed: "test", testOwed: true };
const seat = (id: string, vendor = id): BillingChannel =>
  ({ adapter: id, model: id, vendor, tier: "frontier", channel: "api" });
const author = seat("author");
const primary = seat("primary");
const reviewer = seat("reviewer");
const earlier = seat("earlier");
const adjudicator = seat("adjudicator", earlier.vendor);

function fixture(options: {
  selected?: boolean;
  selectedRed?: boolean;
  review?: "no-verdict" | "material" | "green" | "no-seat" | "pending";
  dispute?: boolean;
  test?: "missing" | "disabled";
  testOnly?: boolean;
  dirty?: boolean;
} = {}) {
  const repo = makeRepo({
    "src/value.ts": "export const value = 1;\n",
    [known]: "// Known failing test\n",
    ".gitignore": "runs.log\n",
    "run.sh": [
      'printf "%s|%s\\n" "$(pwd -P)" "$*" >> runs.log',
      ...(options.selectedRed ? ['if [ "$#" -gt 0 ]; then echo "FAIL tests/repair.test.ts > known defect"; exit 1; fi'] : []),
    ].join("\n"),
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const baseRef = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "src/value.ts"), "export const value = 2;\n");
  git("commit", "-am", "candidate", "--no-gpg-sign");
  const subject = { roundTree: git("rev-parse", "HEAD^{tree}"), gatedHead: git("rev-parse", "HEAD") };
  if (options.dirty) writeFileSync(join(repo, "src/value.ts"), "export const value = 3;\n");
  const gates = [
    "build", "lint", "evidence", "scope",
    ...(options.testOnly ? [] : ["acceptance"]),
    ...(options.review ? ["review"] : []),
    "test",
  ];
  const task = validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1", {
    files: ["src/value.ts"], gates,
  })] }).tasks[0]!;
  if (options.test === "disabled") task.gates = task.gates.filter((gate) => gate !== "test");
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge = { adapter: primary.adapter, model: primary.model };
  const stateDir = makeTestTempDir("stage-verdicts-");
  const script = join(stateDir, "fake.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  const adapters = [primary, reviewer, adjudicator].map((billing) => {
    const adapter = new FakeAdapter(script);
    adapter.id = billing.adapter;
    adapter.headlessCommand = (file) => {
      const nonce = readFileSync(file, "utf8").match(/^VERDICT_NONCE: (.+)$/m)![1];
      if (billing === reviewer && options.review === "no-verdict") return "true";
      const material = options.review === "material";
      const reply = billing === reviewer
        ? { nonce, approve: !material, resolved: [], reraised: [],
          findings: material ? [{ note: "src/value.ts:1 — wrong value", severity: "material" }] : [] }
        : { nonce, pass: true, criteria: [{ criterion: "c1", met: true, reason: "verified",
          evidence: { path: "src/value.ts", line: 1 } }] };
      return `printf '%s' ${shq(JSON.stringify(reply))}`;
    };
    return adapter;
  });

  const context: GateContext = {
    worktree: repo, baseRef, stateDir, author, cfg, adapters,
    result: { ok: true, summary: "done", deviations: [], raw: "" },
    commands: options.test === "missing" ? {} : { test: command },
    baseline: { commands: {} },
    channels: [author, ...(options.dispute ? [earlier] : []), ...(options.review === "no-seat" ? [] : [reviewer])],
    judgeChannels: options.dispute ? [primary, adjudicator] : [primary],
    selectTests: options.selected,
    requiredRepairTests: options.selected ? [known] : undefined,
    ...(options.dispute && {
      carriedAuthors: [channelKey(author), channelKey(earlier)],
      priorJudgments: [{ commit: subject.gatedHead, judge: "prior:prior", criteria: [
        { id: "c1", key: judgmentSubjectKey(task, "done"), met: false, paths: ["src/value.ts"] },
      ] }],
    }),
  };

  async function run(overrides: Partial<GateContext> = {}) {
    const events: GateEvent[] = [];
    const deferFullTest = vi.fn(() => subject);
    const log = join(repo, "runs.log");
    const executions = () => existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];
    const seen = executions().length;
    const pending = options.review === "pending";
    const reviewPublished = Promise.withResolvers<void>();
    const acceptancePublished = Promise.withResolvers<void>();
    const driver = new SubprocessDriver();
    if (pending) {
      const waitOutput = driver.waitOutput.bind(driver);
      driver.waitOutput = async (slot, ...args) => {
        if (slot.name.startsWith("review")) await acceptancePublished.promise;
        return waitOutput(slot, ...args);
      };
    }
    const outcome = await runGates(task, {
      ...context, deferFullTest,
      via: { driver, nameFor: (role, adapter) => `${role}-${adapter}`, labelFor: (role) => role },
      onGate: async (event) => {
        events.push(event);
        if (event.phase === "note" && event.name === "judge-disagreement" && options.review && !pending)
          await reviewPublished.promise;
        if (event.phase === "end" && event.gate === "review") reviewPublished.resolve();
        if (event.phase === "end" && event.gate === "acceptance") acceptancePublished.resolve();
      },
      ...overrides,
    });
    return {
      ...outcome, deferFullTest, executions: executions().slice(seen),
      row: (gate: string) => outcome.results.find((row) => row.gate === gate),
      testEvents: events.filter((event) => event.gate === "test"),
    };
  }
  return { repo: git("rev-parse", "--show-toplevel"), subject, run };
}

afterEach(() => vi.restoreAllMocks());

test("injected deferral supplies round identity without a test verdict or a test event", async () => {
  const setup = fixture({ review: "no-verdict" });
  const result = await setup.run();
  expect(result.row("acceptance")?.pass).toBe(true);
  expect(result.row("review")?.meta).toMatchObject({ noVerdict: true });
  expect(result.candidateControl).toEqual({ kind: "full-test-deferred", ...setup.subject });
  expect(result.row("test")).toBeUndefined();
  expect(result.testEvents).toEqual([]);
  expect(result.executions).toEqual([]);

  const standalone = await fixture({ testOnly: true }).run({ verificationScope: "standalone", deferFullTest: undefined });
  expect(standalone.candidateControl).toBeUndefined();
  expect(standalone.row("test")?.pass).toBe(true);
  expect(standalone.executions).toHaveLength(1);

  const decline = vi.fn(() => undefined);
  const inRound = await fixture().run({ deferFullTest: decline });
  expect(decline).toHaveBeenCalledOnce();
  expect(inRound.candidateControl).toBeUndefined();
  expect(inRound.row("test")?.pass).toBe(true);
  expect(inRound.executions).toHaveLength(1);
});

test("a primed repair-screen lookup affects diagnostics without supplying the deferred full verdict", async () => {
  const setup = fixture({ selected: true });
  const primed = await setup.run({ selectTests: false, deferFullTest: undefined });
  expect(primed.executions).toEqual([`${setup.repo}|`]);
  expect(primed.row("test")?.pass).toBe(true);

  const read = vi.spyOn(VerdictStore.prototype, "get");
  const write = vi.spyOn(VerdictStore.prototype, "set");
  const result = await setup.run();
  expect(read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command, worktree: setup.repo }));
  expect(read.mock.results[0]?.value).toMatchObject({ pass: true });
  expect(write).not.toHaveBeenCalled();
  expect(result.candidateControl).toEqual({ kind: "full-test-deferred", ...setup.subject });
  expect(result.row("test")).toBeUndefined();
  expect(result.executions).toEqual([]);
  expect(result.testEvents).toEqual([]);
});

test("an eligible staged round bypasses both full-job routes and their late verdict-store access", async () => {
  const read = vi.spyOn(VerdictStore.prototype, "get");
  const write = vi.spyOn(VerdictStore.prototype, "set");
  for (const selected of [false, true]) {
    read.mockClear();
    write.mockClear();
    const setup = fixture({ selected });
    const result = await setup.run();
    expect(result.candidateControl).toEqual({ kind: "full-test-deferred", ...setup.subject });
    expect(result.row("test")).toBeUndefined();
    expect(result.executions).toEqual(selected ? [`${setup.repo}|${known}`] : []);
    expect(result.testEvents.filter((event) => event.phase === "start")).toHaveLength(selected ? 1 : 0);
    expect(result.testEvents.filter((event) => event.phase === "end").map((event) => event.result.meta?.selectedTests))
      .toEqual(selected ? [[known]] : []);
    expect(read.mock.calls.map(([identity]) => identity?.command)).toEqual(selected ? [command, `${command} '${known}'`] : []);
    expect(write.mock.calls.every(([identity]) => identity.command !== command)).toBe(true);
  }
});

test("missing or disabled test red review and red known-failing legs retain their distinct stage exits", async () => {
  for (const test of ["missing", "disabled"] as const) {
    const setup = fixture({ test });
    const ordinary = await setup.run({ deferFullTest: undefined });
    const result = await setup.run();
    expect(result.results.map(({ gate, pass, details }) => ({ gate, pass, details })))
      .toEqual(ordinary.results.map(({ gate, pass, details }) => ({ gate, pass, details })));
    expect(result.deferFullTest).not.toHaveBeenCalled();
    expect(result.executions).toEqual([]);
    expect(result.row("test")?.meta?.testOwed).toBeUndefined();
  }

  const review = await fixture({ review: "material", dispute: true }).run();
  expect(review.row("review")).toMatchObject({ pass: false, meta: { findings: [expect.objectContaining({ class: "review:material" })] } });
  expect(review.row("test")).toBeUndefined();
  expect(review.testEvents).toEqual([]);
  expect(review.deferFullTest).not.toHaveBeenCalled();

  const setup = fixture({ selected: true, selectedRed: true });
  const diagnostic = await setup.run();
  expect(diagnostic.row("test")).toMatchObject({ pass: false, meta: { selectedTests: [known] } });
  expect(diagnostic.row("test")?.meta?.testOwed).toBeUndefined();
  expect(diagnostic.row("acceptance")).toBeUndefined();
  expect(diagnostic.executions).toEqual([`${setup.repo}|${known}`]);
  expect(diagnostic.deferFullTest).not.toHaveBeenCalled();

  const dirty = await fixture({ dirty: true }).run();
  expect(dirty.row("build")?.meta).toMatchObject({ dirtyWorktree: true });
  expect(dirty.deferFullTest).not.toHaveBeenCalled();
  expect(dirty.executions).toEqual([]);
});

test("an owed acceptance case keeps diagnostic execution while adjudicator refusals keep their specified debt", async () => {
  const setup = fixture({ review: "no-verdict", dispute: true, selected: true });
  const diagnostic = await setup.run();
  expect(diagnostic.deferFullTest).not.toHaveBeenCalled();
  expect(diagnostic.row("acceptance")?.meta).toMatchObject({ gateOwed: "acceptance", skipped: true });
  expect(diagnostic.row("review")?.meta).toMatchObject({ noVerdict: true });
  expect(diagnostic.row("test")).toMatchObject({ pass: true, meta: { fullSuite: true } });
  expect(diagnostic.executions).toEqual([`${setup.repo}|${known}`, `${setup.repo}|`]);

  for (const review of ["pending", "green", "no-seat", undefined] as const) {
    const result = await fixture({ review, dispute: true }).run();
    expect(result.deferFullTest).not.toHaveBeenCalled();
    expect(result.row("acceptance")?.meta).toMatchObject({ cause: "adjudicator-not-independent" });
    expect(result.row("test")?.meta).toMatchObject(testDebt);
    expect(result.executions).toEqual([]);
    expect(result.testEvents.filter((event) => event.phase === "start")).toEqual([]);
    if (review === "pending") expect(result.row("review")?.meta).toMatchObject({ gateOwed: "review" });
    if (review === "green") expect(result.row("review")?.pass).toBe(true);
    if (review === "no-seat") expect(result.row("review")?.meta).toMatchObject({ noEligibleReviewer: true, seatRemedy: expect.any(String) });
  }

  for (const test of ["missing", "disabled"] as const) {
    const result = await fixture({ review: "no-verdict", dispute: true, test }).run();
    expect(result.row("acceptance")?.meta).toMatchObject({ gateOwed: "acceptance" });
    expect(result.row("test")).toBeUndefined();
    expect(result.testEvents).toEqual([]);
    expect(result.executions).toEqual([]);
    expect(result.deferFullTest).not.toHaveBeenCalled();
  }
}, 60_000);
