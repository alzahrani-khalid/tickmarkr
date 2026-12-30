import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { writeDoctor } from "../../src/adapters/registry.js";
import { channelsFromConfig, type WorkerAdapter } from "../../src/adapters/types.js";
import { approve } from "../../src/cli/commands/approve.js";
import { fleet } from "../../src/cli/commands/fleet.js";
import { plan } from "../../src/cli/commands/plan.js";
import { verify } from "../../src/cli/commands/verify.js";
import * as llm from "../../src/gates/llm.js";
import { otherParts } from "../../src/fleet/hand-view.js";
import { buildFleetModel } from "../../src/fleet/model.js";
import { saveGraph, tickmarkrDir } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { foldOwedChecks, Journal, owedSubject } from "../../src/run/journal.js";
import { authedModels, makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

beforeEach(() => vi.stubEnv("XDG_CONFIG_HOME", makeTestTempDir("identity-config-")));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function repoWithTask() {
  const repo = makeRepo({ "a.txt": "base\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [T("T1", { files: ["*.txt"], acceptance: ["c1"] })],
  }));
  return repo;
}

const preferredReviewer = "gamma:r-first";
const waiver = "no cross-vendor reviewer pair in fleet — set review.required: false to waive";

function surfaceFleet(seatable = true) {
  const repo = repoWithTask();
  const models = { alpha: ["writer"], beta: ["repair"], gamma: ["r-first", "r-second"] };
  const adapters: WorkerAdapter[] = Object.keys(models).map((id) => ({
    id,
    channels: (cfg) => channelsFromConfig(id, cfg),
    async probe() { throw new Error("expected cached doctor"); },
    async runWorker() { throw new Error("a preview does not dispatch"); },
  }));
  const health = Object.fromEntries(Object.entries(models).map(([id, names]) =>
    [id, { installed: true, authed: true, models: names, modelAuth: authedModels(names) }],
  ));
  const repoText = JSON.stringify({
    tiers: {
      alpha: { vendor: "author-a", channel: "sub", models: { writer: "frontier" } },
      beta: { vendor: "author-b", channel: "sub", models: { repair: "frontier" } },
      gamma: { vendor: "reviewer", channel: "sub", models: { "r-first": "frontier", "r-second": "frontier" } },
    },
    routing: {
      map: { implement: { pool: { mode: "ordered", channels: ["alpha:writer", "beta:repair"] } } },
      deny: { workers: { adapters: ["gamma"] }, review: { adapters: seatable ? ["alpha", "beta"] : ["alpha", "beta", "gamma"] } },
    },
    review: { required: true, prefer: [preferredReviewer] },
  });
  writeFileSync(join(tickmarkrDir(repo), "config.yaml"), repoText);
  writeDoctor(repo, health);
  return { repo, repoText, adapters, health };
}

test("plan shows the independent reviewer of a review-denied author with no cross-vendor pair waiver and no repair reviewer gap", async () => {
  const { repo, adapters } = surfaceFleet();
  const out = await plan([], repo, adapters);
  expect(out).toContain("→ alpha:writer");
  expect(out).toMatch(/^ {4}review: gamma:r-first\b/m);
  expect(out).not.toContain(waiver);
  expect(out).not.toMatch(/T1: repairs by .* leave [01] lawful reviewers/);
});

test("plan still reports a reviewer that no discovered seat can lawfully fill", async () => {
  const { repo, adapters } = surfaceFleet(false);
  const out = await plan([], repo, adapters);
  expect(out).toContain("review: none — no cross-vendor reviewer available");
  expect(out).toContain(waiver);
});

test("plan names the judge-only deny path when the judge pool is exhausted and shows the replacement when one is available", async () => {
  const { repo, repoText, adapters } = surfaceFleet();
  const config = JSON.parse(repoText);
  config.judge = { adapter: "alpha", model: "writer" };
  const configPath = join(tickmarkrDir(repo), "config.yaml");
  config.routing.deny.judge = { adapters: ["alpha", "beta", "gamma"] };
  writeFileSync(configPath, JSON.stringify(config));
  const exhausted = await plan([], repo, adapters);
  expect(exhausted).toContain("judge: none — no judge with a known vendor is available after routing.deny.judge.adapters excluded alpha:writer");
  expect(exhausted).not.toContain("move worker-only policy");

  config.routing.deny.judge.adapters = ["alpha", "beta"];
  writeFileSync(configPath, JSON.stringify(config));
  const replacement = await plan([], repo, adapters);
  expect(replacement).toContain("judge seat alpha:writer is excluded by routing.deny.judge.adapters (alpha)");
  expect(replacement).toMatch(/^ {4}judge: gamma:r-first\b/m);
  expect(replacement).not.toContain("move worker-only policy");
});

test("the contextual fleet pick and the fleet order screen show the lawful reviewer of a review-denied author as listed", async () => {
  const { repo, repoText, adapters, health } = surfaceFleet();
  const picked = await fleet(["--pick", "review", "--author", "alpha:writer"], repo, adapters);
  expect(typeof picked, JSON.stringify(picked)).toBe("string");
  expect(JSON.parse(picked as string)).toMatchObject({ adapter: "gamma", model: "r-first" });

  const M = buildFleetModel({ repoText, userText: "", adapters, health, now: Date.now() });
  expect(M.sample().reviewers.map((r) => r.key)).toContain(preferredReviewer);
  const order = otherParts({ M, id: "review", chosen: [preferredReviewer], project: "fixture", cursor: 0 });
  const screen = order.body.map((line) => line.map((part) => part.text).join("")).join("\n");
  expect(screen).toContain("asked first");
  expect(screen).not.toContain("not listed");
});

async function discharge(runId: string, claim?: string) {
  const repo = repoWithTask();
  writeFileSync(join(tickmarkrDir(repo), "config.yaml"), `judge: { adapter: fake, model: fake-1 }
gates: { noTests: true }
routing:
  deny:
    review:
      models: [fake:fake-1]
`);
  writeDoctor(repo, {
    fake: { installed: true, authed: true, models: [], modelAuth: authedModels(["fake-1", "fake-2"]) },
  });
  const script = join(makeTestTempDir("identity-"), "script.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  vi.stubEnv("TICKMARKR_FAKE_SCRIPT", script);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(llm, "runLlmDetailed").mockImplementation(async (_adapter, _model, prompt) => ({
    output: JSON.stringify({ nonce: llm.extractPromptNonce(prompt), approve: true, findings: [] }),
    timedOut: false,
  }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("branch", `tickmarkr/${runId}`, "main");
  git("checkout", "-q", "-b", `tickmarkr/${runId}--T1`, "main");
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, {});
  journal.append("task-dispatch", "T1", {
    attempt: 1, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" },
  });
  journal.append("worker-launch", "T1", {});
  writeFileSync(join(repo, "a.txt"), "base\npatch\n");
  git("add", "a.txt");
  git("commit", "--no-gpg-sign", "-m", "patch");
  const head = git("rev-parse", "HEAD");
  const base = git("rev-parse", "main");
  git("checkout", "-q", "main");
  journal.append("gate-result", "T1", { gate: "review", pass: false, details: "red", commit: owedSubject(repo, base, head) });
  journal.append("task-human", "T1", { kind: "gate-fail", reason: "operator decision required" });
  await approve([runId, "T1", "--waive", "--by", "operator", "--reason", "accepted risk"], repo);
  expect(foldOwedChecks(journal.read(), repo)).toMatchObject({ known: true, debt: 1 });
  git("checkout", "-q", "--detach", head);

  const result = await verify(["--task", "T1", "--no-acceptance", "--record", runId, ...(claim ? ["--author", claim] : [])], repo);
  expect(result.code, result.out).toBe(0);
  expect(foldOwedChecks(journal.read(), repo)).toMatchObject({ known: true, debt: 0 });
  expect(journal.read().find((e) => e.event === "owed-check-discharged")?.data).toMatchObject({
    reviewer: { key: "fake:fake-2", vendor: "fake-b" },
    authorChannels: [{ key: "fake:fake-1", vendor: "fake-a" }],
  });
}

test("a recorded verify discharges an owed review whose recorded author is denied only for review", async () => {
  await discharge("run-review-denied");
}, 120_000);

test("a recorded verify with an explicit author claim or the human sentinel discharges as before", async () => {
  await discharge("run-explicit-author", "fake:fake-2");
  await discharge("run-human-author", "human");
}, 120_000);
