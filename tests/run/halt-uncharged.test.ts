import { expect, test } from "vitest";
import { Journal } from "../../src/run/journal.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

const first = { adapter: "fake", model: "first", channel: "sub", tier: "frontier" };
const next = { ...first, model: "next" };

function chargedJournal() {
  const journal = Journal.create(makeTestTempDir("halt-"), "run-halt");
  journal.append("run-start");
  journal.append("task-dispatch", "T1", { attempt: 0, assignment: first });
  journal.append("worker-launch", "T1", { attempt: 0 });
  journal.append("worker-result", "T1", { ok: false });
  return journal;
}

function halt(journal: Journal) {
  journal.append("exit-cause", undefined, { cause: "deliberate", signal: "SIGTERM" });
}

test("a deliberate halt between a dispatch and its worker launch leaves the resumed attempt count at its earlier charged value", () => {
  const journal = chargedJournal();
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: next });
  journal.append("task-dispatch", "T2", { attempt: 0, assignment: first });
  halt(journal);
  journal.append("run-resume");

  const state = journal.replayResumeState();
  expect(state.get("T1")).toEqual({ attempts: 1, tried: ["fake:first", "fake:next"], lastAssignment: next });
  expect(state.get("T2")).toEqual({ attempts: 0, tried: ["fake:first"], lastAssignment: first });
});

test("a deliberate halt after the worker launched keeps that attempt charged", () => {
  const journal = chargedJournal();
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: next });
  journal.append("task-dispatch", "T2", { attempt: 0, assignment: first });
  journal.append("worker-launch", "T1", { attempt: 1 });
  halt(journal);

  const state = journal.replayResumeState();
  expect(state.get("T1")?.attempts).toBe(2);
  expect(state.get("T2")?.attempts).toBe(0);
});

test("an unclean exit after an unlaunched dispatch keeps its charge when a later engagement halts deliberately without dispatching that task", () => {
  const journal = chargedJournal();
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: next });
  journal.append("exit-cause", undefined, { cause: "unclean" });
  journal.append("run-resume");
  journal.append("task-dispatch", "T2", { attempt: 0, assignment: first });
  halt(journal);

  const state = journal.replayResumeState();
  expect(state.get("T1")?.attempts).toBe(2);
  expect(state.get("T2")?.attempts).toBe(0);
});

test("a repeated deliberate halt row refunds nothing more", () => {
  const journal = chargedJournal();
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: next });
  halt(journal);
  expect(journal.replayResumeState().get("T1")?.attempts).toBe(1);
  halt(journal);
  expect(journal.replayResumeState().get("T1")?.attempts).toBe(1);
});

test("a halt refunds both open charges for a redispatched task and preserves its previous engagement's charge", () => {
  const journal = chargedJournal();
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: first });
  journal.append("run-resume");
  journal.append("task-dispatch", "T1", { attempt: 2, assignment: next });
  journal.append("task-dispatch", "T1", { attempt: 3, assignment: next });
  expect(journal.replayResumeState().get("T1")?.attempts).toBe(4);
  halt(journal);
  expect(journal.replayResumeState().get("T1")).toEqual({
    attempts: 2, tried: ["fake:first", "fake:next"], lastAssignment: next,
  });
});

test("a halt refunds every still-open charge when a requeue already refunded the newest dispatch", () => {
  const journal = chargedJournal();
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: next });
  journal.append("task-dispatch", "T1", { attempt: 2, assignment: next });
  journal.append("capacity-requeue", "T1");
  expect(journal.replayResumeState().get("T1")?.attempts).toBe(2);
  halt(journal);
  expect(journal.replayResumeState().get("T1")?.attempts).toBe(1);
});

test.each(["worker-result", "gate-result", "task-human", "task-done", "task-failed"])("%s settles a dispatch before the halt", (event) => {
  const journal = chargedJournal();
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: next });
  journal.append(event, "T1");
  halt(journal);
  expect(journal.replayResumeState().get("T1")?.attempts).toBe(2);
});

test.each(["run-start", "run-resume", "exit-cause"])("%s alone closes the previous halt window", (event) => {
  const journal = chargedJournal();
  journal.append("task-dispatch", "T1", { attempt: 1, assignment: next });
  journal.append(event, undefined, event === "exit-cause" ? { cause: "unclean" } : {});
  halt(journal);
  expect(journal.replayResumeState().get("T1")?.attempts).toBe(2);
});

test.each(["scope-authoring", "scope-request", "capacity-requeue", "bootstrap-retry", "bootstrap-failover"])("a halt and %s can refund the same dispatch only once", (rewind) => {
  for (const haltFirst of [false, true]) {
    const journal = chargedJournal();
    journal.append("task-dispatch", "T1", { attempt: 1, assignment: next });
    if (haltFirst) halt(journal);
    journal.append(rewind, "T1");
    if (!haltFirst) halt(journal);
    expect(journal.replayResumeState().get("T1")?.attempts).toBe(1);
  }
});
