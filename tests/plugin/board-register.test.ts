import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildSync } from "esbuild";
import { expect, test } from "vitest";
import { boardController, boardStatusLine, shown, type BoardDeps } from "../../hooks/board/model.js";
import type { BoardState, RunSnapshot } from "../../hooks/board/state.js";

const GOLDENS = JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures/board/goldens.json"), "utf8")) as {
  io: { expected: Record<string, unknown> }[];
};
const SNAPSHOT = { ...GOLDENS.io[0]!.expected, version: 1, readAt: "10:00:00", spec: null } as unknown as RunSnapshot;
SNAPSHOT.ended = null;
type Ran = Awaited<ReturnType<BoardDeps["run"]>>;
const okWire = (snapshot = SNAPSHOT): Ran => ({ exitCode: 0, stdout: JSON.stringify(snapshot) });
const OK = okWire();

const flush = () => new Promise<void>(done => setImmediate(done));

const compiled = buildSync({
  entryPoints: [resolve(import.meta.dirname, "../../hooks/board/register.tsx")],
  bundle: true, write: false, format: "cjs", jsx: "automatic", jsxImportSource: "claude-code",
  external: ["claude-code"],
}).outputFiles[0]!.text;

function rig({ kind = "dir" } = {}) {
  let published: BoardState;
  const modules: Record<string, unknown> = {
    "claude-code": {
      atom: (_id: unknown, initial: BoardState) => { published = initial; return {}; },
      update: async (_host: unknown, _atom: unknown, write: (previous: BoardState) => BoardState) => {
        published = write(published);
      },
    },
    "claude-code/jsx-runtime": {},
  };
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const module = { exports: {} as { register: (on: unknown) => void } };
  new Function("require", "module", "exports", compiled)((id: string) => modules[id], module, module.exports);
  module.exports.register((event: string, ...args: unknown[]) => {
    handlers.set(event, args.at(-1) as (...args: unknown[]) => Promise<unknown>);
  });

  const world = {
    cwd: "/work/repo",
    cwdCalls: 0,
    paneOpen: false,
    answer: okWire as () => Ran,
    reads: [] as string[],
    commands: [] as Record<string, unknown>[],
    stats: [] as string[],
    runs: [] as { argv: readonly string[]; opts: { cwd: string; timeoutMs: number } }[],
    opens: [] as Record<string, unknown>[],
    statuses: [] as (string | undefined)[],
    timers: [] as { ms: number; tick: () => void; cancelled: boolean }[],
  };
  const engine = {
    plugin: { root: "/loaded/tickmarkr" },
    command: { register: async (spec: Record<string, unknown>) => { world.commands.push(spec); } },
    session: { cwd: async () => { world.cwdCalls += 1; return world.cwd; } },
    fs: {
      read: async (path: string) => { world.reads.push(path); return '{"version":"3.1.4"}'; },
      stat: async (path: string) => {
        world.stats.push(path);
        if (kind === "reject") throw new Error("stat refused");
        return { kind };
      },
    },
    process: { run: async (argv: readonly string[], opts: { cwd: string; timeoutMs: number }) => {
      world.runs.push({ argv, opts });
      return world.answer();
    } },
    ui: {
      open: async (spec: Record<string, unknown>) => { world.opens.push(spec); world.paneOpen = true; },
      status: (text: string | undefined) => { world.statuses.push(text); },
    },
    clock: { every: (ms: number, tick: () => void) => {
      const timer = { ms, tick, cancelled: false };
      world.timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    } },
  };
  const fire = (event: string, e: unknown = {}) => handlers.get(event)!(engine, e, () => {});
  return { world, fire, atomValue: () => published };
}

test("a session start has no board effect at all while an unfinished run lies in the folder", async () => {
  for (const isInteractive of [true, false]) {
    for (const kind of ["dir", "file", "reject"]) {
      const w = rig({ kind });
      await w.fire("session.start", { isInteractive });
      await flush();
      expect(w.world.reads).toEqual(["/loaded/tickmarkr/.claude-plugin/plugin.json"]);
      expect(w.world.commands).toEqual([{ name: "tickmarkr-board", description: "Show the tickmarkr run board" }]);
      expect(w.world).toMatchObject({ cwdCalls: 0, stats: [], runs: [], opens: [], statuses: [], timers: [] });
      expect(w.atomValue()).toEqual({ snapshot: null, empty: null, error: null });
    }
  }
});

test("each board command makes a fresh read and leaves exactly one armed timer", async () => {
  const w = rig();
  await w.fire("session.start", { isInteractive: true });
  expect(await w.fire("command.run")).toEqual({ text: "Tickmarkr board opened." });
  expect(w.world.runs).toEqual([{ argv: ["tickmarkr", "board", "--json"], opts: { cwd: "/work/repo", timeoutMs: 20000 } }]);
  expect(w.world.opens).toEqual([{ id: "tickmarkr-board", title: "tickmarkr run" }]);
  expect(w.world.statuses).toEqual([boardStatusLine(shown(SNAPSHOT))]);
  expect(w.world.stats).toEqual([]);
  expect(w.world.timers).toHaveLength(1);
  const timer = w.world.timers[0]!;
  expect(timer).toMatchObject({ ms: 5000, cancelled: false });

  w.world.cwd = "/second";
  await w.fire("command.run");
  expect(w.world.runs.map(run => run.opts.cwd)).toEqual(["/work/repo", "/second"]);
  expect(w.world.opens).toHaveLength(2);
  expect(w.world.timers).toEqual([timer]);
  expect(timer.cancelled).toBe(false);
  expect(w.world.reads).toHaveLength(1);
});

test("after the operator closed the pane no refresh opens it again, not even for a new unfinished run", async () => {
  const w = rig();
  await w.fire("session.start", { isInteractive: true });
  await w.fire("command.run");
  expect(w.world.paneOpen).toBe(true);
  w.world.paneOpen = false;
  for (const runId of [SNAPSHOT.runId, "run-new"]) {
    w.world.answer = () => okWire({ ...SNAPSHOT, runId });
    w.world.timers[0]!.tick();
    await flush();
    expect(w.atomValue()).toMatchObject({ snapshot: { runId, ended: null } });
    expect(w.world.paneOpen).toBe(false);
    expect(w.world.opens).toHaveLength(1);
  }
  expect(w.world.runs).toHaveLength(3);
  await w.fire("command.run");
  expect(w.world.opens).toHaveLength(2);
  expect(w.world.paneOpen).toBe(true);
});

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function host() {
  const fs = { kind: "dir", cwd: "/work/repo/" };
  const checks: string[] = [];
  const runs: { argv: readonly string[]; cwd: string; answer: Deferred<Ran> }[] = [];
  const timers: { ms: number; tick: () => void; cancelled: boolean }[] = [];
  const effects: string[] = [];
  const hold: { publish?: Deferred<void>; check?: Deferred<boolean> } = {};
  const deps: BoardDeps = {
    cwd: async () => fs.cwd,
    isDirectory: async path => {
      checks.push(path);
      // a held check answers once: the next check reads the folder again
      const held = hold.check;
      hold.check = undefined;
      if (held) return held.promise;
      return fs.kind === "dir";
    },
    run: (argv, cwd) => {
      const answer = deferred<Ran>();
      runs.push({ argv, cwd, answer });
      return answer.promise;
    },
    open: async () => { effects.push("open"); },
    status: () => { effects.push("status"); },
    every: (ms, tick) => {
      const timer = { ms, tick, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    publish: async () => {
      effects.push("publish");
      if (hold.publish) await hold.publish.promise;
    },
  };
  return { fs, checks, runs, timers, effects, hold, controller: boardController(deps) };
}

test("automatic refresh reads in the folder it checked even if the session folder moves", async () => {
  const moving = host();
  const command = moving.controller.command();
  await flush();
  moving.runs[0]!.answer.resolve(OK);
  await command;
  const check = deferred<boolean>();
  moving.hold.check = check;
  const timer = moving.timers[0]!;
  timer.tick();
  await flush();
  moving.fs.cwd = "/unrelated";
  check.resolve(true);
  await flush();
  expect(moving.runs.at(-1)!.cwd).toBe("/work/repo/");
  expect(moving.checks.at(-1)).toBe("/work/repo/.tickmarkr");
  moving.runs.at(-1)!.answer.resolve(OK);
  await flush();
  // the next tick checks the folder the session is in now, and that one is not a directory
  moving.fs.kind = "file";
  const reads = moving.runs.length;
  timer.tick();
  await flush();
  expect(moving.checks.at(-1)).toBe("/unrelated/.tickmarkr");
  expect([moving.runs.length, timer.cancelled]).toEqual([reads, true]);
});

test("ending during publication suppresses the remaining status and pane effects", async () => {
  const h = host();
  h.hold.publish = deferred<void>();
  const command = h.controller.command();
  await flush();
  h.runs[0]!.answer.resolve(OK);
  await flush();
  expect(h.effects).toEqual(["publish"]);
  h.controller.end();
  expect(h.timers[0]!.cancelled).toBe(true);
  h.hold.publish.resolve();
  await command;
  expect(h.effects).toEqual(["publish"]);
});
