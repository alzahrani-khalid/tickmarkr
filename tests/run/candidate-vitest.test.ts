// 2.40.0: candidate proof on a repository whose real Vitest lists everything below the project folder, worker checkouts included.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { manifestFileCount } from "../../src/gates/test-manifest.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { gates } from "../helpers/candidate-run.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const body = (wait: number) => `import { expect, test } from "vitest";\ntest("one", async () => { await new Promise((done) => setTimeout(done, ${wait})); expect(1).toBe(1); }, 60_000);\n`;

test("worker checkouts created while the starting tests run never raise the number of test files a merged commit has to show (BASELINE-COUNTS-WORKTREES-2390)", async () => {
  const { repo, scriptPath } = setupRepo([T("T1", { gates })], {
    tasks: { T1: [{ shell: `cp tests/a.test.ts tests/b.test.ts && ${COMMIT} b`, result: { ok: true, summary: "b" } }] },
    consult: { action: "human", notes: "parked" },
  }, "gates:\n  test: npx vitest run --configLoader runner\n  stack: { candidateProof: true }\n");
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, "tests", "a.test.ts"), body(4_000));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ type: "module" }));
  execFileSync("sh", ["-c", "grep -qx node_modules .gitignore 2>/dev/null || echo node_modules >> .gitignore; git add -A && git commit -q --no-gpg-sign -m tests"], { cwd: repo });
  symlinkSync(join(import.meta.dirname, "../../node_modules"), join(repo, "node_modules"), "dir");
  const driver = new SubprocessDriver();
  driver.notify = async () => {};
  const summary = await runDaemon(repo, { adapters: [new FakeAdapter(scriptPath)], driver, runId: "run-vitest", approvalWindowMs: 0 });
  const baseline = JSON.parse(readFileSync(join(repo, ".tickmarkr", "runs", "run-vitest", "baseline.json"), "utf8"));
  expect(baseline.commands.test.fileCount).toBe(1);
  expect(summary, JSON.stringify(Journal.open(repo, "run-vitest").read().filter((row) => row.event === "task-human").map((row) => row.data))).toMatchObject({ done: ["T1"], tipVerify: "passed", tipProof: { kind: "reused", candidateTask: "T1" } });
  // The folder itself is what is left out, wherever the copies came from.
  mkdirSync(join(repo, ".tickmarkr", "worktrees.noindex", "left", "tests"), { recursive: true });
  writeFileSync(join(repo, ".tickmarkr", "worktrees.noindex", "left", "tests", "c.test.ts"), body(0));
  expect(await manifestFileCount("npx vitest run --configLoader runner", repo)).toBe(1);
}, 120_000);
