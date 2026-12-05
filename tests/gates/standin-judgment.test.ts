import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { type BillingChannel } from "../../src/adapters/types.js";
import { approve } from "../../src/cli/commands/approve.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { judgmentSubjectKey, runGates } from "../../src/gates/run-gates.js";
import { loadGraph } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal, priorJudgments } from "../../src/run/journal.js";
import { classifyRepairDisposition } from "../../src/run/repair-disposition.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const acceptance = ["first behavior", "second behavior"];
const verdict = (first: boolean, second: boolean) => ({
  pass: first && second,
  criteria: [first, second].map((met, i) => ({
    criterion: `c${i + 1}`, met, reason: met ? "behavior present" : "behavior missing", evidence: { path: "a.txt", line: 1 },
  })),
});

function fixture(judge: unknown) {
  return setupRepo([T("T1", {
    acceptance, files: ["a.txt"], gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
  })], {
    judge,
    consult: { action: "human", notes: "operator decides" },
    tasks: { T1: [{ shell: `echo work > a.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
  }, "gates: { build: 'true', test: 'true', lint: 'true' }\n");
}

class StandInFleet extends FakeAdapter {
  override channels(cfg: Parameters<FakeAdapter["channels"]>[0]): BillingChannel[] {
    return super.channels(cfg).map((channel) => ({ ...channel, vendor: "fake-a" }));
  }
}

function acceptanceRows(journal: Journal) {
  return journal.read().filter((row) => row.taskId === "T1" && row.event === "gate-result" && row.data.gate === "acceptance");
}

function appendLegacyAcceptance(journal: Journal, data: Record<string, unknown>) {
  const row = { ts: new Date().toISOString(), event: "gate-result", taskId: "T1", data: { ...data, gate: "acceptance" } };
  appendFileSync(join(journal.dir, "journal.jsonl"), JSON.stringify(row) + "\n");
  return row;
}

test("a primary judge sharing the author's vendor journals its verdict and the not independent key but no durable judgment", async () => {
  const { repo, scriptPath } = fixture(verdict(true, true));
  const runId = "run-standin-pass";
  const summary = await runDaemon(repo, { runId, adapters: [new StandInFleet(scriptPath)], approvalWindowMs: 1 });
  expect(summary.done).toEqual(["T1"]);
  const rows = acceptanceRows(Journal.open(repo, runId));
  expect(rows).toHaveLength(1);
  expect(rows[0]!.data).toMatchObject({ pass: true, judgeIndependent: false });
  expect(rows[0]!.data).not.toHaveProperty("judgment");
}, 120_000);

test("a legacy row whose stand-in primary and stand-in adjudicator agreed is skipped by the prior judgment reader", () => {
  const { repo } = fixture(verdict(true, true));
  const journal = Journal.create(repo, "run-standin-legacy");
  const judgment = { commit: "legacy-commit", judge: "fake:fake-1", criteria: [{ id: "c1", key: "key", met: true, paths: ["a.txt"] }] };
  appendLegacyAcceptance(journal, { pass: true, judgeIndependent: false, judgment,
    adjudication: { primary: "fake:fake-1", adjudicator: "fake:fake-2", agreed: true, criteria: ["c1"] } });
  expect(priorJudgments(journal.read(), "T1")).toEqual([]);
  expect(acceptanceRows(journal)[0]!.data.judgment).toEqual(judgment);
});

test("the journal writer and prior reader apply the durable judgment table to ordinary and stand-in verdicts", () => {
  const { repo } = fixture(verdict(true, true));
  const journal = Journal.create(repo, "run-standin-table");
  const criteria = [
    { id: "c1", key: "key-1", met: true, paths: ["a.txt"] },
    { id: "c2", key: "key-2", met: false, paths: ["a.txt"] },
  ];
  const record = { commit: "subject", criteria };
  const agreement = { adjudicatorIndependent: true, agreed: true, criteria: ["c2"] };
  const cases = [
    { data: { judgment: { ...record, criteria: [null] } }, ids: undefined },
    { data: { judgment: record }, ids: ["c1", "c2"] },
    { data: { judgment: record, judgeIndependent: true }, ids: ["c1", "c2"] },
    { data: { judgment: record, judgeIndependent: false, adjudication: agreement }, ids: ["c2"] },
    { data: { judgment: record, judgeIndependent: false, adjudication: { ...agreement, agreed: false } }, ids: undefined },
    { data: { judgment: record, judgeIndependent: false, adjudication: { ...agreement, adjudicatorIndependent: false } }, ids: undefined },
    { data: { judgment: record, judgeIndependent: false, adjudication: { ...agreement, criteria: undefined } }, ids: undefined },
    { data: { judgment: record, judgeIndependent: false, adjudication: { ...agreement, criteria: ["c2", 1] } }, ids: undefined },
  ];
  for (const { data, ids } of cases) {
    const expected = ids ? { ...record, criteria: criteria.filter((c) => ids.includes(c.id)) } : undefined;
    const legacy = appendLegacyAcceptance(journal, data);
    journal.append("gate-result", "T1", { gate: "acceptance", pass: false, ...data });
    const [storedLegacy, written] = acceptanceRows(journal).slice(-2);
    expect(storedLegacy).toEqual(JSON.parse(JSON.stringify(legacy)));
    expect(written!.data).toMatchObject({ pass: false });
    expect(written!.data.judgment).toEqual(expected);
    expect(priorJudgments([storedLegacy!], "T1")).toEqual(expected ? [expected] : []);
  }
});

test("a stand-in primary confirmed by an independent adjudicator on one criterion keeps a durable record of that criterion alone", async () => {
  // fake-2 flakes as primary, so the retry can only use fake-1. The distinct fake-2 then adjudicates.
  const { repo, fake } = fixture(["garbage", verdict(true, false), verdict(true, true)]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const baseRef = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "a.txt"), "work\n");
  git("add", "a.txt");
  git("commit", "--no-gpg-sign", "-m", "work");
  const commit = git("rev-parse", "HEAD");
  const task = loadGraph(repo).tasks[0]!;
  const cfg = structuredClone(DEFAULT_CONFIG);
  const channels = fake.channels(cfg);
  cfg.judge = { adapter: "fake", model: "fake-2" };
  const first = { id: "c1", key: judgmentSubjectKey(task, acceptance[0]!), met: false, paths: ["a.txt"] };
  const unmet = { id: "c2", key: judgmentSubjectKey(task, acceptance[1]!), met: false, paths: ["a.txt"] };
  const journal = Journal.create(repo, "run-standin-confirmed");
  const calls: string[] = [];
  const headless = fake.headlessCommand.bind(fake);
  fake.headlessCommand = (path, model) => {
    calls.push(model);
    return headless(path, model);
  };
  const { results } = await runGates(task, {
    worktree: repo, baseRef, author: channels[0]!, result: { ok: true, summary: "work", deviations: [], raw: "" },
    commands: {}, baseline: { commands: {} }, cfg, channels, judgeChannels: channels, adapters: [fake],
    priorJudgments: [{ commit, criteria: [first] }],
    onGate: (event) => {
      if (event.phase === "end" && event.gate === "acceptance") {
        journal.append("gate-result", "T1", { gate: event.gate, pass: event.result.pass, ...event.result.meta });
      }
    },
  });
  const result = results.find((g) => g.gate === "acceptance")!;
  expect(calls).toEqual(["fake-2", "fake-1", "fake-2"]);
  expect(result.pass).toBe(false);
  expect(result.meta).toMatchObject({
    judgeIndependent: false,
    adjudication: { primary: "fake:fake-1", adjudicator: "fake:fake-2", adjudicatorIndependent: true, agreed: true, criteria: ["c1"] },
    judgment: { commit, judge: "fake:fake-1", criteria: [{ ...first, met: true }, unmet] },
  });
  const durable = { commit, judge: "fake:fake-1", criteria: [{ ...first, met: true }] };
  expect(acceptanceRows(journal)[0]!.data.judgment).toEqual(durable);
  expect(classifyRepairDisposition({ results, files: ["other.txt"], inventory: ["a.txt", "other.txt"] }))
    .toMatchObject({ kind: "authoring", source: "acceptance", paths: ["a.txt"] });

  // Even if a stored row carries extra records, only the confirmed one is comparable.
  appendLegacyAcceptance(journal, { pass: result.pass, ...result.meta });
  expect(priorJudgments(journal.read(), "T1")).toEqual([durable, durable]);
}, 120_000);

test("a recheck after a stand-in failure parks no judge disagreement when a fresh independent judge finds the unconfirmed criterion met", async () => {
  const { repo, scriptPath } = fixture(verdict(true, false));
  const runId = "run-standin-recheck";
  const options = { runId, approvalWindowMs: 1 };
  expect((await runDaemon(repo, { ...options, adapters: [new StandInFleet(scriptPath)] })).human).toEqual(["T1"]);
  const journal = Journal.open(repo, runId);
  const [red] = acceptanceRows(journal);
  expect(red?.data).toMatchObject({ pass: false, judgeIndependent: false, commit: expect.any(String) });
  expect(red!.data).not.toHaveProperty("judgment");

  // Simulate the durable row an older daemon wrote for this identical failed subject.
  const task = loadGraph(repo).tasks[0]!;
  const legacy = {
    gate: "acceptance", pass: false, judgeIndependent: false,
    judgment: { commit: red!.data.commit, judge: "fake:fake-1", criteria: [
      { id: "c2", key: judgmentSubjectKey(task, acceptance[1]!), met: false, paths: ["a.txt"] },
    ] },
  };
  const legacyIndex = journal.read().length;
  const legacyRow = appendLegacyAcceptance(journal, legacy);
  await approve([runId, "T1", "--recheck", "--by", "op"], repo);
  const script = JSON.parse(readFileSync(scriptPath, "utf8"));
  writeFileSync(scriptPath, JSON.stringify({ ...script, judge: verdict(true, true) }));
  const summary = await runDaemon(repo, { ...options, adapters: [new FakeAdapter(scriptPath)], resume: true });
  expect(summary.done).toEqual(["T1"]);
  expect(journal.read().filter((row) => row.event === "judge-disagreement")).toEqual([]);
  expect(acceptanceRows(journal).at(-1)?.data).toMatchObject({ pass: true, judgment: { judge: "fake:fake-2" } });
  expect(journal.read()[legacyIndex]).toEqual(legacyRow);
}, 120_000);

test("a stand-in red on recheck funds a class repair while journaling no durable vote", async () => {
  const { repo, scriptPath } = fixture(verdict(true, false));
  const runId = "run-standin-recheck-red";
  const options = { runId, approvalWindowMs: 1 };
  const run = (resume = false) => runDaemon(repo, { ...options, adapters: [new StandInFleet(scriptPath)], resume });
  expect((await run()).human).toEqual(["T1"]);
  const journal = Journal.open(repo, runId);
  await approve([runId, "T1", "--recheck", "--on-red", "repair", "--by", "op"], repo);
  const before = journal.read().length;
  writeFileSync(scriptPath, JSON.stringify({ ...JSON.parse(readFileSync(scriptPath, "utf8")), judge: verdict(false, true) }));
  await run(true);
  const rows = journal.read().slice(before);
  const rechecked = rows.find((row) => row.event === "gate-result" && row.data.gate === "acceptance");
  expect(rechecked?.data).toMatchObject({ pass: false, judgeIndependent: false, details: expect.stringContaining("✗ c1") });
  expect(rechecked!.data).not.toHaveProperty("judgment");
  expect(rows.find((row) => row.event === "repair-attempt")?.data).toMatchObject({ gates: ["acceptance"], contract: "class" });
}, 120_000);
