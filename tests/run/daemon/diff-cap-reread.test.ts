// Row 576. Edit the overlays and approve the parked commit within one live daemon.
import fs, { rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import * as gates from "../../../src/gates/run-gates.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { Journal, type JournalEvent } from "../../../src/run/journal.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

const runId = "run-diff-cap-reread";
const startup = 500;
const raised = 10_000;
const cap = (value: number | string) => `gates: { diffCap: ${value} }\n`;
const rowsOf = (rows: JournalEvent[], event: string, taskId = "T1") => rows.filter(e => e.event === event && e.taskId === taskId);

function fixture(ids = ["T1"], redEvidence?: { path: string; line: number }) {
  const judgePass = redEvidence === undefined;
  const { repo, fake } = setupRepo(ids.map(id => T(id, {
    files: [`${id}.txt`], gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
    deps: id === "T3" ? ["T1"] : [],
  })), {
    tasks: Object.fromEntries(ids.map(id => [id, [{
      shell: `printf '%03000d\\n' 0 > ${id}.txt && echo side > ${id}.side && ${COMMIT} work`,
      result: { ok: true, summary: "committed work" },
    }]])),
    judge: { pass: judgePass, criteria: [{
      criterion: "c1", met: judgePass, reason: judgePass ? "complete" : "the requested change is missing",
      evidence: redEvidence,
    }] },
  }, cap(startup) + "scope: { allowDeviations: ['*.side'] }\nvisibility: { llm: pane }\n");
  const globalDir = makeTestTempDir("cap-global-");
  const journal = () => Journal.open(repo, runId);
  return {
    overlay: join(repo, ".tickmarkr", "config.yaml"), global: join(globalDir, "config.yaml"),
    recheck() {
      const j = journal();
      j.append("task-approved", "T1", { release: "recheck", onRed: "park", by: "operator", park: j.newestBinding("T1") });
    },
    async run(narrate: (e: JournalEvent) => void) {
      const summary = await runDaemon(repo, { runId, adapters: [fake], globalDir, concurrency: 2, approvalWindowMs: 1, narrate });
      return { summary, rows: journal().read() };
    },
  };
}

/** Answer successive parks in order, continuing in the same process until the edits are spent. */
function recheckAtPark(f: ReturnType<typeof fixture>, edits: (() => void)[]) {
  return f.run(e => {
    if (e.event !== "task-human" || e.taskId !== "T1") return;
    const edit = edits.shift();
    if (edit) { edit(); f.recheck(); }
  });
}

test("a diff cap recheck after the cap was raised in config measures against the new value and journals the startup prior and effective values with the park token", async () => {
  const f = fixture();
  writeFileSync(f.global, cap(800));
  const { rows, summary } = await recheckAtPark(f, [() => {
    // Removing the scope allowance would fail before acceptance if this reloaded all settings.
    writeFileSync(f.overlay, cap(raised) + "scope: { allowDeviations: [] }\n");
  }]);
  expect(summary.done).toEqual(["T1"]);
  expect(rowsOf(rows, "gate-result").filter(e => e.data.gate === "acceptance").map(e => e.data.pass)).toEqual([false, true]);
  const parks = rowsOf(rows, "task-human");
  expect(parks.map(e => e.data.kind)).toEqual(["diff-cap"]);
  const changes = rowsOf(rows, "effective-policy-change");
  expect(changes.map(e => e.data)).toEqual([{
    key: "gates.diffCap", startup, prior: startup, effective: raised, read: raised,
    park: { line: rows.indexOf(parks[0]!) + 1, ts: parks[0]!.ts },
  }]);
  const decision = rowsOf(rows, "task-approved")[0]!;
  const nextBattery = rows.findIndex((e, i) => i > rows.indexOf(decision) && e.event === "phase-start" && e.data.phase === "gates");
  expect(rows.indexOf(changes[0]!)).toBeGreaterThan(rows.indexOf(decision));
  expect(rows.indexOf(changes[0]!)).toBeLessThan(nextBattery);
}, 90_000);

test("a diff cap recheck with the config unchanged parks again at the cap in force", async () => {
  const f = fixture();
  const { rows } = await recheckAtPark(f, [() => {}]);
  expect(rowsOf(rows, "effective-policy-change").map(e => e.data)).toMatchObject([{ startup, prior: startup, effective: startup, read: startup }]);
  const parks = rowsOf(rows, "task-human");
  expect(parks.map(e => e.data.kind)).toEqual(["diff-cap", "diff-cap"]);
  expect(parks[0]!.data.reason).toContain(` > ${startup})`);
  expect(parks[1]!.data.reason).toBe(parks[0]!.data.reason);
  expect(rowsOf(rows, "recheck-battery").map(e => e.data.pass)).toEqual([false]);
}, 90_000);

test("a raise followed by an invalid value keeps the raised cap", async () => {
  const f = fixture();
  // The raised cap is still below the diff size, so each read buys a new measurement and park.
  const higher = 1000;
  const { rows } = await recheckAtPark(f, [
    () => { writeFileSync(f.global, cap(higher)); rmSync(f.overlay); },
    () => writeFileSync(f.overlay, cap(1.5)), // invalid repo value masks the valid global one
    () => { rmSync(f.overlay); rmSync(f.global); },
    () => { writeFileSync(f.global, "gates: ["); writeFileSync(f.overlay, cap(raised)); },
    () => { rmSync(f.global); writeFileSync(f.overlay, cap(startup)); },
  ]);
  const parks = rowsOf(rows, "task-human");
  const changes = rowsOf(rows, "effective-policy-change");
  const effective = [higher, higher, higher, higher, startup];
  const reads = [higher, "invalid", "absent", "unreadable", startup];
  expect(changes.map(e => e.data)).toEqual(reads.map((read, i) => ({
    key: "gates.diffCap", startup, prior: i ? effective[i - 1] : startup, effective: effective[i], read,
    park: { line: rows.indexOf(parks[i]!) + 1, ts: parks[i]!.ts },
  })));
  expect(parks.map(e => e.data.kind)).toEqual(Array(6).fill("diff-cap"));
  expect(parks.map(e => e.data.reason)).toEqual([startup, ...effective].map(value => expect.stringContaining(` > ${value})`)));
}, 150_000);

test("a battery already running when the cap changes keeps the cap it started with", async () => {
  const f = fixture(["T1", "T2", "T3"]);
  let parked = false;
  let recheckStarted = false;
  const run = gates.runGates;
  const spy = vi.spyOn(gates, "runGates").mockImplementation(async (task, ctx) => {
    if (task.id === "T2") {
      await vi.waitFor(() => expect(parked).toBe(true), { timeout: 60_000 });
      writeFileSync(f.overlay, cap(raised));
      f.recheck();
      await vi.waitFor(() => expect(recheckStarted).toBe(true), { timeout: 60_000 });
    }
    if (task.id === "T1" && ctx.recheck) recheckStarted = true;
    return run(task, ctx);
  });
  try {
    const { rows, summary } = await f.run(e => {
      if (e.taskId === "T1" && e.event === "task-human" && e.data.kind === "diff-cap") parked = true;
    });
    expect(recheckStarted).toBe(true);
    expect(summary.human).toEqual(["T2"]);
    expect(summary.done.sort()).toEqual(["T1", "T3"]); // T3 started after adoption
    const change = rowsOf(rows, "effective-policy-change")[0]!;
    const sibling = rowsOf(rows, "task-human", "T2");
    expect(sibling.map(e => e.data)).toMatchObject([{ kind: "diff-cap", reason: expect.stringContaining(` > ${startup})`) }]);
    expect(rows.indexOf(sibling[0]!)).toBeGreaterThan(rows.indexOf(change));
  } finally {
    spy.mockRestore();
  }
}, 120_000);

test.each([
  ["a recheck of a gate fail park reads nothing again and journals no cap row", "gate-fail", "T1.txt"],
  ["a recheck of an authoring park reads nothing again and journals no cap row", "authoring", "T1.side"],
])("%s", async (_title, kind, evidencePath) => {
  // Both files have citable lines. The evidence path determines which park the daemon enacts.
  const f = fixture(["T1"], { path: evidencePath, line: 1 });
  const capReads: string[] = [], nonCapReads: string[] = [];
  let reads: string[] | undefined;
  const read = fs.readFileSync;
  const spy = vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
    const path = String(args[0]);
    if (path === f.global || path === f.overlay) reads?.push(path);
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    const { rows } = await recheckAtPark(f, [
      () => { reads = capReads; writeFileSync(f.overlay, cap(raised)); }, // acceptance now reaches its scripted red
      () => { reads = nonCapReads; writeFileSync(f.overlay, cap(1)); },
    ]);
    expect(rowsOf(rows, "task-human").map(e => e.data.kind)).toEqual(["diff-cap", kind, kind]);
    const post = rows.slice(rows.indexOf(rowsOf(rows, "task-approved").at(-1)!) + 1);
    expect(rowsOf(post, "gate-result").filter(e => e.data.gate === "acceptance").map(e => e.data)).toMatchObject([{
      pass: false, judgment: { criteria: [{ met: false, paths: [evidencePath] }] },
    }]);
    expect(rowsOf(post, "recheck-battery").map(e => e.data.pass)).toEqual([false]);
    expect(rowsOf(post, "effective-policy-change")).toEqual([]);
    expect(capReads).toEqual([f.global, f.overlay]);
    expect(nonCapReads).toEqual([]);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
}, 90_000);
