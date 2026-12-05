import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { channelKey, shq, type BillingChannel } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG, type TickmarkrConfig } from "../../src/config/config.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import { judgmentSubjectKey, runGates } from "../../src/gates/run-gates.js";
import { TaskSchema } from "../../src/graph/schema.js";
import { resolveSeats, type JudgeStage } from "../../src/route/seat-resolver.js";
import { makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const seat = (adapter: string, vendor = adapter, tier: BillingChannel["tier"] = "frontier"): BillingChannel =>
  ({ adapter, model: adapter, vendor, tier, channel: "sub" });
const author = seat("author");
const configured = seat("configured");
const replacement = seat("replacement");
const alternate = seat("alternate", "alternate", "mid");
const standIn = seat("stand-in", author.vendor);
const configuredKey = channelKey(configured);
const replacementKey = channelKey(replacement);
const roleDeny = { judge: { models: [configuredKey] } };
const receipt = { channel: configuredKey, path: "routing.deny.judge.models", entry: configuredKey };

function fixture() {
  const worktree = makeRepo({ "a.txt": "before\n" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  const baseRef = git("rev-parse", "HEAD");
  writeFileSync(join(worktree, "a.txt"), "after\n");
  git("commit", "-am", "work", "--no-gpg-sign");
  const commit = git("rev-parse", "HEAD");
  const script = join(makeTestTempDir("judge-role-deny-"), "fake.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  const task = TaskSchema.parse(T("T1", {
    files: ["a.txt"], gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
  }));
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge = { adapter: configured.adapter, model: configured.model };
  cfg.routing.deny = roleDeny;
  async function run(pool: BillingChannel[], options: { retry?: boolean; adjudicate?: boolean } = {}) {
    const calls: string[] = [];
    const adapters = [configured, replacement, alternate, standIn].map((c) => {
      const adapter = new FakeAdapter(script);
      adapter.id = c.adapter;
      adapter.headlessCommand = (file, model) => {
        const key = channelKey({ adapter: adapter.id, model });
        calls.push(key);
        if (options.retry && calls.length === 1) return "printf garbage";
        return `printf '%s\n' ${shq(JSON.stringify({
          nonce: extractPromptNonce(readFileSync(file, "utf8")), pass: true,
          criteria: [{ criterion: "c1", met: true, reason: "verified", evidence: { path: "a.txt", line: 1 } }],
        }))}`;
      };
      return adapter;
    });
    const { results } = await runGates(task, {
      worktree, baseRef, cfg, author, adapters, channels: [author], judgeChannels: pool,
      via: { driver: new SubprocessDriver(), nameFor: (role, adapter) => `${role}-${adapter}`, labelFor: (role) => role },
      commands: {}, baseline: { commands: {} }, result: { ok: true, summary: "work", deviations: [], raw: "" },
      ...(options.adjudicate ? { priorJudgments: [{ commit, judge: "prior:prior", criteria: [
        { id: "c1", key: judgmentSubjectKey(task, "done"), met: false, paths: ["a.txt"] },
      ] }] } : {}),
    });
    return { result: results.find((r) => r.gate === "acceptance"), calls };
  }
  return { cfg, run };
}

// Queue row 624(b), J1: either base exclusion stops all three stages, with or without a role match.
test("test: a configured judge excluded by flat deny or by an allow miss keeps the base refusal and zero dispatches even when also judge denied", async () => {
  const { cfg, run } = fixture();
  const pool = [configured, replacement, alternate];
  const cases: { routing: Pick<TickmarkrConfig["routing"], "allow" | "deny">; by: "deny" | "allow"; entry: string }[] = [
    { routing: { deny: { models: [configuredKey] } }, by: "deny", entry: configuredKey },
    { routing: { deny: { ...roleDeny, models: [configuredKey] } }, by: "deny", entry: configuredKey },
    { routing: { allow: { models: [replacementKey] } }, by: "allow", entry: replacementKey },
    { routing: { allow: { models: [replacementKey] }, deny: roleDeny }, by: "allow", entry: replacementKey },
  ];
  for (const { routing, by, entry } of cases) {
    cfg.routing = { ...cfg.routing, allow: routing.allow, deny: routing.deny };
    const { result, calls } = await run(pool);
    expect(result).toMatchObject({
      pass: false,
      details: `judge ${configuredKey} is disallowed by routing.${by} (${entry}) — remove the ${by} entry or re-point cfg.judge at an allowed channel`,
      meta: { judgeDisallowed: { by, entry } },
    });
    expect(calls).toEqual([]);
    const stages: JudgeStage[] = [
      { kind: "primary" }, { kind: "failover", avoid: replacementKey }, { kind: "adjudicate", avoid: replacementKey },
    ];
    for (const stage of stages) {
      expect(resolveSeats({ role: "judge", cfg, pool, authors: [channelKey(author)], stage }))
        .toMatchObject({ pick: null, ranked: [], disallowed: { by, entry } });
    }
  }
});

// J2 uses independent seats first and falls back to a stand-in. J4 keeps the configured draw.
test("test: a configured judge denied only for judging draws an allowed independent judge and records the role path", async () => {
  const { cfg, run } = fixture();
  const pool = [configured, standIn, alternate];
  const drawn = await run(pool);
  expect(drawn.result, drawn.result?.details).toMatchObject({ pass: true, meta: { judge: channelKey(alternate), judgeRoleDeny: receipt } });
  expect(drawn.calls).toEqual([channelKey(alternate)]);
  const standing = await run([configured, standIn]);
  expect(standing.result).toMatchObject({ pass: true, meta: { judge: channelKey(standIn), judgeIndependent: false } });
  expect(standing.calls).toEqual([channelKey(standIn)]);
  cfg.routing.deny = undefined;
  const base = await run(pool);
  expect(base.result).toMatchObject({ pass: true, meta: { judge: configuredKey } });
  expect(base.result?.meta).not.toHaveProperty("judgeRoleDeny");
  expect(base.calls).toEqual([configuredKey]);
});

test("test: an unparseable replacement judge retries on an allowed seat and never on the judge denied only for judging", async () => {
  const { cfg, run } = fixture();
  cfg.routing.deny = { ...roleDeny, models: [channelKey(standIn)] };
  for (const alternates of [[alternate], []]) {
    const retried = alternates[0] ?? replacement;
    const { result, calls } = await run([configured, replacement, standIn, ...alternates], { retry: true });
    expect(result, result?.details).toMatchObject({ pass: true, meta: {
      judgeRetry: { flaked: replacementKey, retried: channelKey(retried) }, judgeRoleDeny: receipt,
    } });
    expect(calls).toEqual([replacementKey, channelKey(retried)]);
  }
});

test("test: a judge denied only for judging with only unknown-vendor or no allowed seats parks infra naming the judge deny path and dispatches nobody", async () => {
  const { run } = fixture();
  for (const remaining of [[{ ...replacement, vendor: "unknown" }], []]) {
    const { result, calls } = await run([configured, ...remaining]);
    expect(result).toMatchObject({
      pass: false, details: expect.stringContaining(receipt.path),
      meta: { infra: true, classification: "infra", retryable: false, judgeRoleDeny: receipt },
    });
    expect(calls).toEqual([]);
  }
});

test("test: an adjudication under a judge-only deny never seats the denied judge and exhausts to the no distinct judge park", async () => {
  const { run } = fixture();
  const adjudicated = await run([configured, replacement, alternate], { adjudicate: true });
  expect(adjudicated.result, adjudicated.result?.details).toMatchObject({ pass: true, meta: {
    adjudication: { primary: replacementKey, adjudicator: channelKey(alternate), agreed: true },
    judgeRoleDeny: receipt,
  } });
  expect(adjudicated.calls).toEqual([replacementKey, channelKey(alternate)]);
  const exhausted = await run([configured, replacement], { adjudicate: true });
  expect(exhausted.result).toMatchObject({ pass: false, details: expect.stringContaining("no distinct eligible judge is available"),
    meta: { infra: true, retryable: false, judgeRoleDeny: receipt },
  });
  expect(exhausted.result?.meta).not.toHaveProperty("judgment");
  expect(exhausted.calls).toEqual([replacementKey]);
});
