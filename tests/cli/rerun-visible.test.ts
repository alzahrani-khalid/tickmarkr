import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { status } from "../../src/cli/commands/status.js";
import { graphDefinitionHash, saveGraph, tickmarkrDir } from "../../src/graph/graph.js";
import { GATE_NAMES, validateGraph } from "../../src/graph/schema.js";
import type { JournalEvent } from "../../src/run/journal.js";
import { LOCAL_RUN } from "../helpers/local-run.js";

const RUN_ID = "run-rerun-visible";
const TS = "2026-01-01T00:00:00.000Z";
const LABEL = "test rerun admitted:";
const LINE = `${LABEL} infrastructure, first job first-123`;
const graph = validateGraph({
  version: 1,
  spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [{
    id: "T1", title: "Test task", goal: "Run the test gate.", shape: "implement",
    complexity: 3, acceptance: ["passes"], gates: GATE_NAMES,
  }],
});
const taskRow = (event: string, data: JournalEvent["data"] = {}): JournalEvent =>
  ({ ts: TS, event, taskId: "T1", data });
const runRow = (event: string, data: JournalEvent["data"] = {}): JournalEvent =>
  ({ ts: TS, event, data });
const opening = taskRow("phase-start", { phase: "gate:test", gate: "test" });
const update = taskRow("phase-start", { phase: "gate:test", gate: "test", admitted: true });
const admission = taskRow("test-rerun-admitted", { disposition: "infrastructure", nonce: "first-123" });
const final = taskRow("gate-result", { gate: "test", pass: true });

const repos: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});

const fixture = () => {
  const repo = mkdtempSync(join(tmpdir(), "tickmarkr-rerun-"));
  repos.push(repo);
  saveGraph(repo, graph);
  const dir = join(tickmarkrDir(repo), "runs", RUN_ID);
  mkdirSync(dir, { recursive: true });
  const write = (rows: JournalEvent[], pid?: number) => {
    const start = runRow("run-start", { graphDefinitionHash: graphDefinitionHash(graph), ...LOCAL_RUN, pid });
    writeFileSync(join(dir, "journal.jsonl"), [start, ...rows].map((row) => JSON.stringify(row)).join("\n") + "\n");
  };
  const now = () => Date.parse(TS);
  return { repo, write, now, print: () => status([RUN_ID], repo, { now }) };
};

test("test: printed status names an admitted test rerun with its disposition and first nonce from the current test phase note", async () => {
  const { write, print } = fixture();
  const older = taskRow("test-rerun-admitted", { disposition: "older", nonce: "older-job" });
  const newest = taskRow("test-rerun-admitted", {
    disposition: "\x1b[31mtimeout-shaped\nbehavioral\x1b[0m", nonce: "nonce\x1b]0;discard\x07-42",
  });
  write([opening, older, opening, admission, newest]);
  const printed = await print();
  expect(printed.split("\n").map((line) => line.trim()).filter((line) => line.startsWith(LABEL)))
    .toEqual([`${LABEL} timeout-shaped behavioral, first job nonce-42`]);

  write([opening, admission, taskRow("test-rerun-admitted", { disposition: "infrastructure", nonce: null })]);
  expect(await print()).toContain(`${LABEL} infrastructure, first job unknown`);
});

test("test: an admission update after the note keeps the rerun line until the final row in both printed status and plain watch", async () => {
  const { repo, write, now, print } = fixture();
  const pending = [opening, admission, update];
  write(pending);
  expect(await print()).toContain(LINE);
  const writes = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const frames = await status(["--watch", "--plain", RUN_ID], repo, {
    now,
    iterations: 2,
    sleep: async () => { write([...pending, final]); },
  });
  writes.mockRestore();
  const [before, after] = frames.split("\n---\n");
  expect(before).toContain(LINE);
  expect(after).not.toContain(LABEL);
  expect(await print()).not.toContain(LABEL);
});

test("test: the rerun line is gone after the final test row an exit-cause row a task removal or a new engagement", async () => {
  const { write, print } = fixture();
  write([opening, admission]);
  expect(await print()).toContain(LINE);
  for (const boundary of [
    final, runRow("exit-cause"), taskRow("task-removed", { cause: "graph-changed" }),
    runRow("run-resume"), runRow("run-end"),
    taskRow("task-done"), taskRow("task-failed"), taskRow("task-human"),
    taskRow("task-dispatch", { assignment: { adapter: "fake", model: "fake-1" }, attempt: 0 }), opening,
  ]) {
    write([opening, admission, boundary]);
    expect(await print(), boundary.event).not.toContain(LABEL);
  }
  write([opening, admission, runRow("run-resume"), update, admission]);
  expect(await print()).not.toContain(LABEL);
  write([opening, admission].map((row) => ({ ...row, taskId: "T2" })));
  expect(await print()).not.toContain(LABEL);
  write([opening, admission, taskRow("gate-result", { gate: "lint", pass: true })]);
  expect(await print()).toContain(LINE);
});

test("test: the rerun line is suppressed for a dead daemon with no later row while a live one in the same test shows it", async () => {
  const { write, print } = fixture();
  const deadPid = 123_456;
  const livePid = 123_457;
  vi.spyOn(process, "kill").mockImplementation((pid) => {
    if (pid === deadPid) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    return true;
  });
  write([opening, admission], deadPid);
  const dead = await print();
  expect(dead).toContain(`daemon pid ${deadPid} dead`);
  expect(dead).not.toContain(LABEL);

  write([opening, admission], livePid);
  const live = await print();
  expect(live).toContain(`daemon pid ${livePid} alive`);
  expect(live).toContain(LINE);
});
