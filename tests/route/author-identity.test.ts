import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { discoverChannelIdentities, rolePools } from "../../src/adapters/registry.js";
import { channelKey, shq, type BillingChannel } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import { runGates } from "../../src/gates/run-gates.js";
import { TaskSchema } from "../../src/graph/schema.js";
import { authedModels, makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const authorKey = "fake:fake-1";
const independentKey = "fake:fake-2";
const peerKey = "peer:peer-model";

async function fixture() {
  const worktree = makeRepo({ "a.txt": "before\n" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  const baseRef = git("rev-parse", "HEAD");
  writeFileSync(join(worktree, "a.txt"), "after\n");
  git("commit", "-am", "work", "--no-gpg-sign");
  const script = join(makeTestTempDir("author-identity-"), "script.json");
  writeFileSync(script, JSON.stringify({
    judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "changed a.txt" }] },
    review: { approve: true, issues: [] },
  }));
  const fake = new FakeAdapter(script);
  const peer = new FakeAdapter(script);
  peer.id = "peer";
  peer.channels = () => [{ ...fake.channels(DEFAULT_CONFIG)[0]!, adapter: peer.id, model: "peer-model" }];
  peer.probe = async () => ({
    installed: true, authed: true, models: ["peer-model"], modelAuth: authedModels(["peer-model"]),
  });
  peer.headlessCommand = (file) => {
    const nonce = extractPromptNonce(readFileSync(file, "utf8"));
    return `printf '%s\n' ${shq(JSON.stringify({
      nonce, pass: true, criteria: [{ criterion: "c1", met: true, reason: "changed a.txt", evidence: { path: "a.txt", line: 1 } }],
    }))}`;
  };
  const adapters = [fake, peer];
  const health = { fake: await fake.probe(), peer: await peer.probe() };
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge = { adapter: peer.id, model: "peer-model" };
  cfg.review.prefer = [authorKey, peerKey, independentKey];
  const author: BillingChannel = fake.channels(cfg)[0]!;
  const prompts: { key: string; prompt: string }[] = [];
  for (const seat of adapters) {
    const launch = seat.headlessCommand.bind(seat);
    seat.headlessCommand = (file, model) => {
      prompts.push({ key: channelKey({ adapter: seat.id, model }), prompt: readFileSync(file, "utf8") });
      return launch(file, model);
    };
  }
  function battery(carriedAuthors = [authorKey], gates = ["acceptance", "review"]) {
    const task = TaskSchema.parse(T("T1", {
      files: ["a.txt"], gates: ["build", "test", "lint", "evidence", "scope", ...gates], acceptance: [{ oracle: "command", command: "test -f a.txt" }, "done"],
    }));
    const pools = rolePools(cfg, adapters, health);
    return runGates(task, {
      worktree, baseRef, cfg, adapters, health, author, carriedAuthors,
      authorChannels: discoverChannelIdentities(cfg, adapters, health), channels: pools.review, judgeChannels: pools.judge,
      via: { driver: new SubprocessDriver(), nameFor: (role) => role, labelFor: (role) => role },
      commands: {}, baseline: { commands: {} }, result: { ok: true, summary: "work", deviations: [], raw: "" },
    });
  }
  return { cfg, adapters, health, prompts, battery };
}

test("test: a worker denied only for review has its diff reviewed through the review gate by an independent seat that excludes its own vendor", async () => {
  const f = await fixture();
  f.cfg.routing.deny = { review: { models: [authorKey] } };
  const pools = rolePools(f.cfg, f.adapters, f.health);
  expect(pools.worker.map(channelKey)).toContain(authorKey);
  expect(pools.judge.map(channelKey)).toContain(authorKey);
  expect(pools.review.map(channelKey)).toEqual([independentKey, peerKey]);

  const { results } = await f.battery([authorKey], ["review"]);
  expect(results.find((r) => r.gate === "review")).toMatchObject({
    pass: true, meta: { reviewer: independentKey, vendor: "fake-b" },
  });
  expect(f.prompts.map(({ key }) => key)).toEqual([independentKey]);
  expect(f.prompts[0]?.prompt).toContain("+after");
});

test("test: a lifetime author absent from every discovered channel dispatches no judge and no reviewer at the gate", async () => {
  const f = await fixture();
  const absent = "gone:gpt-undiscovered";
  for (const deny of [undefined, { judge: { adapters: ["peer"] } }, { adapters: ["peer"], judge: { adapters: ["peer"] } }]) {
    f.cfg.routing.deny = deny;
    const { results } = await f.battery([authorKey, absent]);
    const acceptance = results.find((r) => r.gate === "acceptance");
    expect(acceptance).toMatchObject({ pass: false, details: expect.stringContaining("test -f a.txt (exit 0)") });
    if (deny?.adapters) expect(acceptance?.meta?.judgeDisallowed).toEqual({ by: "deny", entry: "peer" });
    else expect(acceptance?.details).toContain(absent);
    expect(results.find((r) => r.gate === "review")).toMatchObject({
      pass: false, meta: { noEligibleReviewer: true, unresolvedAuthors: [absent] },
    });
    expect(f.prompts).toEqual([]);
  }
  // With every author resolved, the judge-only deny can use an allowed replacement.
  f.cfg.routing.deny = { judge: { adapters: ["peer"] } };
  const { results } = await f.battery([authorKey], ["acceptance"]);
  expect(results.find((r) => r.gate === "acceptance")).toMatchObject({ pass: true, meta: { judge: independentKey } });
  expect(f.prompts.map(({ key }) => key)).toEqual([independentKey]);
});

test("test: an author denied for judging and review makes a same-vendor judge on another adapter annotated as not independent", async () => {
  const f = await fixture();
  f.cfg.routing.deny = {
    judge: { models: [authorKey, independentKey] },
    review: { models: [authorKey] },
  };
  const pools = rolePools(f.cfg, f.adapters, f.health);
  expect(pools.worker.map(channelKey)).toContain(authorKey);
  expect(pools.judge.map(channelKey)).toEqual([peerKey]);
  expect(pools.review.map(channelKey)).not.toContain(authorKey);
  const { results } = await f.battery([authorKey], ["acceptance"]);
  expect(results.find((r) => r.gate === "acceptance")).toMatchObject({
    pass: true, meta: { judge: peerKey, judgeIndependent: false },
  });
  expect(f.prompts.map(({ key }) => key)).toEqual([peerKey]);
});
