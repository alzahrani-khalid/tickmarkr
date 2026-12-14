import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { readRunBoard } from "../../src/board/read.js";
import { tickmarkrDir } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { ensureHostIdentity, readHostIdentity } from "../../src/run/host-identity.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const store = vi.hoisted(() => ({ root: "", validDevice: true }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof fs>();
  const parents = new Set(["/", "/private", "/private/var", "/private/var/tmp", "/private/var/db"]);
  return {
    ...real,
    lstatSync(path: string, options?: Parameters<typeof real.lstatSync>[1]) {
      if (!store.root || (!parents.has(path) && !path.startsWith("/private/var/tmp/tickmarkr-"))) {
        return real.lstatSync(path, options);
      }
      const stat = real.lstatSync(join(store.root, path));
      if (parents.has(path)) stat.uid = 0;
      if (path === "/private/var/db" && !store.validDevice) stat.dev++;
      return stat;
    },
  };
});

vi.mock("../../src/run/host-identity.js", async (original) => {
  const actual = await original<typeof import("../../src/run/host-identity.js")>();
  return { ...actual, ensureHostIdentity: vi.fn(), readHostIdentity: vi.fn(actual.readHostIdentity) };
});

const writer = { id: "38a5c211-e387-4607-bdad-1ad7c7e54c8b", name: "same-name" };
const other = { id: "fd968815-d1aa-4d57-9bb1-ce098152ebc4", name: writer.name };
const runId = "run-board-host";
const scratch: string[] = [];
type Capture = { journal: string; lock: string; graph: string };
let first: Capture;
let resumed: Capture;

function temp() {
  const path = fs.mkdtempSync(join(tmpdir(), "tkr-board-host-"));
  scratch.push(path);
  return path;
}

beforeAll(async () => {
  const { repo, fake } = setupRepo([T("T1", { acceptance: [{ oracle: "command", command: "test -f ok.txt" }] })], {
    tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] },
  });
  const root = tickmarkrDir(repo);
  const runDir = join(root, "runs", runId);
  const capture = () => ({
    journal: fs.readFileSync(join(runDir, "journal.jsonl"), "utf8"),
    lock: fs.readFileSync(join(root, "graph.lock"), "utf8"),
    graph: fs.readFileSync(join(runDir, "graph.json"), "utf8"),
  });
  vi.mocked(ensureHostIdentity).mockReturnValue(writer);
  await runDaemon(repo, { adapters: [fake], runId, narrate(row) {
    if (row.event === "run-start") first = capture();
  } });
  vi.mocked(ensureHostIdentity).mockReturnValue(other);
  await runDaemon(repo, { adapters: [fake], runId, resume: true, narrate(row) {
    if (row.event === "run-resume") resumed = capture();
  } });
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(readHostIdentity).mockReset();
  store.root = "";
  store.validDevice = true;
});
afterAll(() => {
  for (const path of scratch) fs.rmSync(path, { recursive: true, force: true });
});

function copy(capture: Capture = first) {
  const cwd = temp();
  fs.mkdirSync(join(cwd, ".git"));
  const root = join(cwd, ".tickmarkr");
  const dir = join(root, "runs", runId);
  fs.mkdirSync(dir, { recursive: true });
  const journal = join(dir, "journal.jsonl");
  const lock = join(root, "graph.lock");
  fs.writeFileSync(journal, capture.journal);
  fs.writeFileSync(lock, capture.lock);
  fs.writeFileSync(join(dir, "graph.json"), capture.graph);
  return {
    root, journal, lock,
    read(now = Date.now() / 1000) {
      const result = readRunBoard(cwd, [], [], now);
      if ("empty" in result) throw new Error(result.empty);
      return result;
    },
  };
}

function signalError(code: string) {
  return Object.assign(new Error(code), { code });
}

test("the production board reader never probes a foreign PID even when both hostnames are equal", () => {
  const run = copy();
  vi.mocked(readHostIdentity).mockReturnValue(other);
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  expect(run.read()).toMatchObject({ alive: null, host: { name: writer.name, relation: "foreign", boundSec: 600 } });
  expect(run.read()).not.toHaveProperty("halted");
  fs.rmSync(run.lock);
  expect(run.read()).toMatchObject({ alive: null, host: { relation: "foreign" } });
  fs.writeFileSync(run.lock, first.lock);
  fs.writeFileSync(run.journal, "");
  expect(run.read()).toMatchObject({ alive: null, lastEventEpoch: null, host: { relation: "foreign" } });
  expect(kill).not.toHaveBeenCalled();
});

test("named and nameless liveness cells distinguish a verified empty store as foreign from unverifiable storage as unknown", () => {
  const run = copy();
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const root = temp();
  const uid = process.getuid!();
  fs.mkdirSync(join(root, "private/var/db"), { recursive: true });
  fs.mkdirSync(join(root, "private/var/tmp"), { mode: 0o1777 });
  fs.mkdirSync(join(root, "private/var/tmp", `tickmarkr-${uid}`), { mode: 0o700 });
  store.root = root;
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: "darwin" });
  try {
    for (const validDevice of [true, false]) {
      store.validDevice = validDevice;
      fs.writeFileSync(run.journal, first.journal);
      fs.writeFileSync(run.lock, first.lock);
      expect(run.read()).toMatchObject({
        alive: null, host: { name: writer.name, relation: validDevice ? "foreign" : "unknown", boundSec: 600 },
      });
      const lock = JSON.parse(first.lock);
      fs.writeFileSync(run.journal, "");
      fs.writeFileSync(run.lock, JSON.stringify({ ...lock, host: { id: writer.id } }));
      const nameless = run.read();
      expect(nameless.alive).toBeNull();
      expect(nameless).not.toHaveProperty("host");
      expect(nameless).not.toHaveProperty("halted");
    }
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
  expect(kill).not.toHaveBeenCalled();
});

test("only local death permits a halt and copied hostless state stays unknown without probes at every age", () => {
  const run = copy();
  vi.mocked(readHostIdentity).mockReturnValue(writer);
  const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw signalError("ESRCH"); });
  const dead = run.read();
  expect(dead).toMatchObject({ alive: false, halted: { at: dead.lastEventEpoch, cause: "unrecorded" } });
  expect(kill.mock.calls).toEqual([[process.pid, 0]]);
  fs.rmSync(run.lock);
  expect(run.read()).toMatchObject({ alive: false, halted: dead.halted });
  const start = JSON.parse(first.journal.trim().split("\n").at(-1)!);
  delete start.data.host;
  delete start.data.engagementId;
  fs.writeFileSync(run.journal, JSON.stringify(start) + "\n");
  for (const lock of [false, true]) {
    if (lock) fs.writeFileSync(run.lock, JSON.stringify({ runId, pid: process.pid, startedAt: 0 }));
    for (const occupied of [false, true]) {
      kill.mockClear();
      if (occupied) kill.mockReturnValue(true);
      else kill.mockImplementation(() => { throw signalError("ESRCH"); });
      for (const age of [10, 121, 86400]) {
        const legacy = run.read(Date.parse(start.ts) / 1000 + age);
        expect(legacy.alive).toBeNull();
        expect(legacy).not.toHaveProperty("halted");
        expect(legacy).not.toHaveProperty("host");
      }
      expect(kill).not.toHaveBeenCalled();
    }
  }
});

test("an earlier host beat or a previous host clock one hour ahead cannot shorten the bound or hide a quiet engagement after a resume on another host", () => {
  const run = copy(resumed);
  vi.mocked(readHostIdentity).mockReturnValue(writer);
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const rows = resumed.journal.trim().split("\n").map((line) => JSON.parse(line));
  const start = rows.find((row) => row.event === "run-start");
  const resume = rows.at(-1);
  const at = Date.parse(resume.ts) / 1000;
  const earlierBeat = { event: "daemon-beat", ts: new Date((at + 3600) * 1000).toISOString(),
    data: { engagementId: start.data.engagementId, pid: start.data.pid } };
  rows.splice(rows.indexOf(start) + 1, 0, earlierBeat);
  const writeRows = () => fs.writeFileSync(run.journal, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  writeRows();
  expect(run.read(at + 601)).toMatchObject({ lastEventEpoch: at, host: { relation: "foreign", boundSec: 600 } });
  rows.push(earlierBeat);
  writeRows();
  expect(run.read(at + 601)).toMatchObject({ lastEventEpoch: at, host: { boundSec: 600 } });

  const testStart = { event: "phase-start", taskId: "T1", ts: new Date((at + 5) * 1000).toISOString(),
    data: { phase: "gate:test", index: 0 } };
  rows.push(testStart);
  writeRows();
  const history = join(run.root, "runs", "run-history", "journal.jsonl");
  fs.mkdirSync(dirname(history), { recursive: true });
  const historyRow = (durationMs: number) => JSON.stringify({
    event: "gate-result", ts: resume.ts, data: { gate: "test", pass: true, durationMs },
  }) + "\n";
  expect(run.read(at + 601)).toMatchObject({ lastEventEpoch: at + 5, host: { boundSec: 600 } });
  fs.writeFileSync(history, historyRow(-1));
  fs.utimesSync(history, at - 10, at - 10);
  expect(run.read(at + 601)).toMatchObject({ host: { boundSec: 600 } });
  fs.writeFileSync(history, historyRow(200_000));
  fs.utimesSync(history, at - 10, at - 10);
  expect(run.read(at + 601)).toMatchObject({ host: { boundSec: 300 } });

  const beat = { ...earlierBeat, ts: new Date((at + 10) * 1000).toISOString(),
    data: { engagementId: resume.data.engagementId, pid: resume.data.pid } };
  fs.appendFileSync(run.journal, JSON.stringify(beat));
  expect(run.read(at + 601)).toMatchObject({ lastEventEpoch: at + 5, host: { boundSec: 300 } });
  fs.appendFileSync(run.journal, "\n");
  expect(run.read(at + 601)).toMatchObject({ lastEventEpoch: at + 10, host: { boundSec: 180 } });
  expect(kill).not.toHaveBeenCalled();
});

test("a lock and lifecycle row written by the production daemon acquire read back local and live under the same identity and foreign under another", () => {
  const run = copy();
  vi.mocked(readHostIdentity).mockReturnValue(writer);
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  expect(run.read()).toMatchObject({ alive: true, pid: process.pid });
  expect(kill.mock.calls).toEqual([[process.pid, 0]]);
  fs.writeFileSync(run.journal, "");
  expect(run.read()).toMatchObject({ alive: true, pid: process.pid });
  fs.writeFileSync(run.journal, first.journal);
  fs.rmSync(run.lock);
  kill.mockImplementation(() => { throw signalError("EPERM"); });
  expect(run.read()).toMatchObject({ alive: true, pid: process.pid });
  kill.mockImplementation(() => { throw signalError("EIO"); });
  const uncertain = run.read();
  expect(uncertain).toMatchObject({ alive: null, host: { relation: "unknown" } });
  expect(uncertain).not.toHaveProperty("halted");
  kill.mockClear();
  fs.mkdirSync(run.lock);
  expect(run.read()).toMatchObject({ alive: null, host: { relation: "unknown" } });
  fs.rmdirSync(run.lock);
  const lock = JSON.parse(first.lock);
  for (const patch of [{ pid: 0 }, { pid: process.pid + 1 }, { engagementId: "another" },
    { host: other }, { host: { ...writer, id: "invalid" } }, { runId: "run-another" }]) {
    fs.writeFileSync(run.lock, JSON.stringify({ ...lock, ...patch }));
    expect(run.read()).toMatchObject({ alive: null, host: { relation: "unknown" } });
  }
  fs.writeFileSync(run.lock, first.lock);
  vi.mocked(readHostIdentity).mockReturnValue(other);
  expect(run.read()).toMatchObject({ alive: null, host: { relation: "foreign" } });
  expect(kill).not.toHaveBeenCalled();
});
