import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { shq } from "../../src/adapters/types.js";
import { plan } from "../../src/cli/commands/plan.js";
import { status } from "../../src/cli/commands/status.js";
import { approve } from "../../src/cli/commands/approve.js";
import { commandHelp } from "../../src/cli/help.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import { filesGlob } from "../../src/graph/files-glob.js";
import { graphDefinitionHash, loadGraph, saveGraph } from "../../src/graph/graph.js";
import { foldEngagementSpec } from "../../src/run/engagement-spec.js";
import { formatSummary, runDaemon } from "../../src/run/daemon.js";
import { worktreePath } from "../../src/run/git.js";
import * as journalModule from "../../src/run/journal.js";
import { admitScopeGrant, effectiveEvents, Journal, pendingScopeGrants, physicalLine, planResumeGraph, recordedGraphDefinitionHash, replayScopeAmendments, type JournalEvent } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const hinted = "tests/pin.test.ts";
const sibling = "tests/sibling.test.ts";
const owned = "src/pin.ts";
const assignment = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
const bytes = (j: Journal) => readFileSync(join(j.dir, "journal.jsonl"), "utf8");
const graphBytes = (repo: string) => readFileSync(join(repo, ".tickmarkr", "graph.json"));
const rehashes = (journal: Journal) => journal.read().filter((row) => row.event === "graph-rehash");
const publishResumePlan = (repo: string, journal: Journal) => {
  const recovery = planResumeGraph(loadGraph(repo), journal, journal.read(), false);
  expect(recovery.comparison.comparable).toBe(true);
  for (const row of recovery.rows) journal.append(row.event, row.taskId, row.data);
  saveGraph(repo, recovery.graph);
  return recovery.graph;
};
const admitAtBoundary = admitScopeGrant;
const approvals = (j: Journal) => j.read().filter((e) => e.event === "task-approved");

function legacyApproval(journal: Journal) {
  const rows = journal.read();
  const last = rows.at(-1)!;
  delete last.data.deferred;
  const { from, to } = last.data.amendment as { from: string; to: string };
  const audit: JournalEvent = { ts: last.ts, event: "graph-rehash", taskId: last.taskId,
    data: { from, to, approval: last.ts, by: last.data.by, source: "approval" } };
  const write = (events: JournalEvent[]) => writeFileSync(join(journal.dir, "journal.jsonl"), events.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return { rows, audit, write };
}

function seed(hint: string[] | null = [hinted], kind = "gate-fail", files = [owned], acceptance = ["done"]) {
  const { repo } = setupRepo([T("T1", { files, acceptance })], { tasks: {} });
  const graph = loadGraph(repo);
  const journal = Journal.create(repo, "run-files-hint");
  journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(graph) });
  journal.append("task-dispatch", "T1", { assignment, attempt: 0 });
  journal.append("gate-result", "T1", { gate: "review", pass: false, details: "blocking bug" });
  journal.append("task-human", "T1", {
    kind, reason: `review round cap — files[] repair hint: ${hinted}`,
    ...(hint === null ? {} : { repairHint: hint }),
  });
  return { repo, journal, graph };
}

async function daemonPark(runId: string, publishes = false) {
  const fixture = setupRepo([T("T1", {
    complexity: 8, files: [owned], acceptance: [{ oracle: "command", command: "true" }],
    routingHints: { pin: { via: "fake", model: "fake-1" } },
  })], {
    review: { approve: false, findings: [{ note: "blocking bug", severity: "material" }] },
    // This summary names a repair without claiming an out-of-scope refusal. The existing
    // repair-disposition route for an explicit scope refusal remains a scope-request.
    tasks: { T1: [{ shell: `echo v >> ${owned} && ${COMMIT} v`, result: { ok: false, summary: `Repair ${hinted}` } }] },
  }, publishes ? "gates: { test: 'test -e .git' }\n" : "");
  mkdirSync(join(fixture.repo, "src"));
  mkdirSync(join(fixture.repo, "tests"));
  writeFileSync(join(fixture.repo, owned), "initial\n");
  writeFileSync(join(fixture.repo, hinted), "initial pin\n");
  writeFileSync(join(fixture.repo, sibling), "sibling\n");
  git(fixture.repo, "add", "src", "tests");
  git(fixture.repo, "commit", "--no-gpg-sign", "-qm", "tracked repair inventory");
  const graph = loadGraph(fixture.repo);
  const result = await runDaemon(fixture.repo, { adapters: [fixture.fake], runId, approvalWindowMs: 1 });
  expect(result.human).toEqual(["T1"]);
  const journal = Journal.open(fixture.repo, runId);
  const park = journal.read().filter((e) => e.event === "task-human").at(-1)!;
  expect(park.data.kind).toBe("gate-fail");
  expect(park.data.reason).toContain("review round cap");
  expect(park.data.reason).toContain(`files[] repair hint: ${hinted}`);
  expect(park.data.repairHint).toEqual([hinted]);
  return { ...fixture, journal, graph };
}

test("test: the production daemon records a files repair hint as a structured field on its park, and an approve with uphold or recheck naming only grantable hinted paths appends that release carrying a scope amendment that extends files with exactly those paths, so a hint kept only as prose or a widened grant fails", async () => {
  const production = await daemonPark("run-daemon-files-hint");
  await approve([production.journal.runId, "T1", "--uphold", "--files", hinted, "--by", "operator"], production.repo);
  const release = approvals(production.journal);
  expect(release).toHaveLength(1);
  expect(release[0]!.data).toMatchObject({
    release: "review-upheld", gate: "review", by: "operator",
    amendment: { beforeFiles: [owned], files: [owned, hinted], from: graphDefinitionHash(production.graph) },
  });
  expect(loadGraph(production.repo).tasks[0]!.files).toEqual([owned]);

  const secondHint = "tests/second.test.ts";
  for (const kind of ["gate-fail", "infra"]) {
    const { repo, journal } = seed([hinted, secondHint, sibling], kind);
    await approve([journal.runId, "T1", "--recheck", "--files", `${hinted},${secondHint}`, "--review-rounds", "3"], repo);
    expect(approvals(journal)).toHaveLength(1);
    expect(approvals(journal)[0]!.data).toMatchObject({
      release: "recheck", reviewRoundCeiling: 3, amendment: { beforeFiles: [owned], files: [owned, hinted, secondHint] },
    });
    expect(loadGraph(repo).tasks[0]!.files).toEqual([owned]);
    expect(journal.replaySatisfiedGates().size).toBe(0);
  }
}, 60_000);

test("test: an unhinted path, a park without a recorded hint, waive with files, files with no decision flag on a hinted gate-fail park and uphold with files on a hinted infrastructure park are each refused naming the task and appending nothing, so an amendment appended before its verb is admitted fails", async () => {
  for (const scenario of [
    { hint: [hinted], flags: ["--uphold"], path: sibling },
    { hint: null, flags: ["--uphold"], path: hinted },
    { hint: [], flags: ["--recheck"], path: hinted },
    { hint: [hinted], flags: ["--waive"], path: hinted },
    { hint: [hinted], flags: [], path: hinted },
    { hint: [hinted], kind: "infra", flags: ["--uphold"], path: hinted },
  ]) {
    const { repo, journal } = seed(scenario.hint, scenario.kind);
    const before = bytes(journal);
    const graphBefore = readFileSync(join(repo, ".tickmarkr/graph.json"), "utf8");
    await expect(approve([journal.runId, "T1", ...scenario.flags, "--files", scenario.path], repo))
      .rejects.toThrow(`refusing --files for T1: ${scenario.path}`);
    expect(bytes(journal)).toBe(before);
    expect(readFileSync(join(repo, ".tickmarkr/graph.json"), "utf8")).toBe(graphBefore);
  }
  // The newest park supplies the hint: an older hint grants nothing on its successor.
  const { repo, journal } = seed();
  journal.append("task-human", "T1", { kind: "gate-fail", reason: "new park without a hint" });
  const before = bytes(journal);
  await expect(approve([journal.runId, "T1", "--uphold", "--files", hinted], repo))
    .rejects.toThrow(`refusing --files for T1: ${hinted}`);
  expect(bytes(journal)).toBe(before);
});

test("test: a hinted path with any character outside the grantable allowlist, a leading colon or a bad segment is refused by name appending nothing, so a pipe, quote or bracket never becomes a pattern granting the unhinted sibling it would match, while one path holding every allowlisted character is granted exactly, so a grant widened by pattern reading fails", async () => {
  const punctuation = " #$%&'()+-.:;<=>@]^_}~`";
  const all = `tests/Az09${punctuation}/pin.test.ts`;
  const invalid = [
    "tests/a*b/p9", "tests/a?b/p9", "tests/a|b/p9", 'tests/"b/p9', "tests/a\\b/p9", "tests/pin[ab]",
    "tests/{a,b}/pin", "!tests/pin.test.ts", ":(exclude)tests/pin.test.ts", "tests/a,b/pin",
    "tests/café/pin", "tests/😀/pin", "", ".", "..", "./pin", "tests/../pin", "tests/./pin",
    "tests//pin", "/tests/pin", "tests/pin/", " tests/pin", "tests/pin ",
    ...Array.from({ length: 33 }, (_, i) => String.fromCharCode(i === 32 ? 127 : i))
      .flatMap((control) => [`tests/a${control}b/pin`, `tests/pin${control}`]),
  ];
  const { repo, journal } = seed([...invalid, all]);
  const before = bytes(journal);
  for (const path of invalid) {
    const error = await approve([journal.runId, "T1", "--uphold", "--files", path], repo).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(`refusing --files for T1: ${path}`);
    expect(bytes(journal)).toBe(before);
  }
  await approve([journal.runId, "T1", "--uphold", "--files", all], repo);
  const granted = (approvals(journal)[0]!.data.amendment as { files: string[] }).files;
  expect(granted).toEqual([owned, all]);
  expect(approvals(journal)[0]!.data.amendment).toMatchObject({ files: [owned, all] });
  const matches = filesGlob(granted);
  expect(matches(all)).toBe(true);
  for (let i = 0; i < punctuation.length; i++) {
    const at = all.indexOf(punctuation[i]!, "tests/Az09".length);
    for (const replacement of ["", "x", punctuation[i]!.repeat(2)]) {
      const bait = all.slice(0, at) + replacement + all.slice(at + 1);
      expect(matches(bait), JSON.stringify(bait)).toBe(false);
    }
  }
  expect(matches(all + "\n")).toBe(false);
  expect(matches(sibling)).toBe(false);
});

test("test: approve with files on an uphold or a recheck leaves graph.json byte-identical and records the amendment on its approval row", async () => {
  for (const verb of ["--uphold", "--recheck"]) {
    const { repo, journal, graph } = seed();
    const before = graphBytes(repo);
    const output = await approve([journal.runId, "T1", verb, "--files", hinted], repo);
    expect(output).toContain("files will be added when the daemon admits the decision");
    expect(graphBytes(repo)).toEqual(before);
    expect(approvals(journal)).toEqual([expect.objectContaining({
      data: expect.objectContaining({ deferred: true, amendment: expect.objectContaining({ beforeFiles: [owned], files: [owned, hinted] }) }),
    })]);
    expect(rehashes(journal)).toEqual([]);
    expect(replayScopeAmendments(graph, journal.read())).toEqual(graph);
  }
});

test("test: an admitted uphold writes the granted files once, at admission and not at approval, before its worker starts", async () => {
  const { repo, journal, graph, scriptPath } = await daemonPark("run-hint-resume", true);
  const before = graphBytes(repo);
  await approve([journal.runId, "T1", "--uphold", "--files", hinted], repo);
  const approval = approvals(journal)[0]!;
  expect(graphBytes(repo)).toEqual(before);
  expect(rehashes(journal)).toEqual([]);
  writeFileSync(scriptPath, JSON.stringify({
    review: { approve: true, issues: [] },
    tasks: { T1: [{ shell: `echo repaired >> ${hinted} && ${COMMIT} repair`, result: { ok: true, summary: "fixed pin" } }] },
  }));
  const fake = new FakeAdapter(scriptPath);
  const headless = fake.headlessCommand.bind(fake);
  fake.headlessCommand = (file, model) => {
    const prompt = readFileSync(file, "utf8");
    if (!prompt.startsWith("TICKMARKR-REVIEW")) return headless(file, model);
    const resolved = [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map((m) => m[1]);
    return `printf '%s\\n' ${shq(JSON.stringify({ approve: true, issues: [], nonce: extractPromptNonce(prompt), resolved, reraised: [] }))}`;
  };
  const beforeResume = journal.read().length;
  const observations: string[][] = [];
  const summary = await runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true, approvalWindowMs: 1,
    narrate: (row) => {
      if (row.event === "graph-rehash" || row.event === "worker-launch") {
        observations.push(loadGraph(repo).tasks[0]!.files);
      }
    },
  });
  expect(observations).toEqual([[owned], [owned, hinted]]);
  expect(formatSummary(summary)).toContain(`at resume, T1: pending scope grant — ${hinted}`);
  const to = graphDefinitionHash(loadGraph(repo));
  expect(rehashes(journal)).toEqual([expect.objectContaining({
    data: expect.objectContaining({ from: graphDefinitionHash(graph), to, approval: approval.ts, source: "approval" }),
  })]);
  expect(summary.done).toEqual(["T1"]);
  const after = journal.read().slice(beforeResume);
  expect(after.filter((e) => e.event === "task-dispatch")).toHaveLength(1);
  expect(after.find((e) => e.event === "gate-result" && e.data.gate === "scope")?.data.pass).toBe(true);
  expect(loadGraph(repo).tasks[0]!.files).toEqual([owned, hinted]);
  expect(git(repo, "show", `${summary.branch}:${hinted}`)).toContain("repaired");
  expect(git(repo, "show", `${summary.branch}:${sibling}`)).toBe("sibling");
  expect(recordedGraphDefinitionHash(journal.read())).toBe(to);
  expect(foldEngagementSpec(journal.read())?.graphDefinitionHash).toBe(to);
}, 60_000);

test("test: the approve help line for the files option states that it widens a scope-request park and grants the hinted paths of a park released with uphold or recheck, so help naming only the scope-request park fails", () => {
  const line = commandHelp("approve").split("\n").find((line) => line.startsWith("  --files "))!;
  expect(line).toMatch(/Widen a scope-request park/);
  expect(line).toMatch(/grant exact recorded repair hint paths/);
  expect(line).toContain("--uphold or --recheck");
});

test("hinted grants retain scope-request surface, task budget and sibling conflict checks", async () => {
  for (const flags of [["--uphold"], ["--recheck"]]) {
    for (const [files, acceptance, refusal] of [
      [Array.from({ length: 6 }, (_, i) => `src/owned${i}.ts`), ["a", "b", "c", "d"], /surface of 28/],
      [Array.from({ length: 8 }, (_, i) => `src/owned${i}.ts`), ["a"], /9 files\[\] patterns/],
    ] as const) {
      const { repo, journal } = seed([hinted], "gate-fail", [...files], [...acceptance]);
      const before = bytes(journal);
      await expect(approve([journal.runId, "T1", ...flags, "--files", hinted], repo)).rejects.toThrow(refusal);
      expect(bytes(journal)).toBe(before);
    }
    const { repo, journal } = seed();
    // Bind the journal to a graph with an unmerged sibling that owns the requested file.
    const siblingFixture = setupRepo([T("T1", { files: [owned] }), T("T2", { files: [hinted] })], { tasks: {} });
    const conflictGraph = loadGraph(siblingFixture.repo);
    saveGraph(repo, conflictGraph);
    const rows = journal.read();
    rows[0]!.data.graphDefinitionHash = graphDefinitionHash(conflictGraph);
    writeFileSync(join(journal.dir, "journal.jsonl"), rows.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const before = bytes(journal);
    await expect(approve([journal.runId, "T1", ...flags, "--files", hinted], repo)).rejects.toThrow(/overlap|share|conflict/i);
    expect(bytes(journal)).toBe(before);
    expect(loadGraph(repo).tasks[0]!.files).toEqual([owned]);
  }
});

test("row 411: a repair hint grant naming a recorded hint path that holds a closing brace is granted as at the base", async () => {
  // Control (D-2187 add.148): the two-reader count is never applied to hint grants; they keep the comma split.
  const braced = "tests/a}.test.ts";
  const { repo, journal } = seed([braced]);
  await approve([journal.runId, "T1", "--uphold", "--files", braced], repo);
  expect(approvals(journal).at(-1)!.data).toMatchObject({ amendment: { files: [owned, braced] } });
  expect(loadGraph(repo).tasks[0]!.files).toEqual([owned]);
});

test("test: an admitted recheck writes the granted files once, at admission and not at approval, before its first gate starts", async () => {
  const { repo, fake, journal } = await daemonPark("run-hint-recheck", true);
  const before = graphBytes(repo);
  await approve([journal.runId, "T1", "--recheck", "--files", hinted], repo);
  expect(graphBytes(repo)).toEqual(before);
  expect(rehashes(journal)).toEqual([]);
  const observations: Array<[string, string[]]> = [];
  await runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true, approvalWindowMs: 1,
    narrate: (row) => {
      if (row.event === "graph-rehash" || row.event === "phase-start" && row.data.phase === "gates") {
        observations.push([row.event, loadGraph(repo).tasks[0]!.files]);
      }
    },
  });
  expect(observations.slice(0, 2)).toEqual([["graph-rehash", [owned]], ["phase-start", [owned, hinted]]]);
  expect(rehashes(journal)).toHaveLength(1);
}, 60_000);

test("test: a decision refused before admission never writes graph.json or a graph-rehash row, and one refused after it restores both once", async () => {
  const { repo, journal, fake } = await daemonPark("run-hint-refusal");
  const before = graphBytes(repo);
  const inode = statSync(join(repo, ".tickmarkr", "graph.json")).ino;
  await approve([journal.runId, "T1", "--uphold", "--files", hinted], repo);
  fake.channels = () => [];
  const resume = () => runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true, approvalWindowMs: 1 });
  expect((await resume()).human).toEqual(["T1"]);
  expect(graphBytes(repo)).toEqual(before);
  expect(statSync(join(repo, ".tickmarkr", "graph.json")).ino).toBe(inode);
  expect(rehashes(journal)).toEqual([]);
  expect(journal.read().filter((row) => row.event === "approval-refused")).toHaveLength(1);

  const admitted = seed();
  await approve([admitted.journal.runId, "T1", "--uphold", "--files", hinted], admitted.repo);
  const approval = pendingScopeGrants(admitted.journal.read())[0]!;
  const widened = admitScopeGrant(admitted.graph, admitted.journal, approval)!;
  saveGraph(admitted.repo, widened);
  admitted.journal.append("task-dispatch", "T1", { assignment, attempt: 1 });
  admitted.journal.append("worker-launch", "T1", { attempt: 1 });
  admitted.journal.append("capacity-requeue", "T1", { assignment, attempt: 1 });
  admitted.journal.append("approval-refused", "T1", { lines: [physicalLine([approval], 0)] });
  expect(publishResumePlan(admitted.repo, admitted.journal)).toEqual(admitted.graph);
  expect(rehashes(admitted.journal).map((row) => row.data)).toMatchObject([
    { from: graphDefinitionHash(admitted.graph), to: graphDefinitionHash(widened) },
    { from: graphDefinitionHash(widened), to: graphDefinitionHash(admitted.graph), source: "scope-refusal" },
  ]);
  // The compensation itself is journal-first as well.
  saveGraph(admitted.repo, widened);
  expect(publishResumePlan(admitted.repo, admitted.journal)).toEqual(admitted.graph);
  expect(rehashes(admitted.journal)).toHaveLength(2);
  admitted.journal.append("gate-result", "T1", { gate: "review", pass: false, details: "new red" });
  admitted.journal.append("task-human", "T1", { kind: "gate-fail", repairHint: [sibling] });
  const edited = planResumeGraph(widened, admitted.journal, admitted.journal.read(), false);
  expect(edited).toMatchObject({ graph: widened, rows: [], comparison: { comparable: false } });
  await approve([admitted.journal.runId, "T1", "--uphold", "--files", sibling], admitted.repo);
  const next = pendingScopeGrants(admitted.journal.read())[0]!;
  const projected = admitScopeGrant(admitted.graph, admitted.journal, next)!;
  expect(publishResumePlan(admitted.repo, admitted.journal)).toEqual(projected);
  expect(projected.tasks[0]!.files).toEqual([owned, sibling]);
  expect(rehashes(admitted.journal)).toHaveLength(3);
}, 60_000);

test.each([
  { refusal: "no-route", verb: "--uphold", reason: /route|channel/i },
  { refusal: "missing-worktree", verb: "--recheck", reason: /task worktree is missing/ },
  { refusal: "stale-uphold", verb: "--uphold", reason: /decision binding changed/ },
  { refusal: "stale-recheck", verb: "--recheck", reason: /decision binding changed/ },
])("a $refusal refusal parks the admitted definition and keeps that park on graph release", async ({ refusal, verb, reason }) => {
  const runId = `run-park-definition-${refusal}`;
  const { repo, journal, fake } = await daemonPark(runId, true);
  const parkedGraph = loadGraph(repo);
  const before = graphBytes(repo);
  const priorPark = journal.read().filter((row) => row.event === "task-human").at(-1)!;
  const channels = fake.channels.bind(fake);
  const taskBranch = `tickmarkr/${runId}--T1`;
  const wt = worktreePath(repo, taskBranch);
  if (refusal === "missing-worktree") {
    // Model a vanished checkout and branch with no cleanup receipt to recover.
    if (existsSync(wt)) git(repo, "worktree", "remove", "--force", wt);
    git(repo, "update-ref", "-d", `refs/heads/${taskBranch}`);
    const log = bytes(journal).trimEnd().split("\n");
    writeFileSync(join(journal.dir, "journal.jsonl"),
      log.filter((line) => JSON.parse(line).event !== "worktree-removed").join("\n") + "\n");
  }
  await approve([runId, "T1", verb, "--files", hinted], repo);
  if (refusal === "no-route") fake.channels = () => [];
  const admission = refusal.startsWith("stale-") ? vi.spyOn(journalModule, "admitScopeGrant").mockImplementation((graph, active, grant) => {
    active.append("task-human", "T1", { ...priorPark.data, reason: "another park superseded the decision" });
    return admitAtBoundary(graph, active, grant);
  }) : undefined;
  const resume = (graphChanged = false) => runDaemon(repo, { adapters: [fake], runId, resume: true, graphChanged, approvalWindowMs: 1 });
  try {
    expect((await resume()).human).toEqual(["T1"]);
    if (admission) expect(admission).toHaveBeenCalledTimes(1);
  } finally {
    admission?.mockRestore();
    fake.channels = channels;
  }

  const park = journal.read().filter((row) => row.event === "task-human").at(-1)!;
  expect(park.data.reason).toMatch(reason);
  expect(graphBytes(repo)).toEqual(before);
  expect(rehashes(journal)).toEqual([]);
  expect.soft(park.data.definition).toEqual(priorPark.data.definition);
  if (refusal !== "missing-worktree") expect.soft(park.data.repairHint).toEqual([hinted]);

  // A spec-only release changes the engagement hash while leaving T1's definition intact.
  saveGraph(repo, { ...parkedGraph, spec: { ...parkedGraph.spec, hash: "next-spec" } });
  expect((await resume(true)).human).toEqual(["T1"]);
  const events = journal.read();
  expect(events.filter((row) => row.event === "task-approved" && row.data.via === "resume")).toEqual([]);
  expect(events.findLast((row) => row.event === "graph-change-park-kept")?.data.reason).toContain("definition unchanged");
}, 60_000);

test("test: whether a restart falls before or during admission or two grants are admitted in either order the run ends with one projected graph and an unbroken hash chain and one graph-rehash row for each grant", async () => {
  for (const order of [["T1", "T2"], ["T2", "T1"]]) {
    const { repo } = setupRepo([T("T1", { files: [owned] }), T("T2", { files: ["src/two.ts"] })], { tasks: {} });
    const graph = loadGraph(repo);
    const journal = Journal.create(repo, "run-two-pending-grants");
    journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(graph) });
    for (const id of ["T1", "T2"]) {
      journal.append("gate-result", id, { gate: "review", pass: false, details: "blocking bug" });
      journal.append("task-human", id, { kind: "gate-fail", repairHint: [`tests/${id}.test.ts`, hinted] });
    }
    await approve([journal.runId, "T1", "--uphold", "--files", `tests/T1.test.ts,${hinted}`], repo);
    await expect(approve([journal.runId, "T2", "--uphold", "--files", hinted], repo)).rejects.toThrow(/overlap|share|conflict/i);
    await approve([journal.runId, "T2", "--recheck", "--files", "tests/T2.test.ts"], repo);

    // Resume before either admission, then after each synced audit with its file write missing.
    expect(publishResumePlan(repo, journal)).toEqual(graph);
    const hashes = [graphDefinitionHash(graph)];
    for (const id of order) {
      const approval = pendingScopeGrants(journal.read()).find((row) => row.taskId === id)!;
      const projected = admitScopeGrant(loadGraph(repo), journal, approval)!;
      expect(publishResumePlan(repo, journal)).toEqual(projected);
      hashes.push(graphDefinitionHash(projected));
    }
    expect(pendingScopeGrants(journal.read())).toEqual([]);
    expect(recordedGraphDefinitionHash(journal.read())).toBe(hashes[2]);
    expect(rehashes(journal).map((row) => row.data)).toMatchObject(order.map((_, index) => ({
      from: hashes[index], to: hashes[index + 1],
    })));
    expect(loadGraph(repo).tasks.map((task) => task.files)).toEqual([[owned, "tests/T1.test.ts", hinted], ["src/two.ts", "tests/T2.test.ts"]]);
  }

  const { repo, journal, graph } = seed();
  await approve([journal.runId, "T1", "--uphold", "--files", hinted], repo);
  const { rows, audit, write } = legacyApproval(journal);
  write(rows);
  expect(effectiveEvents(journal.read()).filter((row) => row.event === "task-approved")).toEqual([]);
  expect(publishResumePlan(repo, journal)).toEqual(graph);
  write([...rows, audit]);
  // Older engines may have finished the graph write, or crashed after the adjacent rows.
  expect(replayScopeAmendments(graph, journal.read()).tasks[0]!.files).toEqual([owned, hinted]);
  expect(publishResumePlan(repo, journal).tasks[0]!.files).toEqual([owned, hinted]);
  expect(rehashes(journal)).toHaveLength(1);

  const interrupted = await daemonPark("run-admission-interrupted", true);
  const originalBytes = graphBytes(interrupted.repo);
  await approve([interrupted.journal.runId, "T1", "--recheck", "--files", hinted], interrupted.repo);
  const resume = () => runDaemon(interrupted.repo, { adapters: [interrupted.fake], runId: interrupted.journal.runId,
    resume: true, approvalWindowMs: 1 });
  const append = Journal.prototype.append;
  const cut = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: Parameters<Journal["append"]>) {
    const result = append.apply(this, args);
    if (args[0] === "graph-rehash" && args[2]?.admissionLine !== undefined) throw new Error("interrupted after admission audit");
    return result;
  });
  try { await expect(resume()).rejects.toThrow("interrupted after admission audit"); }
  finally { cut.mockRestore(); }
  expect(graphBytes(interrupted.repo)).toEqual(originalBytes);
  expect(rehashes(interrupted.journal)).toHaveLength(1);
  await resume();
  expect(loadGraph(interrupted.repo).tasks[0]!.files).toEqual([owned, hinted]);
  expect(rehashes(interrupted.journal)).toHaveLength(1);
  expect(recordedGraphDefinitionHash(interrupted.journal.read())).toBe(graphDefinitionHash(loadGraph(interrupted.repo)));
}, 60_000);

test("a refused legacy grant keeps the backlink used by a sibling admission", async () => {
  const { repo } = setupRepo([T("T1", { files: [owned] }), T("T2", { files: ["src/two.ts"] })], { tasks: {} });
  const graph = loadGraph(repo);
  const journal = Journal.create(repo, "run-legacy-backlink");
  journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(graph) });
  journal.append("gate-result", "T1", { gate: "review", pass: false, details: "blocking bug" });
  journal.append("task-human", "T1", { kind: "gate-fail", repairHint: [hinted] });
  await approve([journal.runId, "T1", "--uphold", "--files", hinted], repo);
  const legacy = legacyApproval(journal);
  legacy.write([...legacy.rows, legacy.audit]);
  const before = publishResumePlan(repo, journal);
  const old = approvals(journal)[0]!;

  journal.append("gate-result", "T2", { gate: "review", pass: false, details: "blocking bug" });
  journal.append("task-human", "T2", { kind: "gate-fail", repairHint: [sibling] });
  await approve([journal.runId, "T2", "--uphold", "--files", sibling], repo);
  expect(admitScopeGrant(before, journal, pendingScopeGrants(journal.read())[0]!)).toBeDefined();
  // The sibling audit synced, and then the legacy grant was refused while its
  // successor's graph write was still owed.
  journal.append("approval-refused", "T1", { lines: [physicalLine([old], 0)] });
  const restored = publishResumePlan(repo, journal);
  expect(restored.tasks.map((task) => task.files)).toEqual([[owned], ["src/two.ts", sibling]]);
  expect(recordedGraphDefinitionHash(journal.read())).toBe(graphDefinitionHash(restored));
  expect(rehashes(journal)).toHaveLength(2);
});

test("test: plan and status name a pending grant without reporting a graph mismatch", async () => {
  const { repo, journal } = seed();
  await approve([journal.runId, "T1", "--recheck", "--files", hinted], repo);
  for (const output of [await plan([], repo, []), await status([journal.runId], repo), await status([journal.runId, "--oneline"], repo)]) {
    expect(output).toContain("T1: pending scope grant");
    expect(output).toContain(hinted);
    expect(output).not.toMatch(/graph mismatch|graph not comparable/i);
  }
  const snapshot = JSON.parse(await status([journal.runId, "--json"], repo));
  expect(snapshot.tasks[0]).toMatchObject({ id: "T1", now: { phase: "pending scope grant" } });
});
