import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parseDocument, stringify } from "yaml";
import { afterEach, expect, test, vi } from "vitest";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import * as baselines from "../../../src/gates/baseline.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { nodeVersions, readNodeRuntimes } from "../../../src/run/node-runtime.js";
import { Journal } from "../../../src/run/journal.js";
import { FORK_CAP_ENV, gitHead, shGitOk, WORKTREES_DIR } from "../../../src/run/git.js";
import { graphDefinitionHash, loadGraph, tickmarkrDir } from "../../../src/graph/graph.js";
import { releaseRunLock } from "../../../src/run/lock.js";
import { NO_TESTS_DECLARATION, COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

// Pass-through fs with cuts at the staged write and the create-only publication.
const fsHooks = vi.hoisted(() => ({
  beforeLink: undefined as ((from: string, to: string) => void) | undefined,
  initialCut: undefined as string | number | undefined,
  torn: "",
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const openSync: typeof actual.openSync = (path, flags, mode) => {
    const fd = actual.openSync(path, flags, mode);
    if (typeof fsHooks.initialCut === "string" && flags === "wx"
      && String(path).startsWith(fsHooks.initialCut + ".") && String(path).endsWith(".tmp")) fsHooks.initialCut = fd;
    return fd;
  };
  const linkSync = ((from: string, to: string) => {
    fsHooks.beforeLink?.(String(from), String(to));
    return actual.linkSync(from, to);
  }) as typeof actual.linkSync;
  const writeFileSync: typeof actual.writeFileSync = (path, body, options) => {
    if (path !== fsHooks.initialCut) return actual.writeFileSync(path, body, options);
    fsHooks.initialCut = undefined;
    fsHooks.torn = String(body).slice(0, 45);
    actual.writeFileSync(path, fsHooks.torn, options);
    throw new Error("initial baseline write cut");
  };
  return { ...actual, linkSync, openSync, writeFileSync };
});

// The red depends on the checkout: a capture of the moved HEAD fingerprints `moved`, which would leave
// the task's `existing` red (measured on the journaled base) fresh and unforgiven.
const commands = {
  build: "true",
  test: "if [ -f head-only.txt ]; then echo 'FAIL tests/moved.test.ts > moved'; else echo 'FAIL tests/existing.test.ts > existing'; fi; echo 'AssertionError: expected one to be two'; exit 1",
  lint: "true",
};
const gated = ["build", "test", "lint", "evidence", "scope"];
const fixture = (status: "human" | "pending", gates: Record<string, string> = commands) => setupRepo(
  [T("T1", { status, files: ["work.txt"], gates: gated })],
  { tasks: { T1: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "landed work" } }] } },
  stringify({ gates }),
);
const rows = (journal: Journal, prefix: string) => journal.read().filter((e) => e.event.startsWith(prefix));
const pristineLeft = (repo: string) => {
  const dir = join(tickmarkrDir(repo), WORKTREES_DIR);
  return existsSync(dir) ? readdirSync(dir).filter((d) => d.startsWith("baseline-recapture-")) : [];
};

afterEach(() => { fsHooks.beforeLink = undefined; fsHooks.initialCut = undefined; fsHooks.torn = ""; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** The interrupted-capture state: run-start journaled, no baseline.json published. */
async function seeded(runId: string, status: "human" | "pending" = "human", recorded: Record<string, string> = commands) {
  const { repo, fake } = fixture(status, recorded);
  const baseRef = await gitHead(repo);
  const journal = Journal.create(repo, runId);
  journal.append("baseline-start", undefined, { baseRef, commands: recorded });
  journal.append("run-start", undefined, { baseRef, commands: recorded, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
  return { repo, fake, baseRef, journal };
}

/** Termination reaps asynchronously after runDaemon settles; the exit code is the interruption's receipt. */
async function interrupted(run: (exit: (code: number) => void) => Promise<unknown>): Promise<number> {
  let exited!: (code: number) => void;
  const code = new Promise<number>((resolve) => { exited = resolve; });
  await run(exited).catch(() => undefined);
  return code;
}

async function moveHead(repo: string, baseRef: string) {
  writeFileSync(join(repo, "head-only.txt"), "later HEAD\n");
  await shGitOk("git add head-only.txt && git commit --no-gpg-sign -m later", repo);
  expect(await gitHead(repo)).not.toBe(baseRef);
}

// SLOWEST-RUNNER: owned in-process capture receipt/return barrier; the 300000ms ceiling only bounds
// cleanup on 3-core macOS under coverage. Neither signal scheduling nor elapsed time is an oracle.
test("runDaemon interrupted inside baseline capture after run-start recaptures the journaled pristine base across a second interruption and forgives its recorded red after HEAD moves", async () => {
  const { repo, fake } = fixture("pending");
  const runId = "run-baseline-recapture";
  const baseRef = await gitHead(repo);
  let cut: { reached: Promise<void>; release: () => void } | undefined;
  const seen: { cwd: string; head: string }[] = [];
  const original = baselines.captureBaseline;
  vi.spyOn(baselines, "captureBaseline").mockImplementation(async (cwd, cmds, opts = {}) => {
    seen.push({ cwd, head: await gitHead(cwd) });
    const held = cut;
    if (!held) return original(cwd, cmds, opts);
    // The capture and scheduler run beside each other. Keep the dispatch at
    // projection until a real capture receipt supplies the interruption point.
    await held.reached;
    let stopped = false;
    try {
      const captured = await original(cwd, cmds, { ...opts, onReceipt: (receipt) => {
        opts.onReceipt?.(receipt);
        if (stopped) return;
        stopped = true;
        const journal = Journal.open(repo, runId);
        expect(journal.read().some((e) => e.event === "run-start")).toBe(true);
        expect(existsSync(join(journal.dir, "baseline.json"))).toBe(false);
        process.emit("SIGTERM", "SIGTERM");
        held.release();
      } });
      // The capture returned before its publisher could receive it.
      if (stopped) throw new Error("owned capture-return interruption before publication");
      return captured;
    } finally { held.release(); }
  });
  const cutCapture = async (resume: boolean) => {
    let reached!: () => void;
    let release!: () => void;
    let failed!: () => void;
    const recorded = new Promise<void>((resolve) => { failed = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    cut = { reached: new Promise<void>((resolve) => { reached = resolve; }), release };
    const driver = Object.assign(new SubprocessDriver(), {
      async project(id: string, state: string) {
        if (id !== "T1" || state !== "in-progress") return;
        reached();
        await held;
      },
    });
    try {
      expect(await interrupted((exit) => runDaemon(repo, {
        adapters: [fake], driver, runId, exit, resume, retryFailed: resume,
        narrate: (row) => { if (row.event === "task-failed" && row.taskId === "T1") failed(); },
      }))).toBe(143);
      await recorded;
    } finally {
      release();
      cut = undefined;
    }
  };
  await cutCapture(false);
  const journal = Journal.open(repo, runId);
  expect(existsSync(join(journal.dir, "baseline.json"))).toBe(false);
  expect(journal.read().some((e) => e.event === "baseline-start" && e.data.baseRef === baseRef)).toBe(true);
  releaseRunLock(repo);

  await moveHead(repo, baseRef);
  await cutCapture(true);
  const stopped = journal.read();
  expect(stopped.filter((e) => e.event === "task-failed" && e.taskId === "T1")).toHaveLength(2);
  expect(stopped.some((e) => e.event === "task-dispatch")).toBe(false);
  expect(existsSync(join(journal.dir, "baseline.json"))).toBe(false);
  releaseRunLock(repo);

  // The interrupted projections spent no dispatches. Retry after both cuts.
  const completed = await runDaemon(repo, { adapters: [fake], runId, resume: true, retryFailed: true });
  expect(completed.done).toEqual(["T1"]);
  const baseline = JSON.parse(readFileSync(join(journal.dir, "baseline.json"), "utf8"));
  expect(baseline.provenance.baseRef).toBe(baseRef);
  expect(Object.keys(baseline.provenance).sort()).toEqual(["baseRef", "capturedAt"]);
  expect(seen.map((s) => s.head)).toEqual([baseRef, baseRef, baseRef]);
  expect(seen[0]!.cwd).toBe(repo);
  expect(seen[1]!.cwd).not.toBe(repo);
  expect(seen[2]!.cwd).not.toBe(repo);
  expect(rows(journal, "baseline-recapture-start")).toHaveLength(2);
  expect(rows(journal, "baseline-recapture-complete").map((e) => e.data.provenance)).toEqual([baseline.provenance]);
  const gate = journal.read().find((e) => e.taskId === "T1" && e.event === "gate-result" && e.data.gate === "test");
  expect(gate?.data).toMatchObject({ pass: true, baselineProvenance: { baseRef } });
  expect(String(gate?.data.details)).toMatch(/pre-existing|baseline/);
  expect(pristineLeft(repo)).toEqual([]);
}, 300_000);

test("production runDaemon refuses a missing baseline with changed effective commands by name before capture or gates rather than capturing current commands", async () => {
  const capture = vi.spyOn(baselines, "captureBaseline");
  // A changed credential assignment redacts to the same journaled bytes; equality is unprovable, not proven.
  const masked = { ...commands, test: "TEST_TOKEN=original-suite true" };
  const cases = [
    { runId: "run-baseline-command-mismatch", recorded: commands, gates: { build: "true", test: "true", tipTest: "true" }, names: "lint, test, tipTest" },
    { runId: "run-baseline-masked-mismatch", recorded: masked, gates: { ...masked, test: "TEST_TOKEN=replacement-suite true" }, names: "test" },
  ];
  for (const { runId, recorded, gates, names } of cases) {
    const { repo, fake, journal } = await seeded(runId, "pending", recorded);
    const config = join(tickmarkrDir(repo), "config.yaml");
    const overlay = parseDocument(readFileSync(config, "utf8"));
    overlay.set("gates", { ...gates, ...NO_TESTS_DECLARATION });
    writeFileSync(config, overlay.toString());
    const before = readFileSync(join(journal.dir, "journal.jsonl"), "utf8");
    await expect(runDaemon(repo, { adapters: [fake], runId, resume: true }))
      .rejects.toThrow(new RegExp(`baseline recapture refused — effective commands differ from \\(or are masked in\\) run-start's journaled commands: ${names}$`));
    expect(capture).not.toHaveBeenCalled();
    expect(existsSync(join(journal.dir, "baseline.json"))).toBe(false);
    expect(readFileSync(join(journal.dir, "journal.jsonl"), "utf8")).toBe(before);
    expect(journal.read().filter((e) => ["worker-launch", "phase-start", "gate-result"].includes(e.event))).toEqual([]);
    expect(pristineLeft(repo)).toEqual([]);
    releaseRunLock(repo);
  }
}, 120_000);

test("production runDaemon fails closed on existing malformed and truncated baseline bytes without recapture while an existing valid baseline adds no recapture rows", async () => {
  const capture = vi.spyOn(baselines, "captureBaseline");
  for (const bytes of ["not json", '{"commands":{"build":{"exitCode":0']) {
    const { repo, fake, journal } = await seeded(`run-unreadable-${bytes.length}`);
    writeFileSync(join(journal.dir, "baseline.json"), bytes);
    await expect(runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true }))
      .rejects.toThrow(/existing baseline\.json is unreadable .* never recaptured over/);
    expect(readFileSync(join(journal.dir, "baseline.json"), "utf8")).toBe(bytes);
    expect(rows(journal, "baseline-recapture-")).toEqual([]);
    releaseRunLock(repo);
  }
  expect(capture).not.toHaveBeenCalled();
  const { repo, fake, journal } = await seeded("run-existing-baseline");
  const valid = JSON.stringify(await baselines.captureBaseline(repo, commands));
  writeFileSync(join(journal.dir, "baseline.json"), valid);
  capture.mockClear();
  await runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true });
  expect(capture).not.toHaveBeenCalled();
  expect(rows(journal, "baseline-recapture-")).toEqual([]);
  expect(journal.read().filter((e) => e.event === "run-resume")).toHaveLength(1);
  expect(readFileSync(join(journal.dir, "baseline.json"), "utf8")).toBe(valid);
}, 180_000);

// SLOWEST-RUNNER: owned staged-publication barrier at the publishing link; the ceiling only bounds cleanup.
test("production runDaemon interrupted after staging a recaptured baseline exposes no partial destination and resumes to complete journaled-base provenance before its first gate versus exposing truncated destination bytes", async () => {
  const { repo, fake, baseRef, journal } = await seeded("run-staged-recapture", "pending");
  await moveHead(repo, baseRef);
  const destination = join(journal.dir, "baseline.json");
  let staged = "";
  fsHooks.beforeLink = (from, to) => {
    if (to !== destination) return;
    fsHooks.beforeLink = undefined;
    staged = readFileSync(from, "utf8");
    expect(JSON.parse(staged).provenance.baseRef).toBe(baseRef);
    expect(existsSync(destination)).toBe(false);
    process.emit("SIGTERM", "SIGTERM");
    throw new Error("owned interruption between staging and publication");
  };
  expect(await interrupted((exit) => runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true, exit }))).toBe(143);
  expect(staged).not.toBe("");
  expect(existsSync(destination)).toBe(false);
  expect(readdirSync(journal.dir).filter((f) => f.startsWith("baseline.json"))).toEqual([]);
  expect(rows(journal, "baseline-recapture-complete")).toEqual([]);
  releaseRunLock(repo);

  const atFirstGate: unknown[] = [];
  const completed = await runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true, retryFailed: true, narrate: (row) => {
    if (row.event === "phase-start" && row.data.gate && atFirstGate.length === 0) {
      atFirstGate.push(JSON.parse(readFileSync(destination, "utf8")).provenance);
    }
  } });
  expect(completed.done).toEqual(["T1"]);
  const published = JSON.parse(readFileSync(destination, "utf8"));
  expect(published.provenance).toEqual({ baseRef, capturedAt: expect.any(String) });
  expect(Number.isNaN(Date.parse(published.provenance.capturedAt))).toBe(false);
  expect(atFirstGate).toEqual([published.provenance]);
  const events = journal.read();
  const resumed = events.findLastIndex((e) => e.event === "run-resume");
  const complete = events.findIndex((e, i) => i > resumed && e.event === "baseline-recapture-complete");
  const firstGate = events.findIndex((e, i) => i > resumed && e.event === "phase-start" && e.data.gate);
  expect(complete).toBeGreaterThan(resumed);
  expect(complete).toBeLessThan(firstGate);
  expect(events[complete]!.data.provenance).toEqual(published.provenance);
  expect(rows(journal, "baseline-recapture-start")).toHaveLength(2);
  const gate = events.find((e) => e.taskId === "T1" && e.event === "gate-result" && e.data.gate === "test");
  expect(gate?.data).toMatchObject({ pass: true, baselineProvenance: published.provenance });
  expect(pristineLeft(repo)).toEqual([]);

  // Versus a publisher that wrote the destination in place: the same interruption leaves its
  // truncated bytes there, and a resume can only fail closed on them.
  const direct = await seeded("run-direct-write", "pending");
  const truncated = staged.slice(0, Math.floor(staged.length / 2));
  writeFileSync(join(direct.journal.dir, "baseline.json"), truncated);
  await expect(runDaemon(direct.repo, { adapters: [direct.fake], runId: direct.journal.runId, resume: true }))
    .rejects.toThrow(/existing baseline\.json is unreadable/);
  expect(readFileSync(join(direct.journal.dir, "baseline.json"), "utf8")).toBe(truncated);
  expect(rows(direct.journal, "baseline-recapture-")).toEqual([]);
  releaseRunLock(direct.repo);
}, 300_000);

test("a cut during the initial write leaves no baseline and no candidate authorization. A legacy truncated destination still needs operator recovery, with one original-base recapture across two resumes", async () => {
  const { repo, fake } = fixture("pending");
  const runId = "run-baseline-initial-cut";
  const baseRef = await gitHead(repo);
  const opts = { runId, adapters: [fake], concurrency: 1, approvalWindowMs: 0 };
  const path = join(tickmarkrDir(repo), "runs", runId, "baseline.json");
  fsHooks.initialCut = path;
  await expect(runDaemon(repo, opts)).rejects.toThrow("initial baseline write cut");
  const journal = Journal.open(repo, runId);
  expect(existsSync(path)).toBe(false);
  expect(readdirSync(journal.dir).filter(f => f.startsWith("baseline.json"))).toEqual([]);
  expect(fsHooks.torn).toHaveLength(45);
  // Simulate the previous in-place writer for the separate refusal and remedy.
  const partial = Buffer.from(fsHooks.torn);
  writeFileSync(path, partial);
  expect(() => JSON.parse(partial.toString())).toThrow();
  expect(journal.read().filter((row) => ["merge", "stack-intent", "gate-result"].includes(row.event))).toEqual([]);
  await moveHead(repo, baseRef);
  const refused = await runDaemon(repo, { ...opts, resume: true }).catch((error: Error) => error);
  expect(String(refused)).toContain(path);
  expect(String(refused)).toContain(`tickmarkr resume ${runId}`);
  expect(String(refused)).toContain(baseRef);
  expect(String(refused)).toMatch(/archive.*matching unmasked commands/);
  expect(readFileSync(path)).toEqual(partial);
  expect(rows(journal, "run-resume")).toEqual([]);

  const recorded = rows(journal, "run-start")[0]?.data.commands;
  expect(recorded).toEqual(commands);
  const capture = vi.spyOn(baselines, "captureBaseline");
  const { renameSync } = await import("node:fs");
  renameSync(path, `${path}.operator-backup`);
  for (let pass = 0; pass < 2; pass++) await runDaemon(repo, { ...opts, resume: true, retryFailed: true });
  expect(capture).toHaveBeenCalledTimes(1);
  expect(capture.mock.calls[0]?.[1]).toEqual(recorded);
  expect(rows(journal, "baseline-recapture-complete")).toMatchObject([{ data: { provenance: { baseRef } } }]);
  expect(readFileSync(`${path}.operator-backup`)).toEqual(partial);

  const unavailable = await seeded("run-baseline-unavailable", "human", { test: "TEST_TOKEN=original true" });
  const unavailablePath = join(unavailable.journal.dir, "baseline.json");
  writeFileSync(unavailablePath, partial);
  const error = await runDaemon(unavailable.repo, { runId: unavailable.journal.runId, adapters: [unavailable.fake], resume: true })
    .catch((failure: Error) => failure);
  expect(String(error)).toContain(unavailablePath);
  expect(String(error)).toContain("tickmarkr run --concurrency 1");
  expect(readFileSync(unavailablePath)).toEqual(partial);
  expect(rows(unavailable.journal, "run-resume")).toEqual([]);
}, 300_000);

function installRuntimeScript(version: string) {
  const bin = makeTestTempDir("baseline-node-");
  const file = join(bin, "node");
  const set = (value: string) => writeFileSync(file, `#!/bin/sh\nprintf '%s\n' '${value}'\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
  set(version);
  return { set };
}

test("a resume under another version of either runtime captures the baseline again and keeps the old file", async () => {
  const node = installRuntimeScript("v24.1.0");
  for (const changed of ["daemon", "gate", "appeared", "unknown"] as const) {
    node.set("v24.1.0");
    const { repo, fake, baseRef, journal } = await seeded(`run-runtime-${changed}`);
    const path = join(journal.dir, "baseline.json");
    const baseline = await baselines.captureBaseline(repo, commands);
    if (changed === "daemon") baseline.nodeVersions!.daemon = "v1.2.3";
    if (changed === "appeared") baseline.nodeVersions!.gate = "absent";
    if (changed === "unknown") baseline.nodeVersions!.gate = "unknown";
    const old = JSON.stringify(baseline) + "\n";
    writeFileSync(path, old);
    if (changed === "gate") node.set("v24.2.0");
    const archived = readFileSync(path);
    await moveHead(repo, baseRef);
    await runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true });
    const newer = JSON.parse(readFileSync(path, "utf8"));
    expect(newer.provenance).toEqual({ baseRef, capturedAt: expect.any(String) });
    expect(newer.commands.test.fingerprints).toEqual(baseline.commands.test!.fingerprints);
    expect(newer.nodeVersions).toEqual(nodeVersions(readNodeRuntimes(repo)));
    expect(readFileSync(join(journal.dir, "baseline.superseded-1.json"))).toEqual(archived);
    expect(rows(journal, "baseline-recapture-complete")).toHaveLength(1);
  }
}, 120_000);

test("a run without a test command also captures again and a changed capacity adds no second archive", async () => {
  const node = installRuntimeScript("v24.1.0");
  for (const gates of [{ build: "true" }, commands]) {
    node.set("v24.1.0");
    vi.stubEnv(FORK_CAP_ENV, "1");
    const { repo, fake, journal } = await seeded(`run-runtime-capacity-${Object.keys(gates).length}`, "human", gates);
    const baseline = await baselines.captureBaseline(repo, gates);
    const old = JSON.stringify(baseline);
    const path = join(journal.dir, "baseline.json");
    writeFileSync(path, old);
    vi.stubEnv(FORK_CAP_ENV, "2");
    node.set("v24.2.0");
    await runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true });
    expect(readdirSync(journal.dir).filter(name => name.startsWith("baseline.superseded-"))).toEqual(["baseline.superseded-1.json"]);
    expect(readFileSync(join(journal.dir, "baseline.superseded-1.json"), "utf8")).toBe(old);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ nodeVersions: { gate: "v24.2.0" }, commands: baseline.commands.test ? { test: { capacity: { forkCap: 2 } } } : { build: { exitCode: 0 } } });
    expect(rows(journal, "baseline-recapture-complete")).toHaveLength(1);
    if (baseline.commands.test) expect(rows(journal, "baseline-capacity-mismatch")[0]?.data.archive).toBe("baseline.superseded-1.json");
  }
}, 120_000);

test("a resume with another runtime and changed commands is refused and leaves the baseline bytes", async () => {
  const node = installRuntimeScript("v24.1.0");
  for (const masked of [false, true]) {
    node.set("v24.1.0");
    const recorded = { build: masked ? "BUILD_TOKEN=fixture-value true" : "true" };
    const { repo, fake, journal } = await seeded(`run-runtime-refused-${masked}`, "pending", recorded);
    const path = join(journal.dir, "baseline.json");
    const old = JSON.stringify(await baselines.captureBaseline(repo, recorded));
    writeFileSync(path, old);
    if (masked) expect(rows(journal, "run-start")[0]?.data.commands).toEqual({ build: "BUILD_TOKEN=[REDACTED] true" });
    else writeFileSync(join(tickmarkrDir(repo), "config.yaml"), stringify({ gates: { build: "echo changed", noTests: true } }));
    node.set("v24.2.0");
    await expect(runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true })).rejects.toThrow(/baseline recapture refused.*build/);
    expect(readFileSync(path, "utf8")).toBe(old);
    expect(rows(journal, "baseline-recapture-")).toEqual([]);
    expect(rows(journal, "gate-result")).toEqual([]);
    expect(readdirSync(journal.dir).filter(name => name.startsWith("baseline.superseded-"))).toEqual([]);
  }
}, 120_000);

test("a baseline without recorded versions is kept and one row says so", async () => {
  const { repo, fake, journal } = await seeded("run-runtime-legacy", "human", { build: "true" });
  const path = join(journal.dir, "baseline.json");
  const old = '{ "commands": { "build": { "exitCode": 0, "fingerprints": [] } } }\n';
  writeFileSync(path, old);
  for (let i = 0; i < 2; i++) await runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true });
  expect(readFileSync(path, "utf8")).toBe(old);
  expect(rows(journal, "baseline-runtime-unrecorded")).toHaveLength(1);
  expect(rows(journal, "baseline-recapture-")).toEqual([]);
}, 120_000);

test("failed runtime recapture leaves the previous baseline and never runs a gate with it", async () => {
  const node = installRuntimeScript("v24.1.0");
  const { repo, fake, journal } = await seeded("run-runtime-cut", "pending");
  const path = join(journal.dir, "baseline.json");
  const old = JSON.stringify(await baselines.captureBaseline(repo, commands));
  writeFileSync(path, old);
  node.set("v24.2.0");
  vi.spyOn(baselines, "captureBaseline").mockRejectedValue(new Error("capture interrupted"));
  await expect(runDaemon(repo, { adapters: [fake], runId: journal.runId, resume: true })).rejects.toThrow("capture interrupted");
  expect(readFileSync(path, "utf8")).toBe(old);
  expect(rows(journal, "gate-result")).toEqual([]);
  expect(rows(journal, "baseline-recapture-complete")).toEqual([]);
}, 120_000);
