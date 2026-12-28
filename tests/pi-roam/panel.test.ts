import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  decisionArgs, firstWords, GATES, LAUNCH, lookAgainIn, nextView, readSnapshot, SNAPSHOT_VERSION, untested, verbOf, type Park, type View,
} from "../../hooks/pi-roam/panel/cli.js";
import { approve } from "../../src/cli/commands/approve.js";
import { status } from "../../src/cli/commands/status.js";
import { COMMANDS, dispatch } from "../../src/cli/index.js";
import { graphDefinitionHash, saveGraph, stateDirName } from "../../src/graph/graph.js";
import { GATE_NAMES, validateGraph } from "../../src/graph/schema.js";
import { DECISION_VERBS, decisionCommands } from "../../src/run/decision-verbs.js";
import { Journal } from "../../src/run/journal.js";
import { makeRepo, T } from "../helpers/tmprepo.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const json = (path: string) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const ts = (second: number) => new Date(Date.UTC(2026, 9, 26, 10, 0, second)).toISOString();

/** A stopped run of one task that waits for a decision, as tickmarkr's own journal holds it. */
function parkedRun(kind = "attempt-cap", reason = "three attempts; it's still red") {
  const cwd = makeRepo({ "work.txt": "before\n" });
  const graph = validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "pi-roam" }, tasks: [T("T1")] });
  saveGraph(cwd, graph);
  const rows = [
    { event: "run-start", ts: ts(0), data: { graphDefinitionHash: graphDefinitionHash(graph), pid: process.pid } },
    { event: "task-dispatch", ts: ts(1), taskId: "T1", data: { attempt: 1 } },
    { event: "gate-result", ts: ts(2), taskId: "T1", data: { gate: "review", pass: false } },
    { event: "task-human", ts: ts(3), taskId: "T1", data: { kind, reason } },
    { event: "run-end", ts: ts(4), data: { failed: [], human: ["T1"], blocked: [], pending: [], tipVerify: "passed" } },
  ];
  const run = join(cwd, stateDirName(cwd), "runs", "run-1");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "journal.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return { cwd, read: async () => readSnapshot(await status(["run-1", "--json"], cwd)) };
}

const park = (command: string, over: Partial<Park> = {}): Park => ({
  task: "T1", kind: "gate-fail", reason: "red", token: `4@${ts(3)}`, definition: "d1", none: null, choices: [{ verb: "waive", command }], ...over,
});
const by = { by: "Ann", reason: "" };
const good = `tickmarkr approve run-1 T1 --waive --gate review --park 4@${ts(3)}`;

describe("the Pi Roam plugin reads tickmarkr", () => {
  test("a real snapshot reads whole: the run, its gates in declared order, its attempt and its park with the printed commands", async () => {
    const { read } = parkedRun("gate-fail", "review red");
    const run = (await read())!;
    expect(run).toMatchObject({ run: "run-1", green: false, fatal: false, closesAt: null });
    expect(run.tasks).toHaveLength(1);
    expect(run.tasks[0]).toMatchObject({ id: "T1", state: "human", round: 2, budget: 3 });
    expect(run.tasks[0]!.gates[GATES.indexOf("review")]).toBe("failed");
    const token = run.parks[0]!.token!;
    expect(token).toBe(`4@${ts(3)}`);
    expect(run.parks).toEqual([{
      task: "T1", kind: "gate-fail", reason: "review red", token, definition: expect.stringMatching(/^[0-9a-f]{16}$/), none: null,
      choices: decisionCommands("run-1", "T1", { kind: "gate-fail", failedGate: "review", tombstone: false, line: 4, ts: ts(3) }).commands,
    }]);
  });

  test("a run whose project was compiled again since shows no task and no park: the titles are the new graph's, the parks the old one's", async () => {
    const { cwd, read } = parkedRun();
    expect(await read()).toMatchObject({ comparable: true, parks: [{ task: "T1" }] });
    saveGraph(cwd, validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "other" },
      tasks: [{ ...T("T1"), title: "Update the readme" }] }));
    const now = JSON.parse(await status(["run-1", "--json"], cwd));
    expect(now).toMatchObject({ comparable: false, tasks: [{ title: "Update the readme" }], parks: [{ taskId: "T1" }] });
    expect(await read()).toMatchObject({ run: "run-1", comparable: false, tasks: [], parks: [] });
  });

  test("a park says which task it is of: its definition changes with the task's words, and with no other task's", async () => {
    const { cwd, read } = parkedRun();
    const compiled = async (tasks: unknown[]) => {
      saveGraph(cwd, validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "pi-roam" }, tasks }));
      return JSON.parse(await status(["run-1", "--json"], cwd)).parks[0].definition;
    };
    const before = (await read())!.parks[0]!.definition;
    expect(await compiled([T("T1"), T("T2")])).toBe(before);
    expect(await compiled([{ ...T("T1"), goal: "Run the production migration" }])).not.toBe(before);
  });

  test("its gates and verbs are tickmarkr's own lists, so a new one cannot be missed here", () => {
    expect(GATES).toEqual(GATE_NAMES);
    for (const verb of DECISION_VERBS) expect(verbOf(verb)).toBe(verb);
    for (const other of ["merge", "", null, undefined, 1, {}]) expect(verbOf(other)).toBeUndefined();
  });

  test("anything but a version 1 snapshot is not read: another version, a missing field, a wrong type, no JSON", async () => {
    const { cwd } = parkedRun();
    const text = await status(["run-1", "--json"], cwd);
    const whole = JSON.parse(text);
    expect(whole.version).toBe(SNAPSHOT_VERSION);
    expect(readSnapshot(text)).toBeDefined();
    for (const change of [{ version: 2 }, { verdict: undefined }, { parks: [{ ...whole.parks[0], definition: undefined }] }, { tasks: {} }, { runId: 7 }, { observedAt: "soon" }, { comparable: undefined },
      { parks: [{ ...whole.parks[0], commands: [{ verb: "merge", command: "x" }] }] }]) {
      expect(readSnapshot(JSON.stringify({ ...whole, ...change })), JSON.stringify(change)).toBeUndefined();
    }
    for (const output of ["", "no runs yet", "[]", "null"]) expect(readSnapshot(output), output).toBeUndefined();
  });
});

describe("the Pi Roam plugin decides only what tickmarkr offered", () => {
  test("a decision built from a real park is taken by the real approve command, with the name and the reason as given", async () => {
    const { cwd, read } = parkedRun();
    const waiting = (await read())!.parks[0]!;
    const reason = "it's fine; $(touch pwned) --waive";
    const args = decisionArgs("run-1", waiting, "approve", { by: "Ann O'Neil", reason })!;
    await approve(args.slice(1), cwd);
    const approved = Journal.open(cwd, "run-1").read().filter((row) => row.event === "task-approved");
    expect(approved).toHaveLength(1);
    expect(approved[0]!.data).toMatchObject({ by: "Ann O'Neil", reason });
    // The same decision a second time is for a park that is gone.
    await expect(approve(args.slice(1), cwd)).rejects.toThrow();
  });

  test("a decision sent after its task became another one is refused by the real approve command, though the park and its token are the same", async () => {
    const { cwd, read } = parkedRun("human-gate", "waits for you");
    const seen = (await read())!.parks[0]!;
    const args = decisionArgs("run-1", seen, "approve", by)!.slice(1);
    let on = Journal.open(cwd, "run-1").read()[0]!.data.graphDefinitionHash;
    const recompiled = async (task: object) => {
      const graph = validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "pi-roam" }, tasks: [{ ...T("T1"), ...task }] });
      saveGraph(cwd, graph);
      Journal.open(cwd, "run-1").append("graph-rehash", undefined, { from: on, to: graphDefinitionHash(graph) });
      on = graphDefinitionHash(graph);
      return (await read())!;
    };
    const now = await recompiled({ goal: "Run the production migration" });
    expect(now).toMatchObject({ comparable: true, parks: [{ token: seen.token }] });
    await expect(approve(args, cwd)).rejects.toThrow(/its task is not the one --definition names any more — nothing appended/);
    // Compiled again, and the run was not told: which task the run would take up cannot be said either.
    saveGraph(cwd, validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "other" }, tasks: [T("T1")] }));
    await expect(approve(args, cwd)).rejects.toThrow(/nothing appended/);
    expect(Journal.open(cwd, "run-1").read().filter((row) => row.event === "task-approved")).toEqual([]);
    // The same task as the person saw, in a graph where only another one changed.
    await recompiled({});
    await approve(args, cwd);
    expect(Journal.open(cwd, "run-1").read().filter((row) => row.event === "task-approved")).toHaveLength(1);
  });

  test.each([["--help", '"--help"'], ["-h", '"-h"'], ["--", "--"], ["--waive", "--waive"]])("a reason of %s is recorded as a reason by the real command line, and is no option of it", async (reason, recorded) => {
    const { cwd, read } = parkedRun();
    const [command, ...rest] = decisionArgs("run-1", (await read())!.parks[0]!, "approve", { by: "--help", reason })!;
    const answered = await dispatch(command, rest, { ...COMMANDS, approve: (argv) => approve(argv, cwd) });
    expect(answered).toMatchObject({ code: 0 });
    const approved = Journal.open(cwd, "run-1").read().filter((row) => row.event === "task-approved");
    expect(approved.map((row) => row.data)).toMatchObject([{ by: '"--help"', reason: recorded }]);
  });

  test("the printed words are kept, quotes undone, and who and why come after them", () => {
    expect(decisionArgs("run-1", park(good), "waive", { by: "Ann", reason: " fine " }))
      .toEqual(["approve", "run-1", "T1", "--waive", "--gate", "review", "--park", `4@${ts(3)}`, "--definition", "d1", "--by", "Ann", "--reason", "fine"]);
    const quoted = "tickmarkr approve run-1 'T'\\''1 a' --waive --gate review --park 1@x";
    expect(decisionArgs("run-1", park(quoted, { task: "T'1 a", token: "1@x" }), "waive", by)?.slice(0, 3)).toEqual(["approve", "run-1", "T'1 a"]);
  });

  test.each([
    ["another program", good.replace("tickmarkr", "rm")],
    ["another command", good.replace("approve", "resume")],
    ["another run", good.replace("run-1", "run-2")],
    ["another task", good.replace("T1", "T2")],
    ["another park", good.replace("4@", "5@")],
    ["no park", good.replace(/ --park .*/, "")],
    ["another verb", good.replace("--waive", "--uphold")],
    ["no verb", good.replace("--waive ", "")],
    ["two verbs", good.replace("--waive", "--waive --recheck")],
    ["an unknown gate", good.replace("--gate review", "--gate all")],
    ["an option this plugin does not know", `${good} --files src`],
    ["an option twice", `${good} --waive`],
    ["a second command", `${good}; rm -rf .`],
    ["a substitution", good.replace("review", "$(id)")],
    ["an open quote", `${good} 'x`],
    ["nothing", ""],
  ])("%s is refused", (_name, command) => {
    expect(decisionArgs("run-1", park(command), "waive", by)).toBeUndefined();
  });

  test("a long word that ends badly is refused at once", () => {
    const start = performance.now();
    expect(decisionArgs("run-1", park(`tickmarkr approve run-1 ${"a".repeat(20_000)};`), "waive", by)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  test("a verb tickmarkr did not offer, and a park without a token, are refused", () => {
    expect(decisionArgs("run-1", park(good), "approve", by)).toBeUndefined();
    expect(decisionArgs("run-1", park(good, { token: null }), "waive", by)).toBeUndefined();
  });
});

describe("the Pi Roam plugin keeps its last look", () => {
  const ran = (stdout: string, code = 0, stderr = "") => ({ kind: "ran", code, stdout, stderr }) as const;

  test("a run stays on screen, marked, while the machine is away, and is replaced at the next answer", async () => {
    const { cwd } = parkedRun();
    const text = await status(["run-1", "--json"], cwd);
    const shown = nextView({ kind: "reading" }, ran(text));
    expect(shown).toMatchObject({ kind: "run", lost: null });
    const away = nextView(shown, { kind: "failed", why: "unreachable", started: false });
    expect(away).toEqual({ ...shown, lost: "unreachable" });
    expect(nextView(away, { kind: "failed", why: "slow", started: true })).toEqual({ ...shown, lost: "slow" });
    expect(nextView(away, ran(text))).toEqual(shown);
    expect(nextView(away, { kind: "missing" })).toEqual({ kind: "missing" });
  });

  test("a landed task without a passed test check is named, and only that one", async () => {
    const run = (await parkedRun().read())!;
    const task = run.tasks[0]!;
    const gates = (state: string) => GATES.map((gate) => (gate === "test" ? state : "passed"));
    const tasks = [{ ...task, id: "A", state: "merged", gates: gates("passed") }, { ...task, id: "B", state: "merged", gates: gates("not-run") },
      { ...task, id: "C", state: "running", gates: gates("not-run") }];
    expect(untested({ ...run, tasks })).toEqual(["B"]);
  });

  test("without a run it says why: never reached, tickmarkr's own words, or a status it cannot read", () => {
    const first: View = { kind: "reading" };
    expect(nextView(first, { kind: "failed", why: "noFolder", started: false })).toEqual({ kind: "unreached", why: "noFolder" });
    expect(nextView(first, ran("", 1, "tickmarkr status: no runs yet\nmore"))).toEqual({ kind: "none", words: "no runs yet" });
    expect(nextView(first, ran('{"version":2}'))).toEqual({ kind: "unsupported" });
    expect(firstWords("")).toBe("");
  });

  test("it looks often while a run works, seldom when nothing changes, and backs off to a minute while the machine is away", async () => {
    const run = (await parkedRun().read())!;
    const view = (daemon: string): View => ({ kind: "run", run: { ...run, daemon }, lost: null });
    expect(lookAgainIn(view("alive"), 0)).toBeLessThan(lookAgainIn(view("dead"), 0));
    const waits = [1, 2, 3, 4, 5, 50].map((failures) => lookAgainIn(view("alive"), failures));
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  });
});

describe("the Pi Roam plugin starts tickmarkr", () => {
  const script = (dir: string, name: string, body: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  const start = (env: Record<string, string>, ...args: string[]) =>
    spawnSync("/bin/sh", ["-c", LAUNCH, "tickmarkr", ...args], { env, encoding: "utf8" });

  test("its arguments arrive as they are, its exit code comes back, and nothing in them is run", () => {
    const dir = mkdtempSync(join(tmpdir(), "tkr-pi-roam-"));
    script(join(dir, "bin"), "tickmarkr", 'for a in "$@"; do printf "[%s]" "$a"; done; exit 3');
    const odd = ["status", "it's $(id)", "a b", "", "--x;y"];
    const done = start({ PATH: `${join(dir, "bin")}:/usr/bin:/bin` }, ...odd);
    expect(done.stdout).toBe(odd.map((arg) => `[${arg}]`).join(""));
    expect(done.status).toBe(3);
  });

  test("a tickmarkr only the login shell knows is found, also when that shell prints a greeting; without one the answer is 127", () => {
    const dir = mkdtempSync(join(tmpdir(), "tkr-pi-roam-"));
    script(join(dir, "hidden"), "tickmarkr", "echo found");
    script(dir, "login", `echo hello; echo '${join(dir, "hidden", "tickmarkr")}'`);
    script(dir, "empty", "echo hello");
    expect(start({ PATH: "/usr/bin:/bin", SHELL: join(dir, "login") }, "status").stdout).toBe("found\n");
    expect(start({ PATH: "/usr/bin:/bin", SHELL: join(dir, "empty") }, "status").status).toBe(127);
  });
});

describe("the Pi Roam plugin ships with tickmarkr", () => {
  test("its version is the package's, in both of its manifests", () => {
    const { version } = json("package.json");
    expect(json("hooks/pi-roam/panel/package.json").version).toBe(version);
    expect(json("hooks/pi-roam/panel/plugin.json").version).toBe(version);
  });

  test("the launcher prints the plugin's folder, which holds it", () => {
    const folder = execFileSync(process.execPath, [join(ROOT, "hooks/pi-roam/launcher.mjs"), "--plugin"], { encoding: "utf8" }).trim();
    expect(folder).toBe(join(ROOT, "hooks/pi-roam/panel"));
    expect(json("hooks/pi-roam/panel/plugin.json").name).toBe("tickmarkr.runs");
  });
});
