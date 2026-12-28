// Queue row 620: the failing files of an interrupted full run are run once by themselves before a second full run is spent.
// Zero tokens: fake adapter, subprocess driver and a stand-in runner that writes the production report for the files it is handed.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { afterEach, expect, test, vi } from "vitest";
import * as gateRunner from "../../../src/gates/run-gates.js";
import { readTestHistory, runDaemon } from "../../../src/run/daemon.js";
import { Journal } from "../../../src/run/journal.js";
import { INTERRUPTED_RETRY_EVENT } from "../../../src/run/recovery.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

const [BROKEN, SHAKEN] = ["tests/broken.test.ts", "tests/shaken.test.ts"];

afterEach(() => vi.restoreAllMocks());

/** The first full run of t1.txt is interrupted. `fails` is JavaScript over the file `f`, the text of t1.txt in `work` (empty at the
 * base), whether this is that `first` run, and whether the files run `alone`. It says how the file fails: in its "test", in it with
 * another "message", with another "number", in a "sibling" of it, with evidence that was "cut", in a run that ends with it ("bail"), leaving a file behind ("litter"), or as a whole ("file"); "lost" is a file that never ended. */
async function run(runId: string, fails: string, failing = [BROKEN, SHAKEN], gates: Record<string, unknown> = {}) {
  const dir = makeTestTempDir("tickmarkr-interrupted-alone-");
  const log = join(dir, "calls.log"), bin = join(dir, "vitest");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), args = process.argv.slice(2), all = ${JSON.stringify([BROKEN, SHAKEN])};
const filters = args.filter(a => !a.startsWith('-') && a.endsWith('.test.ts')).map(a => path.relative(process.cwd(), fs.realpathSync(a)));
const files = all.filter(f => !filters.length || filters.includes(f));
if (args[0] === 'list') { console.log(JSON.stringify(files.map(f => ({ file: path.resolve(f) })))); process.exit(0); }
const work = fs.existsSync('t1.txt') ? fs.readFileSync('t1.txt', 'utf8').trim() : '', now = Date.now();
const first = work && !fs.existsSync(${JSON.stringify(log)});
if (work) fs.appendFileSync(${JSON.stringify(log)}, work + ' ' + (filters.join(' ') || 'full') + '\\n');
const [BROKEN, SHAKEN] = all, alone = filters.length > 0;
const fails = f => ${fails};
const inTest = (message, title = 'reads 10ms', more = {}) => f => ({ status: 'failed', tests: { passed: 0, failed: 1, skipped: 0 }, failures: ['FAIL ' + f + ' > ' + title + ': ' + message],
  recordedTests: [{ project: '', file: f, title, messages: [message] }], evidence: [{ test: f + ' > ' + title, text: 'Error: ' + message, ...more }] });
const outcome = { test: inTest('Test timed out in 5000ms.'), message: inTest('expected 1 to be 2'), number: inTest('Test timed out in 6000ms.'), sibling: inTest('Test timed out in 5000ms.', 'reads 100ms'),
  bail: inTest('Test timed out in 5000ms.'),
  litter: f => { fs.writeFileSync('session.json', 'left by the test'); return inTest('Test timed out in 5000ms.')(f); },
  cut: inTest('Test timed out in 5000ms.', 'reads 10ms', { truncated: true }),
  file: f => ({ status: 'failed', tests: { passed: 0, failed: 0, skipped: 1 }, failures: ['FAIL ' + f], recordedTests: [] }) };
const done = f => ({ at: now, ...(outcome[fails(f)]?.(f) ?? { status: 'passed', tests: { passed: 1, failed: 0, skipped: 0 }, recordedTests: [] }) });
const red = files.some(fails);
// The baseline's reporter has its place and its nonce written into it.
const reporter = args.filter(a => a.startsWith('--reporter=')).pop(), source = reporter ? fs.readFileSync(reporter.slice(11), 'utf8') : '';
const baked = (form) => JSON.parse((form.exec(source) || [, '""'])[1]);
const env = process.env, out = env.TICKMARKR_TEST_REPORT || baked(/this[.]path = ("[^"]+")/), nonce = env.TICKMARKR_TEST_NONCE || baked(/nonce: ("[^"]+")/);
fs.writeFileSync(out, JSON.stringify({ nonce, requested: files,
  started: Object.fromEntries(files.map(f => [f, now])), completed: Object.fromEntries(files.filter(f => fails(f) !== 'lost').map(f => [f, done(f)])),
  certificate: { at: now, exitCode: red ? 1 : 0, errors: 0, suiteErrors: 0, diagnostics: [], ...(files.some(f => fails(f) === 'bail') ? { interrupted: true } : {}) } }));
process.exit(red ? 1 : 0);
`, { mode: 0o755 });
  const original = gateRunner.runGates;
  let interrupted = false;
  vi.spyOn(gateRunner, "runGates").mockImplementation((task, ctx, ...rest) => original(task, {
    ...ctx,
    onGate: async (event) => {
      if (!interrupted && event.phase === "end" && event.result.gate === "test" && !event.result.pass) {
        interrupted = true;
        const from = Date.now() - 100_000;
        // An interrupted run is not compared with the baseline, so it names every failure.
        event.result.meta = { ...event.result.meta, failingFiles: failing, failingTests: failing.map((file) => `FAIL ${file} > reads 10ms: Test timed out in 5000ms.`),
          failureEvidence: failing.map((file) => ({ test: `${file} > reads 10ms`, text: "Error: Test timed out in 5000ms." })), failureWindows: [BROKEN, SHAKEN].map((file) => ({ file, from: from - 1_000, to: from + 90_000 })),
          interruptions: [{ kind: "host-suspend", from, to: from + 60_000, wallMs: 60_000, monoMs: 60_000, subtractedMs: 60_000 }] };
      }
      await ctx.onGate?.(event);
    },
  }, ...rest));
  const land = (text: string) => ({ shell: `echo ${text} > t1.txt && ${COMMIT} ${text}`, result: { ok: true, summary: text } });
  const { repo, fake } = setupRepo([T("T1", { files: ["t1.txt", "tests/**"], gates: ["build", "test", "lint", "evidence", "scope"] })],
    { consult: { action: "human", notes: "operator decides" }, tasks: { T1: [land("one"), land("two")] } },
    stringify({ gates: { build: "true", test: `'${bin}' run`, lint: "true", ...gates } }));
  mkdirSync(join(repo, "tests"), { recursive: true });
  for (const file of [BROKEN, SHAKEN]) writeFileSync(join(repo, file), "// run by the stand-in runner\n");
  execFileSync("git", ["add", "tests"], { cwd: repo });
  execFileSync("git", ["commit", "--no-gpg-sign", "-q", "-m", "tests"], { cwd: repo });
  const summary = await runDaemon(repo, { adapters: [fake], runId });
  const journal = Journal.open(repo, runId);
  const events = journal.read().filter((e) => e.taskId === "T1");
  expect(readTestHistory(join(journal.dir, "journal.jsonl"))).toMatchObject({ ok: true });
  const of = (event: string) => events.filter((e) => e.event === event).map((e) => e.data);
  const repair = join(journal.dir, "prompts", "T1-a1.md");
  return { summary, of, repair: existsSync(repair) ? readFileSync(repair, "utf8") : "", calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
}

test("a test that fails again by itself after an interrupted full run goes to the repair without a second full run", { timeout: 120_000 }, async () => {
  const { summary, of, calls, repair } = await run("run-20261228-120000-0000000000000620", "f === BROKEN ? work === 'one' && 'test' : first && 'test'",
    [BROKEN, SHAKEN], { evidenceQuotaBytes: 0 });
  expect(calls.slice(0, 2)).toEqual(["one full", `one ${BROKEN} ${SHAKEN}`]);
  // Its message is that of a time limit, which is otherwise a reason to run a red once more by itself.
  expect(calls.filter((call) => call.startsWith("one "))).toHaveLength(2);
  expect(of("gate-reobserved")).toMatchObject([{ trigger: "interrupted", outcome: "reproduced", files: [BROKEN, SHAKEN], reproducedFiles: [BROKEN],
    evidenceReceipt: { subject: { taskId: "T1", attempt: 0 } } }]);
  expect(of(INTERRUPTED_RETRY_EVENT)).toEqual([]);
  // The repair is asked for the file that is broken, and not for the one the interruption shook.
  expect(of("gate-result").filter((d) => d.gate === "test").slice(0, 2)).toMatchObject([
    { pass: false, disposition: "interrupted" },
    { pass: false, disposition: "behavioral", failingFiles: [BROKEN], selectedTests: [BROKEN, SHAKEN], testExecution: "executed" }]);
  expect(repair).toContain(`${BROKEN} > reads 10ms`);
  expect(repair).not.toContain(`${SHAKEN} > reads 10ms`);
  expect(calls.slice(2)).toContain("two full");
  expect(summary.done).toEqual(["T1"]);
});

test.each([
  ["passes by itself", "first && f === SHAKEN && 'test'", [SHAKEN], "passed"],
  ["fails by itself as a whole", "f === SHAKEN && (first ? 'test' : alone && 'file')", [SHAKEN], "reproduced"],
  ["fails by itself with another message", "f === SHAKEN && (first ? 'test' : alone && 'message')", [SHAKEN], "reproduced"],
  ["fails by itself with another number in its message", "f === SHAKEN && (first ? 'test' : alone && 'number')", [SHAKEN], "reproduced"],
  ["fails by itself in another case of the same test", "f === SHAKEN && (first ? 'test' : alone && 'sibling')", [SHAKEN], "reproduced"],
  ["fails by itself with more evidence than a report holds", "f === SHAKEN && (first ? 'test' : alone && 'cut')", [SHAKEN], "reproduced"],
  ["fails by itself in a run that stopped at the first failure", "f === SHAKEN && (first ? 'test' : alone && 'bail')", [SHAKEN], "reproduced"],
  ["fails again while another one never ends", "first ? 'test' : alone && (f === SHAKEN ? 'test' : 'lost')", [BROKEN, SHAKEN], "reproduced"],
] as const)("a full run whose failing file %s is repeated once, as before", { timeout: 120_000 }, async (_name, fails, failing, outcome) => {
  const { summary, of, calls } = await run("run-20261228-120100-0000000000000620", fails, [...failing]);
  expect(calls.slice(0, 3)).toEqual(["one full", `one ${failing.join(" ")}`, "one full"]);
  expect(of("gate-reobserved")).toMatchObject([{ trigger: "interrupted", outcome, files: failing }]);
  expect(of(INTERRUPTED_RETRY_EVENT)).toHaveLength(1);
  expect(of("worker-launch")).toHaveLength(1);
  expect(summary.done).toEqual(["T1"]);
});

test("no file runs by itself in a checkout in which the interrupted run left something", { timeout: 120_000 }, async () => {
  const { of, calls } = await run("run-20261228-120300-0000000000000620", "f === SHAKEN && (first ? 'litter' : alone && 'test')", [SHAKEN]);
  expect(calls.some((call) => call.includes(SHAKEN))).toBe(false);
  expect(of("gate-reobserved")).toEqual([]);
  expect(of(INTERRUPTED_RETRY_EVENT)).toHaveLength(1);
});

test("an interrupted run of a suite that was red at the base is repeated in full: only that is compared with the base", { timeout: 120_000 }, async () => {
  const { summary, of, calls } = await run("run-20261228-120200-0000000000000620", "f === BROKEN ? 'test' : first && 'test'");
  expect(calls.slice(0, 2)).toEqual(["one full", "one full"]);
  expect(of("gate-reobserved")).toEqual([]);
  expect(of(INTERRUPTED_RETRY_EVENT)).toHaveLength(1);
  expect(summary.done).toEqual(["T1"]);
});
