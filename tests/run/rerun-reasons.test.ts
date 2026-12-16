import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { shq, type BillingChannel } from "../../src/adapters/types.js";
import { approve } from "../../src/cli/commands/approve.js";
import { report } from "../../src/cli/commands/report.js";
import { status } from "../../src/cli/commands/status.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import { runDaemon } from "../../src/run/daemon.js";
import { GATE_RERUN_REASONS, Journal, gateRoundOutcomeLines, type JournalEvent } from "../../src/run/journal.js";
import { authedModels, COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

class Reviewer extends FakeAdapter {
  override id = "catalog-reviewer";
  override vendor = "catalog-reviewer";

  override async probe() {
    return { installed: true, authed: true, version: "fixture", models: [this.id], modelAuth: authedModels([this.id]) };
  }

  override channels(): BillingChannel[] {
    return [{ adapter: this.id, model: this.id, vendor: this.vendor, channel: "api", tier: "frontier" }];
  }

  override headlessCommand(promptFile: string): string {
    const nonce = extractPromptNonce(readFileSync(promptFile, "utf8"));
    return `printf 'Inspecting the catalog fixture\\n'; sleep 2; printf '%s\\n' ${shq(JSON.stringify({ nonce, approve: true, findings: [] }))}`;
  }
}

const runId = "run-catalog-recheck";
const gates = ["build", "lint", "evidence", "scope", "acceptance", "review", "test"];

function row(rows: JournalEvent[], event: string, gate: string) {
  return rows.find(entry => entry.event === event && entry.taskId === "T1" && entry.data.gate === gate);
}

async function reviewRecheck() {
  const { repo, fake, scriptPath } = setupRepo([T("T1", {
    gates,
    title: "Record the catalog entry",
    goal: "Store the transit instrument name.",
    files: ["instrument.txt"],
    routingHints: { pin: { via: "fake", model: "fake-1" } },
    acceptance: [{ oracle: "command", command: "test -s instrument.txt" }],
  })], {
    tasks: { T1: [{ shell: `echo transit > instrument.txt && ${COMMIT} "record instrument name"`,
      result: { ok: true, summary: "Stored the name" } }] },
  }, `concurrency: 1
gates: { build: "true", lint: "true", test: "true" }
review: { required: true, complexityThreshold: 0, timeoutMs: 1000, prefer: [catalog-reviewer] }
`);
  fake.channels = () => [{ adapter: "fake", vendor: fake.vendor, model: "fake-1", channel: "sub", tier: "frontier" }];
  const reviewer = new Reviewer(scriptPath);
  const options = { runId, adapters: [fake, reviewer], reviewMedians: false, approvalWindowMs: 0 };
  const journal = () => Journal.open(repo, runId);
  expect((await runDaemon(repo, options)).human).toEqual(["T1"]);
  const before = journal().read();
  expect(row(before, "gate-result", "review")?.data).toMatchObject({ noVerdict: true, cause: "timeout" });
  const config = join(repo, ".tickmarkr", "config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("timeoutMs: 1000", "timeoutMs: 4000")
    .replace('lint: "true"', 'lint: "true # changed lint input"'));
  await approve([runId, "T1", "--recheck", "--gate", "review"], repo);
  const readSurfaces = () => Promise.all([status([runId], repo), report([runId], repo)]);
  let reading: ReturnType<typeof readSurfaces> | undefined;
  const finished = await runDaemon(repo, { ...options, resume: true, narrate: event => {
    if (!reading && event.event === "phase-start" && event.data.gate === "review") {
      reading = readSurfaces();
      void reading.catch(() => {});
    }
  } });
  expect(finished.done).toEqual(["T1"]);
  const rows = journal().read();
  const live = await reading;
  expect(live).toBeDefined();
  return { before, rows, retry: rows.slice(before.length), live: live!, closed: await readSurfaces() };
}

describe("review timeout recheck outcomes", () => {
  let scenario: Awaited<ReturnType<typeof reviewRecheck>>;
  beforeAll(async () => { scenario = await reviewRecheck(); }, 60000);

  test("test: every gate of a retried round is journaled as reused by identity or as run again for one closed reason", () => {
    const { before, retry } = scenario;
    const acceptance = row(before, "gate-result", "acceptance")!;
    expect(row(retry, "gate-reused-verdict", "acceptance")?.data).toMatchObject({
      reason: "identity", sourceHead: acceptance.data.subjectHead, sourceTs: acceptance.ts,
      sourceAttempt: acceptance.data.attempt,
    });
    expect(row(retry, "phase-start", "acceptance")).toBeUndefined();
    for (const gate of ["scope", "evidence", "review"]) {
      expect(row(retry, "phase-start", gate)?.data.rerunReason).toBe("no usable verdict");
      expect(row(retry, "gate-result", gate)?.data).not.toHaveProperty("rerunReason");
    }
    expect(row(retry, "gate-reused-verdict", "review")).toBeUndefined();
    const reasons = retry.flatMap(entry => entry.data.rerunReason === undefined ? [] : [entry.data.rerunReason]);
    expect(reasons.every(reason => (GATE_RERUN_REASONS as readonly unknown[]).includes(reason))).toBe(true);
    expect([...new Set(retry.filter(entry => entry.data.rerunReason !== undefined || entry.event === "gate-reused-verdict")
      .map(entry => entry.data.gate))].sort()).toEqual([...gates].sort());
  });

  test("test: status and the report print the same reuse and rerun reasons during the round and after the task merges", () => {
    const { rows, live, closed } = scenario;
    expect(row(rows, "gate-result", "review")?.data.noVerdict).toBe(true);
    expect(rows.some(entry => entry.event === "merge" && entry.taskId === "T1")).toBe(true);
    const words = [
      "T1 build ran again (worktree rebuilt)",
      "T1 lint ran again (inputs changed)",
      "T1 review ran again (no usable verdict)",
      "T1 acceptance reused (identity)",
    ];
    for (const output of [...live, ...closed]) {
      for (const phrase of words) expect(output).toContain(phrase);
    }
    expect(live[0]).toContain("review running · limitMs 4000 · limitSource resume");
    expect(closed[0]).not.toContain("review running · limitMs");
  });

  test("test: a build lint or test gate names its reason on its result row and a waived skipped or unreached gate names none", () => {
    const { retry } = scenario;
    for (const [gate, reason] of [["build", "worktree rebuilt"], ["lint", "inputs changed"]]) {
      expect(row(retry, "phase-start", gate!)?.data).not.toHaveProperty("rerunReason");
      expect(row(retry, "gate-result", gate!)?.data.rerunReason).toBe(reason);
    }
    expect(row(retry, "gate-reused-verdict", "test")?.data).toHaveProperty("key");
    expect(row(retry, "gate-result", "test")?.data).not.toHaveProperty("rerunReason");

    const entry = (event: string, data: JournalEvent["data"]): JournalEvent =>
      ({ event, taskId: "T2", ts: "2026-12-01T00:00:00.000Z", data });
    const shortCircuit = [
      entry("gate-waiver-carried", { gate: "review" }),
      entry("phase-start", { phase: "gates", rerunGates: ["lint", "test", "acceptance"] }),
      entry("phase-start", { phase: "gate:lint", gate: "lint" }),
      entry("gate-result", { gate: "lint", skipped: true }),
      entry("phase-start", { phase: "gate:test", gate: "test" }),
      entry("gate-result", { gate: "test", pass: false, rerunReason: "forced" }),
      entry("task-human", { kind: "gate-fail" }),
    ];
    expect(gateRoundOutcomeLines(shortCircuit).get("T2")).toEqual([
      "T2 review waived", "T2 lint skipped", "T2 test ran again (forced)", "T2 acceptance unreached",
    ]);
  });
});
