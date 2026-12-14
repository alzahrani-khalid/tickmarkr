import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement, isValidElement, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import Board, { INK } from "../../hooks/board/board.js";
import { parseBoard, view } from "../../hooks/board/model.js";
import type { RunSnapshot } from "../../hooks/board/state.js";
import { readRunBoard } from "../../src/board/read.js";

const STOP = Date.parse("2030-03-10T04:16:53.813Z") / 1000;
const LATE = STOP + 21 * 3600 + 7 * 60;
const HM = new Date(STOP * 1000).toTimeString().slice(0, 5);
const fixture = join(import.meta.dirname, "../fixtures/board/halted-sigterm");

afterEach(() => vi.useRealTimers());

function snapshot(at: number): RunSnapshot {
  const cwd = mkdtempSync(join(tmpdir(), "tkr-pane-halted-"));
  try {
    mkdirSync(join(cwd, ".git"));
    cpSync(fixture, join(cwd, ".tickmarkr"), { recursive: true });
    const board = readRunBoard(cwd, [], [], at);
    if ("empty" in board) throw new Error(board.empty);
    // Exercise an older reader's wire payload. The copied journal itself has no host identity.
    const stopped = {
      ...board, alive: false,
      halted: { at: STOP, cause: "deliberate", signal: "SIGTERM", line: 8 },
    };
    const state = parseBoard({ exitCode: 0, stdout: JSON.stringify(stopped) });
    if (!state.snapshot?.halted) throw new Error(state.error ?? "expected a halted snapshot");
    return state.snapshot;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

type Props = { children?: ReactNode; color?: string; backgroundColor?: string; bold?: boolean; label?: string; onPress?: () => void };
type Line = { path: string[]; text: string; color?: string; backgroundColor?: string; bold?: boolean };
const elements = {
  Box: (props: Props) => createElement("Box", props),
  Text: (props: Props) => createElement("Text", props),
  Button: (props: Props) => createElement("Button", props),
};

function pane(at: number, columns = 160) {
  vi.useFakeTimers();
  vi.setSystemTime(at * 1000);
  let tick: () => void;
  const picks = new Map<string, () => void>();
  const surface = {
    elements, columns, rows: 80, state: undefined as unknown,
    setState(next: unknown) { surface.state = next; },
    every(ms: number, callback: () => void) { expect(ms).toBe(1000); tick = callback; return () => {}; },
    post: () => {},
  };

  function frame(snap: RunSnapshot): Line[] {
    const lines: Line[] = [];
    function walk(node: ReactNode, path: string[] = []): string {
      if (node == null || typeof node === "boolean") return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(child => walk(child, path)).join("");
      if (!isValidElement<Props>(node)) throw new Error("unexpected board node");
      const next = node.key == null ? path : [...path, String(node.key)];
      if (typeof node.type === "function") return walk((node.type as (props: Props) => ReactNode)(node.props), next);
      const { children, color, backgroundColor, bold, label, onPress } = node.props;
      const text = walk(children, next);
      if (node.type === "Text") lines.push({ path: next, text, color, backgroundColor, bold });
      if (node.type === "Button" && label && onPress) picks.set(label, onPress);
      return text;
    }
    const drawn = view({ snapshot: snap, empty: null, error: null });
    if (!("props" in drawn)) throw new Error(drawn.text);
    walk(Board(drawn.props as never, surface as never) as ReactNode);
    return lines;
  }

  return {
    frame,
    advance(seconds: number) { for (let i = 0; i < seconds; i++) tick(); },
    select(id: string) { picks.get(id)!(); },
  };
}

const atKey = (lines: Line[], key: string) => lines.filter(line => line.path.includes(key));
const words = (lines: Line[]) => lines.map(line => line.text).join("\n");
const has = (lines: Line[], text: string, color?: string) =>
  expect(lines).toContainEqual(expect.objectContaining(color === undefined ? { text } : { text, color }));

test("the halted sigterm snapshot drawn twenty one hours later shows the fourth task STOPPED with its worker phase at twenty seconds and the head reading twenty one hours ago", () => {
  const snap = snapshot(LATE);
  expect(snap.tasks[3]).toMatchObject({ id: "T4", state: "worker" });
  expect(snap.halted).toMatchObject({ at: STOP, cause: "deliberate", signal: "SIGTERM" });
  for (const columns of [160, 60]) {
    const board = pane(LATE, columns);
    const lines = board.frame(snap);
    has(lines, `● DAEMON DOWN · stopped ${HM} · 21h ago`, INK.fail);
    has(atKey(lines, "status-T4"), "STOPPED", INK.fail);
    expect(words(atKey(lines, "card-T4"))).toContain(`stopped ${HM} · was worker a1 20s`);
    expect(atKey(lines, "pill-T4")).toContainEqual(expect.objectContaining({ text: " ■ T4 ", backgroundColor: INK.fail }));
    board.select("T4");
    expect(words(atKey(board.frame(snap), "hist"))).toContain("worker 20s");
  }
});

test("a fresh halted frame shows its head age then after the stale transition reads STALE with the same frozen work counters", () => {
  const snap = snapshot(STOP + 50);
  const board = pane(STOP + 50);
  const fresh = board.frame(snap);
  has(fresh, `● DAEMON DOWN · stopped ${HM} · 0m ago`, INK.fail);
  has(atKey(fresh, "head-2"), "3h 16m elapsed");
  has(atKey(fresh, "card-T4"), " · 20s elapsed");
  expect(words(atKey(fresh, "card-T1"))).toContain("parked 20s");
  board.select("T4");
  const work = (lines: Line[]) => lines.filter(line => !line.path.includes("head") || line.path.includes("head-2"));
  const selected = board.frame(snap);
  board.advance(11);
  const older = board.frame(snap);
  has(older, `● DAEMON DOWN · stopped ${HM} · 1m ago`, INK.fail);
  expect(work(older)).toEqual(work(selected));
  board.advance(18);
  has(board.frame(snap), `● DAEMON DOWN · stopped ${HM} · 1m ago`, INK.fail);
  board.advance(1);
  const stale = board.frame(snap);
  has(stale, `● STALE · read ${snap.readAt}`, INK.warn);
  has(stale, `not refreshed since ${snap.readAt} — /tickmarkr-board reloads it`, INK.warn);
  expect(work(stale)).toEqual(work(selected));

  const { halted, ...resumed } = snap;
  const live = board.frame({ ...resumed, alive: true, atEpoch: halted!.at + 80, readAt: "new read" });
  has(live, "● LIVE", INK.pass);
  has(atKey(live, "status-T4"), "RUNNING", INK.warn);
  has(atKey(live, "card-T4"), " · 1m 40s elapsed");
});

test("the halted warn line names a deliberate exit with or without its signal or no exit cause recorded and offers resume only for a local snapshot", () => {
  const snap = snapshot(LATE);
  const board = pane(LATE);
  const causes = [
    [snap.halted!, "deliberate exit, SIGTERM"],
    [{ ...snap.halted!, signal: null }, "deliberate exit"],
    [{ ...snap.halted!, signal: null, cause: "unrecorded" as const }, "no exit cause recorded"],
  ] as const;
  for (const [halted, why] of causes) {
    for (const from of [undefined, "local", "remote"] as const) {
      const lines = board.frame({ ...snap, halted, from });
      const warnings = atKey(lines, "head").filter(line => line.text.startsWith("daemon stopped at"));
      const resume = from === "remote" ? "; resume it on the remote board source" : `; tickmarkr resume ${snap.runId} continues the run`;
      expect(warnings).toHaveLength(1);
      has(warnings, `daemon stopped at ${HM} (${why}) — work times stop at its last journal event${resume}`, INK.warn);
    }
  }
});

test("under a halted record no seat is active and running gate predictions read pending while completed gate results stay", () => {
  const snap = snapshot(LATE);
  const worker = { ...snap.tasks[3]!, worker: "codex:sol" };
  const gates = {
    ...worker, id: "T5", state: "gates" as const, suiteWaiting: true, judge: "claude-code:opus", reviewer: "codex:sol",
    gates: { build: "pass" as const, test: "fail" as const }, now: "acceptance waits {since} for the suite slot",
  };
  const waiting = { ...worker, id: "T6", state: "waiting" as const, now: "worker done · waiting {since} for awaiting gates" };
  const lines = pane(LATE).frame({ ...snap, tasks: [worker, gates, waiting] });
  for (const [id, roles] of [["T4", ["worker "]], ["T5", ["worker ", " · judge ", " · review "]], ["T6", ["worker "]]] as const) {
    has(atKey(lines, `status-${id}`), "STOPPED", INK.fail);
    const seats = atKey(lines, `seats-${id}`);
    for (const text of roles) expect(seats).toContainEqual(expect.objectContaining({ text, color: "subtle", bold: false }));
  }
  has(atKey(lines, "gate-T5-Build"), "✔", INK.pass);
  has(atKey(lines, "gate-T5-Accept"), "○", "inactive");
  has(atKey(lines, "gate-T5-Review"), "○", "inactive");
  has(atKey(lines, "gate-T5-Test"), "✖", INK.fail);
});

test("under a halted record the time chart reads stopped and the ETA and approval window read daemon down", () => {
  const snap = snapshot(LATE);
  const board = pane(LATE);
  const estimate = { cleanMin: 2, oneRepairMin: 4, criticalPath: ["T4"], stoppedBy: ["T1"] };
  for (const eta of [null, estimate, { ...estimate, cannotFinish: true }]) {
    const lines = board.frame({ ...snap, eta, approvalWindow: { closesAt: STOP + 60, parked: ["T1"] } });
    has(atKey(lines, "time-dur-T4"), "20s · stopped");
    expect(words(atKey(lines, "time"))).not.toContain(" · running");
    has(atKey(lines, "head-2"), "no ETA · daemon down", INK.fail);
    expect(words(lines)).not.toMatch(/ETA \d|cannot finish/);
    has(atKey(lines, "needs"), "approval window — daemon down, nothing closes it until the run resumes");
    expect(words(lines)).not.toContain("approval window clos");
  }
});
