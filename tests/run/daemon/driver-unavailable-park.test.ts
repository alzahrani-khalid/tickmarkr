import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { OrcaError } from "../../../src/drivers/orca.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { worktreePath } from "../../../src/run/git.js";
import { Journal } from "../../../src/run/journal.js";
import { setupRepo, T } from "../../helpers/tmprepo.js";

const runId = "run-orca-refusal";
const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

async function refuseDispatch(
  checkout: "missing" | "dirty" | "clean",
  error: Error = new OrcaError("create", "connection refused", "", { code: "runtime_unavailable" }),
) {
  const { repo, fake } = setupRepo([T("T1")], {});
  const driver = new SubprocessDriver();
  driver.id = "orca";
  if (checkout === "missing") {
    driver.worktree = async () => { throw error; };
  } else {
    driver.slot = async (cwd) => {
      if (checkout === "dirty") writeFileSync(join(cwd, "work.txt"), "uncommitted work\n");
      throw error;
    };
  }
  const summary = await runDaemon(repo, { adapters: [fake], runId, driver, approvalWindowMs: 0 });
  const rows = Journal.open(repo, runId).read().filter(row => row.taskId === "T1");
  const park = rows.find(row => row.event === "task-human")?.data;
  return { repo, summary, rows, park };
}

function expectRetry(reason: unknown) {
  expect(reason).toMatch(/orca/i);
  expect(reason).toContain("runtime_unavailable");
  expect(reason).toContain(`tickmarkr approve ${runId} T1 --recheck`);
}

test("a dispatch refused by an unavailable orca runtime parks the task as infrastructure and preserves its owned checkout under a journaled ref", async () => {
  const { repo, summary, rows, park } = await refuseDispatch("dirty");
  expect(summary.human).toEqual(["T1"]);
  expect(summary.failed).toEqual([]);
  expect(rows.some(row => row.event === "task-failed")).toBe(false);
  const beforePark = rows.slice(0, rows.findIndex(row => row.event === "task-human"));
  const ref = beforePark.find(row => row.event === "worktree-preserved")?.data.ref;
  expect(ref).toEqual(expect.stringMatching(/^refs\/tickmarkr\/preserved\//));
  expect(git(repo, "show", `${ref}:work.txt`)).toBe("uncommitted work\n");
  expect(park).toMatchObject({ kind: "infra", ref });
  expect(park?.reason).toContain(ref);
});

test("the same refusal before any checkout exists parks as infrastructure and records no ref", async () => {
  const { repo, summary, rows, park } = await refuseDispatch("missing");
  expect(summary.human).toEqual(["T1"]);
  expect(summary.failed).toEqual([]);
  expect(park).toMatchObject({ kind: "infra" });
  expect(park).not.toHaveProperty("ref");
  expect(rows.filter(row => row.event === "worktree-preserved" || row.event === "task-failed")).toEqual([]);
  expect(existsSync(worktreePath(repo, `tickmarkr/${runId}--T1`))).toBe(false);
  expect(git(repo, "for-each-ref", "refs/tickmarkr/preserved/")).toBe("");
  expectRetry(park?.reason);
});

test("an orca error with another code whose message quotes the unavailable phrase still ends the task failed", async () => {
  const error = new OrcaError("create", "previous error was runtime_unavailable", "", { code: "selector_not_found" });
  const { summary, rows, park } = await refuseDispatch("clean", error);
  expect(summary.failed).toEqual(["T1"]);
  expect(park).toBeUndefined();
  expect(rows.find(row => row.event === "task-failed")?.data.error).toContain(error.message);
});

test("the unavailable runtime park names the driver its code and the retry", async () => {
  const { repo, rows, park } = await refuseDispatch("clean");
  const head = git(repo, "rev-parse", `tickmarkr/${runId}--T1`).trim();
  const ref = `refs/tickmarkr/preserved/${head}`;
  expect(rows.find(row => row.event === "worktree-preserved")?.data.ref).toBe(ref);
  expect(git(repo, "rev-parse", ref).trim()).toBe(head);
  expect(park).toMatchObject({ kind: "infra", ref });
  expectRetry(park?.reason);
});

test("an unrelated error carrying the same structured code still fails dispatch", async () => {
  const error = Object.assign(new Error("connection refused"), { code: "runtime_unavailable" });
  const { summary, rows, park } = await refuseDispatch("missing", error);
  expect(summary.failed).toEqual(["T1"]);
  expect(park).toBeUndefined();
  expect(rows.find(row => row.event === "task-failed")?.data.error).toContain(error.message);
});
