import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { approve } from "../../src/cli/commands/approve.js";
import { SURFACE_CONTRACT_EXCEPTIONS } from "../../src/compile/collateral.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { applyScopeAmendments, bindingToken, effectiveDecisions, journaledFailureBrief, Journal, parseBindingToken, pendingApprovalActions } from "../../src/run/journal.js";
import { setupRepo, T } from "../helpers/tmprepo.js";

const criteria = (n: number) => Array.from({ length: n }, (_, i) => `criterion ${i + 1}`);
const patterns = (n: number) => Array.from({ length: n }, (_, i) => `src/owned-${i + 1}.ts`);

// A valid scope-request park: graph identity matches and the lone task is trivially separable, so
// only the bound check can refuse.
function parked(id: string, acceptance: string[], files: string[], request: string) {
  const { repo } = setupRepo([T(id, { acceptance, files })], { tasks: {} });
  const hash = graphDefinitionHash(loadGraph(repo));
  const journal = Journal.create(repo, `run-approve-surface-${id}`);
  journal.append("run-start", undefined, { graphDefinitionHash: hash });
  journal.append("task-human", id, { kind: "scope-request", paths: [request], graphDefinitionHash: hash });
  const journalPath = join(journal.dir, "journal.jsonl");
  return { repo, journal, before: readFileSync(journalPath, "utf8"), journalPath };
}

const approvals = (journal: Journal) => journal.read().filter((e) => e.event === "task-approved");

test("test: an approve files grant lifting a four criterion task from six files patterns to seven is refused naming the surface of twenty eight beside the split remedy before any approval row is journaled, so an over bound grant that appends authority first fails", async () => {
  const { repo, journal, before, journalPath } = parked("T1", criteria(4), patterns(6), "needed.txt");
  const graphBefore = readFileSync(join(repo, ".tickmarkr", "graph.json"), "utf8");

  const refusal = approve([journal.runId, "T1", "--files", "needed.txt"], repo);
  await expect(refusal).rejects.toThrow(/surface of 28 \(4 criteria × 7 files\[\] patterns\), above the 24 bound/);
  await expect(approve([journal.runId, "T1", "--files", "needed.txt"], repo))
    .rejects.toThrow(/close the run, split the task.*recompile.*resume run-approve-surface-T1 --graph-changed/s);

  expect(approvals(journal)).toHaveLength(0);
  expect(readFileSync(journalPath, "utf8")).toBe(before);
  expect(readFileSync(join(repo, ".tickmarkr", "graph.json"), "utf8")).toBe(graphBefore);
  expect(journal.replayStatuses().get("T1")).toBe("human");
});

test("test: a grant whose amended task equals the first recorded compile exception in id criteria count plus all seven paths is refused like any other over bound grant, so a live grant borrowing a historical compile exception fails", async () => {
  const ex = SURFACE_CONTRACT_EXCEPTIONS[0]!;
  expect(ex.files).toHaveLength(7);
  const { repo, journal, before, journalPath } = parked(ex.id, criteria(ex.acceptance), ex.files.slice(0, 6), ex.files[6]!);

  await expect(approve([journal.runId, ex.id, "--files", ex.files[6]!], repo))
    .rejects.toThrow(/surface of 28 .*above the 24 bound/);

  expect(approvals(journal)).toHaveLength(0);
  expect(readFileSync(journalPath, "utf8")).toBe(before);
});

test("test: a grant lifting a two criterion task from eight files patterns to nine is refused naming the pattern limit, so a surface only check that admits nine patterns fails", async () => {
  const { repo, journal, before, journalPath } = parked("T1", criteria(2), patterns(8), "needed.txt");

  await expect(approve([journal.runId, "T1", "--files", "needed.txt"], repo))
    .rejects.toThrow(/T1 declares 9 files\[\] patterns \(max 8\)/);

  expect(approvals(journal)).toHaveLength(0);
  expect(readFileSync(journalPath, "utf8")).toBe(before);
});

test("test: the same grant lifting a four criterion task from five files patterns to six is journaled as a scope request approval carrying the amended files, so a bound check that refuses a lawful amendment fails", async () => {
  const { repo, journal } = parked("T1", criteria(4), patterns(5), "needed.txt");

  await approve([journal.runId, "T1", "--files", "needed.txt", "--by", "operator"], repo);

  const rows = approvals(journal);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    taskId: "T1",
    data: { by: "operator", release: "scope-request", amendment: { beforeFiles: patterns(5), files: [...patterns(5), "needed.txt"] } },
  });
});

// OBS-1083: the scope-request path parses --review-rounds with every other release path and must write it.
test("test: approve files with review rounds journals the scope request approval carrying that review round ceiling, so a grant that parses the flag and drops it fails", async () => {
  const { repo, journal } = parked("T1", criteria(4), patterns(5), "needed.txt");

  await approve([journal.runId, "T1", "--files", "needed.txt", "--review-rounds", "2", "--by", "operator"], repo);

  const rows = approvals(journal);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.data).toMatchObject({ release: "scope-request", reviewRoundCeiling: 2 });
});

test("test: approve files with a non positive review rounds value is refused before any row is appended exactly as the waive path refuses it, so a grant that appends then errors fails", async () => {
  const { repo, journal, before, journalPath } = parked("T1", criteria(4), patterns(5), "needed.txt");

  for (const value of ["0", "-1"]) {
    await expect(approve([journal.runId, "T1", "--files", "needed.txt", "--review-rounds", value], repo))
      .rejects.toThrow(/--review-rounds must be a positive integer/);
    await expect(approve([journal.runId, "T1", "--waive", "--review-rounds", value], repo))
      .rejects.toThrow(/--review-rounds must be a positive integer/);
  }
  expect(approvals(journal)).toHaveLength(0);
  expect(readFileSync(journalPath, "utf8")).toBe(before);
});

test("test: production approve refuses missing reason using an actionable CLI error naming approve --reason; stale park binding or over-budget files expansion also refuses; a bound reason-only refusal legally redispatches within the existing scope", async () => {
  // Four criteria × six patterns sits AT the 24 bound: any expansion is over budget, the refusal is not.
  const { repo, journal, before, journalPath } = parked("T1", criteria(4), patterns(6), "needed.txt");
  const graphPath = join(repo, ".tickmarkr", "graph.json");
  const graphBefore = readFileSync(graphPath, "utf8");
  const { events, lines } = journal.readSourced();
  const at = (event: string) => events.findIndex((e) => e.event === event);
  const parkToken = bindingToken({ line: lines[at("task-human")]!, ts: events[at("task-human")]!.ts });
  const staleToken = bindingToken({ line: lines[at("run-start")]!, ts: events[at("run-start")]!.ts });
  const reason = "D-1: needed.txt is out of bounds; repair inside the declared files";

  for (const argv of [[], ["--reason", "   "], ["--park", parkToken]]) {
    await expect(approve([journal.runId, "T1", ...argv], repo))
      .rejects.toThrow(`scope-request for T1 requires --files <glob,…> to widen files[], or \`tickmarkr approve ${journal.runId} T1 --reason <text>\``);
  }
  await expect(approve([journal.runId, "T1", "--park", staleToken, "--reason", reason], repo)).rejects.toThrow(/refusing stale decision for T1/);
  await expect(approve([journal.runId, "T1", "--park", parkToken, "--files", "needed.txt", "--reason", reason], repo))
    .rejects.toThrow(/surface of 28 .*above the 24 bound/);
  expect(readFileSync(journalPath, "utf8")).toBe(before);

  expect(await approve([journal.runId, "T1", "--park", parkToken, "--reason", reason, "--by", "operator"], repo))
    .toMatch(/^approval disposition dispatch: .*scope expansion refused, files\[\] unchanged/);
  const rows = approvals(journal);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.data).toEqual({ by: "operator", reason, via: "cli", park: parseBindingToken(parkToken) });
  const after = journal.read();
  expect(effectiveDecisions(after).size).toBe(1);
  expect(journal.replayStatuses().get("T1")).toBe("pending");
  expect(pendingApprovalActions(after).get("T1")).toMatchObject({ authority: "worker", release: "plain" });
  expect(journaledFailureBrief(after, "T1")).toEqual([`approval: ${reason}`]);
  expect(applyScopeAmendments(loadGraph(repo), journal).tasks[0]!.files).toEqual(patterns(6));
  expect(readFileSync(graphPath, "utf8")).toBe(graphBefore);
});

test("an over-budget literal in the same directory offers the precise spec fold without granting it", async () => {
  const { repo, journal, before, journalPath } = parked("T1", criteria(5), patterns(4), "src/new.ts");
  await expect(approve([journal.runId, "T1", "--files", "src/new.ts"], repo))
    .rejects.toThrow(/surface of 25 .*above the 24 bound.*spec.*src\/\{owned-1\.ts,new\.ts\}.*recompile/s);
  expect(readFileSync(journalPath, "utf8")).toBe(before);
  await expect(approve([journal.runId, "T1", "--files", "src/*.ts"], repo))
    .rejects.not.toThrow(/fold .*src\//);
});
