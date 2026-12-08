import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { approve } from "../../src/cli/commands/approve.js";
import { graphDefinitionHash, loadGraph, saveGraph } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { foldEngagementSpec } from "../../src/run/engagement-spec.js";
import { Journal, recordedGraphDefinitionHash } from "../../src/run/journal.js";
import { readAccountingJournal, interruptedLedger } from "../../src/run/recovery.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const faults = vi.hoisted(() => ({
  cut: undefined as { event: string; keep: (bytes: Buffer) => number } | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const appendFileSync: typeof fs.appendFileSync = (path, body, options) => {
    const cut = faults.cut;
    const bytes = Buffer.from(body);
    if (!cut || !String(path).endsWith("/journal.jsonl") || !bytes.includes(`"event":"${cut.event}"`)) {
      return fs.appendFileSync(path, body, options);
    }
    faults.cut = undefined;
    if (cut.event.startsWith("run-")) expect(fs.existsSync(`${path}.append.stage`)).toBe(true);
    const keep = cut.keep(bytes);
    if (keep > 0) fs.appendFileSync(path, bytes.subarray(0, keep), options);
    throw new Error("lifecycle append cut");
  };
  return { ...fs, appendFileSync };
});
afterEach(() => { faults.cut = undefined; });

const lifecycle = (journal: Journal) => journal.read().filter((row) => row.event === "run-start" || row.event === "run-resume");
const launches = (journal: Journal) => journal.read().filter((row) => row.event === "task-dispatch" || row.event === "worker-launch");

test("a real audited graph-changing resume records a fresh engagement and the effective path/version/hash. Scope-only amendment retains identity despite rehash. A refusal or contradictory rehash establishes no new identity", async () => {
  const { repo, fake } = setupRepo([T("T1", { humanGate: true })], { tasks: {} });
  const oldPath = "specs/v2.9.11-original.spec.md";
  const newPath = "specs/v2.10.0-split.spec.md";
  const original = loadGraph(repo);
  original.spec.paths = [oldPath];
  saveGraph(repo, original);
  const runId = "run-engagement-spec";
  const opts = { runId, adapters: [fake], approvalWindowMs: 0 };
  await runDaemon(repo, opts);
  const journal = Journal.open(repo, runId);
  const runGraph = join(journal.dir, "graph.json");
  const originalBytes = readFileSync(runGraph);
  const first = foldEngagementSpec(journal.read())!;
  expect(first).toEqual({ engagementId: expect.any(String), graphDefinitionHash: graphDefinitionHash(original),
    specPath: oldPath, specVersion: [2, 9, 11] });

  const changed = loadGraph(repo);
  changed.spec.paths = [newPath];
  saveGraph(repo, changed);
  await expect(runDaemon(repo, { ...opts, resume: true })).rejects.toThrow(/graph changed/);
  expect(lifecycle(journal)).toHaveLength(1);
  expect(foldEngagementSpec(journal.read())).toEqual(first);
  await runDaemon(repo, { ...opts, resume: true, graphChanged: true });
  const next = foldEngagementSpec(journal.read())!;
  expect(next).toMatchObject({ graphDefinitionHash: graphDefinitionHash(changed), specPath: newPath, specVersion: [2, 10, 0] });
  expect(next.engagementId).not.toBe(first.engagementId);
  expect(readFileSync(runGraph)).toEqual(originalBytes);

  journal.append("task-human", "T1", { kind: "scope-request" });
  await approve([runId, "T1", "--files", "allowed.txt"], repo);
  const effectiveHash = recordedGraphDefinitionHash(journal.read());
  expect(effectiveHash).toBe(graphDefinitionHash(loadGraph(repo)));
  expect(effectiveHash).not.toBe(next.graphDefinitionHash);
  expect(foldEngagementSpec(journal.read())).toEqual({ ...next, graphDefinitionHash: effectiveHash });
  journal.append("graph-rehash", undefined, { from: "1111111111111111", to: effectiveHash });
  expect(foldEngagementSpec(journal.read())).toBeUndefined();
  await expect(runDaemon(repo, { ...opts, resume: true })).rejects.toThrow();
  expect(lifecycle(journal)).toHaveLength(2);
}, 180_000);

test("interrupt lifecycle appends at zero bytes or a proper prefix or complete JSON without newline. CLI approval writes first. Two resumes recover a complete row once. An incomplete first start admits no work. Funded resume cuts preserve unrelated work and synced funding. Retry the refused ID for both incomplete first-start cuts (zero bytes without a journal or a proper prefix). Each refusal identifies the run ID and journal path. It identifies the physical slot when known. It directs the original run invocation at concurrency one using its original options. A verified supersession stage also yields the exact predecessor resume command. The refused ID admits no work. Exercise the fresh-run instruction to admit an eligible new ID", async () => {
  const cuts = [
    ["zero", () => 0],
    ["prefix", () => 48],
    ["json", (bytes: Buffer) => bytes.length - 1],
  ] as const;
  for (const [tag, keep] of cuts) {
    const { repo, fake } = setupRepo([T("T1", { humanGate: true, files: ["t1.txt"] }), T("T2", { status: "human" })], {
      tasks: { T1: [{ shell: `echo done > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "done" } }] },
    });
    const runId = `run-lifecycle-${tag}`;
    const options = { runId, adapters: [fake], concurrency: 1, approvalWindowMs: 0 };
    await runDaemon(repo, options);
    const journal = Journal.open(repo, runId);
    const path = join(journal.dir, "journal.jsonl");
    const start = lifecycle(journal)[0]!;
    const park = journal.newestBinding("T1")!;
    journal.append("test-interrupted-retry-reserved", "T2", { commit: start.data.baseRef, attempt: 1 });
    const before = readFileSync(path);
    const at = journal.read().length;
    faults.cut = { event: "run-resume", keep };
    await expect(runDaemon(repo, { ...options, resume: true })).rejects.toThrow("lifecycle append cut");
    expect(lifecycle(journal)).toHaveLength(1);
    // The production CLI takes F10 ownership and recovers the staged row before its decision.
    await approve([runId, "T1", "--park", `${park.line}@${park.ts}`], repo);
    expect(readFileSync(path).subarray(0, before.length)).toEqual(before);
    expect(lifecycle(journal)).toHaveLength(tag === "json" ? 2 : 1);
    expect(interruptedLedger(readAccountingJournal(path), "T2", String(start.data.baseRef)).state.kind).toBe("reserved");
    for (let pass = 0; pass < 2; pass++) await runDaemon(repo, { ...options, resume: true });
    expect(journal.read().slice(at).filter((row) => row.event === "task-approved" && row.taskId === "T1")).toHaveLength(1);
    const ids = lifecycle(journal).map((row) => row.data.engagementId);
    expect(ids).toHaveLength(tag === "json" ? 4 : 3);
    expect(new Set(ids).size).toBe(ids.length);

    const refused = `run-first-${tag}`;
    const fresh = { ...options, runId: refused, supersedes: runId };
    const freshRepo = setupRepo([T("T1", { humanGate: true })], { tasks: {} });
    const freshOptions = { ...fresh, adapters: [freshRepo.fake] };
    Journal.create(freshRepo.repo, runId).append("run-start");
    const refusedPath = join(freshRepo.repo, ".tickmarkr", "runs", refused, "journal.jsonl");
    faults.cut = { event: tag === "zero" ? "baseline-start" : "run-start", keep };
    await expect(runDaemon(freshRepo.repo, freshOptions)).rejects.toThrow("lifecycle append cut");
    if (tag === "json") {
      await runDaemon(freshRepo.repo, { ...freshOptions, supersedes: undefined, resume: true });
      await runDaemon(freshRepo.repo, { ...freshOptions, supersedes: undefined, resume: true });
      expect(lifecycle(Journal.open(freshRepo.repo, refused)).map((row) => row.event)).toEqual(["run-start", "run-resume", "run-resume"]);
      continue;
    }
    for (let pass = 0; pass < 2; pass++) {
      const error = await runDaemon(freshRepo.repo, { ...freshOptions, supersedes: undefined, resume: true }).catch((err: Error) => err);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain(refused);
      expect(String(error)).toContain(refusedPath);
      expect(String(error)).toMatch(/original.*original options.*--concurrency 1/);
      if (tag === "prefix") {
        expect(String(error)).toMatch(/physical slot \d+/);
        expect(String(error)).toContain(`tickmarkr resume ${runId}`);
        const refusedJournal = Journal.open(freshRepo.repo, refused);
        expect(lifecycle(refusedJournal)).toEqual([]);
        expect(launches(refusedJournal)).toEqual([]);
      }
    }
    const replacement = `run-replacement-${tag}`;
    await runDaemon(freshRepo.repo, { ...freshOptions, runId: replacement });
    expect(lifecycle(Journal.open(freshRepo.repo, replacement))).toHaveLength(1);
  }
}, 300_000);
