import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { dispatch, USAGE } from "../../src/cli/index.js";
import { parse } from "yaml";
import { compile } from "../../src/cli/commands/compile.js";
import { doctor } from "../../src/cli/commands/doctor.js";
import { init } from "../../src/cli/commands/init.js";
import { plan } from "../../src/cli/commands/plan.js";
import { report } from "../../src/cli/commands/report.js";
import { resume } from "../../src/cli/commands/resume.js";
import { run } from "../../src/cli/commands/run.js";
import { wait } from "../../src/cli/commands/wait.js";
import { status } from "../../src/cli/commands/status.js";
import { allAdapters, writeDoctor } from "../../src/adapters/registry.js";
import * as registry from "../../src/adapters/registry.js";
import { suggestOverlay } from "../../src/adapters/model-lints.js";
import { DEFAULT_CONFIG, ConfigError, loadConfig } from "../../src/config/config.js";
import type { AuthHealth, WorkerAdapter } from "../../src/adapters/types.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { graphDefinitionHash, loadGraph, saveGraph, tickmarkrDir } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { gitHead, runWithForkBudget } from "../../src/run/git.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { ownedFailures, runOwned } from "../helpers/owned-process.js";
import { COMMIT, authedModels, makeRepo, setupRepo, T } from "../helpers/tmprepo.js";
import { spawnCli, assertCliSuccess, assertCliExit, buildInto, disposeBuiltCli, prepareBuiltCli, privateBuiltCli, newestMtimeMs, type BuiltCliResult } from "../helpers/built-cli.js";
import vitestConfig, { DIST_COUPLED_TESTS, snapshotRootDist } from "../../vitest.config.js";

// only fake is installed+authed, so discoverChannels yields fake channels ONLY — routing can never
// pick a real CLI, and no real binary is invoked. Paired with TICKMARKR_FAKE_SCRIPT this keeps the
// through-the-CLI resume/run happy paths deterministic and zero-token.
const FAKE_ONLY_DOCTOR = {
  fake: { installed: true, authed: true, models: [], modelAuth: authedModels(["fake-1", "fake-2"]) },
  "claude-code": { installed: false, authed: false, models: [] },
  codex: { installed: false, authed: false, models: [] },
  "cursor-agent": { installed: false, authed: false, models: [] },
  opencode: { installed: false, authed: false, models: [] },
  pi: { installed: false, authed: false, models: [] },
};

const DOCTOR = {
  "claude-code": { installed: true, authed: true, models: [], modelAuth: authedModels(Object.keys(DEFAULT_CONFIG.tiers["claude-code"].models)) },
  codex: { installed: false, authed: false, models: [] },
  "cursor-agent": { installed: true, authed: true, models: [], modelAuth: authedModels(Object.keys(DEFAULT_CONFIG.tiers["cursor-agent"].models)) },
  opencode: { installed: true, authed: true, models: [], modelAuth: authedModels(Object.keys(DEFAULT_CONFIG.tiers.opencode.models)) },
};

function repoWithPrd(): string {
  const repo = makeRepo({ "keep.txt": "x\n" });
  cpSync("fixtures/sample.prd.md", join(repo, "feature.prd.md"));
  return repo;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// v2.29.0 T2 (SCOPE-2290 A3, R64 Q1): the built-cli files pool beside the fan-out, so their order is anyone's, and
// `pretest` cannot be relied on to have built dist either: an npmrc carrying `ignore-scripts=true` (the operator's
// does) skips it silently. So this file owns the entry it spawns rather than inheriting it from whoever happened to run
// first — and it owns it by CURRENCY, not by mere existence, through the same shared preparation version.test.ts uses:
// a current ROOT entry is read as is, a missing or stale one yields a private entry built into a tree this file owns.
let entry = "";
beforeAll(() => {
  entry = prepareBuiltCli();
}, 300_000);
afterAll(disposeBuiltCli);

describe("tickmarkr help", () => {
  beforeEach(() => {
    process.env.TICKMARKR_BUILT_CLI_ENTRY = entry;
  });

  test("test: the built CLI entry every spawnCli test targets exists before the first spawn, whatever order the built-cli project scheduled this file in", () => {
    expect(existsSync(entry)).toBe(true);
  });
  test.each(["help", "-h", "--help"])("%s prints USAGE on stdout and exits 0", async (cmd) => {
    const r = await dispatch(cmd, []);
    expect(r.out).toBe(USAGE);
    expect(r.code).toBe(0);
  });

  test("an unknown command is named and exits 1", async () => {
    const r = await dispatch("nonexistent", []);
    expect(r.out).toBe('tickmarkr: unknown command "nonexistent"\nusage: tickmarkr <command>. tickmarkr --help lists the commands.');
    expect(r.code).toBe(1);
  });

  test("built CLI: help/-h/--help exit 0 with USAGE on stdout", () => {
    for (const cmd of ["help", "-h", "--help"]) {
      const r = spawnCli([cmd]);
      assertCliSuccess(r, `help: ${cmd}`);
      expect(r.stderr).toBe("");
      expect(r.stdout).toBe(`${USAGE}\n`);
    }
  });

  test("built CLI: an unknown command exits 1, named on stderr with nothing on stdout", () => {
    const r = spawnCli(["nonexistent"]);
    assertCliExit(r, 1, "unknown command");
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain('unknown command "nonexistent"');
  });
});

describe("tickmarkr compile", () => {
  test("writes .tickmarkr/graph.json and reports task count", async () => {
    const repo = repoWithPrd();
    const out = await compile(["feature.prd.md"], repo);
    expect(out).toContain("3 tasks");
    expect(existsSync(join(tickmarkrDir(repo), "graph.json"))).toBe(true);
  });

  test("acceptance-less spec fails loudly (CompileError propagates)", async () => {
    const repo = makeRepo({ "bad.md": "## T1: no acceptance\n- shape: chore\n" });
    await expect(compile(["bad.md"], repo)).rejects.toThrow(/acceptance/);
  });

  test("--type native forces the native front-end", async () => {
    const repo = repoWithPrd();
    const out = await compile(["feature.prd.md", "--type", "native"], repo);
    expect(out).toContain("source native");
    expect(JSON.parse(readFileSync(join(tickmarkrDir(repo), "graph.json"), "utf8")).spec.source).toBe("native");
  });

  test("missing source usage names the native type", async () => {
    await expect(compile([])).rejects.toThrow(/speckit\|prd\|gsd\|native/);
  });
});

describe("tickmarkr plan (dry-run, no dispatch)", () => {
  test("prints routing table with assignment per task + floor lints + cost estimate", async () => {
    const repo = repoWithPrd();
    await compile(["feature.prd.md"], repo);
    writeDoctor(repo, {
      "claude-code": { installed: true, authed: true, models: [], modelAuth: authedModels(Object.keys(DEFAULT_CONFIG.tiers["claude-code"].models)) },
      codex: { installed: false, authed: false, models: [] },
      "cursor-agent": { installed: true, authed: true, models: [], modelAuth: authedModels(Object.keys(DEFAULT_CONFIG.tiers["cursor-agent"].models)) },
      opencode: { installed: true, authed: true, models: [], modelAuth: authedModels(Object.keys(DEFAULT_CONFIG.tiers.opencode.models)) },
    });
    const out = await plan([], repo);
    expect(out).toContain("T1");
    expect(out).toMatch(/cursor-agent|opencode|claude-code/); // an assignment resolved
    expect(out).toMatch(/est\. cost/i);
    expect(out).not.toContain("undefined");
    expect(out).toMatch(/marginal-cost auto|task hint|config routing\.map/); // per-task provenance segment
  });

  test("pin-miss graph: plan shows routing lints + provenance; --route-strict refuses to dispatch", async () => {
    const repo = makeRepo({ "a.txt": "x" });
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{
        id: "T1", title: "t", goal: "g", shape: "implement", complexity: 3, acceptance: ["a"],
        routingHints: { pin: { via: "gemini", model: "flash" }, source: "02-03-PLAN.md" },
      }],
    }));
    writeDoctor(repo, DOCTOR);
    const out = await plan([], repo);
    expect(out).toContain("routing lints:");
    expect(out).toMatch(/unavailable/);
    expect(out).not.toContain("undefined");
    // strict mode: widened refusal is deliberate — any routing lint blocks dispatch
    await expect(run(["--route-strict"], repo)).rejects.toThrow(/refusing to dispatch/);
    expect(existsSync(join(tickmarkrDir(repo), "runs"))).toBe(false); // rejected before any task ran
  });

  test("plan warns when the judge/consult adapter is not installed", async () => {
    const repo = repoWithPrd();
    await compile(["feature.prd.md"], repo);
    writeDoctor(repo, {
      "claude-code": { installed: false, authed: false, models: [] }, // default judge+consult live here
      codex: { installed: false, authed: false, models: [] },
      "cursor-agent": { installed: true, authed: true, models: [], modelAuth: authedModels(Object.keys(DEFAULT_CONFIG.tiers["cursor-agent"].models)) },
      opencode: { installed: true, authed: true, models: [], modelAuth: authedModels(Object.keys(DEFAULT_CONFIG.tiers.opencode.models)) },
    });
    const out = await plan([], repo);
    expect(out).toMatch(/judge: claude-code:fable not installed/);
    expect(out).toMatch(/fail closed/);
  });
});

describe("tickmarkr resume", () => {
  afterEach(() => { delete process.env.TICKMARKR_FAKE_SCRIPT; }); // no fake-adapter leak into sibling suites

  const dispatchFailedRun = async (runId: string, retries = false) => {
    const { repo, fake, scriptPath } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo retried > retried.txt && ${COMMIT} retried`, result: { ok: true, summary: "retried" } }] } },
      `driver: subprocess\n${retries ? "gates: { test: 'test -f base.txt' }\n" : ""}`,
    );
    writeDoctor(repo, FAKE_ONLY_DOCTOR);
    process.env.TICKMARKR_FAKE_SCRIPT = scriptPath;
    const inner = new SubprocessDriver();
    const failingDriver = {
      id: "dispatch-refusal",
      interactive: false,
      status: inner.status.bind(inner),
      slot: inner.slot.bind(inner),
      async run() { throw new Error("delivery refused"); },
      waitOutput: inner.waitOutput.bind(inner),
      waitAgentStatus: inner.waitAgentStatus.bind(inner),
      read: inner.read.bind(inner),
      notify: inner.notify.bind(inner),
      close: inner.close.bind(inner),
      worktree: inner.worktree.bind(inner),
    };
    const failed = await runDaemon(repo, { adapters: [fake], runId, driver: failingDriver });
    expect(failed.failed).toEqual(["T1"]);
    expect(Journal.open(repo, runId).read().find((e) => e.event === "task-failed")?.data)
      .toMatchObject({ kind: "dispatch", attempts: 0 });
    return repo;
  };

  test("TICKMARKR_FAKE_SCRIPT selects the fake adapter script path", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-fake-env-"));
    const scriptPath = join(dir, "fake.json");
    writeFileSync(scriptPath, JSON.stringify({ tasks: {} }));
    process.env.TICKMARKR_FAKE_SCRIPT = scriptPath;
    expect((allAdapters()[0] as unknown as { scriptPath: string }).scriptPath).toBe(scriptPath);
  });

  test("no run id → usage error (never spins up a phantom run)", async () => {
    const repo = makeRepo({ "a.txt": "x" });
    await expect(resume([], repo)).rejects.toThrow(/usage: tickmarkr resume/);
  });

  test("Cite the seeded split and CLI resume provenance. Trace retained approvals, held parks and nonpublication controls.", async () => {
    const commands = { test: "test -f base.txt" };
    const { repo, scriptPath } = setupRepo(
      [T("T1"), T("T2", { deps: ["T1"] })],
      { tasks: {
        T1: [{ shell: "echo SHOULD-NOT-RUN && exit 1", result: { ok: false, summary: "must not run" } }],
        T2: [{ shell: `echo two > t2.txt && ${COMMIT} t2`, result: { ok: true, summary: "t2" } }],
      } },
      `gates: ${JSON.stringify(commands)}\n`,
    );
    writeDoctor(repo, FAKE_ONLY_DOCTOR);
    process.env.TICKMARKR_FAKE_SCRIPT = scriptPath; // registry prepends FakeAdapter for the real CLI entry
    // hand-craft a prior interrupted run: T1 done, baseline saved, run-start journaled
    const j = Journal.create(repo, "run-x");
    const baseRef = await gitHead(repo);
    j.append("run-start", undefined, { baseRef, commands, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
    j.append("task-dispatch", "T1");
    j.append("task-done", "T1");
    const baseline = { ...await runWithForkBudget(1, () => captureBaseline(repo, commands)), provenance: { baseRef, capturedAt: new Date().toISOString() } };
    expect(baseline.commands.test).toMatchObject({ exitCode: 0, fingerprints: [] });
    writeFileSync(join(j.dir, "baseline.json"), JSON.stringify(baseline));

    const { out } = await resume(["run-x"], repo);
    expect(j.read().find((e) => e.event === "run-start")?.data.commands).toMatchObject({ test: "test -f base.txt" });
    expect(out).toMatch(/resumed run-x/); // resume.ts formats the summary the operator sees
    expect(out).toMatch(/done: 2/); // T1 replayed done + T2 dispatched through the CLI entry → both done
  });

  test("test: a resume invoked with the retry option re-attempts a task that failed at dispatch with a fresh dispatch", async () => {
    const runId = "run-retry-dispatch";
    const repo = await dispatchFailedRun(runId, true);

    const { out, code } = await resume([runId, "--retry-failed"], repo);

    expect(code).toBe(0);
    expect(out).toMatch(/done: 1/);
    const events = Journal.open(repo, runId).read();
    expect(events.find((e) => e.event === "run-start")?.data.commands).toMatchObject({ test: "test -f base.txt" });
    const resumeIdx = events.findIndex((e) => e.event === "run-resume");
    const dispatches = events.slice(resumeIdx + 1).filter((e) => e.event === "task-dispatch" && e.taskId === "T1");
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]!.data).toMatchObject({ attempt: 0, retryMode: "fresh" });
  }, 30_000);

  test("test: a resume without the retry option treats dispatch-failed tasks exactly as before", async () => {
    const runId = "run-no-retry-dispatch";
    const repo = await dispatchFailedRun(runId);

    const { out, code } = await resume([runId], repo);

    expect(code).toBe(2);
    expect(out).toMatch(/failed: 1/);
    const events = Journal.open(repo, runId).read();
    const resumeIdx = events.findIndex((e) => e.event === "run-resume");
    expect(events.slice(resumeIdx + 1).filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toHaveLength(0);
  }, 30_000);
});

describe("tickmarkr run (flag branches, fake adapter, zero tokens)", () => {
  afterEach(() => { delete process.env.TICKMARKR_FAKE_SCRIPT; });

  test("--concurrency + explicit --driver run a 1-task graph to a green summary", async () => {
    const { repo, scriptPath } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1" } }] } },
      "gates: { test: 'test -f base.txt' }\n",
    );
    writeDoctor(repo, FAKE_ONLY_DOCTOR);
    process.env.TICKMARKR_FAKE_SCRIPT = scriptPath;

    const { out } = await run(["--concurrency", "1", "--driver", "subprocess"], repo);
    expect(out).toMatch(/finished/); // covers the concurrency ternary + explicit-driver branch (run.ts:30-31)
    expect(out).toMatch(/merge to main is a human decision/);
  });
});

// v1.53 T5: --supersedes — explicit rerun escalation recorded on both runs. The prior journal is
// append-only (byte-prefix asserted); the new run-start stamps the relationship; resume refuses the dead run.
describe("tickmarkr run --supersedes", () => {
  afterEach(() => { delete process.env.TICKMARKR_FAKE_SCRIPT; });

  const greenRepo = () => {
    const { repo, scriptPath } = setupRepo(
      [T("T1")],
      { tasks: { T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1" } }] } },
      "gates: { test: 'test -f base.txt' }\n",
    );
    writeDoctor(repo, FAKE_ONLY_DOCTOR);
    process.env.TICKMARKR_FAKE_SCRIPT = scriptPath;
    return repo;
  };

  test("run with a supersedes flag appends a superseded event to the prior run journal naming the new run", async () => {
    const repo = greenRepo();
    const prior = Journal.create(repo, "run-prior");
    prior.append("run-start", undefined, { baseRef: "x", commands: {} });
    const before = readFileSync(join(prior.dir, "journal.jsonl"), "utf8");

    const { out } = await run(["--supersedes", "run-prior", "--driver", "subprocess"], repo);
    const newId = /run (run-\S+) finished/.exec(out)![1]!;

    const after = readFileSync(join(prior.dir, "journal.jsonl"), "utf8");
    expect(after.startsWith(before)).toBe(true); // gains ONLY an appended event — nothing above it rewritten
    const added = after.slice(before.length).trim().split("\n");
    expect(added).toHaveLength(1);
    const event = JSON.parse(added[0]!);
    expect(event.event).toBe("superseded");
    expect(event.data.by).toBe(newId);
  });

  test("run with a supersedes flag records the prior run id in its own run start event", async () => {
    const repo = greenRepo();
    Journal.create(repo, "run-prior").append("run-start", undefined, { baseRef: "x", commands: {} });

    const { out } = await run(["--supersedes", "run-prior", "--driver", "subprocess"], repo);
    const newId = /run (run-\S+) finished/.exec(out)![1]!;

    const start = Journal.open(repo, newId).read().find((e) => e.event === "run-start")!;
    expect(start.data.supersedes).toBe("run-prior");
  });

  test("a supersedes flag naming an unknown run id fails before any run starts", async () => {
    const repo = greenRepo();
    await expect(run(["--supersedes", "run-nope", "--driver", "subprocess"], repo)).rejects.toThrow(/no journal for run-nope/);
    expect(existsSync(join(tickmarkrDir(repo), "runs"))).toBe(false); // no journal, no baseline — nothing started
  });

  test("resuming a superseded run fails naming the superseding run", async () => {
    const repo = greenRepo();
    const j = Journal.create(repo, "run-x");
    j.append("run-start", undefined, { baseRef: "x", commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
    j.append("superseded", undefined, { by: "run-y" });
    await expect(resume(["run-x"], repo)).rejects.toThrow(/superseded by run-y/);
  });
});

describe("durable supersession", () => {
  const predecessor = "run-predecessor";
  const children = new Map<ChildProcess, Promise<unknown>>();
  afterEach(async () => {
    for (const child of children.keys()) child.kill("SIGKILL");
    await Promise.all(children.values());
    children.clear();
  });

  function world(scope = false) {
    const { repo: checkout, scriptPath } = setupRepo([T("T1", { files: ["t1.txt"] })], {
      tasks: { T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1" } }] },
    }, "gates: { test: 'test -f base.txt' }\n");
    const repo = realpathSync(checkout);
    writeDoctor(repo, FAKE_ONLY_DOCTOR);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const E = git("rev-parse", "HEAD");
    git("update-ref", "--create-reflog", "-m", "base", `refs/heads/${predecessor}`, E);
    const prior = Journal.create(repo, predecessor);
    const graphHash = graphDefinitionHash(loadGraph(repo));
    prior.append("run-start", undefined, { branch: predecessor, baseRef: E, graphDefinitionHash: graphHash, commands: { test: "test -f base.txt" } });
    prior.append("task-human", "T1", scope
      ? { kind: "scope-request", paths: ["extra.txt"], graphDefinitionHash: graphHash }
      : { kind: "infra", reason: "parked for operator review" });
    prior.append("run-end", undefined, { human: ["T1"] });
    const park = prior.newestBinding("T1")!;
    const path = join(prior.dir, "journal.jsonl");
    const calls = [predecessor, "T1", "--park", `${park.line}@${park.ts}`, ...(scope ? ["--files", "extra.txt"] : [])];
    const preload = join(tickmarkrDir(repo), "supersession-cut.cjs");
    // These hooks stop real CLI processes at fs boundaries. Rendezvous files are outside the journals.
    writeFileSync(preload, String.raw`
      const fs = require("node:fs");
      const path = require("node:path");
      const { syncBuiltinESMExports } = require("node:module");
      const { CUT, SIGNALS, PREDECESSOR } = process.env;
      const { appendFileSync, closeSync, fsyncSync, openSync, renameSync, unlinkSync } = fs;
      function stop(point) {
        if (CUT.split(",").includes(point) && ["start-sync", "before-warning"].includes(point)) process.kill(process.pid, "SIGKILL");
        if (!CUT.split(",").includes(point)) return;
        const signal = path.join(SIGNALS, point);
        fs.writeFileSync(signal, "");
        const until = Date.now() + 30000;
        while (!fs.existsSync(signal + ".go")) {
          if (Date.now() > until) throw new Error("timed out at " + point);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      let startPath, approvalWritten = false;
      fs.appendFileSync = (file, bytes, ...args) => {
        const body = String(bytes);
        if (body.includes('"event":"run-start"') && body.includes('"supersedes":')) {
          if (CUT === "incomplete-start") {
            appendFileSync(file, body.slice(0, -2), ...args);
            process.kill(process.pid, "SIGKILL");
          }
          startPath = file;
        }
        if (file === PREDECESSOR && body.includes('"event":"task-approved"')) {
          approvalWritten = true;
          if (CUT === "approval-prefix" || CUT === "approval-pair") {
            appendFileSync(file, body.slice(0, CUT === "approval-prefix" ? body.indexOf('"park"') : body.indexOf("\n") + 1), ...args);
            const fd = openSync(file, "r");
            try { fsyncSync(fd); } finally { closeSync(fd); }
            process.kill(process.pid, "SIGKILL");
          }
        }
        if (file === PREDECESSOR && CUT === "reverse-prefix" && body.includes('"event":"superseded"')) {
          appendFileSync(file, body.slice(0, -3), ...args);
          const fd = openSync(file, "r");
          try { fsyncSync(fd); } finally { closeSync(fd); }
          process.kill(process.pid, "SIGKILL");
        }
        return appendFileSync(file, bytes, ...args);
      };
      let startFd, predecessorFd;
      fs.openSync = (file, ...args) => {
        const fd = openSync(file, ...args);
        if (file === startPath && args[0] === "r") startFd = fd;
        if (file === PREDECESSOR && args[0] === "r") predecessorFd = fd;
        return fd;
      };
      fs.fsyncSync = (fd) => {
        const result = fsyncSync(fd);
        if (fd === startFd) {
          startFd = undefined;
          stop("start-sync");
        }
        if (fd === predecessorFd) {
          predecessorFd = undefined;
          if (CUT === "count-sync") appendFileSync(path.join(SIGNALS, "sync-count"), "x");
          stop("preliminary");
        }
        return result;
      };
      fs.renameSync = (from, to) => {
        if (to === PREDECESSOR + ".append.stage") stop("admitted");
        return renameSync(from, to);
      };
      fs.unlinkSync = (file) => {
        const result = unlinkSync(file);
        if (startPath && file === startPath + ".append.lock") {
          startPath = undefined;
          stop("start-released");
        }
        if (approvalWritten && file === PREDECESSOR + ".append.lock") stop("projection");
        return result;
      };
      const write = process.stderr.write.bind(process.stderr);
      process.stderr.write = (value, ...args) => {
        if (String(value).includes("accepted but unenacted decisions")) stop("before-warning");
        return write(value, ...args);
      };
      syncBuiltinESMExports();
    `);
    let sequence = 0;
    function cli(args: string[], cut = "") {
      const signals = mkdirSync(join(tickmarkrDir(repo), `signals-${++sequence}`), { recursive: true })!;
      const child = spawn(process.execPath, [...(cut ? ["--require", preload] : []), entry, ...args], {
        cwd: repo, timeout: 60_000, killSignal: "SIGKILL",
        env: { ...process.env, TICKMARKR_FAKE_SCRIPT: scriptPath, CUT: cut, SIGNALS: signals, PREDECESSOR: path },
      });
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8").on("data", (data: string) => { stdout += data; });
      child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
      const done = new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string; syncs: number }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => {
          const counter = join(signals, "sync-count");
          resolve({ code, signal, stdout, stderr, syncs: existsSync(counter) ? readFileSync(counter).length : 0 });
        });
      });
      children.set(child, done);
      return {
        done,
        async at(point: string) {
          await expect.poll(() => existsSync(join(signals, point)), { timeout: 20_000 }).toBe(true);
        },
        go(point: string) { writeFileSync(join(signals, point + ".go"), ""); },
      };
    }
    const start = (cut = "", related = true) => cli(["run", ...(related ? ["--supersedes", predecessor] : []), "--driver", "subprocess"], cut);
    const approve = (cut = "") => cli(["approve", ...calls], cut);
    const resume = (runId = predecessor, cut = "") => cli(["resume", runId, "--driver", "subprocess"], cut).done;
    const successor = () => {
      const id = readdirSync(dirname(prior.dir)).find((id) => id !== predecessor)!;
      return { id, path: join(dirname(prior.dir), id, "journal.jsonl") };
    };
    const ref = () => git("rev-parse", `refs/heads/${predecessor}`);
    const reflog = () => readFileSync(join(repo, ".git", "logs", "refs", "heads", predecessor));
    const approvalRows = () => prior.read().filter((row) => ["task-approved", "graph-rehash"].includes(row.event));
    return { repo, git, E, prior, path, start, approve, resume, successor, ref, reflog, approvalRows };
  }

  function assertRefusal(result: Awaited<ReturnType<ReturnType<typeof world>["resume"]>>, id: string) {
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain(`superseded by ${id}`);
  }

  test.each([true, false])("wait and status recognize a durable successor without a reverse row (open %s)", async (open) => {
    const w = world();
    if (open) {
      // Reopen without a verifiable host. No pid probe can end this wait.
      const resume = { ts: new Date().toISOString(), event: "run-resume", data: { pid: process.pid } };
      writeFileSync(w.path, readFileSync(w.path, "utf8") + JSON.stringify(resume) + "\n");
    }
    expect((await w.start("start-sync").done).signal).toBe("SIGKILL");
    const before = readFileSync(w.path);
    const result = await wait([predecessor, "--json", "--timeout", "0s"], w.repo, { env: {} });
    expect(JSON.parse(result.out)).toMatchObject({ cause: "superseded",
      snapshot: { supersededBy: w.successor().id, verdict: { green: false }, parks: [],
        tasks: [{ now: { nextAction: null, blocker: null } }] } });
    const state = JSON.parse(await status([predecessor, "--json"], w.repo));
    expect(state).toMatchObject({ supersededBy: w.successor().id, parks: [], tasks: [{ now: { nextAction: null } }] });
    for (const args of [[predecessor], [predecessor, "--oneline"]]) {
      const text = await status(args, w.repo);
      expect(text).toContain("superseded by " + w.successor().id);
      expect(text).not.toMatch(/tickmarkr (approve|resume)|abandoned|1 parked/);
    }
    expect(readFileSync(w.path)).toEqual(before);
  }, 30_000);

  test("the real successor is killed after full start sync before the reverse append. Repeat at a proper-prefix cut containing the complete matching event and successor fields. On both cuts two real predecessor approvals refuse naming the successor without appending an approval or scope audit", async () => {
    for (const cut of ["start-sync", "reverse-prefix"]) {
      const w = world(true);
      const crashed = await w.start(cut).done;
      expect(crashed.signal, cut + "\n" + crashed.stdout + crashed.stderr).toBe("SIGKILL");
      const before = readFileSync(w.path);
      for (let attempt = 0; attempt < 2; attempt++) {
        assertRefusal(await w.approve().done, w.successor().id);
        expect(readFileSync(w.path)).toEqual(before);
        expect(w.approvalRows()).toEqual([]);
      }
    }
  }, 90_000);

  test("use two real predecessor resumes per reverse-row case. Exercise the missing row at a clean boundary. Cut a proper prefix after both complete matching fields. Leave valid matching JSON without its newline. Cut before the event or before the successor field is complete. Include an unattributable cut. Both resumes name the successor. Both refuse before admission or spend. The integration ref and reflog receive zero writes. A missing or attributable row yields one synced reverse row at its original slot. Early or unattributable cuts preserve bytes on both resumes. Check the predecessor journal, physical slot and verified-restoration instruction alongside the exact resume command. Preserve the original bytes of earlier complete rows at their original positions", async () => {
    for (const cut of ["missing", "prefix", "json", "before-event", "before-successor", "foreign", "earlier"]) {
      const w = world();
      expect((await w.start("start-sync").done).signal).toBe("SIGKILL");
      const { id } = w.successor();
      const earlier = readFileSync(w.path, "utf8");
      const slot = earlier.split("\n").length;
      const row = JSON.stringify({ ts: new Date().toISOString(), event: "superseded", data: { by: id } });
      const fragments = {
        missing: "", prefix: row.slice(0, -2), json: row,
        "before-event": row.slice(0, row.indexOf('"event"')),
        "before-successor": row.slice(0, row.indexOf(id) + 4),
        foreign: '{"unrelated":', earlier: `{"torn":\n${earlier.split("\n")[0]}\n`,
      };
      writeFileSync(w.path, earlier + fragments[cut as keyof typeof fragments]);
      let expected = readFileSync(w.path);
      const log = w.reflog();
      const canRepair = ["missing", "prefix", "json"].includes(cut);
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await w.resume(predecessor, "count-sync");
        assertRefusal(result, id);
        expect(result.syncs).toBe(canRepair && attempt === 0 ? 1 : 0);
        if (canRepair && attempt === 0) expected = readFileSync(w.path);
        if (!canRepair) {
          expect(result.stderr).toContain(w.path);
          expect(result.stderr).toContain(`physical slot ${slot}`);
          expect(result.stderr).toContain("Stop writers, restore verified journal bytes preserving complete rows and positions");
          expect(result.stderr).toContain(`tickmarkr resume ${predecessor}`);
        }
        expect(readFileSync(w.path)).toEqual(expected);
        expect(readFileSync(w.path, "utf8").startsWith(earlier)).toBe(true);
        if (canRepair) {
          const [added, rest] = readFileSync(w.path, "utf8").slice(earlier.length).split("\n");
          expect(rest).toBe("");
          expect(JSON.parse(added!)).toMatchObject({ event: "superseded", data: { by: id } });
          if (cut !== "missing") expect(added).toBe(row);
        }
        expect(w.prior.read().some((row) => /^(run-resume|task-dispatch|worker-launch|stack-reservation)$/.test(row.event))).toBe(false);
        expect(w.ref()).toBe(w.E);
        expect(w.reflog()).toEqual(log);
      }
    }
  }, 180_000);

  test("an incomplete successor start or a complete unrelated start leaves the original park token actionable through real predecessor approve followed by ordinary resume. A legacy complete reverse row still makes both predecessor commands name its successor on refusal", async () => {
    for (const related of [true, false]) {
      const w = world();
      const started = await w.start(related ? "incomplete-start" : "", related).done;
      if (related) expect(started.signal).toBe("SIGKILL");
      else {
        expect([0, 2], started.stderr + started.stdout).toContain(started.code);
        // Reset only the graph projection so the original park still has work to release.
        const graph = loadGraph(w.repo);
        saveGraph(w.repo, { ...graph, tasks: graph.tasks.map((task) => ({ ...task, status: "pending" })) });
      }
      const approved = await w.approve().done;
      expect(approved.code, approved.stderr).toBe(0);
      const resumed = await w.resume();
      expect([0, 2], resumed.stderr + resumed.stdout).toContain(resumed.code);
      expect(w.prior.read().some((row) => row.event === "run-resume")).toBe(true);
      expect(w.prior.read().some((row) => row.event === "task-dispatch" && row.taskId === "T1")).toBe(true);
    }
    const w = world();
    w.prior.append("superseded", undefined, { by: "run-legacy" });
    assertRefusal(await w.approve().done, "run-legacy");
    assertRefusal(await w.resume(), "run-legacy");
    expect(w.approvalRows()).toEqual([]);
  }, 90_000);

  test("use the real CLI to race predecessor approval against successor sync. A prior accepted but unenacted approval appears once in successor output naming both runs. Pause after the preliminary check to let the successor win. Approval refuses naming the successor before any new F10 staging. Pause after final in-lock admission to let the successor sync its start. That effective approval appears once in the warning naming both runs after the append settles. A committed CLI approval that sees the successor before returning names it and reports its recorded disposition. Two predecessor resumes per arm refuse naming the successor without enactment or spend. Repeat for scope approval. Hold idle projection until the authoritative successor releases graph ownership. The predecessor cannot save the amendment even at the same definition hash. Kill the real successor after start sync before sampling or after sampling before warning. For each cut exercise successor resume before reverse repair. Repeat after a predecessor refusal repairs the reverse row. On each predecessor refusal require both run IDs and each effective accepted but unenacted decision exactly once. Check the same report on each successor resume. In the missing-ref case require the report before refusal. Verify zero predecessor enactments. Check zero predecessor spend. Check zero predecessor integration writes", async () => {
    function checkReport(stderr: string, id: string, decision: string) {
      const reports = stderr.split("\n").filter((line) => line.includes("accepted but unenacted decisions"));
      expect(reports).toHaveLength(1);
      expect(reports[0]!.split(predecessor)).toHaveLength(2);
      expect(reports[0]!.split(id)).toHaveLength(2);
      expect(reports[0]).toContain(`superseded by ${id}`);
      expect(reports[0]!.split(decision)).toHaveLength(2);
    }
    async function refuseTwice(w: ReturnType<typeof world>, id: string, log: Buffer, decision?: string) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await w.resume();
        assertRefusal(result, id);
        if (decision) checkReport(result.stderr, id, decision);
        else expect(result.stderr).not.toContain("accepted but unenacted decisions");
        expect(w.prior.read().some((row) => /^(run-resume|task-dispatch|worker-launch|stack-reservation|scope-lapse|merge)$/.test(row.event))).toBe(false);
        expect(w.ref()).toBe(w.E);
        expect(w.reflog()).toEqual(log);
      }
    }

    for (const scope of [false, true]) {
      const decision = `T1 ${scope ? "scope-request" : "approve"} (journal line 4)`;
      {
        const w = world(scope);
        const log = w.reflog();
        const before = readFileSync(w.path);
        const approval = w.approve("preliminary");
        await approval.at("preliminary");
        const successor = w.start("start-released");
        await successor.at("start-released");
        const id = w.successor().id;
        approval.go("preliminary");
        assertRefusal(await approval.done, id);
        expect(readFileSync(w.path)).toEqual(before);
        expect(w.approvalRows()).toEqual([]);
        expect(existsSync(w.path + ".append.stage")).toBe(false);
        successor.go("start-released");
        const result = await successor.done;
        expect([0, 2], result.stderr + result.stdout).toContain(result.code);
        await refuseTwice(w, id, log);
      }
      {
        const w = world(scope);
        const log = w.reflog();
        const graph = readFileSync(join(tickmarkrDir(w.repo), "graph.json"));
        const approval = w.approve("admitted,projection");
        await approval.at("admitted");
        const successor = w.start(scope ? "start-released,before-warning" : "start-released");
        await successor.at("start-released");
        const id = w.successor().id;
        successor.go("start-released");
        approval.go("admitted");
        await approval.at("projection");
        if (scope) expect((await successor.done).signal).toBe("SIGKILL");
        approval.go("projection");
        const result = await approval.done;
        expect(result.code, result.stderr + result.stdout).toBe(0);
        expect(result.stdout).toContain(`superseded by ${id}`);
        expect(result.stdout).toContain("approval disposition dispatch");
        expect(result.stdout).toContain('"status":"recorded-no-owner"');
        if (scope) {
          expect(readFileSync(join(tickmarkrDir(w.repo), "graph.json"))).toEqual(graph);
          expect(existsSync(join(tickmarkrDir(w.repo), "graph.lock"))).toBe(false);
        }
        expect(w.approvalRows().map((row) => row.event)).toEqual(scope ? ["task-approved", "graph-rehash"] : ["task-approved"]);
        if (scope) {
          checkReport((await w.resume(id)).stderr, id, decision);
        } else {
          const started = await successor.done;
          expect([0, 2], started.stderr + started.stdout).toContain(started.code);
          checkReport(started.stderr, id, decision);
        }
        await refuseTwice(w, id, log, decision);
      }
      for (const cut of ["start-sync", "before-warning"]) {
        const w = world(scope);
        const log = w.reflog();
        const approved = await w.approve().done;
        expect(approved.code, approved.stderr).toBe(0);
        const crashed = await w.start(cut).done;
      expect(crashed.signal, cut + "\n" + crashed.stdout + crashed.stderr).toBe("SIGKILL");
        const { id, path } = w.successor();
        expect(w.prior.read().filter((row) => row.event === "superseded")).toEqual([]);
        const start = readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))
          .find((row) => row.event === "run-start");
        const ref = `refs/heads/${start.data.branch}`;
        if (cut === "before-warning") w.git("update-ref", "-d", ref);
        const first = await w.resume(id);
        checkReport(first.stderr, id, decision);
        expect(w.prior.read().filter((row) => row.event === "superseded")).toEqual([]);
        if (cut === "before-warning") {
          expect(first.code).toBe(1);
          expect(first.stderr.indexOf("accepted but unenacted decisions")).toBeLessThan(first.stderr.indexOf("does not hold its last published tip"));
          w.git("update-ref", ref, start.data.baseRef);
        }
        await refuseTwice(w, id, log, decision);
        expect(w.prior.read().filter((row) => row.event === "superseded")).toHaveLength(1);
        checkReport((await w.resume(id)).stderr, id, decision);
      }
    }

    for (const [cut, scope] of [["approval-prefix", false], ["approval-pair", true]] as const) {
      const w = world(scope);
      expect((await w.approve(cut).done).signal).toBe("SIGKILL");
      const before = readFileSync(w.path);
      const log = w.reflog();
      const started = await w.start("start-sync").done;
      expect(started.signal, started.stderr).toBe("SIGKILL");
      const id = w.successor().id;
      expect((await w.resume(id)).stderr).not.toContain("accepted but unenacted decisions");
      await refuseTwice(w, id, log);
      expect(readFileSync(w.path)).toEqual(before);
      expect(w.approvalRows()).toEqual([]);
    }

    const prior = world();
    expect((await prior.approve().done).code).toBe(0);
    const started = await prior.start().done;
    expect([0, 2], started.stderr + started.stdout).toContain(started.code);
    checkReport(started.stderr, prior.successor().id, "T1 approve (journal line 4)");
  }, 240_000);

});

describe("tickmarkr status + report", () => {
  test("status reads graph + latest journal; report aggregates telemetry", async () => {
    const repo = repoWithPrd();
    await compile(["feature.prd.md"], repo);
    const j = Journal.create(repo, "run-cli");
    j.append("run-start", undefined, { baseRef: "x", commands: {}, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)) });
    j.append("task-dispatch", "T1", { assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" }, attempt: 0 });
    j.append("task-done", "T1");
    j.telemetry({ taskId: "T1", shape: "implement", adapter: "fake", model: "fake-1", channel: "sub", attempts: 1, outcome: "done", durationMs: 5 });
    const st = await status([], repo);
    expect(st).toContain("T1");
    expect(st).toContain("done");
    const rp = await report(["run-cli"], repo);
    expect(rp).toContain("tickmarkr engagement — run-cli");
    expect(rp).toContain("engagement summary — audit trail:");
    expect(rp).toContain("fake:fake-1");
    expect(rp).toMatch(/tickmark rate|National Office|spend/i);
  });
});

describe("tickmarkr init", () => {
  test("writes repo overlay + global config + native spec template (custom dir) and runs doctor", async () => {
    const repo = makeRepo({ "a.txt": "x" });
    const globalDir = mkdtempSync(join(tmpdir(), "tickmarkr-init-g-"));
    const probe = vi.fn(async () => ({ installed: true, authed: true, models: [] }));
    // channels is a required WorkerAdapter member: init's readiness card asks it for routable workers.
    const adapters = [{ id: "init-stub", vendor: "test", probe, channels: () => [] }] as unknown as WorkerAdapter[];
    const allAdaptersSpy = vi.spyOn(registry, "allAdapters").mockReturnValue(adapters);
    let out: string;
    try {
      out = await init(["--global-dir", globalDir], repo);
    } finally {
      allAdaptersSpy.mockRestore();
    }
    expect(existsSync(join(tickmarkrDir(repo), "config.yaml"))).toBe(true);
    expect(existsSync(join(globalDir, "config.yaml"))).toBe(true);
    expect(existsSync(join(tickmarkrDir(repo), "doctor.json"))).toBe(true);
    expect(existsSync(join(repo, "tickmarkr.spec.md"))).toBe(true); // template written at repo root
    expect(out).toContain("init-stub");
    expect(probe).toHaveBeenCalledOnce(); // injected adapter only — no installed CLI is probed
    expect(out).toContain("next: tickmarkr start \"<what you want built>\" — or edit tickmarkr.spec.md, then tickmarkr compile tickmarkr.spec.md && tickmarkr plan && tickmarkr run");
    expect(out).toContain("environments:");
    expect(out).toContain(
      "the full cockpit — every worker, judge, and consult is a visible pane you can watch and unblock · https://herdr.dev",
    );
    expect(out).toContain(
      "tickmarkr init --agent --runs installs the tickmarkr-loop, tickmarkr-auto and tickmarkr-overseer skills + AGENTS.md so Claude Code (or any agent CLI) drives the loop natively",
    );
    expect(out).toContain("no herdr, Herdr app, Orca or Rex terminal? same fail-closed gates, headless subprocess driver");
    expect(out).not.toContain("legacy: no herdr?");
    const retired = ["dro", "vr"].join("");
    expect(out).not.toMatch(new RegExp(`next:.*\\b${retired}\\b`));
    const spec = readFileSync(join(repo, "tickmarkr.spec.md"), "utf8");
    expect(spec).toContain("<!-- tickmarkr:spec -->");

    // skip-if-exists: a hand-edited spec survives a re-init untouched (never overwrites)
    writeFileSync(join(repo, "tickmarkr.spec.md"), "<!-- tickmarkr:spec -->\n## T1: kept\n- acceptance:\n  - kept\n");
    const out2 = await init(["--global-dir", globalDir], repo);
    expect(out2).toMatch(/kept existing.*tickmarkr\.spec\.md/);
    expect(readFileSync(join(repo, "tickmarkr.spec.md"), "utf8")).toContain("## T1: kept");
  });

  test("the init CLI test's next-step assertion expects the start-first line, so the old edit-first line fails", async () => {
    const repo = makeRepo({ "a.txt": "x" });
    const globalDir = mkdtempSync(join(tmpdir(), "tickmarkr-init-g-"));
    const allAdaptersSpy = vi.spyOn(registry, "allAdapters").mockReturnValue([]);
    let out: string;
    try {
      out = await init(["--global-dir", globalDir], repo);
    } finally {
      allAdaptersSpy.mockRestore();
    }
    const startFirst =
      'next: tickmarkr start "<what you want built>" — or edit tickmarkr.spec.md, then tickmarkr compile tickmarkr.spec.md && tickmarkr plan && tickmarkr run';
    const editFirst = "next: edit tickmarkr.spec.md, then tickmarkr compile tickmarkr.spec.md && tickmarkr plan && tickmarkr run";
    expect(out).toContain(startFirst);
    expect(out).not.toContain(editFirst); // the old edit-first line fails here
  });
});

describe("tickmarkr doctor — model detection (injectable adapters seam, zero-token)", () => {
  // minimal WorkerAdapter stubs: doctor only touches id/probe/listModels — cast keeps the fixture lean (ponytail).
  const stub = (id: string, listModels?: () => Promise<string[]>) =>
    ({ id, vendor: "x", probe: async () => ({ installed: true, authed: true, models: [] }), listModels }) as unknown as WorkerAdapter;

  test("resolving listModels persists models + modelsDetectedAt; a throwing one fails open", async () => {
    const repo = makeRepo({ "a.txt": "x" });
    const okAdapter = stub("ok-list", async () => ["m1", "m2"]);
    const badAdapter = stub("bad-list", async () => { throw new Error("list surface broke"); });
    const out = await doctor(["--"], repo, [okAdapter, badAdapter]); // never throws — detection is advisory
    expect(out).toMatch(/capability matrix/);
    const dj = JSON.parse(readFileSync(join(tickmarkrDir(repo), "doctor.json"), "utf8"));
    expect(dj["ok-list"].models).toEqual(["m1", "m2"]);
    expect(typeof dj["ok-list"].modelsDetectedAt).toBe("string"); // stamp written AFTER the loop, into the single writeDoctor
    expect(dj["bad-list"].models).toEqual([]); // fail-open: unchanged
    expect(dj["bad-list"].modelsDetectedAt).toBeUndefined();
  });
});

describe("tickmarkr doctor — model drift suggestion fragment (MODEL-05/06/07)", () => {
  const stub = (id: string, listModels?: () => Promise<string[]>) =>
    ({ id, vendor: "x", probe: async () => ({ installed: true, authed: true, models: [] }), listModels }) as unknown as WorkerAdapter;
  const installed = (models: string[], at?: string): AuthHealth => ({ installed: true, authed: true, models, ...(at ? { modelsDetectedAt: at } : {}) });
  // codex seeds fable-adjacent frontier gpt-5.6-sol; a real CLI that drops it must surface a tombstone (LIVE-CHECK finding 5)
  const CODEX_DRIFT = ["gpt-5.5", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.7-nova"];

  test("wiring: doctor prints the fragment on drift; omits it entirely when detection matches config", async () => {
    const driftRepo = makeRepo({ "a.txt": "x" });
    const out = await doctor(["--"], driftRepo, [stub("codex", async () => CODEX_DRIFT)]);
    expect(out).toContain("paste-ready overlay");
    expect(out).toContain("tiers:");
    expect(out).toContain("gpt-5.6-sol: null");

    const cleanRepo = makeRepo({ "a.txt": "x" });
    const clean = await doctor(["--"], cleanRepo, [stub("codex", async () => ["gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"])]);
    expect(clean).not.toContain("paste-ready overlay");
    expect(clean).not.toContain("tiers:");
  });

  test("never-writes (MODEL-05 posture): repo overlay byte-identical after doctor; only doctor.json is tickmarkr's write", async () => {
    const repo = makeRepo({ "a.txt": "x" });
    mkdirSync(join(repo, ".tickmarkr"), { recursive: true });
    const overlay = join(repo, ".tickmarkr", "config.yaml");
    writeFileSync(overlay, "concurrency: 2\n");
    const before = readFileSync(overlay);
    // drill 2026-07-10: adding writeFileSync(overlay, frag) to doctor.ts turns this red (never-writes)
    await doctor(["--"], repo, [stub("codex", async () => ["gpt-5.5"])]); // heavy drift → fragment produced
    expect(readFileSync(overlay).equals(before)).toBe(true);
    // tickmarkr's only writes under .tickmarkr are doctor.json (+ tickmarkrDir's own .gitignore); config.yaml is never touched
    expect(readdirSync(tickmarkrDir(repo)).sort()).toEqual([".gitignore", "config.yaml", "doctor.json"]);
  });

  test("round-trip (MODEL-07 tie): doctor's own fragment loads — tombstone applies, addition inert, uncommented ??? / typo tier fails loud", () => {
    // pins the PASTE FLOW; the enum boundary itself is pinned at tests/config/config.test.ts:91 — not duplicated here.
    const base = loadConfig(makeRepo({ "a.txt": "x" }), { globalDir: mkdtempSync(join(tmpdir(), "tickmarkr-rt-g-")) });
    const frag = suggestOverlay(base, { codex: installed(CODEX_DRIFT, "2026-07-10T09:00:00.000Z") }, allAdapters());

    const write = (yaml: string) => {
      const repo = makeRepo({ "a.txt": "x" });
      const globalDir = mkdtempSync(join(tmpdir(), "tickmarkr-rt-g-"));
      mkdirSync(join(repo, ".tickmarkr"), { recursive: true });
      writeFileSync(join(repo, ".tickmarkr", "config.yaml"), yaml);
      return { repo, globalDir };
    };

    // paste verbatim → loads clean, tombstone applied, commented addition never materializes
    const { repo, globalDir } = write(frag);
    const cfg = loadConfig(repo, { globalDir });
    expect("gpt-5.6-sol" in cfg.tiers.codex.models).toBe(false);
    expect("gpt-5.7-nova" in cfg.tiers.codex.models).toBe(false);
    // sanity: the fragment really did carry both a tombstone and a commented addition
    const parsed = parse(frag) as { tiers: { codex: { models: Record<string, unknown> } } };
    expect(parsed.tiers.codex.models["gpt-5.6-sol"]).toBeNull();

    // operator uncomments the addition WITHOUT classifying → ??? is not a tier → fail loud
    const uncommented = write(frag.replace(/# (gpt-5\.7-nova): \?\?\?/, "$1: ???"));
    expect(() => loadConfig(uncommented.repo, { globalDir: uncommented.globalDir })).toThrow(ConfigError);
    // …or fat-fingers the tier → fail loud
    const typo = write(frag.replace(/# (gpt-5\.7-nova): \?\?\?/, "$1: fronteir"));
    expect(() => loadConfig(typo.repo, { globalDir: typo.globalDir })).toThrow(ConfigError);
  });
});

describe("built-cli helper (OBS-96 piece 1)", () => {
  test("test: a forced non-zero exit from the built CLI in a test using the shared helper produces a failure message containing the exit status and the child's stderr", () => {
    const failed: BuiltCliResult = {
      status: 1,
      signal: null,
      stderr: "fatal error: something went wrong",
      stdout: "",
      durationMs: 1500,
    };
    expect(() => assertCliSuccess(failed, "forced failure")).toThrow(/exit status: 1[\s\S]*fatal error: something went wrong/);
  });

  test("test: a forced non-zero exit from the built CLI in a test using the shared helper produces a failure message containing the elapsed wall-clock duration", () => {
    const failed: BuiltCliResult = {
      status: 1,
      signal: null,
      stderr: "error output",
      stdout: "",
      durationMs: 14500,
    };
    expect(() => assertCliSuccess(failed, "slow failure")).toThrow(/elapsed: 14500ms/);
  });

  // --- currency drills: the entry is owned by CURRENCY, not presence ---------------------------
  // A stale entry satisfies an existence test, no build runs, and the red that follows is an
  // assertion diff reading as a genuine command-line regression — on a release tree, the most
  // expensive place to read it. Each drill carries the negative control it must beat.
  const T0 = 1_700_000_000_000; // fixed: Date.now() would make the fixture's own age the variable
  const setMtime = (path: string, ms: number) => utimesSync(path, ms / 1000, ms / 1000);
  // entry + a source tree with one file at the top and one nested below it
  const currencyFixture = () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-currency-"));
    const srcDir = join(dir, "src");
    const nested = join(srcDir, "cli", "commands");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(srcDir, "index.ts"), "top\n");
    writeFileSync(join(nested, "version.ts"), "nested\n");
    const entry = join(dir, "dist", "cli", "index.js");
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "built\n");
    return { dir, srcDir, entry, top: join(srcDir, "index.ts"), nested: join(nested, "version.ts") };
  };
  // the comparison this task replaces: it can only see whether the entry is there at all
  const existenceOnlyWouldBuild = (entry: string) => !existsSync(entry);
  // a seam build: it records that it ran and writes a runnable private entry under the outDir the helper owns
  const seamBuild = (built: string[], label: string, body = "") => (dir: string) => {
    built.push(label);
    mkdirSync(join(dir, "dist", "cli"), { recursive: true });
    writeFileSync(join(dir, "dist", "cli", "index.js"), body);
  };

  test("test: an entry whose modification time predates the newest source file makes the shared preparation run its build step while an entry newer than every source file makes it run none; a preparation deciding on existence alone runs none in both cases and fails", () => {
    const f = currencyFixture();
    try {
      const built: string[] = [];
      for (const src of [f.top, f.nested]) setMtime(src, T0);

      setMtime(f.entry, T0 - 60_000); // built before the last source edit — stale
      expect(prepareBuiltCli({ entry: f.entry, srcDir: f.srcDir, build: seamBuild(built, "stale") })).not.toBe(f.entry);
      const existenceOnStale = existenceOnlyWouldBuild(f.entry);

      setMtime(f.entry, T0 + 60_000); // built after every source edit — current
      expect(prepareBuiltCli({ entry: f.entry, srcDir: f.srcDir, build: seamBuild(built, "current") })).toBe(f.entry);
      const existenceOnCurrent = existenceOnlyWouldBuild(f.entry);

      expect(built).toEqual(["stale"]); // built exactly once, for the stale entry

      // control: existence alone reads both entries as fine, so it skips the build the stale case
      // needs — the two cases are indistinguishable to it, which is how the 2.1.3 red was authored.
      expect([existenceOnStale, existenceOnCurrent]).toEqual([false, false]);
      expect(existenceOnStale).not.toBe(true);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  test("test: an absent entry still makes that preparation run its build step; a currency comparison that forgets the missing case leaves the first spawn with no entry at all and fails", () => {
    const f = currencyFixture();
    try {
      for (const src of [f.top, f.nested]) setMtime(src, T0);
      rmSync(f.entry);

      // control: a comparison written only for the stale case — a missing entry has no mtime to
      // compare, it reads as "nothing older than the source", and it returns "no build needed".
      const forgetsMissing = (entry: string, srcDir: string) =>
        newestMtimeMs(srcDir) > (statSync(entry, { throwIfNoEntry: false })?.mtimeMs ?? Number.POSITIVE_INFINITY);
      expect(forgetsMissing(f.entry, f.srcDir)).toBe(false);
      expect(existsSync(f.entry)).toBe(false); // …so the first spawn would have no entry at all

      const built: string[] = [];
      const prepared = prepareBuiltCli({ entry: f.entry, srcDir: f.srcDir, build: seamBuild(built, "absent") });
      expect(built).toEqual(["absent"]);
      expect(existsSync(prepared)).toBe(true);
      expect(existsSync(f.entry)).toBe(false); // the private entry stands in; the ROOT path is never written
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  test("test: a source file nested below the top of the source tree and newer than the entry still makes it build; a comparison reading only the files directly under the source root misses it and fails", () => {
    const f = currencyFixture();
    try {
      setMtime(f.top, T0 - 120_000);
      setMtime(f.entry, T0 - 60_000);
      setMtime(f.nested, T0); // the only edit newer than the entry, two levels down

      // control: a scan of the files directly under src/ — src/cli/ is a directory, not a file, so
      // the edit inside it is invisible and the stale entry is graded as current.
      const shallowOnlyWouldBuild = (entry: string, srcDir: string) => {
        const entryMtimeMs = statSync(entry).mtimeMs;
        return readdirSync(srcDir, { withFileTypes: true })
          .filter((e) => e.isFile())
          .some((e) => statSync(join(srcDir, e.name)).mtimeMs > entryMtimeMs);
      };
      expect(shallowOnlyWouldBuild(f.entry, f.srcDir)).toBe(false);

      const built: string[] = [];
      expect(prepareBuiltCli({ entry: f.entry, srcDir: f.srcDir, build: seamBuild(built, "nested") })).not.toBe(f.entry);
      expect(built).toEqual(["nested"]);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  // A scratch copy of this checkout whose ROOT dist holds one stale entry that fails visibly: it records its argv in a
  // marker file and exits 86. Every reader runs there under the production configuration through its own launch path —
  // one spawning test per file, the e2e board under TICKMARKR_E2E=1 — so a reader that reaches the ROOT entry in any form
  // reds, while the helper's private entry (a real build of the scratch sources) passes.
  const READER_TITLES: Readonly<Record<string, string>> = {
    "tests/cli/bin.test.ts": "the built CLI responds identically through every bin symlink",
    "tests/cli/cli.test.ts": "built CLI: help/-h/--help exit 0 with USAGE on stdout",
    "tests/cli/focused-verify-exit.test.ts": "the built CLI gives a sandboxed fake worker a focused daemon fixture red then green with matching commits and no full proof",
    "tests/cli/route.test.ts": "built CLI: literal argv, repeated files, stdout JSON, no launches or writes even on refusal",
    "tests/cli/version.test.ts": "the built CLI's version command reports the same version string as the package manifest",
    "tests/e2e/deaf-board.e2e.test.ts": "pointer report, then Down: the built CLI moves the selection",
    "tests/repo/packed-answers.test.ts": "the packed file gives the known answers",
  };
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const staleRootCheckout = () => {
    const scratch = mkdtempSync(join(tmpdir(), "tickmarkr-stale-root-"));
    for (const dir of ["src", "tests", "scripts", "skills", "schema", "fixtures"]) cpSync(join(ROOT, dir), join(scratch, dir), { recursive: true });
    for (const name of ["package.json", "package-lock.json", "tsconfig.json", "vitest.config.ts"]) cpSync(join(ROOT, name), join(scratch, name));
    symlinkSync(join(ROOT, "node_modules"), join(scratch, "node_modules"), "dir");
    const marker = join(scratch, "root-entry-ran");
    const stale = join(scratch, "dist", "cli", "index.js");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stderr.write("stale ROOT entry ran\\n");
process.exit(86);
`);
    utimesSync(stale, 946_684_800, 946_684_800); // 2000-01-01: older than every copied source file
    return { scratch, marker, stale };
  };
  const runReaders = async (scratch: string, files: string[]) => {
    const report = join(scratch, "readers.json");
    rmSync(report, { force: true });
    const env: NodeJS.ProcessEnv = { ...process.env, TICKMARKR_E2E: "1", VITEST_MAX_FORKS: "2", NO_COLOR: "1", FORCE_COLOR: "0" };
    for (const key of ["TICKMARKR_BUILT_CLI_ENTRY", "TICKMARKR_CI_RECORD", "TICKMARKR_CI_COVERAGE_BLOB"]) delete env[key];
    const run = await runOwned(process.execPath, [join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "--configLoader", "runner",
      "--config", "vitest.config.ts", ...files, "--testNamePattern", files.map((rel) => escapeRe(READER_TITLES[rel]!)).join("|"),
      "--reporter", "json", "--outputFile", report], { cwd: scratch, env, ms: 240_000 });
    if (run.unresolved || run.survivors.length > 0) throw new Error(ownedFailures(run, "reader run").join("; "));
    const json = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) as { testResults: { name: string; message?: string; assertionResults: { title: string; status: string; failureMessages?: string[] }[] }[] } : { testResults: [] };
    const base = realpathSync(scratch); // the report names files by their real path (macOS tmp is a symlink)
    const results = Object.fromEntries(json.testResults.flatMap((r) => r.assertionResults
      .filter((a) => a.title === READER_TITLES[relative(base, r.name)])
      .map((a) => [relative(base, r.name), { status: a.status, failures: (a.failureMessages ?? []).join("\n") }])));
    const statuses = Object.fromEntries(Object.entries(results).map(([rel, r]) => [rel, r.status]));
    const failures = json.testResults.flatMap((r) => [r.message ?? "", ...r.assertionResults.flatMap((a) => a.failureMessages ?? [])]).filter(Boolean);
    return { run, results, statuses, log: [run.out, run.err, ...failures].join("\n").slice(-8_000) };
  };
  // the board's own probe (deaf-board.e2e.test.ts skips without a python3 that has pty)
  const python = (() => { try { execFileSync("python3", ["-c", "import pty"], { stdio: "ignore" }); return true; } catch { return false; } })();

  test("a stale root dist makes the built-cli helper return a private entry that every reader runs and never rewrites the root entry", async () => {
    // 1) the helper's own decision, through its seams: stale ROOT entry in, private entry out, ROOT entry untouched
    const f = currencyFixture();
    try {
      for (const src of [f.top, f.nested]) setMtime(src, T0);
      setMtime(f.entry, T0 - 60_000); // a ROOT entry built before the last source edit — stale
      const rootBytes = readFileSync(f.entry, "utf8");
      const rootMtimeMs = statSync(f.entry).mtimeMs;
      const built: string[] = [];
      const prepared = prepareBuiltCli({ entry: f.entry, srcDir: f.srcDir, build: seamBuild(built, "private", 'process.stdout.write("private entry\\n");\n') });
      expect(built).toEqual(["private"]);
      expect(prepared).not.toBe(f.entry);
      expect(prepared.startsWith(f.dir + "/")).toBe(false); // outside the tree whose ROOT entry is stale
      // a real reader run of what the helper returned, through the readers' own spawn helper
      const saved = process.env.TICKMARKR_BUILT_CLI_ENTRY;
      process.env.TICKMARKR_BUILT_CLI_ENTRY = prepared;
      try {
        const r = spawnCli([]);
        assertCliSuccess(r, "private entry");
        expect(r.stdout).toBe("private entry\n");
      } finally {
        process.env.TICKMARKR_BUILT_CLI_ENTRY = saved;
      }
      // the stale ROOT entry is never rewritten: same bytes, same modification time
      expect(readFileSync(f.entry, "utf8")).toBe(rootBytes);
      expect(statSync(f.entry).mtimeMs).toBe(rootMtimeMs);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }

    // 2) every reader's real launch path in a checkout whose ROOT entry is stale and fails visibly
    const c = staleRootCheckout();
    try {
      const staleBytes = readFileSync(c.stale, "utf8");
      const staleMtimeMs = statSync(c.stale).mtimeMs;
      const readers = await runReaders(c.scratch, [...DIST_COUPLED_TESTS]);
      const board = "tests/e2e/deaf-board.e2e.test.ts";
      expect(Object.keys(readers.results).sort(), readers.log).toEqual([...DIST_COUPLED_TESTS].sort());
      for (const rel of DIST_COUPLED_TESTS.filter((r) => r !== board)) expect(readers.statuses[rel], `${rel}\n${readers.log}`).toBe("passed");
      // the board's own red after it painted (OBS-965 selection evidence, outside this task) still proves its PTY launched a
      // working entry: the stale ROOT entry exits 86 before any paint
      const boardRun = readers.results[board]!;
      if (!python) expect(boardRun.status).toBe("skipped");
      else if (boardRun.status !== "passed") expect(boardRun.failures, readers.log).toContain('"painted":true');
      expect(existsSync(c.marker), `no reader ran the stale ROOT entry: ${existsSync(c.marker) ? readFileSync(c.marker, "utf8") : ""}`).toBe(false);
      expect(readFileSync(c.stale, "utf8")).toBe(staleBytes);
      expect(statSync(c.stale).mtimeMs).toBe(staleMtimeMs);
      expect(readdirSync(join(c.scratch, "dist"), { recursive: true, encoding: "utf8" }).sort()).toEqual(["cli", join("cli", "index.js")]);

      // the control: the same run with one reader planted onto the ROOT entry reds and the marker records it
      const version = join(c.scratch, "tests/cli/version.test.ts");
      const source = readFileSync(version, "utf8");
      const planted = source.replace("entry = prepareBuiltCli();", 'entry = (prepareBuiltCli(), join(ROOT, "dist", "cli", "index.js"));');
      expect(planted, "the control plants the ROOT entry").not.toBe(source);
      writeFileSync(version, planted);
      const control = await runReaders(c.scratch, ["tests/cli/version.test.ts"]);
      expect(control.run.exitCode, control.log).not.toBe(0);
      expect(control.statuses).toEqual({ "tests/cli/version.test.ts": "failed" });
      expect(readFileSync(c.marker, "utf8")).toBe('["version"]\n');
      expect(statSync(c.stale).mtimeMs).toBe(staleMtimeMs);
    } finally {
      rmSync(c.scratch, { recursive: true, force: true });
    }
  }, 300_000);

  test("both test files that spawn the built entry take it from that one shared preparation, so a diff adding the currency comparison to one setup hook while the other still decides on existence alone fails", () => {
    for (const rel of ["tests/cli/cli.test.ts", "tests/cli/version.test.ts"]) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      // the setup hook takes its entry from the shared preparation, called with no arguments of its own…
      expect(src).toMatch(/beforeAll\(\(\) => \{\s*entry = prepareBuiltCli\(\);\s*\}/);
      // …and decides nothing locally: no file-local build step, and no existence test standing in
      // for the currency comparison.
      expect(src).not.toMatch(/\[\s*["']run["'],\s*["']build["']\s*\]/);
      expect(src).not.toMatch(/if\s*\(!?\s*existsSync\(ENTRY\)\)/);
    }
  });

  test("test: every built-CLI assertion in both test files runs through the shared helper rather than a raw spawnSync assertion", () => {
    for (const rel of ["tests/cli/cli.test.ts", "tests/cli/version.test.ts"]) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      expect(src).not.toMatch(/\bspawnSync\s*\(/);
      expect(src).toMatch(/\bassertCli(Success|Exit)\s*\(/);
    }
  });

  test("the helper's failure message alone is enough to distinguish a slow cold-contention failure from a fast genuine regression without re-running anything", () => {
    const slow: BuiltCliResult = { status: 1, signal: null, stderr: "test timeout error", stdout: "", durationMs: 75000 };
    const fast: BuiltCliResult = { status: 1, signal: null, stderr: "assertion failed: expected 5 to be 10", stdout: "", durationMs: 800 };
    const slowMsg = captureAssertFail(() => assertCliSuccess(slow, "cold contention"));
    const fastMsg = captureAssertFail(() => assertCliSuccess(fast, "real bug"));
    expect(slowMsg).toContain("elapsed: 75000ms");
    expect(fastMsg).toContain("elapsed: 800ms");
    expect(slowMsg).toMatch(/elapsed: (\d+)ms/);
    expect(fastMsg).toMatch(/elapsed: (\d+)ms/);
    expect(Number(slowMsg.match(/elapsed: (\d+)ms/)![1])).toBeGreaterThan(30000);
    expect(Number(fastMsg.match(/elapsed: (\d+)ms/)![1])).toBeLessThan(5000);
  });
});

describe("OBS-96 fix (piece 3) — dist mid-suite rewrite race", () => {
  // The rig's telemetry (scripts/repro-obs96.mjs REPRO_RECORD) captured the contended resource:
  // bin.test.ts rewrote ROOT dist (tsc truncate-then-write) while forks here + version.test.ts
  // spawned node dist/cli/index.js and imported a mid-rewrite module (dist/route/router.js, empty →
  // SyntaxError, exit 1, no stdout). A first run in a freshly built dist passes iff no reader can
  // overlap a writer of the dist it reads. Until v2.29.0 the remedy was scheduling: the dist-coupled
  // files ran in one single fork after the parallel fan-out. v2.29.0 T2 (SCOPE-2290 A3, R64 Q1)
  // removes the writer instead: no test writes ROOT dist, every build goes to a private tree its file
  // owns, so the built-cli files pool beside every other file. The production runner snapshots
  // root dist before the run and checks it after the pooled files and single-fork tail finish.
  //
  // Fix verification record (2026-07-19, this host — darwin arm64 18-way), for the scheduling remedy:
  //   pre-fix c20c22f: rig cold attempt reproduced the target signature (probe crashes both files,
  //     missingDist:false, warm-control 1200 reads / 0 crashes green) — the rig is live, not an artifact;
  //   post-fix fd1f7dc: 5/5 independently cold rig attempts — cold `npm test` exit 0, failedFiles [],
  //     `✓ |built-cli| cli.test.ts + version.test.ts + bin.test.ts` serialized at the tail of each run;
  //     the rig's part-(b) probe still crashes by construction (it spawns its own concurrent
  //     `npm run build` writers OUTSIDE vitest — the raw mechanism, which no suite scheduling can or
  //     should mask) and each probe red's paired warm control stayed green, so those reds are the
  //     manufactured race, not a suite regression.
  interface ProjectEntry {
    test: {
      name?: string;
      pool?: string;
      include?: string[];
      exclude?: string[];
      poolOptions?: { forks?: { singleFork?: boolean } };
    };
  }
  test("test: the full suite passes on a first run in a freshly built dist directory with no prior warm run in the same process", () => {
    // the cold-start claim, kept by a bounded real build into an empty private tree and a real first run of it
    const before = snapshotRootDist(ROOT);
    const fresh = privateBuiltCli(buildInto); // an explicit build: never the memoized entry another test already ran
    expect(fresh.startsWith(ROOT + "/")).toBe(false);
    const saved = process.env.TICKMARKR_BUILT_CLI_ENTRY;
    process.env.TICKMARKR_BUILT_CLI_ENTRY = fresh;
    try {
      const help = spawnCli(["--help"]);
      assertCliSuccess(help, "first run of a freshly built private dist");
      expect(help.stderr).toBe("");
      expect(help.stdout).toBe(`${USAGE}\n`);
      const version = spawnCli(["version"]);
      assertCliSuccess(version, "version from the freshly built private dist");
      expect(version.stdout).toBe(`${JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version}\n`);
    } finally {
      process.env.TICKMARKR_BUILT_CLI_ENTRY = saved;
    }
    expect(snapshotRootDist(ROOT)).toEqual(before);
  }, 300_000);

  test("no test reads the root dist directory while a build writes it, so a planted file that builds the root dist fails the closure", async () => {
    const tree = mkdtempSync(join(tmpdir(), "tickmarkr-root-writer-"));
    const seed = (rel: string, body: string) => {
      mkdirSync(dirname(join(tree, rel)), { recursive: true });
      writeFileSync(join(tree, rel), body);
    };
    try {
      for (const dir of ["src", "scripts"]) cpSync(join(ROOT, dir), join(tree, dir), { recursive: true });
      for (const file of ["vitest.config.ts", "package.json"]) cpSync(join(ROOT, file), join(tree, file));
      symlinkSync(join(ROOT, "node_modules"), join(tree, "node_modules"), "dir");
      seed("tests/setup.ts", "");
      const config = {
        compilerOptions: { target: "ES2022", module: "NodeNext", rootDir: "src", outDir: "dist", skipLibCheck: true, types: [] },
        files: ["src/obs96-fixture.ts"],
      };
      const emitted = "export const obs96 = 96;\n";
      seed("tsconfig.json", JSON.stringify(config));
      seed("src/obs96-fixture.ts", emitted);
      seed("scratch/tsconfig.json", JSON.stringify(config));
      seed("scratch/package.json", '{"type":"module"}');
      seed("scratch/src/obs96-fixture.ts", emitted);

      // R86: two write paths independently exercise the run-level guard, and the direct tsc variants
      // differ only in their destination. Keep the witnesses few to limit subprocess load during the fan-out.
      const cases = [
        { name: "shell-build", command: 'execSync("npm run -s build", { cwd: ROOT, timeout: 15_000 });' },
        { name: "direct-tsc-root", command: 'compileInto(ROOT);' },
        { name: "direct-tsc-scratch", command: 'compileInto(scratch);', privateBuild: true },
      ];
      const report = join(tree, "fixture.json");
      const env: NodeJS.ProcessEnv = { ...process.env, VITEST_MAX_FORKS: "1", NO_COLOR: "1", FORCE_COLOR: "0" };
      for (const key of ["TICKMARKR_CI_RECORD", "TICKMARKR_CI_COVERAGE_BLOB"]) delete env[key];

      for (const { name, command, privateBuild } of cases) {
        const file = `tests/cli/obs96-${name}.test.ts`;
        const output = "dist/obs96-fixture.js";
        const rootEntry = join(tree, output);
        // Start warm with the exact output bytes. The guard must still flag a rewrite.
        seed(output, emitted);
        utimesSync(rootEntry, 946_684_800, 946_684_800);
        seed(file, `
          import { execFileSync, execSync } from "node:child_process";
          import { readFileSync } from "node:fs";
          import { join } from "node:path";
          import { expect, test } from "vitest";
          const ROOT = ${JSON.stringify(tree)};
          const scratch = join(ROOT, "scratch");
          const tsc = join(ROOT, "node_modules/typescript/bin/tsc");
          const compileInto = (dir) => execFileSync(process.execPath, [tsc, "--outDir", join(dir, "dist")], { cwd: scratch, timeout: 15_000 });
          test(${JSON.stringify(name)}, () => {
            ${command}
            expect(readFileSync(join(${privateBuild ? "scratch" : "ROOT"}, ${JSON.stringify(output)}), "utf8"))
              .toBe(${JSON.stringify(emitted)});
          }, 20_000);
        `);
        const before = statSync(rootEntry).mtimeMs;
        rmSync(report, { force: true });
        const run = await runOwned(process.execPath, [join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "--configLoader", "runner",
          "--config", "vitest.config.ts", file, "--reporter", "default", "--reporter", "json", "--outputFile.json", report],
          { cwd: tree, env, ms: 45_000 });
        const log = `${name}\n${run.out}\n${run.err}`;
        expect(ownedFailures(run, name), log).toEqual([]);
        expect(existsSync(report), log).toBe(true);
        const json = JSON.parse(readFileSync(report, "utf8"));
        expect(json.testResults, log).toHaveLength(1);
        expect(json.testResults[0].assertionResults, log).toMatchObject([{ title: name, status: "passed" }]);
        const diagnostic = `OBS-96: root dist changed during Vitest: ${output}`;
        if (privateBuild) {
          expect(statSync(rootEntry).mtimeMs).toBe(before);
          expect(run.exitCode, log).toBe(0);
          expect(log).not.toContain(diagnostic);
        } else {
          expect(statSync(rootEntry).mtimeMs, log).not.toBe(before);
          expect(run.exitCode, log).toBe(1);
          expect(log).toContain(diagnostic);
        }
      }
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  }, 300_000);

  test("the built CLI helper readers are all assigned exclusively to the built-cli project", () => {
    const testFiles = readdirSync(join(ROOT, "tests"), { recursive: true, encoding: "utf8" }).filter((p) => p.endsWith(".test.ts"));
    expect([...DIST_COUPLED_TESTS].sort()).toEqual([
      "tests/cli/bin.test.ts",
      "tests/cli/cli.test.ts",
      "tests/cli/focused-verify-exit.test.ts",
      "tests/cli/route.test.ts",
      "tests/cli/version.test.ts",
      "tests/e2e/deaf-board.e2e.test.ts",
      "tests/repo/packed-answers.test.ts",
    ]);
    const readers = testFiles.map((p) => join("tests", p)).filter((rel) =>
      /TICKMARKR_BUILT_CLI_ENTRY|helpers\/built-cli|\bspawnCli\s*\(/.test(readFileSync(join(ROOT, rel), "utf8")));
    expect(readers.sort()).toEqual([...DIST_COUPLED_TESTS].sort());
    const projects = (vitestConfig as { test?: { projects?: ProjectEntry[] } }).test?.projects ?? [];
    const builtCli = projects.find((p) => p.test.name === "built-cli");
    expect(builtCli).toBeDefined();
    expect(builtCli!.test.include).toEqual(DIST_COUPLED_TESTS);
    expect(builtCli!.test.pool).toBeUndefined(); // the forks pool, as every other project
    for (const p of projects) {
      if (p.test.name === "built-cli") continue;
      for (const f of DIST_COUPLED_TESTS) expect(p.test.exclude).toContain(f);
    }
  });
});

function captureAssertFail(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    return String(e);
  }
  return "";
}
