import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement, isValidElement, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import Board, { INK } from "../../hooks/board/board.js";
import { boardStatusLine, parseBoard, view } from "../../hooks/board/model.js";
import type { RunSnapshot } from "../../hooks/board/state.js";
import { readRunBoard } from "../../src/board/read.js";
import { readHostIdentity } from "../../src/run/host-identity.js";

vi.mock("../../src/run/host-identity.js", () => ({ readHostIdentity: vi.fn() }));

const AT = Date.parse("2030-03-10T04:16:40Z") / 1000;
const RUN = "run-board-host";
const HOST = { id: "38a5c211-e387-4607-bdad-1ad7c7e54c8b", name: "worker-mac" };
const LOCAL = { id: "fd968815-d1aa-4d57-9bb1-ce098152ebc4", name: "reader-mac" };
const claim = { runId: RUN, pid: process.pid, engagementId: "leg-1" };
const assignment = { adapter: "codex", model: "sol" };
const hm = (at: number) => new Date(at * 1000).toTimeString().slice(0, 5);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function read(kind: "lock" | "lifecycle" | "unknown" | "local" | "halted" | "ended", now = AT + 10) {
  vi.mocked(readHostIdentity).mockReturnValue(LOCAL);
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    if (kind === "halted") throw Object.assign(new Error("dead"), { code: "ESRCH" });
    return true;
  });
  const cwd = mkdtempSync(join(tmpdir(), "tkr-board-host-pane-"));
  const root = join(cwd, ".tickmarkr");
  const dir = join(root, "runs", RUN);
  const historyDir = join(root, "runs", "run-history");
  const row = (at: number, event: string, data: object, taskId?: string) =>
    JSON.stringify({ ts: new Date(at * 1000).toISOString(), event, data, taskId }) + "\n";
  const owner = kind === "local" || kind === "halted" ? LOCAL : HOST;
  try {
    mkdirSync(join(cwd, ".git"));
    mkdirSync(dir, { recursive: true });
    mkdirSync(historyDir);
    const history = join(historyDir, "journal.jsonl");
    writeFileSync(history, row(AT - 200, "phase-start", { phase: "worker" }, "T1")
      + row(AT - 80, "worker-result", { ok: true }, "T1"));
    utimesSync(history, 1000, 1000);
    const lifecycle = kind === "lock" ? "" : row(AT - 20, "run-start", {
      ...claim, ...(kind === "unknown" ? {} : { host: owner }),
    });
    writeFileSync(join(dir, "journal.jsonl"), lifecycle
      + row(AT - 5, "task-dispatch", { attempt: 0, assignment }, "T1")
      + row(AT, "phase-start", { phase: "worker", assignment }, "T1")
      + (kind === "ended" ? row(AT + 5, "run-end", { runId: RUN, tipVerify: "passed", owedChecks: { known: true } }) : ""));
    writeFileSync(join(dir, "graph.json"), JSON.stringify({ tasks: [{ id: "T1", title: "Build inputs", deps: [] }] }));
    if (kind === "lock") writeFileSync(join(root, "graph.lock"), JSON.stringify({ ...claim, host: owner }));
    const answer = readRunBoard(cwd, [], [], now);
    if ("empty" in answer) throw new Error(answer.empty);
    expect(kill).toHaveBeenCalledTimes(kind === "local" || kind === "halted" ? 1 : 0);
    return answer;
  } finally {
    kill.mockRestore();
    rmSync(cwd, { recursive: true, force: true });
  }
}

function parse(answer: unknown) {
  const state = parseBoard({ exitCode: 0, stdout: JSON.stringify(answer) });
  if (!state.snapshot) throw new Error(state.error ?? "expected a snapshot");
  return state.snapshot;
}

type Props = { children?: ReactNode; color?: string; wrap?: string };
type Line = { text: string; color?: string; wrap?: string };
const elements = {
  Box: (props: Props) => createElement("Box", props),
  Text: (props: Props) => createElement("Text", props),
  Button: (props: Props) => createElement("Button", props),
};

function pane(now: number, snap: RunSnapshot, throughBudget = true) {
  vi.useFakeTimers();
  vi.setSystemTime(now * 1000);
  let tick: (() => void) | undefined;
  const surface = {
    elements, columns: 60, rows: 80, state: undefined as unknown,
    setState(next: unknown) { surface.state = next; },
    every(ms: number, callback: () => void) { expect(ms).toBe(1000); tick = callback; return () => {}; },
    post() {},
  };
  const drawn = throughBudget ? view({ snapshot: snap, empty: null, error: null }) : { props: { snap, error: null } };
  if (!("props" in drawn)) throw new Error(drawn.text);
  expect(drawn.props.snap.host).toEqual(snap.host);
  expect(drawn.props.snap.lastEventEpoch).toBe(snap.lastEventEpoch);

  return {
    advance(seconds: number) { for (let i = 0; i < seconds; i++) tick!(); },
    frame() {
      const lines: Line[] = [];
      function walk(node: ReactNode): string {
        if (node == null || typeof node === "boolean") return "";
        if (typeof node === "string" || typeof node === "number") return String(node);
        if (Array.isArray(node)) return node.map(walk).join("");
        if (!isValidElement<Props>(node)) throw new Error("unexpected board node");
        if (typeof node.type === "function") return walk((node.type as (props: Props) => ReactNode)(node.props));
        const text = walk(node.props.children);
        if (node.type === "Text") lines.push({ text, color: node.props.color, wrap: node.props.wrap });
        return text;
      }
      walk(Board(drawn.props as never, surface as never) as ReactNode);
      return lines;
    },
  };
}

const words = (lines: Line[]) => lines.map(line => line.text).join("\n");
const has = (lines: Line[], text: string, color: string) =>
  expect(lines).toContainEqual(expect.objectContaining({ text, color }));

function work(lines: Line[], elapsed: string, active: string) {
  const text = words(lines);
  expect(text).toContain(` · ${elapsed} elapsed`);
  expect(text).toContain(`worker a1 ${active} on codex:sol`);
  expect(text).toContain(`  worker ${active} ◉`);
  expect(text).toContain("ETA ");
  expect(text).not.toMatch(/STOPPED|daemon down/i);
}

test("test: the production board draws a foreign run as running on its host and advances work clocks without daemon down", () => {
  const snap = parse(read("lifecycle"));
  expect(snap).toMatchObject({ alive: null, host: { relation: "foreign", name: HOST.name, boundSec: 600 } });
  const board = pane(AT + 57, snap);
  const first = board.frame();
  has(first, `● RUNNING ON ${HOST.name} · last event 0m ago (${hm(AT)})`, INK.pass);
  work(first, "15s", "10s");
  expect(words(first)).toContain("\n30s elapsed\n");
  board.advance(7);
  const next = board.frame();
  has(next, `● RUNNING ON ${HOST.name} · last event 1m ago (${hm(AT)})`, INK.pass);
  work(next, "22s", "17s");
  expect(words(next)).toContain("\n37s elapsed\n");
});

test("test: quiet foreign snapshots fit the narrow pane with the configured remote source hint", () => {
  const now = AT + 601;
  const board = pane(now, parse(read("lifecycle", now)));
  const lines = board.frame();
  expect(lines).toContainEqual({
    text: `● ON ${HOST.name} · QUIET 10m · not proven down`, color: INK.warn, wrap: "wrap",
  });
  expect(lines).toContainEqual({
    text: "use the configured remote board source.", color: INK.warn, wrap: "wrap",
  });
  expect(words(lines)).not.toMatch(/--remote|\bssh\b|STOPPED|daemon down/i);
});

test("test: clock-ahead and missing-recency snapshots render their respective time states", () => {
  const future = pane(AT - 2, parse(read("lifecycle", AT - 2)));
  has(future.frame(), `● ON ${HOST.name} · last event ${hm(AT)} · clock ahead`, INK.warn);
  future.advance(2);
  has(future.frame(), `● RUNNING ON ${HOST.name} · last event 0m ago (${hm(AT)})`, INK.pass);

  const noRecency = parse(read("lock"));
  expect(noRecency.lastEventEpoch).toBeNull();
  const { lastEventEpoch: _, ...legacy } = noRecency;
  for (const snap of [noRecency, parse(legacy)]) {
    has(pane(AT + 10, snap).frame(), `● ON ${HOST.name} · last event time unavailable`, INK.warn);
  }
  // The wire parser rejects invalid epochs. The module also handles them on direct draws.
  has(pane(AT + 10, { ...noRecency, lastEventEpoch: Infinity }, false).frame(),
    `● ON ${HOST.name} · last event time unavailable`, INK.warn);
});

test("test: unknown liveness keeps work clocks ticking and a legacy remote payload with null liveness and an unrecorded halt renders unknown", () => {
  const unknown = parse(read("unknown"));
  expect(unknown.alive).toBeNull();
  expect(unknown).not.toHaveProperty("host");
  const noRecency = parse({ ...unknown, lastEventEpoch: null });
  has(pane(AT + 10, noRecency).frame(), "● daemon liveness unknown", INK.warn);
  const halted = read("halted");
  expect(halted.halted?.cause).toBe("unrecorded");
  const legacy = parse({ ...halted, alive: null, from: "remote" });
  for (const snap of [unknown, legacy]) {
    const board = pane(AT + 10, snap);
    const first = board.frame();
    has(first, "● daemon liveness unknown · last event 0m ago", INK.warn);
    work(first, "15s", "10s");
    board.advance(7);
    const next = board.frame();
    work(next, "22s", "17s");
    expect(words(next)).not.toContain("daemon stopped at");
  }
});

test("test: the status line reads on its host or liveness unknown for foreign and unknown runs and never daemon down", () => {
  const foreign = parse(read("lifecycle"));
  const unknown = parse(read("unknown"));
  const halted = parse(read("halted"));
  const ended = parse(read("ended"));
  vi.useFakeTimers();
  vi.setSystemTime((AT + 600) * 1000);
  expect(boardStatusLine(foreign)).toContain(` on ${HOST.name} · `);
  expect(boardStatusLine(parse({ ...foreign, host: { ...foreign.host, relation: "unknown" } })))
    .toContain(` on ${HOST.name} · `);
  vi.setSystemTime((AT + 601) * 1000);
  expect(boardStatusLine(foreign)).toContain(` on ${HOST.name} quiet · `);
  expect(boardStatusLine(unknown)).toContain(" liveness unknown · ");
  expect(boardStatusLine({ ...halted, alive: null })).toContain(" liveness unknown · ");
  expect(boardStatusLine(halted)).toContain(" daemon down · ");
  expect(boardStatusLine(ended)).toContain(" ended · ");
});

test("test: foreign and unknown clocks keep ticking past stale while local stale freezes", () => {
  for (const kind of ["lock", "lifecycle", "unknown", "local", "halted", "ended"] as const) {
    const snap = parse(read(kind));
    const board = pane(AT + 10, snap);
    const first = board.frame();
    if (kind === "local") has(first, "● LIVE", INK.pass);
    if (kind === "halted") has(first, `● DAEMON DOWN · stopped ${hm(AT)} · 0m ago`, INK.fail);
    if (kind === "ended") has(first, `● ENDED · ended ${hm(AT + 5)} · 0m ago`, INK.pass);
    board.advance(30);
    const stale = board.frame();
    has(stale, `● STALE · read ${snap.readAt}`, INK.warn);
    expect(stale.filter(line => line.text.startsWith("● "))).toHaveLength(1);
    board.advance(8);
    const later = board.frame();
    has(later, `● STALE · read ${snap.readAt}`, INK.warn);
    if (kind === "lock" || kind === "lifecycle" || kind === "unknown") {
      work(stale, "45s", "40s");
      work(later, "53s", "48s");
    } else if (kind === "local") {
      work(stale, "15s", "10s");
      expect(later).toEqual(stale);
    } else if (kind === "halted") {
      expect(words(later)).toContain("STOPPED");
      expect(words(later)).toContain("no ETA · daemon down");
    } else {
      expect(words(later)).toContain("no run live");
    }
  }
});
