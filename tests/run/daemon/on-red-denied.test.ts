import { expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { approve } from "../../../src/cli/commands/approve.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import * as baseline from "../../../src/gates/baseline.js";
import * as llm from "../../../src/gates/llm.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { Journal, type JournalEvent } from "../../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../../helpers/tmprepo.js";

const INFRA_EXIT = "echo Error: spawn EAGAIN >&2; exit 1";
const PLAIN_EXIT = "exit 23";
const FINDING = "`t1.txt` line 1 contains one where the spec requires two";
const DISPATCH_ROWS = new Set(["repair-attempt", "repair-dispatch", "task-dispatch", "worker-launch"]);
const taskRows = (rows: JournalEvent[], event: string) => rows.filter((row) => row.taskId === "T1" && row.event === event);

async function recheckFixture(runId: string, exit: string, review = false) {
  const fixture = setupRepo([T("T1", { files: ["t1.txt"], complexity: 8,
    gates: ["build", "test", "lint", "evidence", "scope", ...(review ? ["review"] : [])] })], {
    consult: { action: "human", notes: "operator decides" },
    tasks: { T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "wrote t1" } }] },
  }, stringify({ gates: { build: "true", test: `[ ! -f t1.txt ] || { ${exit}; }`, lint: "true" } }));
  const { repo, fake } = fixture;
  const options = { runId, adapters: [fake], approvalWindowMs: 1 };
  expect((await runDaemon(repo, options)).human).toEqual(["T1"]);
  const journal = Journal.open(repo, runId);
  return async (onRed: "repair" | "park") => {
    await approve([runId, "T1", "--recheck", "--on-red", onRed, "--by", "op"], repo);
    const start = journal.read().length;
    const driver = new SubprocessDriver();
    const notify = vi.spyOn(driver, "notify").mockResolvedValue(undefined);
    const summary = await runDaemon(repo, { ...options, driver, resume: true });
    const rows = journal.read().slice(start);
    expect(taskRows(rows, "recheck-battery").map((row) => row.data.pass)).toEqual([false]);
    return { summary, rows, notices: notify.mock.calls.map(([message]) => message) };
  };
}

test("a recheck with on red repair whose red is an infrastructure result or an unknown class parks with a denied disposition on the journal row and in the operator reason", async () => {
  for (const [runId, command, redClass] of [
    ["run-on-red-infra", INFRA_EXIT, "infrastructure result"],
    ["run-on-red-unknown", PLAIN_EXIT, 'unknown test red class "future-test-class"'],
  ] as const) {
    const recheck = await recheckFixture(runId, command);
    const compare = baseline.compareToBaseline;
    // The unknown class carries the same normal exit receipt as the scripted-exit control.
    const injected = command === PLAIN_EXIT && vi.spyOn(baseline, "compareToBaseline").mockImplementation(async (...args) =>
      (await compare(...args)).map((row) => row.gate === "test" && !row.pass
        ? { ...row, meta: { ...row.meta, classification: "future-test-class" } } : row));
    try {
      const { summary, rows, notices } = await recheck("repair");
      expect(summary.human, runId).toEqual(["T1"]);
      expect(rows.filter((row) => row.taskId === "T1" && DISPATCH_ROWS.has(row.event)), runId).toEqual([]);
      const red = taskRows(rows, "gate-result").find((row) => row.data.gate === "test");
      expect(red?.data.classification, runId).toBe(injected ? "future-test-class" : "infra");
      const parks = taskRows(rows, "task-human");
      expect(parks, runId).toHaveLength(1);
      const reason = `On-red repair was not funded (${redClass})`;
      expect(parks[0]?.data, runId).toMatchObject({ kind: "infra", onRedDisposition: { kind: "denied", class: redClass }, reason: expect.stringContaining(reason) });
      expect(notices.filter((notice) => notice.includes("needs a human")), runId).toEqual([expect.stringContaining(reason)]);
    } finally {
      if (injected) injected.mockRestore();
    }
  }
}, 300_000);

test("an ordinary review red under on red repair funds its repair as before", async () => {
  const transport = vi.spyOn(llm, "runLlmDetailed").mockImplementation(async (_adapter, _model, prompt) => {
    const prior = prompt.match(/## Prior materials this attempt must close\n([\s\S]*?)\n## Diff/)?.[1] ?? "";
    const reraised = [...prior.matchAll(/^Fingerprint: (.+)$/gm)].map((match) => match[1]);
    const finding = { note: FINDING, severity: "material", ...(reraised[0] ? { reraised: reraised[0] } : {}) };
    return { output: JSON.stringify({ nonce: llm.extractPromptNonce(prompt), approve: false, resolved: [], reraised, findings: [finding] }), timedOut: false };
  });
  try {
    const recheck = await recheckFixture("run-on-red-review", "true", true);
    const { rows } = await recheck("repair");
    expect(taskRows(rows, "gate-result").find((row) => row.data.gate === "review")?.data).toMatchObject({ pass: false, details: expect.stringContaining(FINDING) });
    expect(taskRows(rows, "repair-attempt")[0]?.data).toMatchObject({ charge: 1, gates: ["review"], findings: expect.stringContaining(FINDING) });
    expect(taskRows(rows, "task-dispatch")[0]?.data.retryMode).toBe("repair");
    expect(taskRows(rows, "task-human").some((row) => row.data.onRedDisposition !== undefined)).toBe(false);
  } finally {
    transport.mockRestore();
  }
}, 300_000);

test("a scripted test command's plain nonzero exit under on red repair funds its repair as before", async () => {
  const recheck = await recheckFixture("run-on-red-scripted-exit", PLAIN_EXIT);
  const { rows } = await recheck("repair");
  const red = taskRows(rows, "gate-result").find((row) => row.data.gate === "test");
  expect(red?.data).toMatchObject({ pass: false, evidenceReceipt: { termination: { kind: "exit", exitCode: 23 } } });
  expect(red?.data).not.toHaveProperty("classification");
  expect(taskRows(rows, "repair-attempt")[0]?.data).toMatchObject({ charge: 1, gates: ["test"] });
  expect(taskRows(rows, "task-dispatch")[0]?.data.retryMode).toBe("repair");
  expect(taskRows(rows, "task-human").some((row) => row.data.onRedDisposition !== undefined)).toBe(false);
}, 300_000);

test("a recheck that recorded park records no denied disposition on its red park", async () => {
  const recheck = await recheckFixture("run-on-red-park-choice", INFRA_EXIT);
  const { summary, rows, notices } = await recheck("park");
  expect(summary.human).toEqual(["T1"]);
  expect(rows.filter((row) => row.taskId === "T1" && DISPATCH_ROWS.has(row.event))).toEqual([]);
  const parks = taskRows(rows, "task-human");
  expect(parks).toHaveLength(1);
  expect(parks[0]?.data).toMatchObject({ kind: "infra", reason: expect.stringContaining("EAGAIN") });
  expect(parks[0]?.data).not.toHaveProperty("onRedDisposition");
  expect(notices.join("\n")).not.toContain("repair was not funded");
}, 300_000);
