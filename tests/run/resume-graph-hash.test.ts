import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { status } from "../../src/cli/commands/status.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { graphDefinitionHash, loadGraph, tickmarkrDir, saveGraph, taskDefinitionFingerprint } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import { createWorktree, gitHead, runWithForkBudget } from "../../src/run/git.js";
import { bindingToken, hasAdjacentScopeAudit, Journal, pendingRemovalTransition, physicalLine, readJournalSnapshot } from "../../src/run/journal.js";
import { COMMIT, makeRepo, setupRepo, T } from "../helpers/tmprepo.js";

// T3 (Sol #2 / Fable F2): the resume half of the engagement-identity guard. status already refuses the
// join (T2/OBS-52); resume is the higher-stakes consumer — it would replay foreign task-done/human/
// approval state onto a recompiled graph by bare task id. These oracles drive the REAL runDaemon on the
// FakeAdapter (zero tokens) and assert: refuse mismatch, refuse unbound, --graph-changed releases and
// journals both hashes, and status reaches the SAME not-comparable decision through the shared comparator.

import { interruptedLedger, readAccountingJournal } from "../../src/run/recovery.js";
import { parkDefinition } from "../../src/run/split-release.js";
import { buildChain, readRawStackCommit } from "../../src/run/stack-verify.js";

const STALE_HASH = "deadbeefdeadbeef"; // never a real sha256 prefix — forces a mismatch vs the loaded graph

const setupResumeRepo = () => {
  const repo = makeRepo({ "base.txt": "base\n" });
  const g = validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1")] });
  saveGraph(repo, g);
  writeFileSync(join(tickmarkrDir(repo), "config.yaml"), "judge: { adapter: fake, model: fake-1 }\nconsult: { adapter: fake, model: fake-1 }\n");
  const sdir = mkdtempSync(join(tmpdir(), "tickmarkr-rg-"));
  const scriptPath = join(sdir, "s.json");
  writeFileSync(scriptPath, JSON.stringify({
    judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] },
    review: { approve: true, issues: [] },
    consult: { action: "retry", notes: "retry" },
    tasks: { T1: [{ shell: `echo done > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1 done" } }] },
  }));
  return { repo, loadedHash: graphDefinitionHash(g), fake: new FakeAdapter(scriptPath) };
};

// Seed a resume journal: run-start carries baseRef (required by the resume path) plus the caller-chosen
// graphDefinitionHash (undefined ⇒ unbound, simulating a pre-v1.44 journal). baseline.json sits next to it.
const seedResumeJournal = async (repo: string, runId: string, graphDefHash: string | undefined) => {
  const j = Journal.create(repo, runId);
  const baseRef = await gitHead(repo);
  const data: Record<string, unknown> = { baseRef, commands: {} };
  if (graphDefHash !== undefined) data.graphDefinitionHash = graphDefHash;
  j.append("run-start", undefined, data);
  writeFileSync(join(j.dir, "baseline.json"), JSON.stringify({ commands: {} }));
};

describe("T3 resume engagement-identity guard (Sol #2 / Fable F2)", () => {
  test("resume refuses a journal whose recorded hash mismatches the loaded graph", async () => {
    const { repo, loadedHash, fake } = setupResumeRepo();
    await seedResumeJournal(repo, "run-mismatch", STALE_HASH);
    await expect(runDaemon(repo, { adapters: [fake], runId: "run-mismatch", resume: true }))
      .rejects.toThrow(/graph changed since this run.*--graph-changed/);
    // the loaded graph's real hash is named in the message — fail-closed with a precise reason
    await expect(runDaemon(repo, { adapters: [fake], runId: "run-mismatch", resume: true }))
      .rejects.toThrow(loadedHash);
  });

  test("resume refuses a journal with no recorded definition hash (pre-v1.44 journal)", async () => {
    const { repo, fake } = setupResumeRepo();
    await seedResumeJournal(repo, "run-unbound", undefined);
    await expect(runDaemon(repo, { adapters: [fake], runId: "run-unbound", resume: true }))
      .rejects.toThrow(/no recorded graph definition hash.*--graph-changed/);
  });

  test("resume with --graph-changed proceeds and writes a journaled release event naming both hashes", async () => {
    const { repo, loadedHash, fake } = setupResumeRepo();
    await seedResumeJournal(repo, "run-release", STALE_HASH);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-release", resume: true, graphChanged: true });
    expect(s.done).toEqual(["T1"]); // the run proceeded and completed

    const rehash = Journal.open(repo, "run-release").read().find((e) => e.event === "graph-rehash");
    expect(rehash).toBeTruthy();
    expect(rehash!.data).toMatchObject({ from: STALE_HASH, to: loadedHash }); // both hashes, audited
  });

  test("resume with --graph-changed also releases an unbound journal (from absent, to loaded)", async () => {
    const { repo, loadedHash, fake } = setupResumeRepo();
    await seedResumeJournal(repo, "run-release-unbound", undefined);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-release-unbound", resume: true, graphChanged: true });
    expect(s.done).toEqual(["T1"]);
    const rehash = Journal.open(repo, "run-release-unbound").read().find((e) => e.event === "graph-rehash");
    expect(rehash!.data).toMatchObject({ from: null, to: loadedHash });
  });

  test("a matching journal resumes without a graph-rehash event and without refusal", async () => {
    const { repo, loadedHash, fake } = setupResumeRepo();
    await seedResumeJournal(repo, "run-match", loadedHash);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-match", resume: true });
    expect(s.done).toEqual(["T1"]);
    expect(Journal.open(repo, "run-match").read().some((e) => e.event === "graph-rehash")).toBe(false);
  });

  test("status renders the same mismatched journal not-comparable through the shared comparator", async () => {
    const { repo } = setupResumeRepo();
    await seedResumeJournal(repo, "run-mismatch-status", STALE_HASH);
    // status is the read-only twin of resume's decision: both call engagementComparable — status renders
    // the notice, resume refuses. Same journal, same graph, same not-comparable verdict.
    const out = await status([], repo);
    expect(out).toContain("not comparable");
  });

  test("test: a run started on graph A and rehashed to B by one graph-changed resume is resumed plainly on B with no refusal and no second rehash row, refuses a plain resume on C naming B as recorded, and status renders the B journal comparable through the same comparator, so a plain resume refused on the rehashed graph fails", async () => {
    const { repo, loadedHash: hashB, fake } = setupResumeRepo();
    const runId = "run-t2-criterion";
    const hashA = STALE_HASH;

    // 1. A run started on graph A
    await seedResumeJournal(repo, runId, hashA);

    // Rehashed to B by one graph-changed resume
    const s1 = await runDaemon(repo, { adapters: [fake], runId, resume: true, graphChanged: true });
    expect(s1.done).toEqual(["T1"]);

    const journalAfterRehash = Journal.open(repo, runId).read();
    const rehashes1 = journalAfterRehash.filter((e) => e.event === "graph-rehash");
    expect(rehashes1).toHaveLength(1);
    expect(rehashes1[0]!.data).toMatchObject({ from: hashA, to: hashB });

    // 2. Is resumed plainly on B with no refusal and no second rehash row
    const s2 = await runDaemon(repo, { adapters: [fake], runId, resume: true });
    expect(s2.done).toEqual(["T1"]);

    const journalAfterPlainResume = Journal.open(repo, runId).read();
    const rehashes2 = journalAfterPlainResume.filter((e) => e.event === "graph-rehash");
    expect(rehashes2).toHaveLength(1);

    // A second --graph-changed on the rehashed graph journals nothing
    await runDaemon(repo, { adapters: [fake], runId, resume: true, graphChanged: true });
    const journalAfterSecondChanged = Journal.open(repo, runId).read();
    const rehashes3 = journalAfterSecondChanged.filter((e) => e.event === "graph-rehash");
    expect(rehashes3).toHaveLength(1);

    // 3. Refuses a plain resume on C naming B as recorded
    const graphC = validateGraph({
      version: 1,
      spec: { source: "prd", paths: ["p"], hash: "spec-c" },
      tasks: [T("T1", "task 1 with different goal for C")],
    });
    const hashC = graphDefinitionHash(graphC);
    saveGraph(repo, graphC);

    await expect(runDaemon(repo, { adapters: [fake], runId, resume: true }))
      .rejects.toThrow(`graph changed since this run (recorded ${hashB} ≠ loaded ${hashC}) — pass --graph-changed to override`);

    // 4. And status renders the B journal comparable through the same comparator
    const graphB = validateGraph({
      version: 1,
      spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [T("T1")],
    });
    saveGraph(repo, graphB);

    const out = await status([], repo);
    expect(out).not.toContain("not comparable");
    expect(out).not.toContain("recompiled");
  });
}, 120000);

const fault = vi.hoisted(() => ({
  append: undefined as { event: string; keep: (bytes: Buffer) => number } | undefined,
  intended: undefined as Buffer | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const appendFileSync: typeof fs.appendFileSync = (path, body, options) => {
    const next = fault.append;
    const bytes = Buffer.from(body);
    if (!next || !String(path).endsWith("/journal.jsonl") || !bytes.includes(`"event":"${next.event}"`)) {
      return fs.appendFileSync(path, body, options);
    }
    fault.append = undefined;
    fault.intended = Buffer.concat([fs.readFileSync(path), bytes]);
    const keep = next.keep(bytes);
    if (keep > 0) fs.appendFileSync(path, bytes.subarray(0, keep), options);
    throw new Error(`cut ${next.event}`);
  };
  return { ...fs, appendFileSync };
});
afterEach(() => { fault.append = undefined; fault.intended = undefined; });

async function splitFixture(tag: string, replay = false, remove = false) {
  const { repo, fake } = setupRepo([
    T("T1", { humanGate: true }), T("Spend", { status: "human" }),
    ...(replay ? [T("Grant", { status: "human" })] : []),
    ...(remove ? [T("Removed", { status: "human" })] : []),
  ], { tasks: {} });
  const runId = `run-audit-${tag}`;
  const journal = Journal.create(repo, runId);
  const path = join(journal.dir, "journal.jsonl");
  const baseRef = await gitHead(repo);
  const original = loadGraph(repo);
  journal.append("run-start", undefined, { baseRef, commands: {}, graphDefinitionHash: graphDefinitionHash(original) });
  journal.append("task-human", "T1", { kind: "human-gate", definition: parkDefinition(original.tasks[0]!) });
  journal.append("test-interrupted-retry-reserved", "Spend", { commit: baseRef, attempt: 1 });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(original));
  let graph = { ...original, tasks: original.tasks.filter((task) => task.id !== "Removed") };
  if (replay) {
    const grant = original.tasks.find((task) => task.id === "Grant")!;
    journal.append("task-human", grant.id, { kind: "scope-request", definition: parkDefinition(grant) });
    const park = journal.newestBinding(grant.id)!;
    const amended = { ...original, tasks: original.tasks.map((task) => task.id === grant.id ? { ...task, files: ["grant.txt"] } : task) };
    journal.append("task-approved", grant.id, { by: "op", park, release: "scope-request", amendment: {
      from: graphDefinitionHash(original), to: graphDefinitionHash(amended), beforeFiles: grant.files,
      files: ["grant.txt"], parkLine: park.line, definition: taskDefinitionFingerprint(grant),
    } });
    // The approved files have to be replayed, while the grant's task has already completed.
    journal.append("task-dispatch", grant.id, { attempt: 1 });
    journal.append("task-done", grant.id, {});
    graph = { ...graph, tasks: graph.tasks.map((task) => task.id === grant.id ? { ...task, status: "done" as const } : task) };
  } else {
    graph = { ...graph, tasks: graph.tasks.map((task) => task.id === "T1" ? { ...task, goal: "changed" } : task) };
  }
  saveGraph(repo, graph);
  const park = journal.newestBinding("T1")!;
  const resume = (graphChanged = false) => runDaemon(repo, {
    runId, adapters: [fake], resume: true, graphChanged, approvalWindowMs: 0,
  });
  return { repo, journal, path, graph, park, baseRef, resume };
}

test("the production daemon restores the pending release across two resumes. Cut direct release rehash or legacy replay audit at zero bytes or a proper prefix or complete JSON without newline. Cut after audit sync before run-resume or before split completion. Recover once through checkpoint sync on comparable reload without removals. Retain removal disposition. Preserve original park positions. Keep target mismatch refusal. Cut both real kept-park and checkpoint writes at a proper prefix. The refusal identifies the journal slot. Blanking requires independent bookkeeping attribution. A cut before the event field identifies an unverified slot and directs verified restoration. Torn claims or reservations retain the refusal. After repair the split settles once and unrelated synced spend permits its locked-E rebuild", async () => {
  const checkSettled = async (f: Awaited<ReturnType<typeof splitFixture>>) => {
    await f.resume();
    await f.resume();
    const rows = f.journal.read();
    const checkpoints = rows.filter((row) => row.event === "removal-split-complete");
    const kept = rows.filter((row) => row.event === "graph-change-park-kept");
    expect(checkpoints).toHaveLength(1);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.data.park).toBe(f.park.line);
    expect(checkpoints[0]?.data.releaseKey).toBe(kept[0]?.data.releaseKey);
    expect(f.journal.newestBinding("T1")).toEqual(f.park);
    expect(pendingRemovalTransition(rows)).toBeUndefined();
    expect(interruptedLedger(readAccountingJournal(f.path), "Spend", f.baseRef).state.kind).toBe("reserved");
  };

  const cuts = [() => 0, () => 44, (bytes: Buffer) => bytes.length - 1];
  for (const replay of [false, true]) {
    for (const [index, keep] of cuts.entries()) {
      const f = await splitFixture(`${replay ? "replay" : "direct"}-${index}`, replay, !replay && index === 1);
      const start = f.journal.read().length;
      fault.append = { event: "graph-rehash", keep };
      await expect(f.resume(true)).rejects.toThrow("cut graph-rehash");
      expect(f.journal.read().slice(start).filter((row) => row.event === "graph-rehash")).toEqual([]);
      if (index === 1) {
        saveGraph(f.repo, { ...f.graph, spec: { ...f.graph.spec, hash: "wrong target" } });
        await expect(f.resume()).rejects.toThrow(/loaded graph|restore.*target|restore the graph/);
        saveGraph(f.repo, f.graph);
      }
      await checkSettled(f);
      const rows = f.journal.read();
      const audits = rows.slice(start).filter((row) => row.event === "graph-rehash");
      expect(audits).toHaveLength(1);
      expect(audits[0]?.data.replay === true).toBe(replay);
      expect(rows.filter((row) => row.event === "task-removed").map((row) => row.taskId))
        .toEqual(!replay && index === 1 ? ["Removed"] : []);
    }
  }

  const beforeAdmission = await splitFixture("before-admission");
  fault.append = { event: "run-resume", keep: () => 0 };
  await expect(beforeAdmission.resume(true)).rejects.toThrow("cut run-resume");
  expect(pendingRemovalTransition(beforeAdmission.journal.read())?.published).toBeDefined();
  await checkSettled(beforeAdmission);

  for (const [event, keep] of [
    ["graph-change-park-kept", 85],
    ["removal-split-complete", 85],
    ["graph-change-park-kept", 16],
  ] as const) {
    const f = await splitFixture(`slot-${event}-${keep}`);
    fault.append = { event, keep: () => keep };
    await expect(f.resume(true)).rejects.toThrow(`cut ${event}`);
    const snapshot = readJournalSnapshot(f.path);
    const slot = snapshot.unreadableLines[0]!;
    const prefix = f.journal.read().findIndex((row) => row.event === "graph-rehash");
    expect(physicalLine(f.journal.read(), prefix)).toBeLessThan(slot);
    const error = await f.resume().catch((refusal: Error) => refusal);
    expect(String(error)).toContain(f.path);
    expect(String(error)).toContain(`physical slot ${slot}`);
    expect(String(error)).toContain(`tickmarkr resume ${f.journal.runId}`);
    if (keep === 16) {
      expect(String(error)).toContain("unverified");
      expect(String(error)).toContain("restore verified journal bytes");
    } else {
      expect(String(error)).toContain(event);
      expect(String(error)).toMatch(/back up.*blank only this slot/);
    }
    expect(pendingRemovalTransition(f.journal.read())?.published).toBeDefined();
    if (keep === 16) {
      writeFileSync(f.path, fault.intended!); // restore the bytes independently captured by the fault injector
    } else {
      const lines = snapshot.raw.split("\n");
      lines[slot - 1] = " ".repeat(Buffer.byteLength(lines[slot - 1]!));
      const repaired = lines.join("\n");
      writeFileSync(f.path, repaired.endsWith("\n") ? repaired : repaired + "\n");
    }
    for (const kind of ["test-interrupted-recheck-claimed", "stack-reservation"]) {
      const trusted = readFileSync(f.path);
      appendFileSync(f.path, `{"event":"${kind}","data":`);
      await expect(f.resume()).rejects.toThrow(/unverified.*restore verified journal bytes/);
      expect(pendingRemovalTransition(f.journal.read())?.published).toBeDefined();
      writeFileSync(f.path, trusted);
    }
    await checkSettled(f);
    if (event !== "removal-split-complete") continue;
    const branch = `tickmarkr/${f.journal.runId}`;
    const member = `${branch}--Spend`;
    const checkout = await createWorktree(f.repo, member, f.baseRef);
    writeFileSync(join(checkout, "spend.txt"), "preserved work\n");
    execFileSync("git", ["add", "spend.txt"], { cwd: checkout });
    execFileSync("git", ["commit", "--no-gpg-sign", "-m", "preserved work"], { cwd: checkout });
    const head = await gitHead(checkout);
    const rebuilt = await buildChain(f.repo, { branch, expected: f.baseRef, members: [{ branch: member, gated: head, message: "rebuild at E" }] });
    expect(rebuilt.ok).toBe(true);
    if (!rebuilt.ok) throw new Error(JSON.stringify(rebuilt));
    expect(readRawStackCommit(f.repo, rebuilt.commit).parents).toEqual([f.baseRef, head]);
    expect(interruptedLedger(readAccountingJournal(f.path), "Spend", f.baseRef).state.kind).toBe("reserved");
  }
}, 300_000);

async function splitScopeFixture(tag: string) {
  const commands = { test: "test -f base.txt" };
  const ids = ["GrantOne", "GrantTwo"] as const;
  const { repo, scriptPath, fake } = setupRepo([
    ...ids.map((id) => T(id, {
      files: [`${id}.txt`], acceptance: [{ oracle: "command", command: `test -f ${id}-extra.txt` }],
      gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
    })),
    T("Spend", { status: "human" }),
  ], { tasks: Object.fromEntries(ids.map((id) => [id, [{
    shell: `echo done > ${id}-extra.txt && ${COMMIT} ${id}`, result: { ok: true, summary: id },
  }]])) }, `gates: ${JSON.stringify(commands)}\n`);
  const runId = `run-scope-split-${tag}`;
  const journal = Journal.create(repo, runId);
  const path = join(journal.dir, "journal.jsonl");
  const baseRef = await gitHead(repo);
  const original = loadGraph(repo);
  journal.append("run-start", undefined, { baseRef, commands, graphDefinitionHash: graphDefinitionHash(original) });
  for (const task of original.tasks) {
    journal.append("task-human", task.id, {
      kind: task.id === "Spend" ? "infra" : "scope-request", definition: parkDefinition(task),
    });
  }
  journal.append("test-interrupted-retry-reserved", "Spend", { commit: baseRef, attempt: 1 });
  const baseline = await runWithForkBudget(1, () => captureBaseline(repo, commands));
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({
    ...baseline, provenance: { baseRef, capturedAt: new Date().toISOString() },
  }));
  writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(original));
  // Change the spec identity and leave all three task definitions intact.
  const a = { ...original, spec: { ...original.spec, hash: "split target" } };
  saveGraph(repo, a);
  const parks = new Map(original.tasks.map((task) => [task.id, journal.newestBinding(task.id)!]));
  const loader = createRequire(import.meta.url).resolve("tsx");
  const cli = (args: string[], cutAfter?: string) => {
    const preload = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { appendFileSync, fsyncSync } = fs;
      let armed = false;
      let syncs = 0;
      fs.appendFileSync = (path, bytes, ...options) => {
        appendFileSync(path, bytes, ...options);
        if (String(path).endsWith("/journal.jsonl") && String(bytes).includes(${JSON.stringify(cutAfter)})) armed = true;
      };
      fs.fsyncSync = (fd) => {
        fsyncSync(fd);
        if (armed && ++syncs === ${cutAfter === '"event":"task-approved"' ? 1 : 2}) process.kill(process.pid, "SIGKILL");
      };
      syncBuiltinESMExports();
    `;
    return spawnSync(process.execPath, [
      "--import", loader,
      ...(cutAfter ? ["--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`] : []),
      join(import.meta.dirname, "../../src/cli/index.ts"), ...args,
    ], { cwd: repo, encoding: "utf8", timeout: 60_000, env: {
      ...process.env, TICKMARKR_FAKE_SCRIPT: scriptPath,
      NODE_OPTIONS: process.env.NODE_OPTIONS?.replace(/(^|\s)--import[= ]tsx(?=\s|$)/g, () => ` --import ${JSON.stringify(loader)}`),
    } });
  };
  const stop = cli(["resume", runId, "--graph-changed", "--driver", "subprocess"], '"event":"run-resume"');
  expect(stop.signal, stop.stderr).toBe("SIGKILL");
  const release = pendingRemovalTransition(journal.read())!;
  expect(release).toMatchObject({ target: graphDefinitionHash(a), releaseKey: expect.any(String) });
  expect(journal.read().at(-1)?.event).toBe("run-resume");
  expect(journal.read().filter((row) => row.event === "graph-change-park-kept" || row.event === "removal-split-complete")).toEqual([]);

  const grant = (id: typeof ids[number], cut = false) => {
    const result = cli(["approve", runId, id, "--park", bindingToken(parks.get(id)!), "--by", "operator",
      "--files", `${id}-extra.txt`], cut ? '"event":"task-approved"' : undefined);
    if (cut) expect(result.signal, result.stderr).toBe("SIGKILL");
    else expect(result.status, result.stderr).toBe(0);
  };
  const project = (graph: typeof a, id: typeof ids[number]) => ({
    ...graph, tasks: graph.tasks.map((task) => task.id === id ? { ...task, files: [...task.files, `${id}-extra.txt`] } : task),
  });
  const b = project(a, ids[0]);
  const c = project(b, ids[1]);
  const resume = (graphChanged = false) => runDaemon(repo, { runId, adapters: [fake], resume: true, graphChanged, approvalWindowMs: 0 });
  const assertSettled = async () => {
    for (let i = 0; i < 2; i++) {
      expect((await resume()).done.toSorted()).toEqual([...ids]);
      expect(graphDefinitionHash(loadGraph(repo))).toBe(graphDefinitionHash(c));
      const events = journal.read();
      const checkpoint = events.filter((row) => row.event === "removal-split-complete");
      expect(checkpoint.map((row) => row.data)).toEqual([{
        releaseKey: release.releaseKey, rehashLine: release.published!.line,
      }]);
      expect(events.find((_, index) => physicalLine(events, index) === release.published!.line)?.data.to)
        .toBe(graphDefinitionHash(a));
      expect(events.filter((row) => row.event === "graph-change-park-kept").map((row) => row.taskId)).toEqual(["Spend"]);
      const approvals = events.filter((row) => row.event === "task-approved");
      expect(approvals.map((row) => row.taskId)).toEqual([...ids]);
      for (const [index, approval] of approvals.entries()) {
        const before = [a, b][index]!;
        const after = [b, c][index]!;
        const id = ids[index]!;
        expect(approval.data).toMatchObject({ park: parks.get(id), amendment: {
          from: graphDefinitionHash(before), to: graphDefinitionHash(after), parkLine: parks.get(id)!.line,
          beforeFiles: before.tasks.find((task) => task.id === id)!.files,
          files: after.tasks.find((task) => task.id === id)!.files,
        } });
        expect(hasAdjacentScopeAudit(events, approval)).toBe(true);
        expect(events.filter((row) => row.taskId === id && row.event === "task-dispatch")).toHaveLength(1);
      }
      for (const [id, park] of parks) expect(journal.newestBinding(id)).toEqual(park);
      expect(interruptedLedger(readAccountingJournal(path), "Spend", baseRef).state.kind).toBe("reserved");
      expect(pendingRemovalTransition(events)).toBeUndefined();
    }
  };
  return { repo, path, journal, a, b, c, ids, grant, resume, cli, assertSettled };
}

test("kill the production daemon after the release audit and run-resume but before split settlement. Use the real CLI to grant files on a surviving open park via F10. Finish or validate its paired audit under graph/approval ownership before comparing hashes. Accept the original graph after replay or its validated materialized projection. Exercise a multi-link chain. Each link proves its predecessor and successor hashes from its files[]-only change. The winning grant settles once without another disposition. Exactly one checkpoint names the original release target. Preserve original park positions. Both the grant and unrelated synced spend survive two ordinary resumes. Keep mismatch refusal for a new release or unrelated recompile or a wrong predecessor or an ineffective or unpaired approval", async () => {
  for (const materialized of [false, true]) {
    const f = await splitScopeFixture(materialized ? "tip" : "origin");
    f.grant(f.ids[0]);
    f.grant(f.ids[1]);
    expect(graphDefinitionHash(loadGraph(f.repo))).toBe(graphDefinitionHash(f.c));
    if (!materialized) {
      const trusted = readFileSync(f.path, "utf8");
      const lines = trusted.trimEnd().split("\n");
      const second = lines.findIndex((line) => line.includes('"event":"task-approved"') && line.includes(f.ids[1]));
      expect(second).toBeGreaterThan(0);
      const wrongPredecessor = [...lines];
      const approval = JSON.parse(lines[second]!);
      const audit = JSON.parse(lines[second + 1]!);
      approval.data.amendment.from = graphDefinitionHash(f.a);
      audit.data.from = approval.data.amendment.from;
      wrongPredecessor[second] = JSON.stringify(approval);
      wrongPredecessor[second + 1] = JSON.stringify(audit);
      const ineffective = [...lines, JSON.stringify({
        ts: new Date().toISOString(), event: "approval-refused", taskId: f.ids[1], data: { lines: [second + 1] },
      })];
      const unpaired = [...lines];
      unpaired[second + 1] = " ";
      const wrongFiles = [...lines];
      const wrongGrant = JSON.parse(lines[second]!);
      wrongGrant.data.amendment.files.push("unproved.txt");
      wrongFiles[second] = JSON.stringify(wrongGrant);
      const supersedingRelease = [...lines, JSON.stringify({
        ts: new Date().toISOString(), event: "graph-rehash", data: {
          from: graphDefinitionHash(f.c), to: graphDefinitionHash(f.a), resumeAudit: true,
          auditTarget: graphDefinitionHash(f.a), releaseTarget: graphDefinitionHash(f.a),
          releaseKey: "different-release", releaseComplete: true,
        },
      })];
      for (const corrupt of [wrongPredecessor, ineffective, unpaired, wrongFiles, supersedingRelease]) {
        writeFileSync(f.path, corrupt.join("\n") + "\n");
        await expect(f.resume()).rejects.toThrow(/interrupted removal names graph/);
      }
      writeFileSync(f.path, trusted);
      writeFileSync(join(f.repo, "unrelated.md"), `<!-- tickmarkr:spec -->
## T1: Unrelated work
- goal: Produce an unrelated result.
- shape: implement
- complexity: 2
- files: unrelated.txt
- acceptance:
  - command: test -f unrelated.txt
`);
      const compiled = f.cli(["compile", "unrelated.md", "--type", "native"]);
      expect(compiled.status, compiled.stderr).toBe(0);
      await expect(f.resume()).rejects.toThrow(/interrupted removal names graph/);
      await expect(f.resume(true)).rejects.toThrow(/interrupted removal names graph/);
      saveGraph(f.repo, f.a);
    }
    await f.assertSettled();
  }
}, 300_000);

test("persist B in a real A→B→C scope-approval chain. Kill the CLI after syncing the second approval/audit pair before saving C. Two ordinary resumes finish C from B. Count one checkpoint for the original release A. Preserve grant count plus original park positions and unrelated spend. Refuse a loaded graph outside the validated chain", async () => {
  const f = await splitScopeFixture("prefix");
  f.grant(f.ids[0]);
  expect(graphDefinitionHash(loadGraph(f.repo))).toBe(graphDefinitionHash(f.b));
  f.grant(f.ids[1], true);
  expect(graphDefinitionHash(loadGraph(f.repo))).toBe(graphDefinitionHash(f.b));
  expect(f.journal.hasPendingPublication()).toBe(true);
  const offChain = { ...f.a, tasks: [f.a.tasks[0]!, f.c.tasks[1]!, f.a.tasks[2]!] };
  saveGraph(f.repo, offChain);
  await expect(f.resume()).rejects.toThrow(/interrupted removal names graph/);
  expect(f.journal.hasPendingPublication()).toBe(false);
  const events = f.journal.read();
  const approval = events.find((row) => row.event === "task-approved" && row.taskId === f.ids[1])!;
  expect(hasAdjacentScopeAudit(events, approval)).toBe(true);
  expect(events.some((row) => row.event === "removal-split-complete")).toBe(false);
  saveGraph(f.repo, f.b);
  await f.assertSettled();
}, 180_000);
