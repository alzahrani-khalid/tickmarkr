import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { expect, test } from "vitest";
import type { BoardState, RunSnapshot } from "../../hooks/board/state.js";

type Element = { type: unknown; props: { children?: unknown } };

test("test: the production register with a remote board source records the host argv and draws a halted remote run then an error board for a refusal", async () => {
  const compiled = buildSync({
    entryPoints: [fileURLToPath(new URL("../../hooks/board/register.tsx", import.meta.url))],
    bundle: true,
    write: false,
    format: "cjs",
    jsx: "automatic",
    jsxImportSource: "claude-code",
    external: ["claude-code"],
  }).outputFiles[0]!.text;

  let published: BoardState;
  const element = (type: unknown, props: Element["props"]): Element => ({ type, props });
  const modules: Record<string, unknown> = {
    "claude-code": {
      atom: (_id: unknown, initial: BoardState) => { published = initial; return {}; },
      read: async () => published,
      update: async (_host: unknown, _atom: unknown, write: (previous: BoardState) => BoardState) => {
        published = write(published);
      },
    },
    "claude-code/jsx-runtime": { jsx: element, jsxs: element, Fragment: "Fragment" },
  };
  const module = { exports: {} as { register: (on: unknown, options: unknown) => void } };
  const require = (id: string) => {
    if (!Object.hasOwn(modules, id)) throw new Error(`unexpected module ${id}`);
    return modules[id];
  };
  new Function("require", "module", "exports", compiled)(require, module, module.exports);

  const at = Date.parse("2026-11-02T10:00:00Z") / 1000;
  const snapshot: RunSnapshot = {
    version: 1, runId: "run-remote", from: "remote", alive: false, pid: 4242, elapsedMin: 3, ended: null,
    tasks: [], needsYou: [], approvalWindow: null, eta: null, atEpoch: at, startEpoch: at - 180,
    endEpoch: null, readAt: "10:00:00", release: null, spec: null, lastEventEpoch: at,
    halted: { at, cause: "deliberate", signal: "SIGTERM", line: 7 },
  };
  const refusal = "remote board source: exited 7";
  let answer = { exitCode: 0, stdout: `${JSON.stringify(snapshot)}\n`, stderr: "" };
  const runs: { argv: readonly string[]; options: { cwd: string; timeoutMs: number } }[] = [];
  const elements = {
    Box: (props: Element["props"]) => element("Box", props),
    Text: (props: Element["props"]) => element("Text", props),
    Button: (props: Element["props"]) => element("Button", props),
  };
  const host = {
    session: { cwd: async () => "/work/repo" },
    process: { run: async (argv: readonly string[], options: { cwd: string; timeoutMs: number }) => {
      runs.push({ argv, options });
      return answer;
    } },
    ui: {
      open: async () => ({ isPlaced: true }),
      status: () => {},
      resolve: () => elements,
    },
    clock: { every: () => ({ cancel: () => {} }) },
  };

  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const on = (event: string, ...args: unknown[]) => {
    handlers.set(event, args.at(-1) as (...args: unknown[]) => Promise<unknown>);
  };
  const command = "ssh <host> 'cd <repo> && tickmarkr board --json --root state,a'";
  module.exports.register(on, { stateRoots: "/state", releaseRoots: "/release", remoteBoard: `  ${command}  ` });
  const open = () => handlers.get("command.run")!(host);
  const render = () => handlers.get("ui.render")!(host, {
    surface: "web", component: "Pane", requestId: "tickmarkr-board",
  });

  await open();
  expect(published!).toEqual({ snapshot, empty: null, error: null });
  const drawn = JSON.stringify(await render());
  expect(drawn).toContain("read from the remote board source");
  expect(drawn).toMatch(/daemon stopped at .*\(deliberate exit, SIGTERM\)/);
  expect(drawn).toContain("resume it on the remote board source");

  answer = { exitCode: 1, stdout: "", stderr: `${refusal}\n` };
  await open();
  expect(published!).toEqual({ snapshot: null, empty: null, error: refusal });
  expect(await render()).toEqual({ type: elements.Text, props: { color: "subtle", children: refusal } });
  const invocation = {
    argv: ["tickmarkr", "board", "--json", "--root", "/state", "--release", "/release", `--remote=${command}`],
    options: { cwd: "/work/repo", timeoutMs: 20000 },
  };
  expect(runs).toEqual([invocation, invocation]);
});
