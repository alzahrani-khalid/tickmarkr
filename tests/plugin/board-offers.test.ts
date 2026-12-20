import { readFileSync } from "node:fs";
import { createElement, isValidElement, type ReactNode } from "react";
import { expect, test } from "vitest";
import Board from "../../hooks/board/board.js";
import { copyTarget, view } from "../../hooks/board/model.js";
import { leaveOut, shed } from "../../hooks/board/budget.js";
import { checkBoard } from "../../hooks/board/wire.js";
import type { RunSnapshot } from "../../hooks/board/state.js";

const original: RunSnapshot = JSON.parse(readFileSync(new URL("../fixtures/board/run-2493-snapshot.json", import.meta.url), "utf8"));
const need = original.needsYou[0]!;
const approve = { verb: "approve", command: need.cmd } as const;
const recheck = { verb: "recheck", command: need.cmd.replace(" --park", " --recheck --park") } as const;
const waive = { verb: "waive", command: need.cmd.replace(" --park", " --waive --gate review --park") } as const;
const all = [approve, waive, recheck];
const snapshot = (offers: typeof all, noDecision?: string): RunSnapshot => ({ ...original,
  needsYou: [{ ...need, offers, ...(noDecision && { noDecision }) }, ...original.needsYou.slice(1)] });

type Props = { children?: ReactNode; label?: string; hotkey?: string; onPress?: () => void; wrap?: string };
function pane(s: RunSnapshot) {
  const posted: string[] = [];
  const buttons: Props[] = [], lines: string[] = [], wrapped: string[] = [];
  const elements = Object.fromEntries(["Box", "Button", "Text"].map(type => [type, (props: Props) => createElement(type, props)]));
  const host = { elements, columns: 150, rows: 80, state: undefined as unknown, setState(v: unknown) { host.state = v; },
    every() { return () => {}; }, post({ copy }: { copy: string }) { posted.push(copy); } };
  function walk(n: ReactNode): string {
    if (Array.isArray(n)) return n.map(walk).join("");
    if (!isValidElement<Props>(n)) return typeof n === "string" ? n : "";
    if (typeof n.type === "function") return walk((n.type as (p: Props) => ReactNode)(n.props));
    const text = walk(n.props.children);
    if (n.type === "Text") { lines.push(text); if (n.props.wrap === "wrap") wrapped.push(text); }
    if (n.type === "Button" && n.props.label === "Copy") buttons.push(n.props);
    return text;
  }
  const ready = view({ snapshot: s, error: null, empty: null });
  if (!("props" in ready)) throw Error(ready.text);
  walk(Board(ready.props as never, host as never) as ReactNode);
  buttons.forEach(b => b.onPress!());
  return { posted, wrapped, text: lines.join("\n"), keys: posted.filter((_, i) => buttons[i]!.hotkey === "c") };
}

test("the card draws one Copy for each offered line and the c key copies plain approve only", () => {
  const snap = snapshot(all);
  expect(checkBoard(snap).ok).toBe(true);
  expect(checkBoard(snapshot([{ ...waive, verb: "retry" } as never])).ok).toBe(false);
  const { posted, keys, wrapped, text } = pane(snap);
  expect(posted).toEqual([...all.map(o => o.command), original.needsYou[1]!.cmd]);
  expect(keys).toEqual([approve.command]);
  expect(text).toContain("commands in cards");
  for (const line of posted) {
    expect(wrapped).toContain(line);
    expect(copyTarget(snap, line)).toBe(line);
  }
  const only = snapshot([waive, recheck]);
  expect(pane(only).keys).toEqual([]);
  expect(pane(only).text).not.toContain("c copy");
  expect(copyTarget(only, approve.command)).toBeUndefined();
  const empty = snapshot([], "no verb releases it");
  expect(pane(empty).text).toContain("no verb releases it");
  expect(pane(empty).posted).toEqual([original.needsYou[1]!.cmd]);
  expect(copyTarget(empty, waive.command)).toBeUndefined();
  const remote = { ...snap, from: "remote" as const };
  const away = pane(remote);
  expect(away.posted).toEqual([]);
  for (const line of posted) {
    expect(away.wrapped).toContain(`${line} · on the remote board source`);
    expect(copyTarget(remote, line)).toBeUndefined();
  }
  const reduced = leaveOut(shed(snap, 2), snap.tasks.length);
  expect(reduced.needsYou[0]!.offers).toEqual(all);
  expect(pane(reduced).posted).toEqual(posted);
});

test("a snapshot without offers from an older CLI draws its card and copies its command as before", () => {
  const shown = pane(original);
  expect(shown.posted).toEqual(original.needsYou.map(n => n.cmd));
  expect(shown.keys).toEqual([need.cmd]);
  expect(copyTarget(original, shown.keys[0])).toBe(need.cmd);
  const retry = "tickmarkr resume run-stopped --retry-failed T9";
  const failed = pane({ ...original, needsYou: [{ ...need, kind: "failed", cmd: retry }] });
  expect(failed.posted).toEqual([retry]);
  expect(failed.keys).toEqual([]);
});


test("when no park has an available command the banner and footer do not promise one", () => {
  const empty = snapshot([], "permanent decision");
  const only = pane({ ...empty, needsYou: empty.needsYou.slice(0, 1) });
  expect(only.text).toContain("permanent decision");
  expect(only.text).toMatch(/needs you — .*reason/);
  expect(only.text).not.toContain("commands");
  expect(only.posted).toEqual([]);
  expect(only.keys).toEqual([]);
  expect(pane(empty).text).toContain("commands in cards"); // another task still has one
});
