import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { approve } from "../../../src/cli/commands/approve.js";
import { dispatch } from "../../../src/cli/index.js";
import type { AcceptanceItem } from "../../../src/graph/schema.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { Journal } from "../../../src/run/journal.js";
import { COMMIT, makeRepo, setupRepo, T } from "../../helpers/tmprepo.js";

const runId = "run-cap-gate";
const cli = (repo: string, ...flags: string[]) =>
  dispatch("approve", [runId, "T1", ...flags], { approve: argv => approve(argv, repo) });
const journalBytes = (journal: Journal) => readFileSync(join(journal.dir, "journal.jsonl"), "utf8");

async function capBattery(files: string[], acceptance: AcceptanceItem[]) {
  const { repo, fake } = setupRepo([T("T1", { files, acceptance })], {
    tasks: { T1: [{
      shell: `echo work > work.txt && printf '%03000d\\n' 0 > large.txt && ${COMMIT} work`,
      result: { ok: true, summary: "committed work" },
    }] },
    review: { approve: false, findings: [{ severity: "material", note: "work.txt is missing the requested change" }] },
  }, "gates: { diffCap: 500 }\nscope: { allowDeviations: [large.txt] }\nvisibility: { llm: pane }\n");
  await runDaemon(repo, { runId, adapters: [fake], approvalWindowMs: 1 });
  const journal = Journal.open(repo, runId);
  const rows = journal.read().filter(row => row.taskId === "T1");
  return {
    repo, journal,
    park: rows.findLast(row => row.event === "task-human")?.data,
    reds: rows.filter(row => row.event === "gate-result" && row.data.pass === false).map(row => row.data),
  };
}

test("a diff cap park records the review gate its typed cap result names and the approve refusal prints that gate", async () => {
  // The deterministic acceptance check fails before it needs the diff. Only review trips the cap.
  const { repo, journal, park, reds } = await capBattery(["work.txt", "large.txt"], [{ oracle: "command", command: "false" }]);
  expect(reds.map(row => row.gate)).toEqual(["acceptance", "review"]);
  expect(reds[1]!.details).toContain("diff exceeds verifiable cap");
  expect(park).toMatchObject({ kind: "diff-cap", failedGate: "review" });
  const before = journalBytes(journal);
  for (const flags of [[], ["--uphold"], ["--waive"]]) {
    expect(await cli(repo, ...flags)).toMatchObject({ code: 1, out: expect.stringContaining("failed gate review") });
  }
  expect(journalBytes(journal)).toBe(before);
});

test("an acceptance cap trip beside another red records acceptance as the failed gate", async () => {
  // Acceptance measures the whole diff. Review sees only work.txt and delivers an ordinary red after it.
  const { repo, journal, park, reds } = await capBattery(["work.txt"], ["complete the change"]);
  expect(reds.map(row => row.gate)).toEqual(["acceptance", "review"]);
  expect(reds[0]!.details).toContain("diff exceeds verifiable cap");
  expect(reds[1]!.details).toContain("missing the requested change");
  expect(park).toMatchObject({ kind: "diff-cap", failedGate: "acceptance" });
  const accepted = await cli(repo, "--recheck", "--gate", "acceptance", "--on-red", "repair");
  expect(accepted.code).toBe(0);
  expect(accepted.out).toContain("failed gate acceptance");
  expect(accepted.out.split("\n")).toContain("The daemon decides whether to fund a requested repair after the battery finishes.");
  expect(journal.read().at(-1)).toMatchObject({ event: "task-approved", data: { release: "recheck", onRed: "repair", failedGate: "acceptance" } });
});

test("approve with on red and no recheck refuses and appends nothing", async () => {
  const repo = makeRepo();
  const journal = Journal.create(repo, runId);
  journal.append("task-human", "T1", { kind: "stall", reapFailure: "unreadable census" });
  const before = journalBytes(journal);
  expect(await cli(repo, "--on-red", "repair")).toMatchObject({ code: 1, out: expect.stringContaining("--on-red applies only to --recheck") });
  expect(journalBytes(journal)).toBe(before);
  expect((await cli(repo, "--recheck", "--on-red", "repair")).code).toBe(0);
  expect(journal.read().at(-1)?.data.onRed).toBe("repair");
});

test("approve with a stale park token still refuses and appends nothing", async () => {
  const repo = makeRepo();
  const journal = Journal.create(repo, runId);
  journal.append("task-human", "T1", { kind: "diff-cap", failedGate: "review" });
  const stale = `1@${journal.read()[0]!.ts}`;
  journal.append("task-human", "T1", { kind: "diff-cap", failedGate: "review" });
  const before = journalBytes(journal);
  expect(await cli(repo, "--recheck", "--on-red", "repair", "--park", stale)).toMatchObject({
    code: 1, out: expect.stringContaining(`refusing stale decision for T1: bound to park ${stale}`),
  });
  expect(journalBytes(journal)).toBe(before);
});
