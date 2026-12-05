import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../../src/adapters/fake.js";
import { shq, type BillingChannel } from "../../../src/adapters/types.js";
import { approve, newestPark, readJournalEvents } from "../../../src/cli/commands/approve.js";
import { report } from "../../../src/cli/commands/report.js";
import { status } from "../../../src/cli/commands/status.js";
import { DEFAULT_CONFIG } from "../../../src/config/config.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { checkDiffCap } from "../../../src/gates/review.js";
import * as gates from "../../../src/gates/run-gates.js";
import { graphDefinitionHash, loadGraph, tickmarkrDir } from "../../../src/graph/graph.js";
import { decisiveReviewRounds, resetApprovalWindowForTests, runDaemon, setApprovalWindowForTests } from "../../../src/run/daemon.js";
import { decisionCommands } from "../../../src/run/decision-verbs.js";
import { Journal, reviewRoundsSinceApproval } from "../../../src/run/journal.js";
import { authedModels, COMMIT, setupRepo, T } from "../../helpers/tmprepo.js";

const cause = "adjudicator-not-independent";
const explanation = "no adjudicator independent of the task's authors is available";
const runId = "run-adjudicator-independence";
type Review = "material" | "green" | "no-verdict" | "no-seat" | "diff-cap";

beforeEach(() => setApprovalWindowForTests(1));
afterEach(() => { resetApprovalWindowForTests(); vi.restoreAllMocks(); });

class SemanticSeat extends FakeAdapter {
  constructor(script: string, public override id: string) {
    super(script);
    this.vendor = id;
  }
  override async probe() {
    return { installed: true, authed: true, version: "fake", models: [this.id], modelAuth: authedModels([this.id]) };
  }
  override channels(): BillingChannel[] {
    return [{ adapter: this.id, model: this.id, vendor: this.vendor, channel: "api", tier: "frontier" }];
  }
  override headlessCommand(file: string): string {
    const prompt = readFileSync(file, "utf8");
    const nonce = /VERDICT_NONCE:\s*([0-9a-f]+)/i.exec(prompt)?.[1] ?? "";
    const verdict = prompt.startsWith("TICKMARKR-JUDGE")
      ? { nonce, pass: false, criteria: [{ criterion: "c1", met: false, reason: "a.txt has the wrong value",
        evidence: { path: "a.txt", line: 1 } }] }
      : { nonce, approve: false, resolved: [], reraised: [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map((m) => m[1]),
        findings: [{ severity: "material", note: "a.txt:1 — wrong value" }] };
    return `printf '%s' ${shq(JSON.stringify(verdict))}`;
  }
}

async function round(review: Review, legacyPrimaryFlag = false) {
  const { repo, fake, scriptPath } = setupRepo([T("T1", { files: ["a.txt"] })], {
    tasks: { T1: [{ shell: `echo candidate > a.txt && ${COMMIT} candidate`, result: { ok: true, summary: "candidate" } }] },
  });
  writeFileSync(join(tickmarkrDir(repo), "config.yaml"), [
    "concurrency: 1", "routing: { escalateTier: 'off', floors: { implement: cheap } }",
    "judge: { adapter: primary, model: primary }", "review: { policy: full, timeoutMs: 5000 }",
    "gates: { test: 'true' }", "visibility: { llm: pane }", "",
  ].join("\n"));
  const author = { ...fake.channels(DEFAULT_CONFIG)[0]!, tier: "cheap" as const };
  vi.spyOn(fake, "channels").mockReturnValue([author]);
  const primary = new SemanticSeat(scriptPath, "primary");
  const reviewer = new SemanticSeat(scriptPath, "reviewer");
  const adapters = [fake, primary, reviewer];

  // Give the earlier ruling the same cited blob while leaving HEAD for the worker's patch.
  const git = (args: string[], input?: string, env = process.env) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", input, env }).trim();
  const baseRef = git(["rev-parse", "HEAD"]);
  const env = { ...process.env, GIT_INDEX_FILE: join(repo, ".git", "prior-index") };
  git(["read-tree", "HEAD"], undefined, env);
  const blob = git(["hash-object", "-w", "--stdin"], "candidate\n");
  git(["update-index", "--add", "--cacheinfo", `100644,${blob},a.txt`], undefined, env);
  const tree = git(["write-tree"], undefined, env);
  const prior = git(["commit-tree", tree, "-p", baseRef, "-m", "prior judgment"]);
  git(["update-ref", "refs/tickmarkr/test-prior", prior]);

  const journal = Journal.create(repo, runId);
  const graph = loadGraph(repo);
  journal.append("run-start", undefined, { baseRef, commands: { test: "true" }, graphDefinitionHash: graphDefinitionHash(graph) });
  journal.append("gate-result", "T1", { gate: "acceptance", pass: true, details: "earlier pass",
    judgment: { commit: prior, judge: "earlier:earlier", criteria: [
      { id: "c1", key: gates.judgmentSubjectKey(graph.tasks[0]!, "done"), met: true, paths: ["a.txt"] },
    ] } });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));

  const original = gates.runGates;
  const published: string[] = [];
  const battery = vi.spyOn(gates, "runGates").mockImplementation((task, ctx, ...rest) => {
    let reviewPublished!: () => void;
    const publishedReview = new Promise<void>((resolve) => { reviewPublished = resolve; });
    return original(task, {
      ...ctx,
      // Fix the role pools independently so the real judge draw can only adjudicate with
      // the author, while the review can still publish from its own independent seat.
      judgeChannels: ctx.judgeChannels?.filter((seat) => seat.adapter !== "reviewer"),
      channels: ctx.channels.filter((seat) => seat.adapter === "fake" || (review !== "no-seat" && seat.adapter === "reviewer")),
      onGate: async (event) => {
        if (event.phase === "note" && event.name === "judge-disagreement" && task.gates.includes("review")) {
          let timeout: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([publishedReview, new Promise<never>((_, reject) => {
              timeout = setTimeout(() => reject(new Error("review publication timed out")), 10_000);
            })]);
          } finally {
            clearTimeout(timeout);
          }
        }
        if (event.phase === "end") {
          if (event.gate === "review") {
            // Drive the other published sibling shapes at the event seam shared with settlement.
            if (review === "green") Object.assign(event.result, { pass: true, details: "approved" });
            if (review === "no-verdict" && task.gates.includes("acceptance")) {
              Object.assign(event.result, { details: "review did not deliver a verdict",
                meta: { ...event.result.meta, findings: undefined, infra: true, noVerdict: true, cause: "silent" } });
            }
            if (review === "diff-cap") {
              const cap = checkDiffCap("review", 1024, 512)!;
              Object.assign(event.result, { ...cap, meta: { verification: event.result.meta?.verification, ...cap.meta } });
            }
          }
          if (event.gate === "acceptance" && legacyPrimaryFlag && event.result.meta?.cause === cause) {
            event.result.meta.judgeIndependent = false;
          }
          published.push(event.gate);
        }
        await ctx.onGate?.(event);
        if (event.phase === "end" && event.gate === "review") reviewPublished();
      },
    }, ...rest);
  });
  const resume = () => runDaemon(repo, { adapters, runId, resume: true, driver: new SubprocessDriver() });
  expect((await resume()).human).toEqual(["T1"]);
  const rows = (event: string) => journal.read().filter((row) => row.event === event && row.taskId === "T1");
  const result = (gate: string) => rows("gate-result").filter((row) => row.data.gate === gate).at(-1)!;
  const park = () => {
    const { events, sourceIndexes } = readJournalEvents(journal);
    return newestPark(events, "T1", sourceIndexes)!;
  };
  return { repo, journal, rows, result, park, resume, published, battery };
}

test("a production round with an adjudicator independence park and a material review red parks on the review and keeps the acceptance cause on disk", async () => {
  const { rows, result, park, published } = await round("material");
  expect(published.indexOf("review")).toBeLessThan(published.indexOf("acceptance"));
  expect(rows("gate-result").slice(-2).map((row) => row.data.gate)).toEqual(["acceptance", "review"]);
  expect(result("acceptance").data).toMatchObject({ pass: false, infra: true, cause, details: explanation });
  expect(result("review").data).toMatchObject({ pass: false, findings: [expect.objectContaining({ class: "review:material" })] });
  expect(park()).toMatchObject({ kind: "gate-fail", failedGate: "review", reason: expect.stringContaining("wrong value") });
  expect(rows("task-dispatch")).toHaveLength(1);
}, 60_000);

test("a material review red beside an adjudicator independence park counts as the failed gate and spends the review round budget after a park recheck and a resume", async () => {
  const { repo, journal, rows, result, park, resume, battery } = await round("material");
  const spent = () => reviewRoundsSinceApproval(journal.read(), "T1", decisiveReviewRounds);
  expect(spent()).toBe(1);
  await approve([runId, "T1", "--recheck", "--on-red", "park", "--by", "op"], repo);
  await resume();
  expect(rows("task-human").at(-1)?.data).toMatchObject({ firstRedGate: "review", reason: expect.stringContaining("recheck red on review") });
  expect(park().failedGate).toBe("review");
  expect(spent()).toBe(1);

  // Lose the settlement after the battery record, preserving both siblings on disk.
  const all = journal.read();
  const end = all.map((row) => row.event).lastIndexOf("recheck-battery");
  expect(end).toBeGreaterThan(all.map((row) => row.event === "gate-result" && row.data.gate === "review").lastIndexOf(true));
  writeFileSync(join(journal.dir, "journal.jsonl"), all.slice(0, end + 1).map((row) => JSON.stringify(row)).join("\n") + "\n");
  const calls = battery.mock.calls.length;
  await resume();
  expect(battery).toHaveBeenCalledTimes(calls);
  expect(result("acceptance").data).toMatchObject({ cause });
  expect(park()).toMatchObject({ kind: "gate-fail", failedGate: "review" });
  expect(spent()).toBe(1);
  expect(rows("task-dispatch")).toHaveLength(1);
}, 120_000);

test("the journaled rows of an adjudicator independence park carry the cause on acceptance and each debt on the row that owes it", async () => {
  const missing = await round("no-verdict");
  expect(missing.result("acceptance").data).toMatchObject({ cause, skipped: true, gateOwed: "acceptance" });
  expect(missing.result("acceptance").data).not.toHaveProperty("testOwed");
  expect(missing.result("test").data).toMatchObject({ pass: true });
  expect(missing.result("test").data).not.toHaveProperty("gateOwed");
  vi.restoreAllMocks();

  const green = await round("green");
  expect(green.result("acceptance").data).toMatchObject({ cause });
  expect(green.result("acceptance").data).not.toHaveProperty("gateOwed");
  expect(green.result("test").data).toMatchObject({ skipped: true, gateOwed: "test", testOwed: true });
  expect(green.result("review").data).not.toHaveProperty("testOwed");
}, 120_000);

test("plain status and the run report of an adjudicator independence park show its own cause and never a failed launch or the primary judge message", async () => {
  const { repo, park, result } = await round("green", true);
  expect(park()).toMatchObject({ kind: "infra", reason: expect.stringContaining(explanation) });
  expect(result("acceptance").data).toMatchObject({ judgeIndependent: false, cause });
  for (const [surface, output] of [["status", await status([runId], repo)], ["report", await report([runId, "--md"], repo)]]) {
    expect(output, surface).toContain(explanation);
    expect(output).not.toMatch(/failed launch|seat-launch-failed|judge not independent/i);
  }
}, 60_000);

test("a review refusal published beside an adjudicator independence park keeps the review gate-fail park its reviewer repair and review-targeted actions with the acceptance cause on disk", async () => {
  const refusal = await round("no-seat");
  const parked = refusal.park();
  expect(parked).toMatchObject({ kind: "gate-fail", failedGate: "review" });
  expect(refusal.result("review").data).toMatchObject({ noEligibleReviewer: true });
  expect(parked.reason).toMatch(/review (model|seat)|reviewer/i);
  expect(refusal.result("acceptance").data).toMatchObject({ cause, details: explanation });
  expect(decisionCommands(runId, "T1", parked).commands.map(({ verb, command }) => [verb, command.includes("--gate review")]))
    .toEqual(expect.arrayContaining([["waive", true], ["uphold", true], ["recheck", true]]));
  vi.restoreAllMocks();

  const capped = await round("diff-cap");
  expect(capped.park()).toMatchObject({ kind: "diff-cap", failedGate: "review", reason: expect.stringContaining("raise gates.diffCap") });
  expect(capped.result("acceptance").data).toMatchObject({ cause });
}, 120_000);
