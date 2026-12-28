// Row 584 (D-2187 add.670): a recheck's on-red repair of a cap trip is funded once, only by its own explicit approval.
// Zero tokens: fake adapter, scripted gate commands; the acceptance judge measures the whole diff against gates.diffCap.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { FakeAdapter, type FakeScript } from "../../../src/adapters/fake.js";
import type { BillingChannel } from "../../../src/adapters/types.js";
import { approve } from "../../../src/cli/commands/approve.js";
import { resetBootstrapBackoffMsForTests, runDaemon, setBootstrapBackoffMsForTests } from "../../../src/run/daemon.js";
import { Journal, type JournalEvent } from "../../../src/run/journal.js";
import { authedModels, COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

const REASON = "split large.txt out of this task";
const BOOTSTRAP_DEATH = { shell: "echo 'Error: account/read failed during TUI bootstrap (code -32603)'; exit 1" };
// The funded repair still lands a diff over the cap.
const REPAIR = { shell: `printf '%03100d\\n' 0 > large.txt && ${COMMIT} repair`, result: { ok: true, summary: "repaired" } };
const own = (journal: Journal) => journal.read().filter((e) => e.taskId === "T1");
const after = (rows: JournalEvent[], event: string) => rows.slice(rows.map((e) => e.event).lastIndexOf(event) + 1);
const named = (rows: JournalEvent[], event: string) => rows.filter((e) => e.event === event);

/** A one-task run whose first worker lands a diff over gates.diffCap: the acceptance judge trips the cap and parks diff-cap. */
async function capPark(runId: string, beforeRepair: FakeScript["tasks"][string] = []) {
  const { repo, fake } = setupRepo([T("T1", { files: ["work.txt", "large.txt"], gates: ["build", "test", "lint", "evidence", "scope", "acceptance"] })], {
    tasks: { T1: [
      { shell: `echo work > work.txt && printf '%03000d\\n' 0 > large.txt && ${COMMIT} work`, result: { ok: true, summary: "committed work" } },
      ...beforeRepair,
      REPAIR,
    ] },
    judge: { pass: true, criteria: [] },
  }, "gates: { diffCap: 500 }\nscope: { allowDeviations: [large.txt] }\n");
  await runDaemon(repo, { runId, adapters: [fake], approvalWindowMs: 1 });
  const journal = Journal.open(repo, runId);
  expect(named(own(journal), "task-human").at(-1)?.data).toMatchObject({ kind: "diff-cap", failedGate: "acceptance" });
  return { repo, fake, journal };
}

const resume = (repo: string, runId: string, fake: Parameters<typeof runDaemon>[1]["adapters"]) =>
  runDaemon(repo, { runId, adapters: fake, resume: true, approvalWindowMs: 1 });

test("a recheck with on red repair that trips the diff cap again funds one repair dispatch carrying the reason and both byte figures", async () => {
  const runId = "run-cap-repair-funds";
  const { repo, fake, journal } = await capPark(runId);
  await approve([runId, "T1", "--recheck", "--on-red", "repair", "--reason", REASON, "--by", "op"], repo);
  await resume(repo, runId, [fake]);
  const rows = after(own(journal), "task-approved");
  const funded = named(rows, "repair-attempt");
  expect(funded).toHaveLength(1);
  const approval = named(own(journal), "task-approved").at(-1)!;
  expect(funded[0]!.data.capRepair).toEqual({ approval: approval.ts, approvalLine: expect.any(Number), gate: "acceptance", measuredBytes: expect.any(Number), permittedBytes: 500 });
  const measured = String((funded[0]!.data.capRepair as { measuredBytes: number }).measuredBytes);
  // the funding row lands before the one dispatch it funds
  const at = rows.indexOf(funded[0]!);
  expect(rows.slice(0, at).some((e) => e.event === "task-dispatch" || e.event === "worker-launch")).toBe(false);
  expect(named(rows.slice(at), "repair-dispatch")).toHaveLength(1);
  expect(named(rows.slice(at), "worker-launch")).toHaveLength(1);
  const brief = String(funded[0]!.data.findings);
  for (const text of [REASON, measured, "500"]) expect(brief).toContain(text);
  // the repair worker's prompt carries the same brief
  const prompt = readdirSync(journal.dir, { recursive: true }).map(String).filter((f) => /T1-a\d+\.md$/.test(f)).sort().at(-1)!;
  const sent = readFileSync(join(journal.dir, prompt), "utf8");
  for (const text of [REASON, `measured ${measured} bytes against a permitted 500 bytes`]) expect(sent).toContain(text);
}, 300_000);

test("a cap trip on the funded repair's round parks diff cap and funds no second repair", async () => {
  const runId = "run-cap-repair-once";
  const { repo, fake, journal } = await capPark(runId);
  await approve([runId, "T1", "--recheck", "--on-red", "repair", "--reason", REASON, "--by", "op"], repo);
  const summary = await resume(repo, runId, [fake]);
  expect(summary.human).toEqual(["T1"]);
  const rows = after(own(journal), "task-approved");
  const launched = rows.findIndex((e) => e.event === "worker-launch");
  const repairRound = rows.slice(launched);
  // the repair's own round trips the cap again and parks diff-cap under the same, now spent, approval
  expect(named(repairRound, "gate-result").filter((e) => e.data.gate === "acceptance" && e.data.pass === false)
    .map((e) => String(e.data.details))).toEqual([expect.stringContaining("diff exceeds verifiable cap")]);
  expect(named(repairRound, "task-human").map((e) => e.data)).toEqual([expect.objectContaining({ kind: "diff-cap", failedGate: "acceptance" })]);
  expect(named(rows, "repair-attempt")).toHaveLength(1);
  expect(named(rows, "worker-launch")).toHaveLength(1);
  expect(named(repairRound, "task-dispatch")).toEqual([]);
}, 300_000);

test("a recheck that recorded park or recorded nothing funds no cap repair", async () => {
  for (const choice of ["park", "nothing"] as const) {
    const runId = `run-cap-repair-${choice}`;
    const { repo, fake, journal } = await capPark(runId);
    await approve([runId, "T1", "--recheck", ...(choice === "park" ? ["--on-red", "park"] : []), "--reason", REASON, "--by", "op"], repo);
    if (choice === "nothing") {
      // a legacy approval: written before onRed existed, so the row records no choice at all
      const path = join(journal.dir, "journal.jsonl");
      const lines = readFileSync(path, "utf8").trimEnd().split("\n");
      const last = JSON.parse(lines.at(-1)!) as JournalEvent;
      expect(last).toMatchObject({ event: "task-approved", data: { release: "recheck", onRed: "park" } });
      delete last.data.onRed;
      writeFileSync(path, [...lines.slice(0, -1), JSON.stringify(last)].join("\n") + "\n");
      expect(named(own(journal), "task-approved").at(-1)!.data).not.toHaveProperty("onRed");
    }
    const summary = await resume(repo, runId, [fake]);
    expect(summary.human).toEqual(["T1"]);
    const rows = after(own(journal), "task-approved");
    expect(named(rows, "recheck-battery").map((e) => e.data.pass)).toEqual([false]);
    expect(named(rows, "repair-attempt")).toEqual([]);
    expect(named(rows, "task-dispatch")).toEqual([]);
    expect(named(rows, "worker-launch")).toEqual([]);
    expect(named(rows, "task-human").map((e) => e.data)).toEqual([expect.objectContaining({ kind: "diff-cap", failedGate: "acceptance" })]);
  }
}, 300_000);

test("a restart after the funding row resumes that repair and funds nothing more", async () => {
  const runId = "run-cap-repair-restart";
  const { repo, fake, journal } = await capPark(runId);
  await approve([runId, "T1", "--recheck", "--on-red", "repair", "--reason", REASON, "--by", "op"], repo);
  // the daemon dies the moment the funding row is durable: nothing after it lands
  const append = Journal.prototype.append;
  let dead = false;
  const spy = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
    if (dead) throw new Error("simulated daemon death");
    append.apply(this, args);
    if (args[0] === "repair-attempt") dead = true;
  });
  try {
    await resume(repo, runId, [fake]).catch(() => undefined);
  } finally {
    spy.mockRestore();
  }
  const died = after(own(journal), "task-approved");
  expect(died.at(-1)?.event).toBe("repair-attempt");
  expect(named(died, "task-dispatch")).toEqual([]);
  const funded = died.at(-1)!;
  await resume(repo, runId, [fake]);
  const rows = after(own(journal), "task-approved");
  expect(named(rows, "repair-attempt")).toEqual([funded]);
  expect(named(rows, "recheck-battery")).toHaveLength(1); // the restart runs no second battery under the approval
  expect(named(rows, "repair-dispatch")).toHaveLength(1);
  expect(named(rows, "worker-launch")).toHaveLength(1);
  // the restart goes straight from the durable funding row to its dispatch: no gate re-runs in between
  const between = rows.slice(rows.indexOf(rows.find((e) => e.event === "repair-attempt")!), rows.findIndex((e) => e.event === "repair-dispatch"));
  expect(named(between, "gate-result")).toEqual([]);
  const sent = readdirSync(journal.dir, { recursive: true }).map(String).filter((f) => /T1-a\d+\.md$/.test(f)).sort().at(-1)!;
  expect(readFileSync(join(journal.dir, sent), "utf8")).toContain(REASON);
  expect(named(rows, "task-human").map((e) => e.data)).toEqual([expect.objectContaining({ kind: "diff-cap", failedGate: "acceptance" })]);
}, 300_000);

/** Kills the daemon the moment a row of `event` is durable for T1: nothing after it lands. */
async function dieAfter(event: string, run: () => Promise<unknown>) {
  const append = Journal.prototype.append;
  let dead = false;
  const spy = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
    if (dead) throw new Error("simulated daemon death");
    append.apply(this, args);
    if (args[0] === event && args[1] === "T1") dead = true;
  });
  try {
    await run().catch(() => undefined);
  } finally {
    spy.mockRestore();
  }
}

class OtherAdapter extends FakeAdapter {
  id = "other";
  vendor = "other-v";
  async probe() {
    return { installed: true, authed: true, version: "fake", models: ["o-1"], modelAuth: authedModels(["o-1"]) };
  }
  channels(): BillingChannel[] {
    return [{ adapter: "other", vendor: "other-v", model: "o-1", channel: "api", tier: "frontier" }];
  }
}

test.each([
  { cut: "bootstrap-retry", steps: [BOOTSTRAP_DEATH], assignment: { adapter: "fake" } },
  { cut: "bootstrap-failover", steps: [BOOTSTRAP_DEATH, BOOTSTRAP_DEATH], assignment: { adapter: "other", model: "o-1" } },
  { cut: "worker-launch", steps: [{ shell: "echo 'worker started'; exit 1" }], assignment: { adapter: "fake" } },
])("a restart after $cut resumes the same funded cap repair before any gates", async ({ cut, steps, assignment }) => {
  const runId = `run-cap-repair-${cut}`;
  const { repo, fake, journal } = await capPark(runId, steps);
  const adapters = [fake];
  if (cut === "bootstrap-failover") {
    const path = join(makeTestTempDir("cap-other-"), "script.json");
    writeFileSync(path, JSON.stringify({ tasks: { T1: [REPAIR] } }));
    adapters.push(new OtherAdapter(path));
  }
  await approve([runId, "T1", "--recheck", "--on-red", "repair", "--reason", REASON, "--by", "op"], repo);
  setBootstrapBackoffMsForTests(50);
  try {
    await dieAfter(cut, () => resume(repo, runId, adapters));
  } finally {
    resetBootstrapBackoffMsForTests();
  }
  const before = own(journal);
  const interrupted = after(before, "task-approved");
  expect(interrupted.at(-1)?.event).toBe(cut);
  expect(named(interrupted, "repair-attempt")).toHaveLength(1);
  expect(named(interrupted, "worker-launch")).toHaveLength(steps.length);
  if (cut === "bootstrap-failover") {
    expect(interrupted.at(-1)?.data).toMatchObject({ from: expect.stringMatching(/^fake:/), to: "other:o-1" });
  }
  if (cut === "worker-launch") expect(named(interrupted, "worker-result")).toEqual([]);

  await resume(repo, runId, adapters);
  const rows = own(journal).slice(before.length);
  expect(named(rows, "task-dispatch").map((row) => row.data)).toMatchObject([{ retryMode: "repair", assignment }]);
  expect(named(rows, "repair-dispatch")).toHaveLength(1);
  expect(named(rows, "worker-launch").map((row) => row.data.retryMode)).toEqual(["repair"]);
  expect(named(after(own(journal), "task-approved"), "repair-attempt")).toEqual(named(interrupted, "repair-attempt"));
  const beforeDispatch = rows.slice(0, rows.findIndex((row) => row.event === "worker-launch"));
  expect(beforeDispatch.filter((row) => ["recheck-battery", "gate-result", "task-human"].includes(row.event)
    || (row.event === "phase-start" && row.data.phase !== "worker"))).toEqual([]);
  expect(named(rows, "task-human").map((row) => row.data.kind)).toEqual(["diff-cap"]);
}, 300_000);

test("an owed cap repair still launches once when interrupted dispatches reach the attempt cap", async () => {
  const runId = "run-cap-repair-dispatch-cap";
  const { repo, fake, journal } = await capPark(runId, [{ shell: "echo 'worker started'; exit 1" }]);
  await approve([runId, "T1", "--recheck", "--on-red", "repair", "--reason", REASON, "--by", "op"], repo);
  // Along with the parked worker's dispatch, these consume ten entries in the resume attempt count.
  const cuts = [...Array<string>(8).fill("task-dispatch"), "worker-launch"];
  for (const cut of cuts) {
    await dieAfter(cut, () => resume(repo, runId, [fake]));
    expect(own(journal).at(-1)?.event).toBe(cut);
  }
  const before = own(journal);
  const interrupted = after(before, "task-approved");
  expect(named(interrupted, "task-dispatch")).toHaveLength(cuts.length);
  expect(named(interrupted, "worker-result")).toEqual([]);
  expect(named(interrupted, "recheck-battery")).toHaveLength(1);
  const funding = named(interrupted, "repair-attempt");
  expect(funding).toHaveLength(1);

  await resume(repo, runId, [fake]);
  const rows = own(journal).slice(before.length);
  expect(named(rows, "resume-restore").map((row) => row.data.attempts)).toEqual([10]);
  const prompts = join(repo, ".tickmarkr", "runs", runId, "prompts");
  expect(readdirSync(prompts).filter((name) => name.endsWith(".md")).map((name) => readFileSync(join(prompts, name), "utf8")).join())
    .toContain("- Limits: this is one attempt beyond the usual 10, and the last");
  expect(named(rows, "repair-dispatch")).toHaveLength(1);
  expect(named(rows, "worker-launch").map((row) => row.data.retryMode)).toEqual(["repair"]);
  expect(named(rows, "task-human").map((row) => row.data.kind)).toEqual(["diff-cap"]);
  expect(named(after(own(journal), "task-approved"), "repair-attempt")).toEqual(funding);
}, 300_000);

test("a restart right after the recheck battery's red row still funds the approved cap trip exactly once", async () => {
  const runId = "run-cap-repair-battery-crash";
  const { repo, fake, journal } = await capPark(runId);
  await approve([runId, "T1", "--recheck", "--on-red", "repair", "--reason", REASON, "--by", "op"], repo);
  await dieAfter("recheck-battery", () => resume(repo, runId, [fake]));
  expect(after(own(journal), "task-approved").at(-1)?.event).toBe("recheck-battery");
  await resume(repo, runId, [fake]);
  const rows = after(own(journal), "task-approved");
  expect(named(rows, "recheck-battery")).toHaveLength(1);
  expect(named(rows, "repair-attempt")).toHaveLength(1);
  expect(named(rows, "repair-dispatch")).toHaveLength(1);
  expect(named(rows, "worker-launch")).toHaveLength(1);
}, 300_000);

test("a recheck whose battery measures another subject than the parked one funds no cap repair", async () => {
  const runId = "run-cap-repair-moved-subject";
  const { repo, fake, journal } = await capPark(runId);
  await approve([runId, "T1", "--recheck", "--on-red", "repair", "--reason", REASON, "--by", "op"], repo);
  // the task branch moves after the approval: the battery's subject is no longer the parked one
  const branch = `tickmarkr/${runId}--T1`;
  // the park may have removed the task worktree: commit onto the branch through a scratch worktree
  const git = (args: string[], cwd = repo) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  const listed = git(["worktree", "list", "--porcelain"]).split("\n\n").find((block) => block.includes(`branch refs/heads/${branch}`))?.match(/^worktree (.+)$/m)?.[1];
  const wt = listed ?? join(repo, ".moved-subject");
  if (listed === undefined) git(["worktree", "add", "-q", wt, branch]);
  const before = git(["rev-parse", branch]).trim();
  writeFileSync(join(wt, "work.txt"), "moved\n");
  git(["commit", "-qam", "moved"], wt);
  if (listed === undefined) git(["worktree", "remove", "--force", wt]);
  expect(git(["rev-parse", branch]).trim()).not.toBe(before);
  await resume(repo, runId, [fake]);
  const rows = after(own(journal), "task-approved");
  expect(named(rows, "repair-attempt")).toEqual([]);
  expect(named(rows, "worker-launch")).toEqual([]);
  expect(named(rows, "task-human").map((e) => e.data)).toEqual([expect.objectContaining({ kind: "diff-cap", failedGate: "acceptance" })]);
}, 300_000);
