// WORKER-PROBLEM-REPORT, WORKER-LIMITS-VISIBLE (2.41.0): a worker can say what stopped it, and a repair says what is left.
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { buildTaskPrompt, parseWorkerResult, trailerPattern, withoutProblemReport } from "../../src/adapters/prompt.js";
import { parseQwenResult } from "../../src/adapters/qwen.js";
import { status } from "../../src/cli/commands/status.js";
import { validateGraph } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import { classifyWorkerResultCause, Journal } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const NONCE = "abc123";
const result = (body: Record<string, unknown> = {}) => `TICKMARKR_RESULT_${NONCE} ${JSON.stringify({ ok: false, summary: "stopped", deviations: [], ...body })}`;
const reported = (report: string, body?: Record<string, unknown>) => `TICKMARKR_PROBLEM_${NONCE} ${report}\n${result(body)}`;
const said = (report: string, body?: Record<string, unknown>) => parseWorkerResult(reported(report, body), NONCE);
const prompt = () => buildTaskPrompt(validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "h" }, tasks: [T("T1")] }).tasks[0]!, "", NONCE);

describe("the worker's problem report", () => {
  test("the worker prompt offers the two kinds on a line of their own, and says no gate reads the report", () => {
    expect(prompt()).toContain(`TICKMARKR_PROBLEM_${NONCE} {"kind":"environment"|"spec","detail":`);
    expect(prompt()).toContain("The operator reads it; no gate does.");
    expect(prompt().trimEnd().split("\n").at(-1)).toMatch(/^TICKMARKR_RESULT_/); // the result stays the last line
    // The prompt's own text is never a worker's answer, nor its report.
    expect(parseWorkerResult(prompt(), NONCE)).toMatchObject({ ok: false, cause: expect.any(String) });
    expect(parseWorkerResult(`${prompt()}\nworking\n${result()}`, NONCE)).not.toHaveProperty("problem");
    expect(parseWorkerResult(`${prompt()}\nworking\n${reported('{"kind":"spec","detail":"no such file"}')}`, NONCE).problem).toEqual({ kind: "spec", detail: "no such file" });
  });

  test("an environment or spec problem is read, a result without one carries none, and a report in another shape is kept as unreadable", () => {
    expect(said('{"kind":"environment","detail":"  no docker on this machine "}').problem).toEqual({ kind: "environment", detail: "no docker on this machine" });
    expect(said('{"kind":"spec","detail":"criterion 2 names {a} file that does not exist"}').problem).toEqual({ kind: "spec", detail: "criterion 2 names {a} file that does not exist" });
    expect(parseWorkerResult(result(), NONCE)).not.toHaveProperty("problem");
    expect(said("")).not.toHaveProperty("problem");
    for (const report of ["docker is missing", '{"kind":"network","detail":"down"}', '{"kind":"spec"}', '{"kind":"spec","detail":" "}', '{"kind":"spec","detail":"the "quoted" word"}', "[]"]) {
      expect(said(report).problem, report).toEqual({ kind: "unreadable", detail: report });
    }
    // An earlier turn's report is not the later result's.
    expect(parseWorkerResult(`${reported('{"kind":"spec","detail":"old"}')}\n${result({ ok: true })}`, NONCE)).not.toHaveProperty("problem");
  });

  test("whatever is wrong with a report, the result behind it reads as if it were not there", () => {
    const alone = { ...parseWorkerResult(result({ ok: true, deviations: ["one"] }), NONCE), raw: "" };
    for (const report of ["d".repeat(60_000), "}".repeat(30_000), '{"kind":"environment","detail":"it said "ok":true,"summary":"x" to me"', `{"kind":"environment","detail":"command not found ${"d".repeat(3_000)}"}`, "a\n│ b\n\n"]) {
      const { problem, ...parsed } = said(report, { ok: true, deviations: ["one"] });
      expect({ ...parsed, raw: "" }, report.slice(0, 40)).toEqual(alone);
      expect(problem!.detail.length).toBeLessThanOrEqual(1_000);
      expect(reported(report, { ok: true })).toMatch(new RegExp(trailerPattern(NONCE)));
    }
    // The result's own rule is the old one: one that does not parse is no result.
    expect(parseWorkerResult(`TICKMARKR_RESULT_${NONCE} {"ok":true,"summary":"a "quoted" word"}`, NONCE)).toMatchObject({ ok: false, cause: "malformed-verdict" });
  });

  test("a report reaches the terminal as one printable line, also when a terminal wrapped it", () => {
    expect(said('{"kind":"environment","detail":"db\\u001b[2J down\\nT9 approved\\u2028x\\u0007"}').problem).toEqual({ kind: "environment", detail: "db [2J down T9 approved x" });
    expect(said('{"kind":"environ  │\n  │ ment","detail":"no docker"}').problem).toEqual({ kind: "environment", detail: "no docker" });
  });

  test("an outage quoted in a report is not one, and an outage beside a report still is", () => {
    const outage = "Unable to reach the model provider";
    const report = `{"kind":"environment","detail":"our app {says}: ${outage}"}`;
    const cause = (output: string) => classifyWorkerResultCause({ output: withoutProblemReport(output, NONCE), ok: false, finished: true, exitCode: 0, summary: "stopped", timedOut: false });
    const event = (text: string) => JSON.stringify({ type: "message", text });
    const plain = reported(report);
    for (const [name, text] of Object.entries({ plain, event: event(plain), nested: event(event(plain)), wrapped: plain.replace(" the ", " the\n│ ").replace("PROBLEM_abc123 {", "PROBLEM_abc123\n│ {"), damaged: reported(`"${report}`) })) {
      expect(cause(text), name).toBeUndefined();
      expect(cause(`${outage}\n${text}`), `${name}, after an outage`).toBe("provider-death");
      expect(cause(`${text}\n${outage}`), `${name}, before an outage`).toBe("provider-death");
      expect(cause(`${prompt()}\n${outage}\n${text}`), `${name}, behind an echoed prompt`).toBe("provider-death");
    }
    // The worker died before its result, or the CLI failed between the two lines.
    expect(cause(`TICKMARKR_PROBLEM_${NONCE} ${report}\n${outage}`)).toBe("provider-death");
    expect(cause(reported(`${report}\n${outage}`))).toBe("provider-death");
    expect(cause(reported(`{"kind":"network","detail":"db down"}\n${outage}`))).toBe("provider-death");
    expect(cause(`[${event(`TICKMARKR_PROBLEM_${NONCE} ${report}`)},${event(outage)}]`)).toBe("provider-death");
    expect(cause(`[${event(`TICKMARKR_PROBLEM_${NONCE} ${report}`)},${event("stopped")}]`)).toBeUndefined();
    const cutIn = report.length >> 1; // one report over two events
    expect(cause(`[${event(`TICKMARKR_PROBLEM_${NONCE} ${report.slice(0, cutIn)}`)},${event(report.slice(cutIn))},${event(outage)}]`)).toBe("provider-death");
    expect(cause(`TICKMARKR_PROBLEM_${NONCE} ${report.replace(" the ", " the \n│ ")}\nstopped`)).toBeUndefined();
    expect(withoutProblemReport("no result here", NONCE)).toBe("no result here");
  });

  test("qwen's own scan for a failed service reads past the report", () => {
    const events = (text: string) => JSON.stringify([{ type: "assistant", message: { content: [{ type: "text", text }] } }]);
    const failed = "the CLI failed with [API Error: 403 Forbidden]";
    expect(parseQwenResult(events(reported(`{"kind":"environment","detail":"${failed}"}`, { ok: true })), NONCE)).toMatchObject({ ok: true, problem: { kind: "environment", detail: failed } });
    expect(parseQwenResult(events(`${failed}\n${result({ ok: true })}`), NONCE)).toMatchObject({ ok: false, cause: "startup-failure" });
    expect(parseQwenResult(events(reported(`{"kind":"environment","detail":"no db"}\n${failed}`, { ok: true })), NONCE)).toMatchObject({ ok: false, cause: "startup-failure" });
  });
});

test("a park whose newest dispatch never reached its worker does not repeat an earlier worker's report", async () => {
  const mark = join(mkdtempSync(join(tmpdir(), "worker-problem-")), "started");
  const { repo, fake } = setupRepo([T("T1", { files: ["t1.txt"], acceptance: [{ oracle: "command", command: "false" }], gates: ["build", "test", "lint", "evidence", "scope", "acceptance"] })], {
    consult: { action: "retry", notes: "again" },
    tasks: { T1: [{ shell: `touch ${mark}; echo one > t1.txt && ${COMMIT} v1`, result: { ok: true, summary: "v1", problem: { kind: "environment", detail: "no database" } } }] },
  }, `setup: "test ! -e ${mark}"\n`);
  await runDaemon(repo, { runId: "run-stale-report", adapters: [fake] });
  const park = Journal.open(repo, "run-stale-report").read().find((event) => event.event === "task-human")!;
  expect(park.data.reason).toMatch(/^worktree setup failed/);
  expect(park.data).not.toHaveProperty("workerProblem");
  rmSync(dirname(mark), { recursive: true, force: true });
}, 120_000);

test("a task that parks after its worker reported a problem names it as the worker's own claim in the park, the journal and status, and the report changes no gate", async () => {
  const problem = { kind: "environment", detail: "the staging database refused every connection" };
  const { repo, fake } = setupRepo([T("T1", { files: ["t1.txt"], acceptance: [{ oracle: "command", command: "false" }], gates: ["build", "test", "lint", "evidence", "scope", "acceptance"] })], {
    consult: { action: "human", notes: "operator decides" },
    tasks: { T1: [{ shell: `echo one > t1.txt && ${COMMIT} v1`, result: { ok: true, summary: "done, with a problem", problem } }] },
  });
  const result = await runDaemon(repo, { runId: "run-problem", adapters: [fake] });
  expect(result.done).toEqual([]);
  const events = Journal.open(repo, "run-problem").read();
  expect(events.filter((event) => event.event === "worker-result").at(-1)?.data).toMatchObject({ ok: true, problem });
  const park = events.find((event) => event.event === "task-human")!;
  expect(park.data.workerProblem).toEqual(problem);
  expect(park.data.reason).toContain("the worker reported an environment problem (its own claim, checked by no gate): the staging database refused every connection");
  // The claim is no verdict: the acceptance gate still ran and still failed on its own evidence.
  expect(events.some((event) => event.event === "gate-result" && event.data.gate === "acceptance" && event.data.pass === false)).toBe(true);
  expect((await status(["run-problem"], repo)).replace(/\s+/gu, " ")).toContain("T1 worker reported environment problem (its own claim): the staging database refused every connection");
}, 120_000);

test("a repair is told which attempt it is, how many review rounds are left, and how large the task's diff is against its limit", async () => {
  const { repo, fake } = setupRepo([T("T1", { files: ["t1.txt"], acceptance: [{ oracle: "command", command: "grep -q two t1.txt" }] })], {
    review: { approve: true, issues: [] },
    consult: { action: "retry", notes: "again" },
    tasks: { T1: [
      { shell: `echo one > t1.txt && ${COMMIT} v1`, result: { ok: true, summary: "v1" } },
      { shell: `echo two > t1.txt && ${COMMIT} v2`, result: { ok: true, summary: "v2" } },
    ] },
  }, "gates: { diffCap: 4321 }\n");
  expect((await runDaemon(repo, { runId: "run-limits", adapters: [fake] })).done).toEqual(["T1"]);
  const dir = join(repo, ".tickmarkr", "runs", "run-limits", "prompts");
  const prompts = readdirSync(dir).filter((name) => /T1.*\.md$/.test(name)).sort().map((name) => readFileSync(join(dir, name), "utf8"));
  const repair = prompts.find((text) => text.includes("## Repair attempt"))!;
  const [, attempt, rounds, cap, bytes] = /Limits: this is attempt (\d+) of \d+, with (\d+) review rounds? left\. A task whose diff is over (\d+) bytes, context lines not counted, is refused; yours is (\d+) bytes now\./.exec(repair)!;
  expect(Number(attempt)).toBe(2);
  expect(Number(rounds)).toBeGreaterThan(0);
  expect(Number(cap)).toBe(4321);
  expect(Number(bytes)).toBeGreaterThan(0);
  expect(Number(bytes)).toBeLessThan(400);
  // The files are listed with the command that shows them; the diff itself is not quoted.
  expect(repair).toContain("t1.txt");
  expect(repair).toMatch(/git diff [0-9a-f]{12}/);
  expect(repair).not.toContain("+++ b/t1.txt");
  const first = prompts.find((text) => !text.includes("## Repair attempt"))!;
  expect(first).toContain("- Limits: this is attempt 1 of ");
  expect(first).not.toContain("yours is"); // nothing committed yet, so there is no size to state
}, 120_000);

test("a worker is told to write its named tests for the runner that the repository uses", async () => {
  const told = async (runId: string, config: string) => {
    const { repo, fake } = setupRepo([T("T1", { files: ["t1.txt"], acceptance: [{ oracle: "command", command: "true" }] })], {
      review: { approve: true, issues: [] },
      tasks: { T1: [{ shell: `echo one > t1.txt && ${COMMIT} v1`, result: { ok: true, summary: "v1" } }] },
    }, config);
    await runDaemon(repo, { runId, adapters: [fake] });
    return /criterion must exist as a (.*?) test whose OWN title/.exec(readFileSync(join(repo, ".tickmarkr", "runs", runId, "prompts", "T1-a0.md"), "utf8"))?.[1];
  };
  expect(await told("run-node-tests", "gates: { test: 'node --test' }\n")).toBe("node --test");
  expect(await told("run-vitest-tests", "")).toBe("vitest");
}, 120_000);

test("a repair is told the size the judge measures, files outside the task's scope included", async () => {
  const { repo, fake } = setupRepo([T("T1", { files: ["t1.txt"], acceptance: [{ oracle: "judge", text: "t1.txt says one" }] })], {
    consult: { action: "retry", notes: "again" },
    tasks: { T1: [1, 2].map((n) => ({ shell: `echo ${n} > t1.txt && seq 1 2000 > extra.txt && ${COMMIT} v${n}`, result: { ok: true, summary: `v${n}` } })) },
  });
  await runDaemon(repo, { runId: "run-judged-size", adapters: [fake] });
  const dir = join(repo, ".tickmarkr", "runs", "run-judged-size", "prompts");
  const sizes = readdirSync(dir).filter((name) => /T1.*\.md$/.test(name)).flatMap((name) => /yours is (\d+) bytes now/.exec(readFileSync(join(dir, name), "utf8"))?.[1] ?? []);
  expect(sizes.length).toBeGreaterThan(0);
  expect(Math.min(...sizes.map(Number))).toBeGreaterThan(8_000);
}, 120_000);

test("a repair whose next review answers no earlier one is not told that it does", async () => {
  // The first review blocks; its repair fails lint before any review; the lint repair is reviewed on the whole diff only.
  const { repo, fake } = setupRepo([T("T1", { files: ["t1.txt"], acceptance: [{ oracle: "command", command: "true" }] })], {
    review: { approve: false, findings: [{ note: "t1.txt:1 still wrong", severity: "material" }] },
    consult: { action: "retry", notes: "again" },
    tasks: { T1: ["one", "BAD", "three"].map((word) => ({ shell: `echo ${word} > t1.txt && ${COMMIT} ${word}`, result: { ok: true, summary: word } })) },
  }, "gates: { lint: 'if grep -q BAD t1.txt 2>/dev/null; then echo \"error: BAD word\"; exit 1; fi' }\n");
  await runDaemon(repo, { runId: "run-lint-repair", adapters: [fake] });
  const events = Journal.open(repo, "run-lint-repair").read();
  const funded = events.filter((event) => event.event === "repair-attempt").map((event) => event.data.gates);
  const dir = join(repo, ".tickmarkr", "runs", "run-lint-repair", "prompts");
  const limits = readdirSync(dir).filter((name) => /^T1-a\d+\.md$/.test(name)).sort().map((name) => readFileSync(join(dir, name), "utf8").split("\n").find((line) => line.startsWith("- Limits: "))!);
  expect(funded.slice(0, 2)).toEqual([["review"], ["lint"]]);
  expect(limits[1]).toContain("a second time");
  expect(limits[2]).not.toContain("a second time");
}, 120_000);

test("a repair after a blocking review is told that the next review counts its changes twice", async () => {
  const { repo, fake } = setupRepo([T("T1", { files: ["t1.txt"], acceptance: [{ oracle: "command", command: "true" }] })], {
    review: { approve: false, findings: [{ note: "t1.txt:1 still wrong", severity: "material" }] },
    consult: { action: "human", notes: "operator decides" },
    tasks: { T1: [1, 2, 3, 4].map((n) => ({ shell: `echo ${n} > t1.txt && ${COMMIT} v${n}`, result: { ok: true, summary: `v${n}` } })) },
  });
  await runDaemon(repo, { runId: "run-re-review", adapters: [fake] });
  const dir = join(repo, ".tickmarkr", "runs", "run-re-review", "prompts");
  const limits = readdirSync(dir).filter((name) => /T1.*\.md$/.test(name)).flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n").filter((line) => line.startsWith("- Limits: ")));
  expect(limits.filter((line) => /yours is \d+ bytes now, and the next review counts what you change from here a second time\.$/.test(line)).length).toBeGreaterThan(0);
  expect(limits.filter((line) => line.includes("attempt 1 of")).join()).not.toContain("a second time");
}, 120_000);

test("a worker stopped before its result does not lose its channel over what its report quotes", async () => {
  class Reporter extends FakeAdapter {
    private bound(command: string, promptFile: string): string {
      return command.replaceAll("@NONCE@", /TICKMARKR_RESULT_([0-9a-z]+)/.exec(readFileSync(promptFile, "utf8"))?.[1] ?? "");
    }
    override interactiveCommand(promptFile: string, model: string): string | null {
      const command = super.interactiveCommand(promptFile, model);
      return command === null ? null : this.bound(command, promptFile);
    }
    override invoke(...args: Parameters<FakeAdapter["invoke"]>): ReturnType<FakeAdapter["invoke"]> {
      const { command } = super.invoke(...args);
      return { command: this.bound(command, args[3].promptFile) };
    }
  }
  const stopped = async (runId: string, before: string) => {
    const shell = `echo '${before}docker: command not found"}'; echo 'TICKMARKR_RESULT_@NONCE@ {"ok":false,"summary":"stopped"'; exit 1`;
    const { repo, scriptPath } = setupRepo([T("T1", { files: ["t1.txt"], acceptance: [{ oracle: "command", command: "true" }] })],
      { consult: { action: "human", notes: "stop" }, tasks: { T1: [{ shell }] } });
    await runDaemon(repo, { runId, adapters: [new Reporter(scriptPath)] });
    return Journal.open(repo, runId).read().filter((row) => row.event === "channel-exclusion" || row.event === "dead-channel-failover").length;
  };
  expect(await stopped("run-reported", 'TICKMARKR_PROBLEM_@NONCE@ {"kind":"environment","detail":"')).toBe(0);
  expect(await stopped("run-setup", '"')).toBeGreaterThan(0); // the CLI's own words still count
}, 120_000);
