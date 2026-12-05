import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { channelKey, shq, type BillingChannel } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { fetchTaskDiff } from "../../src/gates/review.js";
import { judgmentSubjectKey, runGates, type GateContext, type GateEvent } from "../../src/gates/run-gates.js";
import { validateGraph } from "../../src/graph/schema.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

type Review = "no-verdict" | "material" | "green" | "declined" | "no-seat" | "diff-cap" | "closure" | "absent";
const seat = (id: string, vendor: string): BillingChannel =>
  ({ adapter: id, model: id, vendor, tier: "frontier", channel: "api" });
const author = seat("author", "author-vendor");
const primary = seat("primary", "primary-vendor");
const reviewer = seat("reviewer", "review-vendor");

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return {
    release,
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([promise, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("gate publication barrier timed out")), 10_000);
        })]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function round(review: Review, options: {
  late?: boolean; test?: "missing" | "disabled"; authorVendorUnknown?: boolean;
} = {}) {
  const path = review === "declined" ? "docs/change.md" : "a.txt";
  const repo = makeRepo({ [path]: "before\n" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const baseRef = git("rev-parse", "HEAD");
  writeFileSync(join(repo, path), "after\n");
  git("commit", "-am", "candidate", "--no-gpg-sign");
  const commit = git("rev-parse", "HEAD");
  const task = validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1", {
    files: [path],
  })] }).tasks[0]!;
  if (review === "absent") task.gates = task.gates.filter((gate) => gate !== "review");
  if (options.test === "disabled") task.gates = task.gates.filter((gate) => gate !== "test");
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge = { adapter: primary.adapter, model: primary.model };
  const carried = { class: "review:material" as const, path, symbol: "value", note: "value is wrong",
    fingerprint: `review:material|${path}|value` };
  const closure: GateContext["reviewClosure"] = review === "diff-cap" ? {
    reviewer: channelKey(reviewer), verdictLine: 1, subject: baseRef, reviewedCommit: baseRef, findings: [carried],
  } : undefined;
  if (closure) cfg.gates.diffCap = (await fetchTaskDiff(repo, baseRef)).logicBytes;

  const fixtures = makeTestTempDir("adjudicator-");
  const witness = join(fixtures, "test-runs");
  const script = join(fixtures, "fake.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  const commands: Record<string, string> = options.test === "missing" ? {} : { test: `echo ran >> ${shq(witness)}` };
  const earlier = seat("earlier", options.authorVendorUnknown ? "unknown" : "earlier-vendor");
  const second = seat("second", "earlier-vendor");
  const seats = review === "no-seat" ? [author, earlier] : [author, earlier, reviewer];
  const calls: string[] = [];
  const adapters = [primary, second, reviewer].map((billing) => {
    const adapter = new FakeAdapter(script);
    adapter.id = billing.adapter;
    adapter.headlessCommand = (file) => {
      calls.push(billing.adapter);
      const nonce = readFileSync(file, "utf8").match(/^VERDICT_NONCE: (.+)$/m)![1];
      const reply = billing === reviewer
        ? { nonce, approve: review !== "material", resolved: [], reraised: [],
          findings: review === "material" ? [{ note: `${path}:1 — wrong value`, severity: "material" }] : [] }
        : { nonce, pass: true, criteria: [{ criterion: "c1", met: true, reason: "verified", evidence: { path, line: 1 } }] };
      return billing === reviewer && review === "no-verdict" ? "true" : `printf '%s' ${shq(JSON.stringify(reply))}`;
    };
    return adapter;
  });

  const reviewPublished = latch();
  const reviewOutputReady = latch();
  const acceptancePublished = latch();
  const driver = new SubprocessDriver();
  if (options.late) {
    // Deliver the completed pane snapshot only after acceptance settles, even if cleanup closes it.
    const waitOutput = driver.waitOutput.bind(driver);
    const read = driver.read.bind(driver);
    let captured: { id: string; output: string } | undefined;
    driver.waitOutput = async (slot, ...args) => {
      const matched = await waitOutput(slot, ...args);
      if (matched && slot.name.startsWith("review")) {
        captured = { id: slot.id, output: await read(slot, 400) };
        reviewOutputReady.release();
        await acceptancePublished.wait();
      }
      return matched;
    };
    driver.read = (slot, lines) => slot.id === captured?.id ? Promise.resolve(captured.output) : read(slot, lines);
  }
  const events: GateEvent[] = [];
  const { results } = await runGates(task, {
    worktree: repo, baseRef, author, result: { ok: true, summary: "done", deviations: [], raw: "" },
    commands, baseline: { commands: {} }, cfg, adapters, channels: seats, judgeChannels: [primary, second],
    via: { driver, nameFor: (role, adapter) => `${role}-${adapter}`, labelFor: (role) => role },
    carriedAuthors: [channelKey(author), channelKey(earlier)], reviewClosure: closure,
    carriedFindings: review === "closure" ? [carried] : undefined,
    priorJudgments: [{ commit, judge: "prior:prior", criteria: [
      { id: "c1", key: judgmentSubjectKey(task, "done"), met: false, paths: [path] },
    ] }],
    onGate: async (event) => {
      events.push(structuredClone(event));
      if (event.phase === "note" && event.name === "judge-disagreement" && review !== "absent") {
        await (options.late ? reviewOutputReady : reviewPublished).wait();
      }
      if (event.phase === "end" && event.gate === "review" && !options.late) {
        reviewPublished.release();
        // Keep the notification pending while acceptance samples the published result.
        await acceptancePublished.wait();
      }
      if (event.phase === "end" && event.gate === "acceptance") acceptancePublished.release();
    },
  });
  const row = (gate: string) => results.find((result) => result.gate === gate);
  const acceptance = row("acceptance");
  const reason = "no adjudicator independent of the task's authors is available";
  expect(acceptance, acceptance?.details).toMatchObject({ pass: false, meta: {
    cause: "adjudicator-not-independent", infra: true, classification: "infra", retryable: false,
    judgeDisagreement: { outcome: reason },
  } });
  expect(acceptance?.details).toBe(reason);
  expect(acceptance?.meta).not.toHaveProperty("judgment");
  expect(calls.filter((id) => id !== reviewer.adapter)).toEqual([primary.adapter]);
  if (options.late) expect(calls.filter((id) => id === reviewer.adapter)).toEqual([reviewer.adapter]);
  return {
    acceptance, row, results, events,
    starts: events.filter((event) => event.phase === "start" && event.gate === "test").length,
    runs: existsSync(witness) ? readFileSync(witness, "utf8").trim().split("\n") : [],
  };
}

const testDebt = { skipped: true, infra: true, gateOwed: "test", testOwed: true };

test("a review no-verdict published before the adjudicator settlement point takes the owed acceptance branch while one arriving after is cancelled and owed", async () => {
  const early = await round("no-verdict");
  expect(early.row("review")?.meta).toMatchObject({ noVerdict: true });
  expect(early.acceptance?.meta).toMatchObject({ skipped: true, gateOwed: "acceptance" });
  expect(early.starts).toBe(1);
  expect(early.runs).toEqual(["ran"]);
  expect(early.row("test")?.pass).toBe(true);

  const late = await round("no-verdict", { late: true });
  expect(late.row("review")?.meta).toMatchObject({ skipped: true, gateOwed: "review" });
  expect(late.row("review")?.meta).not.toHaveProperty("noVerdict");
  expect(late.acceptance?.meta).not.toHaveProperty("gateOwed");
  expect(late.row("test")?.meta).toMatchObject(testDebt);
  expect(late.starts).toBe(0);
  expect(late.runs).toEqual([]);
}, 30_000);

test("a material review red published before the adjudicator settlement point decides the round with no test debt while one arriving after is cancelled", async () => {
  const early = await round("material");
  expect(early.row("review")).toMatchObject({ pass: false, meta: { findings: [expect.objectContaining({ class: "review:material" })] } });
  expect(early.row("test")).toBeUndefined();
  expect(early.starts).toBe(0);
  expect(early.runs).toEqual([]);

  const late = await round("material", { late: true });
  expect(late.row("review")?.meta).toMatchObject({ gateOwed: "review" });
  expect(late.row("review")?.meta).not.toHaveProperty("findings");
  expect(late.row("test")?.meta).toMatchObject(testDebt);
}, 30_000);

test("an adjudicator independence park after a green or declined review or with no review gate owes the configured test on its own row", async () => {
  for (const review of ["green", "declined", "absent"] as const) {
    const result = await round(review);
    if (review === "green") expect(result.row("review")?.pass).toBe(true);
    if (review === "declined") expect(result.row("review")?.meta).toMatchObject({ skipped: true, policy: "judge-only" });
    if (review === "absent") expect(result.row("review")).toBeUndefined();
    expect(result.row("test")?.meta).toMatchObject(testDebt);
    expect(result.acceptance?.meta).not.toHaveProperty("testOwed");
    expect(result.row("review")?.meta?.testOwed).toBeUndefined();
    expect(result.starts).toBe(0);
    expect(result.runs).toEqual([]);
  }
}, 30_000);

test("an adjudicator independence park after a review refusal keeps that refusal row its remedy and its debt as published", async () => {
  for (const review of ["no-seat", "diff-cap", "closure"] as const) {
    const result = await round(review);
    const row = result.row("review");
    expect(row?.pass).toBe(false);
    expect(result.events.filter((event) => event.phase === "end" && event.gate === "review"))
      .toEqual([{ phase: "end", gate: "review", result: row }]);
    if (review === "no-seat") expect(row?.meta).toMatchObject({ noEligibleReviewer: true, seatRemedy: expect.any(String) });
    if (review === "diff-cap") {
      expect(row?.meta).toMatchObject({ parkKind: "diff-cap" });
      expect(row?.details).toContain("split the task, or raise gates.diffCap");
    }
    if (review === "closure") expect(row?.meta).toMatchObject({ closureInvalid: true, cause: "malformed-verdict" });
    expect(row?.meta).not.toHaveProperty("gateOwed");
    expect(result.row("test")?.meta).toMatchObject(testDebt);
    expect(result.starts).toBe(0);
    expect(result.runs).toEqual([]);
  }
}, 30_000);

test("an adjudicator independence park with a missing or disabled test emits no test start and runs no test command in any review state", async () => {
  for (const test of ["missing", "disabled"] as const) {
    for (const review of ["no-verdict", "material", "green", "declined", "no-seat", "diff-cap", "closure", "absent"] as const) {
      const result = await round(review, { test });
      expect(result.starts).toBe(0);
      expect(result.runs).toEqual([]);
      expect(result.results.some((row) => row.meta?.gateOwed === "test" || row.meta?.testOwed === true)).toBe(false);
    }
    const pending = await round("no-verdict", { test, late: true });
    expect(pending.row("review")?.meta).toMatchObject({ gateOwed: "review" });
    expect(pending.starts).toBe(0);
    expect(pending.runs).toEqual([]);
    expect(pending.results.some((row) => row.meta?.gateOwed === "test" || row.meta?.testOwed === true)).toBe(false);
  }
}, 120_000);

test("an adjudicator whose author vendor resolved as unknown is never treated as independent and parks the round", async () => {
  const result = await round("absent", { authorVendorUnknown: true });
  expect(result.row("test")?.meta).toMatchObject(testDebt);
}, 30_000);
