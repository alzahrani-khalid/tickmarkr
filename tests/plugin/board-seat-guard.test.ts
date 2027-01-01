import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { transformSync } from "esbuild";

const HOOKS = resolve(import.meta.dirname, "../../hooks/board");
type Exports = Record<string, unknown>;

const compile = (file: string): string =>
  transformSync(readFileSync(file, "utf8"), { loader: "tsx", format: "cjs", jsx: "automatic", jsxImportSource: "claude-code" }).code;

const SNAPSHOT = {
  version: 1, runId: "run-x881", alive: true, pid: 4242, elapsedMin: 3, ended: null,
  tasks: [], needsYou: [], approvalWindow: null, eta: null, atEpoch: 0, startEpoch: 0, endEpoch: null,
  readAt: "10:00:00", release: null, spec: null,
};

const flush = async (times = 6): Promise<void> => {
  for (let i = 0; i < times; i += 1) await new Promise<void>(done => setImmediate(done));
};

function rig(cwd: string, env: Record<string, string>) {
  const world = {
    cwdCalls: 0,
    envReads: [] as string[],
    stats: [] as string[],
    runs: [] as { argv: string[]; cwd: string }[],
    opens: [] as Record<string, unknown>[],
    statuses: [] as (string | undefined)[],
    timers: [] as number[],
  };
  const values = new Map<object, unknown>();
  const claudeCode: Exports = {
    atom: (_id: unknown, initial: unknown) => { const a = {}; values.set(a, initial); return a; },
    read: (_$: unknown, a: object) => Promise.resolve(values.get(a)),
    update: (_$: unknown, a: object, write: (current: unknown) => unknown) => { values.set(a, write(values.get(a))); return Promise.resolve(); },
  };
  const element = (type: unknown, props: unknown) => ({ type, props });
  const $ = {
    command: { register: async () => undefined },
    session: { cwd: async () => { world.cwdCalls += 1; return cwd; } },
    env: { get: async (name: string) => { world.envReads.push(name); return env[name]; } },
    fs: { stat: async (path: string) => { world.stats.push(path); return { kind: "dir" }; } },
    process: { run: async (argv: readonly string[], opts: { cwd: string }) => {
      world.runs.push({ argv: [...argv], cwd: opts.cwd });
      return { exitCode: 0, stdout: JSON.stringify(SNAPSHOT), stderr: "" };
    } },
    ui: {
      open: async (spec: Record<string, unknown>) => { world.opens.push(spec); return { isPlaced: true }; },
      status: (text: string | undefined) => { world.statuses.push(text); },
      copy: async () => undefined,
    },
    clock: { every: (ms: number) => { world.timers.push(ms); return { cancel: () => undefined }; } },
  };

  const loaded = new Map<string, Exports>();
  const require = (id: string): Exports => {
    if (id === "claude-code") return claudeCode;
    if (id === "claude-code/jsx-runtime") return { jsx: element, jsxs: element, Fragment: "Fragment" };
    if (id.startsWith(".")) {
      const base = resolve(HOOKS, id);
      const file = existsSync(`${base}.tsx`) ? `${base}.tsx` : `${base}.ts`;
      const cached = loaded.get(file);
      if (cached) return cached;
      const module = { exports: {} as Exports };
      new Function("require", "module", "exports", compile(file))(require, module, module.exports);
      loaded.set(file, module.exports);
      return module.exports;
    }
    throw new Error(`unexpected require "${id}"`);
  };
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const on = (event: string, ...rest: unknown[]) => {
    handlers.set(event, rest[rest.length - 1] as (...args: unknown[]) => Promise<unknown>);
  };
  (require("./register").register as (on: unknown, options?: unknown) => void)(on, {});
  const fire = (event: string, e: unknown = {}): Promise<unknown> => handlers.get(event)!($, e, (x: unknown) => x);
  const start = async (isInteractive = true): Promise<void> => { await fire("session.start", { isInteractive }); await flush(); };
  return { world, fire, start };
}

const OPERATOR = "/work/repo";
const WORKTREE = "/work/repo/.tickmarkr/worktrees.noindex/tickmarkr-run-20261108-000000-0000000000000001--T3";

test("in a tickmarkr seat and in a task worktree the board opens by the command alone", async () => {
  for (const [cwd, env] of [[OPERATOR, { TICKMARKR_SEAT: "worker" }], [WORKTREE, {}]] as const) {
    const r = rig(cwd, env);
    await r.start();
    expect(r.world).toEqual({ cwdCalls: 0, envReads: [], stats: [], runs: [], opens: [], statuses: [], timers: [] });
    await r.fire("command.run");
    expect(r.world.runs).toEqual([{ argv: ["tickmarkr", "board", "--json"], cwd }]);
    expect(r.world.opens).toEqual([{ id: "tickmarkr-board", title: "tickmarkr run" }]);
    expect(r.world.statuses[0]).toContain("tkr x881 live");
    expect(r.world.timers).toEqual([5000]);
  }
});
