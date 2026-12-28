// Queue row 391: a Rex pane selects the Rex driver, and one that cannot be driven runs headless and says why.
// Every environment is built here; the real environment's TERM_PROGRAM and REX_ values are scrubbed by tests/setup.ts.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { writeDoctor } from "../../src/adapters/registry.js";
import { hostRows, rexRow } from "../../src/cli/commands/doctor.js";
import { approve } from "../../src/cli/commands/approve.js";
import { init } from "../../src/cli/commands/init.js";
import { resume } from "../../src/cli/commands/resume.js";
import { withoutHostSession } from "../../src/drivers/host-env.js";
import { plan } from "../../src/cli/commands/plan.js";
import { run } from "../../src/cli/commands/run.js";
import { DEFAULT_CONFIG, type TickmarkrConfig } from "../../src/config/config.js";
import { admitRexHost, captureHost, classifyHost, driverEvidence, parseDriverOverride, pickDriver, preflightHostDriver } from "../../src/drivers/index.js";
import { RexDriver } from "../../src/drivers/rex.js";
import { formatOwnedName } from "../../src/drivers/types.js";
import { tickmarkrDir } from "../../src/graph/graph.js";
import { Journal } from "../../src/run/journal.js";
import { runInitWizardApp } from "../../src/tui/ink/init-app.js";
import { FakeRex, until } from "../helpers/fake-rex.js";
import { authedModels, COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const REX_LINE = "auto → rex (TERM_PROGRAM+REX_*)";
const headless = (why: string) => `auto → subprocess (Rex detected but not usable (${why}): running headless; pass --driver subprocess to silence)`;
const REX_HOST_ROW = "Rex — auto selects the rex driver when it can be driven";
const REX_WIZARD = "auto — resolves to rex here";
const BASE_LINE = "auto → subprocess (HERDR_ENV unset)";
const BASE_HOST_ROW = "no herdr, Herdr app, Orca or Rex host — seats run headless on the subprocess driver with no daemon board";

type Env = Record<string, string | undefined>;
const REX_PANES: Env[] = [
  { TERM_PROGRAM: "rex", REX_SESSION: "s1" }, // R1
  { TERM_PROGRAM: "rex", REX_SERVER: "/tmp/rex.sock", REX_BLOCK: "b1" }, // R1
  { TERM_PROGRAM: "Rex", REX_SERVER: "/tmp/rex.sock" }, // R2
];
const NOT_REX: Env[] = [
  { TERM_PROGRAM: "ghostty", REX_SERVER: "/tmp/rex.sock", REX_SESSION: "s1", REX_BLOCK: "b1" }, // R3 names alone
  { TERM_PROGRAM: "rex", REX_BIN_DIR: "/opt/rex/bin" }, // R3 REX_BIN_DIR only
  { TERM_PROGRAM: "rex", REX_SERVER: "  ", REX_SESSION: "\t", REX_BLOCK: " " }, // R3 whitespace only
];
const cfg = (driver: TickmarkrConfig["driver"]): TickmarkrConfig => ({ ...DEFAULT_CONFIG, driver });
const lineIn = (env: Env, driver: TickmarkrConfig["driver"] = "auto", override?: string) => {
  const c = cfg(driver);
  return driverEvidence(c, pickDriver(c, override, captureHost(env)), override);
};
const hostRow = (env: Env, driver: TickmarkrConfig["driver"] = "auto") => hostRows(env, "headless", driver)[0]!.detail;

const FAKE_DOCTOR = {
  fake: { installed: true, authed: true, models: [], modelAuth: authedModels(["fake-1", "fake-2"]) },
  "claude-code": { installed: false, authed: false, models: [] },
  codex: { installed: false, authed: false, models: [] },
  "cursor-agent": { installed: false, authed: false, models: [] },
  opencode: { installed: false, authed: false, models: [] },
  pi: { installed: false, authed: false, models: [] },
};

const stubPane = (env: Env) => { for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v); };

/** The mounted wizard (production stream path) at `columns`, on the driver row; returns every frame, ANSI stripped. */
async function mountedWizard(columns: number): Promise<string> {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
  const writes: string[] = [];
  const output = { isTTY: true, columns, rows: 60, write: (c: string) => { writes.push(c); return true; } } as unknown as NodeJS.WriteStream;
  await runInitWizardApp({
    fields: { driver: "auto", concurrency: 3, visibilityLlm: "headless", offerSkills: true, skillsDefault: true },
    input: input as unknown as NodeJS.ReadStream, output, initialInput: ["\x1b"],
  });
  return writes.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

let rex: FakeRex;
beforeEach(() => { rex = new FakeRex(); });
afterEach(() => { vi.unstubAllEnvs(); rex.dispose(); });

describe("queue row 391: a Rex pane", () => {
  const project = (shell = `echo ok > result.txt && ${COMMIT} ok`) => {
    const { repo, scriptPath } = setupRepo(
      [T("T1", { files: ["result.txt"] })],
      { tasks: { T1: [{ shell, result: { ok: true, summary: "ok" } }] } },
      "driver: auto\nvisibility: { llm: pane }\n",
    );
    writeDoctor(repo, FAKE_DOCTOR);
    vi.stubEnv("TICKMARKR_FAKE_SCRIPT", scriptPath);
    return repo;
  };
  const startRow = (repo: string) => {
    const runs = readdirSync(join(tickmarkrDir(repo), "runs"));
    expect(runs).toHaveLength(1);
    return { runId: runs[0]!, rows: Journal.open(repo, runs[0]!).read() };
  };

  test("runs a task to a green merge in Rex tabs, with a board beside the launching pane, and leaves no tab open", async () => {
    stubPane(rex.env());
    const repo = project();
    expect((await plan([], repo)).split("\n").filter((l) => l.startsWith("driver: "))).toEqual([`driver: ${REX_LINE}`]);
    const res = await run([], repo);
    expect(res.code, res.out).toBe(0);
    const { rows } = startRow(repo);
    expect(rows.find((e) => e.event === "run-start")!.data).toMatchObject({ driver: "rex", driverEvidence: REX_LINE });
    expect(rows.find((e) => e.event === "rex-admitted")!.data).toMatchObject({ rexVersion: "1.0.1", apiRevision: 31 });
    const opened = rex.calls().filter((c) => c.includes("window new") || c.includes(" split "));
    expect(opened.some((c) => c.includes(" T1 --focus=false"))).toBe(true);
    expect(opened.every((c) => c.includes("--focus=false"))).toBe(true);
    expect(Object.keys(rex.panes()).filter((id) => id !== "block:anchor").map((id) => rex.panes()[id])
      .filter((label) => !label!.includes(":watch:"))).toEqual([]);
    expect(rows.map((e) => e.event).filter((e) => e.startsWith("rex-") && e !== "rex-admitted")).toEqual([]);
  }, 120_000);

  test("parks a worker whose tab was closed by hand at once, with its work kept, and a resume ends a seat an earlier daemon left", async () => {
    stubPane(rex.env());
    const repo = project("echo half > result.txt; echo working; sleep 600");
    const running = run([], repo);
    await until(() => rex.started().some((_, n) => existsSync(join(rex.root, `screen-${n}`)) && rex.screen(n).includes("working")));
    const at = rex.started().findIndex((_, n) => rex.screen(n).includes("working"));
    const closed = Date.now();
    process.kill(-rex.started()[at]!, "SIGKILL");
    const res = await running;
    expect(res.code, res.out).not.toBe(0);
    expect(Date.now() - closed).toBeLessThan(60_000); // not the 30 minute silence window
    const { runId: id, rows } = startRow(repo);
    expect(rows.find((e) => e.event === "task-human")!.data).toMatchObject({ kind: "infra", reason: expect.stringMatching(/tab was closed.*Work preserved at refs\/tickmarkr\/preserved\//) });

    const prompts = join(tickmarkrDir(repo), "runs", id, "prompts");
    expect(readdirSync(prompts).filter((name) => name.endsWith(".out")).map((name) => readFileSync(join(prompts, name), "utf8")).join("")).toContain("working");

    const left = new RexDriver({ env: rex.env() });
    const slot = await left.slot(repo, formatOwnedName({ role: "worker", taskId: "T1", attempt: 0, runId: id }));
    await left.run(slot, "sleep 600");
    const before = rex.started().length;
    await resume([id], repo);
    expect(() => process.kill(-rex.started()[before - 1]!, 0)).toThrow(/ESRCH/);

    // The same when the resumed run has to go on without Rex.
    await left.run(await left.slot(repo, formatOwnedName({ role: "review", taskId: "T1", attempt: 1, runId: id })), "sleep 600");
    const last = rex.started().length;
    rex.whoami({ api_revision: 5 });
    await resume([id], repo);
    expect(() => process.kill(-rex.started()[last - 1]!, 0)).toThrow(/ESRCH/);

    // While nobody can say whether an earlier worker still runs, the task waits. That costs it no attempt and no checkout.
    const dispatched = () => startRow(repo).rows.filter((e) => e.event === "task-dispatch").length;
    const first = dispatched();
    writeFileSync(join(tickmarkrDir(repo), "runs", id, "rex-seats.json"), "{");
    await approve([id, "T1", "--by", "tester", "--reason", "go on"], repo);
    await resume([id], repo);
    expect(startRow(repo).rows.filter((e) => e.event === "task-human").at(-1)!.data).toMatchObject({ kind: "infra", reason: expect.stringMatching(/rex-seats\.json is unreadable .* release with/) });
    expect(dispatched()).toBe(first);
  }, 240_000);

  test("whose Rex cannot be driven runs headless under auto and says why on the driver line, in the journal and in doctor", async () => {
    stubPane(rex.env());
    rex.whoami({ api_revision: 5 });
    const why = "Rex 1.0.1 has api_revision 5; this tickmarkr needs 24 or newer";
    const repo = project();
    expect(await plan([], repo)).toContain(`driver: ${headless(why)}`);
    const res = await run([], repo);
    expect(res.code, res.out).toBe(0);
    expect(startRow(repo).rows.find((e) => e.event === "run-start")!.data).toMatchObject({ launchHost: "rex", driver: "subprocess", driverEvidence: headless(why) });
    expect(rex.started()).toEqual([]);
    expect(await rexRow(process.env, { driver: "auto" })).toEqual({ verdict: "warn", detail: expect.stringContaining(why) });
  }, 120_000);

  test("refuses a chosen Rex that cannot be driven, before any run exists, and names the other choice", async () => {
    stubPane(rex.env());
    rex.fail("whoami", 4);
    const repo = project();
    await expect(run(["--driver", "rex"], repo)).rejects.toThrow(/refusing driver 'rex': planted whoami failure.*--driver subprocess/);
    expect(existsSync(join(tickmarkrDir(repo), "runs"))).toBe(false);
    await expect(admitRexHost(cfg("rex"), undefined, "rex", rex.env())).rejects.toThrow(/refusing driver 'rex'/);
    expect(await rexRow(rex.env(), cfg("rex"))).toMatchObject({ verdict: "fail" });
    // off its host the config line is what is refused, and nothing is asked of Rex
    const before = rex.calls().length;
    await expect(preflightHostDriver(cfg("rex"), undefined, "none", repo, rex.env())).rejects.toThrow(/refusing driver 'rex' \(config line 'driver: rex'\): detected host is none/);
    expect(rex.calls()).toHaveLength(before);
    expect(await admitRexHost(cfg("auto"), undefined, "none", rex.env())).toEqual({});
    expect(await admitRexHost(cfg("auto"), "subprocess", "rex", rex.env())).toEqual({});
    expect(rex.calls()).toHaveLength(before);
  });

  test("is recognised by its terminal and one session name, and selects rex on every surface", async () => {
    for (const env of REX_PANES) {
      expect(classifyHost(env as NodeJS.ProcessEnv)).toBe("rex");
      expect(pickDriver(cfg("auto"), undefined, captureHost(env)).id).toBe("rex");
      expect(lineIn(env)).toBe(REX_LINE);
      expect(hostRow(env)).toBe(REX_HOST_ROW);
      expect(lineIn(env, "auto", "subprocess")).toBe("subprocess (--driver)");
      expect(lineIn(env, "subprocess")).toBe("subprocess (config)");
      expect(lineIn(env, "rex")).toBe("rex (config)");
    }
    expect(parseDriverOverride("rex")).toBe("rex");
    expect(await rexRow(rex.env(), cfg("auto"))).toEqual({ verdict: "pass", detail: expect.stringMatching(/^Rex 1\.0\.1 \(api_revision 31\) at /) });
    rex.whoami({ api_revision: 40 });
    expect((await rexRow(rex.env(), cfg("auto")))!.detail).toContain("newer than the 31 this tickmarkr was tested with");
    expect(await rexRow({}, cfg("auto"))).toBeUndefined();
    stubPane({ TERM_PROGRAM: "rex", REX_SESSION: "s1" });
    expect((await mountedWizard(74)).replace(/\s+/g, " ")).toContain(REX_WIZARD);
  });

  test("Rex names without the rex terminal, the rex terminal with only REX_BIN_DIR, or blank names change no line", () => {
    for (const env of NOT_REX) {
      expect(classifyHost(env as NodeJS.ProcessEnv)).toBe("none");
      expect(lineIn(env)).toBe(BASE_LINE);
      expect(hostRow(env)).toBe(BASE_HOST_ROW);
    }
    expect(captureHost({})).toEqual({ host: "none", inheritedScope: false });
    expect(Object.keys(captureHost({}))).toEqual(["host", "inheritedScope"]);
  });

  test("inside herdr, the Herdr app or Orca keeps that host", () => {
    const pane = { TERM_PROGRAM: "rex", REX_SESSION: "s1" };
    const hosts: [Env, string][] = [
      [{ ...pane, HERDR_ENV: "1" }, "herdr"],
      [{ ...pane, HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/tmp/hc.sock" }, "herdr-app"],
      // The Orca pair needs TERM_PROGRAM Orca, so Rex rides only its session names here.
      [{ TERM_PROGRAM: "Orca", ORCA_TERMINAL_HANDLE: "h1", REX_SESSION: "s1", REX_SERVER: "/tmp/rex.sock" }, "orca"],
    ];
    for (const [env, host] of hosts) {
      const without = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("REX_") && !(k === "TERM_PROGRAM" && env[k] === "rex")));
      expect(captureHost(env)).toEqual({ host, inheritedScope: false });
      expect(hostRow(env)).toBe(hostRow(without));
    }
  });
});

describe("Pi Roam companion", () => {
  const marked = { TICKMARKR_PI_ROAM: "1" };
  const launcher = fileURLToPath(new URL("../../hooks/pi-roam/launcher.mjs", import.meta.url));

  test("only an exact marker is recognized, never a Pi adapter or a process name", () => {
    for (const marker of [undefined, "", "0", "true", " 1"]) {
      const env = { TERM_PROGRAM: "Pi Roam", PI_CODING_AGENT_DIR: "/tmp/pi", TICKMARKR_PI_ROAM: marker };
      expect(captureHost(env)).toEqual(captureHost({}));
      expect(lineIn(env)).toEqual(lineIn({}));
    }
    const snapshot = captureHost(marked);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(snapshot).toEqual({ host: "none", inheritedScope: false, piRoam: true });
    expect(pickDriver(cfg("auto"), undefined, snapshot).id).toBe("subprocess");
    expect(lineIn(marked)).toBe("auto → subprocess (Pi Roam detected, no native driver)");
    expect(lineIn(marked, "subprocess")).toBe("subprocess (config)");
    expect(lineIn(marked, "auto", "subprocess")).toBe("subprocess (--driver)");
    expect(() => parseDriverOverride("pi-roam")).toThrow(/usage/);
    expect(hostRow(marked)).toMatch(/Pi Roam.*subprocess/);
    expect(hostRow(marked, "herdr")).toMatch(/Pi Roam.*refus/i);
    expect(withoutHostSession({ ...marked, TICKMARKR_PI_ROAM_OTHER: "kept" })).toEqual({ TICKMARKR_PI_ROAM_OTHER: "kept" });
  });

  test("all existing hosts retain precedence and the marker is frozen with driver selection", () => {
    for (const env of [{ HERDR_ENV: "1" }, { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/tmp/hc.sock" },
      { TERM_PROGRAM: "Orca", ORCA_TERMINAL_HANDLE: "h1" }, ...REX_PANES]) {
      expect(captureHost({ ...marked, ...env })).toEqual(captureHost(env));
      expect(lineIn({ ...marked, ...env })).toBe(lineIn(env));
      expect(hostRow({ ...marked, ...env })).toBe(hostRow(env));
    }
    stubPane(marked);
    const driver = pickDriver(cfg("auto"));
    vi.stubEnv("TICKMARKR_PI_ROAM", undefined);
    expect(driverEvidence(cfg("auto"), driver)).toContain("Pi Roam");
    expect(driverEvidence(cfg("auto"), pickDriver(cfg("auto")))).not.toContain("Pi Roam");
  });

  test("launcher marks its child only, preserves argv literally, propagates status and never guesses a Pi CLI", () => {
    const literal = "folder with spaces; $HOME ' quotes";
    const started = spawnSync(process.execPath, [launcher, "--launch", process.execPath, "-e",
      'console.log(JSON.stringify([process.env.TICKMARKR_PI_ROAM, ...process.argv.slice(1)]));process.exitCode=7', "--", literal], { encoding: "utf8" });
    expect(started.status, started.stderr).toBe(7);
    expect(JSON.parse(started.stdout)).toEqual(["1", literal]);
    expect(process.env.TICKMARKR_PI_ROAM).toBeUndefined();
    expect(spawnSync(process.execPath, [launcher, "--launch", "pi"], { encoding: "utf8" }).status).not.toBe(0);
  });

  test("the marked CLI, setup, plan, run and resume agree and worker shells lose the operator marker", async () => {
    const { repo, scriptPath } = setupRepo([T("T1", { files: ["result.txt"] })],
      { tasks: { T1: [{ shell: `test -z "$TICKMARKR_PI_ROAM" && echo ok > result.txt && ${COMMIT} ok`,
        result: { ok: true, summary: "ok" } }] } }, "driver: auto\n");
    writeDoctor(repo, FAKE_DOCTOR);
    vi.stubEnv("TICKMARKR_FAKE_SCRIPT", scriptPath);
    expect(execFileSync(process.execPath, [launcher, "plan"], { cwd: repo, encoding: "utf8" })).toContain("Pi Roam");
    stubPane(marked);
    expect((await mountedWizard(65)).replace(/\s+/g, " ")).toMatch(/Pi Roam detected/);
    expect(await init(["--global-dir", join(repo, "global")], repo)).toContain("Pi Roam");
    expect(await plan([], repo)).toMatch(/driver: auto → subprocess \(Pi Roam detected/);
    const started = await run([], repo);
    expect(started.code, started.out).toBe(0);
    expect(started.out).toMatch(/Pi Roam.*subprocess/);
    const id = readdirSync(join(tickmarkrDir(repo), "runs"))[0]!;
    const resumed = await resume([id], repo);
    expect(resumed.code, resumed.out).toBe(0);
    expect(resumed.out).toMatch(/Pi Roam.*subprocess/);
    const rows = Journal.open(repo, id).read().filter(row => ["run-start", "run-resume"].includes(row.event));
    expect(rows).toHaveLength(2);
    for (const { data } of rows) expect(data).toMatchObject({
      launchHost: "pi-roam", driver: "subprocess", driverEvidence: lineIn(marked),
    });
  });
});
