import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement, isValidElement, type ReactNode } from "react";
import { expect, test } from "vitest";
import Board, { INK } from "../../hooks/board/board.js";
import { parseBoard, view } from "../../hooks/board/model.js";
import type { RunSnapshot } from "../../hooks/board/state.js";
import { readRunBoard } from "../../src/board/read.js";

const now = 1_803_000_000;
const at = new Date(now * 1000);
const legacy: RunSnapshot = {
  version: 1, runId: "run-session", alive: null, pid: null, elapsedMin: 0,
  ended: null, tasks: [], needsYou: [], approvalWindow: null, eta: null,
  atEpoch: now, startEpoch: now, endEpoch: null,
  readAt: at.toTimeString().slice(0, 8), release: null, spec: null,
};

type Props = { children?: ReactNode; color?: string; wrap?: string };
const elements = {
  Box: (props: Props) => createElement("Box", props),
  Text: (props: Props) => createElement("Text", props),
  Button: (props: Props) => createElement("Button", props),
};
type Line = { text: string; color?: string; wrap?: string };

function lines(answer: unknown): Line[] {
  const parsed = parseBoard({ exitCode: 0, stdout: JSON.stringify(answer) });
  expect(parsed.snapshot).not.toBeNull();
  const model = view(parsed);
  if (!("props" in model)) throw new Error(model.text);
  const surface = {
    elements,
    state: undefined, columns: 160, rows: 80,
    setState() {},
    every() { return () => {}; },
  };
  const drawn: Line[] = [];
  function walk(node: ReactNode): string {
    if (Array.isArray(node)) return node.map(walk).join("");
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (!isValidElement<Props>(node)) return "";
    if (typeof node.type === "function") return walk((node.type as (props: Props) => ReactNode)(node.props));
    const { children, color, wrap } = node.props;
    const text = walk(children);
    if (node.type === "Text") drawn.push({ text, color, wrap });
    return text;
  }
  walk(Board(model.props as never, surface as never) as ReactNode);
  return drawn;
}

test("the pane draws one line for each unusable root and one line for a run from the session folder", () => {
  const problems: NonNullable<RunSnapshot["roots"]>["problems"] = [
    { root: "./missing", state: "not found" },
    { root: "empty-*", state: "holds no run" },
    { root: "file", state: "not a directory" },
    { root: "unreadable", state: "cannot be read" },
    { root: "none-?", state: "matches nothing" },
  ];
  const warnings = problems.map(({ root, state }) => ({
    text: `configured root ${root}: ${state}`, color: INK.warn, wrap: "wrap",
  }));
  const notice = {
    text: "this run comes from the session folder, not from a configured root", color: INK.warn, wrap: "wrap",
  };
  const baseline = lines(legacy);
  for (const [from, added] of [["configured", warnings], ["session", [...warnings, notice]]] as const) {
    const drawn = lines({ ...legacy, roots: { problems, from } });
    expect(drawn.filter(line => line.text.startsWith("configured root") || line.text === notice.text)).toEqual(added);
    expect(drawn.filter(line => !added.some(warning => warning.text === line.text))).toEqual(baseline);
  }
  expect(lines({ ...legacy, roots: { problems: [], from: "session" } }).filter(line => line.text === notice.text))
    .toEqual([notice]);
});

test("a read without configured roots and a snapshot from an older CLI draw every line as before", () => {
  const cwd = mkdtempSync(join(tmpdir(), "tkr-board-pane-roots-"));
  try {
    const folder = join(cwd, ".tickmarkr", "runs", legacy.runId);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "journal.jsonl"),
      JSON.stringify({ ts: at.toISOString(), event: "run-start", data: { runId: legacy.runId } }) + "\n");
    const current = readRunBoard(cwd, [], [], now);
    expect(current).not.toHaveProperty("roots");
    const before = lines(legacy);
    expect(before.map(line => line.text)).toContain("● daemon liveness unknown");
    // Match recency too. The older answer may carry it independently of root diagnostics.
    expect(lines(current)).toEqual(lines({ ...legacy, lastEventEpoch: now }));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
