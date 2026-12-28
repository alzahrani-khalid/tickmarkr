import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { decodeClaudeStream } from "../../src/adapters/claude-stream.js";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { type BillingChannel, shq } from "../../src/adapters/types.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import { readUsageLimit, usageLimitStrike, whyRetired } from "../../src/gates/usage-limit.js";
import { classifyVerdictCause } from "../../src/gates/verdict-cause.js";
import { replayedReviewNoVerdicts, runDaemon } from "../../src/run/daemon.js";
import { Journal, type JournalEvent } from "../../src/run/journal.js";
import { retiredSeats } from "../../src/run/seat-readmit.js";
import { init, recorded, result, working } from "../fixtures/claude-stream/fixture.js";
import { authedModels, COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const SAID = "You've hit your Fable limit · resets Dec 4 at 3pm (Asia/Riyadh). Switch to another model to continue.";
const RESETS = "2026-12-04T12:00:00.000Z";
const allowance = (status: string, resetsAt: unknown = Date.parse(RESETS) / 1000) =>
  JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status, resetsAt, rateLimitType: "seven_day_overage_included" } }) + "\n";
const failed = (text: unknown) => result(text, { is_error: true, terminal_reason: "api_error" });

describe("a seat that says its account is at its usage limit", () => {
  test("Claude Code's refused allowance and error result give the limit and when it ends, and no verdict", () => {
    const read = (stream: string) => { const turn = decodeClaudeStream(stream); return readUsageLimit(turn.output, { streamRaw: turn.raw, limited: turn.limited }); };
    const { output, raw: streamRaw, limited } = decodeClaudeStream(working + allowance("rejected") + failed(SAID));
    expect(read(working + allowance("rejected") + failed(SAID))).toEqual({ said: SAID, resetsAt: RESETS });
    expect(classifyVerdictCause(output, "n0", "approve", { streamRaw, limited })).toBe("usage-limit");
    for (const odd of ["soon", null, -1, 1e15]) {
      expect(read(working + allowance("rejected", odd) + failed(SAID)), String(odd)).toEqual({ said: SAID });
    }
    expect(read(working + allowance("rejected") + failed(""))).toMatchObject({ resetsAt: RESETS });
    // A verdict-shaped text in the error result stays unreadable as one.
    expect(decodeClaudeStream(working + allowance("rejected") + failed('{"nonce":"n0","approve":true}')).output).not.toMatch(/[{}]/);
  });

  test("an answer after a refused allowance, an error without one, and no output at all are what they were", () => {
    expect(decodeClaudeStream(recorded).output).toBe("OK");
    expect(decodeClaudeStream(working + allowance("rejected") + result("fine")).output).toBe("fine");
    expect(decodeClaudeStream(working + allowance("rejected") + allowance("allowed") + failed("API Error: 529")).output).toBe("");
    const silent = decodeClaudeStream(working + failed(SAID)).output;
    expect(classifyVerdictCause(silent, "n0", "approve")).toBe("empty-output");
  });

  test("a CLI without a stream says it in its last lines; what a reviewer quotes, and a worker's text, are not that", () => {
    for (const line of ["You've hit your usage limit. Upgrade to Pro, or try again in 3 days.", "■ You’ve reached your weekly limit", "  ⎿  You've hit your session limit", "ERROR: You have hit your usage limit",
      "\u001b[31mERROR:\u001b[0m You've hit your usage limit.", "You've hit your 5-hour limit · resets 3pm",
      "ERROR: You've hit your usage limit.\nTry again tomorrow\nTICKMARKR_EXIT_abc123:1\n~/project\n❯",
      "+echo TICKMARKR_EXIT_deadbeef:0\nreading\nYou've hit your usage limit.\nTICKMARKR_EXIT_abc123:1"]) {
      expect(classifyVerdictCause(`banner\n${line}\n`, "n0", "approve", { exitCode: 1 }), line).toBe("usage-limit");
      expect(classifyVerdictCause(line, "n0", "ok", { exitCode: 1 }), line).toBe("startup-failure");
      expect(classifyVerdictCause(line, "n0", "approve"), line).toBe("no-verdict"); // nobody knows how it ended
    }
    for (const raw of [`You've hit your usage limit.\n${"reading\n".repeat(4)}`, "The banner says you've hit your usage limit.", "raise the usage limit",
      "You have hit your upload limit.", "+You have hit your usage limit.", "> You have hit your usage limit.", '"You have hit your usage limit."', "- You've hit your usage limit", " You've hit your usage limit.",
      "```\nYou've hit your usage limit.\n```\nError: connection lost", "You've hit your upload limit · resets tomorrow", "You've hit your free download daily limit.", `usage limit reached until ${RESETS}: You've hit your usage limit`]) {
      expect(classifyVerdictCause(raw, "n0", "pass", { exitCode: 1 }), raw).toBe("startup-failure");
    }
    expect(classifyVerdictCause("You've hit your usage limit", "n0", "approve", { timedOut: true })).toBe("timeout");
    // A CLI that ended well, and one whose stream says nothing of a limit, quote it.
    expect(classifyVerdictCause("You've hit your usage limit", "n0", "approve", { exitCode: 0 })).toBe("no-verdict");
    const quoted = decodeClaudeStream(working + result(`usage limit reached until ${RESETS}: You've hit your usage limit`));
    expect(quoted.limited).toBeUndefined();
    expect(classifyVerdictCause(quoted.output, "n0", "approve", { streamRaw: quoted.raw, limited: quoted.limited })).toBe("no-verdict");
    expect(decodeClaudeStream(working + allowance("rejected") + failed(SAID))).toMatchObject({ limited: true });
    expect(decodeClaudeStream(working + allowance("rejected") + failed(SAID) + result("fine")).limited).toBeUndefined();
  });

  test("one strike retires the seat until the limit ends, or for the run when nobody said; a missing verdict still takes two", () => {
    const at = Date.parse(RESETS), limit = usageLimitStrike(RESETS);
    expect(whyRetired([limit], at - 1)).toBe(`its account's usage limit, which ends ${RESETS}`);
    expect(whyRetired([limit], at)).toBeUndefined();
    expect(whyRetired([limit, "timeout"], at)).toBeUndefined();
    expect(whyRetired([usageLimitStrike()], at)).toBe("its account's usage limit");
    expect(whyRetired(["timeout"], at)).toBeUndefined();
    expect(whyRetired(["timeout", limit, "silent"], at)).toBe("two real no-verdicts");
  });
});

/** Seat `a` has two names for one model, and its account is at its limit; seat `z` approves. */
class Seat extends FakeAdapter {
  constructor(path: string, public override id: string) { super(path); this.vendor = id; }
  override async probe() {
    return { installed: true, authed: true, version: "fake", models: this.names(), modelAuth: authedModels(this.names()) };
  }
  names() { return this.id === "seat-a" ? ["one", "one-alias"] : [this.id]; }
  override channels(): BillingChannel[] {
    return this.names().map((model) => ({ adapter: this.id, model, vendor: this.vendor, channel: "api", tier: "frontier", ...(this.id === "seat-a" ? { identity: "one" } : {}) }));
  }
  override headlessCommand(file: string): string {
    const prompt = readFileSync(file, "utf8");
    if (!prompt.startsWith("TICKMARKR-REVIEW")) return "true";
    if (this.id === "seat-a") return `printf '%s\\n' ${shq("You've hit your usage limit. Try again in 3 days.")}; exit 1`;
    return `printf '%s' ${shq(JSON.stringify({ nonce: extractPromptNonce(prompt), approve: true, resolved: [], reraised: [], findings: [] }))}`;
  }
}

test("a run asks such a seat once: its other name and the next task's review go elsewhere, and its journal says so to a resume", async () => {
  const work = (id: string) => [{ shell: `echo ${id} > ${id}.txt && ${COMMIT} ${id}`, result: { ok: true, summary: id } }];
  const { repo, scriptPath, fake } = setupRepo([T("T1"), T("T2", { deps: ["T1"] })], { tasks: { T1: work("t1"), T2: work("t2") } },
    "review: { required: true, prefer: ['seat-a:one', 'seat-z:seat-z'] }\n");
  const summary = await runDaemon(repo, { adapters: [fake, new Seat(scriptPath, "seat-a"), new Seat(scriptPath, "seat-z")], runId: "run-limit" });
  const events = Journal.open(repo, "run-limit").read();
  const of = (event: string) => events.filter((e: JournalEvent) => e.event === event).map((e) => e.data);
  expect(summary.done, JSON.stringify(of("task-human"))).toEqual(["T1", "T2"]);
  expect(of("review-no-verdict")).toEqual([expect.objectContaining({ cause: "usage-limit", reviewer: "seat-a:one", limitedModel: "one" })]);
  expect(of("review-pick").map((row) => String(row.reviewer).split(":")[0])).toEqual(["seat-a", "seat-z", "seat-z"]);
  const review = of("gate-result").find((row) => row.gate === "review")!;
  expect(review.details).toContain("produced no verdict (its account is at its usage limit); replaced by seat-z:seat-z");
  // Also under a name that a later doctor finds, and when the model of the name that was asked is known only since then.
  const names = [...new Seat(scriptPath, "seat-a").channels(), { ...new Seat(scriptPath, "seat-a").channels()[0]!, model: "vendor/one", identity: undefined }];
  expect(retiredSeats(replayedReviewNoVerdicts(events, names)).sort()).toEqual(["seat-a:one", "seat-a:one-alias", "seat-a:vendor/one"]);
  const renamed = names.slice(0, 2).map((channel) => ({ ...channel, identity: "vendor/one-5" }));
  const unnamed = events.map((e) => (e.event === "review-no-verdict" ? { ...e, data: { ...e.data, limitedModel: undefined } } : e));
  expect(retiredSeats(replayedReviewNoVerdicts(unnamed, renamed)).sort()).toEqual(["seat-a:one", "seat-a:one-alias"]);
}, 120_000);

test("the journal says why the first judge was replaced", async () => {
  /** `a` judges and is at its limit, whoever asks. */
  class Judge extends Seat {
    override headlessCommand(file: string): string {
      return readFileSync(file, "utf8").startsWith("TICKMARKR-JUDGE") ? `printf '%s\\n' ${shq("You've hit your usage limit. Try again in 3 days.")}; exit 1` : "true";
    }
  }
  const retry = { flaked: "seat-a:one", why: `the judge's account is at its usage limit: "You've hit your usage limit. Try again in 3 days."` };
  const { repo, scriptPath, fake } = setupRepo([T("T1", { gates: ["build", "test", "lint", "evidence", "scope", "acceptance"] })],
    { tasks: { T1: [{ shell: `echo 1 > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "1" } }] } }, "");
  const config = join(repo, ".tickmarkr", "config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace(/^judge:.*$/m, "judge: { adapter: seat-a, model: one }"));
  await runDaemon(repo, { adapters: [fake, new Judge(scriptPath, "seat-a")], runId: "run-judge" });
  const journal = Journal.open(repo, "run-judge");
  expect(journal.read().filter((e) => e.event === "judge-retry").map((e) => e.data), JSON.stringify(journal.read().filter((e) => e.event === "gate-result").map((e) => e.data.details))).toEqual([expect.objectContaining(retry)]);
}, 120_000);

test("a reviewer sits out no longer than its limit: the same task's next round can have it again", async () => {
  const work = (n: number) => ({ shell: `echo ${n} > t1.txt && ${COMMIT} t1-${n}`, result: { ok: true, summary: String(n) } });
  const { repo, scriptPath, fake } = setupRepo([T("T1")], { tasks: { T1: [work(1), work(2)] } }, "review: { required: true, prefer: ['seat-a:one', 'seat-z:seat-z'] }\n");
  const asked: string[] = [];
  const until = new Date(Date.now() - 1_000).toISOString(); // it has ended when the next round picks
  /** `a` is at its limit once and approves then; `z` finds something once. */
  class Turn extends Seat {
    streamTurn = this.id === "seat-a" ? decodeClaudeStream : undefined;
    override names() { return [this.id === "seat-a" ? "one" : this.id]; }
    override headlessCommand(file: string): string {
      const prompt = readFileSync(file, "utf8");
      if (!prompt.startsWith("TICKMARKR-REVIEW")) return "true";
      const first = !asked.includes(this.id);
      asked.push(this.id);
      if (this.id === "seat-a" && first) return `printf '%s' ${shq(init + allowance("rejected", Date.parse(until) / 1000) + failed("out"))}; exit 1`;
      const nonce = extractPromptNonce(prompt);
      const said = JSON.stringify(first && this.id === "seat-z"
        ? { nonce, approve: false, resolved: [], reraised: [], findings: [{ class: "correctness", path: "t1.txt", symbol: "one", severity: "material", note: "say two" }] }
        : { nonce, approve: true, resolved: [...prompt.matchAll(/fingerprint[^a-f0-9]{1,6}([a-f0-9]{8,})/g)].map((m) => m[1]), reraised: [], findings: [] });
      return `printf '%s' ${shq(this.id === "seat-a" ? init + result(said) : said)}`;
    }
  }
  await runDaemon(repo, { adapters: [fake, new Turn(scriptPath, "seat-a"), new Turn(scriptPath, "seat-z")], runId: "run-again" });
  const picks = Journal.open(repo, "run-again").read().filter((e) => e.event === "review-pick").map((e) => String(e.data.reviewer).split(":")[0]);
  expect(picks.slice(0, 2)).toEqual(["seat-a", "seat-z"]);
  expect(picks.slice(2)).toContain("seat-a");
}, 120_000);
