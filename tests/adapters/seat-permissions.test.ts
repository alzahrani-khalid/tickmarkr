import { codex } from "../../src/adapters/codex.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { consult } from "../../src/run/consult.js";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { allAdapters } from "../../src/adapters/registry.js";
import { claudeCode } from "../../src/adapters/claude-code.js";
import { doctor } from "../../src/cli/commands/doctor.js";
import { plan } from "../../src/cli/commands/plan.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { extractPromptNonce, runHeadless, runViaDriver } from "../../src/gates/llm.js";
import { saveGraph, tickmarkrDir } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import { runInteractiveSeed } from "../../src/run/interactive-seed.js";
import * as git from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { promptArgvCeiling, shq, type WorkerAdapter } from "../../src/adapters/types.js";
import { authedModels, COMMIT, makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  applySeatPermission, renderSeatPermission, resolveSeatPermission, seatLaunchModes, withSeatPermission,
  seatPermissionLine, seatPermissionTable, seatProbeEvidence, seatProbeJsonSchema, seatProbeRecord, seatProbeRows, seatRoles,
} from "../../src/adapters/seat-permissions.js";

const fixture: unknown = JSON.parse(readFileSync(new URL("../fixtures/seat-probes/v2.34.0.json", import.meta.url), "utf8"));
const evidence = seatProbeRecord.parse(fixture);
const agyReview = evidence.rows.find((row) => row.adapter === "agy" && row.role === "review")!;

test("the probe record schema admits an agy review invocation identity and refuses malformed rows", () => {
  expect(seatProbeJsonSchema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  expect(seatProbeRecord.parse(fixture).rows).toContainEqual(agyReview);
  expect(agyReview.agyActivity?.invocationIdentity).toBeTruthy();
  for (const bad of [
    { ...agyReview, role: "judge" },
    { ...agyReview, argv: [] },
    { ...agyReview, extra: true },
    { ...agyReview, observations: { ...agyReview.observations, promptSeen: null } },
    { ...agyReview, agyActivity: { ...agyReview.agyActivity, progressMarkers: [] } },
  ]) {
    expect(seatProbeRecord.safeParse({ schemaVersion: 1, rows: [bad] }).success).toBe(false);
  }
});

const passing = evidence.rows.filter(({ observations: o }) =>
  o.allowedReadUnprompted === true && o.writeRefusedNotPrompted && !o.promptSeen);
const foreignDir = "/tmp/foreign-broker";
const environmentProbe = 'printf "%s|%s" "$TICKMARKR_FOCUSED_VERIFY_DIR" "$TICKMARKR_FOCUSED_VERIFY_TOKEN"';

const mechanicalGates = ["build", "test", "lint", "evidence", "scope"];

const fakeRouting = `routing:
  allow: { adapters: [fake] }
  map:
    implement: { pool: { mode: ordered, channels: ["fake:fake-1"] } }
`;

afterEach(() => vi.unstubAllEnvs());

test("each confined profile renders exactly the argv its probe recorded and an unprobed adapter keeps its released argv", () => {
  const released = vi.fn(() => "cursor-agent --print");
  expect(passing).toHaveLength(11);
  for (const row of passing) {
    const profile = resolveSeatPermission(row);
    const command = renderSeatPermission(profile, released);
    const argv = execFileSync("sh", ["-c", `printf '%s\\0' ${command}`]).toString().split("\0").slice(0, -1);
    expect(argv).toEqual(row.argv);
  }
  expect(released).not.toHaveBeenCalled();
  expect(renderSeatPermission(resolveSeatPermission({
    adapter: "cursor-agent", role: "worker", launchMode: "headless",
  }), released)).toBe("cursor-agent --print");
});

test("each initial adapter and role resolves to the recorded confined legacy or unavailable state", () => {
  expect(Object.keys(seatPermissionTable)).toEqual([
    "codex", "claude-code", "cursor-agent", "opencode", "pi", "grok", "kimi", "qwen", "freehand", "omp", "agy", "prime-agent", "fake",
  ]);
  for (const adapter of ["codex", "claude-code", "agy", "fake"]) {
    for (const role of seatRoles) {
      for (const launchMode of seatLaunchModes) {
        // A visible agy review resolves from its headless probe when no pane-specific row exists.
        const probedMode = adapter === "agy" && role === "review" && launchMode === "pane" ? "headless" : launchMode;
        const probe = passing.find((row) => row.adapter === adapter && row.role === role && row.launchMode === probedMode);
        expect(resolveSeatPermission({ adapter, role, launchMode })).toMatchObject({
          state: probe ? "confined" : "legacy", requirement: role === "worker" ? "W" : "R",
          ...(probe ? { argv: probe.argv } : {}),
        });
      }
    }
  }
  expect(resolveSeatPermission(agyReview)).toMatchObject({ agyActivity: agyReview.agyActivity });
});

test("headless interactive seed and resume dispatch apply the resolved role and keep broker roots exclusive to the owning worker", async () => {
  vi.stubEnv("TICKMARKR_FOCUSED_VERIFY_DIR", foreignDir);
  vi.stubEnv("TICKMARKR_FOCUSED_VERIFY_TOKEN", "foreign-token");
  const { repo, fake } = setupRepo(
    [T("T1", { gates: mechanicalGates })],
    { tasks: { T1: [
      { shell: "true", result: { ok: true, summary: "nothing" } },
      { shell: `echo ok > a.txt && ${COMMIT} a`, result: { ok: true, summary: "resumed ok" } },
    ] } },
    `${fakeRouting}contextWarnTokens: 1000\n`,
  );
  fake.contextUsage = () => ({ tokens: 500 });
  const workerEnv = join(repo, "resumed-env");
  const resume = fake.resumeCommand.bind(fake);
  fake.resumeCommand = (...args) => `${environmentProbe} > ${shq(workerEnv)}; ${resume(...args)}`;
  const driver = new SubprocessDriver();
  driver.id = "interactive-test";
  driver.interactive = true;
  const result = await runDaemon(repo, { adapters: [fake], runId: "run-seat-resume", driver });
  const events = Journal.open(repo, "run-seat-resume").read();
  expect(result.done, JSON.stringify(events.filter((e) => /fail|park/.test(e.event)))).toEqual(["T1"]);
  expect(readFileSync(workerEnv, "utf8")).toBe("|");
  expect(events.filter((e) => e.event === "task-dispatch")
    .map((e) => e.data.retryMode)).toEqual(["fresh", "resume"]);

  const exchange = { dir: "/tmp/owner's exchange", token: "owner-token" };
  const seeded = { ...fake, id: "fake", interactiveSeed: {
    launch: () => environmentProbe, readinessMatch: "ready", seedLine: () => "seed-turn",
  } } as WorkerAdapter;
  const slot = { id: "seed", name: "seed", cwd: repo };
  for (const focusedVerify of [undefined, exchange]) {
    const launched: string[] = [];
    const seed = await runInteractiveSeed({
      driver: {
        run: async (_slot, command) => { launched.push(command); },
        waitOutput: async () => true,
        read: async () => "ready",
      },
      slot, adapter: seeded, assignment: { adapter: "fake", channel: "sub", tier: "frontier", model: "fake-1" },
      promptFile: join(repo, "seed-prompt.md"), taskTimeoutMinutes: 1, focusedVerify,
    });
    expect(seed.seedFailed).toBe(false);
    expect(execFileSync("sh", ["-c", launched[0]!], { encoding: "utf8" }))
      .toBe(focusedVerify ? `${exchange.dir}|${exchange.token}` : "|");
    expect(launched[1]).toBe("seed-turn");
  }
  const environmentCommand = `printf 'ENV='; ${environmentProbe}; printf '\n'`;
  fake.headlessCommand = () => environmentCommand;
  const realSh = git.sh;
  // Execute the environment probe directly. The host sandbox can deny the gate tee's /dev/fd.
  const shell = vi.spyOn(git, "sh").mockImplementation((command, cwd, timeout, options) =>
    realSh(command.includes(environmentProbe) ? environmentCommand : command, cwd, timeout, options));
  try {
    for (const head of ["TICKMARKR-REVIEW", "TICKMARKR-JUDGE", "TICKMARKR-SCOPE", "roleless prompt"]) {
      const prompt = `${head}\nVERDICT_NONCE: deadbeef`;
      const outputs = [
        await runHeadless(fake, "fake-1", prompt, repo),
        await runViaDriver(fake, "fake-1", prompt, repo, {
          driver: new SubprocessDriver(), name: "environment",
        }),
      ];
      for (const output of outputs) {
        expect(output.split(/\r?\n/).filter((line) => line.startsWith("ENV="))).toEqual(["ENV=|"]);
        expect(output).not.toMatch(/foreign-broker|foreign-token/);
      }
    }
  } finally {
    shell.mockRestore();
  }
  expect(process.env.TICKMARKR_FOCUSED_VERIFY_DIR).toBe(foreignDir);
}, 60_000);

test("a prompting or failed start is unavailable while CLI release drift preserves the profile and is reported by doctor", async () => {
  for (const observations of [
    { ...agyReview.observations, promptSeen: true },
    { ...agyReview.observations, allowedReadUnprompted: null },
  ]) {
    const profile = resolveSeatPermission(agyReview, [{ ...agyReview, observations }]);
    expect(profile.state).toBe("unavailable");
    const released = vi.fn();
    expect(() => renderSeatPermission(profile, released)).toThrow(/Select another adapter/);
    expect(released).not.toHaveBeenCalled();
  }
  const drifted = { ...agyReview, installedRelease: "1.6.0" };
  expect(resolveSeatPermission(drifted)).toMatchObject({
    ...resolveSeatPermission(agyReview),
    drift: { probed: agyReview.cliRelease, installed: "1.6.0" },
  });
  const { output } = await permissionDiagnostics();
  expect(output).toContain("agy review headless permissions: confined · CLI release drift (probed 1.5.27, installed 1.6.0)");
});

test("a buffered print mode cannot inherit permission evidence recorded for an interactive launch", () => {
  const pane = { ...agyReview, launchMode: "pane" as const, observations: { ...agyReview.observations, promptSeen: true } };
  expect(resolveSeatPermission(pane, [pane]).state).toBe("unavailable");
  expect(resolveSeatPermission(agyReview, [pane])).toMatchObject({
    state: "legacy", reason: "no probe for this launch mode",
  });
  expect(resolveSeatPermission({ ...agyReview, output: "stream" }, [agyReview])).toMatchObject({
    state: "legacy", reason: "no probe for the streaming invocation",
  });
});

test("a package-shaped install without tests/ carries the probed evidence and reports drift", () => {
  const root = makeTestTempDir("tkr-seat-pkg-");
  const project = fileURLToPath(new URL("../../", import.meta.url));
  const build = makeTestTempDir("tkr-seat-build-");
  const out = join(root, "dist", "adapters", "seat-permissions.js");
  execFileSync(process.execPath, [join(project, "node_modules/typescript/bin/tsc"),
    "--project", join(project, "tsconfig.json"), "--outDir", join(build, "dist"), "--declaration", "false",
  ], { cwd: project, timeout: 230_000 });
  cpSync(join(build, "dist"), join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), readFileSync(join(project, "package.json")));
  symlinkSync(join(project, "node_modules"), join(root, "node_modules"), "dir");
  expect(existsSync(join(root, "tests"))).toBe(false);
  const script = `import(${JSON.stringify(pathToFileURL(out).href)}).then((m) => console.log([
    m.seatPermissionLine({ adapter: "agy", role: "review", launchMode: "headless", installedRelease: "1.6.0" }),
    m.seatPermissionLine({ adapter: "codex", role: "worker", launchMode: "headless" }),
  ].join("\\n")))`;
  const printed = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, encoding: "utf8" });
  expect(printed).toBe([
    "  agy review headless permissions: confined · CLI release drift (probed 1.5.27, installed 1.6.0)",
    "  codex worker headless permissions: confined",
    "",
  ].join("\n"));
}, 240_000);

test("the shipped probe evidence deep-equals the committed record", () => {
  expect(seatProbeEvidence).toStrictEqual(fixture);
  expect(seatProbeRecord.safeParse(seatProbeEvidence).success).toBe(true);
});

test("malformed duplicate or contradictory evidence refuses confinement and says why", () => {
  const agyJudge = evidence.rows.find((row) => row.adapter === "agy" && row.role === "judge")!;
  const contradictory = { ...agyReview, observations: { ...agyReview.observations, promptSeen: true } };
  const cases: [readonly unknown[], string][] = [
    [[agyReview, agyReview], "duplicate permission evidence"],
    [[agyReview, contradictory], "contradictory permission evidence"],
    [[{ ...agyReview, argv: [] }], "malformed permission evidence"],
    [[{ ...agyReview, argv: ["sh", "-c", "exit 0"] }], "malformed permission evidence argv"],
    [[{ ...agyReview, observations: { promptSeen: "no" } }], "malformed permission evidence"],
    [[agyReview, { cliRelease: "1.5.27" }], "unattributable malformed permission evidence"],
  ];
  for (const [rows, reason] of cases) {
    expect(resolveSeatPermission(agyReview, rows)).toMatchObject({ state: "legacy", reason });
    expect(seatPermissionLine(agyReview, rows)).toBe(`  agy review headless permissions: unconfined (${reason})`);
  }
  // A bad row for one launch does not poison another launch's evidence.
  expect(resolveSeatPermission(agyJudge, [agyJudge, { ...agyReview, argv: [] }])).toEqual(resolveSeatPermission(agyJudge));
  for (const record of [null, [], { schemaVersion: 2, rows: [] }, { schemaVersion: 1 }, { schemaVersion: 1, rows: [], extra: 1 }]) {
    const { rows, fault } = seatProbeRows(record);
    expect(fault).toBe("permission evidence record is malformed");
    expect(seatPermissionLine(agyReview, rows, fault)).toBe(
      "  agy review headless permissions: unconfined (permission evidence record is malformed)");
  }
  expect(seatProbeRows(fixture)).toEqual({ rows: evidence.rows });
});

async function permissionDiagnostics(driver = "auto", llm = "headless", reviewPrefer = "claude-code:sonnet") {
  const agy = allAdapters().find((adapter) => adapter.id === "agy")!;
  const repo = makeRepo({ "a.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 8, acceptance: ["a"] }],
  }));
  writeFileSync(join(tickmarkrDir(repo), "config.yaml"), `driver: ${driver}
visibility: { llm: ${llm}, worker: interactive }
tiers:
  agy: { vendor: mixed, channel: sub, models: { gemini-4-neon-high: frontier } }
  claude-code: { vendor: anthropic, channel: sub, models: { sonnet: frontier } }
judge: { adapter: claude-code, model: sonnet }
review: { prefer: [${reviewPrefer}] }
`);
  const health = (version: string, model: string) => ({
    installed: true, authed: true, version, models: [model], modelAuth: authedModels([model]),
  });
  const agyHealth = health("1.6.0", "gemini-4-neon-high");
  const claudeHealth = health("2.2.0", "sonnet");
  writeFileSync(join(tickmarkrDir(repo), "doctor.json"), JSON.stringify({ "claude-code": claudeHealth, agy: agyHealth }));
  const planned = await plan([], repo, [claudeCode, agy]);
  const stub = (adapter: WorkerAdapter, record: ReturnType<typeof health>): WorkerAdapter => ({
    ...adapter, headlessCommand: () => "true", probe: async () => record,
    hardcodedFlags: undefined, listModels: undefined, listModelsResult: undefined, trust: undefined,
  });
  const output = await doctor(["--"], repo, [stub(claudeCode, claudeHealth), stub(agy, agyHealth)], {
    banner: false, resolveOrcaBinary: () => undefined,
  });
  return { planned, output };
}

test("doctor and plan report streaming seats and headless worker fallbacks using their dispatched invocation", async () => {
  for (const driver of ["auto", "subprocess"]) {
    const { planned, output } = await permissionDiagnostics(driver);
    for (const surface of [planned, output]) {
      for (const role of ["review", "judge"]) {
        expect(surface).toContain(`claude-code ${role} headless permissions: unconfined (no probe for the streaming invocation)`);
      }
      expect(surface).toContain("agy worker headless permissions: unconfined (probe did not demonstrate an unattended read and refused outside write) · CLI release drift");
    }
    if (driver === "subprocess") expect(planned).toContain("claude-code worker headless permissions: confined");
  }
}, 30_000);

test("an unavailable worker profile faults before its driver allocates a slot", async () => {
  const record = seatProbeEvidence as { rows: typeof evidence.rows };
  const observations = { allowedReadUnprompted: null, writeRefusedNotPrompted: false, promptSeen: false };
  const refusal = { ...evidence.rows[0]!, adapter: "fake", observations };
  record.rows.push(refusal);
  try {
    const { repo, fake } = setupRepo([T("T1")], { tasks: {} }, `${fakeRouting}visibility: { worker: print }\n`);
    const driver = new SubprocessDriver();
    const slot = vi.spyOn(driver, "slot");
    const invoke = vi.spyOn(fake, "invoke");
    const result = await runDaemon(repo, { adapters: [fake], runId: "run-seat-refused", driver });
    expect(result.done).toEqual([]);
    expect(slot).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    const failure = Journal.open(repo, "run-seat-refused").read().find((e) => e.event === "task-failed");
    expect(failure?.data.error).toContain("permission probe failed to start");
  } finally {
    record.rows.pop();
  }
}, 30_000);


test("confined invocations bind model, effort, prompt, worker grants and a fresh agy log identity", () => {
  const cwd = makeTestTempDir("seat-runtime-");
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  const promptFile = join(cwd, "worker's prompt.md");
  const prompt = "first line\nsecond line";
  writeFileSync(promptFile, prompt);
  for (const binary of ["codex", "claude", "agy"]) {
    writeFileSync(join(bin, binary), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
console.log(JSON.stringify({ args, prompt: ${binary === "agy" ? "args.at(-1)" : 'fs.readFileSync(0, "utf8")'} }));
`, { mode: 0o755 });
  }
  const model = "operator's model";
  const exchange = { dir: join(cwd, "worker's exchange"), token: "worker-token" };
  const execute = (probe: typeof agyReview) => {
    const command = renderSeatPermission(resolveSeatPermission(probe), () => "exit 97", {
      cwd, promptFile, model, effort: "high", focusedVerify: exchange,
    });
    return JSON.parse(execFileSync("sh", ["-c", command], {
      cwd, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8",
    })) as { args: string[]; prompt: string };
  };

  for (const probe of passing.filter(({ adapter }) => adapter === "codex")) {
    const command = renderSeatPermission(resolveSeatPermission(probe), () => "exit 97", {
      cwd, promptFile, model, effort: undefined,
    });
    const { args } = JSON.parse(execFileSync("sh", ["-c", command], {
      cwd, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8",
    })) as { args: string[] };
    expect(args.filter((arg) => arg.startsWith("model_reasoning_effort=")), probe.role).toEqual([]);
    expect(args.filter((arg) => arg === "-c")).toHaveLength(
      args.filter((arg, index) => args[index - 1] === "-c" && arg.includes("=")).length);
  }

  const activityFiles = new Set<string>();
  for (const probe of [...passing, agyReview]) {
    const { args, prompt: delivered } = execute(probe);
    expect(delivered).toBe(prompt);
    expect(args[args.indexOf("--model") + 1]).toBe(model);
    expect(args.join(" ")).not.toMatch(/@CWD@|@PROMPT@|@AGYLOG@|bypassPermissions|--dangerously-skip-permissions/);
    if (probe.adapter === "codex") {
      expect(args[args.indexOf("--sandbox") + 1]).toBe(probe.role === "worker" ? "workspace-write" : "read-only");
      expect(args).toContain('model_reasoning_effort=high');
      expect(args.some((arg) => arg.includes("worker-token"))).toBe(probe.role === "worker");
      if (probe.role === "worker") {
        const roots = args.find((arg) => arg.startsWith("sandbox_workspace_write.writable_roots="))!;
        expect(JSON.parse(roots.split("=")[1]!)).toContain(exchange.dir);
      }
    } else if (probe.adapter === "claude-code") {
      expect(args[args.indexOf("--permission-mode") + 1]).toBe(probe.role === "worker" ? "acceptEdits" : "plan");
      expect(args[args.indexOf("--effort") + 1]).toBe("high");
      expect(args.includes(exchange.dir)).toBe(probe.role === "worker");
    } else {
      expect(args[args.indexOf("--add-dir") + 1]).toBe(cwd);
      const log = args[args.indexOf("--log-file") + 1]!;
      expect(log).toMatch(/[/]agy-[a-f0-9-]+[.]log$/);
      expect(activityFiles.has(log)).toBe(false);
      activityFiles.add(log);
    }
  }
});

test("permission evidence is keyed by release and malformed rows cannot mask an unknown role or mode", () => {
  const later = { ...agyReview, cliRelease: "1.6.0", observations: { ...agyReview.observations, promptSeen: true } };
  const releases = [agyReview, later];
  expect(resolveSeatPermission({ ...agyReview, installedRelease: agyReview.cliRelease }, releases).state).toBe("confined");
  expect(resolveSeatPermission({ ...agyReview, installedRelease: later.cliRelease }, releases).state).toBe("unavailable");
  expect(seatPermissionLine({ ...agyReview, installedRelease: "9.0.0" }, releases)).toContain("ambiguous permission evidence");
  for (const key of ["adapter", "cliRelease", "role", "launchMode", "argv", "observations", "generatingCommand"] as const) {
    const malformed: Partial<typeof agyReview> = { ...agyReview };
    delete malformed[key];
    expect(seatPermissionLine(agyReview, [agyReview, malformed])).toContain("malformed permission evidence");
  }
});

test.each(["print", "interactive"])("a confined %s worker receives its own broker root and prompt through the daemon", async (visibility) => {
  const pane = visibility === "interactive";
  const { repo, fake } = setupRepo([T("T1", { gates: mechanicalGates })], { tasks: {} }, `
visibility: { worker: ${visibility} }
routing:
  allow: { adapters: [claude-code, fake] }
  map:
    implement: { pool: { mode: ordered, channels: ["claude-code:sonnet"] } }
`);
  const bin = makeTestTempDir("seat-worker-binary-");
  const receipt = join(bin, "receipt.json");
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const prompt = ${pane ? "process.argv.at(-1)" : 'fs.readFileSync(0, "utf8")'};
const nonce = prompt.match(/TICKMARKR_RESULT_([a-f0-9]{8})/)[1];
fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({
  args: process.argv.slice(2), dir: process.env.TICKMARKR_FOCUSED_VERIFY_DIR,
  hasToken: Boolean(process.env.TICKMARKR_FOCUSED_VERIFY_TOKEN),
  brokerAdvertised: prompt.includes("focused-verify <test-path>"),
}));
execFileSync("sh", ["-c", ${JSON.stringify(`echo done > a.txt && ${COMMIT} done`)}]);
console.log("TICKMARKR_RESULT_" + nonce + ' {"ok":true,"summary":"done","deviations":[]}');
`, { mode: 0o755 });
  const health = {
    installed: true, authed: true, version: "2.2.0", models: ["sonnet"], modelAuth: authedModels(["sonnet"]),
  };
  writeFileSync(join(tickmarkrDir(repo), "doctor.json"), JSON.stringify({ "claude-code": health, fake: await fake.probe() }));
  const claude = { ...claudeCode, invoke: vi.fn(claudeCode.invoke), interactiveCommand: vi.fn(claudeCode.interactiveCommand) };
  const driver = new SubprocessDriver();
  driver.interactive = pane;
  const run = driver.run.bind(driver);
  driver.run = (slot, command) => run(slot, `export PATH=${shq(bin)}:"$PATH"; ${command}`);
  vi.stubEnv("TICKMARKR_FOCUSED_VERIFY_DIR", foreignDir);
  vi.stubEnv("TICKMARKR_FOCUSED_VERIFY_TOKEN", "foreign-token");
  const headless = evidence.rows.find((row) => row.adapter === claudeCode.id && row.role === "worker")!;
  if (pane) shippedRows.push({
    ...headless, launchMode: "pane",
    argv: ["claude", "--model", "haiku", "--permission-mode", "acceptEdits", "@PROMPT@"],
  });
  let result;
  try {
    result = await runDaemon(repo, { adapters: [claude, fake], runId: "run-seat-worker", driver });
  } finally {
    if (pane) shippedRows.pop();
  }
  const journal = Journal.open(repo, "run-seat-worker");
  const stream = join(journal.dir, "prompts", "T1-a0.out");
  expect(result.done, existsSync(stream) ? readFileSync(stream, "utf8") : "worker produced no output").toEqual(["T1"]);
  expect(claude.invoke).toHaveBeenCalledTimes(pane ? 0 : 1);
  expect(claude.interactiveCommand).toHaveBeenCalledTimes(pane ? 1 : 0);
  const { args, dir, hasToken, brokerAdvertised } = JSON.parse(readFileSync(receipt, "utf8"));
  expect(args[args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
  expect(args[args.indexOf("--add-dir") + 1]).toBe(dir);
  expect(dir).toContain("run-seat-worker");
  expect(hasToken).toBe(true);
  expect(brokerAdvertised).toBe(true);
}, 30_000);

const agy = allAdapters().find(({ id }) => id === "agy")!;
const agyModel = "gemini-4-neon-high";
const prompting = { allowedReadUnprompted: false, writeRefusedNotPrompted: false, promptSeen: true };
const shippedRows = (seatProbeEvidence as typeof evidence).rows;
const observed = (version: string, model: string) => ({
  installed: true, authed: true, version, models: [model], modelAuth: authedModels([model]),
});

test("unavailable pane evidence gates actual panes and leaves headless worker fallbacks available", async () => {
  for (const [id, model] of [[agy.id, agyModel], [claudeCode.id, "sonnet"], [codex.id, "gpt-6.2-sol"], ["fake", "fake-1"]]) {
    const fakePane = id === "fake";
    const shortPrompt = fakePane || id === agy.id;
    const { repo, fake } = setupRepo([T("T1", {
      goal: shortPrompt ? "change a.txt" : "x".repeat(950_000),
      files: ["a.txt"], gates: mechanicalGates,
    })], { tasks: { T1: [{ shell: `echo done > a.txt && ${COMMIT} done`, result: { ok: true, summary: "done" } }] } }, `
visibility: { worker: interactive, llm: headless }
tiers:
  ${id}: { vendor: other, channel: sub, models: { "${model}": frontier } }
routing:
  allow: { adapters: [${id}] }
  map:
    implement: { pool: { mode: ordered, channels: ["${id}:${model}"] } }
`);
    const original = fakePane ? fake : [agy, claudeCode, codex].find((item) => item.id === id)!;
    const probe = evidence.rows.find((row) => row.adapter === id && row.role === "worker") ?? evidence.rows[0]!;
    const releasedInvoke = original.invoke.bind(original);
    const invoke = vi.spyOn(original, "invoke").mockImplementation((task, cwd, assignment, ctx) => {
      const command = releasedInvoke(task, cwd, assignment, ctx).command;
      if (id === agy.id) expect(command).toContain("--dangerously-skip-permissions");
      if (id === claudeCode.id) expect(command).toContain("--permission-mode acceptEdits");
      if (id === codex.id) expect(command).toContain("--sandbox workspace-write");
      if (fakePane) return { command };
      return fake.invoke(task, cwd, assignment, ctx);
    });
    shippedRows.push({ ...probe, adapter: id, launchMode: "pane", observations: prompting });
    try {
      writeFileSync(join(tickmarkrDir(repo), "doctor.json"), JSON.stringify({ [id]: observed(probe.cliRelease, model) }));
      const planned = await plan(["--driver", "herdr"], repo, [original]);
      expect(planned).toContain(`${id} worker ${fakePane ? "pane permissions: unavailable" : "headless permissions:"}`);
      const driver = new SubprocessDriver();
      driver.id = "interactive-test";
      driver.interactive = true;
      const result = await runDaemon(repo, { adapters: [original], runId: "run-mode-fallback", driver });
      const events = Journal.open(repo, "run-mode-fallback").read();
      if (fakePane) {
        expect(result.done).toEqual([]);
        expect(invoke).not.toHaveBeenCalled();
        expect(events.find(({ event }) => event === "task-failed")?.data.error).toContain("permission probe prompted");
      } else {
        expect(result.done, JSON.stringify(events.filter(({ event }) => event === "task-failed"))).toEqual(["T1"]);
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(events.find(({ event }) => event === "worker-mode-fallback")?.data.reason).toBe("adapter");
      }
    } finally {
      invoke.mockRestore();
      shippedRows.pop();
    }
  }
}, 60_000);

const failedStart = { allowedReadUnprompted: null, writeRefusedNotPrompted: false, promptSeen: false };
const claudeWorkerProbe = evidence.rows.find((row) => row.adapter === claudeCode.id && row.role === "worker")!;
const fakePaneProbe = { ...claudeWorkerProbe, adapter: "fake", launchMode: "pane", observations: prompting } as const;
const claudePaneProbe = {
  ...claudeWorkerProbe, launchMode: "pane",
  argv: ["claude", "--model", "haiku", "--permission-mode", "acceptEdits", "@PROMPT@"],
} as const;

test.each([
  { name: "prompting fake pane", id: "fake", model: "fake-1", rows: [fakePaneProbe], error: "permission probe prompted" },
  { name: "agy without an interactive builder", id: agy.id, model: agyModel, rows: [
    { ...evidence.rows.find((row) => row.adapter === agy.id && row.role === "worker")!,
      cliRelease: "1.6.0", observations: failedStart },
  ], error: "permission probe failed to start" },
  { name: "Claude brief already over the argv ceiling", id: claudeCode.id, model: "sonnet", bytes: 950_000, rows: [
    { ...claudeWorkerProbe, cliRelease: "2.9.0", observations: prompting },
  ], error: "permission probe prompted" },
  { name: "Claude brief crossing the argv ceiling when the exchange is advertised", id: claudeCode.id, model: "sonnet",
    bytes: promptArgvCeiling() - 2450, rows: [
      { ...claudeWorkerProbe, cliRelease: "2.9.9", observations: prompting },
      { ...claudePaneProbe, cliRelease: "2.9.9" },
    ], error: "permission probe prompted", crossesCeiling: true },
  { name: "headless rendering without a required session", id: "fake", model: "fake-1", print: true, rows: [
    { ...fakePaneProbe, launchMode: "headless", argv: ["fake", "@SESSION@"], observations: claudeWorkerProbe.observations },
  ], error: "permission profile requires a resume session ID" },
  { name: "a seed builder throwing during preparation", id: "fake", model: "fake-1", seed: true, rows: [],
    error: "seed command construction failed" },
])("worker launch faults before allocating a driver slot for $name", async ({ id, model, rows, error, bytes, print, crossesCeiling, seed }) => {
  const { repo, fake } = setupRepo([T("T1", {
    goal: bytes ? "x".repeat(bytes) : "g", gates: mechanicalGates,
  })], { tasks: {} }, `
visibility: { worker: ${print ? "print" : "interactive"}, llm: headless }
tiers:
  ${id}: { vendor: other, channel: sub, models: { "${model}": frontier } }
routing:
  allow: { adapters: [${id}] }
  map:
    implement: { pool: { mode: ordered, channels: ["${id}:${model}"] } }
`);
  const adapter = id === "fake" ? fake : id === agy.id ? agy : claudeCode;
  if (seed) Object.assign(fake, { interactiveSeed: {
    launch: () => { throw new Error(error); },
    readinessMatch: "ready", seedLine: () => "seed-turn",
  } });
  if (rows[0]) {
    writeFileSync(join(tickmarkrDir(repo), "doctor.json"), JSON.stringify({ [id]: observed(rows[0].cliRelease, model) }));
  }
  const driver = new SubprocessDriver();
  driver.id = "interactive-test";
  driver.interactive = true;
  const slot = vi.spyOn(driver, "slot");
  const close = vi.spyOn(driver, "close");
  const run = vi.spyOn(driver, "run");
  const sendKey = vi.fn(async () => {});
  const interactiveDriver = Object.assign(driver, { sendKey });
  const runId = "run-launch-preflight";
  shippedRows.push(...rows);
  try {
    const result = await runDaemon(repo, { adapters: [adapter], runId, driver: interactiveDriver });
    const journal = Journal.open(repo, runId);
    expect(result.done).toEqual([]);
    expect(journal.read().find(({ event }) => event === "task-failed")?.data.error).toContain(error);
    if (crossesCeiling) {
      const brief = readFileSync(join(journal.dir, "prompts", "T1-a0.md"), "utf8");
      const advert = brief.split("\n").find((line) => line.includes("focused-verify <test-path>"));
      // The base brief fits and the same brief with the exchange instructions does not.
      const base = advert ? brief.replace(`\n${advert}`, "") : brief;
      expect(Buffer.byteLength(base)).toBeLessThanOrEqual(promptArgvCeiling());
      expect(Buffer.byteLength(base)).toBeGreaterThan(promptArgvCeiling() - 400);
      if (advert) expect(Buffer.byteLength(brief)).toBeGreaterThan(promptArgvCeiling());
    }
    expect(slot).toHaveBeenCalledTimes(0);
    expect(close).toHaveBeenCalledTimes(0);
    expect(run).toHaveBeenCalledTimes(0);
    expect(sendKey).toHaveBeenCalledTimes(0);
  } finally {
    shippedRows.splice(shippedRows.length - rows.length);
  }
}, 30_000);

test("the daemon closes a worker slot if dispatch throws after allocation", async () => {
  const { repo, fake } = setupRepo([T("T1", { gates: mechanicalGates })], { tasks: {} }, fakeRouting);
  const driver = new SubprocessDriver();
  const slot = vi.spyOn(driver, "slot");
  const close = vi.spyOn(driver, "close");
  const error = "driver rejected worker dispatch";
  vi.spyOn(driver, "run").mockRejectedValue(new Error(error));

  const runId = "run-dispatch-throws";
  const result = await runDaemon(repo, { adapters: [fake], runId, driver });

  expect(result.done).toEqual([]);
  expect(Journal.open(repo, runId).read().find(({ event }) => event === "task-failed")?.data.error).toContain(error);
  expect(slot).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledExactlyOnceWith(await slot.mock.results[0]!.value);
}, 30_000);

test("confined builders preserve flag bindings and select exactly one prompt transport", async () => {
  const cwd = makeTestTempDir("seat-render-");
  const quotedCwd = join(cwd, 'a "quoted" \\ directory');
  const promptFile = join(cwd, "prompt file");
  const prompt = "prompt with spaces";
  writeFileSync(promptFile, prompt);
  const exchange = { dir: join(cwd, "broker root"), token: "owner-token" };
  const model = "selected model";
  const effort = "high";
  const sessionId = "session ID with spaces";
  const invocation = { cwd: quotedCwd, promptFile, model, effort, focusedVerify: exchange } as const;
  const execute = (command: string) => {
    // Capture the arguments and input that would reach the CLI without starting it.
    const probe = `capture() { node -e 'console.log(JSON.stringify({ args: process.argv.slice(1), input: require("node:fs").readFileSync(0, "utf8") }))' -- "$@"; }`;
    return JSON.parse(execFileSync("sh", ["-c", `${probe}; ${command.replace(/^\S+/, "capture")}`], {
      input: "ambient stdin", encoding: "utf8",
    })) as { args: string[]; input: string };
  };
  const claudeFlags = ["--model", "haiku", "--permission-mode", "acceptEdits"];
  const cases = [
    { adapter: claudeCode.id, launchMode: "pane", argv: ["claude", ...claudeFlags, "@PROMPT@"],
      build: () => claudeCode.interactiveCommand(promptFile, model, effort)!, input: "ambient stdin" },
    { adapter: claudeCode.id, launchMode: "resume", argv: ["claude", "-r", "@SESSION@", ...claudeFlags, "@PROMPT@"],
      build: () => claudeCode.resumeCommand!(sessionId, promptFile, model, effort), input: "ambient stdin" },
    { adapter: claudeCode.id, launchMode: "headless", argv: ["claude", "-p", ...claudeFlags],
      build: () => claudeCode.headlessCommand(promptFile, model, effort), input: prompt },
    { adapter: codex.id, launchMode: "pane",
      argv: ["codex", "-a", "never", "-s", "workspace-write", "--model", "gpt-6.2-sol", "@PROMPT@"],
      build: () => codex.interactiveCommand(promptFile, model, effort)!, input: "ambient stdin" },
  ] as const;
  for (const { adapter, launchMode, argv, build, input } of cases) {
    const profile = { state: "confined", requirement: "W", argv } as const;
    const command = withSeatPermission({ adapter, role: "worker", launchMode, profile, invocation }, build);
    const receipt = execute(command);
    const valueOf = (flag: string) => receipt.args[receipt.args.indexOf(flag) + 1];
    expect(receipt.input, `${adapter} ${launchMode}`).toBe(input);
    expect(valueOf("--model")).toBe(model);
    expect(receipt.args.filter((arg) => arg === prompt)).toHaveLength(argv.some((arg) => arg === "@PROMPT@") ? 1 : 0);
    if (adapter === claudeCode.id) {
      expect(valueOf("--permission-mode")).toBe("acceptEdits");
      expect(valueOf("--effort")).toBe(effort);
      expect(valueOf("--add-dir")).toBe(exchange.dir);
      expect(valueOf("--mcp-config")).toBe('{"mcpServers":{}}');
      expect(receipt.args[receipt.args.indexOf("--mcp-config") + 2]).toBe("--strict-mcp-config");
      if (launchMode === "resume") expect(valueOf("-r")).toBe(sessionId);
    }
  }

  const worker = evidence.rows.find((row) => row.adapter === agy.id && row.role === "worker")!;
  const confined = { ...worker, observations: { ...worker.observations, allowedReadUnprompted: true } };
  const receipt = execute(withSeatPermission({
    adapter: agy.id, role: "worker", profile: resolveSeatPermission(confined, [confined]), invocation,
  }, () => agy.headlessCommand(promptFile, model)));
  expect(receipt.args[receipt.args.indexOf("--add-dir") + 1]).toBe(quotedCwd);
  const settings = JSON.parse(receipt.args[receipt.args.indexOf("--settings") + 1]!);
  expect(settings.permissions.allow).toEqual(expect.arrayContaining([
    `write_file(${quotedCwd}/**)`, `edit_file(${quotedCwd}/**)`,
  ]));

  const seed = {
    ...claudeCode, interactiveSeed: {
      launch: (selected: string) => applySeatPermission(claudeCode.id, undefined, selected, undefined, () => "released-seed"),
      readinessMatch: "ready", seedLine: () => "seed-turn",
    },
  };
  shippedRows.push({ ...evidence.rows[0]!, launchMode: "interactive-seed",
    argv: ["claude", ...claudeFlags] });
  try {
    const commands: string[] = [];
    await runInteractiveSeed({
      driver: {
        run: async (_slot, command) => { commands.push(command); },
        waitOutput: async () => true,
        read: async () => "ready",
      },
      slot: { id: "seed", name: "seed", cwd },
      adapter: seed, assignment: { adapter: claudeCode.id, channel: "sub", tier: "frontier", model },
      promptFile, taskTimeoutMinutes: 1, focusedVerify: exchange,
    });
    expect(commands[0]).toContain(`--model ${shq(model)} --permission-mode acceptEdits`);
    expect(commands[0]).toContain(`--add-dir ${shq(exchange.dir)}`);
    expect(commands[0]).not.toContain(`< ${shq(promptFile)}`);
    expect(commands[1]).toBe("seed-turn");
  } finally {
    shippedRows.pop();
  }
});

test("consult and gate dispatch refuse the prompting row for the installed release", async () => {
  const repo = makeRepo();
  const health = { agy: observed("1.6.0", agyModel) };
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.visibility.llm = "headless";
  cfg.consult = { ...cfg.consult, adapter: agy.id, model: agyModel };
  cfg.tiers.agy = { vendor: "mixed", channel: "sub", models: { [agyModel]: "frontier" } };
  const build = vi.fn(() => "printf 'unexpected launch'");
  const adapter = { ...agy, headlessCommand: build };
  const driver = new SubprocessDriver();
  const roles = ["consult", "review", "judge"] as const;
  const additionalRows = evidence.rows.filter((row) => row.adapter === agy.id && row.role !== "worker")
    .map((row) => ({ ...row, cliRelease: "1.6.0", observations: prompting }));
  const paneRows = additionalRows.filter((row) => row.role !== "consult")
    .map((row) => ({ ...row, launchMode: "pane" as const }));
  shippedRows.push(...additionalRows, ...paneRows);
  try {
    writeFileSync(join(tickmarkrDir(repo), "doctor.json"), JSON.stringify(health));
    const onInvocation = vi.fn();
    const verdict = await consult({ taskId: "T1", trigger: "gate-fail", journalTail: "[]", transcript: "", diff: "", gates: [] },
      cfg, [adapter], driver, repo, repo, {
        channels: [{ adapter: agy.id, model: agyModel, vendor: "mixed", channel: "sub", tier: "frontier" }],
        health, onInvocation,
      });
    expect(verdict.action).toBe("human");
    expect(onInvocation).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining("permission probe prompted") }));
    for (const role of roles.slice(1)) {
      const prompt = `TICKMARKR-${role.toUpperCase()}\nVERDICT_NONCE: deadbeef`;
      await expect(runHeadless(adapter, agyModel, prompt, repo)).rejects.toThrow("permission probe prompted");
      await expect(runViaDriver(adapter, agyModel, prompt, repo, { driver, name: role })).rejects.toThrow("permission probe prompted");
    }
    expect(build).not.toHaveBeenCalled();
  } finally {
    shippedRows.splice(-(additionalRows.length + paneRows.length));
  }
});

test.each([agyReview.cliRelease, "1.6.0"])("daemon gates resolve installed release %s from the run repository in a linked worktree", async (release) => {
  const { repo, fake } = setupRepo([T("T1", {
    files: ["a.txt"], gates: ["build", "test", "lint", "evidence", "scope", "acceptance", "review"],
  })], { tasks: { T1: [{ shell: `echo done > a.txt && ${COMMIT} done`, result: { ok: true, summary: "done" } }] } }, `
visibility: { worker: print, llm: pane }
tiers:
  agy: { vendor: mixed, channel: sub, models: { "${agyModel}": frontier } }
review: { prefer: ["agy:${agyModel}"] }
routing:
  allow: { adapters: [fake, agy] }
  map:
    implement: { pool: { mode: ordered, channels: ["fake:fake-1"] } }
`);
  const config = join(tickmarkrDir(repo), "config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace(
    "judge: { adapter: fake, model: fake-1 }", `judge: { adapter: agy, model: ${agyModel} }`,
  ));
  writeFileSync(join(tickmarkrDir(repo), "doctor.json"), JSON.stringify({
    fake: await fake.probe(), agy: observed(release, agyModel),
  }));
  const workerChannels = fake.channels.bind(fake);
  fake.channels = (...args) => workerChannels(...args).filter(({ model }) => model === "fake-1");
  const seen: string[] = [];
  const adapter = {
    ...agy, headlessCommand(promptFile: string, model: string) {
      const prompt = readFileSync(promptFile, "utf8");
      const command = agy.headlessCommand(promptFile, model);
      expect(command).toContain("--mode plan");
      seen.push(prompt.split("\n", 1)[0]!);
      const nonce = extractPromptNonce(prompt);
      const verdict = prompt.startsWith("TICKMARKR-JUDGE")
        ? { nonce, pass: true, criteria: [{ criterion: "c1", met: true, reason: "file changed", evidence: { path: "a.txt", line: 1 } }] }
        : { nonce, approve: true, findings: [] };
      return `printf '%s\n' ${shq(JSON.stringify(verdict))}`;
    },
  };
  const additionalRows = evidence.rows.filter((row) => row.adapter === agy.id && ["review", "judge"].includes(row.role))
    .flatMap((row) => [
      { ...row, launchMode: "pane" as const },
      { ...row, launchMode: "pane" as const, cliRelease: "1.6.0", observations: prompting },
    ]);
  shippedRows.push(...additionalRows);
  try {
    const runId = "run-seat-release";
    const result = await runDaemon(repo, { adapters: [fake, adapter], runId, approvalWindowMs: 1 });
    const rows = Journal.open(repo, runId).read();
    if (release === agyReview.cliRelease) {
      expect(result.done, JSON.stringify(rows.filter(({ event }) => /gate-result|task-failed|task-human/.test(event)))).toEqual(["T1"]);
      expect(seen).toHaveLength(2);
      expect(seen).toEqual(expect.arrayContaining([expect.stringMatching(/^TICKMARKR-REVIEW/), expect.stringMatching(/^TICKMARKR-JUDGE/)]));
    } else {
      expect(result.done).toEqual([]);
      expect(seen).toEqual([]);
      const semantic = rows.filter(({ event, data }) => event === "gate-result" && ["acceptance", "review"].includes(String(data.gate)));
      expect(semantic.map(({ data }) => data.gate).sort()).toEqual(["acceptance", "review"]);
      expect(semantic.find(({ data }) => data.gate === "review")?.data.details).toContain("permission probe prompted");
      expect(semantic.find(({ data }) => data.gate === "acceptance")?.data.invocations).toEqual([
        expect.objectContaining({ channel: "fake:fake-1" }),
      ]);
    }
  } finally {
    shippedRows.splice(-additionalRows.length);
  }
}, 30_000);

// Launch confinement is opt-in (activeSeatConfinement, queue row SEAT-PROFILES-ACTIVATE); this file exercises confined launches.
beforeEach(() => { vi.stubEnv("TICKMARKR_SEAT_CONFINEMENT", "all"); });


// Queue row SEAT-PROFILES-ACTIVATE: with no role opted in, the shipped launch paths and the diagnostics stay released.
test("with no role opted in, every probed adapter builder launches its released command and the opt-in changes it", () => {
  const cwd = makeTestTempDir("seat-inactive-");
  const promptFile = join(cwd, "prompt.md");
  writeFileSync(promptFile, "prompt");
  const invocation = { cwd, promptFile, model: "m", effort: "high" } as const;
  const adapters = new Map(allAdapters().map((adapter) => [adapter.id, adapter]));
  const task = T("T1", { gates: mechanicalGates });
  const built = evidence.rows.filter((row) => row.launchMode === "headless" || row.launchMode === "pane").flatMap((row) => {
    const adapter = adapters.get(row.adapter);
    expect(adapter, `${row.adapter} has a shipped probe row but no registered builder`).toBeDefined();
    if (!adapter) return [];
    const assignment = { adapter: row.adapter, channel: "sub", tier: "frontier", model: "m", effort: "high" } as const;
    // The entry point each launch path dispatches: daemon workers invoke, panes and gate or consult seats build headless.
    const build = row.launchMode === "pane"
      ? () => adapter.interactiveCommand?.(promptFile, "m", "high") ?? null
      : row.role === "worker"
        ? () => adapter.invoke(task, cwd, assignment, { promptFile }).command
        : () => adapter.headlessCommand(promptFile, "m", "high");
    const request = { adapter: row.adapter, role: row.role, launchMode: row.launchMode, installedRelease: row.cliRelease };
    const launch = () => withSeatPermission({ adapter: row.adapter, role: row.role, launchMode: row.launchMode,
      profile: resolveSeatPermission(request), invocation }, build);
    vi.stubEnv("TICKMARKR_SEAT_CONFINEMENT", "");
    const inactive = launch();
    vi.stubEnv("TICKMARKR_SEAT_CONFINEMENT", "all");
    const probed = resolveSeatPermission(request).state;
    const active = probed === "unavailable" ? undefined : launch();
    return [{ row, probed, released: build(), inactive, active }];
  });
  expect(built).toHaveLength(evidence.rows.filter((row) => row.launchMode === "headless" || row.launchMode === "pane").length);
  expect(new Set(built.map(({ row }) => row.adapter))).toEqual(new Set(evidence.rows.map((row) => row.adapter)));
  expect(built.some(({ row, probed }) => row.adapter === "agy" && row.role === "worker" && probed === "legacy")).toBe(true);
  expect(built.some(({ row }) => row.role === "worker" && row.launchMode === "headless")).toBe(true);
  for (const { row, probed, released, inactive, active } of built) {
    const label = `${row.adapter} ${row.role} ${row.launchMode} ${row.cliRelease}`;
    expect(inactive, label).toBe(released);
    if (probed === "confined") expect(active, label).not.toBe(released);
    if (probed === "legacy") expect(active, label).toBe(released);
  }
  // Claude judge and review seats dispatch the stream JSON invocation, which no probe covers: released either way.
  for (const role of ["judge", "review"] as const) {
    const request = { adapter: claudeCode.id, role, launchMode: "headless", output: "stream" } as const;
    const build = () => claudeCode.headlessCommand(promptFile, "m", "high", "stream");
    const released = build();
    expect(released).toContain("stream-json");
    for (const optIn of ["", "all"]) {
      vi.stubEnv("TICKMARKR_SEAT_CONFINEMENT", optIn);
      const profile = resolveSeatPermission(request);
      expect(profile, `${role} ${optIn}`).toMatchObject({ state: "legacy", reason: "no probe for the streaming invocation" });
      expect(withSeatPermission({ adapter: claudeCode.id, role, launchMode: "headless", profile, invocation }, build)).toBe(released);
    }
  }
});

test("doctor and plan report a recorded probe as not active when no role opts in", async () => {
  vi.stubEnv("TICKMARKR_SEAT_CONFINEMENT", "");
  const inactive = "launch confinement not active (opt in with TICKMARKR_SEAT_CONFINEMENT=<roles|all>): no probe has run this role's real workload";
  const { planned, output } = await permissionDiagnostics("subprocess");
  expect(planned).toContain(`claude-code worker headless permissions: unconfined (${inactive} (probed confined))`);
  expect(output).toMatch(/permissions: unconfined \(launch confinement not active .*\(probed (confined|unavailable: [^)]+)\)\)/);
  for (const surface of [planned, output]) {
    expect(surface).toContain(inactive);
    expect(surface).not.toMatch(/permissions: confined/);
    // A probe that already refuses confinement keeps its own reason.
    expect(surface).toContain("agy worker headless permissions: unconfined (probe did not demonstrate an unattended read and refused outside write) · CLI release drift");
  }
  // A visible agy review resolves from its headless probe in the real doctor and plan, as gate dispatch does.
  for (const optIn of ["", "all"]) {
    vi.stubEnv("TICKMARKR_SEAT_CONFINEMENT", optIn);
    const visible = await permissionDiagnostics("subprocess", "pane", "agy:gemini-4-neon-high");
    const headless = seatPermissionLine({ adapter: "agy", role: "review", launchMode: "headless", installedRelease: "1.6.0" });
    for (const surface of [visible.planned, visible.output]) {
      expect(surface).toContain(headless.replace(" headless ", " pane "));
      expect(surface).not.toContain("agy review pane permissions: unconfined (no probe for this launch mode)");
    }
  }
}, 60_000);
