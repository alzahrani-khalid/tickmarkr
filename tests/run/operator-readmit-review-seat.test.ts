// Queue row 626: the existing channel-readmit row clears only its named seat's earlier review strikes.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { shq, type BillingChannel } from "../../src/adapters/types.js";
import { approve } from "../../src/cli/commands/approve.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import type { Slot } from "../../src/drivers/types.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import { replayedReviewerDemotions, replayedReviewNoVerdicts, runDaemon } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { retiredSeats } from "../../src/run/seat-readmit.js";
import { authedModels, COMMIT, makeRepo, setupRepo, T } from "../helpers/tmprepo.js";

const seat = "seat-a:seat-a";
const other = "seat-b:seat-b";
const runId = "run-operator-readmit";

function strike(journal: Journal, reviewer: string, cause = "silent") {
  journal.append("review-no-verdict", undefined, { reviewer, cause, noVerdict: true });
}

class Reviewer extends FakeAdapter {
  override id = "seat-a";
  override vendor = "seat-a";

  override async probe() {
    return { installed: true, authed: true, version: "fake", models: [this.id], modelAuth: authedModels([this.id]) };
  }

  override channels(): BillingChannel[] {
    return [{ adapter: this.id, model: this.id, vendor: this.vendor, channel: "api", tier: "frontier" }];
  }

  override headlessCommand(file: string) {
    const nonce = extractPromptNonce(readFileSync(file, "utf8"));
    return `printf '%s' ${shq(JSON.stringify({ nonce, approve: true, resolved: [], reraised: [], findings: [] }))}`;
  }
}

class ReviewDriver extends SubprocessDriver {
  refuseReview = true;

  override async run(slot: Slot, command: string) {
    if (this.refuseReview && slot.name.startsWith("tickmarkr:review:")) throw new Error("pane create refused");
    return super.run(slot, command);
  }
}

test("a resume readmitting a review seat the no-verdict strikes retired gives that live seat a fresh review in the resumed session", async () => {
  const { repo, fake, scriptPath } = setupRepo([T("T1")], {
    tasks: { T1: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] },
  }, `gates:\n  test: 'test -e .git'\nreview: { required: true, prefer: [seat-a], timeoutMs: 5000 }
visibility: { llm: pane }
routing: { deny: { workers: { adapters: [seat-a] } } }
`);
  const config = join(repo, ".tickmarkr", "config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("judge: { adapter: fake, model: fake-1 }", "judge: { adapter: fake, model: fake-2 }"));
  const driver = new ReviewDriver();
  const options = { runId, adapters: [fake, new Reviewer(scriptPath)], driver, reviewMedians: false };
  expect((await runDaemon(repo, options)).human).toEqual(["T1"]);

  const journal = Journal.open(repo, runId);
  expect(journal.read().find((row) => row.event === "run-start")?.data.commands).toMatchObject({ test: "test -e .git" });
  strike(journal, seat);
  strike(journal, seat);
  expect(retiredSeats(replayedReviewNoVerdicts(journal.read()))).toContain(seat);
  journal.append("channel-exclusion", undefined, { channel: seat });
  await approve([runId, "T1", "--recheck", "--by", "op"], repo);

  driver.refuseReview = false;
  const seatProbes = { endpoint: vi.fn(async () => undefined), model: vi.fn(async () => false) };
  const firstResumeRow = journal.read().length;
  const resumed = await runDaemon(repo, { ...options, resume: true, readmit: [seat], seatProbes });
  expect(resumed.done).toEqual(["T1"]);
  expect(seatProbes.endpoint).not.toHaveBeenCalled();
  expect(seatProbes.model).not.toHaveBeenCalled();
  const rows = journal.read().slice(firstResumeRow);
  // Queue row 626: the daemon seeds the live tally after writing the resume's channel-readmit row.
  expect(rows.filter((row) => row.event === "channel-readmit").map((row) => row.data)).toEqual([{ channel: seat }]);
  expect(rows.some((row) => row.event === "review-seat-readmit")).toBe(false);
  expect(rows.find((row) => row.event === "run-resume")?.data.excludedChannels).toBeUndefined();
  const readmitAt = rows.findIndex((row) => row.event === "channel-readmit" && row.data.channel === seat);
  const verdictAt = rows.findIndex((row) => row.event === "gate-result" && row.taskId === "T1"
    && row.data.gate === "review" && row.data.reviewer === seat && row.data.pass === true);
  expect(verdictAt).toBeGreaterThan(readmitAt);
  expect(retiredSeats(replayedReviewNoVerdicts(journal.read()))).not.toContain(seat);
}, 120_000);

test("strikes before an operator readmit stay cleared for a later session while strikes after it count again", () => {
  const repo = makeRepo();
  const journal = Journal.create(repo, runId);
  for (const reviewer of [seat, other, seat, other]) strike(journal, reviewer);
  expect(retiredSeats(replayedReviewNoVerdicts(journal.read()))).toEqual([seat, other]);

  journal.replayExcludedChannels([seat]);
  strike(journal, seat, "timeout");

  const later = Journal.open(repo, runId);
  const tally = replayedReviewNoVerdicts(later.read());
  expect(tally).toEqual(new Map([[other, ["silent", "silent"]], [seat, ["timeout"]]]));
  expect(retiredSeats(tally)).toEqual([other]);

  strike(later, seat);
  expect(retiredSeats(replayedReviewNoVerdicts(later.read()))).toEqual([other, seat]);
});

test("an operator readmit of a seat with no strikes leaves every review tally and demotion unchanged and still clears its run-wide exclusion", () => {
  const journal = Journal.create(makeRepo(), runId);
  strike(journal, other);
  strike(journal, other);
  journal.append("review-pool-demotion", undefined, { reviewer: seat, cause: "silent" });
  journal.append("review-pool-demotion", undefined, { reviewer: other, cause: "silent" });
  for (const channel of [seat, other]) journal.append("channel-exclusion", undefined, { channel });
  const before = journal.read();
  const tally = replayedReviewNoVerdicts(before);
  const demotions = replayedReviewerDemotions(before);
  expect(tally).toEqual(new Map([[other, ["silent", "silent"]]]));
  expect(demotions).toEqual(new Set([seat, other]));
  expect(journal.replayExcludedChannels()).toEqual(new Set([seat, other]));

  expect(journal.replayExcludedChannels([seat])).toEqual(new Set([other]));
  expect(replayedReviewNoVerdicts(journal.read())).toEqual(tally);
  expect(replayedReviewerDemotions(journal.read())).toEqual(demotions);
});
