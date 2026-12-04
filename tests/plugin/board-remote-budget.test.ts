import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { expect, test } from "vitest";
import { BOUNDS, budget } from "../../hooks/board/budget.js";
import type { RunSnapshot } from "../../hooks/board/state.js";

type Element = { type: unknown; props: Record<string, unknown> };
type Handler = ($: unknown, event: unknown, next: (event: unknown) => unknown) => Promise<unknown>;

// Run the shipped register with its own JSX import and the host atom and element APIs supplied in memory.
function registerHost() {
  const entry = fileURLToPath(new URL("../../hooks/board/register.tsx", import.meta.url));
  const code = buildSync({
    entryPoints: [entry], write: false, bundle: true, format: "cjs", jsx: "automatic",
    jsxImportSource: "claude-code", external: ["claude-code", "claude-code/jsx-runtime"],
  }).outputFiles[0]!.text;
  let state: unknown;
  const element = (type: unknown, props: Record<string, unknown>): Element => ({ type, props });
  const modules: Record<string, unknown> = {
    "claude-code": {
      atom: (_id: unknown, initial: unknown) => { state = initial; return {}; },
      read: async () => state,
      update: async (_host: unknown, _atom: unknown, write: (current: unknown) => unknown) => { state = write(state); },
    },
    "claude-code/jsx-runtime": { jsx: element, jsxs: element },
  };
  const module = { exports: {} as { register: (on: (event: string, ...args: unknown[]) => void) => void } };
  new Function("require", "module", "exports", code)((id: string) => modules[id], module, module.exports);

  const handlers = new Map<string, Handler>();
  module.exports.register((event, ...args) => handlers.set(event, args.at(-1) as Handler));
  let answer: RunSnapshot;
  const $ = {
    session: { cwd: async () => "/work/repo" },
    process: { run: async () => ({ exitCode: 0, stdout: JSON.stringify(answer) }) },
    ui: { open: async () => ({ isPlaced: true }), status: () => {}, resolve: () => ({ Text: "Text", Client: "Client" }) },
    clock: { every: () => ({ cancel: () => {} }) },
  };
  const fire = (event: string, data: unknown = {}) => handlers.get(event)!($, data, e => e);
  return {
    read: async (snapshot: RunSnapshot) => {
      answer = snapshot;
      await fire("command.run");
    },
    render: (surface: string) => fire("ui.render", { surface, component: "Pane", requestId: "tickmarkr-board" }),
    end: () => fire("session.end"),
  };
}

test("test: a remote answer still over the board budget after shedding draws the fixed too large error through the production register", async () => {
  const local: RunSnapshot = JSON.parse(readFileSync(new URL("../fixtures/board/run-2493-snapshot.json", import.meta.url), "utf8"));
  const oversized: RunSnapshot = {
    ...local, from: "remote",
    needsYou: local.needsYou.map(need => ({ ...need, cmd: "x".repeat(BOUNDS.props) })),
  };
  const lastLevel = budget({ snap: oversized, error: null });
  expect(lastLevel).toMatchObject({ level: 3, fits: false });

  const host = registerHost();
  await host.read(oversized);
  for (const surface of ["terminal", "desktop", "web"]) {
    expect(await host.render(surface)).toEqual({
      type: "Text", props: { color: "subtle", children: "the remote board answer is too large to draw" },
    });
  }

  await host.read({ ...oversized, from: "local" });
  expect(await host.render("terminal")).toMatchObject({
    type: "Client", props: { props: { snap: { from: "local" }, more: lastLevel.props.more } },
  });
  await host.read({ ...local, from: "remote" });
  expect(await host.render("terminal")).toMatchObject({
    type: "Client", props: { props: { snap: { from: "remote" } } },
  });
  await host.end();
});
