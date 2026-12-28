import { readFileSync, writeFileSync } from "node:fs";
import { beforeAll, expect, test } from "vitest";
import { parseQwenResult } from "../../src/adapters/qwen.js";
import { setStartupBannersForTests } from "../../src/adapters/startup-banners.js";
import { channelKey, shq } from "../../src/adapters/types.js";
import { decisionEventsFromJournal } from "../../src/cli/commands/status.js";
import { loadGraph, saveGraph } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal, pendingRepairFunding, type JournalEvent } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const first = "fake:fake-1";
const second = "fake:fake-2";
const runId = "run-startup-bound";
const banner = "Not logged in. Please run /login to authenticate.";
const decoded = JSON.stringify([{ type: "result", subtype: "error_during_execution", is_error: true,
  error: { message: "No auth type is selected." } }]);
const finding = "work.txt needs repair";
const events = (rows: JournalEvent[], event: string) => rows.filter(row => row.event === event && row.taskId === "T1");

interface Cell {
  spent: boolean;
  pending: boolean;
  alternate: boolean;
  evidence: boolean;
}

async function runCell(cell: Cell, exhaust = false) {
  const { spent, pending, alternate, evidence } = cell;
  const seats = alternate ? [first, second] : [first];
  const seed = { shell: `echo broken > work.txt && ${COMMIT} draft`, result: { ok: true, summary: "draft" } };
  const fail = {
    shell: (spent ? `echo edit >> work.txt && ${COMMIT} edit && ` : "")
      + `printf '%s\\n' ${shq(evidence ? banner : decoded)}; exit 1`,
  };
  const fix = { shell: `echo fixed > work.txt && ${COMMIT} fix`, result: { ok: true, summary: "fixed" } };
  const red = { pass: false, criteria: [{ criterion: "c1", met: false, reason: finding }] };
  const green = { pass: true, criteria: [{ criterion: "c1", met: true, reason: "repaired" }] };
  const { repo, fake } = setupRepo([T("T1", {
    files: ["work.txt"], acceptance: ["c1"],
    gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
  })], {
    judge: pending ? [red, green] : green,
    tasks: { T1: [...(pending ? [seed] : []), fail, exhaust ? fail : fix] },
  }, `routing: { map: { implement: { pool: { mode: ordered, channels: [${seats.join(", ")}] } } } }\n`);
  setStartupBannersForTests(fake, [/^Not logged in\. Please run \/login to authenticate\.$/]);
  const parse = fake.parse.bind(fake);
  fake.parse = (output, nonce) => output.includes(decoded) ? parseQwenResult(output, nonce) : parse(output, nonce);

  // Capture the repair block before a refunded dispatch can overwrite the same prompt file.
  const invoke = fake.invoke.bind(fake);
  const launches: { channel: string; brief?: string }[] = [];
  fake.invoke = (task, cwd, assignment, ctx) => {
    const prompt = readFileSync(ctx.promptFile, "utf8");
    launches.push({
      channel: channelKey(assignment),
      brief: /^## Repair attempt[\s\S]*?^- work\.txt \+\d+ -\d+$/m.exec(prompt)?.[0],
    });
    expect(launches.length, JSON.stringify(cell)).toBeLessThanOrEqual(4);
    return invoke(task, cwd, assignment, ctx);
  };
  const run = (resume = false) => runDaemon(repo, { adapters: [fake], runId, resume });
  const summary = await run();
  const journal = Journal.open(repo, runId);
  return { cell, repo, journal, run, summary, launches, rows: journal.read() };
}

type Run = Awaited<ReturnType<typeof runCell>>;
const table: Run[] = [];

beforeAll(async () => {
  for (const spent of [false, true]) for (const pending of [false, true])
    for (const alternate of [false, true]) for (const evidence of [false, true]) {
      table.push(await runCell({ spent, pending, alternate, evidence }));
    }
}, 180_000);

test("test: a spent startup launch is charged once whether it reroutes or parks", () => {
  for (const { cell, journal, rows } of table.filter(({ cell }) => cell.spent && cell.evidence)) {
    const label = JSON.stringify(cell);
    const suspect = events(rows, "channel-suspect")[0]!;
    expect(suspect.data.commitsAhead, label).toBe(1);
    const before = journal.replayResumeState(rows.slice(0, rows.indexOf(suspect) + 1)).get("T1");
    expect(before?.attempts, label).toBe(Number(cell.pending) + 1);
    expect(journal.replayResumeState().get("T1")?.attempts, label)
      .toBe(Number(cell.pending) + 1 + Number(cell.alternate));
    expect(journal.readTelemetry(), label).toContainEqual(expect.objectContaining({
      taskId: "T1", attempts: Number(cell.pending) + 1 + Number(cell.alternate),
    }));
  }
});

test("test: the park after the last suspect seat still offers every verb its kind allows", async () => {
  for (const pending of [false, true]) {
    const { summary, rows } = await runCell({ pending, spent: false, alternate: true, evidence: true }, true);
    expect(summary.human).toEqual(["T1"]);
    expect(events(rows, "channel-suspect").map(row => row.data.channel)).toEqual([first, second]);
    const decisions = decisionEventsFromJournal(rows, runId);
    const park = decisions.find(event => event.type === "human-decision-required");
    const expected = pending ? ["approve", "recheck"] : ["approve"];
    expect(park).toMatchObject({ kind: pending ? "infra" : "reroute-exhausted", noDecision: null });
    expect(park?.decisionCommands).toEqual(expected.map(verb => ({
      verb, command: `tickmarkr approve ${runId} T1${verb === "approve" ? "" : ` --${verb}`} --park ${park?.sequence}@${park?.ts}`,
    })));
  }
}, 90_000);

test("test: a resume after each suspect row does not launch a suspect seat again", async () => {
  for (const pending of [false, true]) for (const cut of [0, 1]) {
    const { repo, rows, journal, run, launches } = await runCell({ spent: false, pending, alternate: true, evidence: true }, true);
    const suspects = events(rows, "channel-suspect");
    expect(suspects.map(row => row.data.channel)).toEqual([first, second]);
    const prefix = rows.slice(0, rows.indexOf(suspects[cut]!) + 1);
    writeFileSync(journal.journalPath, prefix.map(row => JSON.stringify(row)).join("\n") + "\n");
    const reopen = () => {
      const graph = loadGraph(repo);
      graph.tasks[0]!.status = "pending";
      saveGraph(repo, graph);
    };
    reopen();

    const used = suspects.slice(0, cut + 1).map(row => row.data.channel);
    const expected = cut === 0 ? [second] : [];
    expect(journal.replayResumeState().get("T1")?.suspectChannels).toEqual(used);
    const beforeResume = launches.length;
    const label = JSON.stringify({ pending, cut });
    expect((await run(true)).human, label).toEqual(["T1"]);
    if (pending) {
      // An interrupted engagement can settle its recorded gate round first.
      // Reopen the resulting park to exercise the owed worker route as well.
      expect(launches, label).toHaveLength(beforeResume);
      expect(pendingRepairFunding(journal.read(), "T1"), label).toBeDefined();
      reopen();
      expect((await run(true)).human, label).toEqual(["T1"]);
    }
    const tail = journal.read().slice(prefix.length);
    expect(tail.some(row => row.event === "run-resume"), label).toBe(true);
    expect(launches.slice(beforeResume).map(launch => launch.channel), label).toEqual(expected);
    expect(events(tail, "task-dispatch").map(row => row.data.assignment))
      .toEqual(expected.map(seat => expect.objectContaining({ model: seat.split(":")[1] })));
    expect(events(journal.read(), "channel-suspect").map(row => row.data.channel), label).toEqual([first, second]);
    expect(journal.replayResumeState().get("T1")?.attempts).toBe(Number(pending));
    if (pending && cut === 0) expect(launches[beforeResume]?.brief).toBe(launches[1]?.brief);
  }
}, 180_000);

test("test: every cell of the closed startup retry table keeps its base outcome and charge", () => {
  expect(table).toHaveLength(16);
  for (const { cell, summary, launches, rows, journal } of table) {
    const { evidence, spent, pending, alternate } = cell;
    const label = JSON.stringify(cell);
    const reroutes = alternate;
    const refused = pending && !spent && !reroutes;
    const startup = launches.slice(Number(pending));
    expect.soft(startup.map(launch => launch.channel), label).toEqual(reroutes ? [first, second] : [first]);
    expect.soft(summary.done, label).toEqual(reroutes ? ["T1"] : []);
    expect.soft(summary.human, label).toEqual(reroutes ? [] : ["T1"]);
    const parks = events(rows, "task-human");
    expect.soft(parks.map(row => row.data.kind), label)
      .toEqual(reroutes ? [] : [refused ? "infra" : "reroute-exhausted"]);
    if (refused) expect.soft(parks[0]?.data.reason, label).toMatch(/repair route refused/);

    const dispatches = events(rows, "task-dispatch").slice(Number(pending));
    expect.soft(dispatches.map(row => row.data.attempt), label)
      .toEqual(reroutes ? [Number(pending), Number(pending) + Number(spent)] : [Number(pending)]);
    const charge = Number(pending) + Number(spent) + Number(reroutes);
    expect.soft(journal.replayResumeState().get("T1")?.attempts, label).toBe(charge);
    expect.soft(journal.readTelemetry(), label).toContainEqual(expect.objectContaining({ taskId: "T1", attempts: charge }));
    expect.soft(events(rows, "channel-suspect").map(row => row.data.channel), label).toEqual(evidence ? [first] : []);
    expect.soft(events(rows, "channel-exclusion").map(row => row.data.channel), label).toEqual(evidence ? [] : [first]);

    const funding = pendingRepairFunding(rows.slice(0, rows.indexOf(dispatches[0]!)), "T1");
    expect.soft(Boolean(funding), label).toBe(pending);
    if (pending) {
      expect.soft(startup[0]?.brief, label).toContain(finding);
      expect.soft(startup[0]?.brief, label).toContain("- work.txt +1 -0");
    }
    if (pending && !spent && reroutes) expect.soft(startup[1]?.brief, label).toBe(startup[0]?.brief);
  }
});
