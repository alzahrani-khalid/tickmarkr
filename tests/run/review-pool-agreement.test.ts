import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { probeAll, refreshReviewPool, rolePools, writeDoctor } from "../../src/adapters/registry.js";
import { type BillingChannel, channelKey, shq } from "../../src/adapters/types.js";
import { plan } from "../../src/cli/commands/plan.js";
import { loadConfig } from "../../src/config/config.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import * as review from "../../src/gates/review.js";
import * as gateRunner from "../../src/gates/run-gates.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { readmitRetiredSeats, recordReadmitVerdict } from "../../src/run/seat-readmit.js";
import { authedModels, COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const A = "seat-a:seat-a";
const B = "seat-b:seat-b";
const C = "seat-c:seat-c";
const runId = "run-review-agreement";
const testCommand = "test -e .git";

class Reviewer extends FakeAdapter {
  constructor(path: string, public override id: string) { super(path); }
  override channels(): BillingChannel[] {
    return [{ adapter: this.id, model: this.id, vendor: this.id, channel: "sub", tier: "frontier" }];
  }
  override async probe() {
    return { installed: true, authed: true, models: [this.id], modelAuth: authedModels([this.id]) };
  }
}

function fixture(offline?: string) {
  vi.stubEnv("XDG_CONFIG_HOME", makeTestTempDir("review-agreement-config-"));
  const { repo, scriptPath, fake } = setupRepo([T("T1", { files: ["work.txt"],
    acceptance: [{ oracle: "command", command: "true" }] })], {
    tasks: { T1: [{ shell: `echo work >> work.txt && ${COMMIT} work`, result: { ok: true, summary: "work committed" } }] },
  }, `${offline ? `gates: { test: "${testCommand}" }\n` : ""}visibility: { llm: pane }
review: { prefer: [${offline ? `${offline}, ` : ""}seat-a, seat-b], floor: frontier }
${offline ? `tiers: { ${offline}: { vendor: offline, channel: sub, models: { offline-model: frontier } } }` : ""}
routing: { map: { implement: { pin: { via: fake, model: fake-1 } } } }`);
  // A mid-tier author is present for the diversity check and below the global review floor.
  const author: BillingChannel = { adapter: "fake", model: "fake-1", vendor: "fake-a", channel: "sub", tier: "mid" };
  fake.channels = () => [author];
  const seats = ["seat-a", "seat-b", "seat-c"].map((id) => new Reviewer(scriptPath, id));
  if (offline) {
    const collision = seats[2]!;
    collision.channels = () => [{ adapter: collision.id, model: offline, vendor: collision.id, channel: "sub", tier: "frontier" }];
    collision.probe = async () => ({ installed: true, authed: true, models: [offline], modelAuth: authedModels([offline]) });
  }
  return { repo, author, seats, adapters: [fake, ...seats] };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test("under the same inputs plan's effective review preview and the run's selectable reviewer set are equal through a closure, a replacement and a health refresh", async () => {
  const { repo, author, adapters } = fixture();
  const cfg = loadConfig(repo);
  const health = await probeAll(adapters);
  health["seat-c"]!.modelAuth!["seat-c"]!.authed = false;
  writeDoctor(repo, health);
  const live = rolePools(cfg, adapters, health).review;
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, { graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
  const retired = new Set<string>();
  const history: string[] = [];
  function reviewed(key: string) {
    history.push(key);
    journal.append("gate-result", "T0", { gate: "review", reviewer: key, pass: true });
  }
  function retire(key: string) {
    retired.add(key);
    for (let i = 0; i < 2; i++) journal.append("review-no-verdict", "T0", { reviewer: key, cause: "silent", noVerdict: true });
  }
  const closure = { reviewer: B, reviewedCommit: "prior", subject: "prior", verdictLine: 1, findings: [] };
  async function check(expected: string[], first: string) {
    const output = await plan([], repo, adapters);
    const printed = /^ {2}review: (.+)$/m.exec(output)![1]!.split(", ").map((member) => member.split(" ")[0]);
    expect(printed).toEqual(expected);
    const drawn: string[] = [];
    for (;;) {
      const pick = review.pickReviewer(author, live, [...retired, ...drawn], cfg.review.prefer, "frontier", history,
        undefined, undefined, undefined, undefined, undefined, { closure, retired: [...retired] });
      if (!pick) break;
      expect(drawn).not.toContain(channelKey(pick));
      drawn.push(channelKey(pick));
    }
    expect(drawn[0]).toBe(first);
    expect(drawn.sort()).toEqual(printed.sort());
  }

  retire(C);
  await check([A, B], A); // the earlier list entry displaces B
  reviewed(B);
  retire(B);
  await check([A], A); // B's closure can no longer be kept
  reviewed(A);
  await readmitRetiredSeats([C], { endpoint: async () => undefined, model: async () => true }, (key, row, verdict) => {
    health["seat-c"] = recordReadmitVerdict(repo, health, key, verdict);
    journal.append(row.event, "T0", row.data);
    retired.delete(key);
    refreshReviewPool(live, cfg, adapters, health);
  });
  await check([A, C], A); // the refreshed seat is eligible behind the listed seat
});

test("every review pick journals one pick row with its pool member, rotation seat and fallback reason before the seat launches", async () => {
  const { repo, seats, adapters } = fixture("offline-retry");
  const retryPicks = vi.spyOn(review, "pickReviewer");
  // The first list entry leads even with a recorded median. Closure records its actual seat.
  const prior = Journal.create(repo, "run-previous");
  prior.append("gate-result", "T0", { gate: "review", pass: true, reviewer: A, seatDurationMs: 100 });
  prior.append("run-end");
  const picks = () => Journal.open(repo, runId).read().filter((row) => row.event === "review-pick");
  const launches: { member: string; recorded: unknown; count: number }[] = [];
  for (const seat of seats) {
    seat.headlessCommand = (file) => {
      const prompt = readFileSync(file, "utf8");
      const member = channelKey(seat.channels()[0]!);
      // Read the durable journal while building the command, before the driver can start it.
      const rows = picks();
      launches.push({ member, recorded: rows.at(-1)?.data.poolMember, count: rows.length });
      const resolved = [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map((m) => m[1]);
      const findings = [{ severity: "material", note: "work.txt:1 — missing boundary check" }];
      const nonce = extractPromptNonce(prompt);
      const answer = launches.length === 1 ? { nonce, findings }
        : launches.length === 2 ? { findings: [] } : { nonce, findings: [], resolved, reraised: [] }; // replace the silent closure seat
      return `printf '%s' ${shq(JSON.stringify(answer))}`;
    };
  }
  const result = await runDaemon(repo, { adapters, runId, approvalWindowMs: 1 });
  expect(result.done).toEqual(["T1"]);
  // runGates uses this pick to decide whether a different adapter is available.
  expect(retryPicks.mock.results.map(({ value }) => value && channelKey(value))).toEqual([B]);
  expect(launches).toEqual([A, A, B].map((member, i) => ({ member, recorded: member, count: i + 1 })));
  const rows = picks().map((row) => row.data);
  expect(rows).toHaveLength(launches.length);
  expect(rows.map((r) => [r.reviewer, r.rotationSeat, r.rotationCount])).toEqual([
    [A, 1, 3], [A, 1, 3], [B, 1, 2],
  ]);
  expect(rows[0]?.reason).toContain("review.prefer");
  expect(rows[0]?.fallbackReason).toBeUndefined();
  expect(rows[1]?.reason).toBe("kept lawful closure seat");
  expect(rows[2]?.fallbackReason).toContain(`different-adapter retry; excluded flaked adapter seat-a after ${A}: no-verdict`);
  expect(rows[2]?.fallbackReason).toContain(`closure fallback from ${A}: closure seat is excluded from this pick`);
}, 90_000);

test("Cite the retained reviewer-release dispositions in both newly runnable recovery families. In tests/run/daemon/review-denied-author.test.ts trace retained reviewer identity and worker-dispatch count across fresh/recheck. In tests/run/operator-readmit-review-seat.test.ts trace the named strike clear followed by resumed review. In tests/run/review-pool-agreement.test.ts trace the offline alias recovery. Check preference order and pick-row counts. Show the actual command is available even when the review battery is mocked.", async () => {
  const { repo, adapters } = fixture("offline-recovery");
  const journalRows = () => Journal.open(repo, runId).read();
  expect(loadConfig(repo).review.prefer).toEqual(["offline-recovery", "seat-a", "seat-b"]);
  let rounds = 0;
  vi.spyOn(gateRunner, "runGates").mockImplementation(async (task, ctx) => {
    expect(ctx.commands.test).toBe(testCommand);
    const results = task.gates.filter((gate) => gate !== "review").map((gate) => ({ gate, pass: true, details: "ok" }));
    const first = rounds++ === 0;
    const reviewer = first ? A : String(journalRows().find((row) => row.event === "review-infra-retry")?.data.reviewer);
    const result = first
      ? { gate: "review" as const, pass: false, details: "timed out",
        meta: { reviewer, cause: "timeout", noVerdict: true, infra: true, classification: "infra" } }
      : { gate: "review" as const, pass: true, details: "approved", meta: { reviewer } };
    if (first) await ctx.onGate?.({ phase: "note", gate: "review", name: "review-no-verdict", payload: result.meta, result });
    await ctx.onGate?.({ phase: "end", gate: "review", result });
    return { results: [...results, result], commits: [] };
  });

  const result = await runDaemon(repo, { adapters, runId, approvalWindowMs: 1 });
  expect(result.done).toEqual(["T1"]);
  expect(journalRows().find((r) => r.event === "run-start")?.data.commands).toMatchObject({ test: testCommand });
  expect(() => execFileSync("sh", ["-c", testCommand], { cwd: repo })).not.toThrow();
  expect(rounds).toBe(2);
  expect(journalRows().filter((r) => r.event === "review-infra-retry").map((r) => r.data.reviewer)).toEqual([B]);
}, 90_000);
