import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { probeAll, refreshReviewPool, rolePools, writeDoctor } from "../../src/adapters/registry.js";
import { type BillingChannel, channelKey, shq } from "../../src/adapters/types.js";
import { plan } from "../../src/cli/commands/plan.js";
import { loadConfig } from "../../src/config/config.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import { pickReviewer } from "../../src/gates/review.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { readmitRetiredSeats, recordReadmitVerdict } from "../../src/run/seat-readmit.js";
import { authedModels, COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const A = "seat-a:seat-a";
const B = "seat-b:seat-b";
const C = "seat-c:seat-c";
const runId = "run-review-agreement";

class Reviewer extends FakeAdapter {
  constructor(path: string, public override id: string) { super(path); }
  override channels(): BillingChannel[] {
    return [{ adapter: this.id, model: this.id, vendor: this.id, channel: "sub", tier: "frontier" }];
  }
  override async probe() {
    return { installed: true, authed: true, models: [this.id], modelAuth: authedModels([this.id]) };
  }
}

function fixture() {
  vi.stubEnv("XDG_CONFIG_HOME", makeTestTempDir("review-agreement-config-"));
  const { repo, scriptPath, fake } = setupRepo([T("T1", { files: ["work.txt"],
    acceptance: [{ oracle: "command", command: "true" }] })], {
    tasks: { T1: [{ shell: `echo work >> work.txt && ${COMMIT} work`, result: { ok: true, summary: "work committed" } }] },
  }, `visibility: { llm: pane }
review: { prefer: [seat-a, seat-b], floor: frontier }
routing: { map: { implement: { pin: { via: fake, model: fake-1 } } } }`);
  // A mid-tier author is present for the diversity check and below the global review floor.
  const author: BillingChannel = { adapter: "fake", model: "fake-1", vendor: "fake-a", channel: "sub", tier: "mid" };
  fake.channels = () => [author];
  const seats = ["seat-a", "seat-b", "seat-c"].map((id) => new Reviewer(scriptPath, id));
  return { repo, author, seats, adapters: [fake, ...seats] };
}
afterEach(() => vi.unstubAllEnvs());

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
      const pick = pickReviewer(author, live, [...retired, ...drawn], cfg.review.prefer, "frontier", history,
        undefined, undefined, undefined, undefined, undefined, { closure, retired: [...retired] });
      if (!pick) break;
      expect(drawn).not.toContain(channelKey(pick));
      drawn.push(channelKey(pick));
    }
    expect(drawn[0]).toBe(first);
    expect(drawn.sort()).toEqual(printed.sort());
  }

  retire(C);
  await check([A, B], B); // keep B even though ordinary rotation would pick A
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
  await check([A, C], C); // same in-flight pool, newly healthy unlisted seat wins rotation
});

test("every review pick journals one pick row with its pool member, rotation seat and fallback reason before the seat launches", async () => {
  const { repo, seats, adapters } = fixture();
  // A measured preferred seat lets ordinary rotation draw B at seat 2. After B's verdict,
  // the unmeasured C would win the next ordinary draw. Closure must still record B's actual seat.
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
        : member === A ? { nonce, findings: [], resolved, reraised: [] } : { findings: [] }; // no nonce: replace this seat
      return `printf '%s' ${shq(JSON.stringify(answer))}`;
    };
  }
  const result = await runDaemon(repo, { adapters, runId, approvalWindowMs: 1 });
  expect(result.done).toEqual(["T1"]);
  expect(launches).toEqual([B, B, C, A].map((member, i) => ({ member, recorded: member, count: i + 1 })));
  const rows = picks().map((row) => row.data);
  expect(rows).toHaveLength(launches.length);
  expect(rows.map((r) => [r.reviewer, r.rotationSeat, r.rotationCount])).toEqual([
    [B, 2, 3], [B, 2, 3], [C, 2, 2], [A, 1, 1],
  ]);
  expect(rows[0]?.reason).toContain("review duration ranking");
  expect(rows[0]?.fallbackReason).toBeUndefined();
  expect(rows[1]?.reason).toBe("kept lawful closure seat");
  expect(rows[2]?.fallbackReason).toContain(`different-adapter retry; excluded flaked adapter seat-b after ${B}: no-verdict`);
  expect(rows[2]?.fallbackReason).toContain(`closure fallback from ${B}: closure seat is excluded from this pick`);
  expect(rows[2]?.fallbackReason).toContain("eligible outside review.prefer");
  expect(rows[3]?.fallbackReason).toContain(`excluded flaked adapter seat-c after ${C}: no-verdict`);
}, 90_000);
