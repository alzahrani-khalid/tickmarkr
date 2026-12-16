import { EventEmitter } from "node:events";
import { appendFileSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import type { WorkerAdapter } from "../../src/adapters/types.js";
import { allAdapters } from "../../src/adapters/registry.js";
import type { ExecutorDriver } from "../../src/drivers/types.js";
import { resetGateCpuAccountantFactoryForTests, runLlmDetailed, setGateCpuAccountantFactoryForTests, withSeatHealth } from "../../src/gates/llm.js";
import { resetHangClocksForTests, resetSleepEvidenceForTests, setHangClocksForTests, setSleepEvidenceForTests } from "../../src/gates/test-manifest.js";
import { resetSpawnForTests, setSpawnForTests, shell } from "../../src/run/git.js";
import seatProbes from "../fixtures/seat-probes/v2.34.0.json" with { type: "json" };

const limit = 7_000;
const overshot = 9_000;
const epoch = 1_700_000_000_000;
const nonce = "bee123";
const prompt = `TICKMARKR-REVIEW\nVERDICT_NONCE: ${nonce}\n`;
const verdict = JSON.stringify({ nonce, approve: false, issues: ["fixture finding"] });
const agy = allAdapters().find(adapter => adapter.id === "agy")!;
const evidence = seatProbes.rows.find(row => row.adapter === "agy" && row.role === "review" && row.agyActivity)!;
const fixtureAdapter = { id: "fake", headlessCommand: () => "true" } as unknown as WorkerAdapter;
const progressMarker = evidence.agyActivity!.progressMarkers[0]!.replace(/ x\d+$/, "");
type Cell = "running" | "sleep" | "unknown" | "finished";

function probeClock(cell: Cell) {
  let elapsed = 0;
  let jumped = false;
  const wall = () => epoch + elapsed;
  const mono = () => elapsed;
  vi.spyOn(Date, "now").mockImplementation(wall);
  vi.spyOn(performance, "now").mockImplementation(mono);
  setHangClocksForTests({ wall, mono });
  setSleepEvidenceForTests({
    platform: () => "darwin",
    reader: () => cell === "sleep" ? { sleep: epoch + 2_000, wake: epoch + 5_000 } : undefined,
  });
  return {
    mono,
    check(ms: number) {
      if (cell !== "running" && !jumped) {
        jumped = true;
        elapsed = cell === "sleep" ? limit : overshot;
      } else elapsed += ms;
    },
  };
}

async function seatCell(cell: Cell, progress = false) {
  const clock = probeClock(cell);
  let output = "";
  let activityLog: string | undefined;
  let killedAt: number | undefined;
  setGateCpuAccountantFactoryForTests(() => ({
    async start() {}, async stop() {}, read: () => ({ gaps: 0 }),
  }));
  const driver: ExecutorDriver = {
    id: "probe",
    interactive: false,
    async slot(cwd, name) { return { id: name, name, cwd }; },
    async run(_slot, command) {
      if (!progress) return;
      const script = /^bash '([^']+)'$/.exec(command)![1]!;
      activityLog = /--log-file '([^']+)'/.exec(readFileSync(script, "utf8"))![1]!;
    },
    async waitOutput(_slot, _pattern, ms = 0) {
      if (clock.mono() >= 4 * limit) throw new Error("seat never reached a limit");
      clock.check(ms);
      if (activityLog) appendFileSync(activityLog, `${progressMarker}\n`);
      if (cell === "finished") {
        output = `${verdict}\nTICKMARKR_EXIT_${nonce}:7`;
        return true;
      }
      return false;
    },
    async read() { return output; },
    async close() { killedAt = clock.mono(); },
    async waitAgentStatus() { return true; },
    async status() { return "unknown"; },
    async notify() {},
    async worktree() { return ""; },
  };
  const run = () => runLlmDetailed(progress ? agy : fixtureAdapter, "fixture", prompt, "/tmp", { driver, keep: true }, limit);
  const result = await withSeatHealth({ agy: { installed: true, authed: true, models: ["agy"], version: evidence.cliRelease } }, run);
  return { killedAt, timedOut: result.timedOut, code: result.exitCode, output: result.output };
}

async function commandCell(cell: Cell) {
  const clock = probeClock(cell);
  const pending = new Map<NodeJS.Timeout, { at: number; fire: () => void }>();
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fire: () => void, ms: number) => {
    const timer = {} as NodeJS.Timeout;
    pending.set(timer, { at: clock.mono() + ms, fire });
    return timer;
  }) as typeof setTimeout);
  vi.spyOn(globalThis, "clearTimeout").mockImplementation(timer => { pending.delete(timer as NodeJS.Timeout); });
  const child = Object.assign(new EventEmitter(), {
    pid: 812345, stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
  });
  setSpawnForTests((() => child) as unknown as Parameters<typeof setSpawnForTests>[0]);
  let killedAt: number | undefined;
  let graceReaps = 0;
  vi.spyOn(process, "kill").mockImplementation(() => {
    if (cell === "finished") {
      graceReaps++;
      child.emit("close", 7, null);
    } else {
      killedAt = clock.mono();
      child.emit("exit", null, "SIGKILL");
      child.emit("close", null, "SIGKILL");
    }
    return true;
  });
  const command = shell("fixture", "/tmp", limit);
  child.emit("spawn");
  if (cell === "finished") {
    clock.check(0);
    child.stdout.write("fixture exit");
    child.emit("exit", 7, null); // a descendant still holds stdout
  }
  for (let n = 0; pending.size && n < 100; n++) {
    const [timer, next] = [...pending].sort((a, b) => a[1].at - b[1].at)[0]!;
    pending.delete(timer);
    if (next.at > clock.mono()) clock.check(next.at - clock.mono());
    next.fire();
    // Allow the overdue check to give pending child I/O its turn before committing to a kill.
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  expect(pending.size).toBe(0);
  const result = await command;
  return { killedAt, graceReaps, timedOut: result.timedOut, code: result.code, output: result.stdout };
}

function reset() {
  resetGateCpuAccountantFactoryForTests();
  resetHangClocksForTests();
  resetSleepEvidenceForTests();
  resetSpawnForTests();
  vi.restoreAllMocks();
}

test("test: the closed late timeout probe ends a seat and a command at the limit less proved sleep in every gap cell", async () => {
  const rows = [];
  for (const cell of ["running", "sleep", "unknown", "finished"] as const) {
    try { rows.push({ cell, surface: "seat", ...await seatCell(cell) }); } finally { reset(); }
    try { rows.push({ cell, surface: "command", ...await commandCell(cell) }); } finally { reset(); }
  }
  let progressing;
  try { progressing = await seatCell("running", true); } finally { reset(); }
  for (const row of rows) {
    const label = `${row.surface} ${row.cell}`;
    if (row.cell === "finished") {
      expect.soft(row, label).toMatchObject({ killedAt: undefined, timedOut: false, code: 7 });
      expect.soft(row.output, label).toContain(row.surface === "seat" ? verdict : "fixture exit");
      if ("graceReaps" in row) expect.soft(row.graceReaps, label).toBe(1);
    } else {
      const deadline = row.cell === "sleep" ? 10_000 : row.cell === "unknown" ? overshot : limit;
      expect.soft(row.timedOut, label).toBe(true);
      expect.soft(row.killedAt, label).toBe(deadline);
    }
  }
  expect(progressing).toMatchObject({ timedOut: true, killedAt: 3 * limit });
});
