import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

const reader = vi.hoisted(() => ({ empty: false }));
vi.mock("../../src/board/read.js", async (original) => {
  const read = await original<typeof import("../../src/board/read.js")>();
  return { ...read, readerIdentity: () => reader.empty ? { state: "empty" as const } : read.readerIdentity() };
});

import { daemonLiveness, status } from "../../src/cli/commands/status.js";
import { statusSnapshot } from "../../src/cli/commands/status-snapshot.js";
import { wait } from "../../src/cli/commands/wait.js";
import { graphDefinitionHash, saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { ensureHostIdentity } from "../../src/run/host-identity.js";
import { Journal, type JournalEvent } from "../../src/run/journal.js";
import { makeTestTempDir, T } from "../helpers/tmprepo.js";

ensureHostIdentity(); // a reader with no identity file calls no host foreign
// Never a recorded id: a real one is local on the machine it came from.
const FOREIGN = { id: randomUUID(), name: "other-mac.local" };
const engagementId = randomUUID();
const DEAD_PID = 2_147_483_000;
const runId = "run-host";
const start = (data: Record<string, unknown>): JournalEvent => ({ event: "run-start", ts: "2026-12-24T00:00:00.000Z", data });

afterEach(() => { reader.empty = false; vi.restoreAllMocks(); });

function seed(data: Record<string, unknown>, ...rows: JournalEvent[]) {
  const cwd = makeTestTempDir("status-host-");
  const graph = validateGraph({ version: 1, spec: { source: "native", paths: ["spec.md"], hash: "h" }, tasks: [T("T1")] });
  saveGraph(cwd, graph);
  const dir = join(cwd, ".tickmarkr", "runs", runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "journal.jsonl"),
    [start({ graphDefinitionHash: graphDefinitionHash(graph), ...data }), ...rows].map((row) => JSON.stringify(row)).join("\n") + "\n");
  return cwd;
}

test("a run started on another host is unknown whether or not its pid matches a local process, and the pid is never probed", () => {
  const kill = vi.spyOn(process, "kill");
  for (const pid of [process.pid, DEAD_PID]) {
    expect(daemonLiveness([start({ pid, host: FOREIGN, engagementId })])).toMatchObject({
      state: "unknown", pid, host: { relation: "foreign", name: FOREIGN.name } });
  }
  expect(kill).not.toHaveBeenCalled();
});

test("a run whose host identity is missing or unverifiable is unknown, never dead", () => {
  for (const host of [undefined, { id: null, name: "here" }, { id: "not-an-id", name: "here" }]) {
    expect(daemonLiveness([start({ pid: DEAD_PID, host, engagementId })])).toMatchObject({ state: "unknown", pid: DEAD_PID });
  }
  expect(daemonLiveness([start({})])).toEqual({ state: "unknown" });
});

test("a run started on this host still reads alive for a live pid and dead for a stopped one", () => {
  const host = ensureHostIdentity();
  expect(host.id).not.toBeNull();
  expect(daemonLiveness([start({ pid: process.pid, host, engagementId })])).toEqual({ state: "alive", pid: process.pid });
  expect(daemonLiveness([start({ pid: DEAD_PID, host, engagementId })])).toEqual({ state: "dead", pid: DEAD_PID });
});

test("status, status --json and wait agree that a mirrored run is on another host", async () => {
  for (const pid of [process.pid, DEAD_PID]) {
    const cwd = seed({ pid, host: FOREIGN, engagementId });
    const text = await status([runId], cwd);
    expect(text).toContain(`on another host (${FOREIGN.name})`);
    expect(text).not.toMatch(/abandoned|pid \d+ (?:alive|dead)/);
    expect(statusSnapshot(cwd, runId).daemon).toBe("unknown");
    expect(JSON.parse(await status([runId, "--json"], cwd))).toMatchObject({ daemon: "unknown" });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    let clock = 0;
    const result = await wait([runId, "--timeout", "3s", "--json"], cwd, { now: () => clock, sleep: async (ms) => { clock += ms; }, env: {} });
    expect(result.code).toBe(6);
    expect(JSON.parse(result.out)).toMatchObject({ cause: "timeout", snapshot: { daemon: "unknown" } });
    expect(stderr.mock.calls.flat().join("\n")).toContain(FOREIGN.name);
    expect(stderr).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  }
});

test("a finished run on another host reads finished from its own journal", async () => {
  const cwd = seed({ pid: DEAD_PID, host: FOREIGN, engagementId },
    { event: "run-end", ts: "2026-12-24T01:00:00.000Z", data: { done: ["T1"], failed: [], human: [], blocked: [], pending: [] } });
  const text = await status([runId], cwd);
  expect(text).toContain(`daemon pid ${DEAD_PID} finished`);
});

test("a reader that lost its identity file calls a run unverified, not another host's, even after a rename", () => {
  reader.empty = true;
  expect(daemonLiveness([start({ pid: DEAD_PID, host: FOREIGN, engagementId })])).toMatchObject({ state: "unknown", host: { relation: "unknown" } });
});

test("a run with an unverifiable host is called neither active nor abandoned", async () => {
  const text = await status([runId], seed({ pid: DEAD_PID }));
  expect(text).toContain("liveness unknown");
  expect(text).not.toMatch(/abandoned|run run-host active/);
});

test("status --oneline never probes a pid from another host", async () => {
  const cwd = seed({ pid: DEAD_PID, host: FOREIGN, engagementId });
  const kill = vi.spyOn(process, "kill");
  await status([runId, "--oneline"], cwd);
  expect(kill.mock.calls.filter(([pid]) => pid === DEAD_PID)).toEqual([]);
});

test("a resume that died after an earlier finish reads dead, not finished", async () => {
  const host = ensureHostIdentity();
  const cwd = seed({ pid: DEAD_PID, host, engagementId },
    { event: "run-end", ts: "2026-12-24T01:00:00.000Z", data: { done: [], failed: ["T1"], human: [], blocked: [], pending: [] } },
    { event: "run-resume", ts: "2026-12-24T02:00:00.000Z", data: { pid: DEAD_PID, host, engagementId: randomUUID() } });
  expect(await status([runId], cwd)).toContain(`daemon pid ${DEAD_PID} dead`);
});

test("wait warns when an undetectable daemon starts after the wait began, once for each daemon", async () => {
  const cwd = seed({});
  const journal = join(cwd, ".tickmarkr", "runs", runId, "journal.jsonl");
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  let clock = 0;
  const resumed = (pid: number) => appendFileSync(journal, JSON.stringify({ event: "run-resume", ts: "2026-12-24T02:00:00.000Z", data: { pid, host: FOREIGN, engagementId: randomUUID() } }) + "\n");
  await wait([runId, "--timeout", "8s"], cwd, { now: () => clock, env: {}, sleep: async (ms) => {
    clock += ms;
    if (clock === 2000) { expect(stderr).not.toHaveBeenCalled(); resumed(DEAD_PID); }
    if (clock === 5000) { expect(stderr).toHaveBeenCalledTimes(1); resumed(DEAD_PID); } // the same pid and hostname, a new daemon
  } });
  expect(stderr).toHaveBeenCalledTimes(2);
});

test("a superseded run ends a wait that has no timeout, on another host or with its old pid reused here", async () => {
  for (const data of [{ pid: DEAD_PID, host: FOREIGN, engagementId }, { pid: process.pid, host: ensureHostIdentity(), engagementId }]) {
    const cwd = seed(data, { event: "superseded", ts: "2026-12-24T01:00:00.000Z", data: { by: "run-next" } });
    const result = await wait([runId, "--json"], cwd, { env: {}, sleep: async () => { throw new Error("waited on a run that is over"); } });
    expect(result.code).toBe(5);
    expect(JSON.parse(result.out)).toMatchObject({ cause: "superseded", snapshot: {
      daemon: "unknown", lifecycle: "PARTIAL", supersededBy: "run-next", verdict: { green: false },
    } });
    expect(statusSnapshot(cwd, runId)).toMatchObject({ supersededBy: "run-next", daemon: "unknown", lifecycle: "PARTIAL" });
  }
});

test("a run-end row still missing its newline ends no wait; the completed row does, as run-end", async () => {
  const cwd = seed({ pid: DEAD_PID, host: FOREIGN, engagementId });
  const journal = join(cwd, ".tickmarkr", "runs", runId, "journal.jsonl");
  appendFileSync(journal, JSON.stringify({ event: "run-end", ts: "2026-12-24T01:00:00.000Z", data: { done: ["T1"], failed: [], human: [], blocked: [], pending: [] } }));
  vi.spyOn(console, "error").mockImplementation(() => {});
  let ticks = 0;
  const result = await wait([runId, "--json"], cwd, { env: {}, sleep: async () => { if (++ticks === 1) appendFileSync(journal, "\n"); } });
  expect(ticks).toBe(1);
  expect(JSON.parse(result.out)).toMatchObject({ cause: "run-end" });
});

test("a new foreign resume lock masks a dead local journal owner until its matching row arrives", async () => {
  const cwd = seed({ pid: DEAD_PID, host: ensureHostIdentity(), engagementId });
  const lock = { pid: process.pid, host: FOREIGN, engagementId: randomUUID(), runId, startedAt: Date.now() };
  writeFileSync(join(cwd, ".tickmarkr", "graph.lock"), JSON.stringify(lock));
  const kill = vi.spyOn(process, "kill");
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(statusSnapshot(cwd, runId).daemon).toBe("unknown");
  expect(await status([runId], cwd)).not.toMatch(/abandoned|active|pid \d+ dead/);
  const named = await wait([runId, "--timeout", "0s", "--json"], cwd, { env: {} });
  expect(JSON.parse(named.out)).toMatchObject({ cause: "timeout", snapshot: { daemon: "unknown" } });
  expect((await wait(["--timeout", "0s"], cwd, { env: {} })).code).toBe(7);
  expect(kill).not.toHaveBeenCalled();
});

test("another run's lock never hides this run's dead daemon, whichever host holds it", async () => {
  const cwd = seed({ pid: DEAD_PID, host: ensureHostIdentity(), engagementId });
  for (const holder of [{ pid: process.pid, host: ensureHostIdentity(), engagementId: randomUUID() },
    { pid: 7, host: FOREIGN, engagementId: randomUUID() }, { pid: process.pid }]) {
    writeFileSync(join(cwd, ".tickmarkr", "graph.lock"), JSON.stringify({ ...holder, runId: "run-other", startedAt: Date.now() }));
    expect(statusSnapshot(cwd, runId).daemon).toBe("dead");
    const ended = await wait([runId, "--timeout", "0s", "--json"], cwd, { env: {} });
    expect(ended.code).toBe(5);
    expect(JSON.parse(ended.out)).toMatchObject({ cause: "daemon-death", snapshot: { daemon: "dead" } });
  }
});

test("a reused pid cannot hide the successor that took the lock, while a live run holding its own lock is never scanned", async () => {
  const start = { ts: "2026-12-24T01:00:00.000Z", event: "run-start", data: { supersedes: runId } };
  const scan = vi.spyOn(Journal.prototype, "successorFromStarts").mockReturnValue({ runId: "run-other", start });
  const own = { pid: process.pid, host: ensureHostIdentity(), engagementId };
  const cwd = seed(own);
  const lock = join(cwd, ".tickmarkr", "graph.lock");
  writeFileSync(lock, JSON.stringify({ ...own, runId, startedAt: Date.now() }));
  expect(statusSnapshot(cwd, runId).daemon).toBe("alive");
  expect(scan).not.toHaveBeenCalled();
  writeFileSync(lock, JSON.stringify({ ...own, engagementId: randomUUID(), runId: "run-other", startedAt: Date.now() }));
  expect(statusSnapshot(cwd, runId)).toMatchObject({ supersededBy: "run-other" });
  expect(JSON.parse((await wait([runId, "--timeout", "0s", "--json"], cwd, { env: {} })).out)).toMatchObject({ cause: "superseded" });
  const text = await status([runId], cwd);
  expect(text).toContain("superseded by run-other");
  expect(text).not.toContain(`pid ${process.pid} alive`);
  rmSync(lock); // the operator released the crashed successor's lock
  expect(statusSnapshot(cwd, runId)).toMatchObject({ supersededBy: "run-other" });
});

test("a sibling journal that cannot be read never breaks status or wait, and still refuses a resume's successor check", async () => {
  const cwd = seed({ pid: DEAD_PID, host: ensureHostIdentity(), engagementId });
  const sibling = join(cwd, ".tickmarkr", "runs", "run-zz-sibling");
  mkdirSync(sibling, { recursive: true });
  symlinkSync(join(sibling, "elsewhere"), join(sibling, "journal.jsonl"));
  expect(statusSnapshot(cwd, runId).daemon).toBe("dead");
  expect((await wait([runId, "--timeout", "0s"], cwd, { env: {} })).code).toBe(5);
  expect(() => Journal.open(cwd, runId).successor()).toThrow();
});

test("a newer resume without a pid cannot inherit an older daemon's liveness", () => {
  expect(daemonLiveness([start({ pid: DEAD_PID, host: ensureHostIdentity(), engagementId }),
    { ...start({}), event: "run-resume" }])).toEqual({ state: "unknown" });
});
