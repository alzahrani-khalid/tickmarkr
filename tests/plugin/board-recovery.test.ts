import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildSync } from "esbuild";
import { expect, test } from "vitest";
import { POLL_MS, boardController, type BoardDeps } from "../../hooks/board/model.js";
import type { BoardState, RunSnapshot } from "../../hooks/board/state.js";

// Contract C (D-2184): the real boardController over a fake host. A thrown folder check is not the same
// answer as "not a directory", and only the newest read may publish.
const GOLDENS = JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures/board/goldens.json"), "utf8")) as {
  io: { expected: Record<string, unknown> }[];
};
const BASE = { ...GOLDENS.io[0]!.expected, version: 1, readAt: "10:00:00", spec: null } as unknown as RunSnapshot;
type Ran = Awaited<ReturnType<BoardDeps["run"]>>;
type Folder = "dir" | "file" | "rejected";

const snap = (runId: string, readAt: string): RunSnapshot => ({ ...BASE, runId, readAt, alive: true, ended: null });
const ok = (snapshot: RunSnapshot): Ran => ({ exitCode: 0, stdout: `${JSON.stringify(snapshot)}\n`, stderr: "" });
const flush = (): Promise<void> => new Promise(done => setImmediate(done));

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function host(folder: Folder = "dir") {
  const fs: { kind: Folder; cwd: string } = { kind: folder, cwd: "/work/repo/" };
  const runs: { argv: readonly string[]; cwd: string; answer: Deferred<Ran> }[] = [];
  const timers: { ms: number; tick: () => void; cancelled: boolean }[] = [];
  const published: BoardState[] = [];
  const opens: number[] = [];
  let probeGate: Deferred<void> | undefined;
  const deps: BoardDeps = {
    cwd: async () => fs.cwd,
    isDirectory: async () => {
      if (probeGate) await probeGate.promise;
      if (fs.kind === "rejected") throw new Error("EACCES: permission denied");
      return fs.kind === "dir";
    },
    run: (argv, cwd) => {
      const answer = deferred<Ran>();
      runs.push({ argv, cwd, answer });
      return answer.promise;
    },
    open: async () => { opens.push(opens.length); },
    status: () => {},
    every: (ms, tick) => {
      const timer = { ms, tick, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    publish: async state => { published.push(state); },
  };
  const live = () => timers.filter(timer => !timer.cancelled);
  return {
    fs, runs, timers, published, opens, live,
    holdProbe() { probeGate = deferred<void>(); },
    releaseProbe() {
      const gate = probeGate;
      probeGate = undefined;
      gate?.resolve();
    },
    controller: boardController(deps),
  };
}

test("after the command a folder check that throws keeps polling, one that answers not a directory stops it, and a read held for twelve ticks is replaced", async () => {
  const h = host();
  const started = h.controller.command();
  await flush();
  expect(h.runs).toHaveLength(1);
  h.runs[0]!.answer.resolve(ok(snap("run-boot", "10:00:00")));
  await started;
  expect(h.timers.map(timer => timer.ms)).toEqual([POLL_MS]);
  expect(h.live()).toHaveLength(1);
  const first = h.timers[0]!;

  // A thrown folder check reads nothing and leaves the one timer armed. The next healthy tick reads again.
  h.fs.kind = "rejected";
  first.tick();
  await flush();
  first.tick();
  await flush();
  expect(h.runs).toHaveLength(1);
  expect(h.timers).toHaveLength(1);
  expect(h.live()).toEqual([first]);
  h.fs.kind = "dir";
  first.tick();
  await flush();
  expect(h.runs).toHaveLength(2);
  h.runs[1]!.answer.resolve(ok(snap("run-boot", "10:00:05")));
  await flush();
  expect(h.opens).toHaveLength(1);

  // An answer that the path is not a directory stops that same timer and starts no read.
  h.fs.kind = "file";
  first.tick();
  await flush();
  expect(h.runs).toHaveLength(2);
  expect(h.live()).toHaveLength(0);
  expect(first.cancelled).toBe(true);

  // The stopped poll is armed again: exactly one new timer, and a fresh read even with no directory.
  const asked = h.controller.command();
  await flush();
  expect(h.timers).toHaveLength(2);
  expect(h.live()).toHaveLength(1);
  expect(h.live()[0]!.ms).toBe(POLL_MS);
  expect(h.live()[0]).not.toBe(first);
  expect(first.cancelled).toBe(true);
  expect(h.runs).toHaveLength(3);
  h.runs[2]!.answer.resolve(ok(snap("run-command", "10:00:10")));
  await asked;
  expect(h.opens).toHaveLength(2);

  // A second command, while that new timer is armed, keeps it and starts another fresh read.
  const armed = h.live()[0]!;
  const again = h.controller.command();
  await flush();
  expect(h.timers).toHaveLength(2);
  expect(h.live()).toEqual([armed]);
  expect(h.runs).toHaveLength(4);
  h.runs[3]!.answer.resolve(ok(snap("run-command-2", "10:00:15")));
  await again;

  // Hold one read. Eleven further ticks share it; the twelfth starts a fresh read.
  h.fs.kind = "dir";
  armed.tick();
  await flush();
  const stuck = h.runs.length - 1;
  expect(h.runs).toHaveLength(stuck + 1);
  for (let i = 0; i < 11; i += 1) {
    armed.tick();
    await flush();
    expect(h.runs, `tick ${i + 1} shares the read`).toHaveLength(stuck + 1);
  }
  armed.tick();
  await flush();
  expect(h.runs, "the twelfth in-flight tick replaces the read").toHaveLength(stuck + 2);
  expect(h.live()).toEqual([armed]);

  // The command also refuses to share a read that is still in flight, and still leaves exactly one timer.
  const during = h.controller.command();
  await flush();
  expect(h.runs).toHaveLength(stuck + 3);
  expect(h.live()).toEqual([armed]);

  const older = snap("run-older", "10:00:20");
  const newer = snap("run-newer", "10:00:25");
  const newest = snap("run-newest", "10:00:30");
  const before = h.published.length;
  const opensBefore = h.opens.length;
  // The held read and the read that replaced it settle after the command's read has started. Neither publishes or opens.
  h.runs[stuck]!.answer.resolve(ok(older));
  h.runs[stuck + 1]!.answer.resolve(ok(newer));
  await flush();
  expect(h.published.slice(before)).toEqual([]);
  expect(h.opens).toHaveLength(opensBefore);
  h.runs[stuck + 2]!.answer.resolve(ok(newest));
  await during;
  await flush();
  expect(h.published.slice(before).map(state => state.snapshot?.runId)).toEqual(["run-newest"]);
  expect(h.opens).toHaveLength(opensBefore + 1);
});

type Held = ReturnType<typeof host>;

/** An armed poll and one unresolved read. The boot placement has already succeeded, so later opens are new. */
async function armHeldRead(h: Held): Promise<{ timer: Held["timers"][number]; stuck: number }> {
  const started = h.controller.command();
  await flush();
  expect(h.runs).toHaveLength(1);
  h.runs[0]!.answer.resolve(ok(snap("run-boot", "10:00:00")));
  await started;
  expect(h.opens).toHaveLength(1);
  const timer = h.live()[0]!;
  timer.tick();
  await flush();
  expect(h.runs).toHaveLength(2);
  return { timer, stuck: 1 };
}

test("eleven rejected folder checks keep polling without reading and the next eligible tick replaces the read they aged", async () => {
  const h = host();
  const { timer, stuck } = await armHeldRead(h);
  h.fs.kind = "rejected";
  for (let i = 0; i < 11; i += 1) {
    timer.tick();
    await flush();
    expect(h.runs, `rejected tick ${i + 1} reads nothing`).toHaveLength(stuck + 1);
    expect(h.live(), `rejected tick ${i + 1} keeps the poll`).toEqual([timer]);
  }
  h.fs.kind = "dir";
  timer.tick();
  await flush();
  expect(h.runs, "eleven rejected ticks plus one eligible tick replace the 60s read").toHaveLength(stuck + 2);
  expect(h.live()).toEqual([timer]);
});

test("twelve folder checks held across a command settle without replacing that command read or publishing the read they aged", async () => {
  const h = host();
  const { timer, stuck } = await armHeldRead(h);
  h.holdProbe();
  for (let i = 0; i < 12; i += 1) timer.tick();
  await flush();
  expect(h.runs, "held checks have not read yet").toHaveLength(stuck + 1);

  const during = h.controller.command();
  await flush();
  expect(h.runs).toHaveLength(stuck + 2);
  expect(h.live()).toEqual([timer]);
  const commandRead = stuck + 1;

  h.releaseProbe();
  await flush();
  expect(h.runs, "probes that resolve after the command do not replace its read").toHaveLength(stuck + 2);

  const before = h.published.length;
  h.runs[stuck]!.answer.resolve(ok(snap("run-aged", "10:00:20")));
  await flush();
  expect(h.published.slice(before), "the aged read publishes nothing once the command read exists").toEqual([]);
  h.runs[commandRead]!.answer.resolve(ok(snap("run-command", "10:00:30")));
  await during;
  await flush();
  expect(h.published.slice(before).map(state => state.snapshot?.runId)).toEqual(["run-command"]);
  expect(h.runs).toHaveLength(stuck + 2);
});

test("rejected checks age only the read in flight when they began and one later eligible tick replaces it once those ticks reach twelve", async () => {
  for (const rejected of [0, 10, 11, 12]) {
    const h = host();
    const { timer, stuck } = await armHeldRead(h);
    h.fs.kind = "rejected";
    for (let i = 0; i < rejected; i += 1) {
      timer.tick();
      await flush();
    }
    expect(h.runs, `${rejected} rejected checks read nothing`).toHaveLength(stuck + 1);
    expect(timer.cancelled, `${rejected} rejected checks keep polling`).toBe(false);
    h.fs.kind = "dir";
    timer.tick();
    await flush();
    const replaced = rejected + 1 >= 12;
    expect(h.runs, `${rejected} rejected then one eligible`).toHaveLength(stuck + 1 + (replaced ? 1 : 0));
    expect(h.live()).toEqual([timer]);
  }
});

test("a session end cancels the timer, drops a late read, and the next session starts without a read", async () => {
  const compiled = buildSync({
    entryPoints: [resolve(import.meta.dirname, "../../hooks/board/register.tsx")],
    bundle: true, write: false, format: "cjs", jsx: "automatic", jsxImportSource: "claude-code",
    external: ["claude-code"],
  }).outputFiles[0]!.text;
  const effects: string[] = [];
  const modules: Record<string, unknown> = {
    "claude-code": { atom: () => ({}), update: async () => { effects.push("publish"); } },
    "claude-code/jsx-runtime": {},
  };
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const module = { exports: {} as { register: (on: unknown) => void } };
  new Function("require", "module", "exports", compiled)((id: string) => modules[id], module, module.exports);
  module.exports.register((event: string, ...args: unknown[]) => {
    handlers.set(event, args.at(-1) as (...args: unknown[]) => Promise<unknown>);
  });

  const answer = deferred<Ran>();
  let tick!: () => void;
  const engine = {
    plugin: { root: "/loaded" },
    command: { register: async () => { effects.push("register"); } },
    session: { cwd: async () => { effects.push("cwd"); return "/work/repo"; } },
    fs: {
      read: async () => { effects.push("manifest"); return '{"version":"3.1.4"}'; },
      stat: async () => { effects.push("stat"); return { kind: "dir" }; },
    },
    clock: { every: (_ms: number, callback: () => void) => {
      effects.push("arm");
      tick = callback;
      return { cancel: () => { effects.push("cancel"); } };
    } },
    process: { run: () => { effects.push("read"); return answer.promise; } },
    ui: { open: async () => { effects.push("open"); }, status: () => { effects.push("status"); } },
  };
  const fire = (event: string) => handlers.get(event)!(engine, { isInteractive: true }, () => {});
  await fire("session.start");
  const late = fire("command.run");
  await flush();
  expect(effects).toEqual(["manifest", "register", "arm", "cwd", "read"]);
  await fire("session.end");
  expect(effects.splice(0)).toEqual(["manifest", "register", "arm", "cwd", "read", "cancel"]);
  await fire("session.start");
  tick();
  answer.resolve(ok(snap("run-late", "10:00:00")));
  await late;
  await flush();
  expect(effects).toEqual(["manifest", "register"]);
});
