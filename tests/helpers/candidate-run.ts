// Runs the production daemon with gates.stack.candidateProof on; the test command records the commit it ran on.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { runDaemon, type RunSummary } from "../../src/run/daemon.js";
import { Journal, type JournalEvent } from "../../src/run/journal.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "./tmprepo.js";

export const gates = ["build", "test", "lint", "evidence", "scope"];
export const work = (file: string) => ({ shell: `echo ${file} > ${file}.txt && ${COMMIT} ${file}`, result: { ok: true, summary: file } });

export function candidateRun(runId: string, tasks: Record<string, string>, check: string, extra = "", over: Record<string, unknown> = {}, lint = "",
  script?: (state: string) => Record<string, Array<ReturnType<typeof work>>>) {
  const state = makeTestTempDir("candidate-publication-");
  const trace = join(state, "trace");
  const { repo, scriptPath } = setupRepo(Object.keys(tasks).map((id) => T(id, { gates, ...over })), {
    tasks: script?.(state) ?? Object.fromEntries(Object.entries(tasks).map(([id, file]) => [id, [work(file)]])),
    consult: { action: "human", notes: "parked" },
  }, `concurrency: ${Math.max(2, Object.keys(tasks).length)}\ngates:\n  test: |-\n    git rev-parse HEAD >> '${trace}'; ${check.replaceAll("@state", state)}\n  stack: { candidateProof: true }\n${lint && `  lint: ${JSON.stringify(lint.replaceAll("@state", state))}\n`}${extra}`);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const driver = new SubprocessDriver();
  driver.notify = async () => {};
  const read = () => Journal.open(repo, runId).read();
  return {
    repo, state, git, read, base: git("rev-parse", "HEAD"), ref: `refs/heads/tickmarkr/${runId}`,
    rows: (event: string, taskId?: string) => read().filter((row) => row.event === event && (!taskId || row.taskId === taskId)),
    ranOn: (commit: unknown) => existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter((line) => line === commit).length : 0,
    run: (resume = false, narrate?: (row: JournalEvent) => void): Promise<RunSummary> =>
      runDaemon(repo, { adapters: [new FakeAdapter(scriptPath)], driver, runId, resume, approvalWindowMs: 0, ...(narrate ? { narrate } : {}) }),
  };
}
