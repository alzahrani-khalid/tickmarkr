import { readFileSync } from "node:fs";
import { createElement, isValidElement, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import Board, { INK } from "../../hooks/board/board.js";
import { boardController, copyTarget, view } from "../../hooks/board/model.js";
import type { RunSnapshot } from "../../hooks/board/state.js";

const local: RunSnapshot = JSON.parse(readFileSync(new URL("../fixtures/board/run-2493-snapshot.json", import.meta.url), "utf8"));
const remote: RunSnapshot = { ...local, from: "remote" };
const SOURCE_LINE = "read from the remote board source";
const flush = () => new Promise<void>(done => setImmediate(done));
afterEach(() => vi.useRealTimers());

type Props = Record<string, unknown> & { children?: ReactNode; label?: string; onPress?: () => void };
type Leaf = { type: string; key: string | null; props: Record<string, unknown>; children: Tree };
type Tree = (Leaf | string)[];
const elements = Object.fromEntries(["Box", "Text", "Button"].map(type => [type, (props: Props) => createElement(type, props)]));

function pane(columns: number, post: (data: { copy: unknown }) => void = () => {}) {
  const buttons = new Map<string, (() => void)[]>();
  const timers: (() => void)[] = [];
  const surface = {
    elements, columns, rows: 80,
    state: undefined as { sel: string | null; ticks: number; unreadSec: number; anchor: number } | undefined,
    setState(next: typeof surface.state) { surface.state = next; },
    every(ms: number, tick: () => void) { expect(ms).toBe(1000); timers.push(tick); return () => {}; },
    post,
  };
  const walk = (node: ReactNode, key: string | null = null): Tree => {
    if (node == null || typeof node === "boolean") return [];
    if (typeof node === "string" || typeof node === "number") return [String(node)];
    if (Array.isArray(node)) return node.flatMap(child => walk(child));
    if (!isValidElement<Props>(node)) throw new Error("unexpected board element");
    const own = node.key ?? key;
    if (typeof node.type === "function") return walk((node.type as (props: Props) => ReactNode)(node.props), own);
    const { children, onPress, ...props } = node.props;
    if (node.type === "Button" && props.label && onPress) {
      buttons.set(props.label, [...(buttons.get(props.label) ?? []), onPress]);
    }
    return [{ type: String(node.type), key: own, props, children: walk(children) }];
  };
  return {
    buttons, timers, surface,
    draw(snapshot: RunSnapshot) {
      buttons.clear();
      const drawn = view({ snapshot, error: null, empty: null });
      if (!("props" in drawn)) throw new Error(drawn.text);
      return walk(Board(drawn.props as never, surface as never) as ReactNode);
    },
  };
}
const nodes = (tree: Tree): Leaf[] => tree.flatMap(node => typeof node === "string" ? [] : [node, ...nodes(node.children)]);
const lines = (tree: Tree): Leaf[] => nodes(tree).filter(node => node.type === "Text");
const words = (tree: Tree) => lines(tree).map(line => line.children.join("")).join("\n");

function host(args: readonly string[] = []) {
  const world = { snapshot: local, cwd: "/work/repo", directory: true };
  const isDirectory = vi.fn(async (_path: string) => world.directory);
  const run = vi.fn(async (_argv: readonly string[], _cwd: string) => ({ exitCode: 0, stdout: JSON.stringify(world.snapshot) }));
  const open = vi.fn(async () => true);
  const publish = vi.fn(async () => {});
  const timers: { ms: number; tick: () => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  const controller = boardController({
    args, cwd: async () => world.cwd, isDirectory, run, open, publish, status: () => {},
    every(ms, tick) {
      const cancel = vi.fn();
      timers.push({ ms, tick, cancel });
      return cancel;
    },
  });
  return {
    world, isDirectory, run, open, publish, timers, controller,
    async tick(snapshot: RunSnapshot) {
      world.snapshot = snapshot;
      timers[0]!.tick();
      await flush();
    },
  };
}

test("test: a whole remote frame offers no Copy control or footer copy prompt or local resume command and copies nothing under an id collision or a stale post", () => {
  const halted: RunSnapshot = {
    ...local, alive: false, halted: { at: local.atEpoch - 60, cause: "deliberate", signal: "SIGTERM" },
  };
  let current = halted;
  const copied: string[] = [];
  const post = ({ copy }: { copy: unknown }) => {
    const target = copyTarget(current, copy);
    if (target !== undefined) copied.push(target);
  };
  for (const columns of [60, 90, 140]) {
    const board = pane(columns, post);
    current = halted;
    const localTree = board.draw(current);
    const stale = board.buttons.get("Copy")!;
    expect(stale).toHaveLength(halted.needsYou.length);
    expect(words(localTree)).toContain("c copy the approve command");
    expect(words(localTree)).toContain(`tickmarkr resume ${halted.runId}`);
    stale.forEach(press => press());
    expect(copied.splice(0)).toEqual(halted.needsYou.map(need => need.cmd));

    current = { ...halted, from: "remote" };
    const remoteTree = board.draw(current);
    expect(board.buttons.has("Copy")).toBe(false);
    expect(words(remoteTree)).not.toContain("c copy the approve command");
    expect(words(remoteTree)).not.toContain("tickmarkr resume");
    expect(lines(remoteTree)).toContainEqual(expect.objectContaining({
      props: expect.objectContaining({ color: INK.warn }),
      children: [expect.stringMatching(/; resume it on the remote board source$/)],
    }));
    for (const { cmd } of current.needsYou) {
      expect(lines(remoteTree).map(line => line.children)).toContainEqual([`${cmd} · on the remote board source`]);
      post({ copy: cmd });
    }
    stale.forEach(press => press());
    expect(copied).toEqual([]);
  }
});

test("test: a source switch either way with an equal run id resets the frame and latches the new identity once", async () => {
  for (const [first, second] of [[local, remote], [remote, local]] as const) {
    const h = host(["--remote=board fixture"]);
    h.world.snapshot = first;
    await h.controller.start(true);
    expect(h.open).toHaveBeenCalledTimes(1);
    await h.tick(first);
    expect(h.open).toHaveBeenCalledTimes(1);
    await h.tick(second);
    expect(h.open).toHaveBeenCalledTimes(2);
    await h.tick(second);
    await h.tick(first);
    await h.tick({ ...local, from: "local" });
    expect(h.open).toHaveBeenCalledTimes(2);
    h.controller.end();
  }

  vi.useFakeTimers();
  const board = pane(140);
  vi.setSystemTime(10_000);
  board.draw(local);
  for (const [other, at] of [[remote, 20], [local, 30]] as const) {
    board.buttons.get("T1")![0]!();
    board.timers[0]!();
    expect(board.surface.state).toMatchObject({ sel: "T1", ticks: 1, unreadSec: 1, anchor: at - 10 });
    vi.setSystemTime(at * 1000);
    board.draw(other);
    expect(board.surface.state).toMatchObject({ sel: null, ticks: 0, unreadSec: 0, anchor: at });
  }
  expect(board.timers).toHaveLength(1);
});

test("test: with a remote configured a manual open keeps polling without local state while session start without local state never autoloads", async () => {
  const args = ["--release", "/elsewhere", "--remote=board fixture"];
  const h = host(args);
  h.world.directory = false;
  h.world.snapshot = remote;
  await h.controller.start(true);
  expect(h.isDirectory.mock.calls).toEqual([["/work/repo/.tickmarkr"]]);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.open).not.toHaveBeenCalled();
  expect(h.timers).toEqual([]);

  await h.controller.command();
  await h.controller.command();
  expect(h.timers.map(timer => timer.ms)).toEqual([5000]);
  h.world.cwd = "/work/other";
  await h.tick(remote);
  await h.tick(remote);
  expect(h.run.mock.calls).toEqual(["/work/repo", "/work/repo", "/work/other", "/work/other"]
    .map(cwd => [["tickmarkr", "board", "--json", ...args], cwd]));
  expect(h.publish).toHaveBeenCalledTimes(4);
  expect(h.isDirectory).toHaveBeenCalledTimes(1);
  expect(h.open).toHaveBeenCalledTimes(2);
  expect(h.timers[0]!.cancel).not.toHaveBeenCalled();
  h.controller.end();
  expect(h.timers[0]!.cancel).toHaveBeenCalledOnce();
});

test("test: a steady remote snapshot without actions or halt differs from its local twin only by its head line", () => {
  const idle = { ...local, needsYou: [], approvalWindow: null };
  for (const columns of [60, 90, 140]) {
    const localTree = pane(columns).draw(idle);
    const remoteTree = pane(columns).draw({ ...idle, from: "remote" });
    const head = nodes(remoteTree).find(node => node.key === "head")!;
    const source = head.children.find(node => typeof node !== "string" && node.children[0] === SOURCE_LINE);
    expect(source).toMatchObject({ type: "Text", props: { color: "subtle" }, children: [SOURCE_LINE] });
    head.children = head.children.filter(node => node !== source);
    expect(remoteTree).toEqual(localTree);
  }
});
