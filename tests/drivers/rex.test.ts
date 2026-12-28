// Queue row 391: the Rex driver against a stand-in `rex` that starts real processes (tests/helpers/fake-rex.ts).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { HcReadUnavailableError, SEAT_GONE, spawnHc, type HcExecutor } from "../../src/drivers/hc-client.js";
import { admitRex, RexError, REX_MIN_API_REVISION } from "../../src/drivers/rex-client.js";
import { createSeatFiles, forbidStart, readLeader, readSeats, recordSeat, runRootOf, seatArgv, seatPayload, workerMayRun } from "../../src/drivers/rex-seat.js";
import { endLeftSeats, requireWorkersEnded, RexDriver } from "../../src/drivers/rex.js";
import { formatOwnedName, type OwnedRole, type Slot } from "../../src/drivers/types.js";
import { FORK_CAP_ENV, runWithForkBudget, WORKTREES_DIR } from "../../src/run/git.js";
import { workerReapHost } from "../../src/run/stall.js";
import { readWatchBoard } from "../../src/run/supervision.js";
import { FAKE_ANCHOR, FAKE_SESSION, FakeRex, groupLives, until } from "../helpers/fake-rex.js";

const RUN = "run-rex";
const nameOf = (taskId: string, over: { role?: OwnedRole; attempt?: number; runId?: string } = {}): string =>
  formatOwnedName({ role: "worker", taskId, attempt: 0, runId: RUN, ...over });

let rex: FakeRex, repo: string, runDir: string;
let rows: { event: string; taskId?: string; data: Record<string, unknown> }[];
beforeEach(() => {
  rex = new FakeRex();
  repo = realpathSync(mkdtempSync(join(tmpdir(), "rex-repo-")));
  execFileSync("git", ["init", "-q", repo]);
  runDir = join(repo, ".tickmarkr", "runs", RUN);
  mkdirSync(runDir, { recursive: true });
  rows = [];
});
afterEach(() => { rex.dispose(); rmSync(repo, { recursive: true, force: true }); });

const driver = async (more: NodeJS.ProcessEnv = {}, executor?: HcExecutor): Promise<RexDriver> => {
  const env = rex.env(more);
  const asked = await admitRex(env);
  if (!asked.ok) throw new Error(asked.reason);
  const d = new RexDriver({ admission: asked.admission, env, executor });
  d.journalWith((event, taskId, data) => { rows.push({ event, taskId, data: data ?? {} }); });
  return d;
};
/** The daemon's own cleanup call: it names the run's checkout, which a resumed driver has not seen yet. */
const sweep = (d: RexDriver, desired: string[], endedRunIds?: Set<string>): Promise<void> => d.reconcile(new Set(desired), RUN, { endedRunIds, repoRoot: repo });
const seatOf = async (d: RexDriver, taskId: string, cmd: string, over = {}): Promise<Slot> => {
  const slot = await d.slot(repo, nameOf(taskId, over));
  await d.run(slot, cmd);
  return slot;
};
const events = (): string[] => rows.map((r) => r.event);

describe("a seat", () => {
  test("is one unfocused tab titled with its task, reads from its log, and reports its exit code after the tab is gone", async () => {
    const d = await driver();
    const slot = await d.slot(repo, nameOf("T1"));
    expect(rex.calls().filter((c) => c.includes("window new"))).toEqual([]); // no tab before the command
    await d.run(slot, "echo out; echo err >&2; test -t 0 && echo tty; exit 3");
    const open = rex.calls().find((c) => c.includes("window new"))!;
    expect(open).toMatch(new RegExp(`^--autostart=false window new -s ${FAKE_SESSION} T1 --focus=false --shell=none --cwd ${repo} --json -- /usr/bin/env -i /bin/sh -c `));
    expect(await d.waitAgentStatus(slot, "done", 20_000)).toBe(true);
    await until(() => Object.keys(rex.panes()).length === 1);
    expect(await d.read(slot, 10)).toBe("out\nerr\n");
    expect(await d.transportState(slot)).toEqual({ closed: true, bytes: 8, exitCode: 3, signal: null });
    await d.close(slot);
    expect(readSeats(runDir)).toEqual([]);
    expect(readdirSync(join(runDir, "rex"))).toEqual([]);
    expect(rex.calls().every((c) => c.startsWith("--autostart=false "))).toBe(true);
  });

  test("gets the daemon's environment from a private file that is gone once read, and no value appears in an argument list", async () => {
    const value = `it's "quoted" $HOME \`x\`\nsecond line \\ end`;
    const d = await driver({ REX_TEST_VALUE: value });
    const slot = await seatOf(d, "T1", 'printf "%s" "$REX_TEST_VALUE"; printf "|%s|%s" "$REX_BLOCK" "$PWD"');
    await d.waitAgentStatus(slot, "done", 20_000);
    expect(await d.read(slot, 10)).toBe(`${value}||${repo}`); // the seat does not inherit the launching pane's address
    expect(existsSync(readSeats(runDir)[0]!.files.env)).toBe(false);
    expect(readFileSync(join(rex.root, "calls"), "utf8")).not.toContain("second line");
  });

  test("keeps its share of the test forks after a login profile that exports its own", async () => {
    const home = join(repo, "home");
    mkdirSync(home);
    writeFileSync(join(home, ".bash_profile"), `export ${FORK_CAP_ENV}=64 PROFILE_RAN=yes\n`);
    const d = await driver({ HOME: home });
    const slot = await runWithForkBudget(1000, () => seatOf(d, "T1", `printf '%s %s' "$PROFILE_RAN" "$${FORK_CAP_ENV}"`));
    expect(await d.waitAgentStatus(slot, "done", 20_000)).toBe(true);
    expect(await d.read(slot, 10)).toBe("yes 1");
  });

  test("finds a line while the seat is still running, and says no when the time is up", async () => {
    const d = await driver();
    const slot = await seatOf(d, "T1", "echo first; sleep 60");
    expect(await d.waitOutput(slot, "first", 20_000)).toBe(true);
    expect(await d.waitOutput(slot, "^fir.t$", 300, { regex: true })).toBe(false); // no multiline flag, as elsewhere
    expect(await d.waitOutput(slot, "fir.t", 1_000, { regex: true })).toBe(true);
    expect(await d.waitOutput(slot, "never", 300)).toBe(false);
    expect((await d.transportState(slot)).closed).toBe(false);
    await d.close(slot);
  });

  test("whose tab is closed by hand reads as closed without an exit code and keeps what it printed", async () => {
    const d = await driver();
    const slot = await seatOf(d, "T1", "echo kept; exec sleep 60");
    await d.waitOutput(slot, "kept", 20_000);
    const waiting = d.waitOutput(slot, "never", 60_000).catch((e: unknown) => e);
    process.kill(-rex.started()[0]!, "SIGKILL");
    await until(async () => (await d.transportState(slot)).closed);
    expect(await d.transportState(slot)).toMatchObject({ exitCode: null });
    const ended = Date.now();
    expect(await waiting).toMatchObject({ kind: SEAT_GONE, reason: expect.stringMatching(/tab was closed/) });
    expect(Date.now() - ended).toBeLessThan(20_000); // not the whole wait
    expect(await d.waitOutput(slot, "kept", 1_000)).toBe(true); // what it printed still answers
    expect(await d.read(slot, 5)).toContain("kept");
    await d.close(slot);
    expect(readSeats(runDir)).toEqual([]);
  }, 60_000);

  test("that ended without printing what is waited for ends the wait at once", async () => {
    const d = await driver();
    const slot = await seatOf(d, "T1", "echo done");
    const since = Date.now();
    await expect(d.waitOutput(slot, "never", 60_000)).rejects.toMatchObject({ kind: SEAT_GONE });
    expect(Date.now() - since).toBeLessThan(20_000);
    expect(await d.waitOutput(slot, "done", 1_000)).toBe(true);
  }, 60_000);

  test("whose log cannot be read is an unreadable host, never empty output", async () => {
    const d = await driver();
    const slot = await seatOf(d, "T1", "echo x");
    await d.waitAgentStatus(slot, "done", 20_000);
    rmSync(readSeats(runDir)[0]!.files.log);
    await expect(d.read(slot, 5)).rejects.toBeInstanceOf(HcReadUnavailableError);
    await expect(d.waitOutput(slot, "x", 1_000)).rejects.toBeInstanceOf(HcReadUnavailableError);
  });

  test("launches once: a second command on the same slot is refused", async () => {
    const d = await driver();
    const slot = await seatOf(d, "T1", "echo x");
    await expect(d.run(slot, "echo y")).rejects.toThrow(/launches once/);
  });

  test("outside any run keeps its files in a private temporary folder and removes them", async () => {
    const d = await driver();
    const slot = await d.slot(repo, nameOf("draft", { runId: "run-not-there" }));
    await d.run(slot, "echo drafted");
    await d.waitAgentStatus(slot, "done", 20_000);
    expect(await d.read(slot, 5)).toBe("drafted\n");
    expect(existsSync(join(repo, ".tickmarkr", "runs", "run-not-there"))).toBe(false);
    await d.close(slot);
  });
});

describe("a creation that goes wrong never runs a command twice", () => {
  test("Rex's answer is lost after the seat started: the seat goes on, the loss is recorded, and closing still ends it", async () => {
    const d = await driver();
    rex.fail("window-new", 1, "after");
    const mark = join(repo, "ran");
    const slot = await seatOf(d, "T1", `echo x >> ${mark}; echo up; sleep 60`);
    expect(await d.waitOutput(slot, "up", 20_000)).toBe(true);
    expect(readFileSync(mark, "utf8")).toBe("x\n");
    expect(events()).toContain("rex-receipt-lost");
    expect(readSeats(runDir)[0]).not.toHaveProperty("blockId");
    await d.close(slot);
    expect(rex.started().map(groupLives)).toEqual([false]);
  });

  test("Rex refuses: the error is reported, and a start that arrives late does nothing", async () => {
    const d = await driver();
    rex.neverStarts();
    rex.fail("window-new", 1, "after");
    const mark = join(repo, "ran");
    await expect(seatOf(d, "T1", `echo x >> ${mark}`)).rejects.toThrow(RexError);
    const [bin, ...args] = rex.held();
    expect(spawnSync(bin!, args).status).not.toBe(0);
    expect(existsSync(mark)).toBe(false);
    expect(rex.calls().filter((c) => c.includes("window new"))).toHaveLength(1);
    expect(readSeats(runDir)).toEqual([]);
  });

  test("Rex does not answer in time and the seat never started: it is opened again, once", async () => {
    const hurried: HcExecutor = (bin, argv, bounds) => spawnHc(bin, argv, { ...bounds, timeoutMs: argv.includes("new") ? 1_500 : bounds.timeoutMs });
    const d = await driver({}, hurried);
    rex.neverStarts();
    rex.fail("window-new", "hang", "after", true);
    const mark = join(repo, "ran");
    const slot = await seatOf(d, "T1", `echo x >> ${mark}`);
    await d.waitAgentStatus(slot, "done", 20_000);
    const [bin, ...args] = rex.held();
    expect(spawnSync(bin!, args).status).not.toBe(0); // the first one, arriving late
    expect(readFileSync(mark, "utf8")).toBe("x\n");
    expect(rex.calls().filter((c) => c.includes("window new"))).toHaveLength(2);
    expect(readSeats(runDir)).toHaveLength(1);
  });
});

describe("a creation that is still waiting for Rex's answer", () => {
  const slow: HcExecutor = (bin, argv, bounds) => spawnHc(bin, argv, { ...bounds, timeoutMs: argv.includes("new") ? 4_000 : bounds.timeoutMs });
  const opening = async (): Promise<{ d: RexDriver; slot: Slot; ran: Promise<unknown> }> => {
    const d = await driver({}, slow);
    rex.fail("window-new", "hang", "after", true);
    const slot = await d.slot(repo, nameOf("T1"));
    const ran = d.run(slot, "echo up; sleep 60").catch((e: unknown) => e);
    await until(() => rex.started().length === 1 && rex.screen(0).includes("up"));
    return { d, slot, ran };
  };

  test("is found and ended by a later process, as after a crash", async () => {
    const { ran } = await opening();
    await sweep(await driver(), []);
    expect(rex.started().map(groupLives)).toEqual([false]);
    expect(readSeats(runDir)).toEqual([]);
    expect(await ran).toBeInstanceOf(RexError); // it had started, so it is not opened again
    expect(rex.calls().filter((c) => c.includes("window new"))).toHaveLength(1);
  }, 60_000);

  test("is ended by closing its slot, and is not opened again", async () => {
    const { d, slot, ran } = await opening();
    await d.close(slot);
    expect(rex.started().map(groupLives)).toEqual([false]);
    expect(await ran).toBeInstanceOf(RexError);
    expect(rex.calls().filter((c) => c.includes("window new"))).toHaveLength(1);
    expect(readSeats(runDir)).toEqual([]);
  }, 60_000);
});

test("a process number that was given to another program is never taken for the seat's", async () => {
  const other = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  try {
    const files = createSeatFiles(runDir, {});
    writeFileSync(files.claim, `${other.pid}\n`);
    utimesSync(files.log, 1_000_000, 1_000_000); // the seat ended long before the number was given out again
    expect(await readLeader(files)).toBeUndefined();
    recordSeat(runDir, { owner: nameOf("T1"), cwd: repo, files });
    await sweep(await driver(), []);
    expect(readSeats(runDir)).toEqual([]);
    expect(groupLives(other.pid!)).toBe(true);
  } finally { process.kill(-other.pid!, "SIGKILL"); }
});

describe("closing", () => {
  test.each([["at once", ""], ["after its process was recorded", "; sleep 1"]])("ends a background tool left in its tab by a command that finished %s", async (_when, then) => {
    const d = await driver();
    const slot = await seatOf(d, "T1", `(trap '' TERM HUP; exec sleep 60) > /dev/null 2>&1 & echo done${then}`);
    expect(await d.waitAgentStatus(slot, "done", 20_000)).toBe(true);
    expect(rex.started().map(groupLives)).toEqual([true]);
    await d.close(slot);
    expect(rex.started().map(groupLives)).toEqual([false]);
  });

  test("ends a running tree, a child that ignores a polite stop included, then closes only that seat's pane", async () => {
    const d = await driver();
    const slot = await seatOf(d, "T1", "trap '' TERM HUP; (trap '' TERM HUP; sleep 60) & echo up; sleep 60");
    await d.waitOutput(slot, "up", 20_000);
    rex.addPane("block:yours", nameOf("T1")); // the same name on a pane tickmarkr never opened
    await d.close(slot);
    expect(rex.started().map(groupLives)).toEqual([false]);
    expect(rex.panes()).toEqual({ [FAKE_ANCHOR]: "shell", "block:yours": nameOf("T1") });
    expect(rex.calls().join("\n")).not.toContain("block:yours");
  });

  test("that cannot be proven throws, and the seat stays recorded for the next cleanup", async () => {
    const d = await driver();
    const slot = await seatOf(d, "T1", "echo done");
    await d.waitAgentStatus(slot, "done", 20_000);
    await until(() => Object.keys(rex.panes()).length === 1);
    const { blockId } = readSeats(runDir)[0]!;
    rex.keepPanes(true);
    rex.addPane(blockId!, nameOf("T1"));
    await expect(d.close(slot)).rejects.toThrow(/still open/);
    expect(readSeats(runDir)).toHaveLength(1);
    rex.keepPanes(false);
    await d.close(slot);
    expect(readSeats(runDir)).toEqual([]);
  }, 60_000);
});

describe("a later process of the same run", () => {
  test("reads the seat an earlier one opened, and refuses when none or two match", async () => {
    const first = await driver();
    const slot = await seatOf(first, "T1", "echo answered");
    await first.waitAgentStatus(slot, "done", 20_000);
    const later = await driver();
    expect(await later.read(await later.adopt(slot), 5)).toBe("answered\n");
    await expect(later.adopt({ ...slot, name: nameOf("T2") })).rejects.toThrow(/0 recorded seats/);
    await seatOf(first, "T1", "echo twice");
    await expect(later.adopt(slot)).rejects.toThrow(/2 recorded seats/);
  });

  test("closes the seats nobody wants, keeps the wanted one, and leaves another run's alone", async () => {
    const other = join(repo, ".tickmarkr", "runs", "run-other");
    mkdirSync(other, { recursive: true });
    const first = await driver();
    for (const [task, over] of [["T1", {}], ["T2", {}], ["T3", { runId: "run-other" }]] as const) {
      const slot = await seatOf(first, task, "echo up; sleep 60", over);
      await first.waitOutput(slot, "up", 20_000);
    }
    const later = await driver();
    await sweep(later, [nameOf("T1")]);
    expect(readSeats(runDir).map((s) => s.owner)).toEqual([nameOf("T1")]);
    expect(readSeats(other)).toHaveLength(1);
    expect(rex.started().map(groupLives)).toEqual([true, false, true]);
    expect(rows.filter((r) => r.event === "rex-reconcile-close").map((r) => r.taskId)).toEqual(["T2"]);
    await sweep(later, [], new Set(["run-other"]));
    expect(rex.started().map(groupLives)).toEqual([false, false, false]);
  }, 60_000);

  test("ends what a Rex seat left running when the run goes on without Rex, and asks Rex nothing", async () => {
    const first = await driver();
    for (const task of ["T1", "T2"]) await first.waitOutput(await seatOf(first, task, "echo up; sleep 60"), "up", 20_000);
    const asked = rex.calls().length;
    await endLeftSeats(repo, new Set([nameOf("T1")]), RUN, {}, (event, taskId, data) => { rows.push({ event, taskId, data: data ?? {} }); });
    expect(rex.started().map(groupLives)).toEqual([true, false]);
    expect(readSeats(runDir).map((s) => s.owner)).toEqual([nameOf("T1")]);
    expect(rows.filter((r) => r.event === "rex-reconcile-close").map((r) => r.taskId)).toEqual(["T2"]);
    expect(rex.calls()).toHaveLength(asked);
  }, 60_000);

  test("keeps a run's board while the run goes on without Rex, and ends it with the run", async () => {
    const d = await driver();
    await d.narrator(repo, "echo board is up; exec sleep 60", RUN);
    const watch = nameOf("run", { role: "watch" });
    const append = (event: string, taskId?: string, data?: Record<string, unknown>): void => { rows.push({ event, taskId, data: data ?? {} }); };
    await endLeftSeats(repo, new Set([watch]), RUN, {}, append);
    expect(rex.started().map(groupLives)).toEqual([true]);
    await endLeftSeats(repo, new Set(), RUN, {}, append);
    expect(rex.started().map(groupLives)).toEqual([false]);
    expect(readSeats(runDir)).toEqual([]);
  }, 60_000);

  test("does not forget a tool that may be the seat's own, started while the seat printed nothing", async () => {
    const d = await driver();
    const slot = await seatOf(d, "T1", "echo up; sleep 4; (trap '' HUP TERM; exec sleep 60) > /dev/null 2>&1 & sleep 60");
    await d.waitOutput(slot, "up", 20_000);
    const group = rex.started()[0]!;
    const members = (): number => execFileSync("ps", ["-Ao", "pgid=,command="], { encoding: "utf8" }).split("\n").filter((l) => new RegExp(`^\\s*${group}\\s+sleep 60$`).test(l)).length;
    await until(() => members() === 2, 20_000);
    process.kill(-group, "SIGHUP");
    await until(() => members() === 1);
    await endLeftSeats(repo, new Set(), RUN, {}, (event, taskId, data) => { rows.push({ event, taskId, data: data ?? {} }); });
    expect(rows.filter((r) => r.event.startsWith("rex-reconcile") || r.event.startsWith("rex-cleanup")).map((r) => r.event)).toEqual(["rex-cleanup-unconfirmed"]);
    expect(readSeats(runDir)).toHaveLength(1);
    await expect(requireWorkersEnded(runDir, "T1")).rejects.toThrow(/could not be proven ended/);
    expect(workerMayRun(runDir)).toBe(true);
    const rowsOf = workerReapHost.snapshot.bind(workerReapHost);
    const reused = vi.spyOn(workerReapHost, "snapshot").mockImplementation(async () => // another process holds the number
      [...await rowsOf() ?? [], { pid: group, ppid: 1, group, session: "", identity: "someone else", command: "sh" }]);
    await requireWorkersEnded(runDir, "T1");
    reused.mockRestore();
    process.kill(-group, "SIGKILL");
    await until(() => !groupLives(group));
    await requireWorkersEnded(runDir, "T1");
    expect(workerMayRun(runDir)).toBe(false);
  }, 90_000);

  test("starts no worker beside an earlier one of the same task that may still run", async () => {
    await requireWorkersEnded(runDir, "T1"); // no registry, nothing to prove
    const first = await driver();
    const slot = await seatOf(first, "T1", "echo up; sleep 60");
    await first.waitOutput(slot, "up", 20_000);
    await expect(requireWorkersEnded(runDir, "T1")).rejects.toThrow(/earlier worker of T1 \(process group \d+\) could not be proven ended/);
    await requireWorkersEnded(runDir, "T2");
    const asked = requireWorkersEnded(runDir, "T1");
    process.kill(-rex.started()[0]!, "SIGKILL"); // killed while it is asked about: it gets a moment to be gone
    await asked;
    writeFileSync(join(runDir, "rex-seats.json"), "{");
    await expect(requireWorkersEnded(runDir, "T1")).rejects.toThrow(/rex-seats\.json is unreadable/);
  }, 60_000);

  test("knows a live worker whose start another daemon recorded in another time zone", async () => {
    const first = await driver();
    const slot = await seatOf(first, "T1", "echo up; sleep 60");
    await first.waitOutput(slot, "up", 20_000);
    const [seat] = readSeats(runDir);
    recordSeat(runDir, { ...seat!, leader: { ...seat!.leader!, identity: "Thu Jan  1 03:00:00 1970" } });
    await expect(requireWorkersEnded(runDir, "T1")).rejects.toThrow(/could not be proven ended/);
    await sweep(await driver(), []);
    expect(rex.started().map(groupLives)).toEqual([false]);
    expect(readSeats(runDir)).toEqual([]);
  }, 60_000);

  test("forbids the start of an earlier worker whose tab Rex has not opened yet", async () => {
    const files = createSeatFiles(runDir, { PATH: process.env.PATH });
    const ran = join(runDir, "ran");
    recordSeat(runDir, { owner: nameOf("T1"), cwd: repo, files });
    await requireWorkersEnded(runDir, "T2");
    expect(existsSync(files.claim)).toBe(false);
    await requireWorkersEnded(runDir, "T1");
    const [bin, ...args] = seatArgv(seatPayload(files, `touch ${ran}`));
    expect(spawnSync(bin!, args).status).toBe(98);
    expect(existsSync(ran)).toBe(false);
  });

  test("finds a worker that claimed its start and has not written its number yet, however long that takes", async () => {
    const files = createSeatFiles(runDir, { PATH: process.env.PATH });
    const [bin, ...args] = seatArgv(seatPayload(files, "echo up; sleep 60"));
    recordSeat(runDir, { owner: nameOf("T1"), cwd: repo, files });
    const child = spawn(bin!, args, { detached: true, stdio: "ignore" });
    try {
      await until(() => readFileSync(files.log, "utf8").includes("up"));
      writeFileSync(files.claim, "");
      expect(workerMayRun(runDir)).toBe(true);
      await expect(requireWorkersEnded(runDir, "T1")).rejects.toThrow(new RegExp(`process group ${child.pid}\\) could not be proven ended`));
      const rowsOf = workerReapHost.snapshot.bind(workerReapHost); // the number is written while the processes are read
      vi.spyOn(workerReapHost, "snapshot").mockImplementationOnce(async () => { const seen = await rowsOf(); writeFileSync(files.claim, `${child.pid}\n`); return seen; });
      await sweep(await driver(), []);
      expect(groupLives(child.pid!)).toBe(false);
      recordSeat(runDir, { owner: nameOf("T1"), cwd: repo, files: createSeatFiles(runDir, {}) });
      writeFileSync(readSeats(runDir)[0]!.files.claim, ""); // its shell could not write the number, and ended
      await requireWorkersEnded(runDir, "T1");
    } finally { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* ended */ } }
  }, 60_000);

  test("never takes a program that only names the seat's folder for the seat", async () => {
    const files = createSeatFiles(runDir, {});
    const reader = spawn("tail", ["-f", files.log], { detached: true, stdio: "ignore" });
    try {
      recordSeat(runDir, { owner: nameOf("T1"), cwd: repo, files, leader: { pid: reader.pid!, identity: "an earlier process", leads: true } });
      await requireWorkersEnded(runDir, "T1");
      await sweep(await driver(), []);
      expect(readSeats(runDir)).toEqual([]);
      expect(groupLives(reader.pid!)).toBe(true);
    } finally { process.kill(-reader.pid!, "SIGKILL"); }
  });

  test("counts a worker whose tab Rex may still open as one that may run, until its start is claimed", async () => {
    const files = createSeatFiles(runDir, {});
    recordSeat(runDir, { owner: nameOf("T1", { role: "review" }), cwd: repo, files });
    expect(workerMayRun(runDir)).toBe(false);
    recordSeat(runDir, { owner: nameOf("T1"), cwd: repo, files });
    expect(workerMayRun(runDir)).toBe(true);
    expect(forbidStart(files)).toBe(true);
    expect(workerMayRun(runDir)).toBe(false);
  });

  test("records a registry it cannot read instead of failing or guessing", async () => {
    const d = await driver();
    writeFileSync(join(runDir, "rex-seats.json"), "{");
    await sweep(d, []);
    expect(rows.find((r) => r.event === "rex-cleanup-unconfirmed")!.data.reason).toMatch(/unreadable/);
  });
});

describe("the run board", () => {
  test("opens once beside the launching pane, starts only when its record names the pane, answers again, and is retired", async () => {
    const d = await driver();
    const board = await d.narrator(repo, "echo board is up; exec sleep 60", RUN);
    const open = rex.calls().find((c) => c.includes(" split "))!;
    expect(open).toContain(`split -s ${FAKE_ANCHOR} -b ${FAKE_ANCHOR} --split=right --ratio 35 --focus=false --label ${nameOf("run", { role: "watch" })} --shell=none`);
    expect(readWatchBoard(repo, RUN)).toMatchObject({ driver: "rex", workspace: FAKE_SESSION, pane: board.id });
    await until(() => rex.screen(0).includes("board is up"));
    expect((await d.narrator(repo, "echo again", RUN)).id).toBe(board.id);
    expect((await (await driver()).narrator(repo, "echo again", RUN)).id).toBe(board.id);
    expect(rex.started()).toHaveLength(1);
    await d.retireLostWatch(board);
    expect(rex.started().map(groupLives)).toEqual([false]);
    expect(readSeats(runDir)).toEqual([]);
    const next = await d.narrator(repo, "exec sleep 60", RUN);
    expect(next.id).not.toBe(board.id);
    await d.retireLostWatch(next);
  }, 60_000);

  test("is skipped with a recorded reason when the launching pane is gone", async () => {
    const d = await driver();
    rex.dropPane(FAKE_ANCHOR);
    await expect(d.narrator(repo, "echo x", RUN)).rejects.toThrow(/continues without a board/);
    expect(events()).toContain("rex-board-lost");
    expect(rex.started()).toEqual([]);
  });
});

test("focus shows the recorded worker's tab, says when it closed, and refuses a name that is not that worker's", async () => {
  const d = await driver();
  const slot = await seatOf(d, "T1", "echo up; sleep 60");
  const target = { repo, runId: RUN, taskId: "T1", attempt: 0, slot };
  // The run board is where a user asks for it, so the board's own environment must be enough.
  const seen = join(repo, "board-env");
  const board = await d.narrator(repo, `env > ${seen}.tmp; mv ${seen}.tmp ${seen}; exec sleep 60`, RUN);
  await until(() => existsSync(seen));
  const env = Object.fromEntries(readFileSync(seen, "utf8").split("\n").filter((l) => /^(PATH|REX_[A-Z_]+)=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  expect(env).toMatchObject({ REX_SERVER: "unix:///fake", REX_BIN_DIR: rex.bin });
  expect(env).not.toHaveProperty("REX_BLOCK");
  const viewer = new RexDriver({ env });
  expect(await viewer.focus(target)).toMatchObject({ status: "focused" });
  expect(rex.focused()).toBe(readSeats(runDir)[0]!.blockId);
  expect(await viewer.focus({ ...target, attempt: 1 })).toMatchObject({ status: "foreign" });
  await d.close(slot);
  expect(await viewer.focus(target)).toMatchObject({ status: "closed" });
  await d.retireLostWatch(board);
}, 60_000);

test("a task worktree's seat belongs to the run of the checkout that holds it", () => {
  const tree = join(repo, ".tickmarkr", WORKTREES_DIR, "run-a--T1");
  expect(runRootOf(tree)).toBe(repo);
  expect(runRootOf(join(tree, ".tickmarkr", WORKTREES_DIR, "x"))).toBe(tree);
  expect(runRootOf(repo)).toBe(repo);
});

describe("admission", () => {
  test.each<[string, (r: FakeRex) => NodeJS.ProcessEnv, RegExp | undefined]>([
    ["the tested version", (r) => r.env(), undefined],
    ["a newer version whose answers still parse", (r) => { r.whoami({ api_revision: 99 }); return r.env(); }, undefined],
    ["the oldest supported version", (r) => { r.whoami({ api_revision: REX_MIN_API_REVISION }); return r.env(); }, undefined],
    ["an older version", (r) => { r.whoami({ api_revision: REX_MIN_API_REVISION - 1 }); return r.env(); }, /needs 24 or newer/],
    ["a process outside every pane", (r) => { r.whoami({ block_id: undefined }); return r.env(); }, /not inside a Rex pane/],
    ["a launching pane Rex does not report", (r) => r.env({ REX_BLOCK: "block:other" }), /names another pane/],
    ["a pane Rex does not list", (r) => { r.dropPane(FAKE_ANCHOR); return r.env(); }, /does not list the pane/],
    ["an answer without a revision", (r) => { r.whoami({ api_revision: undefined }); return r.env(); }, /unexpected shape \(api_revision/],
    ["a server that does not answer", (r) => { r.fail("whoami", 4); return r.env(); }, /planted whoami failure/],
    ["no rex command", (r) => r.env({ REX_BIN_DIR: "/nowhere", PATH: "/usr/bin:/bin" }), /no rex command/],
  ])("%s", async (_name, make, refused) => {
    const asked = await admitRex(make(rex));
    if (refused) expect(asked).toEqual({ ok: false, reason: expect.stringMatching(refused) });
    else expect(asked).toMatchObject({ ok: true, admission: { sessionId: FAKE_SESSION, blockId: FAKE_ANCHOR } });
  });

  test("a pane moved to another session while Rex is asked counts where it is now", async () => {
    rex.whoami({ session_id: "session:before" });
    expect(await admitRex(rex.env())).toMatchObject({ ok: true, admission: { sessionId: FAKE_SESSION } });
  });

  test("a rex that hangs is given up on", async () => {
    rex.fail("whoami", "hang");
    expect(await admitRex(rex.env(), { timeoutMs: 300 })).toEqual({ ok: false, reason: "rex timed out" });
  });
});
