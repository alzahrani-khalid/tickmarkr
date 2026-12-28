// 2.40.0: what a candidate's own full run answers later — the final check on the same commit, and the same work again.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { renderMarkdownRecord, report } from "../../src/cli/commands/report.js";
import { status } from "../../src/cli/commands/status.js";
import { supersededJoins } from "../../src/run/candidate-round.js";
import { CANDIDATE_TIP_PROOF_EVENT, commandWorld, publishedCandidateProof } from "../../src/run/candidate-tip.js";
import { commandsHash, formatSummary, formatTipProof } from "../../src/run/daemon.js";
import { formatJournalNarration, Journal, TASK_REMOVED_EVENT, type JournalEvent } from "../../src/run/journal.js";
import { stackFoldFor } from "../../src/run/stack-publish.js";
import { candidateRun, gates, work } from "../helpers/candidate-run.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

// A busy host would turn a genuine red into a "recorded under heavy load" park; these cases are about the red itself.
vi.mock("node:os", async (original) => ({ ...await original<typeof import("node:os")>(), loadavg: () => [1, 1, 1] }));

test("a live completion publishes the commit its own full test passed on and the final check reuses that one execution", async () => {
  const fx = candidateRun("run-live", { T1: "one" }, "true");
  const summary = await fx.run();
  expect(summary).toMatchObject({ done: ["T1"], tipVerify: "passed", tipProof: { kind: "reused", candidateTask: "T1" } });
  const [merge] = fx.rows("merge");
  const S = fx.git("rev-parse", fx.ref);
  expect(merge!.data).toMatchObject({ commit: S, from: fx.base });
  expect(fx.rows("gate-result", "T1").find((row) => row.data.executionKey === merge!.data.executionKey)?.data).toMatchObject({ gate: "test", pass: true, S });
  expect(fx.ranOn(S)).toBe(1);
  expect(fx.rows("tip-verify").map((row) => row.data)).toEqual([expect.objectContaining({ gate: "test", cached: true, candidateExecution: merge!.data.executionKey })]);
  // Every surface that shows the final check names the task whose run answered it.
  const named = "by task T1's merged-commit run";
  const shown = [formatSummary(summary), formatTipProof(summary.tipProof!), renderMarkdownRecord("run-live", fx.read()),
    formatJournalNarration(fx.rows("tip-verify")[0]!), await report(["run-live"], fx.repo), await status(["run-live"], fx.repo)];
  for (const text of shown) expect(text.replace(/\s+/g, " ")).toContain(named);
  // Every full run the answer rests on states the capacity it was given, and this process must have made them all.
  const history = fx.read();
  const at = history.findIndex((row) => row.event === "merge");
  const { capacity } = history.find((row) => row.event === CANDIDATE_TIP_PROOF_EVENT)!.data;
  const { verification } = history.find((row) => row.event === "candidate-invocation-admission")!.data;
  const commands = history[0]!.data.commands as Record<string, string>;
  const answer = (rows: JournalEvent[]) => publishedCandidateProof(join(fx.repo, ".tickmarkr", "runs", "run-live"), rows, commands, S, capacity as never, verification as never, commandsHash, () => true)?.taskId;
  const unstated = (event: string) => history.map((row) => row.event === event ? { ...row, data: { ...row.data, capacity: undefined } } : row);
  expect(answer(history)).toBe("T1");
  expect(answer(history.filter((row) => row.event !== "candidate-invocation-admission"))).toBeUndefined();
  expect(answer(unstated("candidate-invocation-admission"))).toBeUndefined();
  expect(answer(unstated(CANDIDATE_TIP_PROOF_EVENT))).toBeUndefined();
  // Its own record says npm's hooks were handled differently while it ran, whatever the settings say before and after.
  const other = { ...verification as object, lifecycle: (verification as { lifecycle: string }).lifecycle === "hooks" ? "ignore-scripts" : "hooks" };
  expect(answer(history.map((row) => row.event === "candidate-invocation-admission" ? { ...row, data: { ...row.data, verification: other } } : row))).toBeUndefined();
  expect(answer([...history.slice(0, at), { ...history[0]!, event: "run-resume", data: {} }, ...history.slice(at)])).toBeUndefined();
  // After a restart nobody compared the whole environment, so the final check runs, once, and then carries itself.
  await fx.run(true);
  expect(fx.rows("merge")).toHaveLength(1);
  expect(fx.git("rev-parse", fx.ref)).toBe(S);
  expect(fx.ranOn(S)).toBe(2);
  // A task removed from the graph while its candidate park was half written does not block a later resume.
  const { runId, engagementKey } = fx.rows("stack-leave").at(-1)?.data ?? fx.rows("stack-join").at(-1)!.data;
  const removed = [
    { event: "stack-leave", data: { runId, engagementKey, attempt: 0, joinKey: "gone", dispositionKey: "gone-park", disposition: "park" } },
    { event: TASK_REMOVED_EVENT, data: { cause: "graph-changed", prior: "human", fingerprint: "gone" } },
  ].map((row) => JSON.stringify({ ts: new Date().toISOString(), taskId: "T9", ...row }));
  appendFileSync(join(fx.repo, ".tickmarkr", "runs", "run-live", "journal.jsonl"), removed.join("\n") + "\n");
  await fx.run(true);
  expect(fx.rows("task-human", "T9")).toEqual([]);
  // Another run's reused verdict earlier in the journal does not move this run's proof root.
  const events = fx.read();
  const foreign = { ...events[0]!, event: "gate-result", taskId: "T1", data: { gate: "lint", pass: true, originRunRoot: "/another/run" } } as JournalEvent;
  expect([...stackFoldFor(Journal.open(fx.repo, "run-live"), [events[0]!, foreign, ...events.slice(1)]).executions.keys()]).toEqual([merge!.data.executionKey]);
  expect(fx.ranOn(S)).toBe(2);
}, 180_000);

test("the final check runs again when the published proof is gone, the npm settings differ or a separate final suite is configured", async () => {
  const login = "shopt -q login_shell && git rev-parse HEAD >> '@state/login'; true";
  const lost = candidateRun("run-lost-proof", { T1: "one" }, login);
  await lost.run(false, (row) => {
    if (row.event === "merge") rmSync(join(lost.repo, ".tickmarkr", "runs", "run-lost-proof", "proof"), { recursive: true, force: true });
  });
  const tip = candidateRun("run-tip-suite", { T1: "one" }, "true", "  tipTest: 'true'\n");
  await tip.run();
  const npm = candidateRun("run-npm-config", { T1: "one" }, "true");
  await npm.run(false, (row) => { if (row.event === "merge") writeFileSync(join(npm.repo, ".npmrc"), "fund=false\n"); });
  // The user's own npm settings change while the last merge lands: npm would now hand the command something else.
  const settings = join(makeTestTempDir("candidate-npm-user-"), "npmrc");
  vi.stubEnv("npm_config_userconfig", settings);
  const user = candidateRun("run-npm-user", { T1: "one" }, "true");
  await user.run(false, (row) => { if (row.event === "merge") writeFileSync(settings, "fund=false\n"); });
  vi.unstubAllEnvs();
  for (const fx of [lost, tip, npm, user]) {
    expect(fx.rows("merge")).toHaveLength(1);
    expect(fx.rows("tip-verify").length).toBeGreaterThan(0);
    expect(fx.rows("tip-verify").every((row) => row.data.cached !== true && row.data.candidateTask === undefined)).toBe(true);
  }
  // The final check that did run used the candidate's shell; with the setting off it keeps the login shell.
  const loggedIn = (fx: ReturnType<typeof candidateRun>) => existsSync(join(fx.state, "login")) ? readFileSync(join(fx.state, "login"), "utf8").split("\n") : [];
  const S = lost.git("rev-parse", lost.ref);
  expect(lost.ranOn(S)).toBe(2);
  // Its rows are written together, so each says how long its own command took.
  expect(lost.rows("tip-verify").every((row) => typeof row.data.durationMs === "number")).toBe(true);
  expect(loggedIn(lost)).not.toContain(S);
  const off = candidateRun("run-off", { T1: "one" }, login);
  const config = join(off.repo, ".tickmarkr", "config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("candidateProof: true", "candidateProof: false"));
  expect((await off.run()).tipProof).toMatchObject({ kind: "fresh" });
  expect(loggedIn(off)).toContain(off.git("rev-parse", off.ref));
}, 300_000);

test("the measured environment follows npm's user and global settings to wherever npm keeps them, and is unknown when npm cannot say", async () => {
  const dir = makeTestTempDir("candidate-npm-global-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const env = { PATH: process.env.PATH, HOME: dir, npm_config_userconfig: join(dir, "npmrc") };
  // The user's own file moves the global one, which no variable shows.
  writeFileSync(join(dir, "npmrc"), `prefix=${join(dir, "global")}\n`);
  const before = await commandWorld(repo, env);
  expect(before).toBeDefined();
  expect(await commandWorld(repo, env)).toBe(before);
  mkdirSync(join(dir, "global", "etc"), { recursive: true });
  writeFileSync(join(dir, "global", "etc", "npmrc"), "fund=false\n");
  expect(await commandWorld(repo, env)).not.toBe(before);
  // So can the project's own file move the user's.
  const team = join(dir, "team-npmrc");
  const plain = { PATH: env.PATH, HOME: dir };
  writeFileSync(join(repo, ".npmrc"), `userconfig=${team}\n`);
  writeFileSync(team, "script-shell=/bin/sh\n");
  const shared = await commandWorld(repo, plain);
  expect(shared).toBeDefined();
  writeFileSync(team, "script-shell=/bin/false\n");
  expect(await commandWorld(repo, plain)).not.toBe(shared);
  // And that file can in turn move the global one, whose later change counts from then on.
  writeFileSync(team, `prefix=${join(dir, "new")}\n`);
  const redirected = await commandWorld(repo, plain);
  mkdirSync(join(dir, "new", "etc"), { recursive: true });
  writeFileSync(join(dir, "new", "etc", "npmrc"), "script-shell=/bin/false\n");
  expect(await commandWorld(repo, plain)).not.toBe(redirected);
  // A global file that itself names another prefix is still the one npm loaded.
  const own = join(dir, "own-npmrc");
  const managed = { ...env, npm_config_globalconfig: own };
  writeFileSync(own, `prefix=${join(dir, "elsewhere")}\nscript-shell=/bin/sh\n`);
  const first = await commandWorld(repo, managed);
  writeFileSync(own, `prefix=${join(dir, "elsewhere")}\nscript-shell=/bin/false\n`);
  expect(await commandWorld(repo, managed)).not.toBe(first);
  // npm hides a token from its list, and an environment that asks for JSON would hide the file as well.
  const json = { ...managed, npm_config_json: "true" };
  writeFileSync(own, "//registry.example.test/:_authToken=one\n");
  const signedIn = await commandWorld(repo, json);
  expect(signedIn).toBeDefined();
  writeFileSync(own, "//registry.example.test/:_authToken=two\n");
  expect(await commandWorld(repo, json)).not.toBe(signedIn);
  // One kept inside the checkout may differ on the merged commit, whether or not it is there yet.
  expect(await commandWorld(repo, { PATH: env.PATH, HOME: dir, npm_config_userconfig: ".ci/npmrc" })).toBeUndefined();
  writeFileSync(join(repo, ".npmrc"), "prefix=./tools\n");
  expect(await commandWorld(repo, plain)).toBeUndefined();
  // A check runs without some variables, so a place that one of them names may be another place there.
  writeFileSync(join(repo, ".npmrc"), `userconfig=${dir}/\${TEST?}team-npmrc\n`);
  expect(await commandWorld(repo, { ...plain, TEST: "ci-" })).toBeUndefined();
  writeFileSync(join(repo, ".npmrc"), `"userconfig"=${dir}/\${TEST?}team-npmrc\n`);
  expect(await commandWorld(repo, { ...plain, TEST: "ci-" })).toBeUndefined();
  rmSync(join(repo, ".npmrc"));
  expect(await commandWorld(repo, { ...plain, TEST: "ci-", NPM_CONFIG_USERCONFIG: `${dir}/\${TEST?}team-npmrc` })).toBeUndefined();
  writeFileSync(join(repo, ".npmrc"), "userconfig=${HOME}/team-npmrc\n");
  expect(await commandWorld(repo, plain)).toBeDefined();
  rmSync(join(repo, ".npmrc"));
  expect(await commandWorld(repo, plain)).toBeDefined();
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  expect(await commandWorld(repo, { ...env, PATH: `${join(dir, "bin")}:/usr/bin:/bin` })).toBeUndefined();
  // Without an npm on the path a check may still start one of its own.
  expect(await commandWorld(repo, { ...env, PATH: join(dir, "empty") })).toBeUndefined();
});

test.each(["test", "lint"])("a %s failure on the merged result is tested again when a sibling published while its repair ran", async (gate) => {
  const runId = `run-cured-${gate}`;
  const checks = join(makeTestTempDir("candidate-command-"), "ran");
  const needsThree = "if git rev-parse -q --verify HEAD^2 && test -f one.txt && ! test -f three.txt; then echo 'needs three'; exit 1; fi";
  // T1 fails on its merged result until T3 is in. T3 waits for T1's repair to start, so the repair keeps T1's old base,
  // and the repair waits for T3's publication and then hands back the very same work.
  // Its own check is a command in one case and a named test in the other: the runner then gets the name as an argument.
  const suite = `suite() { echo "$(git log -1 --format=%s) $*" >> '${checks}'; echo ' Tests  1 passed (1)'; }; suite`;
  const own = gate === "test" ? { oracle: "command", command: `git log -1 --format=%s >> '${checks}'` } : { oracle: "test", test: "named check" };
  const fx = candidateRun(runId, { T1: "one", T3: "three" }, gate === "test" ? needsThree : suite, "", { gates: [...gates, "acceptance"], acceptance: [own] }, gate === "lint" ? needsThree : "", (state) => ({
    T1: [work("one"), { ...work("one"), shell: `touch '${state}/repairing'; until git cat-file -e refs/heads/tickmarkr/${runId}:three.txt 2>/dev/null; do sleep 0.2; done` }],
    T3: [{ ...work("three"), shell: `until test -f '${state}/repairing'; do sleep 0.2; done; ${work("three").shell}` }],
  }));
  expect((await fx.run()).done.toSorted()).toEqual(["T1", "T3"]);
  const cure = fx.rows("merge", "T3")[0]!.data.commit;
  expect(fx.rows("stack-join", "T1").map((row) => row.data.E)).toEqual([fx.base, cure]);
  expect(new Set(fx.rows("stack-join", "T1").map((row) => row.data.subject)).size).toBe(1);
  if (gate === "test") {
    expect(fx.rows("gate-result", "T1").filter((row) => row.data.gate === "test").map((row) => [row.data.pass, row.data.E])).toEqual([[false, fx.base], [true, cure]]);
  }
  expect(fx.rows("stack-reservation", "T1")).toHaveLength(2);
  expect(fx.rows("gate-replayed", "T1").filter((row) => row.data.gate === gate)).toEqual([]);
  // That check may read the integration branch, so it ran again too.
  expect(readFileSync(checks, "utf8").trim().split("\n").filter((line) => gate === "test" ? line === "one" : /^one .*named check/.test(line))).toHaveLength(2);
}, 240_000);

test("a full run is given up for a new integration parent only while the records still show how it ended", () => {
  const row = (event: string, data: Record<string, unknown>): JournalEvent => ({ ts: "", event, taskId: "T1", data: { joinKey: "J1", ...data } });
  const join1 = row("stack-join", { E: "E1" }), left = row("stack-leave", { disposition: "retry" }), spent = row("stack-reservation", {});
  const none = { executions: new Map(), commandReds: new Set<string>() };
  const failed = { ...none, executions: new Map([["x", { outcome: "failed", job: { joinKey: "J1" } }]]) as never };
  const green = { ...none, executions: new Map([["x", { outcome: "green", job: { joinKey: "J1" } }]]) as never };
  const given = (own: JournalEvent[], proved: Parameters<typeof supersededJoins>[2] = none, E = "E2") => [...supersededJoins(own, E, proved)];
  expect(given([join1, spent, left], failed)).toEqual(["J1"]);
  expect(given([join1, left])).toEqual(["J1"]);
  expect(given([join1, spent, left], { ...none, commandReds: new Set(["J1"]) })).toEqual(["J1"]);
  // Its proof is lost, it never settled, it was parked, or the parent is the same one.
  expect(given([join1, spent, left])).toEqual([]);
  expect(given([join1, spent, left], green)).toEqual([]);
  expect(given([join1, spent], failed)).toEqual([]);
  expect(given([join1, spent, row("stack-leave", { disposition: "park" })], failed)).toEqual([]);
  expect(given([join1, spent, left], failed, "E1")).toEqual([]);
});
