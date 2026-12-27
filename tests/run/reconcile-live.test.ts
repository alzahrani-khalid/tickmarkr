import { writeBashEnvFixture } from "../helpers/bash-env.js";
// OBS-17 T2: live reconciliation — the daemon sweeps tickmarkr-owned panes to the journal-derived
// desired set at every safe point, and the herdr driver closes owned-but-undesired panes plus the
// tabs those closes emptied. Foreign panes, operator tabs, and other workspaces are never touched.
import { execSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "vitest";
import { randomUUID } from "node:crypto";
import { LOCAL_RUN, seedEngagement } from "../helpers/local-run.js";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { HerdrDriver } from "../../src/drivers/herdr.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { formatOwnedName, parseOwnedName, type ExecutorDriver, type OwnedName, type Slot, type SlotOpts } from "../../src/drivers/types.js";
import { rolePaneNameFromPrompt } from "../../src/gates/llm.js";
import { graphDefinitionHash, loadGraph, tickmarkrDir } from "../../src/graph/graph.js";
import {
  resetDeadChannelFastKillMsForTests,
  resetHarvestCpuFlatMsForTests,
  resetHarvestSilentMsForTests,
  runDaemon,
  closeLiveSlot,
  setDeadChannelFastKillMsForTests,
  setHarvestCpuFlatMsForTests,
  setHarvestSilentMsForTests,
} from "../../src/run/daemon.js";
import { gitHead } from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { readWatchBoard } from "../../src/run/supervision.js";
import { COMMIT, makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const owned = (role: OwnedName["role"], taskId: string, attempt: number, runId: string) =>
  formatOwnedName({ role, taskId, attempt, runId });

// ---- herdr stub: agent list / pane list backed by files so pane close is observable ------------
interface StubAgent { name?: string; pane_id: string; tab_id: string; workspace_id: string }

function makeReconcileStub(agents: StubAgent[], opts: { listFails?: boolean; listGarbage?: boolean; tabGone?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-reconcile-"));
  const log = join(dir, "log.txt");
  // herdr 0.7.5: reconcile reads ownership off `pane list` labels (not `agent list`). The registry
  // carries "<pane_id>|<tab_id>|<label>|<workspace_id>" so a pane close is observable and reconcile
  // can decide ownership per pane. Nameless shells register an empty label (foreign → never closed).
  const panesFile = join(dir, "panes.txt");
  writeFileSync(panesFile, agents.map((a) => `${a.pane_id}|${a.tab_id}|${a.name ?? ""}|${a.workspace_id}`).join("\n") + "\n");
  const paneList = opts.listFails
    ? "exit 1"
    : opts.listGarbage
      ? "printf 'not json'"
      : `{ printf '{"result":{"panes":['; sep=""; while IFS='|' read -r pid tid label ws; do [ -n "$pid" ] || continue; printf '%s{"pane_id":"%s","tab_id":"%s","label":"%s","workspace_id":"%s"}' "$sep" "$pid" "$tid" "$label" "$ws"; sep=","; done < '${panesFile}'; printf ']}}\\n'; }`;
  const bin = join(dir, "herdr");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
echo "$@" >> '${log}'
case "$1 $2" in
  "pane list") ${paneList} ;;
  "pane rename") printf '%s||%s|wT\\n' "$3" "$4" >> '${panesFile}'; echo '{}' ;;
  "pane split") echo '{"result":{"pane":{"pane_id":"w1:p7"}}}' ;;
  "pane swap") echo '{"result":{"changed":true}}' ;;
  "pane layout") echo '{"result":{"layout":{"area":{"width":220},"panes":[{"pane_id":"wT:pCALLER","rect":{"width":220}}]}}}' ;;
  "tab create") echo '{"result":{"tab":{"tab_id":"w1:tN"},"root_pane":{"pane_id":"w1:p9"}}}' ;;
  "pane close") grep -v "^$3|" '${panesFile}' > '${panesFile}.tmp' 2>/dev/null || :; mv '${panesFile}.tmp' '${panesFile}' 2>/dev/null || :; echo '{}' ;;
  "pane wait-output") exit 0 ;;
  "agent wait") exit 0 ;;
  "pane read") printf 'line1\\nTICKMARKR_EXIT:0\\n' ;;
  "tab close") ${opts.tabGone ? "echo 'tab_not_found' >&2; exit 1" : "echo '{}'"} ;;
  *) echo '{}' ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  return { bin, log: () => readFileSync(log, "utf8") };
}

let _wsPrev: string | undefined;
let _panePrev: string | undefined;
beforeEach(() => {
  _wsPrev = process.env.HERDR_WORKSPACE_ID;
  _panePrev = process.env.HERDR_PANE_ID;
  process.env.HERDR_WORKSPACE_ID = "wT";
  process.env.HERDR_PANE_ID = "wT:pCALLER";
});
afterEach(() => {
  if (_wsPrev !== undefined) process.env.HERDR_WORKSPACE_ID = _wsPrev;
  else delete process.env.HERDR_WORKSPACE_ID;
  if (_panePrev !== undefined) process.env.HERDR_PANE_ID = _panePrev;
  else delete process.env.HERDR_PANE_ID;
});

const RUN = "run-now";
const fleet: StubAgent[] = [
  { name: owned("worker", "T2", 1, RUN), pane_id: "w1:p2", tab_id: "w1:t1", workspace_id: "wT" }, // desired — keep
  { name: owned("worker", "T2", 0, RUN), pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "wT" }, // superseded — close
  { name: owned("worker", "T9", 0, "run-old"), pane_id: "w1:p3", tab_id: "w1:t2", workspace_id: "wT" }, // older run — SPARED since OBS-772 (was: close + tab)
  { name: "orchestrator", pane_id: "w1:p4", tab_id: "w1:t3", workspace_id: "wT" }, // foreign — never
  { pane_id: "w1:p4b", tab_id: "w1:t3", workspace_id: "wT" }, // nameless shell — never
  { name: owned("consult", "T5", 0, RUN), pane_id: "w1:p5", tab_id: "w1:t4", workspace_id: "wT" }, // same-run consult
  { name: owned("worker", "T1", 0, RUN), pane_id: "w2:p6", tab_id: "w2:t5", workspace_id: "wZ" }, // other workspace — never
];

describe("HerdrDriver.reconcile (stubbed binary)", () => {
  // OBS-777 restores this test's original subject with explicit ended-run authority. OBS-772 still
  // protects every older run absent from that set, so no pane age or shared workspace can imply death.
  // It asserted that an owned leftover from an OLDER RUN OF THE SAME REPOSITORY, in the SAME WORKSPACE,
  // is reclaimed. That is not an exotic case: it is OBS-17's FOUNDING one — "a killed daemon can't
  // close its slots" — the entire reason this sweep exists. `owned.runId !== runId` now spares it,
  // because a dead run's orphan and a LIVE run's worker are indistinguishable from a pure fold over a
  // pane listing, and getting that wrong closed a stranger's live workers twice in one night
  // (OBS-769). So the sweep no longer reclaims ANY previous run's panes; they stay up until the
  // operator closes them.
  // This was a suspension, not a narrowing. OBS-777 restores it by having the CALLER pass
  // `opts.endedRunIds` — a Set the daemon computes once at run start from this repository's own
  // `run-end` journals and dead lock holders. The fold stays pure, a foreign repository's runId is
  // never resolvable and so is spared by construction, and no driver learns anything about workspaces.
  test("closes this run's own superseded attempt and an explicitly ended older run's leftover, while only the tabs those closes emptied are reaped", async () => {
    const { bin, log } = makeReconcileStub(fleet);
    const d = new HerdrDriver(bin);
    await d.reconcile(new Set([owned("worker", "T2", 1, RUN)]), RUN, { spareLiveLlm: true, endedRunIds: new Set(["run-old"]) });
    const calls = log();
    expect(calls).toContain("pane close w1:p1"); // superseded attempt of the current run — STILL closes
    expect(calls).toContain("pane close w1:p3"); // OBS-777: the caller proved this older run ended
    expect(calls).toContain("tab close w1:t2");
    expect(calls).not.toContain("tab close w1:t1"); // desired sibling p2 keeps its tab alive
    expect(calls).not.toContain("pane close w1:p2"); // desired
    expect(calls).not.toContain("pane close w1:p4"); // foreign agent (operator's)
    expect(calls).not.toContain("pane close w1:p4b"); // nameless pane
    expect(calls).not.toContain("pane close w1:p5"); // same-run consult spared mid-run (journal-invisible while live)
    expect(calls).not.toContain("pane close w2:p6"); // another workspace — never left
    expect(calls).not.toContain("tab close w1:t3");
    expect(calls).not.toContain("tab close w1:t4");
  });

  test("boundary sweep (no spareLiveLlm) takes same-run consult/judge/review panes too", async () => {
    const { bin, log } = makeReconcileStub(fleet);
    const d = new HerdrDriver(bin);
    await d.reconcile(new Set([owned("worker", "T2", 1, RUN)]), RUN);
    expect(log()).toContain("pane close w1:p5");
    expect(log()).toContain("tab close w1:t4");
  });

  test("a tab already gone at reconcile close is journaled as a successful skip", async () => {
    const runId = "run-tab-gone";
    const { repo } = setupRepo([T("T1")], { tasks: {} });
    const { bin } = makeReconcileStub([
      { name: owned("worker", "T1", 0, runId), pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "wT" },
    ], { tabGone: true });
    const d = new HerdrDriver(bin);
    await d.worktree(repo, `test/${runId}`, await gitHead(repo)); // binds the driver's journal root
    Journal.create(repo, runId).append("run-start", undefined, {});
    await d.reconcile(new Set(), runId);
    const skipped = Journal.open(repo, runId).read().filter((e) => e.event === "tab-reconcile-close-skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.data).toMatchObject({ tabId: "w1:t1", exitCode: 0, reason: "tab_not_found" });
    expect(Journal.open(repo, runId).read().some((e) => e.event === "tab-reconcile-close-failed")).toBe(false);
  });

  test("never throws: herdr gone (agent list fails) and garbage listings both resolve quietly", async () => {
    const dead = new HerdrDriver(makeReconcileStub(fleet, { listFails: true }).bin);
    await expect(dead.reconcile(new Set(), RUN)).resolves.toBeUndefined();
    const garbage = new HerdrDriver(makeReconcileStub(fleet, { listGarbage: true }).bin);
    await expect(garbage.reconcile(new Set(), RUN)).resolves.toBeUndefined();
  });

  test("test: the narrator case reserves its board inside its own repository and adds nothing to the system temp folder", async () => {
    const { bin, log } = makeReconcileStub([]);
    const d = new HerdrDriver(bin);
    const repo = realpathSync(makeRepo());
    const tempState = "/tmp/.tickmarkr";
    const tempBoard = join(tempState, "supervision", `watch-board.${RUN}.json`);
    const tempEntries = () => [tempState, tempBoard].map((path) =>
      lstatSync(path, { bigint: true, throwIfNoEntry: false })?.ctimeNs);
    const before = tempEntries();
    await d.narrator(repo, `tickmarkr status --watch ${RUN}`, RUN);
    expect(readWatchBoard(repo, RUN)).toMatchObject({
      repo, runId: RUN, pane: "w1:p7", name: owned("watch", "run", 0, RUN),
    });
    expect(tempEntries()).toEqual(before);
    expect(log()).not.toContain("pane layout --pane wT:pCALLER"); // v1.99 T2: width never picks the arrangement
    // 6c624ab9: the board is split to the RIGHT of the caller, and the swap is GONE — a right split
    // lands the new pane beside the caller in ONE operation, so there is no second call to verify.
    expect(log()).toContain("pane split wT:pCALLER --direction right --ratio 0.5 --no-focus");
    expect(log()).not.toContain("pane swap"); // nothing to swap: the split already placed it
    expect(log()).toContain(`pane rename w1:p7 ${owned("watch", "run", 0, RUN)}`);
  });
});

// llm.ts retry-suffix fold: a canonical fallback + run-gates' "-r1" stays contract-parseable
test("rolePaneNameFromPrompt folds -r1 on a canonical name into attempt+1", () => {
  const base = owned("judge", "T4", 0, RUN);
  expect(rolePaneNameFromPrompt("TICKMARKR-JUDGE\n## Task T4: x", `${base}-r1`)).toBe(owned("judge", "T4", 1, RUN));
  expect(rolePaneNameFromPrompt("TICKMARKR-JUDGE\n## Task T4: x", base)).toBe(base);
  expect(parseOwnedName(rolePaneNameFromPrompt("TICKMARKR-JUDGE\n## Task T4: x", `${base}-r1`))).not.toBeNull();
});

// C-3 (D-669): the adjudicator hop (-r2) never shares an owned name with the judge-flake retry (-r1).
test("rolePaneNameFromPrompt folds the adjudicator's -r2 into attempt+2, distinct from the -r1 retry", () => {
  const base = owned("judge", "T4", 0, RUN);
  const prompt = "TICKMARKR-JUDGE\n## Task T4: x";
  expect(rolePaneNameFromPrompt(prompt, `${base}-r2`)).toBe(owned("judge", "T4", 2, RUN));
  expect(rolePaneNameFromPrompt(prompt, `${base}-r2`)).not.toBe(rolePaneNameFromPrompt(prompt, `${base}-r1`));
  expect(rolePaneNameFromPrompt(prompt, "judge-fallback-r2")).toBe("judge · T4-r2");
});

// ---- daemon-level: a reconciling fake driver over the subprocess driver -------------------------
// capWaitMs: bound every waitOutput so a post-termination zombie wait (e.g. the judge's 900s
// window polling a closed slot's stale buffer) dies within seconds of the test ending.
function paneWorld(seed: string[] = [], opts: { missClose?: boolean; capWaitMs?: number } = {}) {
  const inner = new SubprocessDriver();
  // keepPanes: forever must survive the daemon's exit snapshot. Once assertions
  // finish, reap only the fixture's own subprocesses without changing the pane log.
  const pending = new Map<string, Slot>();
  onTestFinished(async () => {
    await Promise.all(Array.from(pending.values(), slot => inner.close(slot)));
  });
  const live = new Set<string>(seed); // pane names — canonical when the call site passed `owned`
  const byId = new Map<string, string>();
  const ops: { kind: "slot" | "close"; name: string }[] = [];
  const sweeps: { desired: string[]; closed: string[] }[] = [];
  const driver: ExecutorDriver = {
    id: "pane-world",
    interactive: false,
    async slot(cwd: string, name: string, o?: SlotOpts) {
      const s = await inner.slot(cwd, name);
      pending.set(s.id, s);
      const paneName = o?.owned ? formatOwnedName(o.owned) : name;
      live.add(paneName);
      byId.set(s.id, paneName);
      ops.push({ kind: "slot", name: paneName });
      return s;
    },
    run: inner.run.bind(inner),
    waitOutput: (s, p, t, o) => inner.waitOutput(s, p, opts.capWaitMs ? Math.min(t, opts.capWaitMs) : t, o),
    waitAgentStatus: inner.waitAgentStatus.bind(inner),
    status: inner.status.bind(inner),
    read: inner.read.bind(inner),
    notify: inner.notify.bind(inner),
    async close(s: Slot) {
      const n = byId.get(s.id) ?? s.name;
      ops.push({ kind: "close", name: n });
      if (!opts.missClose) live.delete(n); // missClose: the daemon's close silently fails to reap the pane
      await inner.close(s);
      pending.delete(s.id);
    },
    worktree: inner.worktree.bind(inner),
    async reconcile(desired: Set<string>, activeRunId: string, reconcileOpts) {
      const closed: string[] = [];
      for (const name of live) {
        const owner = parseOwnedName(name);
        if (owner && !desired.has(name)
            && (owner.runId === activeRunId || reconcileOpts?.endedRunIds?.has(owner.runId))) {
          live.delete(name);
          closed.push(name);
        }
      }
      sweeps.push({ desired: [...desired], closed });
    },
  };
  return { driver, live, ops, sweeps };
}

describe("cross-run reconciliation authority", () => {
  test("test: a pane owned by a run with a journalled run-end is closed, while a pane owned by a run with no run-end and a live lock holder is left alone, so reclamation returns without re-arming the cross-run kill", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } },
    );
    const endedRunId = "run-ended-owner";
    const ended = Journal.create(repo, endedRunId);
    ended.append("run-start", undefined, { pid: process.pid });
    ended.append("run-end", undefined, {});
    const liveRunId = "run-live-owner";
    Journal.create(repo, liveRunId).append("run-start", undefined, { pid: process.pid });
    const endedPane = owned("worker", "T9", 0, endedRunId);
    const livePane = owned("worker", "T8", 0, liveRunId);
    const world = paneWorld([endedPane, livePane]);

    await expect(runDaemon(repo, { adapters: [fake], runId: "run-reclaimer", driver: world.driver })).resolves.toMatchObject({ done: ["T1"] });
    expect(world.live.has(endedPane)).toBe(false);
    expect(world.live.has(livePane)).toBe(true);
  });

  test("test: a pane owned by a run whose lock holder is dead and whose journal has no run-end is closed, so a killed daemon's slots are reclaimed rather than left forever", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } },
    );
    const crashedRunId = "run-crashed-owner";
    const dead = spawnSync("true").pid!;
    seedEngagement(Journal.create(repo, crashedRunId), "run-start", { ...LOCAL_RUN, pid: dead });
    const foreign = Journal.create(repo, "run-foreign-owner");
    seedEngagement(foreign, "run-start", { ...LOCAL_RUN, pid: dead });
    seedEngagement(foreign, "run-resume", { pid: dead, host: { id: randomUUID(), name: "other" }, engagementId: randomUUID() });
    const missing = Journal.create(repo, "run-unknown-owner");
    seedEngagement(missing, "run-start", { ...LOCAL_RUN, pid: dead });
    seedEngagement(missing, "run-resume", { ...LOCAL_RUN });
    const foreignPane = owned("worker", "T8", 0, foreign.runId);
    const unknownPane = owned("worker", "T7", 0, missing.runId);
    writeFileSync(join(tickmarkrDir(repo), "graph.lock"), JSON.stringify({ pid: dead, runId: crashedRunId, startedAt: Date.now() }));
    const orphan = owned("worker", "T9", 0, crashedRunId);
    const world = paneWorld([orphan, foreignPane, unknownPane]);

    await expect(runDaemon(repo, { adapters: [fake], runId: "run-dead-reclaimer", driver: world.driver })).resolves.toMatchObject({ done: ["T1"] });
    expect(Journal.open(repo, crashedRunId).read().some((event) => event.event === "run-end")).toBe(false);
    expect(world.live.has(orphan)).toBe(false);
    expect(world.live.has(foreignPane)).toBe(true);
    expect(world.live.has(unknownPane)).toBe(true);
  });
});

describe("daemon reconciliation at safe points (fake adapter, zero tokens)", () => {
  test("resume after a simulated daemon kill closes the orphaned worker pane of the superseded attempt (2026-07-13 scenario)", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } },
    );
    // hand-craft the killed daemon's journal: T1 dispatched, no terminal event, process gone
    const j = Journal.create(repo, "run-kill");
    j.append("run-start", undefined, { baseRef: await gitHead(repo), commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
    j.append("task-dispatch", "T1", { attempt: 0 });
    writeFileSync(join(j.dir, "baseline.json"), JSON.stringify({ commands: {} }));
    // the orphan: the killed process's worker pane, still live, canonically named
    const orphan = owned("worker", "T1", 0, "run-kill");
    const { driver, live, sweeps } = paneWorld([orphan]);
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-kill", resume: true, driver });
    expect(s.done).toEqual(["T1"]); // the resume itself succeeds
    expect(live.has(orphan)).toBe(false); // orphan reaped with zero operator action
    expect(sweeps[0].closed).toContain(orphan); // by the run-resume boundary sweep, before re-dispatch
    expect(sweeps[0].desired).not.toContain(orphan); // run-resume superseded the killed attempt in the fold
  });

  test("quota-failover closes the superseded slot's pane at reroute time", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: "echo 'usage limit reached for this model'; exit 1" }, // no trailer + quota text → failover
        { shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } },
      ] } },
    );
    const { driver, ops } = paneWorld();
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-q", driver });
    expect(s.done).toEqual(["T1"]);
    const a0 = owned("worker", "T1", 0, "run-q");
    const a1 = owned("worker", "T1", 1, "run-q");
    const closeA0 = ops.findIndex((o) => o.kind === "close" && o.name === a0);
    const slotA1 = ops.findIndex((o) => o.kind === "slot" && o.name === a1);
    expect(closeA0).toBeGreaterThanOrEqual(0);
    expect(slotA1).toBeGreaterThanOrEqual(0);
    expect(closeA0).toBeLessThan(slotA1); // closed AT REROUTE TIME, before the failover attempt dispatches
  });

  test("reconciliation catches the superseded quota slot even when its close was missed", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [
        { shell: "echo 'usage limit reached for this model'; exit 1" },
        { shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } },
      ] } },
    );
    const { driver, live, sweeps } = paneWorld([], { missClose: true }); // every daemon close silently fails to reap
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-qmiss", driver });
    expect(s.done).toEqual(["T1"]);
    const a0 = owned("worker", "T1", 0, "run-qmiss");
    expect(live.has(a0)).toBe(false); // a safe-point sweep reaped it anyway
    expect(sweeps.some((sw) => sw.closed.includes(a0))).toBe(true);
    expect(sweeps.at(-1)!.desired).toEqual([owned("watch", "run", 0, "run-qmiss")]); // run-end retains the operator's watch
  });

  test("a reconcile failure (herdr gone mid-run) never fails the run — visibility is cosmetic", async () => {
    const { repo, fake } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } },
    );
    const { driver } = paneWorld();
    driver.reconcile = async () => { throw new Error("herdr gone"); };
    const s = await runDaemon(repo, { adapters: [fake], runId: "run-recfail", driver });
    expect(s.done).toEqual(["T1"]);
    expect(s.failed).toEqual([]);
  });

  test("subprocess driver has no reconcile — the daemon's sweep is a no-op there by construction", () => {
    expect((new SubprocessDriver() as ExecutorDriver).reconcile).toBeUndefined();
  });
});

// ---- v1.54 T2 (OBS-71): daemon signal reaper — a killed daemon closes its own panes -------------
// The daemon registers SIGINT/SIGTERM handlers that close every live slot the run opened, reconcile
// owned panes against an EMPTY desired set, and release the run lock before exiting — journal-silent
// (no run-end), so stop-amend-resume keeps resuming. Tests fire the daemon's own registered handler
// (never process.emit — vitest's listeners must not see a synthetic signal) with an injected exit.
describe("daemon signal reaper (fake adapter, zero tokens)", () => {
  interface FiredState { code: number; liveAtExit: string[]; lockHeldAtExit: boolean }
  interface ReconcileTestTiming {
    now: () => number;
    yield: () => Promise<void>;
  }
  const RECONCILE_FIRE_TIMEOUT_MS = 60_000;
  const SYSTEM_RECONCILE_TIMING: ReconcileTestTiming = {
    now: () => Date.now(),
    yield: () => new Promise<void>((resolve) => setImmediate(resolve)),
  };

  // Runs a daemon on paneWorld, waits until `fireWhen` holds, fires the daemon's SIGTERM handler,
  // and returns the world + the state snapshotted inside the injected exit (the "daemon exits" instant).
  async function terminate(cfg: {
    runId: string;
    tasks: unknown[];
    script: object;
    extraCfg?: string;
    seed?: string[];
    patchFake?: (fake: ReturnType<typeof setupRepo>["fake"]) => void;
    fireWhen: (w: { live: Set<string>; ops: { kind: "slot" | "close"; name: string }[] }) => boolean;
    timing?: ReconcileTestTiming;
  }) {
    const { repo, fake } = setupRepo(cfg.tasks, cfg.script, cfg.extraCfg);
    cfg.patchFake?.(fake);
    const world = paneWorld(cfg.seed ?? [], { capWaitMs: 3_000 });
    world.driver.narrator = async (cwd, _command, id) => {
      const name = owned("watch", "run", 0, id!);
      world.live.add(name);
      world.ops.push({ kind: "slot", name });
      return { id: name, name, cwd };
    };
    const lockPath = join(tickmarkrDir(repo), "graph.lock");
    const before = process.listeners("SIGTERM");
    let fired: FiredState | undefined;
    const run = runDaemon(repo, {
      adapters: [fake], runId: cfg.runId, driver: world.driver,
      exit: (code) => { fired ??= { code, liveAtExit: [...world.live], lockHeldAtExit: existsSync(lockPath) }; },
    });
    run.catch(() => { /* consumed again by the rejects assertion below */ });
    const timing = cfg.timing ?? SYSTEM_RECONCILE_TIMING;
    const deadline = timing.now() + RECONCILE_FIRE_TIMEOUT_MS;
    while (!cfg.fireWhen(world)) {
      if (timing.now() > deadline) throw new Error(`timed out waiting to fire; live: ${[...world.live].join(", ")}`);
      await timing.yield();
    }
    const lockHeldBeforeSignal = existsSync(lockPath);
    const handler = process.listeners("SIGTERM").find((l) => !before.includes(l)) as ((sig: string) => void) | undefined;
    expect(handler, "daemon registered its SIGTERM handler").toBeDefined();
    handler!("SIGTERM");
    await expect(run).rejects.toThrow(/terminated by SIGTERM/);
    while (!fired && timing.now() <= deadline) await timing.yield();
    expect(fired, "the reaper called exit").toBeDefined();
    return { repo, ...world, fired: fired!, lockHeldBeforeSignal };
  }

  const HANG = { shell: "sleep 30" }; // no result → no trailer: the worker slot stays open

  test("test: the reconcile deadline scenario passes under an artificially slowed environment simulation", async () => {
    let nowMs = 0;
    let lagInjected = false;
    const timing: ReconcileTestTiming = {
      now: () => nowMs,
      yield: async () => {
        if (!lagInjected) {
          lagInjected = true;
          nowMs += 30_000;
          return;
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
    };
    const runId = "run-sig-slow-environment";
    const workerPane = owned("worker", "T1", 0, runId);

    const { fired } = await terminate({
      runId,
      tasks: [T("T1")],
      script: { tasks: { T1: [HANG] } },
      fireWhen: ({ live }) => live.has(workerPane),
      timing,
    });

    expect(nowMs).toBe(30_000);
    expect(fired.liveAtExit).not.toContain(workerPane);
  });

  test("a termination signal closes every open worker slot before the daemon exits", async () => {
    const runId = "run-sig-workers";
    const w1 = owned("worker", "T1", 0, runId);
    const w2 = owned("worker", "T2", 0, runId);
    const foreign = "orchestrator"; // judge scope: reap only what this run itself opened
    const { fired } = await terminate({
      runId,
      tasks: [T("T1"), T("T2")],
      script: { tasks: { T1: [HANG], T2: [HANG] } },
      seed: [foreign],
      fireWhen: ({ live }) => live.has(w1) && live.has(w2),
    });
    expect(fired.liveAtExit).not.toContain(w1); // closed BEFORE the exit snapshot
    expect(fired.liveAtExit).not.toContain(w2);
    expect(fired.liveAtExit).toContain(foreign); // foreign pane untouched
    expect(fired.code).toBe(143); // 128 + SIGTERM
  });

  test("test: a termination signal closes every open worker slot every kept gate slot and the run's own board before the injected exit fires with code 143 and no task-dispatch row follows the exit-cause row while under keepPanes forever the board survives whereas the shipped reaper that leaves the board open or dispatches an attempt after exit-cause fails", async () => {
    const runId = "run-sig-gates";
    const workerPane = owned("worker", "T1", 0, runId);
    const judgePane = owned("judge", "T1", 0, runId);
    const { fired, ops, repo } = await terminate({
      runId,
      tasks: [T("T1")],
      script: { tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] } },
      extraCfg: "visibility:\n  llm: pane\n",
      // the judge hangs mid-verdict so its gate slot is open (and the harvested worker slot kept) at signal time
      patchFake: (fake) => {
        const orig = fake.headlessCommand.bind(fake);
        fake.headlessCommand = (pf: string, model: string) =>
          /TICKMARKR-JUDGE/.test(readFileSync(pf, "utf8")) ? "sleep 30" : orig(pf, model);
      },
      fireWhen: ({ live }) => live.has(judgePane),
    });
    const board = owned("watch", "run", 0, runId);
    expect(fired.liveAtExit).not.toContain(judgePane); // the live gate slot closed
    expect(fired.liveAtExit).not.toContain(workerPane); // the kept worker slot closed too
    expect(fired.liveAtExit).not.toContain(board); // the board is a tracked daemon slot too
    expect(fired.code).toBe(143);
    expect(ops.some((o) => o.kind === "close" && o.name === judgePane)).toBe(true);
    const events = Journal.open(repo, runId).read();
    const exitCause = events.findIndex((e) => e.event === "exit-cause");
    expect(exitCause).toBeGreaterThanOrEqual(0);
    expect(events.slice(exitCause + 1).some((e) => e.event === "task-dispatch")).toBe(false);

    const foreverId = "run-sig-board-forever";
    const forever = await terminate({
      runId: foreverId,
      tasks: [T("T1")],
      script: { tasks: { T1: [HANG] } },
      extraCfg: "visibility:\n  keepPanes: forever\n",
      fireWhen: ({ live }) => live.has(owned("worker", "T1", 0, foreverId)),
    });
    expect(forever.fired.liveAtExit).toContain(owned("watch", "run", 0, foreverId));
  });

  test("the signal handler reconciles panes against an empty desired set", async () => {
    const runId = "run-sig-sweep";
    const { fired, sweeps } = await terminate({
      runId,
      tasks: [T("T1")],
      script: { tasks: { T1: [HANG] } },
      fireWhen: ({ live }) => live.has(owned("worker", "T1", 0, runId)),
    });
    // the run-start boundary sweep desires the watch pane (length 1) — only the reaper sweeps to empty
    expect(sweeps.some((sw) => sw.desired.length === 0)).toBe(true);
    expect(fired.liveAtExit).not.toContain(owned("worker", "T1", 0, runId));
  });

  test("a termination signal releases the run lock", async () => {
    const runId = "run-sig-lock";
    const { fired, lockHeldBeforeSignal } = await terminate({
      runId,
      tasks: [T("T1")],
      script: { tasks: { T1: [HANG] } },
      fireWhen: ({ live }) => live.has(owned("worker", "T1", 0, runId)),
    });
    expect(lockHeldBeforeSignal).toBe(true); // held while running
    expect(fired.lockHeldAtExit).toBe(false); // released by the handler itself, before exit
  });

  test("a termination signal writes no run end event", async () => {
    const runId = "run-sig-noend";
    const { repo } = await terminate({
      runId,
      tasks: [T("T1")],
      script: { tasks: { T1: [HANG] } },
      fireWhen: ({ live }) => live.has(owned("worker", "T1", 0, runId)),
    });
    const events = Journal.open(repo, runId).read().map((e) => e.event);
    expect(events).toContain("run-start");
    expect(events).not.toContain("run-end"); // journal-silent: stop-amend-resume must keep resuming
  });

  test("keep panes forever preserves owned panes on termination", async () => {
    const runId = "run-sig-forever";
    const workerPane = owned("worker", "T1", 0, runId);
    const { fired, ops, sweeps } = await terminate({
      runId,
      tasks: [T("T1")],
      script: { tasks: { T1: [HANG] } },
      extraCfg: "visibility:\n  keepPanes: forever\n",
      fireWhen: ({ live }) => live.has(workerPane),
    });
    expect(fired.liveAtExit).toContain(workerPane); // the debug override wins — nothing closed
    expect(ops.some((o) => o.kind === "close" && o.name === workerPane)).toBe(false);
    expect(sweeps.some((sw) => sw.desired.length === 0)).toBe(false); // no empty-set sweep either
    expect(fired.lockHeldAtExit).toBe(false); // the lock is still released
  });

  test("an already closed slot is not closed twice", async () => {
    const runId = "run-sig-once";
    const donePane = owned("worker", "T1", 0, runId);
    const hungPane = owned("worker", "T2", 0, runId);
    const { fired, ops } = await terminate({
      runId,
      tasks: [T("T1"), T("T2")],
      script: { tasks: {
        T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }],
        T2: [HANG],
      } },
      // fire after T1's done-path close already happened, while T2 still hangs
      fireWhen: ({ live, ops }) => ops.some((o) => o.kind === "close" && o.name === donePane) && live.has(hungPane),
    });
    expect(ops.filter((o) => o.kind === "close" && o.name === donePane)).toHaveLength(1); // reap skipped it
    expect(ops.filter((o) => o.kind === "close" && o.name === hungPane)).toHaveLength(1);
    expect(fired.liveAtExit).not.toContain(hungPane);
  });
});


// v1.69 T7: seed-mode pane hygiene parity — a completed seed-mode worker pane is reaped by the
// same reconcile sweep that reaps any other completed worker pane.
describe("seed-mode reconciliation parity (fake adapter, zero tokens)", () => {
  class SeedFakeAdapter extends FakeAdapter {
    id = "seedfake";
    interactiveCommand(): string | null {
      return null;
    }
    interactiveSeed = {
      launch: (model: string) => `launch-tui --model ${model}`,
      readinessMatch: "TUI ready",
      seedLine: (promptFile: string) => `read ${promptFile}`,
    };
    channels() {
      return [{ adapter: "seedfake", vendor: "seed", model: "fake-1", channel: "sub", tier: "frontier" }];
    }
  }

  function makeSeedDriver(nonSeedDelayMs = 0) {
    const inner = new SubprocessDriver();
    const live = new Set<string>();
    const byId = new Map<string, string>();
    const outputById = new Map<string, string>();
    const sweeps: { desired: string[]; closed: string[] }[] = [];
    const closedNames: string[] = [];
    const waitSlices = new Map<string, number>();
    const dispatchReturnedAt = new Map<string, number>();
    const outputArrivedAt = new Map<string, number>();

    const paneTask = (slot: Slot) => parseOwnedName(byId.get(slot.id) ?? slot.name)?.taskId;
    const paneRole = (slot: Slot) => parseOwnedName(byId.get(slot.id) ?? slot.name)?.role;
    const appendOutput = (slot: Slot, output: string) => {
      outputById.set(slot.id, `${outputById.get(slot.id) ?? ""}${output}`);
    };
    const matches = (slot: Slot, pattern: string, regex?: boolean) => {
      const output = outputById.get(slot.id) ?? "";
      return regex ? new RegExp(pattern).test(output) : output.includes(pattern);
    };

    const driver: ExecutorDriver = {
      id: "seed-reconcile",
      interactive: true,
      slot: async (cwd: string, name: string, o?: SlotOpts) => {
        const s = await inner.slot(cwd, name);
        const paneName = o?.owned ? formatOwnedName(o.owned) : name;
        live.add(paneName);
        byId.set(s.id, paneName);
        outputById.set(s.id, "banner\nTUI ready\n> ");
        return { ...s, name: paneName, cwd };
      },
      run: async (s: Slot, cmd: string) => {
        if (cmd.startsWith("launch-tui ")) {
          // launch: banner already in buf
          return;
        }
        if (cmd.startsWith("read ")) {
          const promptFile = cmd.slice(5);
          appendOutput(s, `\n${cmd}\n`);
          execSync(`echo done > done.txt && ${COMMIT} done`, { cwd: s.cwd });
          const nonce = /TICKMARKR_RESULT_([0-9a-z]+)/.exec(readFileSync(promptFile, "utf8"))?.[1] ?? "";
          if (nonce) {
            appendOutput(s, `TICKMARKR_RESULT_${nonce} {"ok":true,"summary":"seeded","deviations":[]}\n`);
          }
          return;
        }
        // gate/consult scripts and regular interactive dispatch scripts
        const m = /^bash '(.+)'$/.exec(cmd);
        if (m) {
          const runScript = () => {
            try {
              appendOutput(s, execSync(`bash ${JSON.stringify(m[1])}`, { cwd: s.cwd, encoding: "utf8" }));
            } catch {
              /* gate failures are reflected in the empty buffer */
            }
            if (paneRole(s) === "worker") outputArrivedAt.set(paneTask(s) ?? s.name, Date.now());
          };
          if (paneRole(s) === "worker" && paneTask(s) === "T2" && nonSeedDelayMs > 0) {
            setTimeout(runScript, nonSeedDelayMs);
            dispatchReturnedAt.set("T2", Date.now());
          } else {
            runScript();
          }
        }
      },
      waitOutput: async (s: Slot, pattern: string, ms: number, o?: { regex?: boolean }) => {
        if (paneRole(s) === "worker" && paneTask(s) === "T2") {
          waitSlices.set("T2", (waitSlices.get("T2") ?? 0) + 1);
        }
        const deadline = Date.now() + ms;
        while (!matches(s, pattern, o?.regex) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(10, Math.max(1, deadline - Date.now()))));
        }
        return matches(s, pattern, o?.regex);
      },
      waitAgentStatus: async () => true,
      status: async () => "unknown",
      read: async (s: Slot, lines: number) => (outputById.get(s.id) ?? "").split("\n").slice(-lines).join("\n"),
      notify: async () => {},
      close: async (s: Slot) => {
        const n = byId.get(s.id) ?? s.name;
        closedNames.push(n);
        live.delete(n);
        return inner.close(s);
      },
      worktree: inner.worktree.bind(inner),
      async reconcile(desired: Set<string>) {
        const closed: string[] = [];
        for (const name of live) {
          if (parseOwnedName(name) && !desired.has(name)) {
            live.delete(name);
            closed.push(name);
          }
        }
        sweeps.push({ desired: [...desired], closed });
      },
    };

    return { driver, live, sweeps, closedNames, waitSlices, dispatchReturnedAt, outputArrivedAt };
  }

  // Repair layer 1/2 — CASE FIXTURE. The pane-reaping case must supply valid work for both worker
  // channels. Its old T2 script returned success without a commit, so the evidence gate journaled
  // a red and the escalation ladder—not pane reconciliation—eventually moved T2 off its fake pin.
  const runSeedSweep = async (runId: string, nonSeedDelayMs = 0) => {
    const { repo, fake, scriptPath } = setupRepo(
      [T("T1"), T("T2", { shape: "chore" }) ],
      {
        tasks: {
          T1: [{ shell: "true", result: { ok: true, summary: "seeded" } }],
          T2: [{ shell: `echo other > other.txt && ${COMMIT} other`, result: { ok: true, summary: "other" } }],
        },
      },
      // OBS-546: no taskTimeoutMinutes here. This test asserts pane REAPING, and it inherited a
      // 0.2-minute value that the daemon turns into a 12s stall window (daemon.ts stallWindowMs).
      // The scripted workers below do real git commits and run the real gate battery, so on a box
      // that is busy — a live run, another suite — 12s expires and a demonstrably-active worker is
      // declared stalled: `s.done` comes back one task short and the failure is charged to whatever
      // diff happens to be under test (measured on runs 1560 and 1591, the second a DOCS task that
      // cannot reach pane sweeping). A wall-clock deadline meeting a loaded box, billed as a content
      // failure — OBS-534's class one layer down, OBS-54's one layer up. Timeout behaviour has its
      // own tests; this one must not depend on how loaded the machine is.
      "visibility:\n  worker: interactive\n  keepPanes: run\n" +
      "routing:\n  map:\n    implement:\n      pin: { via: seedfake, model: fake-1 }\n    chore:\n      pin: { via: fake, model: fake-1 }\n",
    );
    const world = makeSeedDriver(nonSeedDelayMs);
    const summary = await runDaemon(repo, { adapters: [new SeedFakeAdapter(scriptPath), fake], runId, driver: world.driver });
    return { repo, summary, events: Journal.open(repo, runId).read(), ...world };
  };

  test("test: the seed-sweep case's non-seed task reaches done on its own pinned channel at its first attempt and its journal carries no escalation row for that task; a case reaching done only after a consult verdict is discarded as advisory fails", async () => {
    const { summary, events } = await runSeedSweep("run-seed-sweep-first-attempt");

    expect(summary.done).toEqual(["T1", "T2"]);
    const dispatches = events.filter((event) => event.event === "task-dispatch" && event.taskId === "T2");
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]!.data.attempt).toBe(0);
    expect(dispatches[0]!.data.assignment).toMatchObject({ adapter: "fake", model: "fake-1", channel: "sub" });
    const done = events.find((event) => event.event === "task-done" && event.taskId === "T2");
    expect(done?.data).toMatchObject({ attempts: 1, assignment: { adapter: "fake", model: "fake-1", channel: "sub" } });
    expect(events.filter((event) => event.event === "escalation" && event.taskId === "T2")).toHaveLength(0);
    expect(events.filter((event) => event.event === "consult-verdict" && event.taskId === "T2")).toHaveLength(0);
  }, 30_000);

  test("test: that case still ends with both tasks done and both worker panes closed where its worker's output arrives a second after the dispatch call returns; a driver answering inside that call never enters a wait slice at all and fails", async () => {
    const runId = "run-seed-sweep-delayed";
    const { summary, events, live, closedNames, waitSlices, dispatchReturnedAt, outputArrivedAt } = await runSeedSweep(runId, 1_000);

    expect(summary.done).toEqual(["T1", "T2"]);
    expect(events.filter((event) => event.event === "task-dispatch" && event.taskId === "T2"))
      .toHaveLength(1);
    expect(events.filter((event) => event.event === "escalation" && event.taskId === "T2"))
      .toHaveLength(0);
    expect(waitSlices.get("T2")).toBeGreaterThan(0);
    expect(outputArrivedAt.get("T2")! - dispatchReturnedAt.get("T2")!).toBeGreaterThanOrEqual(900);
    const w1 = owned("worker", "T1", 0, runId);
    const w2 = owned("worker", "T2", 0, runId);
    await expect.poll(() => closedNames.includes(w1) && closedNames.includes(w2)).toBe(true);
    expect(live.has(w1)).toBe(false);
    expect(live.has(w2)).toBe(false);
    expect(closedNames).toContain(w1);
    expect(closedNames).toContain(w2);
  }, 30_000);

  test("test: with the daemon's liveness ceilings compressed below that arrival the delayed worker is never concluded dead and the run completes both tasks; a ceiling treating an unmeasurable probe as death kills a worker that is merely slow and fails", async () => {
    const bashEnv = join(makeTestTempDir("tickmarkr-seed-sweep-ps-denied-"), "bash-env");
    writeBashEnvFixture(bashEnv, "ps() { return 1; }\n");
    const priorBashEnv = process.env.BASH_ENV;
    process.env.BASH_ENV = bashEnv;
    setDeadChannelFastKillMsForTests(1_500);
    setHarvestSilentMsForTests(1_500);
    setHarvestCpuFlatMsForTests(1_500);
    try {
      const { summary, events } = await runSeedSweep("run-seed-sweep-liveness", 4_000);
      expect(summary.done).toEqual(["T1", "T2"]);
      expect(events.filter((event) => event.event === "task-dispatch" && event.taskId === "T2"))
        .toHaveLength(1);
      expect(events.filter((event) => event.event === "worker-dead" && event.taskId === "T2")).toHaveLength(0);
      expect(events.filter((event) => event.event === "dead-channel-failover" && event.taskId === "T2"))
        .toHaveLength(0);
      expect(events.some((event) => event.event === "worker-dead-held"
        && event.taskId === "T2" && event.data.reason === "cpu-unmeasurable")).toBe(true);
    } finally {
      resetDeadChannelFastKillMsForTests();
      resetHarvestSilentMsForTests();
      resetHarvestCpuFlatMsForTests();
      if (priorBashEnv === undefined) delete process.env.BASH_ENV;
      else process.env.BASH_ENV = priorBashEnv;
    }
  }, 30_000);

  test("a completed seed-mode attempt's worker pane is closed by the same post-run sweep that closes any other completed worker pane", async () => {
    const runId = "run-seed-sweep";
    const { summary: s, live, sweeps, closedNames } = await runSeedSweep(runId);
    expect(s.done).toEqual(["T1", "T2"]);
    const w1 = owned("worker", "T1", 0, runId);
    const w2 = owned("worker", "T2", 0, runId);
    await expect.poll(() => closedNames.includes(w1) && closedNames.includes(w2)).toBe(true);
    expect(live.has(w1)).toBe(false);
    expect(live.has(w2)).toBe(false);
    expect(closedNames).toContain(w1);
    expect(closedNames).toContain(w2);
    // run-end sweep sees no worker panes left — they were already reaped by the same post-attempt
    // close path every other completed worker pane uses.
    expect(sweeps.at(-1)!.closed).not.toContain(w1);
    expect(sweeps.at(-1)!.closed).not.toContain(w2);
  }, 30_000);
});


test("test: two closes of one live slot overlapping a driver close held open for 500 ms, a task-done close and the termination sweep, reach the driver's close once, and a close that throws leaves the slot in the live set so the next sweep closes it, so a guard that reads the set before the close and deletes after it fails", async () => {
  const slot: Slot = { id: "held", name: "held", cwd: "/tmp" };
  const live = new Set([slot]);
  let calls = 0;
  const driver = { close: async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 500));
  } };
  const taskDone = closeLiveSlot(live, driver, slot);
  expect(calls).toBe(1);
  const terminationSweep = Promise.all([...live].map((s) => closeLiveSlot(live, driver, s)));
  await closeLiveSlot(live, driver, slot); // direct overlapping caller also cannot claim it
  await Promise.all([taskDone, terminationSweep]);
  expect(calls).toBe(1);
  expect(live.has(slot)).toBe(false);

  live.add(slot);
  const failingDriver = { close: async () => {
    calls++;
    if (calls === 2) throw new Error("close failed");
  } };
  await expect(closeLiveSlot(live, failingDriver, slot)).rejects.toThrow("close failed");
  expect(live.has(slot)).toBe(true);
  for (const s of live) await closeLiveSlot(live, failingDriver, s);
  expect(calls).toBe(3);
  expect(live.size).toBe(0);
});
