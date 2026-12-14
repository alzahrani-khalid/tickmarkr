import { createElement, isValidElement, type ReactNode } from "react";
import { expect, test, vi } from "vitest";
import Board from "../../hooks/board/board.js";
import { parseBoard } from "../../hooks/board/model.js";
import type { RunSnapshot } from "../../hooks/board/state.js";

const end = 1_800_000_000;
const name = "v3.0.0-followup.spec.md";
const snapshot: RunSnapshot = {
  version: 1, runId: "run-1", alive: false, pid: 42, elapsedMin: 0,
  ended: { done: [], failed: [], human: [], blocked: [], pending: [], tipVerify: "passed", owed: 0 },
  tasks: [], needsYou: [], approvalWindow: null, eta: null, atEpoch: end,
  startEpoch: end - 10, endEpoch: end, readAt: "00:00:00", release: null, spec: null,
  lastEventEpoch: end, next: { kind: "spec", name, atEpoch: end + 60 },
};

function pane() {
  type Props = { children?: ReactNode };
  const elements = {
    Box: (props: Props) => createElement("Box", props),
    Text: (props: Props) => createElement("Text", props),
    Button: (props: Props) => createElement("Button", props),
  };
  let tick: () => void;
  const surface = {
    elements, state: undefined as unknown, columns: 160, rows: 80,
    setState(next: unknown) { surface.state = next; },
    every(_ms: number, callback: () => void) { tick = callback; return () => {}; },
  };
  const draw = (snap: RunSnapshot) => {
    const words = (node: ReactNode): string => {
      if (Array.isArray(node)) return node.map(words).join("");
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (!isValidElement<Props>(node)) return "";
      return typeof node.type === "function"
        ? words((node.type as (props: Props) => ReactNode)(node.props))
        : words(node.props.children);
    };
    return words(Board({ snap, error: null } as never, surface as never) as ReactNode);
  };
  return { draw, advance(seconds: number) { for (let i = 0; i < seconds; i++) tick(); } };
}

test("the pane marks an ended or halted run previous and draws the file-only next sentence", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime((end + 179) * 1000);
    const parse = (snap: unknown) => parseBoard({ exitCode: 0, stdout: JSON.stringify(snap) });
    const halted: RunSnapshot = { ...snapshot, ended: null, endEpoch: null,
      halted: { at: end, cause: "deliberate", signal: "SIGTERM", line: 2 } };

    for (const [snap, label] of [[snapshot, "ENDED"], [halted, "DAEMON DOWN"]] as const) {
      const parsed = parse(snap);
      expect(parsed.snapshot?.next).toEqual(snapshot.next);
      const view = pane();
      const fresh = view.draw(parsed.snapshot!);
      expect(fresh).toContain(`● PREVIOUS RUN · ${label}`);
      expect(fresh).toContain(`NEXT · spec ${name} · file updated 1m ago`);
      view.advance(30);
      const stale = view.draw(parsed.snapshot!);
      expect(stale).toContain("● STALE · read 00:00:00");
      expect(stale).not.toContain("PREVIOUS RUN");
      expect(stale).toContain(`NEXT · spec ${name} · file updated 2m ago`);
    }

    for (const next of [null, undefined]) {
      const older = parse({ ...snapshot, next }).snapshot!;
      expect(pane().draw(older)).not.toMatch(/PREVIOUS RUN|NEXT ·/);
    }
    for (const next of [{ ...snapshot.next, kind: "release" }, { ...snapshot.next, atEpoch: "yesterday" },
      { ...snapshot.next, name: `../${name}` }, { ...snapshot.next, pathname: name }]) {
      expect(parse({ ...snapshot, next }).snapshot).toBeNull();
    }
  } finally {
    vi.useRealTimers();
  }
});
