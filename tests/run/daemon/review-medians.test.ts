import { setTimeout } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { FakeAdapter } from "../../../src/adapters/fake.js";
import { channelKey, type BillingChannel } from "../../../src/adapters/types.js";
import * as llm from "../../../src/gates/llm.js";
import { runDaemon } from "../../../src/run/daemon.js";
import * as journal from "../../../src/run/journal.js";
import { authedModels, COMMIT, setupRepo, T } from "../../helpers/tmprepo.js";

class Reviewer extends FakeAdapter {
  constructor(script: string, public override id: string) {
    super(script);
    this.vendor = id;
  }

  override async probe() {
    return { installed: true, authed: true, models: [this.id], modelAuth: authedModels([this.id]) };
  }

  override channels(): BillingChannel[] {
    return [{ adapter: this.id, model: this.id, vendor: this.vendor, channel: "api", tier: "frontier" }];
  }
}

function reviewRepo(ids: string[]) {
  const { repo, fake, scriptPath } = setupRepo(ids.map((id) => T(id, {
    files: [`${id}.txt`], gates: ["build", "test", "lint", "evidence", "scope", "review"],
  })), {
    tasks: Object.fromEntries(ids.map((id) => [id, [{ shell: `echo work > ${id}.txt && ${COMMIT} ${id}`, result: { ok: true, summary: id } }]])),
  }, "concurrency: 1\ngates: { build: 'true', test: 'true', lint: 'true' }\nreview: { required: true, prefer: [seat-b, seat-a] }\n");
  const fakeChannels = fake.channels.bind(fake);
  fake.channels = (cfg) => {
    const [author, other] = fakeChannels(cfg);
    return [author!, { ...other!, tier: "cheap" }];
  };
  return { repo, adapters: [fake, new Reviewer(scriptPath, "seat-a"), new Reviewer(scriptPath, "seat-b")] };
}

test("a review time the daemon journals in its own run orders its next review pick", async () => {
  const ids = ["T1", "T2"];
  const { repo, adapters } = reviewRepo(ids);
  const first = "seat-a:seat-a";
  const second = "seat-b:seat-b";
  const prior = journal.Journal.create(repo, "run-prior");
  for (const [reviewer, seatDurationMs] of [[first, 0], [first, 0], [first, 1_000_000], [second, 10]] as const) {
    prior.append("gate-result", "T0", { gate: "review", pass: true, reviewer, seatDurationMs });
  }
  prior.append("run-end");

  // A starts with median zero and outranks the preferred B. Its live sample makes its median exceed B's.
  const runId = "run-live-medians";
  const launched: string[] = [];
  const transport = vi.spyOn(llm, "runLlmDetailed").mockImplementation(async (adapter, model, prompt) => {
    launched.push(channelKey({ adapter: adapter.id, model }));
    await setTimeout(50);
    return { output: JSON.stringify({ nonce: llm.extractPromptNonce(prompt), approve: true, findings: [] }), timedOut: false };
  });
  try {
    const result = await runDaemon(repo, { adapters, runId });
    expect(result.done).toEqual(ids);
    expect(launched).toEqual([first, second]);
    const reviews = journal.Journal.open(repo, runId).read().filter((row) => row.event === "gate-result" && row.data.gate === "review");
    expect(reviews.map((row) => [row.taskId, row.data.reviewer, row.data.pass])).toEqual([["T1", first, true], ["T2", second, true]]);
    const duration = reviews[0]?.data.seatDurationMs as number;
    expect(duration).toBeGreaterThan(20);
    expect(journal.readReviewDurationHistory(repo, { runId }).channels.get(first)).toMatchObject({ count: 4, medianMs: duration / 2 });
  } finally {
    transport.mockRestore();
  }
}, 60_000);

test("disabling review medians preserves reviewer rotation across historical and live samples", async () => {
  const ids = ["T1", "T2", "T3"];
  const { repo, adapters } = reviewRepo(ids);
  const prior = journal.Journal.create(repo, "run-prior");
  const durations: Record<string, number> = { "seat-a": 1, "seat-b": 100 };
  for (const [seat, seatDurationMs] of Object.entries(durations)) {
    prior.append("gate-result", "T0", { gate: "review", pass: true, reviewer: `${seat}:${seat}`, seatDurationMs });
  }
  prior.append("run-end");

  const historyRead = vi.spyOn(journal, "readReviewDurationHistory");
  let elapsed = 0;
  vi.stubGlobal("performance", { now: () => elapsed });
  const transport = vi.spyOn(llm, "runLlmDetailed").mockImplementation(async (adapter, _model, prompt) => {
    elapsed += durations[adapter.id];
    return { output: JSON.stringify({ nonce: llm.extractPromptNonce(prompt), approve: true, findings: [] }), timedOut: false };
  });
  try {
    const runId = "run-rotation";
    const result = await runDaemon(repo, { adapters, runId, reviewMedians: false });
    expect(result.done).toEqual(ids);
    const reviews = journal.Journal.open(repo, runId).read().filter((row) => row.event === "gate-result" && row.data.gate === "review");
    // The prior samples favor A on T1. The live samples alone would also favor A over B on T3.
    expect(reviews.map((row) => [row.taskId, row.data.reviewer, row.data.seatDurationMs])).toEqual([
      ["T1", "seat-b:seat-b", 100],
      ["T2", "seat-a:seat-a", 1],
      ["T3", "seat-b:seat-b", 100],
    ]);
    expect(historyRead).not.toHaveBeenCalled();
  } finally {
    transport.mockRestore();
    vi.unstubAllGlobals();
    historyRead.mockRestore();
  }
}, 60_000);
