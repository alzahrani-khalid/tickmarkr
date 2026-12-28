import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { writeDoctor } from "../../src/adapters/registry.js";
import { plan } from "../../src/cli/commands/plan.js";
import { loadConfig } from "../../src/config/config.js";
import { graphDefinitionHash, loadGraph, saveGraph, tickmarkrDir } from "../../src/graph/graph.js";
import { Journal } from "../../src/run/journal.js";
import { POOL_EXCLUDED } from "../../src/run/pool-exclusion.js";
import { hostSlots } from "../../src/run/slots.js";
import { authedModels, setupRepo, T } from "../helpers/tmprepo.js";

const look = (argv: string[], { repo, fake }: ReturnType<typeof repoOf>) => plan(argv, repo, [fake], undefined, { host: hostSlots(12, {}) });
/** The lines plan prints about the count: from its own line to the next that is not indented. */
const block = (out: string): string[] => {
  const lines = out.split("\n");
  const from = lines.findIndex((line) => line.startsWith("concurrency:"));
  const to = lines.findIndex((line, i) => i > from && !line.startsWith("  "));
  return lines.slice(from, to);
};
function repoOf(tasks: unknown[], config: string) {
  const { repo, fake } = setupRepo(tasks, {}, config);
  writeDoctor(repo, { fake: { installed: true, authed: true, models: [], modelAuth: authedModels(["fake-1", "fake-2"]) } } as never);
  return { repo, fake };
}
const config = (repo: string) => join(tickmarkrDir(repo), "config.yaml");

test("plan compares the configured count with the graph and the machine, in its heading", async () => {
  const made = repoOf([T("A"), T("B"), T("C"), T("D")], "concurrency: 1\n");
  const out = await look([], made);
  expect(block(out).slice(0, 3)).toEqual([
    "concurrency: 1 (config) · this machine carries 4 (12 cores)",
    "  4 to do: 4 waves at 1 slot, 1 wave at 4 slots · full test runs go one at a time",
    "  ! concurrency 1 leaves tasks waiting: 4 waves, and 1 is the fewest possible (with 4 slots). auto would pick 4",
  ]);
  expect(out.indexOf("\nconcurrency:")).toBeLessThan(out.indexOf("\n\n"));
});

test("--concurrency shows another count for this look only, in the block and in every task's wave", async () => {
  const made = repoOf([T("A"), T("B"), T("C")], "concurrency: 1\n"), { repo } = made;
  const before = readFileSync(config(repo), "utf8");
  const out = await look(["--concurrency", "auto"], made);
  expect(block(out)[0]).toBe("concurrency: 3 (--concurrency auto: what this graph can use) · this machine carries 4 (12 cores)");
  expect(out.match(/wave \d+ at concurrency \d+/g)).toEqual(Array(3).fill("wave 1 at concurrency 3"));
  expect(readFileSync(config(repo), "utf8")).toBe(before);
  await expect(look(["--concurrency", "0"], made)).rejects.toThrow("--concurrency must be a positive integer or auto (got 0)");
});

test("only what is still to be done counts", async () => {
  const made = repoOf([T("A"), T("B"), T("C", { deps: ["B"] })], "concurrency: 1\n"), { repo } = made;
  const journal = Journal.create(repo, "run-before");
  journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
  journal.append("task-done", "A");
  expect(block(await look([], made))[1]).toBe("  2 to do: 2 waves at 1 slot · full test runs go one at a time");
});

test("what is left of a run is shown at the count its resume keeps; a finished run leaves the configuration's", async () => {
  const made = repoOf([T("A"), T("B")], "concurrency: 3\n"), { repo } = made;
  const journal = Journal.create(repo, "run-before");
  journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(loadGraph(repo)),
    effectivePolicy: { config: { concurrency: 3 }, concurrency: 1, concurrencyDecision: { requested: 1, source: "flag" } } });
  expect((await look([], made)).match(/^concurrency: .*? ·|wave \d+ at concurrency \d+/gm)).toEqual([
    "concurrency: 1 (--concurrency, which a resume of run-before keeps) ·", "wave 1 at concurrency 1", "wave 2 at concurrency 1"]);
  journal.append("concurrency-set", undefined, { requested: "auto" });
  expect(block(await look([], made))[0]).toContain("concurrency: 2 (run --set auto: what this graph can use, which a resume of run-before keeps)");
  expect(block(await look(["--concurrency", "3"], made))[0]).toContain("concurrency: 3 (--concurrency) ·");
  journal.append("task-done", "A");
  journal.append("task-done", "B");
  expect(block(await look([], made))[0]).toContain("concurrency: 3 (config) ·");
});

test("a run whose work all waits for a person is still shown at its own count", async () => {
  const made = repoOf([T("A"), T("B", { deps: ["A"] }), T("C", { deps: ["A"] })], "concurrency: 3\n"), { repo } = made;
  const journal = Journal.create(repo, "run-before");
  journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(loadGraph(repo)),
    effectivePolicy: { config: { concurrency: 3 }, concurrency: 1, concurrencyDecision: { requested: 1, source: "flag" } } });
  journal.append("task-human", "A", { kind: "attempts" });
  expect(block(await look([], made)).slice(0, 2)).toEqual([
    "concurrency: 1 (--concurrency, which a resume of run-before keeps) · this machine carries 4 (12 cores)",
    "  3 to do: 3 waves at 1 slot, 2 waves at 2 slots · full test runs go one at a time"]);
});

/** A run started at --concurrency 1 over a configuration of 3. */
function runAtOne(made: ReturnType<typeof repoOf>) {
  const journal = Journal.create(made.repo, "run-before");
  journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(loadGraph(made.repo)),
    effectivePolicy: { config: { concurrency: 3 }, concurrency: 1, concurrencyDecision: { requested: 1, source: "flag" } } });
  return journal;
}

test("a failed task that a new compile of the same spec made pending again is still to do, at the run's own count", async () => {
  const made = repoOf([T("A"), T("B")], "concurrency: 3\n");
  const journal = runAtOne(made);
  for (const id of ["A", "B"]) {
    journal.append("task-dispatch", id, { adapter: "fake", model: "fake-1", attempt: 1 });
    journal.append("worker-launch", id, {});
    journal.append("task-failed", id, { kind: "gate-fail", reason: "red" });
  }
  const out = await look([], made);
  expect(block(out).slice(0, 2)).toEqual([
    "concurrency: 1 (--concurrency, which a resume of run-before keeps) · this machine carries 4 (12 cores)",
    "  2 to do: 2 waves at 1 slot, 1 wave at 2 slots · full test runs go one at a time"]);
  expect(out.match(/wave \d+ at concurrency \d+/g)).toEqual(["wave 1 at concurrency 1", "wave 2 at concurrency 1"]);
});

test("a task that a resume starts again has its wave, and so has what stands behind it", async () => {
  const made = repoOf([T("A"), T("B", { deps: ["A"] }), T("C", { deps: ["A"] })], "concurrency: 3\n");
  runAtOne(made).append("task-human", "A", { kind: "infra", reason: "no seat", disposition: POOL_EXCLUDED });
  const graph = loadGraph(made.repo);
  saveGraph(made.repo, { ...graph, tasks: graph.tasks.map((task) => task.id === "A" ? { ...task, status: "human" as const } : task) });
  const out = await look([], made);
  expect(block(out)[1]).toBe("  3 to do: 3 waves at 1 slot, 2 waves at 2 slots · full test runs go one at a time");
  expect(out.match(/wave \d+ at concurrency \d+/g)).toEqual([1, 2, 3].map((n) => `wave ${n} at concurrency 1`));
});

test("a run that another one took over from is resumed by nobody: its count and what it finished say nothing about this graph's next run", async () => {
  const made = repoOf([T("A"), T("B")], "concurrency: 3\n");
  const taken = runAtOne(made);
  taken.append("task-done", "A");
  const before = await look([], made);
  expect(block(before)[1]).toContain("  1 to do: 1 wave");
  expect(before.match(/no wave .*/g)).toEqual(["no wave (done)"]); // the graph file still says pending
  taken.append("superseded", undefined, { by: "run-after" });
  const out = await look([], made);
  expect(block(out)[0]).toContain("concurrency: 3 (config) ·");
  expect(block(out)[1]).toContain("  2 to do: 1 wave at 3 slots");
  expect(out.match(/wave \d+ at concurrency \d+/g)).toEqual(Array(2).fill("wave 1 at concurrency 3"));
});

test("the configuration takes a positive integer or auto, and its default stays 3", () => {
  const { repo } = repoOf([T("A")], "concurrency: auto\n");
  expect(loadConfig(repo).concurrency).toBe("auto");
  for (const bad of ["0", "-1", "1.5", "many", "'3'"]) {
    writeFileSync(config(repo), `concurrency: ${bad}\n`);
    expect(() => loadConfig(repo), bad).toThrow();
  }
  writeFileSync(config(repo), "");
  expect(loadConfig(repo).concurrency).toBe(3);
});
