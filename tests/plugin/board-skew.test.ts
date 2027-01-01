import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { createElement, isValidElement, type ReactNode } from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { expect, test, vi } from "vitest";
import Board, { INK } from "../../hooks/board/board.js";
import * as model from "../../hooks/board/model.js";
import { checkBoard as checkPluginBoard } from "../../hooks/board/wire.js";
import { checkBoard as checkCliBoard } from "../../src/board/wire.js";

const SNAP = {
  version: 1 as const, runId: "run-skew", alive: true, pid: 42, elapsedMin: 3, ended: null,
  tasks: [], needsYou: [], approvalWindow: null, eta: null, atEpoch: 0, startEpoch: 0, endEpoch: null,
  readAt: "10:00:00", release: null, spec: null,
};
const wire = (answer: unknown) => ({ exitCode: 0, stdout: JSON.stringify(answer) });
const versioned = (cli: string) => wire({ ...SNAP, cli });
const manifest = (version: string) => JSON.stringify({ version });
const OLDER = "plugin 2.9.0 is older than tickmarkr 2.10.0 — run claude plugin update tickmarkr@tickmarkr, then restart Claude Code";
const NEWER = "plugin 2.10.0 is newer than tickmarkr 2.9.0 — run npm i -g tickmarkr@latest";

const source = readFileSync(new URL("../../hooks/board/register.tsx", import.meta.url), "utf8");
const compiled = transformSync(source, {
  loader: "tsx", format: "cjs", jsx: "automatic", jsxImportSource: "claude-code",
}).code;

type TextProps = { children?: ReactNode; color?: string; wrap?: string };
function textNodes(node: ReactNode, parent?: string): { text: string; color?: string; parent?: string }[] {
  if (Array.isArray(node)) return node.flatMap(child => textNodes(child, parent));
  if (!isValidElement<TextProps>(node)) return [];
  if (node.type === "Text") {
    return [{ text: [node.props.children].flat().join(""), color: node.props.color, parent }];
  }
  const children = typeof node.type === "function"
    ? (node.type as (props: TextProps) => ReactNode)(node.props)
    : node.props.children;
  return textNodes(children, node.key ?? parent);
}

function rig(readManifest: (path: string) => Promise<string>, answer = wire(SNAP)) {
  let state: unknown;
  const require = (id: string) => {
    switch (id) {
      case "claude-code": return {
        atom: (_id: unknown, initial: unknown) => { state = initial; return {}; },
        read: async () => state,
        update: async (_engine: unknown, _atom: unknown, write: (current: unknown) => unknown) => {
          state = write(state);
        },
      };
      case "claude-code/jsx-runtime": return jsxRuntime;
      case "./board": return Board;
      case "./model": return model;
      default: throw new Error(`unexpected require "${id}"`);
    }
  };
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const on = (event: string, ...args: unknown[]) => {
    handlers.set(event, args.at(-1) as (...args: unknown[]) => Promise<unknown>);
  };
  const module = { exports: {} as { register: (on: unknown) => void } };
  new Function("require", "module", "exports", compiled)(require, module, module.exports);
  module.exports.register(on);

  const read = vi.fn(readManifest);
  const run = vi.fn(async () => answer);
  const status = vi.fn();
  const elements = { Box: "Box", Text: (props: TextProps) => createElement("Text", props), Button: "Button" };
  const engine = {
    command: { register: async () => undefined },
    env: { get: async () => undefined },
    session: { cwd: async () => "/work/repo" },
    plugin: { root: "/loaded/tickmarkr/" },
    fs: { read, stat: async () => ({ kind: "dir" }) },
    process: { run },
    clock: { every: () => ({ cancel: () => undefined }) },
    ui: { status, open: async () => ({ isPlaced: true }), resolve: () => elements },
  };
  // Give each event its own engine so reading the command's root can be distinguished from using the start engine.
  const fire = (event: string, payload: unknown = {}, root = engine.plugin.root) =>
    handlers.get(event)!({ ...engine, plugin: { root } }, payload, (e: unknown) => e);
  return {
    fire, read, run, status,
    setAnswer: (next: typeof answer) => { answer = next; },
    draw: async () => textNodes(await fire("ui.render", { surface: "web" }) as ReactNode),
  };
}

const skewLines = async (r: ReturnType<typeof rig>) => (await r.draw()).filter(({ text }) => text.startsWith("plugin "));

test("test: a plugin older than the CLI draws one line with both versions and the plugin update command", async () => {
  const r = rig(async () => manifest("2.9.0"), versioned("2.10.0"));
  await r.fire("command.run");
  expect(await skewLines(r)).toEqual([{ text: OLDER, color: INK.warn, parent: "head" }]);
  expect(r.status.mock.calls).toEqual([[model.boardStatusLine(SNAP)]]);
});

test("test: a plugin newer than the CLI names the npm command and versions without an order name no command", async () => {
  const newer = rig(async () => manifest("2.10.0"), versioned("2.9.0"));
  await newer.fire("command.run");
  expect(await skewLines(newer)).toEqual([{ text: NEWER, color: INK.warn, parent: "head" }]);

  for (const [plugin, cli, text] of [
    ["2.10.0-beta\x1b", "2.9.0\x07", "plugin 2.10.0-beta\\x1b and tickmarkr 2.9.0\\x07 differ"],
    ["2.10.0", "2.9.0+local", "plugin 2.10.0 and tickmarkr 2.9.0+local differ"],
  ]) {
    const unordered = rig(async () => manifest(plugin), versioned(cli));
    await unordered.fire("command.run");
    expect(await skewLines(unordered)).toEqual([{ text, color: INK.warn, parent: "head" }]);
  }
});

test("test: equal versions or an unreadable manifest draw no version line", async () => {
  const cases: [string, () => Promise<string>][] = [
    ["2.10.0", async () => manifest("2.10.0")],
    ["2.10.0-beta", async () => manifest("2.10.0-beta")],
    ["2.10.0", async () => "{}"],
    ["2.10.0", async () => "{bad json"],
    ["2.10.0", async () => { throw new Error("missing or unreadable"); }],
  ];
  for (const [cli, read] of cases) {
    const r = rig(read, versioned(cli));
    await r.fire("command.run");
    await r.fire("command.run");
    expect(r.read).toHaveBeenCalledTimes(1);
    expect(await skewLines(r)).toEqual([]);
    expect((await r.draw()).map(line => line.text)).toContain("0 of 0 merged");
  }

  const r = rig(async () => manifest("2.9.0"), versioned("2.10.0"));
  await r.fire("command.run");
  expect(await skewLines(r)).toHaveLength(1);
  for (const answer of [wire({ version: 1, empty: "no runs" }), { exitCode: 1, stdout: "" }]) {
    r.setAnswer(answer);
    await r.fire("command.run");
    expect(await skewLines(r)).toEqual([]);
  }
});

test("test: the wire stays at version 1 and a snapshot without the version field draws no version line and no error", async () => {
  for (const check of [checkCliBoard, checkPluginBoard]) {
    const valid = { ok: true, kind: "snapshot", recency: "absent" };
    expect(check(SNAP)).toEqual(valid);
    expect(check({ ...SNAP, cli: "2.10.0-beta" })).toEqual(valid);
    for (const cli of ["", " \t\n", 2, null]) {
      expect(check({ ...SNAP, cli })).toEqual({ ok: false, code: "snapshot-field", field: "cli" });
    }
    expect(check({ ...SNAP, version: 2 })).toEqual({ ok: false, code: "version" });
    expect(check({ version: 1, empty: "no runs", cli: "2.10.0" })).toEqual({ ok: false, code: "empty-shape" });
  }

  const r = rig(async () => manifest("2.9.0"));
  await r.fire("command.run");
  expect(await skewLines(r)).toEqual([]);
  expect((await r.draw()).map(line => line.text)).toContain("0 of 0 merged");
  expect(model.parseBoard(wire(SNAP))).toEqual({ snapshot: SNAP, empty: null, error: null });
});

test("test: the production register reads the version once from the loaded plugin folder and never delays the first board read", async () => {
  const pending = Promise.withResolvers<string>();
  let onDisk = pending.promise;
  const r = rig(() => onDisk, versioned("2.10.0"));

  await r.fire("session.start", { isInteractive: true });
  expect(r.run).not.toHaveBeenCalled();
  await r.fire("command.run");
  expect(r.run).toHaveBeenCalledTimes(1);
  expect(r.run).toHaveBeenCalledWith(["tickmarkr", "board", "--json"], { cwd: "/work/repo", timeoutMs: 20000 });
  expect(r.read.mock.calls).toEqual([["/loaded/tickmarkr/.claude-plugin/plugin.json"]]);
  expect(await skewLines(r)).toEqual([]);

  pending.resolve(manifest("2.9.0"));
  await vi.waitFor(async () => expect(await skewLines(r)).toEqual([{ text: OLDER, color: INK.warn, parent: "head" }]));
  onDisk = Promise.resolve(manifest("2.10.0"));
  await r.fire("command.run", {}, "/other/engine");
  expect(r.read).toHaveBeenCalledTimes(1);
  expect((await skewLines(r)).map(line => line.text)).toEqual([OLDER]);

  await r.fire("session.end");
  await r.fire("command.run", {}, "/updated/plugin");
  expect(r.read.mock.calls).toEqual([
    ["/loaded/tickmarkr/.claude-plugin/plugin.json"],
    ["/updated/plugin/.claude-plugin/plugin.json"],
  ]);
  expect(await skewLines(r)).toEqual([]);
});
