import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";
import { HcClient } from "../../../src/drivers/hc-client.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { Journal } from "../../../src/run/journal.js";
import { FakeHerdrApp } from "../../helpers/fake-herdr-app.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

test("a host CLI failure raised during a review gate parks the task as infrastructure and never ends it failed", async () => {
  const { repo, fake } = setupRepo([T("T1", { files: ["work.txt"], gates: ["build", "test", "lint", "evidence", "scope", "review"] })], {
    tasks: { T1: [{ shell: `echo kept > work.txt && ${COMMIT} kept`, result: { ok: true, summary: "done" } }] },
  }, "visibility: { llm: pane }\nreview: { required: true }\n");
  const host = new FakeHerdrApp(makeTestTempDir("hc-park-"));
  host.rule({ match: ["server", "status"], exit: 1, stderr: '{"error":{"kind":"offline","message":"core unavailable"}}' });
  const client = new HcClient({ hcBin: host.hc });
  const driver = new SubprocessDriver();
  const read = driver.read.bind(driver);
  driver.read = async (slot, lines) => {
    if (slot.name.startsWith("tickmarkr:review:")) await client.status();
    return read(slot, lines);
  };

  const runId = "run-review-host-cli";
  const summary = await runDaemon(repo, { adapters: [fake], runId, driver, approvalWindowMs: 0 });
  expect(host.hcCalls("server")).toEqual([["server", "status", "--json"]]);
  expect(summary.human).toEqual(["T1"]);
  expect(summary.failed).toEqual([]);
  const rows = Journal.open(repo, runId).read().filter((row) => row.taskId === "T1");
  const ref = rows.find((r) => r.event === "worktree-preserved")?.data.ref;
  expect(ref).toEqual(expect.stringMatching(/^refs\/tickmarkr\/preserved\//));
  expect(execFileSync("git", ["show", `${ref}:work.txt`], { cwd: repo, encoding: "utf8" })).toBe("kept\n");
  expect(rows.find((r) => r.event === "task-human")?.data).toMatchObject({
    kind: "infra", disposition: "transport-uncertain", ref,
    reason: expect.stringMatching(/status response family failed.*exited 1 \(offline\).*hc server status/),
  });
  expect(rows.filter((r) => r.event === "task-failed" || r.event === "repair-attempt")).toEqual([]);
}, 60_000);
