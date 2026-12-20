import { createElement, isValidElement, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import Board from "../../hooks/board/board.js";
import { boardStatusLine, copyTarget } from "../../hooks/board/model.js";
import type { RunSnapshot } from "../../hooks/board/state.js";

const now = 1_800_000_000;
const cmd = "tickmarkr approve run-aged T1 --park 4@2027-01-01T01:02:03Z";
const old: RunSnapshot = {
  version: 1, runId: "run-aged", spec: null, alive: null, pid: null, elapsedMin: 1, ended: null,
  tasks: [{ id: "T1", title: "Decision", state: "parked", attempt: 0, dispatched: false, budget: 1, launches: 0,
    gates: {}, note: "", deps: [], blocks: [], worker: "", judge: "", reviewer: "", suiteWaiting: false,
    now: "waiting", nowSince: null, history: [], startEpoch: null, endEpoch: null, startedAt: "", endedAt: "", tokens: null }],
  needsYou: [{ task: "T1", kind: "human-gate", reason: "wait", since: now, blocks: [], cmd }],
  approvalWindow: null, eta: null, atEpoch: now, startEpoch: null, endEpoch: null, readAt: "10:00:00", release: null,
  lastEventEpoch: now - 12 * 86400,
};
afterEach(() => vi.restoreAllMocks());

function draw(s: RunSnapshot = old, columns = 148) {
  vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  let tick: () => void;
  const surface = {
    elements: { Box: "Box", Text: (props: object) => createElement("Text", props), Button: "Button" }, columns, rows: 80,
    state: undefined as unknown, setState(v: unknown) { surface.state = v; },
    every(_: number, fn: () => void) { tick = fn; return () => {}; }, post: vi.fn(),
  };
  function frame() {
    const copies: (() => void)[] = [];
    const lines: string[] = [];
    function walk(n: ReactNode): string {
      if (Array.isArray(n)) return n.map(walk).join("");
      if (!isValidElement<{ children: ReactNode; label?: string; onPress(): void }>(n)) return typeof n === "string" ? n : "";
      if (typeof n.type === "function") return walk((n.type as (p: typeof n.props) => ReactNode)(n.props));
      if (n.props.label === "Copy") copies.push(n.props.onPress);
      const text = walk(n.props.children);
      if (n.type === "Text") lines.push(text);
      return text;
    }
    walk(Board({ snap: s, error: null } as never, surface as never) as ReactNode);
    return { lines, banner: lines.find(line => line.startsWith("◍ ")), copies };
  }
  return { frame, post: surface.post, advance(seconds: number) { for (let n = 0; n < seconds; n++) tick(); } };
}

test("the needs you banner of a quiet run that is not known live starts with the age of its last event", () => {
  expect(draw().frame().banner).toBe("◍ last event 12d ago · T1 needs you — the approve command is in its card");
  const narrow = draw({ ...old, lastEventEpoch: now - 7199 }, 34);
  expect(narrow.frame().banner).toMatch(/^◍ last event 1h ago · /);
  narrow.advance(30);
  expect(narrow.frame().lines.join(" ")).toContain("STALE");
  expect(narrow.frame().banner).toMatch(/^◍ last event 2h ago · /);
});

test("the status line of the same run gives the same age after its liveness word", () => {
  const host = { name: "other", relation: "foreign" as const, boundSec: 120 };
  for (const [s, label] of [[old, "liveness unknown"], [{ ...old, alive: false }, "daemon down"],
    [{ ...old, host }, "on other quiet"]] as const) {
    expect(draw(s).frame().banner).toContain("last event 12d ago");
    expect(boardStatusLine(s)).toContain(`${label} · last event 12d ago · 0/1 done`);
  }
  expect(draw({ ...old, host, lastEventEpoch: now - 121 }).frame().banner).toContain("last event 2m ago");
});

test("the closed age table shows no age for a live run or an ended run or an event inside the bound", () => {
  const ended = { done: [], failed: [], human: ["T1"], blocked: [], pending: [], tipVerify: null, owed: null };
  for (const s of [{ ...old, alive: true }, { ...old, ended }, { ...old, lastEventEpoch: now - 600 },
    { ...old, lastEventEpoch: now - 601, host: { name: "other", relation: "unknown" as const, boundSec: 601 } },
    ...[now + 10, now - 500, undefined, null, NaN, -Infinity].map(lastEventEpoch => ({ ...old, lastEventEpoch }))]) {
    expect(draw(s).frame().banner).toMatch(/^◍ T1 needs you/);
    expect(boardStatusLine(s)).not.toContain("last event");
  }
});

test("the approve command of an old run stays in its card and Copy still copies it", () => {
  const p = draw();
  const { lines, copies } = p.frame();
  expect(lines).toContain(cmd);
  copies[0]!();
  expect(copyTarget(old, p.post.mock.calls[0]![0].copy)).toBe(cmd);
  expect(draw({ ...old, from: "remote" }).frame().copies).toEqual([]);
});

test("no text of an old run calls it abandoned or dead and its head keeps the base words", () => {
  const text = draw().frame().lines.join("\n");
  expect(text).toContain("daemon liveness unknown · last event 12d ago");
  expect(text + boardStatusLine(old)).not.toMatch(/\b(abandoned|dead)\b/i);
});
