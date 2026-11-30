import { afterEach, expect, test, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { HcReadUnavailableError } from "../../src/drivers/hc-client.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { resetGateCpuAccountantFactoryForTests, setGateCpuAccountantFactoryForTests } from "../../src/gates/llm.js";
import { reviewGate } from "../../src/gates/review.js";
import { TaskSchema } from "../../src/graph/schema.js";
import { setupRepo, T } from "../helpers/tmprepo.js";

afterEach(() => {
  vi.restoreAllMocks();
  resetGateCpuAccountantFactoryForTests();
});

function fixture() {
  const task = TaskSchema.parse(T("T1", { files: ["src/work.ts"] }));
  const { repo, fake } = setupRepo([task], {});
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.review.timeoutMs = 100;
  const channels = fake.channels(cfg);
  const pane = new SubprocessDriver();
  let elapsed = 0;
  let nonce = "";
  const origin = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => origin + elapsed);
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  setGateCpuAccountantFactoryForTests(() => ({
    async start() {}, async stop() {}, read: () => ({ cpu: undefined, gaps: 0 }),
  }));

  // Launch takes 17 ms before the verdict wait starts. Each poll consumes at most 25 ms.
  const launch = vi.spyOn(pane, "run").mockImplementation(async () => { elapsed += 17; nonce = ""; });
  vi.spyOn(pane, "waitOutput").mockImplementation(async (_slot, pattern, remaining) => {
    elapsed += Math.min(25, remaining);
    nonce = /TICKMARKR_EXIT_([0-9a-f]+):/.exec(pattern)![1]!;
    return false;
  });
  const read = vi.spyOn(pane, "read");
  const review = (frame: (nonce: string) => string) => {
    read.mockImplementation(async () => nonce ? frame(nonce) : "");
    return reviewGate(task, repo, "HEAD", channels[0]!, channels, [fake], cfg,
      { driver: pane, nameFor: () => "review", labelFor: () => "REVIEW T1" });
  };
  return { review, launch };
}

test("a review seat killed at its limit after writing bytes is a timeout whose details name the review timeout key and the time the seat ran", async () => {
  const { review } = fixture();
  const row = await review(() => "working");
  expect(row).toMatchObject({ pass: false, meta: {
    cause: "timeout", noVerdict: true, infra: true, seatAuthoredBytes: 7, timeoutMs: 100, seatDurationMs: 117,
  } });
  expect(row.details).toContain("killed at review.timeoutMs 100 ms after 117 ms of a live seat");
  expect(row.details).toMatch(/increase review\.timeoutMs.*resum/i);
});

test("a delivered review verdict and a review seat killed at its limit both carry the seat run time on the result", async () => {
  const { review } = fixture();
  const delivered = await review((nonce) => `{"nonce":"${nonce}","approve":true,"issues":[]}\nTICKMARKR_EXIT_${nonce}:0`);
  const killed = await review(() => "reading the diff");
  expect(delivered).toMatchObject({ pass: true, meta: { seatDurationMs: 42 } });
  expect(killed).toMatchObject({ pass: false, meta: { cause: "timeout", seatDurationMs: 117 } });
});

test("a review seat killed at its limit with no authored bytes stays silent and still carries its run time", async () => {
  const { review } = fixture();
  const row = await review(() => "");
  expect(row.meta).toMatchObject({ cause: "silent", noVerdict: true, seatAuthoredBytes: 0, timeoutMs: 100, seatDurationMs: 117 });
});

test("malformed and inconsistent verdicts and an unreadable pane carry elapsed time, and a failed launch carries none", async () => {
  const { review, launch } = fixture();
  for (const response of ['"approve":true,broken', '"approve":false,"issues":[]}']) {
    const row = await review((nonce) => `{"nonce":"${nonce}",${response}\nTICKMARKR_EXIT_${nonce}:0`);
    expect(row.meta).toMatchObject({ cause: "malformed-verdict", unparseable: true, seatDurationMs: 42 });
  }
  const unreadable = await review(() => {
    throw new HcReadUnavailableError("incomplete read", { op: "read", exit: 1, signal: null, timedOut: false, stdout: "", stderr: "" });
  });
  expect(unreadable.meta).toMatchObject({ cause: "no-verdict", noVerdict: true, seatDurationMs: 42 });

  launch.mockRejectedValueOnce(new Error("cannot open pane"));
  const failed = await review(() => "");
  expect(failed.meta?.cause).toBe("seat-launch-failed");
  expect(failed.meta).not.toHaveProperty("seatDurationMs");
});
