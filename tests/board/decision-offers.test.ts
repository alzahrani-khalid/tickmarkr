import { appendFileSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readRunBoard } from "../../src/board/read.js";
import { approve } from "../../src/cli/commands/approve.js";
import { decisionEventsFromJournal } from "../../src/cli/commands/status.js";
import { dispatch } from "../../src/cli/index.js";
import { Journal } from "../../src/run/journal.js";
import { setupRepo, T } from "../helpers/tmprepo.js";

type Case = { kind: string; gate?: string; proof?: boolean; reason?: string; reapFailure?: string; verbs: string[] };
const parks: Case[] = [
  { kind: "human-gate", verbs: ["approve"] }, { kind: "attempt-cap", verbs: ["approve"] },
  { kind: "infra", verbs: ["approve", "recheck"] }, { kind: "stall", reapFailure: "unknown", verbs: ["approve", "recheck"] },
  { kind: "gate-fail", gate: "review", verbs: ["waive", "uphold", "recheck"] },
  { kind: "gate-fail", gate: "test", verbs: ["waive", "recheck"] }, { kind: "diff-cap", verbs: ["recheck"] },
  { kind: "authoring", gate: "lint", verbs: ["approve", "recheck"] },
  { kind: "infra", gate: "review", proof: false, verbs: ["approve", "recheck"] },
  { kind: "infra", gate: "review", proof: true, verbs: ["approve", "waive", "recheck"] },
];
function fixture({ kind, reason = "needs a decision", gate, reapFailure, proof }: Case, untimed = false) {
  const { repo } = setupRepo([T("T1")], { tasks: {} });
  const j = Journal.create(repo, "run-sample");
  copyFileSync(join(repo, ".tickmarkr", "graph.json"), join(j.dir, "graph.json"));
  j.append("run-start", undefined, { runId: j.runId });
  j.append("task-dispatch", "T1", { attempt: 0 });
  const subject = { commit: "candidate", attempt: 0 };
  if (proof !== undefined) {
    for (const name of ["build", "lint", "scope", "evidence", "acceptance"]) j.append("gate-result", "T1", { ...subject, gate: name, pass: true });
    if (proof) j.append("gate-result", "T1", { ...subject, gate: "test", pass: true,
      evidenceReceipt: { invocationId: "test-a", subject: { gate: "test" }, termination: { kind: "exit", code: 0 } } });
  }
  if (gate) j.append("gate-result", "T1", { ...subject, gate, ...(proof === undefined && { pass: false }), details: "review this",
    ...(proof !== undefined && { skipped: true, infra: true, noVerdict: true }) });
  const path = join(j.dir, "journal.jsonl");
  appendFileSync(path, "\n"); // count blank physical lines in the park binding
  j.append("task-human", "T1", { kind, reason, reapFailure });
  if (untimed) {
    const rows = readFileSync(path, "utf8").trimEnd().split("\n");
    const last = JSON.parse(rows.pop()!);
    delete last.ts;
    writeFileSync(path, [...rows, JSON.stringify(last), ""].join("\n"));
  }
  const board = readRunBoard(repo, [], [], Date.now() / 1000);
  if ("empty" in board) throw Error(board.empty);
  const status = decisionEventsFromJournal(j.read(), j.runId).findLast(e => e.type === "human-decision-required");
  expect(board.needsYou).toHaveLength(1);
  return { need: board.needsYou[0]!, status, repo, j };
}

test("the board offers the commands that status builds for the same park in the same order", () => {
  for (const park of parks) {
    const { need, status } = fixture(park);
    expect(need.offers?.map(o => o.verb), park.kind).toEqual(park.verbs);
    expect(need.noDecision).toBeUndefined();
    expect(status).toMatchObject({ decisionCommands: need.offers, noDecision: null });
  }
});

test("a park without a lawful verb offers no command and gives the reason that status gives", () => {
  for (const kind of ["scope-request", "human-gate", "gate-fail", "untimed"]) {
    const { need, status } = fixture({ kind, reason: "old — tombstone", verbs: [] }, kind === "untimed");
    expect(need.noDecision).toBeTruthy();
    expect(need.offers).toEqual([]);
    expect(need.cmd).toBe("tickmarkr status run-sample");
    expect(status).toMatchObject({ decisionCommands: [], noDecision: need.noDecision });
  }
});

test("every command the board offers for a synthetic park of each kind exits zero and records one approval", async () => {
  for (const park of parks) for (const verb of park.verbs) {
    const { need, repo, j } = fixture(park);
    const command = need.offers!.find(o => o.verb === verb)!.command;
    const [cli, subcommand, ...args] = command.split(" ");
    expect([cli, subcommand]).toEqual(["tickmarkr", "approve"]);
    const result = await dispatch(subcommand, args, { approve: argv => approve(argv, repo) });
    expect(result.code, `${park.kind} ${command}: ${result.out}`).toBe(0);
    expect(j.read().filter(e => e.event === "task-approved")).toHaveLength(1);
  }
}, 90_000);

test("the single command kept for an older pane is accepted for every park kind and is never a waiver", async () => {
  for (const park of parks) {
    const { need, repo, j } = fixture(park);
    expect(need.cmd).toBe(need.offers!.find(o => o.verb === (park.verbs.includes("approve") ? "approve" : "recheck"))!.command);
    expect(need.cmd).not.toContain("--waive");
    await approve(need.cmd.split(" ").slice(2), repo);
    expect(j.read().filter(e => e.event === "task-approved")).toHaveLength(1);
  }
}, 60_000);
