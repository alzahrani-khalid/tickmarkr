import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { reapOwnedProcessGroup, workerReapHost, type ReapProcess, type WorkerReapOwnership } from "../../src/run/stall.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

// v2.58.0, row 651: a computer that is too busy to answer in time gets asked again, before the task waits for a person.
const GROUP = 90_000_001, CHILD = 90_000_002, LATER = 90_000_003;
const FIRST = 4, BOTH = 24; // steps of half a second, in which it watches: 2 seconds, and 10 more
afterEach(() => { vi.restoreAllMocks(); });

/** A worker's group and a child of it that has left the group. `during` changes what the computer answers, with the number of pauses until then. */
function computer(during: { unlisted?: (pauses: number) => boolean; unreadable?: (pauses: number) => boolean; unended?: (pauses: number) => boolean; child?: (pauses: number) => string | null; step?: (pauses: number, rows: Map<number, ReapProcess>) => void;
  listed?: (times: number, rows: Map<number, ReapProcess>) => void }) {
  const cwd = realpathSync(makeTestTempDir("look-again-")), marker = join(cwd, "T1-a0.sh");
  const row = (pid: number, ppid: number, command: string): ReapProcess => ({ pid, ppid, group: pid, session: "1", identity: `${pid}:then`, command });
  const rows = new Map([[GROUP, row(GROUP, 1, `bash ${marker}`)], [CHILD, row(CHILD, GROUP, "server")]]);
  const pauses: number[] = [], ended: number[] = [];
  let times = 0;
  vi.spyOn(workerReapHost, "pause").mockImplementation(async (ms) => { pauses.push(ms); during.step?.(pauses.length, rows); });
  vi.spyOn(workerReapHost, "snapshot").mockImplementation(async () => { during.listed?.(++times, rows); return during.unlisted?.(pauses.length) ? undefined : [...rows.values()].map((one) => ({ ...one })); });
  vi.spyOn(workerReapHost, "inspect").mockImplementation(async (pid) => pid === CHILD && during.unreadable?.(pauses.length) ? undefined : { cwd });
  vi.spyOn(workerReapHost, "identity").mockImplementation(async (pid) => pid === CHILD && during.child ? during.child(pauses.length) : rows.get(pid)?.identity);
  vi.spyOn(workerReapHost, "kill").mockImplementation((pid) => {
    if (pid === CHILD && during.unended?.(pauses.length)) return;
    ended.push(pid);
    rows.delete(Math.abs(pid));
    for (const one of rows.values()) if (one.ppid === pid) one.ppid = 1; // as the system does it
  });
  return { pauses, ended, rows, row, async reap(signal?: AbortSignal) {
    const ownership: WorkerReapOwnership = { marker, strays: [], excludedGroups: [], excludedWorktrees: [], signal };
    return { survivors: await reapOwnedProcessGroup(GROUP, cwd, ownership), looks: ownership.looks, strays: ownership.strays };
  } };
}

test("a child that could not be read is found again after its parent has ended, and ended too", async () => {
  const busy = computer({ unreadable: (pauses) => pauses < FIRST });
  expect(await busy.reap()).toEqual({ survivors: [], looks: 2, strays: [CHILD] });
  expect([busy.ended, busy.pauses]).toEqual([[-GROUP, CHILD], Array(FIRST).fill(500)]);
});

test("a list of the processes that did not come, and a process that takes its time to end, are looked at again", async () => {
  const unlisted = computer({ unlisted: (pauses) => pauses < 2 });
  expect(await unlisted.reap()).toEqual({ survivors: [], looks: 2, strays: [CHILD] });
  expect(unlisted.pauses).toHaveLength(2); // the list has come, so no more waiting
  vi.restoreAllMocks();
  expect(await computer({ unended: (pauses) => pauses < FIRST }).reap()).toEqual({ survivors: [], looks: 2, strays: [CHILD] });
});

test("what the unread child starts during the pause is the worker's too, also when the child has ended", async () => {
  const busy = computer({ unreadable: () => true, step: (pauses, rows) => {
    if (pauses === 2) rows.set(LATER, { ...rows.get(CHILD)!, pid: LATER, ppid: CHILD, group: LATER, identity: `${LATER}:then` });
    if (pauses === 3) { rows.delete(CHILD); rows.get(LATER)!.ppid = 1; }
  } });
  expect(await busy.reap()).toEqual({ survivors: [], looks: 2, strays: [LATER] });
  expect(busy.ended).toEqual([-GROUP, LATER]);
});

test("what the unread child started while it was read is not left out, also when the child has ended", async () => {
  const busy = computer({ unreadable: () => true, listed: (times, rows) => {
    if (times === 2) rows.set(LATER, { ...rows.get(CHILD)!, pid: LATER, ppid: CHILD, group: LATER, identity: `${LATER}:then` });
    if (times === 3) { rows.delete(CHILD); rows.get(LATER)!.ppid = 1; }
  } });
  expect(await busy.reap()).toEqual({ survivors: [], looks: 2, strays: [LATER] });
  expect(busy.rows.has(LATER)).toBe(false);
});

test("the list that a look had waited for is the one it reads", async () => {
  // The next list shows the child, and the one after that would not say any more whose it is.
  const busy = computer({ unlisted: (pauses) => pauses < 1, listed: (times, rows) => {
    const child = rows.get(CHILD);
    if (times === 3 && child) { rows.delete(GROUP); child.ppid = 1; }
  } });
  expect(await busy.reap()).toEqual({ survivors: [], looks: 2, strays: [CHILD] });
  expect(busy.rows.has(CHILD)).toBe(false);
});

test("the number of the ended group speaks for nobody any more", async () => {
  const theirs = LATER + 1;
  const busy = computer({ unreadable: (pauses) => pauses < FIRST, step: (pauses, rows) => {
    if (pauses === 2) rows.set(theirs, { ...rows.get(CHILD)!, pid: theirs, ppid: 1, group: GROUP, identity: `${theirs}:then` });
  } });
  expect(await busy.reap()).toEqual({ survivors: [], looks: 2, strays: [CHILD] });
  expect(busy.rows.has(theirs)).toBe(true);
});

test("three looks are the end of it, and what stays unread is unknown", async () => {
  const busy = computer({ unreadable: () => true });
  expect(await busy.reap()).toEqual({ survivors: null, looks: 3, strays: [] });
  expect([busy.ended, busy.pauses]).toEqual([[-GROUP], Array(BOTH).fill(500)]);
  vi.restoreAllMocks();
  expect(await computer({ unended: () => true }).reap()).toMatchObject({ survivors: [CHILD], looks: 3 });
});

test("another process with the child's number, and a run that stops, get no further look", async () => {
  const other = computer({ child: () => `${CHILD}:later` });
  expect(await other.reap()).toEqual({ survivors: null, looks: 1, strays: [] });
  expect([other.ended, other.pauses]).toEqual([[-GROUP], []]);
  vi.restoreAllMocks();
  const stopped = computer({ unreadable: () => true });
  expect(await stopped.reap(AbortSignal.abort())).toMatchObject({ survivors: null, looks: 1 });
  expect(stopped.pauses).toEqual([]);
  vi.restoreAllMocks();
  const stop = new AbortController(), later = computer({ unreadable: () => true, step: (pauses) => { if (pauses === 2) stop.abort(); } });
  expect(await later.reap(stop.signal)).toMatchObject({ survivors: null, looks: 1 });
  expect(later.pauses).toHaveLength(2);
  vi.restoreAllMocks();
  const listing = new AbortController(), slow = computer({ unlisted: (pauses) => pauses < 1, listed: (times) => { if (times === 2) listing.abort(); } });
  expect(await slow.reap(listing.signal)).toMatchObject({ survivors: null, looks: 1 });
});

test("the pause ends when the run is stopped", async () => {
  const stop = new AbortController(), began = Date.now();
  setTimeout(() => stop.abort(), 20);
  await workerReapHost.pause(60_000, stop.signal);
  expect(Date.now() - began).toBeLessThan(30_000);
});
